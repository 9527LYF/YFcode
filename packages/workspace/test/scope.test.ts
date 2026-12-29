import { describe, expect, it } from "vitest";
import { checkScope } from "../src/index.js";

describe("checkScope", () => {
  it("accepts changes fully inside allowedPaths and outside protected patterns", () => {
    const result = checkScope(
      ["src/auth/login.ts", "tests/auth/login.test.ts"],
      ["src/auth/**", "tests/auth/**"],
      ["pnpm-lock.yaml", ".yf/**"],
    );
    expect(result).toEqual({ withinAllowed: true, violations: [], touchedProtected: [] });
  });

  it("reports files outside allowedPaths as violations", () => {
    const result = checkScope(
      ["src/auth/login.ts", "package.json", "src/billing/x.ts"],
      ["src/auth/**"],
      ["pnpm-lock.yaml"],
    );
    expect(result.withinAllowed).toBe(false);
    expect(result.violations).toEqual(["package.json", "src/billing/x.ts"]);
    expect(result.touchedProtected).toEqual([]);
  });

  it("flags protected files even when they also match allowedPaths", () => {
    const result = checkScope(["src/auth/config.protected.ts", "pnpm-lock.yaml"], ["src/auth/**", "pnpm-lock.yaml"], [
      "pnpm-lock.yaml",
      "**/*.protected.ts",
    ]);
    expect(result.withinAllowed).toBe(true);
    expect(result.touchedProtected).toEqual(["pnpm-lock.yaml", "src/auth/config.protected.ts"]);
  });

  it("treats parent traversal and de-duplicates sorted output", () => {
    const result = checkScope(["../outside.ts", "../outside.ts", "src\\auth\\a.ts"], ["src/auth/**"], []);
    expect(result.violations).toEqual(["../outside.ts"]);
    expect(result.touchedProtected).toEqual([]);
  });
});
