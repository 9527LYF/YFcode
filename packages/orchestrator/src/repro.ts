import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sha256Hex, type ReproDraft, type ReproFile, type ReproRedSignature } from "@yfcode/contracts";
import type { ArtifactStore } from "@yfcode/core";
import { runArgv, scrubEnv, type ArgvRunResult } from "@yfcode/workspace";
import { RuntimeError } from "@yfcode/core";

export function safeRelativePath(input: string): string {
  const normalized = input.replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    normalized.length === 0 ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split("/").includes("..") ||
    normalized.split("/")[0] === ".git"
  ) {
    throw new RuntimeError(`非法的相对路径（不允许绝对路径、.. 或 .git）: ${input}`);
  }
  return normalized;
}

function isInside(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function freezeReproFiles(files: ReproDraft["files"]): ReproFile[] {
  return (files ?? []).map((file) => {
    const relative = safeRelativePath(file.path);
    return { path: relative, content: file.content, sha256: sha256Hex(file.content) };
  });
}

/** Compares existing repro/gate files in a worktree with their frozen hashes; missing files are not violations. */
export function checkOverlayIntegrity(worktreePath: string, files: ReadonlyArray<{ path: string; sha256: string }>): string[] {
  const root = path.resolve(worktreePath);
  const violations: string[] = [];
  for (const file of files) {
    const relative = safeRelativePath(file.path);
    const target = path.resolve(root, relative);
    if (!isInside(root, target)) {
      violations.push(`overlay_path_escape:${relative}`);
      continue;
    }
    if (!existsSync(target)) continue;
    try {
      if (lstatSync(target).isSymbolicLink()) {
        violations.push(`overlay_symlink:${relative}`);
        continue;
      }
      const current = readFileSync(target);
      if (sha256Hex(current) !== file.sha256) violations.push(`overlay_tampered:${relative}`);
    } catch {
      violations.push(`overlay_unreadable:${relative}`);
    }
  }
  return violations;
}

/** Writes frozen overlay files into a worktree and returns a restore function. */
export function writeOverlayFiles(
  worktreePath: string,
  files: ReadonlyArray<{ path: string; content: string }>,
): () => void {
  const root = path.resolve(worktreePath);
  const backups: Array<{ target: string; content: Buffer | null }> = [];
  for (const file of files) {
    const relative = safeRelativePath(file.path);
    const target = path.resolve(root, relative);
    if (!isInside(root, target)) throw new RuntimeError(`overlay 路径越界: ${file.path}`);
    let previous: Buffer | null = null;
    if (existsSync(target)) {
      if (lstatSync(target).isSymbolicLink()) throw new RuntimeError(`overlay 目标是符号链接，拒绝写入: ${relative}`);
      previous = readFileSync(target);
    }
    backups.push({ target, content: previous });
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, file.content, "utf8");
  }
  return () => {
    for (let index = backups.length - 1; index >= 0; index--) {
      const item = backups[index]!;
      if (item.content === null) {
        rmSync(item.target, { force: true });
      } else {
        writeFileSync(item.target, item.content);
      }
    }
  };
}

function matchesPattern(text: string, pattern: string): boolean {
  try {
    return new RegExp(pattern, "i").test(text);
  } catch {
    return text.toLowerCase().includes(pattern.toLowerCase());
  }
}

const ENVIRONMENT_ERROR = /Cannot find module|ERR_MODULE_NOT_FOUND|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|getaddrinfo|command not found|不是内部或外部命令|Missing script/i;

export interface RedEvaluation {
  ok: boolean;
  environmentError: boolean;
  reason?: "environment_error" | "no_valid_red" | "signature_mismatch";
  detail?: string;
}

