import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore, Redactor } from "@yfcode/core";
import type { TaskContract } from "@yfcode/contracts";
import type { AgentObserver } from "@yfcode/engine";
import {
  ClaudeWorkerRunner,
  claudeChildEnv,
  detectClaude,
  type ClaudeRunInput,
} from "../src/index.js";

const fakeScript = fileURLToPath(new URL("../../../fixtures/claude/fake-claude.mjs", import.meta.url));

interface TempFixture {
  base: string;
  worktree: string;
  artifactsDir: string;
  sessionsDir: string;
  logFile: string;
  fakeClaude: string;
  redactor: Redactor;
  artifacts: ArtifactStore;
  cleanup: () => void;
}

const fixtures: TempFixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture.base, { recursive: true, force: true });
});

/** Creates a fake `claude` wrapper (Windows .cmd or POSIX shell script) that runs fake-claude.mjs. */
function createFakeClaude(dir: string): string {
  if (process.platform === "win32") {
    const wrapper = path.join(dir, "claude.cmd");
    writeFileSync(wrapper, `@echo off\r\nnode "${fakeScript}" %*\r\n`, "utf8");
    return wrapper;
  }
  const wrapper = path.join(dir, "claude");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, "utf8");
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function makeFixture(): TempFixture {
  const base = mkdtempSync(path.join(tmpdir(), "yf-claude-"));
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
    logFile: path.join(base, "fake-claude-log.json"),
    fakeClaude: createFakeClaude(base),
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
  worker: { kind: "claude" },
  budget: { maxSteps: 80 },
  createdAt: "2026-12-29T00:00:00.000Z",
  frozenDigest: `sha256:${"b".repeat(64)}`,
};

function runInput(fixture: TempFixture, feedback?: string): ClaudeRunInput {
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
    FAKE_CLAUDE_MODE: mode,
    FAKE_CLAUDE_LOG: fixture.logFile,
    OPENCODE_API_KEY: "sk-canary-secret-123",
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRYPOINT: "cli",
    CLAUDE_CODE_SSE_PORT: "43123",
  };
}

interface FakeInvocation {
  args: string[];
  prompt: string;
  cwd: string;
  hasOpenCodeKey: boolean;
  hasClaudeRuntimeMarker: boolean;
}

function readInvocation(fixture: TempFixture): FakeInvocation {
  return JSON.parse(readFileSync(fixture.logFile, "utf8")) as FakeInvocation;
}

function sessionLogFiles(fixture: TempFixture): string[] {
  return readdirSync(fixture.sessionsDir);
}

describe("claudeChildEnv", () => {
  it("removes unrelated secrets and host Claude Code runtime markers while keeping Claude's own auth/config variables", () => {
    const env = claudeChildEnv({
      PATH: "x",
      OPENCODE_API_KEY: "sk-secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      ANTHROPIC_AUTH_TOKEN: "ant-auth-token",
      CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-token",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CODE_SSE_PORT: "43123",
      CLAUDE_CODE_AGENT: "subagent",
      CLAUDE_CODE_PARENT_SESSION_ID: "parent",
      CLAUDE_CONFIG_DIR: "C:\\claude-config",
      FAKE_CLAUDE_MODE: "success",
    });
    expect(env).toEqual({
      PATH: "x",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      ANTHROPIC_AUTH_TOKEN: "ant-auth-token",
      CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-token",
      CLAUDE_CONFIG_DIR: "C:\\claude-config",
      FAKE_CLAUDE_MODE: "success",
    });
  });
});

describe("detectClaude", () => {
  it("detects the Claude Code version from the CLI and reports missing executables cleanly", async () => {
    const fixture = makeFixture();
    const detected = await detectClaude(fixture.fakeClaude);
    expect(detected).toMatchObject({ installed: true, version: "2.1.358", rawVersion: "2.1.358 (Claude Code)" });
    const missing = await detectClaude("yf-definitely-missing-claude-xyz");
    expect(missing.installed).toBe(false);
    expect(missing.error).toBeTruthy();
  });
});

