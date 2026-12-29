import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { projectConfigPath } from "@yfcode/core";
import { VERSION } from "../src/version.js";

const cliPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const tempDirs: string[] = [];
function tempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "yf-cli-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runCli(args: string[], cwd = repoRoot) {
  return spawnSync(process.execPath, ["--import", "tsx", cliPath, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, YF_HOME: path.join(cwd, ".yf-test-home") },
  });
}

describe("yf CLI", () => {
  it("prints the version with --version", () => {
    const result = runCli(["--version"]);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(VERSION);
  });

  it("runs init --yes against --cwd", () => {
    const dir = tempRepo();
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "cli-demo", scripts: { test: "vitest" } }));
    const result = runCli(["--cwd", dir, "init", "--yes"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("识别到的命令：test");
    expect(existsSync(projectConfigPath(dir))).toBe(true);
  });

  it("shows a readable error and exit code 2 for an invalid existing project config", () => {
    const dir = tempRepo();
    runCli(["--cwd", dir, "init", "--yes"]);
    writeFileSync(projectConfigPath(dir), "version: [broken", "utf8");
    const result = runCli(["--cwd", dir, "init", "--yes"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("错误：");
    expect(result.stderr).toContain("提示：");
  });
});
