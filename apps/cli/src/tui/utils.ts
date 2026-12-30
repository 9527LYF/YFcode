import { readdirSync } from "node:fs";
import path from "node:path";
import type { ApprovalRequest, ApprovalResponse } from "@yfcode/engine";

export interface SlashCommandInfo {
  name: string;
  description: string;
}

export const SLASH_COMMANDS: SlashCommandInfo[] = [
  { name: "/help", description: "显示帮助" },
  { name: "/new", description: "开始新会话" },
  { name: "/sessions", description: "列出本仓库历史会话" },
  { name: "/resume", description: "恢复会话：/resume <id|last>" },
  { name: "/model", description: "查看或切换模型：/model [id]" },
  { name: "/status", description: "显示会话/模型/tokens/分支" },
  { name: "/diff", description: "查看工作区改动统计" },
  { name: "/clear", description: "开始新会话" },
  { name: "/runs", description: "查看 Run 列表或详情" },
  { name: "/todo", description: "查看任务收件箱" },
  { name: "/inbox", description: "查看批次列表" },
  { name: "/attest", description: "生成凭证：/attest <attemptId> [--json]" },
  { name: "/run", description: "离开会话并启动 Convoy 流程：/run <goal>" },
  { name: "/exit", description: "退出" },
];

export function slashSuggestions(input: string): SlashCommandInfo[] {
  const trim = input.trimStart();
  if (!trim.startsWith("/") || /\s/.test(trim)) return [];
  return SLASH_COMMANDS.filter((command) => command.name.startsWith(trim.toLowerCase())).slice(0, 8);
}

export function fileTokenAt(input: string, cursor: number): { start: number; end: number; query: string } | null {
  const clamped = Math.max(0, Math.min(cursor, input.length));
  let start = clamped;
  while (start > 0 && !/\s/.test(input[start - 1]!)) start -= 1;
  let end = clamped;
  while (end < input.length && !/\s/.test(input[end]!)) end += 1;
  const token = input.slice(start, end);
  if (!token.startsWith("@")) return null;
  return { start, end, query: token.slice(1) };
}

const IGNORED = new Set([".git", "node_modules", "dist", "build", "coverage", ".next", ".turbo", ".yf-test-home"]);

export function listWorkspaceFiles(cwd: string, max = 2000): string[] {
  const root = path.resolve(cwd);
  const files: string[] = [];
  const walk = (dir: string, relative: string): void => {
    if (files.length >= max) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= max) return;
      if (entry.isSymbolicLink()) continue;
      const rel = relative.length > 0 ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED.has(entry.name)) continue;
        files.push(`${rel}/`);
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
  };
  walk(root, "");
  return files;
}

export function fileSuggestions(input: string, cursor: number, files: readonly string[]): string[] {
  const token = fileTokenAt(input, cursor);
  if (!token) return [];
  const query = token.query.toLowerCase();
  return files.filter((file) => file.toLowerCase().includes(query) || file.toLowerCase().startsWith(query)).slice(0, 8);
}

export function applyCompletion(input: string, cursor: number, replacement: string): { input: string; cursor: number } {
  const token = fileTokenAt(input, cursor);
  if (!token) return { input, cursor };
  const next = `${input.slice(0, token.start)}@${replacement}${input.slice(token.end)}`;
  return { input: next, cursor: token.start + 1 + replacement.length };
}

export function truncated(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max)}…` : single;
}

export function summarizeToolArgs(name: string, args: Record<string, unknown>): string {
  if (typeof args.command === "string") return truncated(args.command, 120);
  if (typeof args.path === "string") return truncated(args.path, 120);
  if (typeof args.pattern === "string") return truncated(args.pattern, 120);
  if (typeof args.file === "string") return truncated(args.file, 120);
  const json = JSON.stringify(args);
  return json === "{}" ? "" : truncated(json, 100);
}

export function approvalDecisionForKey(
  key: string,
  request: ApprovalRequest,
): { decision?: ApprovalResponse; notice?: string } {
  const normalized = key.toLowerCase();
  if (normalized === "a" || normalized === "y") return { decision: "allow_once" };
  if (normalized === "s") {
    if (request.cacheKey && !request.danger) return { decision: "allow_session" };
    if (request.danger) {
      return { notice: "危险命令不能加入本会话白名单；如确需执行请用 [a] 允许一次。" };
    }
    return {
      decision: "allow_once",
      notice: "该命令含管道/连接符或选项开关，无法归为稳定同类命令；本次仅允许执行一次。",
    };
  }
  if (normalized === "d" || normalized === "n") return { decision: "deny" };
  return {};
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}
