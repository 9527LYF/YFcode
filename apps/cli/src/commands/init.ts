import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { stringify as stringifyYaml } from "yaml";
import {
  ConfigError,
  DEFAULT_PROTECTED_PATH,
  parseProjectConfig,
  projectConfigPath,
  RuntimeError,
  type ProjectCommand,
  type ProjectConfig,
} from "@yfcode/core";

export interface InitOptions {
  cwd: string;
  yes?: boolean;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** Injectable confirmation for tests; when omitted an interactive TTY prompt is used. */
  confirm?: (question: string) => Promise<boolean> | boolean;
  isTTY?: boolean;
}

export interface InitResult {
  exitCode: number;
  configPath: string;
  created: boolean;
  gitInitialized: boolean;
}

const KNOWN_SCRIPTS = ["test", "lint", "typecheck", "build"] as const;

const LOCKFILES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "uv.lock",
  "poetry.lock",
  "Cargo.lock",
  "composer.lock",
  "Gemfile.lock",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function runGit(cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) {
    throw new RuntimeError(`无法运行 git: ${result.error.message}`, { hint: "请确认已安装 git 并在 PATH 中。" });
  }
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function detectPackageJson(cwd: string): { name?: string; scripts: Record<string, string>; packageManager?: string } {
  const file = path.join(cwd, "package.json");
  if (!existsSync(file)) return { scripts: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new ConfigError(`package.json 不是合法的 JSON: ${(error as Error).message}`, { cause: error });
  }
  if (!isRecord(parsed)) return { scripts: {} };
  const scripts: Record<string, string> = {};
  if (isRecord(parsed.scripts)) {
    for (const [key, value] of Object.entries(parsed.scripts)) {
      if (typeof value === "string") scripts[key] = value;
    }
  }
  return {
    name: typeof parsed.name === "string" && parsed.name.trim().length > 0 ? parsed.name.trim() : undefined,
    scripts,
    packageManager: typeof parsed.packageManager === "string" ? parsed.packageManager : undefined,
  };
}

