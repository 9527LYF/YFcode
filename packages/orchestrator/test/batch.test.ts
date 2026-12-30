import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EvidenceBundle } from "@yfcode/contracts";
import { Ledger } from "@yfcode/core";
import type { ModelStreamEvent } from "@yfcode/engine";
import {
  evaluateBatchConcurrency,
  pathsHintsOverlap,
  runBatch,
  type ConvoyResult,
  type RunConvoyOptions,
} from "../src/index.js";
import {
  ScriptedGateway,
  dispatchCall,
  fixCalcToolCall,
  makeConvoyRepo,
  planDraft,
  planSubmitCall,
  textEvents,
  type ConvoyRepoFixture,
} from "./helpers.js";

const fixtures: ConvoyRepoFixture[] = [];
const zeroMetrics = {
  usage: {
    driver: { inputTokens: 0, outputTokens: 0 },
    worker: { inputTokens: 0, outputTokens: 0 },
    total: { inputTokens: 0, outputTokens: 0 },
  },
  timing: { wallMs: 0, humanWaitMs: 0, activeMs: 0 },
};
function repo(): ConvoyRepoFixture {
  const fixture = makeConvoyRepo();
  fixtures.push(fixture);
  return fixture;
}
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function multiToolEvents(calls: Array<{ id: string; name: string; arguments: unknown }>): ModelStreamEvent[] {
  return [
    ...calls.map((call) => ({ type: "tool-call" as const, id: call.id, name: call.name, arguments: call.arguments })),
    { type: "usage", inputTokens: 15, outputTokens: 8 },
    { type: "finish", reason: "tool-calls" },
  ];
}

function addItems(fixture: ConvoyRepoFixture, items: Array<{ goal: string; pathsHint?: string[]; dependsOn?: string[] }>): string[] {
  const ledger = new Ledger(fixture.paths.dbFile);
  try {
    return items.map((item) => ledger.addInboxItem({ goal: item.goal, pathsHint: item.pathsHint ?? [], dependsOn: item.dependsOn ?? [] }).id);
  } finally {
    ledger.close();
  }
}

