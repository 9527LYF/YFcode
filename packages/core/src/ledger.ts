import Database from "better-sqlite3";
import {
  eventPayloadSchema,
  eventTypeSchema,
  newId,
  type AttemptStatus,
  type BatchCeiling,
  type BatchStatus,
  type ConcreteWorkerKind,
  type EventPayload,
  type EventRecord,
  type EventType,
  type FlightPhase,
  type InboxItemState,
  type RunStatus,
  type TaskType,
  type TaskStatus,
} from "@yfcode/contracts";
import { RuntimeError } from "./errors.js";
import type { Redactor } from "./redactor.js";

const SCHEMA_VERSION = 2;

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_run_seq ON events(run_id, seq);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  goal TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  status TEXT NOT NULL,
  phase TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  flight_json TEXT,
  driver_model TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  contract_json TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks(run_id);

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  worker_kind TEXT NOT NULL,
  status TEXT NOT NULL,
  branch TEXT,
  worktree_path TEXT,
  base_commit TEXT,
  head_commit TEXT,
  session_id TEXT,
  evidence_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attempts_run ON attempts(run_id);
CREATE INDEX IF NOT EXISTS idx_attempts_task ON attempts(task_id);
`;

const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS inbox_items (
  id TEXT PRIMARY KEY,
  goal TEXT NOT NULL,
  task_type TEXT,
  paths_hint_json TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  run_id TEXT,
  batch_id TEXT,
  result_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbox_items_state ON inbox_items(state, created_at);
CREATE INDEX IF NOT EXISTS idx_inbox_items_batch ON inbox_items(batch_id);

CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  repo_root TEXT NOT NULL,
  item_ids_json TEXT NOT NULL,
  budget_minutes REAL NOT NULL,
  max_cost_usd REAL,
  concurrency INTEGER NOT NULL,
  ceiling_json TEXT NOT NULL,
  status TEXT NOT NULL,
  report_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_batches_repo ON batches(repo_root, created_at);
`;

export interface NewEvent {
  runId?: string | null;
  type: EventType;
  payload?: EventPayload;
  createdAt?: string;
}

