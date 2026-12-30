import { afterEach, describe, expect, it } from "vitest";
import type { EvidenceBundle, FlightState } from "@yfcode/contracts";
import { Ledger } from "@yfcode/core";
import type { ModelGateway, ModelStreamEvent } from "@yfcode/engine";
import { loadRunShow, renderRunShow, runConvoy } from "../src/index.js";
import {
  ScriptedGateway,
  createFakeCodexCommand,
  dispatchCall,
  fixCalcToolCall,
  makeConvoyRepo,
  planDraft,
  planSubmitCall,
  runConvoyHarness,
  textEvents,
  toolCallEvents,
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
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function evidenceOf(json: string | null): EvidenceBundle {
  return JSON.parse(json ?? "null") as EvidenceBundle;
}

describe("S1.4 retry, usage, timing and active budget", () => {
  it("auto-retries a Codex error once with the native runner while keeping the codex contract and old error evidence", async () => {
    const fixture = repo();
    const fakeCodex = createFakeCodexCommand(`${fixture.base}/fake-bin`);
    process.env.FAKE_CODEX_MODE = "exit3";
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [
        planSubmitCall(planDraft({ workerKind: "codex" }), "d_plan"),
        dispatchCall("T1", undefined, "d_dispatch"),
        textEvents("自动回退 Native 后已完成。"),
      ],
      workerScript: [fixCalcToolCall("w_native"), textEvents("Native 修复完成。")],
      codexCommand: fakeCodex,
      retry: { maxAutoRetries: 1, fallbackToNative: true },
      resultDecisions: [{ action: "merge" }],
    });
    expect(result.status).toBe("completed");
    expect(result.evidence?.verdict).toBe("verified");
    expect(result.evidence?.worker?.kind).toBe("native");
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]).toMatchObject({ workerKind: "codex", status: "error" });
    expect(result.attempts[1]).toMatchObject({ workerKind: "native", status: "verified" });
    expect(evidenceOf(result.attempts[0]!.evidenceJson).verdict).toBe("error");
    expect(evidenceOf(result.attempts[0]!.evidenceJson).verification.infraError).toContain("Codex 退出码 3");
    expect(evidenceOf(result.attempts[1]!.evidenceJson).verdict).toBe("verified");
    // The frozen contract is unchanged; only the attempt worker kind fell back.
    expect(logs.contracts[0]!.worker.kind).toBe("codex");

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
      const flight = JSON.parse(ledger.getRun(result.runId)!.flightJson!) as FlightState;
      expect(flight.decisions.some((decision) => decision.type === "decision.auto_retry" && decision.by === "policy")).toBe(true);
      expect(flight.decisions.some((decision) => decision.type === "task.settled" && decision.detail.includes("verified"))).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it("does not retry forever: a native error gets one automatic retry and the second error is returned normally", async () => {
    const fixture = repo();
    const { result, workerGateway, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("两次都失败。")],
      workerScript: [],
      retry: { maxAutoRetries: 1, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts.map((attempt) => attempt.workerKind)).toEqual(["native", "native"]);
    expect(result.attempts.map((attempt) => attempt.status)).toEqual(["error", "error"]);
    expect(result.evidence?.verdict).toBe("error");
    expect(evidenceOf(result.attempts[0]!.evidenceJson).verdict).toBe("error");
    expect(evidenceOf(result.attempts[1]!.evidenceJson).verdict).toBe("error");
    expect(workerGateway.requests).toHaveLength(2);
    expect(logs.resultInputs).toHaveLength(1);
    expect(logs.resultInputs[0]!.verdict).toBe("error");
    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      expect(
        ledger.listEvents({ runId: result.runId }).filter((event) => event.type === "decision.auto_retry"),
      ).toHaveLength(1);
    } finally {
      ledger.close();
    }
  });

  it("does not auto-retry a rejected (code/test failure) attempt", async () => {
    const fixture = repo();
    const wrongFix = toolCallEvents("w1", "edit_file", {
      path: "src/calc.js",
      oldString: "exports.add = (a, b) => a - b;",
      newString: "exports.add = (a, b) => a * b;",
    });
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [
        planSubmitCall(planDraft()),
        dispatchCall("T1", undefined, "d1"),
        textEvents("第一次失败。"),
        dispatchCall("T1", "请改回加法", "d2"),
        textEvents("重做通过。"),
      ],
      workerScript: [wrongFix, textEvents("改成乘法。"), fixCalcToolCall("w2"), textEvents("改成加法。")],
      resultDecisions: [{ action: "rework", reason: "测试失败，请改为加法" }, { action: "merge" }],
    });
    expect(result.status).toBe("completed");
    expect(result.attempts).toHaveLength(2);
    expect(logs.resultInputs.map((input) => input.verdict)).toEqual(["rejected", "verified"]);
    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const events = ledger.listEvents({ runId: result.runId });
      expect(events.filter((event) => event.type === "decision.auto_retry")).toHaveLength(0);
      expect(events.filter((event) => event.type === "decision.rework")).toHaveLength(1);
    } finally {
      ledger.close();
    }
  });

  it("accumulates Driver/Worker tokens and timing into ConvoyResult, FlightState and runs show", async () => {
    const fixture = repo();
    const { result } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("完成。")],
      workerScript: [fixCalcToolCall(), textEvents("修复完成。")],
      resultDecisions: [{ action: "merge" }],
    });
    expect(result.usage).toEqual({
      driver: { inputTokens: 34, outputTokens: 14 },
      worker: { inputTokens: 22, outputTokens: 9 },
      total: { inputTokens: 56, outputTokens: 23 },
    });
    expect(result.timing.wallMs).toBeGreaterThanOrEqual(result.timing.activeMs);
    expect(result.timing.humanWaitMs).toBeGreaterThanOrEqual(0);
    expect(result.timing.activeMs).toBeGreaterThanOrEqual(0);
    expect(result.budgetExceeded).toBeUndefined();

    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const run = ledger.getRun(result.runId)!;
      const flight = JSON.parse(run.flightJson!) as FlightState;
      expect(flight.usage).toEqual({
        driverInputTokens: 34,
        driverOutputTokens: 14,
        workerInputTokens: 22,
        workerOutputTokens: 9,
      });
      expect(flight.timing?.wallMs).toBeGreaterThanOrEqual(0);
      const shown = renderRunShow(loadRunShow(ledger, result.runId)!);
      expect(shown).toContain("用量: Driver 34 in / 14 out · Worker 22 in / 9 out · 合计 56 in / 23 out");
      expect(shown).toContain("计时: wall ");
      expect(shown).toContain("humanWait ");
      expect(shown).toContain("active ");
    } finally {
      ledger.close();
    }
  });

  it("excludes human wait from the active budget while still failing a run whose active time exceeds the budget", async () => {
    const fixture = repo();
    const driverGateway = new ScriptedGateway([planSubmitCall(planDraft()), textEvents("好的，我调整计划。")]);
    const result = await runConvoy({
      repoRoot: fixture.repo,
      goal: "让计划被拒后结束",
      paths: fixture.paths,
      config: fixture.config,
      projectConfig: fixture.projectConfig,
      driverModel: "fake-driver",
      workerModel: "fake-worker",
      gatewayFor: (role) => (role === "driver" ? driverGateway : new ScriptedGateway([])),
      redactor: fixture.redactor,
      callbacks: {
        confirmPlan: async () => {
          await delay(1500);
          return { approved: false, reason: "先不派发" };
        },
        decideResult: async () => ({ action: "save" }),
        askUser: async () => "",
      },
      budget: { maxMinutes: 0.02 }, // 1200ms active budget; wall exceeds it only because of the 1500ms human wait
    });
    expect(result.status).toBe("completed");
    expect(result.exitCode).toBe(0);
    expect(result.budgetExceeded).toBeUndefined();
    expect(result.timing.humanWaitMs).toBeGreaterThanOrEqual(1400);
    expect(result.timing.wallMs).toBeGreaterThanOrEqual(result.timing.humanWaitMs);
    expect(result.timing.wallMs).toBeGreaterThan(1200);
    expect(result.timing.activeMs).toBeLessThan(1200);

    class SlowGateway implements ModelGateway {
      readonly provider = "fake";
      async *stream(): AsyncIterable<ModelStreamEvent> {
        await delay(250);
        for (const event of textEvents("done")) yield event;
      }
    }
    const slowFixture = repo();
    const exceeded = await runConvoy({
      repoRoot: slowFixture.repo,
      goal: "超预算",
      paths: slowFixture.paths,
      config: slowFixture.config,
      projectConfig: slowFixture.projectConfig,
      driverModel: "fake-driver",
      workerModel: "fake-worker",
      gatewayFor: () => new SlowGateway(),
      redactor: slowFixture.redactor,
      callbacks: {
        confirmPlan: async () => ({ approved: false }),
        decideResult: async () => ({ action: "save" }),
        askUser: async () => "",
      },
      budget: { maxMinutes: 0.002 }, // 120ms active budget; the 250ms streaming delay exceeds it
    });
    expect(exceeded.status).toBe("failed");
    expect(exceeded.exitCode).toBe(1);
    expect(exceeded.budgetExceeded).toBe(true);
    expect(exceeded.timing.activeMs).toBeGreaterThanOrEqual(240);
  });
});
