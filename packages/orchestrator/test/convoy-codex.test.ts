import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Ledger } from "@yfcode/core";
import {
  createFakeCodexCommand,
  dispatchCall,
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
  delete process.env.FAKE_CODEX_MODE;
  delete process.env.FAKE_CODEX_LOG;
  delete process.env.FAKE_CODEX_HOST_MARKER;
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function codexPlan() {
  return planDraft({ workerKind: "codex", verificationCommands: ["test"] });
}

describe("Convoy orchestration with Codex worker adapter (fake codex CLI)", () => {
  it("success: codex worker edits the worktree, its changes are verified, version is shown, and merge lands on the integration branch", async () => {
    const fixture = repo();
    const fakeCodex = createFakeCodexCommand(path.join(fixture.base, "fake-bin"));
    const logFile = path.join(fixture.base, "fake-codex-call.json");
    process.env.FAKE_CODEX_MODE = "success";
    process.env.FAKE_CODEX_LOG = logFile;
    process.env.CODEX_THREAD_ID = "host-thread-should-be-stripped";

    const { result, workerGateway, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(codexPlan()), dispatchCall(), textEvents("Codex Worker 已完成修复，测试通过。")],
      workerScript: [],
      codexCommand: fakeCodex,
      resultDecisions: [{ action: "merge" }],
    });

    expect(workerGateway.requests).toHaveLength(0);
    expect(result.exitCode).toBe(0);
    expect(result.status).toBe("completed");
    expect(result.evidence?.verdict).toBe("verified");
    expect(result.evidence?.worker).toEqual({ kind: "codex", version: "0.180.0-fake" });
    expect(result.evidence?.verification.commands[0]).toMatchObject({ name: "test", exitCode: 0 });
    expect(result.evidence?.verification.scopeCheck.withinAllowed).toBe(true);
    expect(result.evidence?.changedFiles).toEqual([{ path: "src/calc.js", status: "modified", additions: 1, deletions: 1 }]);
    expect(result.evidence?.cost).toEqual({ tokensIn: 123, tokensOut: 45 });
    expect(result.attempts[0]).toMatchObject({ workerKind: "codex", status: "verified" });
    expect(result.attempts[0]?.sessionId).toBeTruthy();

    expect(logs.resultInputs[0]!.cardText).toContain("Worker: codex 0.180.0-fake");
    expect(logs.resultInputs[0]!.cardText).toContain("VERIFIED");
    expect(logs.resultInputs[0]!.cardText).toContain("✓ test");
    // Main checkout untouched.
    expect(readFileSync(path.join(fixture.repo, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");

    const call = JSON.parse(readFileSync(logFile, "utf8")) as {
      args: string[];
      prompt: string;
      hasOpenCodeKey: boolean;
      hasCodexThread: boolean;
    };
    expect(call.args.slice(0, 8)).toEqual([
      "exec",
      "--json",
      "-s",
      "workspace-write",
      "-c",
      'approval_policy="never"',
      "--cd",
      expect.stringContaining("attempt_"),
    ]);
    expect(call.args.at(-1)).toBe("-");
    expect(call.args).toEqual(expect.arrayContaining(["-m", "opencode-go/deepseek-v4.1-flash"]));
    expect(call.prompt).toContain("修复 add 函数");
    expect(call.prompt).toContain("allowedPaths");
    expect(call.prompt).toContain("只在当前工作区内活动");
    expect(call.hasOpenCodeKey).toBe(false);
    expect(call.hasCodexThread).toBe(false);

    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const events = ledger.listEvents({ runId: result.runId });
      const merge = events.find((event) => event.type === "merge.completed")!;
      const integrationWorktree = merge.payload.integrationWorktreePath as string;
      expect(readFileSync(path.join(integrationWorktree, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a + b;\n");
      const sessionFiles = readdirSync(fixture.paths.sessionsDir);
      let sawCodexSession = false;
      for (const file of sessionFiles) {
        const raw = readFileSync(path.join(fixture.paths.sessionsDir, file), "utf8");
        if (raw.includes('"workerKind":"codex"') && raw.includes('"type":"codex.event"')) sawCodexSession = true;
        expect(raw).not.toContain("sk-canary-secret-123");
      }
      expect(sawCodexSession).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it("out-of-range changes made by the codex worker are caught by scope check and need review", async () => {
    const fixture = repo();
    const fakeCodex = createFakeCodexCommand(path.join(fixture.base, "fake-bin"));
    process.env.FAKE_CODEX_MODE = "out-of-range";
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(codexPlan()), dispatchCall(), textEvents("Codex 的改动越界，需要人工复核。")],
      workerScript: [],
      codexCommand: fakeCodex,
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("needs_review");
    expect(result.evidence?.verification.verdict).toBe("needs_review");
    expect(result.evidence?.verification.commands[0]).toMatchObject({ name: "test", exitCode: 0 });
    expect(result.evidence?.verification.scopeCheck).toEqual({ withinAllowed: false, violations: ["README.md"], touchedProtected: [] });
    expect(result.evidence?.worker).toEqual({ kind: "codex", version: "0.180.0-fake" });
    expect(logs.resultInputs[0]!.cardText).toContain("NEEDS_REVIEW");
    expect(logs.resultInputs[0]!.cardText).toContain("Worker: codex 0.180.0-fake");
    expect(logs.resultInputs[0]!.cardText).toContain("越界");
  });

  it("non-zero codex exit becomes error evidence without running verification", async () => {
    const fixture = repo();
    const fakeCodex = createFakeCodexCommand(path.join(fixture.base, "fake-bin"));
    process.env.FAKE_CODEX_MODE = "exit3";
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(codexPlan()), dispatchCall(), textEvents("Codex 执行失败，未产生交付。")],
      workerScript: [],
      codexCommand: fakeCodex,
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("Codex 退出码 3");
    expect(result.evidence?.verification.commands).toEqual([]);
    expect(result.attempts[0]?.status).toBe("error");
    expect(result.attempts[0]?.workerKind).toBe("codex");
    expect(logs.resultInputs[0]!.verdict).toBe("error");
    expect(logs.resultInputs[0]!.cardText).toContain("ERROR");
  });

  it("codex timeout is enforced via limits.codexTimeoutSec and becomes error evidence", async () => {
    const fixture = repo();
    const fakeCodex = createFakeCodexCommand(path.join(fixture.base, "fake-bin"));
    process.env.FAKE_CODEX_MODE = "timeout";
    const started = Date.now();
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(codexPlan()), dispatchCall(), textEvents("Codex 超时，未产生交付。")],
      workerScript: [],
      codexCommand: fakeCodex,
      codexTimeoutSec: 1,
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("超时");
    expect(result.attempts[0]?.status).toBe("error");
    expect(logs.resultInputs[0]!.verdict).toBe("error");
  });

  it("reports a readable error when the codex executable is missing", async () => {
    const fixture = repo();
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(codexPlan()), dispatchCall(), textEvents("Codex CLI 不可用。")],
      workerScript: [],
      codexCommand: "yf-missing-codex-xyz",
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("Codex CLI 不可用");
    expect(logs.resultInputs[0]!.verdict).toBe("error");
  });
});
