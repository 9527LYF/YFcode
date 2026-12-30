import Database from "better-sqlite3";
import {
  eventPayloadSchema,
  eventTypeSchema,
  type AttemptStatus,
  type ConcreteWorkerKind,
  type EventPayload,
  type EventRecord,
  type EventType,
  type FlightPhase,
  type RunStatus,
  type TaskStatus,
} from "@yfcode/contracts";
import { RuntimeError } from "./errors.js";
import type { Redactor } from "./redactor.js";

const SCHEMA_VERSION = 1;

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
    const migrate = db.transaction(() => {
      db.exec(SCHEMA_V1);
      db.pragma(`user_version = ${SCHEMA_VERSION}`);
    });
    migrate();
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
}