describe("ClaudeWorkerRunner", () => {
  it("runs fake claude with the frozen stream-json contract, streams events, stores artifacts, and returns a done outcome", async () => {
    const fixture = makeFixture();
    const textDeltas: string[] = [];
    const startedTools: string[] = [];
    const finishedTools: Array<{ toolName: string; isError: boolean }> = [];
    const observer: AgentObserver = {
      onTextDelta: (delta) => textDeltas.push(delta),
      onToolStarted: (call) => startedTools.push(call.name),
      onToolFinished: (call) => finishedTools.push({ toolName: call.toolName, isError: call.isError }),
    };
    const runner = new ClaudeWorkerRunner({
      claudeCommand: fixture.fakeClaude,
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
    expect(outcome.workerVersion).toBe("2.1.358");
    expect(outcome.summary).toBe("已完成修复。");
    expect(outcome.tokens).toEqual({ input: 100, output: 20 });
    expect(outcome.rawLogRef).toMatch(/^artifact:\/\/sha256\//);
    expect(fixture.artifacts.readText(outcome.rawLogRef!)).toContain("claude_fake_session_1");
    expect(fixture.artifacts.readText(outcome.rawLogRef!)).toContain("已完成修复。");
    expect(textDeltas.join("")).toContain("我来修复 src/calc.js 的 add。");
    expect(textDeltas.join("")).toContain("已完成修复。");
    expect(startedTools).toEqual(["Edit"]);
    expect(finishedTools).toEqual([{ toolName: "Edit", isError: false }]);
    expect(readFileSync(path.join(fixture.worktree, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a + b;\n");

    const call = readInvocation(fixture);
    expect(call.args).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"]);
    expect(call.prompt).toContain("修复 add 函数");
    expect(call.prompt).toContain("allowedPaths");
    expect(call.prompt).toContain("src/**");
    expect(call.prompt).toContain("只在当前工作区内活动");
    expect(call.prompt).toContain("请确保返回加法结果");
    expect(path.resolve(call.cwd).toLowerCase()).toBe(path.resolve(fixture.worktree).toLowerCase());
    expect(call.hasOpenCodeKey).toBe(false);
    expect(call.hasClaudeRuntimeMarker).toBe(false);

    expect(sessionLogFiles(fixture)).toEqual([`${outcome.sessionId}.jsonl`]);
    const rawSession = readFileSync(path.join(fixture.sessionsDir, `${outcome.sessionId}.jsonl`), "utf8");
    expect(rawSession).not.toContain("sk-canary-secret-123");
    expect(rawSession).toContain('"type":"claude.event"');
    expect(rawSession).toContain("claude_fake_session_1");
    expect(rawSession).toContain('"claudeSessionId":"claude_fake_session_1"');
    expect(rawSession).toContain('"type":"session.closed"');
    expect(rawSession).toContain('"status":"done"');
  });

  it("passes --model only for a concrete model and omits skip-permissions when disabled", async () => {
    const fixture = makeFixture();
    const runner = new ClaudeWorkerRunner({
      claudeCommand: fixture.fakeClaude,
      model: "claude-sonnet-4-5",
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "no-change"),
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("done");
    expect(outcome.summary).toBe("已完成修复。");
    expect(readFileSync(path.join(fixture.worktree, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");
    expect(readInvocation(fixture).args).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "claude-sonnet-4-5",
      "--dangerously-skip-permissions",
    ]);

    const approvalRunner = new ClaudeWorkerRunner({
      claudeCommand: fixture.fakeClaude,
      skipPermissions: false,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "no-change"),
    });
    const approvalOutcome = await approvalRunner.run(runInput(fixture));
    expect(approvalOutcome.status).toBe("done");
    expect(readInvocation(fixture).args).toEqual(["-p", "--output-format", "stream-json", "--verbose"]);
  });

  it("reports done when the CLI exits 0 even if it made out-of-scope edits (scope is judged by the verifier)", async () => {
    const fixture = makeFixture();
    const runner = new ClaudeWorkerRunner({
      claudeCommand: fixture.fakeClaude,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "out-of-range"),
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("done");
    expect(readFileSync(path.join(fixture.worktree, "README.md"), "utf8")).toContain("out-of-range");
  });

  it("reports non-zero exit as a failed outcome with stderr detail and a raw artifact", async () => {
    const fixture = makeFixture();
    const runner = new ClaudeWorkerRunner({
      claudeCommand: fixture.fakeClaude,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "exit1"),
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("Claude Code 退出码 1");
    expect(outcome.error).toContain("simulated claude failure");
    expect(outcome.rawLogRef).toBeTruthy();
    expect(fixture.artifacts.readText(outcome.rawLogRef!)).toContain("exitCode=1");
    const raw = readFileSync(path.join(fixture.sessionsDir, `${outcome.sessionId}.jsonl`), "utf8");
    expect(raw).toContain('"status":"failed"');
  });

  it("treats exit-0 with an error result event as failed and keeps reported usage", async () => {
    const fixture = makeFixture();
    const runner = new ClaudeWorkerRunner({
      claudeCommand: fixture.fakeClaude,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "error-result"),
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toBe("simulated claude error result");
    expect(outcome.summary).toBe("simulated claude error result");
    expect(outcome.tokens).toEqual({ input: 10, output: 2 });
    expect(outcome.rawLogRef).toBeTruthy();
    expect(fixture.artifacts.readText(outcome.rawLogRef!)).toContain('"subtype":"error_during_execution"');
  });

  it("kills the process tree on timeout and reports a failed outcome promptly", async () => {
    const fixture = makeFixture();
    const runner = new ClaudeWorkerRunner({
      claudeCommand: fixture.fakeClaude,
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

  it("returns a clear failure when the Claude Code CLI is not installed", async () => {
    const fixture = makeFixture();
    const runner = new ClaudeWorkerRunner({
      claudeCommand: "yf-missing-claude-xyz",
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
    });
    const outcome = await runner.run(runInput(fixture));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("Claude Code CLI 不可用");
    expect(outcome.rawLogRef).toBeUndefined();
  });

  it("cancels a running claude process when the abort signal fires", async () => {
    const fixture = makeFixture();
    const runner = new ClaudeWorkerRunner({
      claudeCommand: fixture.fakeClaude,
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
    const runner = new ClaudeWorkerRunner({
      claudeCommand: fixture.fakeClaude,
      artifacts: fixture.artifacts,
      redactor: fixture.redactor,
      sessionsDir: fixture.sessionsDir,
      env: envFor(fixture, "no-change"),
    });
    const controller = new AbortController();
    controller.abort();
    const outcome = await runner.run({ ...runInput(fixture), signal: controller.signal });
    expect(outcome.status).toBe("cancelled");
    expect(outcome.workerVersion).toBe("2.1.358");
    expect(outcome.rawLogRef).toBeUndefined();
  });
});
