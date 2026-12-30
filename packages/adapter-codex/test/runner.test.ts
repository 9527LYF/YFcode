import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore, Redactor } from "@yfcode/core";
import type { TaskContract } from "@yfcode/contracts";
import type { AgentObserver } from "@yfcode/engine";
import {
  CodexWorkerRunner,
  codexChildEnv,
  detectCodex,
  type CodexRunInput,
} from "../src/index.js";

const fakeScript = fileURLToPath(new URL("../../../fixtures/codex/fake-codex.mjs", import.meta.url));

interface TempFixture {
  base: string;
  worktree: string;
  artifactsDir: string;
  sessionsDir: string;
  logFile: string;
  fakeCodex: string;
  redactor: Redactor;
  artifacts: ArtifactStore;
  cleanup: () => void;
}

const fixtures: TempFixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture.base, { recursive: true, force: true });
});

/** Creates a fake `codex` wrapper (Windows .cmd or POSIX shell script) that runs fake-codex.mjs. */
function createFakeCodex(dir: string): string {
  if (process.platform === "win32") {
    const wrapper = path.join(dir, "codex.cmd");
    // Use bare `node` from PATH: cmd.exe cannot reliably resolve a non-ASCII execPath (e.g. a Chinese folder name).
    writeFileSync(wrapper, `@echo off\r\nnode "${fakeScript}" %*\r\n`, "utf8");
    return wrapper;
  }
  const wrapper = path.join(dir, "codex");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, "utf8");
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function makeFixture(): TempFixture {
  const base = mkdtempSync(path.join(tmpdir(), "yf-codex-"));
  const worktree = path.join(base, "worktree");
  const artifactsDir = path.join(base, "artifacts");
  const sessionsDir = path.join(base, "sessions");
  mkdirSync(path.join(worktree, "src"), { recursive: true });
  mkdirSync(artifactsDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(path.join(worktree, "src", "calc.js"), "exports.add = (a, b) => a - b;\n", "utf8");
  writeFileSync(path.join(worktree, "README.md"), "# fake worktree\n", "utf8");
  const redactor = new Redactor().register("sk-canary-secret-123");
  const fixture: TempFixture = {
    base,
    worktree,
    artifactsDir,
    sessionsDir,
    logFile: path.join(base, "fake-codex-log.json"),
    fakeCodex: createFakeCodex(base),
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
  worker: { kind: "codex" },
  budget: { maxSteps: 80 },
  createdAt: "2026-12-29T00:00:00.000Z",
  frozenDigest: `sha256:${"b".repeat(64)}`,
};

function runInput(fixture: TempFixture, feedback?: string): CodexRunInput {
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
    FAKE_CODEX_MODE: mode,
    FAKE_CODEX_LOG: fixture.logFile,
    OPENCODE_API_KEY: "sk-canary-secret-123",
    CODEX_THREAD_ID: "host-thread-should-not-leak",
    CODEX_SESSION_ID: "host-session-should-not-leak",
    CODEX_HOME: path.join(fixture.base, "codex-home"),
  };
}

describe("codexChildEnv", () => {
  it("removes secrets and host CODEX_* runtime variables but keeps CODEX_HOME", () => {
    const env = codexChildEnv({
      PATH: "x",
      OPENCODE_API_KEY: "sk-secret",
      CODEX_THREAD_ID: "t",
      CODEX_APP_RUNTIME_CLI_PATH: "pipe",
      CODEX_HOME: "C:\\codex-home",
      CODEX_SANDBOX: "read-only",
    });
    expect(env).toEqual({ PATH: "x", CODEX_HOME: "C:\\codex-home" });
  });
});

describe("detectCodex", () => {
  it("detects version from the fake CLI and reports missing executables cleanly", async () => {
    const fixture = makeFixture();
    const detected = await detectCodex(fixture.fakeCodex);
    expect(detected).toMatchObject({ installed: true, version: "0.180.0-fake", rawVersion: "codex-cli 0.180.0-fake" });
    const missing = await detectCodex("yf-definitely-missing-codex-xyz");
    expect(missing.installed).toBe(false);
    expect(missing.error).toBeTruthy();
  });
});

describe("CodexWorkerRunner", () => {
  it("runs fake codex with the frozen CLI contract, streams events, stores artifacts, and returns a done outcome", async () => {
    const fixture = makeFixture();
    const textDeltas: string[] = [];
    const startedTools: string[] = [];
    const observer: AgentObserver = {
      onTextDelta: (delta) => textDeltas.push(delta),
      onToolStarted: (call) => startedTools.push(call.name),
    };
    const runner = new CodexWorkerRunner({
      codexCommand: fixture.fakeCodex,
      model: "opencode-go/deepseek-v4.1-flash",
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      timeoutMs: 20_000,
      env: envFor(fixture, "success"),
      observer,
    });
    const outcome = await runner.run(runInput(fixture, "请确保返回加法结果"));

    expect(outcome.status).toBe("done");
    expect(outcome.workerVersion).toBe("0.180.0-fake");
    expect(outcome.summary).toContain("已修复 add");
    expect(outcome.tokens).toEqual({ input: 123, output: 45 });
    expect(outcome.rawLogRef).toMatch(/^artifact:\/\/sha256\//);
    expect(fixture.artifacts.readText(outcome.rawLogRef!)).toContain('"type":"thread.started"');
    expect(textDeltas.join("")).toContain("已修复 add");
    expect(startedTools).toEqual(["command_execution", "file_change"]);
    // Fake Codex fixed the file inside the worktree.
    expect(readFileSync(path.join(fixture.worktree, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a + b;\n");

    // Arguments and environment contract passed to the external CLI.
    const invocation = JSON.parse(readFileSync(fixture.logFile, "utf8")) as {
      args: string[];
      prompt: string;
      hasOpenCodeKey: boolean;
      hasCodexThread: boolean;
      hasCodexHome: boolean;
    };
    expect(invocation.args.slice(0, 8)).toEqual([
      "exec",
      "--json",
      "-s",
      "workspace-write",
      "-c",
      'approval_policy="never"',
      "--cd",
      fixture.worktree,
    ]);
    expect(invocation.args.slice(8, 10)).toEqual(["-m", "opencode-go/deepseek-v4.1-flash"]);
    expect(invocation.args.at(-1)).toBe("-");
    expect(invocation.prompt).toContain("修复 add 函数");
    expect(invocation.prompt).toContain("请确保返回加法结果");
    expect(invocation.hasOpenCodeKey).toBe(false);
    expect(invocation.hasCodexThread).toBe(false);
    expect(invocation.hasCodexHome).toBe(true);

    // Session JSONL was written with normalized events and no secret.
    const sessionFiles = (await import("node:fs")).readdirSync(fixture.sessionsDir);
    expect(sessionFiles).toEqual([`${outcome.sessionId}.jsonl`]);
    const rawSession = readFileSync(path.join(fixture.sessionsDir, sessionFiles[0]!), "utf8");
    expect(rawSession).not.toContain("sk-canary-secret-123");
    expect(rawSession).toContain('"type":"codex.event"');
    expect(rawSession).toContain('"type":"session.closed"');
  });

  it("reports non-zero exit as a failed outcome with stderr detail and a raw artifact", async () => {
    const fixture = makeFixture();
    const runner = new CodexWorkerRunner({
      codexCommand: fixture.fakeCodex,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "exit3"),
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("Codex 退出码 3");
    expect(outcome.error).toContain("simulated codex failure on stderr");
    expect(outcome.rawLogRef).toBeTruthy();
    expect(fixture.artifacts.readText(outcome.rawLogRef!)).toContain('"type":"turn.started"');
  });

  it("treats exit-0 with error/turn.failed events as failed", async () => {
    const fixture = makeFixture();
    const runner = new CodexWorkerRunner({
      codexCommand: fixture.fakeCodex,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "error-event"),
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("Codex 报告错误");
    expect(outcome.error).toContain("sandbox unavailable in fake codex");
  });

  it("kills the process tree on timeout and reports a failed outcome promptly", async () => {
    const fixture = makeFixture();
    const runner = new CodexWorkerRunner({
      codexCommand: fixture.fakeCodex,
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
    const files = (await import("node:fs")).readdirSync(fixture.sessionsDir);
    const closed = readFileSync(path.join(fixture.sessionsDir, files[0]!), "utf8");
    expect(closed).toContain('"timedOut":true');
    expect(existsSync(fixture.artifactsDir)).toBe(true);
  });

  it("returns a clear failure when the Codex CLI is not installed", async () => {
    const fixture = makeFixture();
    const runner = new CodexWorkerRunner({
      codexCommand: "yf-missing-codex-xyz",
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("Codex CLI 不可用");
    expect(outcome.rawLogRef).toBeUndefined();
  });

  it("cancels a running codex process when the abort signal fires", async () => {
    const fixture = makeFixture();
    const runner = new CodexWorkerRunner({
      codexCommand: fixture.fakeCodex,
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
});
