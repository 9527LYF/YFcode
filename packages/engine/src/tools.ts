import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import fg from "fast-glob";
import { z } from "zod";
import { resolveInsideRoot } from "./path-utils.js";
import { runShellCommand, scrubEnv } from "./shell.js";
import type { ToolContext, ToolDefinition, ToolExecutionResult } from "./types.js";

interface DefineToolInput<S extends z.ZodType> {
  name: string;
  description: string;
  inputSchema: S;
  risk: ToolDefinition["risk"];
  getTargetPath?: (args: z.infer<S>) => string | undefined;
  getCommand?: (args: z.infer<S>) => string | undefined;
  execute: (args: z.infer<S>, ctx: ToolContext) => Promise<ToolExecutionResult> | ToolExecutionResult;
}

export function defineTool<S extends z.ZodType>(input: DefineToolInput<S>): ToolDefinition {
  const { getTargetPath, getCommand, execute, ...rest } = input;
  return {
    ...rest,
    ...(getTargetPath
      ? { getTargetPath: (args: Record<string, unknown>) => getTargetPath(args as z.infer<S>) }
      : {}),
    ...(getCommand ? { getCommand: (args: Record<string, unknown>) => getCommand(args as z.infer<S>) } : {}),
    execute: (args: unknown, ctx: ToolContext) => execute(args as z.infer<S>, ctx),
  };
}

const IGNORE_PATTERNS = ["**/node_modules/**", "**/.git/**"];
const DEFAULT_READ_LINES = 200;
const MAX_READ_LINES = 2000;
const DEFAULT_GLOB_RESULTS = 500;
const DEFAULT_GREP_RESULTS = 100;
const MAX_GREP_RESULTS = 500;
const MAX_BASH_OUTPUT_CHARS = 8000;
const DEFAULT_BASH_TIMEOUT_SEC = 60;
const MAX_BASH_TIMEOUT_SEC = 600;

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function looksBinary(buffer: Buffer): boolean {
  const sampleLength = Math.min(buffer.length, 8192);
  for (let index = 0; index < sampleLength; index++) {
    if (buffer[index] === 0) return true;
  }
  return false;
}

const readFileSchema = z.object({
  path: z.string().min(1).describe("相对于工作区根目录的文件路径"),
  offset: z.number().int().min(1).optional().describe("起始行号（1 起，默认 1）"),
  limit: z.number().int().min(1).optional().describe("最多读取的行数（默认 200，最大 2000）"),
});

const writeFileSchema = z.object({
  path: z.string().min(1).describe("相对于工作区根目录的文件路径"),
  content: z.string().describe("写入的完整文本内容（UTF-8）"),
});

const editFileSchema = z.object({
  path: z.string().min(1).describe("相对于工作区根目录的文件路径"),
  oldString: z.string().min(1).describe("要被替换的原文（必须精确匹配）"),
  newString: z.string().describe("替换后的文本"),
  replaceAll: z.boolean().optional().describe("为 true 时替换所有匹配，否则必须唯一匹配"),
});

const globSchema = z.object({
  pattern: z.string().min(1).describe("glob 模式，例如 **/*.ts 或 src/**/*.test.ts"),
  maxResults: z.number().int().min(1).max(5000).optional(),
});

const grepSchema = z.object({
  pattern: z.string().min(1).describe("JavaScript 正则表达式"),
  glob: z.string().min(1).optional().describe("可选：只在这些文件里搜索（glob 模式）"),
  maxResults: z.number().int().min(1).max(MAX_GREP_RESULTS).optional(),
});

const bashSchema = z.object({
  command: z.string().min(1).describe("要执行的 shell 命令（Windows 为 PowerShell，其它平台为 bash）"),
  timeoutSec: z.number().int().min(1).max(MAX_BASH_TIMEOUT_SEC).optional().describe("超时秒数（默认 60，最大 600）"),
});

function resolveToolPath(ctx: ToolContext, inputPath: string) {
  return resolveInsideRoot(ctx.workspaceRoot, inputPath);
}

