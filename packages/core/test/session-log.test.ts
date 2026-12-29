import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Redactor, RuntimeError, SessionLog, UsageError } from "../src/index.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "yf-session-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("SessionLog", () => {
  it("appends JSONL entries and reads them back in order", () => {
    const dir = tempDir();
    const log = SessionLog.forSession(path.join(dir, "sessions"), "session_abc123", new Redactor());
    log.append("session.started", { seat: "worker" });
    log.append("tool.called", { name: "read_file", args: { path: "a.ts" } });

    const entries = log.readAll();
    expect(entries.map((entry) => entry.type)).toEqual(["session.started", "tool.called"]);
    expect(entries[1]?.payload).toEqual({ name: "read_file", args: { path: "a.ts" } });
    for (const entry of entries) expect(Number.isNaN(Date.parse(entry.at))).toBe(false);
  });

  it("redacts secrets before anything touches disk", () => {
    const dir = tempDir();
    const redactor = new Redactor().register("sk-canary-secret-123");
    const log = SessionLog.forSession(dir, "session_redact", redactor);
    log.append("model.request", { headers: { authorization: "Bearer sk-canary-secret-123" } });

    const raw = readFileSync(log.filePath, "utf8");
    expect(raw).not.toContain("sk-canary-secret-123");
    expect(raw).toContain("[REDACTED]");
    expect(log.readAll()[0]?.payload).toEqual({ headers: { authorization: "Bearer [REDACTED]" } });
  });

  it("returns an empty list when the session file does not exist yet", () => {
    const dir = tempDir();
    const log = new SessionLog(path.join(dir, "missing.jsonl"), "session_missing", new Redactor());
    expect(log.readAll()).toEqual([]);
  });

  it("rejects unsafe session ids and malformed entry types", () => {
    const dir = tempDir();
    expect(() => new SessionLog(path.join(dir, "x.jsonl"), "../escape", new Redactor())).toThrow(UsageError);
    const log = SessionLog.forSession(dir, "session_ok", new Redactor());
    expect(() => log.append("bad type", {})).toThrow(UsageError);
  });

  it("reports the line number of a corrupted session log", () => {
    const dir = tempDir();
    const log = SessionLog.forSession(dir, "session_corrupt", new Redactor());
    log.append("session.started", {});
    writeFileSync(log.filePath, `${readFileSync(log.filePath, "utf8")}{not json}\n`, "utf8");
    expect(() => log.readAll()).toThrowError(RuntimeError);
    expect(() => log.readAll()).toThrow(/第 2 行/);
  });
});
