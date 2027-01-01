import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore, Redactor } from "@yfcode/core";
import type { TaskContract } from "@yfcode/contracts";
import type { AgentObserver } from "@yfcode/engine";
import {
  PiWorkerRunner,
  detectPi,
  piChildEnv,
  type PiRunInput,
} from "../src/index.js";

const fakeScript = fileURLToPath(new URL("../../../fixtures/pi/fake-pi.mjs", import.meta.url));

interface TempFixture {
  base: string;
  worktree: string;
  artifactsDir: string;
  sessionsDir: string;
  logFile: string;
  fakePi: string;
  redactor: Redactor;
  artifacts: ArtifactStore;
  cleanup: () => void;
}

const fixtures: TempFixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture.base, { recursive: true, force: true });
});

/** Creates a fake `pi` wrapper (Windows .cmd or POSIX shell script) that runs fake-pi.mjs. */
function createFakePi(dir: string): string {
  if (process.platform === "win32") {
    const wrapper = path.join(dir, "pi.cmd");
    writeFileSync(wrapper, `@echo off\r\nnode "${fakeScript}" %*\r\n`, "utf8");
    return wrapper;
  }
  const wrapper = path.join(dir, "pi");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, "utf8");
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function makeFixture(): TempFixture {
  const base = mkdtempSync(path.join(tmpdir(), "yf-pi-"));
  const worktree = path.join(base, "worktree");
  const artifactsDir = path.join(base, "artifacts");
  const sessionsDir = path.join(base, "sessions");
  mkdirSync(path.join(worktree, "src"), { recursive: true });
  mkdirSync(artifactsDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(path.join(worktree, "src", "calc.js"), "exports.add = (a, b) => a - b;\n", "utf8");
  writeFileSync(path.join(worktree, "README.md"), "# fake worktree\n", "utf8");
  const redactor = new Redactor().register("sk-canary-secret-123").register("ghp_canary_token");
  const fixture: TempFixture = {
    base,
    worktree,
    artifactsDir,
    sessionsDir,
    logFile: path.join(base, "fake-pi-log.json"),
    fakePi: createFakePi(base),
    redactor,
    artifacts: new ArtifactStore(artifactsDir, redactor),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
  fixtures.push(fixture);
  return fixture;
}

const contract: TaskContract = {
  id: "contract_fixture_T1_v1",
  runId: "run_fixture",
  taskId: "T1",
  version: 1,
  title: "修复 add 函数",
  goal: "让 tests/calc.test.js 通过",
  taskType: "bugfix",
  baseCommit: "a".repeat(40),
  inputs: { brief: "把减法改成加法", files: ["src/calc.js"] },
  scope: { allowedPaths: ["src/**"], mustNotEdit: [".yf/**", "package.json"] },
  verification: { commands: ["test"] },
  worker: { kind: "pi" },
  budget: { maxSteps: 80 },
  createdAt: "2026-12-29T00:00:00.000Z",
  frozenDigest: `sha256:${"b".repeat(64)}`,
};

function runInput(fixture: TempFixture, feedback?: string): PiRunInput {
  return {
    runId: "run_fixture",
    contract,
    attemptId: "attempt_fixture",
    worktreePath: fixture.worktree,
    branch: "yf/fixture/T1/attempt_fixture",
    baseCommit: "a".repeat(40),
    ...(feedback ? { feedback } : {}),
  };
}

function envFor(fixture: TempFixture, mode: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    FAKE_PI_MODE: mode,
    FAKE_PI_LOG: fixture.logFile,
    OPENCODE_API_KEY: "sk-canary-secret-123",
    GH_TOKEN: "ghp_canary_token",
    NPM_TOKEN: "npm_canary_token",
  };
}

interface FakeInvocation {
  args: string[];
  prompt: string;
  cwd: string;
  hasOpenCodeKey: boolean;
  hasOtherSecret: boolean;
}

function readInvocation(fixture: TempFixture): FakeInvocation {
  return JSON.parse(readFileSync(fixture.logFile, "utf8")) as FakeInvocation;
}

function sessionLogFiles(fixture: TempFixture): string[] {
  return readdirSync(fixture.sessionsDir);
}

describe("piChildEnv", () => {
  it("strips unrelated secrets while preserving Pi provider credentials and PI_* config variables", () => {
    const env = piChildEnv({
      PATH: "x",
      OPENCODE_API_KEY: "sk-opencode",
      ANTHROPIC_API_KEY: "sk-ant",
      DEEPSEEK_API_KEY: "sk-ds",
      OPENAI_API_KEY: "sk-openai",
      GH_TOKEN: "ghp-secret",
      NPM_TOKEN: "npm-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      PI_CODING_AGENT_DIR: "C:\\pi-home",
      PI_OFFLINE: "1",
    });
    expect(env).toEqual({
      PATH: "x",
      OPENCODE_API_KEY: "sk-opencode",
      ANTHROPIC_API_KEY: "sk-ant",
      DEEPSEEK_API_KEY: "sk-ds",
      OPENAI_API_KEY: "sk-openai",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      PI_CODING_AGENT_DIR: "C:\\pi-home",
      PI_OFFLINE: "1",
    });
  });
});

describe("detectPi", () => {
  it("detects the Pi version from the CLI and reports missing executables cleanly", async () => {
    const fixture = makeFixture();
    const detected = await detectPi(fixture.fakePi);
    expect(detected).toMatchObject({ installed: true, version: "1.12.0", rawVersion: "1.12.0" });
    const missing = await detectPi("yf-definitely-missing-pi-xyz");
    expect(missing.installed).toBe(false);
    expect(missing.error).toBeTruthy();
  });
});

describe("PiWorkerRunner", () => {
  it("runs fake pi with the JSON mode contract, streams events, stores artifacts, and returns a done outcome", async () => {
    const fixture = makeFixture();
    const textDeltas: string[] = [];
    const startedTools: string[] = [];
    const finishedTools: Array<{ toolName: string; isError: boolean }> = [];
    const observer: AgentObserver = {
      onTextDelta: (delta) => textDeltas.push(delta),
      onToolStarted: (call) => startedTools.push(call.name),
      onToolFinished: (call) => finishedTools.push({ toolName: call.toolName, isError: call.isError }),
    };
    const runner = new PiWorkerRunner({
      piCommand: fixture.fakePi,
      model: "inherit",
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      timeoutMs: 20_000,
      env: envFor(fixture, "success"),
      observer,
    });
    const outcome = await runner.run(runInput(fixture, "请确保返回加法结果"));

    expect(outcome.status).toBe("done");
    expect(outcome.workerVersion).toBe("1.12.0");
    expect(outcome.summary).toBe("已完成修复。");
    expect(outcome.tokens).toEqual({ input: 100, output: 20 });
    expect(outcome.rawLogRef).toMatch(/^artifact:\/\/sha256\//);
    expect(fixture.artifacts.readText(outcome.rawLogRef!)).toContain("pi_fake_session_1");
    expect(fixture.artifacts.readText(outcome.rawLogRef!)).toContain("已完成修复。");
    expect(textDeltas.join("")).toBe("已完成修复。");
    expect(startedTools).toEqual(["edit"]);
    expect(finishedTools).toEqual([{ toolName: "edit", isError: false }]);
    expect(readFileSync(path.join(fixture.worktree, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a + b;\n");

    const call = readInvocation(fixture);
    expect(call.args).toEqual(["--mode", "json", "-p", "--no-session", "--no-approve"]);
    expect(call.prompt).toContain("修复 add 函数");
    expect(call.prompt).toContain("allowedPaths");
    expect(call.prompt).toContain("src/**");
    expect(call.prompt).toContain("只在当前工作区内活动");
    expect(call.prompt).toContain("请确保返回加法结果");
    expect(path.resolve(call.cwd).toLowerCase()).toBe(path.resolve(fixture.worktree).toLowerCase());
    expect(call.hasOpenCodeKey).toBe(true);
    expect(call.hasOtherSecret).toBe(false);

    expect(sessionLogFiles(fixture)).toEqual([`${outcome.sessionId}.jsonl`]);
    const rawSession = readFileSync(path.join(fixture.sessionsDir, `${outcome.sessionId}.jsonl`), "utf8");
    expect(rawSession).not.toContain("sk-canary-secret-123");
    expect(rawSession).not.toContain("ghp_canary_token");
    expect(rawSession).toContain('"type":"pi.event"');
    expect(rawSession).toContain("pi_fake_session_1");
    expect(rawSession).toContain('"piSessionId":"pi_fake_session_1"');
    expect(rawSession).toContain('"model":"fake-pi-model"');
    expect(rawSession).toContain('"type":"session.closed"');
    expect(rawSession).toContain('"status":"done"');
  });

  it("passes --model only for a concrete model and supports opting into --approve", async () => {
    const fixture = makeFixture();
    const runner = new PiWorkerRunner({
      piCommand: fixture.fakePi,
      model: "opencode-go/deepseek-v4.1-flash",
      approveProject: true,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "no-change"),
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("done");
    expect(outcome.summary).toBe("已完成修复。");
    expect(outcome.tokens).toEqual({ input: 100, output: 20 });
    expect(readFileSync(path.join(fixture.worktree, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");
    expect(readInvocation(fixture).args).toEqual([
      "--mode",
      "json",
      "-p",
      "--no-session",
      "--approve",
      "--model",
      "opencode-go/deepseek-v4.1-flash",
    ]);
  });

  it("reports done when the CLI exits 0 even if it made out-of-scope edits (scope is judged by the verifier)", async () => {
    const fixture = makeFixture();
    const runner = new PiWorkerRunner({
      piCommand: fixture.fakePi,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "out-of-range"),
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("done");
    expect(readFileSync(path.join(fixture.worktree, "README.md"), "utf8")).toContain("out-of-range");
  });

  it("treats exit-0 with an error assistant message as failed and keeps reported usage", async () => {
    const fixture = makeFixture();
    const runner = new PiWorkerRunner({
      piCommand: fixture.fakePi,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "error-result"),
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toBe("simulated pi error");
    expect(outcome.summary).toBe("simulated pi error");
    expect(outcome.tokens).toEqual({ input: 10, output: 2 });
    expect(outcome.rawLogRef).toBeTruthy();
    expect(fixture.artifacts.readText(outcome.rawLogRef!)).toContain('"stopReason":"error"');
    const raw = readFileSync(path.join(fixture.sessionsDir, `${outcome.sessionId}.jsonl`), "utf8");
    expect(raw).toContain('"status":"failed"');
  });

  it("treats an aborted assistant message as failed and records its error", async () => {
    const fixture = makeFixture();
    const runner = new PiWorkerRunner({
      piCommand: fixture.fakePi,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "aborted"),
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toBe("simulated pi abort");
    expect(outcome.tokens).toEqual({ input: 5, output: 1 });
  });

  it("treats a length-truncated assistant message as failed", async () => {
    const fixture = makeFixture();
    const runner = new PiWorkerRunner({
      piCommand: fixture.fakePi,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "length"),
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("token 上限");
    expect(outcome.tokens).toEqual({ input: 20, output: 5 });
  });

  it("reports non-zero exit as a failed outcome with stderr detail and a raw artifact", async () => {
    const fixture = makeFixture();
    const runner = new PiWorkerRunner({
      piCommand: fixture.fakePi,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "exit1"),
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("Pi 退出码 1");
    expect(outcome.error).toContain("simulated pi failure");
    expect(outcome.rawLogRef).toBeTruthy();
    expect(fixture.artifacts.readText(outcome.rawLogRef!)).toContain("exitCode=1");
    const raw = readFileSync(path.join(fixture.sessionsDir, `${outcome.sessionId}.jsonl`), "utf8");
    expect(raw).toContain('"status":"failed"');
  });

  it("kills the process tree on timeout and reports a failed outcome promptly", async () => {
    const fixture = makeFixture();
    const runner = new PiWorkerRunner({
      piCommand: fixture.fakePi,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      timeoutMs: 1200,
      env: envFor(fixture, "timeout"),
    });
    const started = Date.now();
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("超时");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(outcome.rawLogRef).toBeTruthy();
    expect(fixture.artifacts.readText(outcome.rawLogRef!)).toContain("timedOut=true");
    const raw = readFileSync(path.join(fixture.sessionsDir, `${outcome.sessionId}.jsonl`), "utf8");
    expect(raw).toContain('"timedOut":true');
    expect(existsSync(fixture.artifactsDir)).toBe(true);
  });

  it("returns a clear failure when the Pi CLI is not installed", async () => {
    const fixture = makeFixture();
    const runner = new PiWorkerRunner({
      piCommand: "yf-missing-pi-xyz",
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("Pi CLI 不可用");
    expect(outcome.rawLogRef).toBeUndefined();
  });

  it("cancels a running pi process when the abort signal fires", async () => {
    const fixture = makeFixture();
    const runner = new PiWorkerRunner({
      piCommand: fixture.fakePi,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      timeoutMs: 20_000,
      env: envFor(fixture, "timeout"),
    });
    const controller = new AbortController();
    const started = Date.now();
    const promise = runner.run({ ...runInput(fixture), signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    const outcome = await promise;
    expect(outcome.status).toBe("cancelled");
    expect(outcome.error).toContain("取消");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("returns cancelled immediately when the abort signal is already aborted", async () => {
    const fixture = makeFixture();
    const runner = new PiWorkerRunner({
      piCommand: fixture.fakePi,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "no-change"),
    });
    const controller = new AbortController();
    controller.abort();
    const outcome = await runner.run({ ...runInput(fixture), signal: controller.signal });
    expect(outcome.status).toBe("cancelled");
    expect(outcome.workerVersion).toBe("1.12.0");
    expect(outcome.rawLogRef).toBeUndefined();
  });
});