/** Built-in file and shell tools for the native worker seat. */
export function createWorkerTools(): ToolDefinition[] {
  return [
    defineTool({
      name: "read_file",
      description:
        "读取工作区内的文本文件，返回带行号的内容。大文件请用 offset/limit 分段读取。",
      inputSchema: readFileSchema,
      risk: "read",
      getTargetPath: (args) => args.path,
      execute: (args, ctx) => {
        const { absolutePath, relativePath } = resolveToolPath(ctx, args.path);
        if (!existsSync(absolutePath)) return { content: `文件不存在: ${relativePath}`, isError: true };
        const stat = statSync(absolutePath);
        if (stat.isDirectory()) return { content: `这是一个目录，不是文件: ${relativePath}`, isError: true };
        const buffer = readFileSync(absolutePath);
        if (looksBinary(buffer)) return { content: `看起来是二进制文件，无法按文本读取: ${relativePath}`, isError: true };
        const lines = buffer.toString("utf8").split(/\r?\n/);
        const total = lines.length;
        const offset = clampInt(args.offset, 1, 1, Math.max(1, total));
        const limit = clampInt(args.limit, DEFAULT_READ_LINES, 1, MAX_READ_LINES);
        const end = Math.min(total, offset - 1 + limit);
        const numbered: string[] = [];
        for (let index = offset - 1; index < end; index++) {
          numbered.push(`${index + 1}: ${lines[index] ?? ""}`);
        }
        const footer =
          end < total
            ? `\n[已显示第 ${offset}-${end} 行，共 ${total} 行；可用 offset=${end + 1} 继续读取]`
            : `\n[共 ${total} 行]`;
        return { content: numbered.join("\n") + footer };
      },
    }),

    defineTool({
      name: "write_file",
      description: "创建或覆盖工作区内的文本文件（UTF-8）。会自动创建缺失的父目录。",
      inputSchema: writeFileSchema,
      risk: "write",
      getTargetPath: (args) => args.path,
      execute: (args, ctx) => {
        const { absolutePath, relativePath } = resolveToolPath(ctx, args.path);
        if (existsSync(absolutePath) && statSync(absolutePath).isDirectory()) {
          return { content: `目标是一个目录，不能写入文件: ${relativePath}`, isError: true };
        }
        mkdirSync(path.dirname(absolutePath), { recursive: true });
        writeFileSync(absolutePath, args.content, "utf8");
        const lineCount = args.content.length === 0 ? 0 : args.content.split(/\r?\n/).length;
        return {
          content: `已写入 ${relativePath}（${Buffer.byteLength(args.content, "utf8")} 字节，${lineCount} 行）`,
        };
      },
    }),

    defineTool({
      name: "edit_file",
      description:
        "对已有文本文件做精确字符串替换。默认要求 oldString 在文件中恰好出现一次；replaceAll=true 时替换全部出现。",
      inputSchema: editFileSchema,
      risk: "write",
      getTargetPath: (args) => args.path,
      execute: (args, ctx) => {
        const { absolutePath, relativePath } = resolveToolPath(ctx, args.path);
        if (!existsSync(absolutePath)) return { content: `文件不存在: ${relativePath}`, isError: true };
        if (statSync(absolutePath).isDirectory()) return { content: `这是一个目录: ${relativePath}`, isError: true };
        const original = readFileSync(absolutePath, "utf8");
        const occurrences = original.split(args.oldString).length - 1;
        if (occurrences === 0) {
          return { content: `在 ${relativePath} 中未找到 oldString（注意空白、缩进与换行需完全一致）`, isError: true };
        }
        if (occurrences > 1 && !args.replaceAll) {
          return {
            content: `oldString 在 ${relativePath} 中出现了 ${occurrences} 次；请提供更多上下文使其唯一，或设置 replaceAll=true`,
            isError: true,
          };
        }
        const updated = args.replaceAll
          ? original.split(args.oldString).join(args.newString)
          : original.replace(args.oldString, () => args.newString);
        writeFileSync(absolutePath, updated, "utf8");
        return { content: `已编辑 ${relativePath}（替换 ${args.replaceAll ? occurrences : 1} 处）` };
      },
    }),

    defineTool({
      name: "glob",
      description: "按 glob 模式列出工作区内的文件（忽略 node_modules 与 .git），按路径排序。",
      inputSchema: globSchema,
      risk: "read",
      execute: (args, ctx) => {
        const root = resolveInsideRoot(ctx.workspaceRoot, ".");
        const max = clampInt(args.maxResults, DEFAULT_GLOB_RESULTS, 1, 5000);
        let files: string[];
        try {
          files = fg.sync(args.pattern, {
            cwd: root.realRoot,
            onlyFiles: true,
            dot: false,
            unique: true,
            followSymbolicLinks: false,
            ignore: IGNORE_PATTERNS,
          });
        } catch (error) {
          return { content: `无效的 glob 模式: ${(error as Error).message}`, isError: true };
        }
        files.sort();
        const shown = files.slice(0, max);
        if (shown.length === 0) return { content: "未匹配到文件。" };
        const footer = files.length > shown.length ? `\n[共 ${files.length} 个匹配，仅显示前 ${shown.length} 个]` : "";
        return { content: shown.join("\n") + footer };
      },
    }),

    defineTool({
      name: "grep",
      description: "在工作区文本文件中按正则搜索，返回 file:line: text（忽略 node_modules 与 .git）。",
      inputSchema: grepSchema,
      risk: "read",
      execute: (args, ctx) => {
        const root = resolveInsideRoot(ctx.workspaceRoot, ".");
        let regex: RegExp;
        try {
          regex = new RegExp(args.pattern);
        } catch (error) {
          return { content: `无效的正则表达式: ${(error as Error).message}`, isError: true };
        }
        const max = clampInt(args.maxResults, DEFAULT_GREP_RESULTS, 1, MAX_GREP_RESULTS);
        let candidates: string[];
        try {
          candidates = fg.sync(args.glob ?? "**/*", {
            cwd: root.realRoot,
            onlyFiles: true,
            dot: false,
            unique: true,
            followSymbolicLinks: false,
            ignore: IGNORE_PATTERNS,
          });
        } catch (error) {
          return { content: `无效的 glob 模式: ${(error as Error).message}`, isError: true };
        }
        candidates.sort();
        const matches: string[] = [];
        for (const relative of candidates) {
          if (matches.length >= max) break;
          const absolute = path.join(root.realRoot, relative);
          let buffer: Buffer;
          try {
            const stat = statSync(absolute);
            if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
            buffer = readFileSync(absolute);
          } catch {
            continue;
          }
          if (looksBinary(buffer)) continue;
          const lines = buffer.toString("utf8").split(/\r?\n/);
          for (let index = 0; index < lines.length; index++) {
            const line = lines[index] ?? "";
            if (!regex.test(line)) continue;
            const trimmed = line.length > 300 ? `${line.slice(0, 300)}…` : line;
            matches.push(`${relative.split(path.sep).join("/")}:${index + 1}: ${trimmed.trim()}`);
            if (matches.length >= max) break;
          }
        }
        if (matches.length === 0) return { content: "未找到匹配。" };
        return { content: matches.join("\n") };
      },
    }),

    defineTool({
      name: "bash",
      description:
        "在工作区内执行 shell 命令（Windows 使用 PowerShell，其它平台使用 bash）。返回退出码、耗时与输出尾部；完整输出会存为 artifact。",
      inputSchema: bashSchema,
      risk: "exec",
      getCommand: (args) => args.command,
      execute: async (args, ctx) => {
        const timeoutSec = clampInt(args.timeoutSec, DEFAULT_BASH_TIMEOUT_SEC, 1, MAX_BASH_TIMEOUT_SEC);
        const result = await runShellCommand({
          command: args.command,
          cwd: ctx.workingDir,
          timeoutMs: timeoutSec * 1000,
          signal: ctx.signal,
          env: scrubEnv(process.env),
        });
        const parts: string[] = [];
        if (result.stdout.length > 0) parts.push(result.stdout);
        if (result.stderr.length > 0) parts.push(`[stderr]\n${result.stderr}`);
        if (result.truncated) parts.push("[输出超过内存捕获上限，已截断]");
        const combined = parts.join("\n");
        const fullWithHeader = `$ ${args.command}\nexitCode=${String(result.exitCode)} timedOut=${result.timedOut} aborted=${result.aborted}\n${combined}`;
        const artifact = ctx.artifacts?.put(fullWithHeader);
        const tail = combined.length > MAX_BASH_OUTPUT_CHARS ? combined.slice(-MAX_BASH_OUTPUT_CHARS) : combined;
        const header = [
          `退出码: ${result.exitCode === null ? "null" : result.exitCode}${result.timedOut ? "（超时已终止）" : ""}${result.aborted ? "（已取消）" : ""}`,
          `耗时: ${result.durationMs}ms`,
          ...(artifact ? [`完整输出: ${artifact.ref}`] : []),
        ].join(" · ");
        return {
          content: `${header}\n${tail.length > 0 ? tail : "(无输出)"}`,
          isError: result.exitCode !== 0 || result.timedOut || result.aborted,
          ...(artifact ? { artifactRef: artifact.ref } : {}),
        };
      },
    }),
  ];
}

