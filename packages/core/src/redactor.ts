export const REDACTED = "[REDACTED]";

/**
 * Replaces registered secret values with `[REDACTED]` in any string or JSON-like value.
 * Secrets shorter than 4 characters are ignored to avoid mangling unrelated text.
 */
export class Redactor {
  readonly #secrets: string[] = [];

  register(secret: string | undefined | null): this {
    const value = secret?.trim();
    if (!value || value.length < 4) return this;
    if (!this.#secrets.includes(value)) {
      this.#secrets.push(value);
      // Longest first so overlapping secrets are fully masked.
      this.#secrets.sort((a, b) => b.length - a.length);
    }
    return this;
  }

  get size(): number {
    return this.#secrets.length;
  }

  redact(input: string): string {
    let output = input;
    for (const secret of this.#secrets) {
      if (output.includes(secret)) {
        output = output.split(secret).join(REDACTED);
      }
    }
    return output;
  }

  redactValue<T>(value: T): T {
    return this.#redactValue(value, new Set()) as T;
  }

  #redactValue(value: unknown, seen: Set<object>): unknown {
    if (typeof value === "string") return this.redact(value);
    if (value === null || typeof value !== "object") return value;
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => this.#redactValue(item, seen));
      }
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        // Dates and class instances are returned as-is; callers serialize them themselves.
        return value;
      }
      const output: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        output[key] = this.#redactValue(item, seen);
      }
      return output;
    } finally {
      seen.delete(value);
    }
  }
}
