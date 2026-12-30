import { randomBytes } from "node:crypto";

export const ID_PREFIXES = [
  "run",
  "task",
  "contract",
  "attempt",
  "evt",
  "session",
  "evidence",
  "inbox",
  "batch",
  "gate",
] as const;

export type IdPrefix = (typeof ID_PREFIXES)[number];

/** Creates an opaque id such as `run_8f3a1c02d4e6`. */
export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

/** First four characters of the random part of an id (`run_8f3a1c...` → `8f3a`). */
export function shortId(id: string): string {
  const underscore = id.indexOf("_");
  const tail = underscore >= 0 ? id.slice(underscore + 1) : id;
  return tail.slice(0, 4);
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeId(value: string): boolean {
  return SAFE_ID.test(value);
}
