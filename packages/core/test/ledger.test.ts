import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EventType } from "@yfcode/contracts";
import {
  Ledger,
  Redactor,
  RuntimeError,
  type AttemptRow,
  type RunRow,
  type TaskRow,
} from "../src/index.js";

const tempDirs: string[] = [];
function tempDb(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "yf-ledger-"));
  tempDirs.push(dir);
  return path.join(dir, "yf.db");
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const now = "2026-12-29T10:00:00.000Z";

function sampleRun(id = "run_1"): RunRow {
  return {
    id,
    goal: "修复空密码登录",
    repoRoot: "D:\\demo",
    status: "planning",
    phase: "planning",
    baseCommit: "a".repeat(40),
    flightJson: null,
    driverModel: "deepseek-v4.1-flash",
    createdAt: now,
    updatedAt: now,
  };
}

function sampleTask(runId = "run_1", id = "T1"): TaskRow {
  return {
    id,
    runId,
    title: "修复登录",
    goal: "空密码返回 400",
    contractJson: null,
    status: "proposed",
    createdAt: now,
    updatedAt: now,
  };
}

function sampleAttempt(runId = "run_1", taskId = "T1", id = "attempt_1"): AttemptRow {
  return {
    id,
    runId,
    taskId,
    workerKind: "native",
    status: "created",
    branch: null,
    worktreePath: null,
    baseCommit: null,
    headCommit: null,
    sessionId: null,
    evidenceJson: null,
    createdAt: now,
    updatedAt: now,
  };
}