function detectPackageManager(cwd: string, packageManagerField?: string): string {
  if (packageManagerField?.startsWith("pnpm@")) return "pnpm";
  if (packageManagerField?.startsWith("yarn@")) return "yarn";
  if (packageManagerField?.startsWith("npm@")) return "npm";
  if (packageManagerField?.startsWith("bun@")) return "bun";
  if (existsSync(path.join(cwd, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(path.join(cwd, "yarn.lock"))) return "yarn";
  if (existsSync(path.join(cwd, "package-lock.json"))) return "npm";
  if (existsSync(path.join(cwd, "bun.lockb")) || existsSync(path.join(cwd, "bun.lock"))) return "bun";
  return "pnpm";
}

function buildProjectConfig(cwd: string, source: ReturnType<typeof detectPackageJson>): ProjectConfig {
  const packageManager = detectPackageManager(cwd, source.packageManager);
  const commands: Record<string, ProjectCommand> = {};
  for (const scriptName of KNOWN_SCRIPTS) {
    const body = source.scripts[scriptName];
    if (body !== undefined && body.trim().length > 0) {
      commands[scriptName] = { argv: [packageManager, scriptName], timeoutSec: 300 };
    }
  }
  const verificationCommands = "test" in commands ? ["test"] : [];
  const protectedPaths = [DEFAULT_PROTECTED_PATH];
  for (const lockfile of LOCKFILES) {
    if (existsSync(path.join(cwd, lockfile)) && !protectedPaths.includes(lockfile)) {
      protectedPaths.push(lockfile);
    }
  }
  if (existsSync(path.join(cwd, ".github")) && !protectedPaths.includes(".github/**")) {
    protectedPaths.push(".github/**");
  }
  const name = source.name ?? path.basename(path.resolve(cwd)) ?? "project";
  return {
    version: 1,
    name,
    commands,
    verification: { commands: verificationCommands },
    protectedPaths,
    riskPaths: [],
  };
}

function renderProjectYaml(config: ProjectConfig): string {
  const header = [
    "# 由 yf init 生成（字段说明见 docs/v4-plan.md §16）",
    "# 可提交到仓库；verification.commands 只能引用 commands 中已定义的命令名。",
    "",
  ].join("\n");
  return `${header}${stringifyYaml(config, { lineWidth: 0 })}`;
}

async function defaultConfirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === "" || answer === "y" || answer === "yes";
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

function ensureGitRepository(cwd: string): { initialized: boolean; summary: string } {
  const inside = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.status === 0 && inside.stdout.trim() === "true") {
    const top = runGit(cwd, ["rev-parse", "--show-toplevel"]);
    const root = top.status === 0 ? top.stdout.trim() : cwd;
    return { initialized: false, summary: `已存在 git 仓库（${root}）` };
  }
  const init = runGit(cwd, ["init", "-b", "main"]);
  if (init.status !== 0) {
    const fallback = runGit(cwd, ["init"]);
    if (fallback.status !== 0) {
      throw new RuntimeError(`git init 失败: ${(init.stderr || fallback.stderr).trim()}`);
    }
  }
  return { initialized: true, summary: "已初始化 git 仓库（新仓库默认分支 main）" };
}

/**
 * `yf init`: ensure a git repo, detect project commands, and generate `.yf/project.yaml`.
 * Never overwrites an existing project config. Idempotent.
 */
export async function runInit(options: InitOptions): Promise<InitResult> {
  const cwd = path.resolve(options.cwd);
  const out = options.stdout ?? ((line: string) => console.log(line));
  const err = options.stderr ?? ((line: string) => console.error(line));

  let stat;
  try {
    stat = statSync(cwd);
  } catch {
    throw new RuntimeError(`目录不存在: ${cwd}`);
  }
  if (!stat.isDirectory()) throw new RuntimeError(`不是目录: ${cwd}`);

  const configPath = projectConfigPath(cwd);

  // Validate an existing config before touching anything else; never overwrite it.
  if (existsSync(configPath)) {
    try {
      parseProjectConfig(readFileSync(configPath, "utf8"), configPath);
    } catch (error) {
      if (error instanceof Error) {
        throw new ConfigError(`已有的 ${configPath} 无效，未做任何修改：${error.message}`, {
          hint: "请手动修正 .yf/project.yaml 后重试；yf init 不会覆盖已有配置。",
        });
      }
      throw error;
    }
    const git = ensureGitRepository(cwd);
    out(`✓ git 仓库：${git.summary}`);
    out(`✓ 项目配置已存在，保持不变：${path.relative(cwd, configPath)}`);
    return { exitCode: 0, configPath, created: false, gitInitialized: git.initialized };
  }

  const packageJson = detectPackageJson(cwd);
  const config = buildProjectConfig(cwd, packageJson);
  const yamlText = renderProjectYaml(config);
  // Validate what we generated so a broken file is never written.
  parseProjectConfig(yamlText, configPath);

  if (!options.yes) {
    out("即将写入 .yf/project.yaml：");
    out("");
    out(yamlText.trimEnd());
    out("");
    const interactive = options.isTTY ?? Boolean(process.stdin.isTTY);
    if (!options.confirm && !interactive) {
      err("非交互环境未写入配置；确认无误后使用 yf init --yes 写入。");
      return { exitCode: 1, configPath, created: false, gitInitialized: false };
    }
    const confirm = options.confirm ?? defaultConfirm;
    const accepted = await confirm("写入 .yf/project.yaml？[Y/n] ");
    if (!accepted) {
      err("已取消，未写入任何文件。");
      return { exitCode: 1, configPath, created: false, gitInitialized: false };
    }
  }

  const git = ensureGitRepository(cwd);
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(configPath, yamlText, "utf8");

  const detected = Object.keys(config.commands);
  out(`✓ git 仓库：${git.summary}`);
  out(
    detected.length > 0
      ? `✓ 识别到的命令：${detected.join(", ")}`
      : "! 未在 package.json 检测到 test / lint / typecheck / build 脚本；请手动编辑 .yf/project.yaml 的 commands。",
  );
  out(
    `✓ 已写入 ${path.relative(cwd, configPath)}（验证命令：${
      config.verification.commands.length > 0 ? config.verification.commands.join(", ") : "无（骨架将标为 needs_review）"
    }）`,
  );
  return { exitCode: 0, configPath, created: true, gitInitialized: git.initialized };
}