const repoReadSchema = z.object({
  path: z.string().min(1).describe("相对于仓库根目录的文件路径"),
  startLine: z.number().int().min(1).optional().describe("起始行号（1 起，默认 1）"),
  endLine: z.number().int().min(1).optional().describe("结束行号（含，默认最多显示 200 行）"),
});

const repoGlobSchema = z.object({
  pattern: z.string().min(1).describe("glob 模式，例如 **/*.ts 或 src/**/*.test.ts"),
  maxResults: z.number().int().min(1).max(5000).optional(),
});

const repoGrepSchema = z.object({
  pattern: z.string().min(1).describe("JavaScript 正则表达式"),
  glob: z.string().min(1).optional().describe("可选：只在这些文件里搜索（glob 模式）"),
  maxResults: z.number().int().min(1).max(MAX_GREP_RESULTS).optional(),
});

/**
 * Read-only repository tools for the Driver seat. There are deliberately no write or exec tools here:
 * the driver's tool registry must be physically incapable of modifying files or running commands.
 */
export function createDriverReadTools(): ToolDefinition[] {
  return [
    defineTool({
      name: "repo_read",
      description: "只读查看仓库内的文本文件，返回带行号的内容。",
      inputSchema: repoReadSchema,
      risk: "read",
      getTargetPath: (args) => args.path,
      execute: (args, ctx) => {
        const { absolutePath, relativePath } = resolveToolPath(ctx, args.path);
        if (!existsSync(absolutePath)) return { content: `文件不存在: ${relativePath}`, isError: true };
        const stat = statSync(absolutePath);
        if (stat.isDirectory()) return { content: `这是一个目录，不是文件: ${relativePath}`, isError: true };
        const buffer = readFileSync(absolutePath);
        if (looksBinary(buffer)) return { content: `看起来是二进制文件: ${relativePath}`, isError: true };
        const lines = buffer.toString("utf8").split(/\r?\n/);
        const total = lines.length;
        const start = clampInt(args.startLine, 1, 1, Math.max(1, total));
        const requestedEnd = args.endLine ?? start + DEFAULT_READ_LINES - 1;
        if (args.endLine !== undefined && args.endLine < start) {
          return { content: `endLine (${args.endLine}) 不能小于 startLine (${start})`, isError: true };
        }
        const end = Math.min(total, requestedEnd, start + MAX_READ_LINES - 1);
        const numbered: string[] = [];
        for (let index = start - 1; index < end; index++) numbered.push(`${index + 1}: ${lines[index] ?? ""}`);
        const footer =
          end < total ? `\n[已显示第 ${start}-${end} 行，共 ${total} 行]` : `\n[共 ${total} 行]`;
        return { content: numbered.join("\n") + footer };
      },
    }),
    defineTool({
      name: "repo_glob",
      description: "按 glob 模式列出仓库内文件（忽略 node_modules 与 .git），按路径排序。",
      inputSchema: repoGlobSchema,
      risk: "read",
      execute: (args, ctx) => {
        const root = resolveInsideRoot(ctx.workspaceRoot, ".");
        const max = clampInt(args.maxResults, DEFAULT_GLOB_RESULTS, 1, 5000);
        let files: string[];
        try {
          files = fg.sync(args.pattern, {
            cwd: root.realRoot,
            onlyFiles: true,
            dot: false,
            unique: true,
            followSymbolicLinks: false,
            ignore: IGNORE_PATTERNS,
          });
        } catch (error) {
          return { content: `无效的 glob 模式: ${(error as Error).message}`, isError: true };
        }
        files.sort();
        const shown = files.slice(0, max);
        if (shown.length === 0) return { content: "未匹配到文件。" };
        const footer = files.length > shown.length ? `\n[共 ${files.length} 个匹配，仅显示前 ${shown.length} 个]` : "";
        return { content: shown.join("\n") + footer };
      },
    }),
    defineTool({
      name: "repo_grep",
      description: "在仓库文本文件中按正则搜索，返回 file:line: text（忽略 node_modules 与 .git）。",
      inputSchema: repoGrepSchema,
      risk: "read",
      execute: (args, ctx) => {
        const root = resolveInsideRoot(ctx.workspaceRoot, ".");
        let regex: RegExp;
        try {
          regex = new RegExp(args.pattern);
        } catch (error) {
          return { content: `无效的正则表达式: ${(error as Error).message}`, isError: true };
        }
        const max = clampInt(args.maxResults, DEFAULT_GREP_RESULTS, 1, MAX_GREP_RESULTS);
        let candidates: string[];
        try {
          candidates = fg.sync(args.glob ?? "**/*", {
            cwd: root.realRoot,
            onlyFiles: true,
            dot: false,
            unique: true,
            followSymbolicLinks: false,
            ignore: IGNORE_PATTERNS,
          });
        } catch (error) {
          return { content: `无效的 glob 模式: ${(error as Error).message}`, isError: true };
        }
        candidates.sort();
        const matches: string[] = [];
        for (const relative of candidates) {
          if (matches.length >= max) break;
          const absolute = path.join(root.realRoot, relative);
          let buffer: Buffer;
          try {
            const stat = statSync(absolute);
            if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
            buffer = readFileSync(absolute);
          } catch {
            continue;
          }
          if (looksBinary(buffer)) continue;
          const lines = buffer.toString("utf8").split(/\r?\n/);
          for (let index = 0; index < lines.length; index++) {
            const line = lines[index] ?? "";
            if (!regex.test(line)) continue;
            const trimmed = line.length > 300 ? `${line.slice(0, 300)}…` : line;
            matches.push(`${relative.split(path.sep).join("/")}:${index + 1}: ${trimmed.trim()}`);
            if (matches.length >= max) break;
          }
        }
        if (matches.length === 0) return { content: "未找到匹配。" };
        return { content: matches.join("\n") };
      },
    }),
  ];
}
