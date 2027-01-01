import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Ledger } from "@yfcode/core";
import {
  createFakeClaudeCommand,
  dispatchCall,
  fixCalcToolCall,
  makeConvoyRepo,
  planDraft,
  planSubmitCall,
  runConvoyHarness,
  textEvents,
  type ConvoyRepoFixture,
} from "./helpers.js";

const fixtures: ConvoyRepoFixture[] = [];
function repo(): ConvoyRepoFixture {
  const fixture = makeConvoyRepo();
  fixtures.push(fixture);
  return fixture;
}

afterEach(() => {
  delete process.env.FAKE_CLAUDE_MODE;
  delete process.env.FAKE_CLAUDE_LOG;
  delete process.env.OPENCODE_API_KEY;
  delete process.env.CLAUDECODE;
  delete process.env.CLAUDE_CODE_ENTRYPOINT;
  delete process.env.CLAUDE_CODE_SSE_PORT;
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function claudePlan(overrides: Parameters<typeof planDraft>[0] = {}) {
  return planDraft({ workerKind: "claude", verificationCommands: ["test"], ...overrides });
}

function setFakeClaudeEnv(logFile: string, mode: string): void {
  process.env.FAKE_CLAUDE_MODE = mode;
  process.env.FAKE_CLAUDE_LOG = logFile;
  process.env.OPENCODE_API_KEY = "sk-canary-secret-123";
  process.env.CLAUDECODE = "1";
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  process.env.CLAUDE_CODE_SSE_PORT = "43123";
}

interface FakeClaudeCall {
  args: string[];
  prompt: string;
  cwd: string;
  hasOpenCodeKey: boolean;
  hasClaudeRuntimeMarker: boolean;
}

describe("Convoy orchestration with Claude Code worker adapter (fake claude CLI)", () => {
  it("success: claude worker edits the worktree, its changes are verified, version is shown, and merge lands on the integration branch", async () => {
    const fixture = repo();
    const fakeClaude = createFakeClaudeCommand(path.join(fixture.base, "fake-bin"));
    const logFile = path.join(fixture.base, "fake-claude-call.json");
    setFakeClaudeEnv(logFile, "success");

    const { result, workerGateway, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(claudePlan()), dispatchCall(), textEvents("Claude Worker 已完成修复，测试通过。")],
      workerScript: [],
      claudeCommand: fakeClaude,
      resultDecisions: [{ action: "merge" }],
    });

    expect(workerGateway.requests).toHaveLength(0);
    expect(result.exitCode).toBe(0);
    expect(result.status).toBe("completed");
    expect(result.evidence?.verdict).toBe("verified");
    expect(result.evidence?.worker).toEqual({ kind: "claude", version: "2.1.358" });
    expect(result.evidence?.verification.commands[0]).toMatchObject({ name: "test", exitCode: 0 });
    expect(result.evidence?.verification.scopeCheck.withinAllowed).toBe(true);
    expect(result.evidence?.changedFiles).toEqual([{ path: "src/calc.js", status: "modified", additions: 1, deletions: 1 }]);
    expect(result.evidence?.cost).toEqual({ tokensIn: 100, tokensOut: 20 });
    expect(result.attempts[0]).toMatchObject({ workerKind: "claude", status: "verified" });
    expect(result.attempts[0]?.sessionId).toBeTruthy();

    expect(logs.resultInputs[0]!.cardText).toContain("Worker: claude 2.1.358");
    expect(logs.resultInputs[0]!.cardText).toContain("VERIFIED");
    expect(logs.resultInputs[0]!.cardText).toContain("✓ test");
    // Main checkout untouched.
    expect(readFileSync(path.join(fixture.repo, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");

    const call = JSON.parse(readFileSync(logFile, "utf8")) as FakeClaudeCall;
    expect(call.args).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"]);
    expect(path.resolve(call.cwd).toLowerCase()).toContain("attempt_");
    expect(call.prompt).toContain("修复 add 函数");
    expect(call.prompt).toContain("allowedPaths");
    expect(call.prompt).toContain("只在当前工作区内活动");
    expect(call.hasOpenCodeKey).toBe(false);
    expect(call.hasClaudeRuntimeMarker).toBe(false);

    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const events = ledger.listEvents({ runId: result.runId });
      const merge = events.find((event) => event.type === "merge.completed")!;
      const integrationWorktree = merge.payload.integrationWorktreePath as string;
      expect(readFileSync(path.join(integrationWorktree, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a + b;\n");
      const sessionFiles = readdirSync(fixture.paths.sessionsDir);
      let sawClaudeSession = false;
      for (const file of sessionFiles) {
        const raw = readFileSync(path.join(fixture.paths.sessionsDir, file), "utf8");
        if (raw.includes('"workerKind":"claude"') && raw.includes('"type":"claude.event"')) sawClaudeSession = true;
        expect(raw).not.toContain("sk-canary-secret-123");
      }
      expect(sawClaudeSession).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it("resolves workerKind=auto to claude when config.worker.default is claude", async () => {
    const fixture = repo();
    fixture.config.worker.default = "claude";
    const fakeClaude = createFakeClaudeCommand(path.join(fixture.base, "fake-bin"));
    const logFile = path.join(fixture.base, "fake-claude-call.json");
    setFakeClaudeEnv(logFile, "success");

    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(claudePlan({ workerKind: "auto" })), dispatchCall(), textEvents("已由 Claude 完成。")],
      workerScript: [],
      claudeCommand: fakeClaude,
      resultDecisions: [{ action: "merge" }],
    });

    expect(logs.contracts[0]!.worker.kind).toBe("claude");
    expect(result.status).toBe("completed");
    expect(result.evidence?.verdict).toBe("verified");
    expect(result.evidence?.worker).toEqual({ kind: "claude", version: "2.1.358" });
    expect(result.attempts[0]).toMatchObject({ workerKind: "claude", status: "verified" });
  });

  it("out-of-range changes made by the claude worker are caught by scope check and need review", async () => {
    const fixture = repo();
    const fakeClaude = createFakeClaudeCommand(path.join(fixture.base, "fake-bin"));
    setFakeClaudeEnv(path.join(fixture.base, "fake-claude-call.json"), "out-of-range");
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(claudePlan()), dispatchCall(), textEvents("Claude 的改动越界，需要人工复核。")],
      workerScript: [],
      claudeCommand: fakeClaude,
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("needs_review");
    expect(result.evidence?.verification.verdict).toBe("needs_review");
    expect(result.evidence?.verification.commands[0]).toMatchObject({ name: "test", exitCode: 0 });
    expect(result.evidence?.verification.scopeCheck).toEqual({ withinAllowed: false, violations: ["README.md"], touchedProtected: [] });
    expect(result.evidence?.worker).toEqual({ kind: "claude", version: "2.1.358" });
    expect(logs.resultInputs[0]!.cardText).toContain("NEEDS_REVIEW");
    expect(logs.resultInputs[0]!.cardText).toContain("Worker: claude 2.1.358");
    expect(logs.resultInputs[0]!.cardText).toContain("越界");
  });

  it("non-zero claude exit becomes error evidence without running verification", async () => {
    const fixture = repo();
    const fakeClaude = createFakeClaudeCommand(path.join(fixture.base, "fake-bin"));
    setFakeClaudeEnv(path.join(fixture.base, "fake-claude-call.json"), "exit1");
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(claudePlan()), dispatchCall(), textEvents("Claude 执行失败，未产生交付。")],
      workerScript: [],
      claudeCommand: fakeClaude,
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("Claude Code 退出码 1");
    expect(result.evidence?.verification.infraError).toContain("simulated claude failure");
    expect(result.evidence?.verification.commands).toEqual([]);
    expect(result.attempts[0]?.status).toBe("error");
    expect(result.attempts[0]?.workerKind).toBe("claude");
    expect(logs.resultInputs[0]!.verdict).toBe("error");
    expect(logs.resultInputs[0]!.cardText).toContain("ERROR");
  });

  it("exit-0 with an error result event becomes error evidence with reported tokens", async () => {
    const fixture = repo();
    const fakeClaude = createFakeClaudeCommand(path.join(fixture.base, "fake-bin"));
    setFakeClaudeEnv(path.join(fixture.base, "fake-claude-call.json"), "error-result");
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(claudePlan()), dispatchCall(), textEvents("Claude 返回错误结果，未产生交付。")],
      workerScript: [],
      claudeCommand: fakeClaude,
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("simulated claude error result");
    expect(result.evidence?.verification.commands).toEqual([]);
    expect(result.evidence?.cost).toEqual({ tokensIn: 10, tokensOut: 2 });
    expect(result.attempts[0]?.status).toBe("error");
    expect(result.attempts[0]?.workerKind).toBe("claude");
    expect(logs.resultInputs[0]!.verdict).toBe("error");
  });

  it("claude timeout is enforced via limits.claudeTimeoutSec and becomes error evidence", async () => {
    const fixture = repo();
    const fakeClaude = createFakeClaudeCommand(path.join(fixture.base, "fake-bin"));
    setFakeClaudeEnv(path.join(fixture.base, "fake-claude-call.json"), "timeout");
    const started = Date.now();
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(claudePlan()), dispatchCall(), textEvents("Claude 超时，未产生交付。")],
      workerScript: [],
      claudeCommand: fakeClaude,
      claudeTimeoutSec: 1,
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("超时");
    expect(result.attempts[0]?.status).toBe("error");
    expect(result.attempts[0]?.workerKind).toBe("claude");
    expect(logs.resultInputs[0]!.verdict).toBe("error");
  });

  it("reports a readable error when the claude executable is missing", async () => {
    const fixture = repo();
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(claudePlan()), dispatchCall(), textEvents("Claude CLI 不可用。")],
      workerScript: [],
      claudeCommand: "yf-missing-claude-xyz",
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("Claude Code CLI 不可用");
    expect(result.attempts[0]?.workerKind).toBe("claude");
    expect(logs.resultInputs[0]!.verdict).toBe("error");
  });

  it("auto-retries a Claude error once with the native runner when fallbackToNative is enabled", async () => {
    const fixture = repo();
    const fakeClaude = createFakeClaudeCommand(path.join(fixture.base, "fake-bin"));
    setFakeClaudeEnv(path.join(fixture.base, "fake-claude-call.json"), "exit1");
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [
        planSubmitCall(claudePlan(), "d_plan"),
        dispatchCall("T1", undefined, "d_dispatch"),
        textEvents("自动回退 Native 后已完成。"),
      ],
      workerScript: [fixCalcToolCall("w_native"), textEvents("Native 修复完成。")],
      claudeCommand: fakeClaude,
      retry: { maxAutoRetries: 1, fallbackToNative: true },
      resultDecisions: [{ action: "merge" }],
    });
    expect(result.status).toBe("completed");
    expect(result.evidence?.verdict).toBe("verified");
    expect(result.evidence?.worker?.kind).toBe("native");
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]).toMatchObject({ workerKind: "claude", status: "error" });
    expect(result.attempts[1]).toMatchObject({ workerKind: "native", status: "verified" });
    expect(JSON.parse(result.attempts[0]!.evidenceJson!).verification.infraError).toContain("Claude Code 退出码 1");
    // The frozen contract keeps worker.kind=claude; only the retried attempt falls back.
    expect(logs.contracts[0]!.worker.kind).toBe("claude");

    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const events = ledger.listEvents({ runId: result.runId });
      const retryEvents = events.filter((event) => event.type === "decision.auto_retry");
      expect(retryEvents).toHaveLength(1);
      expect(retryEvents[0]!.payload).toMatchObject({
        failedAttemptId: result.attempts[0]!.id,
        nextWorker: "native",
        failedVerdict: "error",
        retryIndex: 1,
      });
      expect(events.filter((event) => event.type === "evidence.created")).toHaveLength(2);
    } finally {
      ledger.close();
    }
  });
});