export interface RunRow {
  id: string;
  goal: string;
  repoRoot: string;
  status: RunStatus;
  phase: FlightPhase;
  baseCommit: string;
  flightJson: string | null;
  driverModel: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskRow {
  id: string;
  runId: string;
  title: string;
  goal: string;
  contractJson: string | null;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AttemptRow {
  id: string;
  runId: string;
  taskId: string;
  workerKind: ConcreteWorkerKind;
  status: AttemptStatus;
  branch: string | null;
  worktreePath: string | null;
  baseCommit: string | null;
  headCommit: string | null;
  sessionId: string | null;
  evidenceJson: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InboxItemRow {
  id: string;
  goal: string;
  taskType: TaskType | null;
  pathsHint: string[];
  dependsOn: string[];
  state: InboxItemState;
  reason: string | null;
  runId: string | null;
  batchId: string | null;
  resultRef: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BatchRow {
  id: string;
  repoRoot: string;
  itemIds: string[];
  budgetMinutes: number;
  maxCostUsd: number | null;
  concurrency: number;
  ceiling: BatchCeiling;
  status: BatchStatus;
  reportJson: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AddInboxItemInput {
  id?: string;
  goal: string;
  taskType?: TaskType | null;
  pathsHint?: string[];
  dependsOn?: string[];
  state?: InboxItemState;
  reason?: string | null;
  runId?: string | null;
  batchId?: string | null;
  resultRef?: string | null;
  createdAt?: string;
}

export interface CreateBatchInput {
  id?: string;
  repoRoot: string;
  itemIds: string[];
  budgetMinutes: number;
  maxCostUsd?: number | null;
  concurrency: number;
  ceiling: BatchCeiling;
  status?: BatchStatus;
  reportJson?: string | null;
  createdAt?: string;
}

interface EventDbRow {
  seq: number;
  run_id: string | null;
  type: string;
  payload_json: string;
  created_at: string;
}

interface RunDbRow {
  id: string;
  goal: string;
  repo_root: string;
  status: string;
  phase: string;
  base_commit: string;
  flight_json: string | null;
  driver_model: string | null;
  created_at: string;
  updated_at: string;
}

interface TaskDbRow {
  id: string;
  run_id: string;
  title: string;
  goal: string;
  contract_json: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

interface AttemptDbRow {
  id: string;
  run_id: string;
  task_id: string;
  worker_kind: string;
  status: string;
  branch: string | null;
  worktree_path: string | null;
  base_commit: string | null;
  head_commit: string | null;
  session_id: string | null;
  evidence_json: string | null;
  created_at: string;
  updated_at: string;
}

interface InboxItemDbRow {
  id: string;
  goal: string;
  task_type: string | null;
  paths_hint_json: string;
  depends_on_json: string;
  state: string;
  reason: string | null;
  run_id: string | null;
  batch_id: string | null;
  result_ref: string | null;
  created_at: string;
  updated_at: string;
}

interface BatchDbRow {
  id: string;
  repo_root: string;
  item_ids_json: string;
  budget_minutes: number;
  max_cost_usd: number | null;
  concurrency: number;
  ceiling_json: string;
  status: string;
  report_json: string | null;
  created_at: string;
  updated_at: string;
}

function parseStringArray(json: string): string[] {
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export interface ListEventsFilter {
  runId?: string;
  afterSeq?: number;
  limit?: number;
}

export interface LedgerOptions {
  /** When provided, every event payload and row value is passed through the redactor before hitting SQLite. */
  redactor?: Redactor;
}

/**
 * Minimal durable ledger for the skeleton (v4-plan §14):
 * append-only events + run/task/attempt projections in SQLite (WAL).
 * No outbox lanes, idempotency receipt table or crash-replay machinery yet.
 */
export class Ledger {
  readonly dbFile: string;
  readonly #db: Database.Database;
  readonly #redactor?: Redactor;

  constructor(dbFile: string, options: LedgerOptions = {}) {
    this.dbFile = dbFile;
    this.#redactor = options.redactor;
    let db: Database.Database | undefined;
    try {
      db = new Database(dbFile);
      db.pragma("journal_mode = WAL");
      db.pragma("foreign_keys = ON");
      db.pragma("busy_timeout = 5000");
      this.#migrate(db);
    } catch (error) {
      try {
        db?.close();
      } catch {
        // Ignore failures while closing a half-opened database.
      }
      if (error instanceof RuntimeError) throw error;
      throw new RuntimeError(`无法打开事件账本 ${dbFile}: ${(error as Error).message}`, { cause: error });
    }
    this.#db = db;
  }

  #migrate(db: Database.Database): void {
    const current = Number(db.pragma("user_version", { simple: true }));
    if (current > SCHEMA_VERSION) {
      throw new RuntimeError(
        `事件账本 ${this.dbFile} 的 schema 版本 ${current} 高于本程序支持的版本 ${SCHEMA_VERSION}，请升级 YFcode。`,
      );
    }
    if (current === SCHEMA_VERSION) return;
    if (current < 1) {
      db.transaction(() => {
        db.exec(SCHEMA_V1);
        db.pragma("user_version = 1");
      })();
    }
    if (current < 2) {
      db.transaction(() => {
        db.exec(SCHEMA_V2);
        db.pragma("user_version = 2");
      })();
    }
  }

  close(): void {
    this.#db.close();
  }

  /** Runs `fn` inside a single SQLite transaction (rolls back everything on throw). */
  withTransaction<T>(fn: () => T): T {
    return this.#db.transaction(fn)();
  }

  /**
   * Appends events and returns the stored records with monotonically increasing `seq`.
   * Must be called inside `withTransaction` together with projections to be atomic with them.
   */
  appendEvents(events: readonly NewEvent[]): EventRecord[] {
    if (events.length === 0) return [];
    const insert = this.#db.prepare(
      "INSERT INTO events (run_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)",
    );
    const run = this.#db.transaction((batch: readonly NewEvent[]) => {
      const appended: EventRecord[] = [];
      for (const event of batch) {
        const type = eventTypeSchema.parse(event.type);
        const rawPayload = eventPayloadSchema.parse(event.payload ?? {});
        const payload = this.#redact(rawPayload);
        const runId = event.runId ?? null;
        const createdAt = event.createdAt ?? new Date().toISOString();
        const info = insert.run(runId, type, JSON.stringify(payload), createdAt);
        appended.push({ seq: Number(info.lastInsertRowid), runId, type, payload, createdAt });
      }
      return appended;
    });
    return run(events);
  }

  listEvents(filter: ListEventsFilter = {}): EventRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filter.runId !== undefined) {
      conditions.push("run_id = ?");
      params.push(filter.runId);
    }
    if (filter.afterSeq !== undefined) {
      conditions.push("seq > ?");
      params.push(filter.afterSeq);
    }
    let sql = "SELECT seq, run_id, type, payload_json, created_at FROM events";
    if (conditions.length > 0) sql += ` WHERE ${conditions.join(" AND ")}`;
    sql += " ORDER BY seq ASC";
    if (filter.limit !== undefined) {
      sql += " LIMIT ?";
      params.push(filter.limit);
    }
    const rows = this.#db.prepare(sql).all(...params) as EventDbRow[];
    return rows.map((row) => this.#mapEvent(row));
  }

  #mapEvent(row: EventDbRow): EventRecord {
    const type = eventTypeSchema.parse(row.type);
    const payload = eventPayloadSchema.parse(JSON.parse(row.payload_json) as unknown);
    return { seq: row.seq, runId: row.run_id, type, payload, createdAt: row.created_at };
  }

  #redact<T>(value: T): T {
    return this.#redactor ? this.#redactor.redactValue(value) : value;
  }

