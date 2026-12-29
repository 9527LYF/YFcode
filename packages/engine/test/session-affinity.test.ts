import { describe, expect, it } from "vitest";
import { createSessionAffinity } from "../src/index.js";

describe("createSessionAffinity", () => {
  it("mints unique OpenCode-style session ids", () => {
    const first = createSessionAffinity();
    const second = createSessionAffinity();
    expect(first).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(second).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(first).not.toBe(second);
  });
});