describe("Ledger events", () => {
  it("uses WAL journal mode and records schema version 2", () => {
    const dbFile = tempDb();
    const ledger = new Ledger(dbFile);
    ledger.close();
    const raw = new Database(dbFile, { readonly: true });
    expect(raw.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(Number(raw.pragma("user_version", { simple: true }))).toBe(2);
    raw.close();
  });

  it("appends events with monotonically increasing seq and returns stored records", () => {
    const ledger = new Ledger(tempDb());
    const appended = ledger.appendEvents([
      { runId: "run_1", type: "run.created", payload: { goal: "x" }, createdAt: now },
      { runId: "run_1", type: "state.changed", payload: { to: "planning" } },
      { runId: "run_2", type: "brain.switched", payload: { from: "a", to: "b" } },
    ]);
    expect(appended.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(appended[0]).toEqual({
      seq: 1,
      runId: "run_1",
      type: "run.created",
      payload: { goal: "x" },
      createdAt: now,
    });
    expect(Number.isNaN(Date.parse(appended[1]?.createdAt ?? ""))).toBe(false);

    const next = ledger.appendEvents([{ type: "state.changed", payload: {} }]);
    expect(next[0]?.seq).toBe(4);
    expect(next[0]?.runId).toBeNull();
    ledger.close();
  });

  it("filters events by runId, afterSeq and limit", () => {
    const ledger = new Ledger(tempDb());
    ledger.appendEvents([
      { runId: "run_1", type: "run.created" },
      { runId: "run_2", type: "run.created" },
      { runId: "run_1", type: "state.changed" },
      { runId: "run_1", type: "state.changed" },
    ]);
    expect(ledger.listEvents({ runId: "run_1" }).map((event) => event.seq)).toEqual([1, 3, 4]);
    expect(ledger.listEvents({ runId: "run_1", afterSeq: 1 }).map((event) => event.seq)).toEqual([3, 4]);
    expect(ledger.listEvents({ runId: "run_1", afterSeq: 1, limit: 1 }).map((event) => event.seq)).toEqual([3]);
    expect(ledger.listEvents({ afterSeq: 99 })).toEqual([]);
    ledger.close();
  });

  it("rejects unknown event types", () => {
    const ledger = new Ledger(tempDb());
    expect(() => ledger.appendEvents([{ type: "made.up" as EventType }])).toThrow();
    expect(ledger.listEvents()).toEqual([]);
    ledger.close();
  });

  it("is a no-op for an empty batch", () => {
    const ledger = new Ledger(tempDb());
    expect(ledger.appendEvents([])).toEqual([]);
    ledger.close();
  });
});

describe("Ledger transactions and projections", () => {
  it("commits events and projections atomically together", () => {
    const ledger = new Ledger(tempDb());
    ledger.withTransaction(() => {
      ledger.appendEvents([{ runId: "run_1", type: "run.created", payload: { goal: "x" }, createdAt: now }]);
      ledger.upsertRun(sampleRun());
    });
    expect(ledger.listEvents()).toHaveLength(1);
    expect(ledger.getRun("run_1")?.goal).toBe("修复空密码登录");
    ledger.close();
  });

  it("rolls back events and projections when the transaction throws", () => {
    const ledger = new Ledger(tempDb());
    expect(() =>
      ledger.withTransaction(() => {
        ledger.appendEvents([{ runId: "run_1", type: "run.created" }]);
        ledger.upsertRun(sampleRun());
        throw new Error("projection failed");
      }),
    ).toThrow("projection failed");
    expect(ledger.listEvents()).toEqual([]);
    expect(ledger.getRun("run_1")).toBeUndefined();

    // The ledger remains usable after rollback.
    ledger.withTransaction(() => {
      ledger.appendEvents([{ runId: "run_1", type: "run.created" }]);
      ledger.upsertRun(sampleRun());
    });
    expect(ledger.listEvents()).toHaveLength(1);
    ledger.close();
  });

  it("upserts runs, tasks and attempts and preserves createdAt on update", () => {
    const ledger = new Ledger(tempDb());
    ledger.upsertRun(sampleRun());
    ledger.upsertRun({ ...sampleRun(), status: "working", phase: "working", updatedAt: "2026-12-29T11:00:00.000Z" });
    const run = ledger.getRun("run_1");
    expect(run?.status).toBe("working");
    expect(run?.phase).toBe("working");
    expect(run?.createdAt).toBe(now);
    expect(run?.updatedAt).toBe("2026-12-29T11:00:00.000Z");
    expect(ledger.listRuns()).toHaveLength(1);

    ledger.upsertTask(sampleTask());
    ledger.upsertTask({ ...sampleTask(), status: "contracted", contractJson: '{"id":"contract_T1_v1"}' });
    expect(ledger.getTask("T1")?.status).toBe("contracted");
    expect(ledger.getTask("T1")?.contractJson).toBe('{"id":"contract_T1_v1"}');
    expect(ledger.listTasksByRun("run_1")).toHaveLength(1);
    expect(ledger.listTasksByRun("run_other")).toEqual([]);

    ledger.upsertAttempt(sampleAttempt());
    ledger.upsertAttempt({
      ...sampleAttempt(),
      status: "verified",
      branch: "yf/8f3a/T1/attempt_1",
      headCommit: "b".repeat(40),
      evidenceJson: '{"verdict":"verified"}',
    });
    expect(ledger.getAttempt("attempt_1")).toMatchObject({
      status: "verified",
      branch: "yf/8f3a/T1/attempt_1",
      headCommit: "b".repeat(40),
      workerKind: "native",
    });
    expect(ledger.listAttemptsByRun("run_1")).toHaveLength(1);
    ledger.close();
  });

  it("persists data across close and reopen", () => {
    const dbFile = tempDb();
    const first = new Ledger(dbFile);
    first.withTransaction(() => {
      first.appendEvents([{ runId: "run_1", type: "run.created", payload: { n: 1 } }]);
      first.upsertRun(sampleRun());
      first.upsertTask(sampleTask());
      first.upsertAttempt(sampleAttempt());
    });
    first.close();

    const second = new Ledger(dbFile);
    expect(second.listEvents()).toHaveLength(1);
    expect(second.getRun("run_1")?.status).toBe("planning");
    expect(second.getTask("T1")?.runId).toBe("run_1");
    expect(second.getAttempt("attempt_1")?.taskId).toBe("T1");
    expect(second.appendEvents([{ runId: "run_1", type: "state.changed" }])[0]?.seq).toBe(2);
    second.close();
  });

  it("refuses to open a ledger written by a newer schema version", () => {
    const dbFile = tempDb();
    const raw = new Database(dbFile);
    raw.pragma("user_version = 99");
    raw.close();
    expect(() => new Ledger(dbFile)).toThrowError(RuntimeError);
    expect(() => new Ledger(dbFile)).toThrow(/schema 版本/);
  });

  it("redacts secrets in event payloads and projections before they reach SQLite", () => {
    const dbFile = tempDb();
    const canary = "sk-canary-secret-123";
    const redactor = new Redactor().register(canary);
    const ledger = new Ledger(dbFile, { redactor });
    ledger.withTransaction(() => {
      ledger.appendEvents([{ runId: "run_1", type: "run.created", payload: { goal: `use key ${canary}`, nested: { header: `Bearer ${canary}` } } }]);
      ledger.upsertRun({ ...sampleRun(), goal: `goal with ${canary}` });
      ledger.upsertTask(sampleTask());
      ledger.upsertAttempt(sampleAttempt());
    });
    const events = ledger.listEvents();
    expect(JSON.stringify(events)).not.toContain(canary);
    expect(events[0]?.payload.goal).toContain("[REDACTED]");
    expect(ledger.getRun("run_1")?.goal).toContain("[REDACTED]");
    ledger.close();
    const raw = new Database(dbFile, { readonly: true });
    const eventRows = raw.prepare("SELECT payload_json FROM events").all() as Array<{ payload_json: string }>;
    const runRows = raw.prepare("SELECT goal FROM runs").all() as Array<{ goal: string }>;
    raw.close();
    expect(JSON.stringify(eventRows)).not.toContain(canary);
    expect(JSON.stringify(runRows)).not.toContain(canary);
  });

  it("throws a readable RuntimeError when the ledger path cannot be opened as a database", () => {
    const dbFile = tempDb();
    mkdirSync(dbFile);
    try {
      new Ledger(dbFile);
      expect.unreachable("expected Ledger to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(RuntimeError);
      expect((error as RuntimeError).message).toContain("无法打开事件账本");
      expect((error as RuntimeError).message).toContain(dbFile);
    }
  });

  it("migrates an existing v1 ledger in place to v2 without losing rows", () => {
    const dbFile = tempDb();
    const first = new Ledger(dbFile);
    first.upsertRun(sampleRun("run_v1"));
    first.close();
    const raw = new Database(dbFile);
    raw.exec("DROP TABLE inbox_items; DROP TABLE batches;");
    raw.pragma("user_version = 1");
    raw.close();

    const migrated = new Ledger(dbFile);
    expect(migrated.getRun("run_v1")?.id).toBe("run_v1");
    expect(migrated.listInboxItems()).toEqual([]);
    expect(migrated.listBatches()).toEqual([]);
    migrated.close();
    const check = new Database(dbFile, { readonly: true });
    expect(Number(check.pragma("user_version", { simple: true }))).toBe(2);
    const tables = check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
    expect(tables.map((row) => row.name)).toEqual(expect.arrayContaining(["inbox_items", "batches"]));
    check.close();
  });

  it("persists inbox items and batches with filters, ordering and redaction", () => {
    const dbFile = tempDb();
    const canary = "sk-canary-secret-123";
    const ledger = new Ledger(dbFile, { redactor: new Redactor().register(canary) });
    const first = ledger.addInboxItem({
      id: "inbox_first",
      goal: `fix secret ${canary}`,
      taskType: "bugfix",
      pathsHint: ["src/a/**"],
      createdAt: "2026-12-30T01:00:00.000Z",
    });
    const second = ledger.addInboxItem({
      id: "inbox_second",
      goal: "second",
      dependsOn: [first.id],
      createdAt: "2026-12-30T02:00:00.000Z",
    });
    expect(ledger.listInboxItems().map((item) => item.id)).toEqual(["inbox_first", "inbox_second"]);
    expect(ledger.getInboxItem(second.id)?.dependsOn).toEqual(["inbox_first"]);
    ledger.upsertInboxItem({ ...first, state: "needs_you", reason: `needs approval ${canary}` });
    expect(ledger.listInboxItems({ state: "needs_you" }).map((item) => item.id)).toEqual(["inbox_first"]);
    expect(ledger.getInboxItem("inbox_first")?.goal).not.toContain(canary);
    expect(ledger.getInboxItem("inbox_first")?.reason).not.toContain(canary);
    expect(ledger.removeInboxItem("inbox_second")).toBe(true);
    expect(ledger.getInboxItem("inbox_second")).toBeUndefined();

    const batch = ledger.createBatch({
      id: "batch_test",
      repoRoot: "D:\\demo",
      itemIds: ["inbox_first"],
      budgetMinutes: 15,
      maxCostUsd: 2.5,
      concurrency: 2,
      ceiling: { allowProtectedPaths: ["package.json"], allowNetwork: false, allowedCommands: ["pnpm test"] },
    });
    expect(ledger.getBatch(batch.id)).toMatchObject({
      id: "batch_test",
      status: "created",
      itemIds: ["inbox_first"],
      budgetMinutes: 15,
      maxCostUsd: 2.5,
      ceiling: { allowProtectedPaths: ["package.json"], allowNetwork: false, allowedCommands: ["pnpm test"] },
    });
    ledger.upsertBatch({ ...batch, status: "settled", reportJson: JSON.stringify({ version: 1, note: canary }) });
    const stored = ledger.getBatch("batch_test");
    expect(stored?.status).toBe("settled");
    expect(stored?.reportJson).not.toContain(canary);
    expect(ledger.listBatches("D:\\demo")).toHaveLength(1);
    expect(ledger.listBatches("D:\\other")).toHaveLength(0);
    ledger.close();
  });
});