  upsertRun(run: RunRow): void {
    this.#db
      .prepare(
        `INSERT INTO runs (id, goal, repo_root, status, phase, base_commit, flight_json, driver_model, created_at, updated_at)
         VALUES (@id, @goal, @repoRoot, @status, @phase, @baseCommit, @flightJson, @driverModel, @createdAt, @updatedAt)
         ON CONFLICT(id) DO UPDATE SET
           goal = excluded.goal,
           repo_root = excluded.repo_root,
           status = excluded.status,
           phase = excluded.phase,
           base_commit = excluded.base_commit,
           flight_json = excluded.flight_json,
           driver_model = excluded.driver_model,
           updated_at = excluded.updated_at`,
      )
      .run(this.#redact(run));
  }

  getRun(id: string): RunRow | undefined {
    const row = this.#db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunDbRow | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      goal: row.goal,
      repoRoot: row.repo_root,
      status: row.status as RunStatus,
      phase: row.phase as FlightPhase,
      baseCommit: row.base_commit,
      flightJson: row.flight_json,
      driverModel: row.driver_model,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listRuns(): RunRow[] {
    const rows = this.#db.prepare("SELECT * FROM runs ORDER BY created_at ASC, id ASC").all() as RunDbRow[];
    return rows.map((row) => this.getRun(row.id)).filter((run): run is RunRow => run !== undefined);
  }

  upsertTask(task: TaskRow): void {
    this.#db
      .prepare(
        `INSERT INTO tasks (id, run_id, title, goal, contract_json, status, created_at, updated_at)
         VALUES (@id, @runId, @title, @goal, @contractJson, @status, @createdAt, @updatedAt)
         ON CONFLICT(id) DO UPDATE SET
           run_id = excluded.run_id,
           title = excluded.title,
           goal = excluded.goal,
           contract_json = excluded.contract_json,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(this.#redact(task));
  }

  getTask(id: string): TaskRow | undefined {
    const row = this.#db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskDbRow | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      runId: row.run_id,
      title: row.title,
      goal: row.goal,
      contractJson: row.contract_json,
      status: row.status as TaskStatus,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listTasksByRun(runId: string): TaskRow[] {
    const rows = this.#db
      .prepare("SELECT id FROM tasks WHERE run_id = ? ORDER BY created_at ASC, id ASC")
      .all(runId) as Array<{ id: string }>;
    return rows.map((row) => this.getTask(row.id)).filter((task): task is TaskRow => task !== undefined);
  }

  upsertAttempt(attempt: AttemptRow): void {
    this.#db
      .prepare(
        `INSERT INTO attempts (id, run_id, task_id, worker_kind, status, branch, worktree_path, base_commit, head_commit, session_id, evidence_json, created_at, updated_at)
         VALUES (@id, @runId, @taskId, @workerKind, @status, @branch, @worktreePath, @baseCommit, @headCommit, @sessionId, @evidenceJson, @createdAt, @updatedAt)
         ON CONFLICT(id) DO UPDATE SET
           worker_kind = excluded.worker_kind,
           status = excluded.status,
           branch = excluded.branch,
           worktree_path = excluded.worktree_path,
           base_commit = excluded.base_commit,
           head_commit = excluded.head_commit,
           session_id = excluded.session_id,
           evidence_json = excluded.evidence_json,
           updated_at = excluded.updated_at`,
      )
      .run(this.#redact(attempt));
  }

  getAttempt(id: string): AttemptRow | undefined {
    const row = this.#db.prepare("SELECT * FROM attempts WHERE id = ?").get(id) as AttemptDbRow | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      runId: row.run_id,
      taskId: row.task_id,
      workerKind: row.worker_kind as ConcreteWorkerKind,
      status: row.status as AttemptStatus,
      branch: row.branch,
      worktreePath: row.worktree_path,
      baseCommit: row.base_commit,
      headCommit: row.head_commit,
      sessionId: row.session_id,
      evidenceJson: row.evidence_json,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listAttemptsByRun(runId: string): AttemptRow[] {
    const rows = this.#db
      .prepare("SELECT id FROM attempts WHERE run_id = ? ORDER BY created_at ASC, id ASC")
      .all(runId) as Array<{ id: string }>;
    return rows.map((row) => this.getAttempt(row.id)).filter((attempt): attempt is AttemptRow => attempt !== undefined);
  }

  // -------------------------------------------------------------------------
  // S1.3: Inbox items and batches
  // -------------------------------------------------------------------------

  addInboxItem(input: AddInboxItemInput): InboxItemRow {
    const now = input.createdAt ?? new Date().toISOString();
    const item: InboxItemRow = {
      id: input.id ?? newId("inbox"),
      goal: input.goal,
      taskType: input.taskType ?? null,
      pathsHint: [...(input.pathsHint ?? [])],
      dependsOn: [...(input.dependsOn ?? [])],
      state: input.state ?? "queued",
      reason: input.reason ?? null,
      runId: input.runId ?? null,
      batchId: input.batchId ?? null,
      resultRef: input.resultRef ?? null,
      createdAt: input.createdAt ?? now,
      updatedAt: input.createdAt ?? now,
    };
    this.upsertInboxItem(item);
    return item;
  }

  upsertInboxItem(item: InboxItemRow): void {
    const safe = this.#redact(item);
    this.#db
      .prepare(
        `INSERT INTO inbox_items (id, goal, task_type, paths_hint_json, depends_on_json, state, reason, run_id, batch_id, result_ref, created_at, updated_at)
         VALUES (@id, @goal, @taskType, @pathsHintJson, @dependsOnJson, @state, @reason, @runId, @batchId, @resultRef, @createdAt, @updatedAt)
         ON CONFLICT(id) DO UPDATE SET
           goal = excluded.goal,
           task_type = excluded.task_type,
           paths_hint_json = excluded.paths_hint_json,
           depends_on_json = excluded.depends_on_json,
           state = excluded.state,
           reason = excluded.reason,
           run_id = excluded.run_id,
           batch_id = excluded.batch_id,
           result_ref = excluded.result_ref,
           updated_at = excluded.updated_at`,
      )
      .run({
        id: safe.id,
        goal: safe.goal,
        taskType: safe.taskType,
        pathsHintJson: JSON.stringify(safe.pathsHint),
        dependsOnJson: JSON.stringify(safe.dependsOn),
        state: safe.state,
        reason: safe.reason,
        runId: safe.runId,
        batchId: safe.batchId,
        resultRef: safe.resultRef,
        createdAt: safe.createdAt,
        updatedAt: safe.updatedAt,
      });
  }

  getInboxItem(id: string): InboxItemRow | undefined {
    const row = this.#db.prepare("SELECT * FROM inbox_items WHERE id = ?").get(id) as InboxItemDbRow | undefined;
    return row ? this.#mapInboxItem(row) : undefined;
  }

  listInboxItems(filter: { state?: InboxItemState; batchId?: string } = {}): InboxItemRow[] {
    const conditions: string[] = [];
    const params: string[] = [];
    if (filter.state !== undefined) {
      conditions.push("state = ?");
      params.push(filter.state);
    }
    if (filter.batchId !== undefined) {
      conditions.push("batch_id = ?");
      params.push(filter.batchId);
    }
    let sql = "SELECT * FROM inbox_items";
    if (conditions.length > 0) sql += ` WHERE ${conditions.join(" AND ")}`;
    sql += " ORDER BY created_at ASC, rowid ASC";
    const rows = this.#db.prepare(sql).all(...params) as InboxItemDbRow[];
    return rows.map((row) => this.#mapInboxItem(row));
  }

  removeInboxItem(id: string): boolean {
    const info = this.#db.prepare("DELETE FROM inbox_items WHERE id = ?").run(id);
    return info.changes > 0;
  }

  #mapInboxItem(row: InboxItemDbRow): InboxItemRow {
    return {
      id: row.id,
      goal: row.goal,
      taskType: (row.task_type as TaskType | null) ?? null,
      pathsHint: parseStringArray(row.paths_hint_json),
      dependsOn: parseStringArray(row.depends_on_json),
      state: row.state as InboxItemState,
      reason: row.reason,
      runId: row.run_id,
      batchId: row.batch_id,
      resultRef: row.result_ref,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  createBatch(input: CreateBatchInput): BatchRow {
    const now = input.createdAt ?? new Date().toISOString();
    const batch: BatchRow = {
      id: input.id ?? newId("batch"),
      repoRoot: input.repoRoot,
      itemIds: [...input.itemIds],
      budgetMinutes: input.budgetMinutes,
      maxCostUsd: input.maxCostUsd ?? null,
      concurrency: input.concurrency,
      ceiling: {
        allowProtectedPaths: [...input.ceiling.allowProtectedPaths],
        allowNetwork: input.ceiling.allowNetwork,
        allowedCommands: [...input.ceiling.allowedCommands],
      },
      status: input.status ?? "created",
      reportJson: input.reportJson ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.upsertBatch(batch);
    return batch;
  }

  upsertBatch(batch: BatchRow): void {
    const safe = this.#redact(batch);
    this.#db
      .prepare(
        `INSERT INTO batches (id, repo_root, item_ids_json, budget_minutes, max_cost_usd, concurrency, ceiling_json, status, report_json, created_at, updated_at)
         VALUES (@id, @repoRoot, @itemIdsJson, @budgetMinutes, @maxCostUsd, @concurrency, @ceilingJson, @status, @reportJson, @createdAt, @updatedAt)
         ON CONFLICT(id) DO UPDATE SET
           repo_root = excluded.repo_root,
           item_ids_json = excluded.item_ids_json,
           budget_minutes = excluded.budget_minutes,
           max_cost_usd = excluded.max_cost_usd,
           concurrency = excluded.concurrency,
           ceiling_json = excluded.ceiling_json,
           status = excluded.status,
           report_json = excluded.report_json,
           updated_at = excluded.updated_at`,
      )
      .run({
        id: safe.id,
        repoRoot: safe.repoRoot,
        itemIdsJson: JSON.stringify(safe.itemIds),
        budgetMinutes: safe.budgetMinutes,
        maxCostUsd: safe.maxCostUsd,
        concurrency: safe.concurrency,
        ceilingJson: JSON.stringify(safe.ceiling),
        status: safe.status,
        reportJson: safe.reportJson,
        createdAt: safe.createdAt,
        updatedAt: safe.updatedAt,
      });
  }

  getBatch(id: string): BatchRow | undefined {
    const row = this.#db.prepare("SELECT * FROM batches WHERE id = ?").get(id) as BatchDbRow | undefined;
    return row ? this.#mapBatch(row) : undefined;
  }

  listBatches(repoRoot?: string): BatchRow[] {
    const rows = repoRoot !== undefined
      ? (this.#db.prepare("SELECT * FROM batches WHERE repo_root = ? ORDER BY created_at ASC, rowid ASC").all(repoRoot) as BatchDbRow[])
      : (this.#db.prepare("SELECT * FROM batches ORDER BY created_at ASC, rowid ASC").all() as BatchDbRow[]);
    return rows.map((row) => this.#mapBatch(row));
  }

  #mapBatch(row: BatchDbRow): BatchRow {
    let ceiling: BatchCeiling = { allowProtectedPaths: [], allowNetwork: false, allowedCommands: [] };
    try {
      const parsed = JSON.parse(row.ceiling_json) as Partial<BatchCeiling>;
      ceiling = {
        allowProtectedPaths: Array.isArray(parsed.allowProtectedPaths) ? parsed.allowProtectedPaths.filter((item): item is string => typeof item === "string") : [],
        allowNetwork: parsed.allowNetwork === true,
        allowedCommands: Array.isArray(parsed.allowedCommands) ? parsed.allowedCommands.filter((item): item is string => typeof item === "string") : [],
      };
    } catch {
      // keep strict default ceiling if malformed
    }
    return {
      id: row.id,
      repoRoot: row.repo_root,
      itemIds: parseStringArray(row.item_ids_json),
      budgetMinutes: row.budget_minutes,
      maxCostUsd: row.max_cost_usd,
      concurrency: row.concurrency,
      ceiling,
      status: row.status as BatchStatus,
      reportJson: row.report_json,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
