import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Ledger } from "@yfcode/core";
import {
  createFakePiCommand,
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
  delete process.env.FAKE_PI_MODE;
  delete process.env.FAKE_PI_LOG;
  delete process.env.OPENCODE_API_KEY;
  delete process.env.GH_TOKEN;
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function piPlan(overrides: Parameters<typeof planDraft>[0] = {}) {
  return planDraft({ workerKind: "pi", verificationCommands: ["test"], ...overrides });
}

function setFakePiEnv(logFile: string, mode: string): void {
  process.env.FAKE_PI_MODE = mode;
  process.env.FAKE_PI_LOG = logFile;
  process.env.OPENCODE_API_KEY = "sk-canary-secret-123";
  process.env.GH_TOKEN = "ghp_canary_token";
}

interface FakePiCall {
  args: string[];
  prompt: string;
  cwd: string;
  hasOpenCodeKey: boolean;
  hasOtherSecret: boolean;
}

describe("Convoy orchestration with Pi worker adapter (fake pi CLI)", () => {
  it("success: pi worker edits the worktree, its changes are verified, version is shown, and merge lands on the integration branch", async () => {
    const fixture = repo();
    const fakePi = createFakePiCommand(path.join(fixture.base, "fake-bin"));
    const logFile = path.join(fixture.base, "fake-pi-call.json");
    setFakePiEnv(logFile, "success");

    const { result, workerGateway, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(piPlan()), dispatchCall(), textEvents("Pi Worker 已完成修复，测试通过。")],
      workerScript: [],
      piCommand: fakePi,
      resultDecisions: [{ action: "merge" }],
    });

    expect(workerGateway.requests).toHaveLength(0);
    expect(result.exitCode).toBe(0);
    expect(result.status).toBe("completed");
    expect(result.evidence?.verdict).toBe("verified");
    expect(result.evidence?.worker).toEqual({ kind: "pi", version: "1.12.0" });
    expect(result.evidence?.verification.commands[0]).toMatchObject({ name: "test", exitCode: 0 });
    expect(result.evidence?.verification.scopeCheck.withinAllowed).toBe(true);
    expect(result.evidence?.changedFiles).toEqual([{ path: "src/calc.js", status: "modified", additions: 1, deletions: 1 }]);
    expect(result.evidence?.cost).toEqual({ tokensIn: 100, tokensOut: 20 });
    expect(result.attempts[0]).toMatchObject({ workerKind: "pi", status: "verified" });
    expect(result.attempts[0]?.sessionId).toBeTruthy();

    expect(logs.resultInputs[0]!.cardText).toContain("Worker: pi 1.12.0");
    expect(logs.resultInputs[0]!.cardText).toContain("VERIFIED");
    expect(logs.resultInputs[0]!.cardText).toContain("✓ test");
    // Main checkout untouched.
    expect(readFileSync(path.join(fixture.repo, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");

    const call = JSON.parse(readFileSync(logFile, "utf8")) as FakePiCall;
    expect(call.args).toEqual(["--mode", "json", "-p", "--no-session", "--no-approve"]);
    expect(path.resolve(call.cwd).toLowerCase()).toContain("attempt_");
    expect(call.prompt).toContain("修复 add 函数");
    expect(call.prompt).toContain("allowedPaths");
    expect(call.prompt).toContain("只在当前工作区内活动");
    expect(call.hasOpenCodeKey).toBe(true);
    expect(call.hasOtherSecret).toBe(false);

    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const events = ledger.listEvents({ runId: result.runId });
      const merge = events.find((event) => event.type === "merge.completed")!;
      const integrationWorktree = merge.payload.integrationWorktreePath as string;
      expect(readFileSync(path.join(integrationWorktree, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a + b;\n");
      const sessionFiles = readdirSync(fixture.paths.sessionsDir);
      let sawPiSession = false;
      for (const file of sessionFiles) {
        const raw = readFileSync(path.join(fixture.paths.sessionsDir, file), "utf8");
        if (raw.includes('"workerKind":"pi"') && raw.includes('"type":"pi.event"')) sawPiSession = true;
        expect(raw).not.toContain("sk-canary-secret-123");
        expect(raw).not.toContain("ghp_canary_token");
      }
      expect(sawPiSession).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it("resolves workerKind=auto to pi when config.worker.default is pi", async () => {
    const fixture = repo();
    fixture.config.worker.default = "pi";
    const fakePi = createFakePiCommand(path.join(fixture.base, "fake-bin"));
    setFakePiEnv(path.join(fixture.base, "fake-pi-call.json"), "success");

    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(piPlan({ workerKind: "auto" })), dispatchCall(), textEvents("已由 Pi 完成。")],
      workerScript: [],
      piCommand: fakePi,
      resultDecisions: [{ action: "merge" }],
    });

    expect(logs.contracts[0]!.worker.kind).toBe("pi");
    expect(result.status).toBe("completed");
    expect(result.evidence?.verdict).toBe("verified");
    expect(result.evidence?.worker).toEqual({ kind: "pi", version: "1.12.0" });
    expect(result.attempts[0]).toMatchObject({ workerKind: "pi", status: "verified" });
  });

  it("out-of-range changes made by the pi worker are caught by scope check and need review", async () => {
    const fixture = repo();
    const fakePi = createFakePiCommand(path.join(fixture.base, "fake-bin"));
    setFakePiEnv(path.join(fixture.base, "fake-pi-call.json"), "out-of-range");
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(piPlan()), dispatchCall(), textEvents("Pi 的改动越界，需要人工复核。")],
      workerScript: [],
      piCommand: fakePi,
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("needs_review");
    expect(result.evidence?.verification.verdict).toBe("needs_review");
    expect(result.evidence?.verification.commands[0]).toMatchObject({ name: "test", exitCode: 0 });
    expect(result.evidence?.verification.scopeCheck).toEqual({ withinAllowed: false, violations: ["README.md"], touchedProtected: [] });
    expect(result.evidence?.worker).toEqual({ kind: "pi", version: "1.12.0" });
    expect(logs.resultInputs[0]!.cardText).toContain("NEEDS_REVIEW");
    expect(logs.resultInputs[0]!.cardText).toContain("Worker: pi 1.12.0");
    expect(logs.resultInputs[0]!.cardText).toContain("越界");
  });

  it("non-zero pi exit becomes error evidence without running verification", async () => {
    const fixture = repo();
    const fakePi = createFakePiCommand(path.join(fixture.base, "fake-bin"));
    setFakePiEnv(path.join(fixture.base, "fake-pi-call.json"), "exit1");
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(piPlan()), dispatchCall(), textEvents("Pi 执行失败，未产生交付。")],
      workerScript: [],
      piCommand: fakePi,
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("Pi 退出码 1");
    expect(result.evidence?.verification.infraError).toContain("simulated pi failure");
    expect(result.evidence?.verification.commands).toEqual([]);
    expect(result.attempts[0]?.status).toBe("error");
    expect(result.attempts[0]?.workerKind).toBe("pi");
    expect(logs.resultInputs[0]!.verdict).toBe("error");
    expect(logs.resultInputs[0]!.cardText).toContain("ERROR");
  });

  it("exit-0 with an error assistant message becomes error evidence with reported tokens", async () => {
    const fixture = repo();
    const fakePi = createFakePiCommand(path.join(fixture.base, "fake-bin"));
    setFakePiEnv(path.join(fixture.base, "fake-pi-call.json"), "error-result");
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(piPlan()), dispatchCall(), textEvents("Pi 返回错误结果，未产生交付。")],
      workerScript: [],
      piCommand: fakePi,
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("simulated pi error");
    expect(result.evidence?.verification.commands).toEqual([]);
    expect(result.evidence?.cost).toEqual({ tokensIn: 10, tokensOut: 2 });
    expect(result.attempts[0]?.status).toBe("error");
    expect(result.attempts[0]?.workerKind).toBe("pi");
    expect(logs.resultInputs[0]!.verdict).toBe("error");
  });

  it("pi timeout is enforced via limits.piTimeoutSec and becomes error evidence", async () => {
    const fixture = repo();
    const fakePi = createFakePiCommand(path.join(fixture.base, "fake-bin"));
    setFakePiEnv(path.join(fixture.base, "fake-pi-call.json"), "timeout");
    const started = Date.now();
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(piPlan()), dispatchCall(), textEvents("Pi 超时，未产生交付。")],
      workerScript: [],
      piCommand: fakePi,
      piTimeoutSec: 1,
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("超时");
    expect(result.attempts[0]?.status).toBe("error");
    expect(result.attempts[0]?.workerKind).toBe("pi");
    expect(logs.resultInputs[0]!.verdict).toBe("error");
  });

  it("reports a readable error when the pi executable is missing", async () => {
    const fixture = repo();
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(piPlan()), dispatchCall(), textEvents("Pi CLI 不可用。")],
      workerScript: [],
      piCommand: "yf-missing-pi-xyz",
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("Pi CLI 不可用");
    expect(result.attempts[0]?.workerKind).toBe("pi");
    expect(logs.resultInputs[0]!.verdict).toBe("error");
  });

  it("auto-retries a Pi error once with the native runner when fallbackToNative is enabled", async () => {
    const fixture = repo();
    const fakePi = createFakePiCommand(path.join(fixture.base, "fake-bin"));
    setFakePiEnv(path.join(fixture.base, "fake-pi-call.json"), "exit1");
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [
        planSubmitCall(piPlan(), "d_plan"),
        dispatchCall("T1", undefined, "d_dispatch"),
        textEvents("自动回退 Native 后已完成。"),
      ],
      workerScript: [fixCalcToolCall("w_native"), textEvents("Native 修复完成。")],
      piCommand: fakePi,
      retry: { maxAutoRetries: 1, fallbackToNative: true },
      resultDecisions: [{ action: "merge" }],
    });
    expect(result.status).toBe("completed");
    expect(result.evidence?.verdict).toBe("verified");
    expect(result.evidence?.worker?.kind).toBe("native");
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]).toMatchObject({ workerKind: "pi", status: "error" });
    expect(result.attempts[1]).toMatchObject({ workerKind: "native", status: "verified" });
    expect(JSON.parse(result.attempts[0]!.evidenceJson!).verification.infraError).toContain("Pi 退出码 1");
    // The frozen contract keeps worker.kind=pi; only the retried attempt falls back.
    expect(logs.contracts[0]!.worker.kind).toBe("pi");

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
