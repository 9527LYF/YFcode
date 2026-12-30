import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  defaultPolicyConfig,
  loadPolicyConfig,
  normalizePolicyCommandClass,
  parsePolicyConfig,
  policyConfigPath,
  savePolicyConfig,
  UsageError,
} from "../src/index.js";

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "yf-policy-config-"));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("project policy config (.yf/policy.yaml)", () => {
  it("defaults to an empty whitelist when the file is missing", () => {
    const repo = tempDir();
    expect(loadPolicyConfig(repo)).toEqual(defaultPolicyConfig());
    expect(loadPolicyConfig(repo).approvals.commands).toEqual([]);
  });

  it("normalizes, deduplicates and sorts command classes", () => {
    const parsed = parsePolicyConfig(
      ["version: 1", "approvals:", "  commands:", '    - "PNPM   Test"', '    - "pnpm test"', '    - "pytest"', ""].join("\n"),
    );
    expect(parsed).toEqual({ version: 1, approvals: { commands: ["pnpm test", "pytest"] } });
    expect(normalizePolicyCommandClass("  GIT   Status ")).toBe("git status");
  });

  it("rejects malformed YAML, unknown fields and invalid command classes", () => {
    expect(() => parsePolicyConfig("version: [")).toThrow(ConfigError);
    expect(() => parsePolicyConfig("version: 2\napprovals:\n  commands: []\n")).toThrow(ConfigError);
    expect(() => parsePolicyConfig("version: 1\napprovals:\n  commands: []\nextra: true\n")).toThrow(ConfigError);
    expect(() => parsePolicyConfig("version: 1\napprovals:\n  commands: [\"pnpm test --run\"]\n")).toThrow(UsageError);
    expect(() => normalizePolicyCommandClass("pnpm test && echo hi")).toThrow(UsageError);
    expect(() => normalizePolicyCommandClass("pnpm -C app test")).toThrow(UsageError);
    expect(() => normalizePolicyCommandClass("   ")).toThrow(UsageError);
  });

  it("saves a commented YAML file and round-trips through loadPolicyConfig", () => {
    const repo = tempDir();
    mkdirSync(path.join(repo, ".yf"), { recursive: true });
    const file = savePolicyConfig(repo, { version: 1, approvals: { commands: ["PNPM test", "pytest"] } });
    expect(file).toBe(policyConfigPath(repo));
    const text = readFileSync(file, "utf8");
    expect(text).toContain("# 由 yf policy 管理");
    expect(loadPolicyConfig(repo).approvals.commands).toEqual(["pnpm test", "pytest"]);

    writeFileSync(file, "version: 1\napprovals:\n  commands: not-an-array\n", "utf8");
    expect(() => loadPolicyConfig(repo)).toThrow(ConfigError);
  });
});