export function evaluateRedRun(result: ArgvRunResult, signature?: ReproRedSignature): RedEvaluation {
  if (result.spawnError !== undefined || result.timedOut || result.aborted || result.exitCode === null) {
    return {
      ok: false,
      environmentError: true,
      reason: "environment_error",
      detail: result.spawnError ?? (result.timedOut ? "超时" : result.aborted ? "被取消" : "无退出码"),
    };
  }
  const output = `${result.stdout}\n${result.stderr}`;
  if (ENVIRONMENT_ERROR.test(output)) {
    return { ok: false, environmentError: true, reason: "environment_error", detail: "输出显示依赖/环境错误" };
  }
  if (result.exitCode === 0) {
    return { ok: false, environmentError: false, reason: "no_valid_red", detail: "基线已通过（exit 0）" };
  }
  if (signature?.exitCodes && !signature.exitCodes.includes(result.exitCode)) {
    return {
      ok: false,
      environmentError: false,
      reason: "signature_mismatch",
      detail: `退出码 ${result.exitCode} 不在 redSignature.exitCodes 中`,
    };
  }
  if (signature?.mustMatchAny && signature.mustMatchAny.length > 0) {
    if (!signature.mustMatchAny.some((pattern) => matchesPattern(output, pattern))) {
      return { ok: false, environmentError: false, reason: "signature_mismatch", detail: "输出未匹配 redSignature.mustMatchAny" };
    }
  }
  if (signature?.mustNotMatch && signature.mustNotMatch.length > 0) {
    if (signature.mustNotMatch.some((pattern) => matchesPattern(output, pattern))) {
      return { ok: false, environmentError: false, reason: "signature_mismatch", detail: "输出命中 redSignature.mustNotMatch" };
    }
  }
  return { ok: true, environmentError: false };
}

export function evaluateGreenRun(result: ArgvRunResult): { ok: boolean; detail?: string } {
  if (result.spawnError !== undefined) return { ok: false, detail: result.spawnError };
  if (result.timedOut) return { ok: false, detail: "超时" };
  if (result.aborted) return { ok: false, detail: "被取消" };
  if (result.exitCode !== 0) return { ok: false, detail: `退出码 ${result.exitCode ?? "null"}` };
  return { ok: true };
}

export interface ExecuteReproInput {
  worktreePath: string;
  argv: readonly string[];
  cwd?: string;
  timeoutSec?: number;
  files: ReadonlyArray<{ path: string; content: string }>;
  artifacts: ArtifactStore;
  defaultTimeoutMs: number;
  signal?: AbortSignal;
}

export interface ExecuteReproResult {
  run: ArgvRunResult;
  logRef: string;
  stdoutTail?: string;
  stderrTail?: string;
}

export async function executeRepro(input: ExecuteReproInput): Promise<ExecuteReproResult> {
  const root = path.resolve(input.worktreePath);
  const cwd = path.resolve(root, input.cwd ?? ".");
  if (!isInside(root, cwd)) throw new RuntimeError(`repro cwd 越界: ${input.cwd ?? "."}`);
  const restore = writeOverlayFiles(root, input.files);
  try {
    const run = await runArgv(input.argv, {
      cwd,
      env: scrubEnv(process.env),
      timeoutMs: (input.timeoutSec ?? Math.ceil(input.defaultTimeoutMs / 1000)) * 1000,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const logRef = input.artifacts.put(
      [
        `$ ${input.argv.join(" ")}`,
        `exitCode=${run.exitCode === null ? "null" : run.exitCode} timedOut=${run.timedOut} aborted=${run.aborted} durationMs=${run.durationMs}`,
        "--- stdout ---",
        run.stdout,
        "--- stderr ---",
        run.stderr,
        "",
      ].join("\n"),
    ).ref;
    const tail = (text: string): string | undefined => {
      if (text.length === 0) return undefined;
      return text.length <= 2000 ? text : `…${text.slice(-2000)}`;
    };
    return {
      run,
      logRef,
      ...(tail(run.stdout) !== undefined ? { stdoutTail: tail(run.stdout) } : {}),
      ...(tail(run.stderr) !== undefined ? { stderrTail: tail(run.stderr) } : {}),
    };
  } finally {
    restore();
  }
}
