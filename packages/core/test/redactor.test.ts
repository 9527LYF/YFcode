import { describe, expect, it } from "vitest";
import { REDACTED, Redactor } from "../src/index.js";

describe("Redactor", () => {
  it("redacts every occurrence of registered secrets in strings", () => {
    const redactor = new Redactor().register("sk-canary-secret-123");
    expect(redactor.size).toBe(1);
    expect(redactor.redact("key=sk-canary-secret-123; again sk-canary-secret-123")).toBe(
      `key=${REDACTED}; again ${REDACTED}`,
    );
  });

  it("ignores empty and very short secrets and does not double-register", () => {
    const redactor = new Redactor().register("").register(undefined).register(null).register("abc");
    expect(redactor.size).toBe(0);
    redactor.register("long-secret").register("long-secret");
    expect(redactor.size).toBe(1);
  });

  it("masks overlapping secrets longest-first", () => {
    const redactor = new Redactor().register("secret-123").register("secret-123-extended");
    expect(redactor.redact("token secret-123-extended and secret-123")).toBe(`token ${REDACTED} and ${REDACTED}`);
  });

  it("redacts nested values without mutating the input", () => {
    const redactor = new Redactor().register("sk-canary-secret-123");
    const input = {
      header: "Bearer sk-canary-secret-123",
      list: ["ok", { nested: "sk-canary-secret-123" }],
      count: 3,
      flag: true,
      nothing: null,
    };
    const output = redactor.redactValue(input);
    expect(output).toEqual({
      header: `Bearer ${REDACTED}`,
      list: ["ok", { nested: REDACTED }],
      count: 3,
      flag: true,
      nothing: null,
    });
    expect(input.header).toBe("Bearer sk-canary-secret-123");
  });
});
