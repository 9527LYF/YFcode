import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  loadProjectConfig,
  parseProjectConfig,
  projectConfigPath,
  PROJECT_CONFIG_RELATIVE_PATH,
} from "../src/index.js";

const tempDirs: string[] = [];
function tempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "yf-project-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const VALID = `
version: 1
name: demo
commands:
  test:
    argv: ["pnpm", "test"]
    timeoutSec: 300
  lint:
    argv: ["pnpm", "lint"]
verification:
  commands: ["test"]
protectedPaths:
  - "pnpm-lock.yaml"
`;

describe("parseProjectConfig", () => {
  it("parses a valid config and always protects .yf/**", () => {
    const config = parseProjectConfig(VALID);
    expect(config.name).toBe("demo");
    expect(config.commands.test).toEqual({ argv: ["pnpm", "test"], timeoutSec: 300 });
    expect(config.verification.commands).toEqual(["test"]);
    expect(config.protectedPaths).toEqual(["pnpm-lock.yaml", ".yf/**"]);
  });

  it("defaults missing verification.commands to an empty list and dedupes protected paths", () => {
    const config = parseProjectConfig(`
version: 1
name: demo
commands:
  test: { argv: ["pnpm", "test"] }
protectedPaths: [".yf/**", ".yf/**", "pnpm-lock.yaml"]
`);
    expect(config.verification.commands).toEqual([]);
    expect(config.protectedPaths).toEqual([".yf/**", "pnpm-lock.yaml"]);
  });

  it("rejects verification.commands that reference undefined commands", () => {
    const text = VALID.replace('commands: ["test"]', 'commands: ["test", "e2e"]');
    expect(() => parseProjectConfig(text)).toThrowError(ConfigError);
    expect(() => parseProjectConfig(text)).toThrow(/e2e/);
  });

  it("rejects unsafe or malformed argv values", () => {
    expect(() => parseProjectConfig('version: 1\nname: x\ncommands:\n  test: { argv: [] }\n')).toThrow(/argv/);
    expect(() => parseProjectConfig('version: 1\nname: x\ncommands:\n  test: { argv: ["rm -rf /"] }\n')).toThrow(
      /可执行文件名/,
    );
    expect(() => parseProjectConfig('version: 1\nname: x\ncommands:\n  test: { argv: ["../evil", "test"] }\n')).toThrow(
      /可执行文件名/,
    );
  });

  it("rejects invalid timeoutSec and unknown top-level keys", () => {
    expect(() =>
      parseProjectConfig('version: 1\nname: x\ncommands:\n  test: { argv: ["pnpm", "test"], timeoutSec: 0 }\n'),
    ).toThrow(/timeoutSec/);
    expect(() => parseProjectConfig(`${VALID}\nextra: true\n`)).toThrow(/Unrecognized key|extra/i);
  });

  it("reports YAML syntax errors", () => {
    expect(() => parseProjectConfig("version: [oops")).toThrow(/不是合法的 YAML/);
  });

  it("parses an optional setup command and rejects malformed setup argv", () => {
    const withSetup = parseProjectConfig(`${VALID}\nsetup:\n  argv: ["pnpm", "install", "--frozen-lockfile"]\n  timeoutSec: 180\n`);
    expect(withSetup.setup).toEqual({ argv: ["pnpm", "install", "--frozen-lockfile"], timeoutSec: 180 });
    expect(() => parseProjectConfig(`${VALID}\nsetup:\n  argv: []\n`)).toThrow(/argv/);
    expect(() => parseProjectConfig(`${VALID}\nsetup:\n  argv: ["rm -rf /"]\n`)).toThrow(/可执行文件名/);
  });
});

describe("loadProjectConfig", () => {
  it("loads .yf/project.yaml from a repository root", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".yf"), { recursive: true });
    writeFileSync(projectConfigPath(repo), VALID, "utf8");
    expect(PROJECT_CONFIG_RELATIVE_PATH).toBe(path.join(".yf", "project.yaml"));
    const config = loadProjectConfig(repo);
    expect(config.name).toBe("demo");
  });

  it("gives a readable error with a yf init hint when the file is missing", () => {
    const repo = tempRepo();
    try {
      loadProjectConfig(repo);
      expect.unreachable("expected loadProjectConfig to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).exitCode).toBe(2);
      expect((error as ConfigError).message).toContain(path.join(".yf", "project.yaml"));
      expect((error as ConfigError).hint).toContain("yf init");
    }
  });
});
