import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FlightState } from "@yfcode/contracts";
import { Ledger, type AttemptRow, type RunRow } from "@yfcode/core";
import {
  loadRunShow,
  parseEvidenceJson,
  reconcileInterrupted,
  renderRunList,
  renderRunShow,
} from "../src/index.js";
import { dispatchCall, fixCalcToolCall, makeConvoyRepo, planDraft, planSubmitCall, runConvoyHarness, textEvents, type ConvoyRepoFixture } from "./helpers.js";

const tempDirs: string[] = [];
const fixtures: ConvoyRepoFixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDb(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "yf-orch-db-"));
  tempDirs.push(dir);
  return path.join(dir, "yf.db");
}

describe("reconcileInterrupted", () => {
  it("marks in-flight runs and attempts interrupted while leaving result_ready runs for resume", () => {
    const ledger = new Ledger(tempDb());
    const now = "2026-12-29T10:00:00.000Z";
    const flight = (runId: string, phase: FlightState["phase"]): FlightState => ({
      version: 1,
      runId,
      goal: "g",
      repoRoot: "D:\\repo",
      baseCommit: "a".repeat(40),
      phase,
      brain: { seat: "driver", model: "m" },
      contracts: [],
      attempts: [],
      decisions: [],
      openQuestions: [],
      pending: null,
      updatedAt: now,
    });
    const run = (id: string, status: RunRow["status"], phase: FlightState["phase"]): RunRow => ({
      id,
      goal: "g",
      repoRoot: "D:\\repo",
      status,
      phase,
      baseCommit: "a".repeat(40),
      flightJson: JSON.stringify(flight(id, phase)),
      driverModel: "m",
      createdAt: now,
      updatedAt: now,
    });
    const attempt = (id: string, runId: string, status: AttemptRow["status"]): AttemptRow => ({
      id,
      runId,
      taskId: "T1",
      workerKind: "native",
      status,
      branch: "b",
      worktreePath: "w",
      baseCommit: "a".repeat(40),
      headCommit: null,
      sessionId: null,
      evidenceJson: null,
      createdAt: now,
      updatedAt: now,
    });
    ledger.upsertRun(run("run_working", "working", "working"));
    ledger.upsertAttempt(attempt("attempt_running", "run_working", "running"));
    ledger.upsertAttempt(attempt("attempt_verified", "run_working", "verified"));
    ledger.upsertRun(run("run_saved", "result_ready", "result_ready"));
    ledger.upsertAttempt(attempt("attempt_saved", "run_saved", "verified"));

    expect(reconcileInterrupted(ledger)).toBe(1);
    const working = ledger.getRun("run_working")!;
    expect(working.status).toBe("interrupted");
    expect(working.phase).toBe("interrupted");
    expect((JSON.parse(working.flightJson!) as FlightState).phase).toBe("interrupted");
    expect(ledger.getAttempt("attempt_running")?.status).toBe("interrupted");
    expect(ledger.getAttempt("attempt_verified")?.status).toBe("verified");
    expect(ledger.getRun("run_saved")?.status).toBe("result_ready");
    expect(ledger.getAttempt("attempt_saved")?.status).toBe("verified");
    const events = ledger.listEvents({ runId: "run_working" });
    expect(events.some((event) => event.type === "state.changed" && event.payload.entity === "run" && event.payload.to === "interrupted")).toBe(true);
    expect(events.some((event) => event.type === "state.changed" && event.payload.entity === "attempt" && event.payload.id === "attempt_running")).toBe(true);
    // Idempotent second pass.
    expect(reconcileInterrupted(ledger)).toBe(0);
    ledger.close();
  });
});

describe("run listings and detail rendering", () => {
  it("renders FlightState summary, EvidenceBundle details and the event timeline for a saved run", async () => {
    const fixture = makeConvoyRepo();
    fixtures.push(fixture);
    const { result } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("已修复，等待用户决定。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复并自测通过。")],
      resultDecisions: [{ action: "save" }],
    });
    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const show = loadRunShow(ledger, result.runId)!;
      expect(show.run.status).toBe("result_ready");
      expect(show.flight?.phase).toBe("result_ready");
      expect(show.flight?.pending).toEqual({ type: "merge_decision", attemptId: result.attempts[0]!.id, evidenceId: result.evidence!.id });
      const text = renderRunShow(show);
      const verboseText = renderRunShow(show, { verbose: true });
      expect(verboseText.length).toBeGreaterThan(text.length);
      expect(verboseText).toContain('"frozenDigest":"sha256:');
      expect(text).toContain(`Run ${result.runId}`);
      expect(text).toContain("状态: result_ready");
      expect(text).toContain("修复 add 函数");
      expect(text).toContain(`合同 contract_${result.runId.slice(4, 8)}_T1_v1`);
      expect(text).toContain(result.evidence!.id);
      expect(text).toContain("命令 test: node tests/calc.test.js → exit 0");
      expect(text).toContain("verify.finished");
      expect(text).toContain("evidence.created");
      expect(text).toContain("事件时间线");
      expect(text).toContain("范围检查: withinAllowed");
      expect(text).toContain("tokens 22/9");

      const listText = renderRunList(ledger.listRuns());
      expect(listText).toContain(result.runId);
      expect(listText).toContain("result_ready");
      expect(parseEvidenceJson(result.attempts[0]!.evidenceJson ?? null)?.verdict).toBe("verified");
      expect(loadRunShow(ledger, "run_missing")).toBeNull();
    } finally {
      ledger.close();
    }
    expect(parseEvidenceJson("{not json")).toBeNull();
  });

  it("renderRunList explains when there are no runs", () => {
    expect(renderRunList([])).toBe("本仓库还没有任何 Run。");
  });
});
