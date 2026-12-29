import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, parseProjectConfig, projectConfigPath } from "@yfcode/core";
import { runInit } from "../src/commands/init.js";

const tempDirs: string[] = [];
function tempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "yf-init-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writePackageJson(dir: string, content: unknown): void {
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(content, null, 2), "utf8");
}

function isInsideGitWorkTree(dir: string): boolean {
  const output = execFileSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
  return output.trim() === "true";
}

describe("yf init", () => {
  it("initializes git, detects scripts and writes a valid .yf/project.yaml", async () => {
    const dir = tempRepo();
    writePackageJson(dir, {
      name: "demo-app",
      scripts: {
        test: "vitest run",
        lint: "eslint .",
        typecheck: "tsc --noEmit",
        build: "tsc",
        other: "echo hi",
      },
    });
    writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    mkdirSync(path.join(dir, ".github"));

    const lines: string[] = [];
    const result = await runInit({ cwd: dir, yes: true, stdout: (line) => lines.push(line) });

    expect(result).toMatchObject({ exitCode: 0, created: true, gitInitialized: true });
    expect(existsSync(path.join(dir, ".git"))).toBe(true);
    expect(isInsideGitWorkTree(dir)).toBe(true);
    expect(existsSync(projectConfigPath(dir))).toBe(true);

    const raw = readFileSync(projectConfigPath(dir), "utf8");
    expect(raw).toContain("# 由 yf init 生成");
    const config = parseProjectConfig(raw);
    expect(config.name).toBe("demo-app");
    expect(config.commands.test).toEqual({ argv: ["pnpm", "test"], timeoutSec: 300 });
    expect(config.commands.lint).toEqual({ argv: ["pnpm", "lint"], timeoutSec: 300 });
    expect(config.commands.typecheck?.argv).toEqual(["pnpm", "typecheck"]);
    expect(config.commands.build?.argv).toEqual(["pnpm", "build"]);
    expect(config.commands.other).toBeUndefined();
    expect(config.verification.commands).toEqual(["test"]);
    expect(config.protectedPaths).toEqual([".yf/**", "pnpm-lock.yaml", ".github/**"]);
    expect(lines.join("\n")).toContain("识别到的命令：test, lint, typecheck, build");
  });

  it("infers npm from package-lock.json and falls back to the directory name", async () => {
    const dir = tempRepo();
    writePackageJson(dir, { scripts: { test: "jest" } });
    writeFileSync(path.join(dir, "package-lock.json"), "{}\n", "utf8");
    const result = await runInit({ cwd: dir, yes: true, stdout: () => {} });
    expect(result.created).toBe(true);
    const config = parseProjectConfig(readFileSync(projectConfigPath(dir), "utf8"));
    expect(config.name).toBe(path.basename(dir));
    expect(config.commands.test?.argv).toEqual(["npm", "test"]);
    expect(config.protectedPaths).toContain("package-lock.json");
  });

  it("handles a directory without package.json or scripts", async () => {
    const dir = tempRepo();
    const lines: string[] = [];
    const result = await runInit({ cwd: dir, yes: true, stdout: (line) => lines.push(line) });
    expect(result.created).toBe(true);
    const config = parseProjectConfig(readFileSync(projectConfigPath(dir), "utf8"));
    expect(config.commands).toEqual({});
    expect(config.verification.commands).toEqual([]);
    expect(config.protectedPaths).toEqual([".yf/**"]);
    expect(lines.join("\n")).toContain("未在 package.json 检测到");
  });

  it("is idempotent and never overwrites an existing valid config", async () => {
    const dir = tempRepo();
    writePackageJson(dir, { name: "first", scripts: { test: "vitest" } });
    await runInit({ cwd: dir, yes: true, stdout: () => {} });
    const original = readFileSync(projectConfigPath(dir), "utf8");
    const edited = `${original}\n# user edit\n`;
    writeFileSync(projectConfigPath(dir), edited, "utf8");

    writePackageJson(dir, { name: "renamed", scripts: { test: "vitest", build: "tsc" } });
    const lines: string[] = [];
    const second = await runInit({ cwd: dir, yes: true, stdout: (line) => lines.push(line) });
    expect(second).toMatchObject({ exitCode: 0, created: false, gitInitialized: false });
    expect(readFileSync(projectConfigPath(dir), "utf8")).toBe(edited);
    expect(lines.join("\n")).toContain("保持不变");
  });

  it("refuses to overwrite an invalid existing config and leaves it untouched", async () => {
    const dir = tempRepo();
    mkdirSync(path.join(dir, ".yf"));
    writeFileSync(projectConfigPath(dir), "version: [broken", "utf8");
    await expect(runInit({ cwd: dir, yes: true, stdout: () => {} })).rejects.toBeInstanceOf(ConfigError);
    expect(readFileSync(projectConfigPath(dir), "utf8")).toBe("version: [broken");
  });

  it("reuses an existing git repository and reports it as such", async () => {
    const dir = tempRepo();
    execFileSync("git", ["init", "-b", "main", dir], { encoding: "utf8" });
    const lines: string[] = [];
    const result = await runInit({ cwd: dir, yes: true, stdout: (line) => lines.push(line) });
    expect(result).toMatchObject({ exitCode: 0, created: true, gitInitialized: false });
    expect(lines.join("\n")).toContain("已存在 git 仓库");
  });

  it("asks for confirmation interactively and writes only when accepted", async () => {
    const dir = tempRepo();
    writePackageJson(dir, { name: "ask", scripts: { test: "vitest" } });

    const preview: string[] = [];
    const rejected = await runInit({
      cwd: dir,
      stdout: (line) => preview.push(line),
      stderr: () => {},
      confirm: async () => false,
    });
    expect(rejected).toMatchObject({ exitCode: 1, created: false, gitInitialized: false });
    expect(existsSync(projectConfigPath(dir))).toBe(false);
    expect(preview.join("\n")).toContain("即将写入 .yf/project.yaml");

    const accepted = await runInit({ cwd: dir, stdout: () => {}, confirm: async () => true });
    expect(accepted).toMatchObject({ exitCode: 0, created: true, gitInitialized: true });
    expect(existsSync(projectConfigPath(dir))).toBe(true);
  });

  it("fails cleanly without --yes in a non-interactive environment", async () => {
    const dir = tempRepo();
    const errors: string[] = [];
    const result = await runInit({
      cwd: dir,
      isTTY: false,
      stdout: () => {},
      stderr: (line) => errors.push(line),
    });
    expect(result).toMatchObject({ exitCode: 1, created: false });
    expect(existsSync(projectConfigPath(dir))).toBe(false);
    expect(errors.join("\n")).toContain("--yes");
  });

  it("appends a custom protected path from an existing config without touching it", async () => {
    const dir = tempRepo();
    writePackageJson(dir, { name: "custom", scripts: { test: "vitest" } });
    await runInit({ cwd: dir, yes: true, stdout: () => {} });
    const raw = readFileSync(projectConfigPath(dir), "utf8");
    expect(parseProjectConfig(raw).protectedPaths).toEqual([".yf/**"]);
    appendFileSync(projectConfigPath(dir), "", "utf8");
  });
});
