import { createHash } from "node:crypto";

/** Thrown when a value cannot be represented as deterministic JSON. */
export class CanonicalJsonError extends Error {
  override readonly name = "CanonicalJsonError";
}

function serialize(value: unknown, path: string, seen: Set<object>): string | undefined {
  if (value === null) return "null";

  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new CanonicalJsonError(`${path}: non-finite number is not allowed (${String(value)})`);
      }
      return JSON.stringify(value);
    case "undefined":
      return undefined;
    case "bigint":
    case "function":
    case "symbol":
      throw new CanonicalJsonError(`${path}: ${typeof value} is not allowed in canonical JSON`);
    case "object": {
      const objectValue = value as object;
      if (seen.has(objectValue)) {
        throw new CanonicalJsonError(`${path}: circular reference is not allowed`);
      }
      seen.add(objectValue);
      try {
        if (Array.isArray(value)) {
          const parts = value.map((item, index) => {
            const serialized = serialize(item, `${path}[${index}]`, seen);
            if (serialized === undefined) {
              throw new CanonicalJsonError(`${path}[${index}]: undefined array elements are not allowed`);
            }
            return serialized;
          });
          return `[${parts.join(",")}]`;
        }

        const prototype: unknown = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
          throw new CanonicalJsonError(`${path}: only plain objects are allowed in canonical JSON`);
        }

        const record = value as Record<string, unknown>;
        const keys = Object.keys(record).sort();
        const parts: string[] = [];
        for (const key of keys) {
          const serialized = serialize(record[key], `${path}.${key}`, seen);
          if (serialized === undefined) continue; // undefined object properties are omitted
          parts.push(`${JSON.stringify(key)}:${serialized}`);
        }
        return `{${parts.join(",")}}`;
      } finally {
        seen.delete(objectValue);
      }
    }
    default:
      throw new CanonicalJsonError(`${path}: unsupported value type`);
  }
}

/**
 * Deterministic JSON: object keys sorted recursively, arrays keep order,
 * undefined object properties omitted, compact separators, no whitespace.
 * Throws `CanonicalJsonError` for values JSON cannot round-trip deterministically.
 */
export function canonicalJson(value: unknown): string {
  const serialized = serialize(value, "$", new Set());
  if (serialized === undefined) {
    throw new CanonicalJsonError("$: top-level undefined is not allowed");
  }
  return serialized;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** `sha256:<64 lowercase hex>` over the canonical JSON of `value`. */
export function sha256Digest(value: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(value))}`;
}
