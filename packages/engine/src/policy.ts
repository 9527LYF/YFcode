import { realpathSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { PathOutsideError } from "./errors.js";
import { isGitMetadataPath, resolveInsideRoot } from "./path-utils.js";
import type { PolicyResult, ToolDefinition } from "./types.js";

const DANGEROUS_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  {
    pattern:
      /\brm\s+(?:-[A-Za-z]*r[A-Za-z]*f[A-Za-z]*|-[A-Za-z]*f[A-Za-z]*r[A-Za-z]*|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\b/i,
    label: "递归强制删除",
  },
  {
    pattern:
      /\bremove-item\b[^\r\n]*(?:-recurse\b[^\r\n]*-force\b|-force\b[^\r\n]*-recurse\b)/i,
    label: "PowerShell 递归强制删除",
  },
  { pattern: /\b(?:rd|rmdir)\s+\/s\b/i, label: "递归删除目录" },
  { pattern: /\bgit\s+push\b/i, label: "git push" },
  { pattern: /\bgit\s+reset\s+--hard\b/i, label: "git reset --hard" },
  { pattern: /\bgit\s+clean\s+-[A-Za-z]*f/i, label: "git clean -f" },
  {
    pattern:
      /\b(?:curl|wget|irm|iwr|invoke-webrequest|invoke-restmethod)\b[^\r\n|]*\|\s*(?:sh|bash|zsh|iex|invoke-expression|powershell|pwsh|python|node|cmd)\b/i,
    label: "下载内容直接交给解释器执行",
  },
  { pattern: /\bformat\s+[a-z]:/i, label: "格式化磁盘" },
  { pattern: /\b(?:shutdown|reboot)\b/i, label: "关机/重启" },
  { pattern: /\bchmod\s+-R\s+777\b/i, label: "chmod -R 777" },
  { pattern: /\bsudo\b/i, label: "sudo" },
];

/** Returns a human-readable label when the command matches the dangerous-command blacklist. */
export function dangerousCommandReason(command: string): string | undefined {
  for (const { pattern, label } of DANGEROUS_PATTERNS) {
    if (pattern.test(command)) return label;
  }
  return undefined;
}

const SHELL_CHAINING = /(&&|\|\||[;|`]|\$\(|\r|\n)/;

export function hasShellChaining(command: string): boolean {
  return SHELL_CHAINING.test(command);
}

/**
 * Class key for "always allow the same kind of command in this session".
 * Returns undefined for compound commands (shell chaining), which are therefore never remembered.
 */
export function commandCacheKey(command: string): string | undefined {
  const trimmed = command.trim();
  if (trimmed.length === 0 || hasShellChaining(trimmed)) return undefined;
  const tokens = trimmed.split(/\s+/);
  const firstToken = tokens[0];
  if (!firstToken) return undefined;
  const first = path.basename(firstToken.replace(/\\/g, "/")).toLowerCase();
  const second = tokens[1];
  if (second === undefined) return first;
  // Flags like `-e` / `-Command` / `-C` change what a command does; never remember them as a class.
  if (second.startsWith("-") || /[<>]/.test(second)) return undefined;
  if (second) {
    return `${first} ${second.toLowerCase()}`;
  }
  return first;
}

export interface ToolPolicyOptions {
  workspaceRoot: string;
  /** When provided, a write is only allowed if the root-relative POSIX path matches one of these globs. */
  allowedWriteGlobs?: string[];
  /** Root-relative globs that must never be modified (protected paths / mustNotEdit). */
  mustNotEditGlobs?: string[];
  /** Non-dangerous command classes (commandCacheKey form) that are pre-authorized without prompting. */
  preAuthorizedCommands?: string[];
}

/**
 * Evaluates every tool call before execution:
 *  - read: allowed inside the workspace root only
 *  - write: allowed inside the workspace root, except git internals
 *  - exec: session-allowlisted command classes are allowed; everything else asks;
 *          dangerous commands always ask and can never be remembered
 */
export class ToolPolicy {
  readonly workspaceRoot: string;
  readonly #sessionAllowed = new Set<string>();
  readonly #allowedWriteMatchers: Array<(input: string) => boolean> | null;
  readonly #mustNotEditMatchers: Array<(input: string) => boolean>;
  readonly #preAuthorized = new Set<string>();

  constructor(options: ToolPolicyOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    // Fail fast if the workspace root does not exist.
    realpathSync(this.workspaceRoot);
    const globOptions = { dot: true, nocase: process.platform === "win32" };
    this.#allowedWriteMatchers =
      options.allowedWriteGlobs === undefined
        ? null
        : options.allowedWriteGlobs.map((pattern) => picomatch(pattern, globOptions));
    this.#mustNotEditMatchers = (options.mustNotEditGlobs ?? []).map((pattern) => picomatch(pattern, globOptions));
    for (const commandClass of options.preAuthorizedCommands ?? []) {
      const normalized = commandClass.trim().toLowerCase();
      if (normalized.length > 0) this.#preAuthorized.add(normalized);
    }
  }

  evaluate(tool: Pick<ToolDefinition, "name" | "risk" | "getTargetPath" | "getCommand">, args: Record<string, unknown>): PolicyResult {
    if (tool.risk === "read" || tool.risk === "orchestrate") {
      const target = tool.getTargetPath?.(args);
      if (target !== undefined) {
        try {
          resolveInsideRoot(this.workspaceRoot, target);
        } catch (error) {
          if (error instanceof PathOutsideError) return { action: "deny", reason: error.message };
          throw error;
        }
      }
      return { action: "allow", reason: "只读访问工作区内路径" };
    }

    if (tool.risk === "write") {
      const target = tool.getTargetPath?.(args);
      if (target === undefined || target.trim().length === 0) {
        return { action: "deny", reason: `工具 ${tool.name} 缺少目标路径` };
      }
      let resolved;
      try {
        resolved = resolveInsideRoot(this.workspaceRoot, target);
      } catch (error) {
        if (error instanceof PathOutsideError) return { action: "deny", reason: error.message };
        throw error;
      }
      if (resolved.relativePath.length === 0) {
        return { action: "deny", reason: "不能把工作区根目录当作文件写入" };
      }
      if (isGitMetadataPath(resolved.relativePath)) {
        return { action: "deny", reason: `不能修改 git 内部文件: ${resolved.relativePath}` };
      }
      if (this.#mustNotEditMatchers.some((matcher) => matcher(resolved.relativePath))) {
        return { action: "deny", reason: `路径属于禁止修改范围（mustNotEdit/protectedPaths）: ${resolved.relativePath}` };
      }
      if (this.#allowedWriteMatchers !== null && !this.#allowedWriteMatchers.some((matcher) => matcher(resolved.relativePath))) {
        return { action: "deny", reason: `路径不在允许写入范围（allowedPaths）内: ${resolved.relativePath}` };
      }
      return { action: "allow", reason: `工作区内写入: ${resolved.relativePath}` };
    }

    // exec
    const command = tool.getCommand?.(args);
    if (command === undefined || command.trim().length === 0) {
      return { action: "deny", reason: `工具 ${tool.name} 缺少要执行的命令` };
    }
    const danger = dangerousCommandReason(command);
    if (danger) {
      return {
        action: "ask",
        reason: `危险命令（${danger}）需要人工确认`,
        danger: true,
        command,
      };
    }
    const cacheKey = commandCacheKey(command);
    if (cacheKey && this.#preAuthorized.has(cacheKey)) {
      return { action: "allow", reason: `已预授权命令类: ${cacheKey}` };
    }
    if (cacheKey && this.#sessionAllowed.has(cacheKey)) {
      return { action: "allow", reason: `本会话已允许同类命令: ${cacheKey}` };
    }
    return {
      action: "ask",
      reason: "执行命令需要人工确认",
      danger: false,
      command,
      ...(cacheKey === undefined ? {} : { cacheKey }),
    };
  }

  /** Remembers a non-dangerous command class for the lifetime of this policy instance only. */
  rememberCommand(cacheKey: string): void {
    if (cacheKey.trim().length > 0) this.#sessionAllowed.add(cacheKey);
  }

  isSessionAllowed(cacheKey: string): boolean {
    return this.#sessionAllowed.has(cacheKey);
  }

  listSessionAllowed(): string[] {
    return [...this.#sessionAllowed].sort();
  }

  listPreAuthorized(): string[] {
    return [...this.#preAuthorized].sort();
  }
}
