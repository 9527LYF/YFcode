import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isSafeId } from "@yfcode/contracts";
import { RuntimeError, UsageError } from "./errors.js";
import type { Redactor } from "./redactor.js";

export interface SessionEntry {
  type: string;
  at: string;
  payload: unknown;
}

const ENTRY_TYPE = /^[A-Za-z][A-Za-z0-9._-]*$/;

/**
 * Append-only JSONL session transcript (`~/.yf/sessions/<sessionId>.jsonl`).
 * Every payload is passed through the redactor before it touches disk.
 */
export class SessionLog {
  readonly sessionId: string;
  readonly filePath: string;
  readonly #redactor: Redactor;

  constructor(filePath: string, sessionId: string, redactor: Redactor) {
    if (!isSafeId(sessionId)) {
      throw new UsageError(`非法的 sessionId: ${JSON.stringify(sessionId)}`);
    }
    this.sessionId = sessionId;
    this.filePath = path.resolve(filePath);
    this.#redactor = redactor;
    mkdirSync(path.dirname(this.filePath), { recursive: true });
  }

  static forSession(sessionsDir: string, sessionId: string, redactor: Redactor): SessionLog {
    return new SessionLog(path.join(path.resolve(sessionsDir), `${sessionId}.jsonl`), sessionId, redactor);
  }

  append(type: string, payload: unknown = {}): SessionEntry {
    if (!ENTRY_TYPE.test(type)) {
      throw new UsageError(`非法的会话事件类型: ${JSON.stringify(type)}`);
    }
    const entry: SessionEntry = {
      type,
      at: new Date().toISOString(),
      payload: this.#redactor.redactValue(payload),
    };
    appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
    return entry;
  }

  readAll(): SessionEntry[] {
    if (!existsSync(this.filePath)) return [];
    const lines = readFileSync(this.filePath, "utf8").split(/\r?\n/);
    const entries: SessionEntry[] = [];
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      if (!line || line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        throw new RuntimeError(
          `会话日志 ${this.filePath} 第 ${index + 1} 行不是合法 JSON: ${(error as Error).message}`,
          { cause: error },
        );
      }
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        typeof (parsed as SessionEntry).type !== "string" ||
        typeof (parsed as SessionEntry).at !== "string" ||
        !("payload" in parsed)
      ) {
        throw new RuntimeError(`会话日志 ${this.filePath} 第 ${index + 1} 行结构不符合 {type, at, payload}`);
      }
      entries.push(parsed as SessionEntry);
    }
    return entries;
  }
}