describe("BatchRunner", () => {
  it("drains three items unattended: two merged into the batch integration branch, one over-ceiling plan becomes needs_you without blocking the rest", async () => {
    const fixture = repo();
    const itemIds = addItems(fixture, [
      { goal: "A: 修复 add 函数", pathsHint: ["src/**"] },
      { goal: "B: 修改受保护的 package.json", pathsHint: ["package.json"] },
      { goal: "C: 修复 add 并新增 docs/c.md", pathsHint: ["docs/**"] },
    ]);
    const draftA = planDraft({ taskId: "TA", allowedPaths: ["src/**"], files: ["src/calc.js"] });
    const draftB = planDraft({
      taskId: "TB",
      allowedPaths: ["src/**", "package.json"],
      permissions: { allowProtectedPaths: ["package.json"], network: "off", allowedCommands: [] },
    });
    const draftC = planDraft({
      taskId: "TC",
      allowedPaths: ["src/**", "docs/**"],
      files: ["src/calc.js", "docs/c.md"],
      brief: "修复 src/calc.js 的 add，并创建 docs/c.md（内容 # C）。",
    });
    const driverGateway = new ScriptedGateway([
      planSubmitCall(draftA, "da_plan"),
      dispatchCall("TA", undefined, "da_dispatch"),
      textEvents("A 完成。"),
      planSubmitCall(draftB, "db_plan"),
      planSubmitCall(draftC, "dc_plan"),
      dispatchCall("TC", undefined, "dc_dispatch"),
      textEvents("C 完成。"),
    ]);
    const workerC = multiToolEvents([
      {
        id: "wc1",
        name: "edit_file",
        arguments: {
          path: "src/calc.js",
          oldString: "exports.add = (a, b) => a - b;",
          newString: "exports.add = (a, b) => a + b;",
        },
      },
      { id: "wc2", name: "write_file", arguments: { path: "docs/c.md", content: "# C\n" } },
    ]);
    const workerGateway = new ScriptedGateway([
      fixCalcToolCall("wa"),
      textEvents("A 完成。"),
      workerC,
      textEvents("C 完成。"),
    ]);
    const { report, batch } = await runBatch({
      repoRoot: fixture.repo,
      paths: fixture.paths,
      config: fixture.config,
      projectConfig: fixture.projectConfig,
      driverModel: "fake-driver",
      workerModel: "fake-worker",
      gatewayFor: (role) => (role === "driver" ? driverGateway : workerGateway),
      redactor: fixture.redactor,
      observerFor: () => undefined,
      budgetMinutes: 30,
      concurrency: 1,
      ceiling: { allowProtectedPaths: [], allowNetwork: false, allowedCommands: [] },
    });

    expect(batch.status).toBe("settled");
    expect(report.totals).toMatchObject({ items: 3, merged: 2, needsYou: 1, blocked: 0, failed: 0, queued: 0 });
    const [itemA, itemB, itemC] = report.items;
    expect(itemA).toMatchObject({ itemId: itemIds[0], state: "merged" });
    expect(itemB).toMatchObject({ itemId: itemIds[1], state: "needs_you" });
    expect(itemB!.reason).toContain("受保护路径 package.json");
    expect(itemC).toMatchObject({ itemId: itemIds[2], state: "merged" });
    expect(report.integration.mergedItemIds.sort()).toEqual([itemIds[0]!, itemIds[2]!].sort());
    expect(report.integration.branch).toMatch(/^yf\/integration\/[0-9a-f]{4}$/);
    expect(report.integration.integrationTestStatus).toBe("passed");
    expect(report.integration.integrationTest?.exitCode).toBe(0);
    expect(itemA!.tokens.input).toBeGreaterThan(0);
    expect(itemC!.tokens.output).toBeGreaterThan(0);
    expect(report.totals.tokensIn).toBeGreaterThan(0);
    expect(report.totals.humanWaitMs).toBe(0);
    expect(report.ceiling).toEqual({ allowProtectedPaths: [], allowNetwork: false, allowedCommands: [] });
    expect(driverGateway.remaining).toBe(0);
    expect(workerGateway.remaining).toBe(0);

    const integrationWorktree = report.integration.worktreePath!;
    expect(readFileSync(path.join(integrationWorktree, "src", "calc.js"), "utf8")).toContain("a + b");
    expect(readFileSync(path.join(integrationWorktree, "docs", "c.md"), "utf8")).toBe("# C\n");
    // Main checkout stays untouched; only the batch integration branch has the merges.
    expect(readFileSync(path.join(fixture.repo, "src", "calc.js"), "utf8")).toContain("a - b");
    expect(existsSync(path.join(fixture.repo, "docs", "c.md"))).toBe(false);

    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      expect(ledger.getInboxItem(itemIds[0]!)?.state).toBe("merged");
      expect(ledger.getInboxItem(itemIds[1]!)?.state).toBe("needs_you");
      expect(ledger.getInboxItem(itemIds[2]!)?.state).toBe("merged");
      expect(ledger.getBatch(batch.id)?.reportJson).not.toBeNull();
      const batchEvents = ledger.listEvents({ runId: batch.id }).map((event) => event.type);
      expect(batchEvents).toEqual(
        expect.arrayContaining(["batch.started", "batch.item_started", "batch.item_settled", "batch.settled", "batch.report_created"]),
      );
      const events = ledger.listEvents().map((event) => event.type);
      expect(events).toEqual(
        expect.arrayContaining([
          "policy.auto_approved",
          "policy.denied",
        ]),
      );
    } finally {
      ledger.close();
    }
  });

  it("propagates dependency failure as blocked(dependency_blocked) without invoking runConvoy for the dependent item", async () => {
    const fixture = repo();
    const ledger = new Ledger(fixture.paths.dbFile);
    const first = ledger.addInboxItem({ id: "inbox_dep_a", goal: "A fails" });
    const dependent = ledger.addInboxItem({ id: "inbox_dep_b", goal: "B depends on A", dependsOn: [first.id] });
    const independent = ledger.addInboxItem({ id: "inbox_dep_c", goal: "C independent" });
    ledger.close();
    const invoked: string[] = [];
    const fakeConvoy = async (options: RunConvoyOptions): Promise<ConvoyResult> => {
      invoked.push(options.goal);
      return {
        runId: `run_fake_${invoked.length}`,
        status: "cancelled",
        phase: "cancelled",
        attempts: [],
        exitCode: 1,
        needsYouReason: `fake needs_you for ${options.goal}`,
        ...zeroMetrics,
      };
    };
    const { report } = await runBatch({
      repoRoot: fixture.repo,
      paths: fixture.paths,
      config: fixture.config,
      projectConfig: fixture.projectConfig,
      driverModel: "fake-driver",
      workerModel: "fake-worker",
      gatewayFor: () => new ScriptedGateway([]),
      redactor: fixture.redactor,
      budgetMinutes: 30,
      concurrency: 1,
      ceiling: { allowProtectedPaths: [], allowNetwork: false, allowedCommands: [] },
      runConvoyImpl: fakeConvoy,
    });
    expect(invoked).toEqual(["A fails", "C independent"]);
    expect(report.items.find((item) => item.itemId === first.id)).toMatchObject({ state: "needs_you" });
    expect(report.items.find((item) => item.itemId === dependent.id)).toMatchObject({
      state: "blocked",
      reason: "dependency_blocked",
    });
    expect(report.items.find((item) => item.itemId === independent.id)).toMatchObject({ state: "needs_you" });
    const check = new Ledger(fixture.paths.dbFile);
    try {
      expect(check.getInboxItem(dependent.id)?.state).toBe("blocked");
      expect(check.getInboxItem(dependent.id)?.reason).toBe("dependency_blocked");
    } finally {
      check.close();
    }
  });

  it("stops starting new items when the batch budget is exhausted, leaving them queued and recording the flag", async () => {
    const fixture = repo();
    const ids = addItems(fixture, [{ goal: "one" }, { goal: "two" }, { goal: "three" }]);
    let fakeNow = Date.parse("2026-12-30T00:00:00.000Z");
    const invoked: string[] = [];
    const fakeConvoy = async (options: RunConvoyOptions): Promise<ConvoyResult> => {
      invoked.push(options.goal);
      fakeNow += 61_000;
      return {
        runId: "run_fake_budget",
        status: "result_ready",
        phase: "result_ready",
        attempts: [],
        exitCode: 0,
        ...zeroMetrics,
      };
    };
    const { report } = await runBatch({
      repoRoot: fixture.repo,
      paths: fixture.paths,
      config: fixture.config,
      projectConfig: fixture.projectConfig,
      driverModel: "fake-driver",
      workerModel: "fake-worker",
      gatewayFor: () => new ScriptedGateway([]),
      redactor: fixture.redactor,
      budgetMinutes: 1,
      maxCostUsd: 1.5,
      concurrency: 1,
      ceiling: { allowProtectedPaths: [], allowNetwork: false, allowedCommands: [] },
      now: () => fakeNow,
      runConvoyImpl: fakeConvoy,
    });
    expect(invoked).toEqual(["one"]);
    expect(report.budget.exhausted).toBe(true);
    expect(report.flags).toContain("budget_exhausted");
    expect(report.budget.maxCostUsd).toBe(1.5);
    expect(report.notes.join("\n")).toContain("订阅制费用 unknown");
    expect(report.items.map((item) => [item.itemId, item.state, item.reason])).toEqual([
      [ids[0], "failed", "worker_error"],
      [ids[1], "queued", "budget_exhausted"],
      [ids[2], "queued", "budget_exhausted"],
    ]);
    expect(report.totals.queued).toBe(2);
    const check = new Ledger(fixture.paths.dbFile);
    try {
      // Items never started remain queued in the ledger for a future batch.
      expect(check.getInboxItem(ids[1]!)?.state).toBe("queued");
      expect(check.getInboxItem(ids[2]!)?.state).toBe("queued");
    } finally {
      check.close();
    }
  });

  it("downgrades requested concurrency 2 unless every queued item has pairwise-disjoint non-empty pathsHint", async () => {
    const fixture = repo();
    addItems(fixture, [{ goal: "no hints 1" }, { goal: "no hints 2" }]);
    const fakeConvoy = async (options: RunConvoyOptions): Promise<ConvoyResult> => ({
      runId: `run_fake_${options.goal}`,
      status: "cancelled",
      phase: "cancelled",
      attempts: [],
      exitCode: 1,
      needsYouReason: "fake",
      ...zeroMetrics,
    });
    const { report } = await runBatch({
      repoRoot: fixture.repo,
      paths: fixture.paths,
      config: fixture.config,
      projectConfig: fixture.projectConfig,
      driverModel: "fake-driver",
      workerModel: "fake-worker",
      gatewayFor: () => new ScriptedGateway([]),
      redactor: fixture.redactor,
      budgetMinutes: 30,
      concurrency: 2,
      ceiling: { allowProtectedPaths: [], allowNetwork: false, allowedCommands: [] },
      runConvoyImpl: fakeConvoy,
    });
    expect(report.requestedConcurrency).toBe(2);
    expect(report.effectiveConcurrency).toBe(1);
    expect(report.concurrencyDowngradeReason).toContain("缺少 pathsHint");

    const mk = (id: string, pathsHint: string[]) => ({
      id,
      goal: id,
      taskType: null,
      pathsHint,
      dependsOn: [],
      state: "queued" as const,
      reason: null,
      runId: null,
      batchId: null,
      resultRef: null,
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
    });
    expect(evaluateBatchConcurrency([mk("a", ["src/a/**"]), mk("b", ["src/b/**"])], 2).effectiveConcurrency).toBe(2);
    expect(evaluateBatchConcurrency([mk("a", ["src/a/**"]), mk("b", ["src/a/x.ts"])], 2)).toMatchObject({
      effectiveConcurrency: 1,
      downgradeReason: expect.stringContaining("重叠"),
    });
    expect(pathsHintsOverlap("src/a/**", "src/b/**")).toBe(false);
    expect(pathsHintsOverlap("src/a/**", "src/a/x.ts")).toBe(true);
    expect(pathsHintsOverlap("**/*.md", "docs/a.md")).toBe(true);
  });
});
