import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UsageError } from "@yfcode/core";
import { runPolicyAllow, runPolicyList, runPolicyRevoke } from "../src/commands/policy.js";

const temps: string[] = [];
function tempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "yf-policy-cli-"));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function collect(): { text: string; write: (chunk: string) => void } {
  let text = "";
  return {
    get text() {
      return text;
    },
    write: (chunk: string) => {
      text += chunk;
    },
  };
}

describe("yf policy commands", () => {
  it("lists an empty whitelist, allows normalized classes into .yf/policy.yaml, lists and revokes them", () => {
    const repo = tempRepo();
    const list1 = collect();
    expect(runPolicyList({ cwd: repo, write: list1.write })).toBe(0);
    expect(list1.text).toContain("（空）");

    const allow = collect();
    expect(runPolicyAllow(["PNPM  Test", "pytest"], { cwd: repo, write: allow.write })).toBe(0);
    expect(allow.text).toContain("新增：pnpm test, pytest");
    const yaml = readFileSync(path.join(repo, ".yf", "policy.yaml"), "utf8");
    expect(yaml).toContain("commands:");
    expect(yaml).toContain("pnpm test");
    expect(yaml).toContain("pytest");

    const list2 = collect();
    runPolicyList({ cwd: repo, write: list2.write });
    expect(list2.text).toContain("- pnpm test");
    expect(list2.text).toContain("- pytest");

    const revoke = collect();
    expect(runPolicyRevoke(["pytest", "missing"], { cwd: repo, write: revoke.write })).toBe(0);
    expect(revoke.text).toContain("移除：pytest");
    expect(readFileSync(path.join(repo, ".yf", "policy.yaml"), "utf8")).not.toContain("pytest");
    expect(readFileSync(path.join(repo, ".yf", "policy.yaml"), "utf8")).toContain("pnpm test");
  });

  it("rejects invalid command classes and corrupted policy files", () => {
    const repo = tempRepo();
    expect(() => runPolicyAllow(["pnpm test --run"], { cwd: repo, write: () => {} })).toThrow(UsageError);
    expect(() => runPolicyList({ cwd: path.join(repo, "missing"), write: () => {} })).toThrow(/目录不存在/);
  });
});
