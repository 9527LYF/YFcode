import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  sha256Hex,
  shortId,
  type ChangedFile,
  type ConcreteWorkerKind,
  type DeliverableEnvelope,
} from "@yfcode/contracts";
import { RuntimeError, UsageError } from "@yfcode/core";

export interface GitWorkspaceOptions {
  repoRoot: string;
  worktreesDir: string;
  /** Directory for the isolated empty git config and hooks path. */
  guardDir: string;
}

export interface AttemptWorktree {
  branch: string;
  worktreePath: string;
  baseCommit: string;
  repoHash: string;
}

export interface CollectSubmissionInput {
  contractId: string;
  attemptId: string;
  workerKind: ConcreteWorkerKind;
  workerVersion?: string;
  baseCommit: string;
  branch: string;
  worktreePath: string;
  summary: string;
  durationMs: number;
  sessionId?: string;
  rawLogRef?: string;
  tokens?: { input?: number; output?: number };
}

export interface CollectSubmissionResult {
  envelope: DeliverableEnvelope;
  emptyDiff: boolean;
}

export interface MergeResult {
  ok: boolean;
  conflict: boolean;
  integrationBranch: string;
  integrationWorktreePath: string;
  mergeCommit?: string;
  message: string;
}

interface GitExecResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
}

const SYSTEM_IDENTITY = ["-c", "user.name=YFcode", "-c", "user.email=yfcode@local"];

/**
 * Git operations for convoy runs. All git invocations use an isolated empty global/system config and
 * an empty hooks path, so user hooks or config cannot run or interfere. The user's main working tree,
 * index and branches are never touched: attempts live in separate worktrees and merging happens in a
 * dedicated integration worktree.
 */
export class GitWorkspace {
  readonly repoRoot: string;
  readonly repoHash: string;
  readonly worktreesDir: string;
  readonly #emptyConfig: string;
  readonly #hooksDir: string;

  constructor(options: GitWorkspaceOptions) {
    this.repoRoot = path.resolve(options.repoRoot);
    const realRoot = realpathSync(this.repoRoot);
    this.repoHash = sha256Hex(realRoot).slice(0, 8);
    this.worktreesDir = path.resolve(options.worktreesDir);
    const guardDir = path.resolve(options.guardDir);
    mkdirSync(guardDir, { recursive: true });
    this.#hooksDir = path.join(guardDir, "empty-hooks");
    mkdirSync(this.#hooksDir, { recursive: true });
    this.#emptyConfig = path.join(guardDir, "empty.gitconfig");
    if (!existsSync(this.#emptyConfig)) writeFileSync(this.#emptyConfig, "", "utf8");

    const inside = this.#git(["rev-parse", "--is-inside-work-tree"], this.repoRoot);
    if (!inside.ok || inside.stdout.trim() !== "true") {
      throw new UsageError(`目录不是 git 仓库: ${this.repoRoot}`, {
        hint: "Convoy 需要 git 仓库；请先运行 yf init 或检查 --cwd。",
      });
    }
    const top = this.#git(["rev-parse", "--show-toplevel"], this.repoRoot);
    if (top.ok) {
      const topReal = realpathSync(top.stdout.trim());
      if (topReal !== realRoot) {
        throw new UsageError(`yf run 需要在 git 仓库根目录执行（当前目录: ${this.repoRoot}，仓库根: ${topReal}）`);
      }
    }
  }

  #env(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      GIT_CONFIG_GLOBAL: this.#emptyConfig,
      GIT_CONFIG_SYSTEM: this.#emptyConfig,
      GIT_TERMINAL_PROMPT: "0",
    };
  }

  #git(args: string[], cwd: string = this.repoRoot): GitExecResult {
    const result = spawnSync("git", ["-c", `core.hooksPath=${this.#hooksDir}`, ...args], {
      cwd,
      env: this.#env(),
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) {
      throw new RuntimeError(`无法运行 git: ${result.error.message}`, { hint: "请确认已安装 git 并在 PATH 中。" });
    }
    return {
      ok: result.status === 0,
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  }

  /** HEAD of the user's repository at run creation time. */
  getBaseCommit(): string {
    const result = this.#git(["rev-parse", "--verify", "HEAD"]);
    if (!result.ok) {
      throw new RuntimeError("当前仓库还没有任何提交，无法确定基线提交（baseCommit）。", {
        hint: "请先至少提交一次（git add . && git commit -m init），再运行 yf run。",
      });
    }
    return result.stdout.trim();
  }

  /** Creates an isolated worktree + branch for one attempt, based on the frozen base commit. */
  createAttemptWorktree(input: { baseCommit: string; runId: string; taskId: string; attemptId: string }): AttemptWorktree {
    const runShort = shortId(input.runId);
    const branch = `yf/${runShort}/${input.taskId}/${input.attemptId}`;
    const worktreePath = path.join(this.worktreesDir, this.repoHash, runShort, input.taskId, input.attemptId);
    if (existsSync(worktreePath)) {
      throw new RuntimeError(`工作树目录已存在: ${worktreePath}`);
    }
    mkdirSync(path.dirname(worktreePath), { recursive: true });
    const result = this.#git(["worktree", "add", "-b", branch, worktreePath, input.baseCommit]);
    if (!result.ok) {
      throw new RuntimeError(`创建 worktree 失败: ${(result.stderr || result.stdout).trim()}`);
    }
    return { branch, worktreePath, baseCommit: input.baseCommit, repoHash: this.repoHash };
  }

  /** Creates a detached worktree at baseCommit for baseline/probe runs (no branch created). */
  createDetachedWorktree(input: { baseCommit: string; runId: string; label: string }): {
    worktreePath: string;
    baseCommit: string;
    repoHash: string;
  } {
    const runShort = shortId(input.runId);
    const safeLabel = input.label.replace(/[^A-Za-z0-9._-]/g, "_");
    const worktreePath = path.join(this.worktreesDir, this.repoHash, runShort, "verification", safeLabel);
    if (existsSync(worktreePath)) {
      throw new RuntimeError(`验证工作树目录已存在: ${worktreePath}`);
    }
    mkdirSync(path.dirname(worktreePath), { recursive: true });
    const result = this.#git(["worktree", "add", "--detach", worktreePath, input.baseCommit]);
    if (!result.ok) {
      throw new RuntimeError(`创建 detached worktree 失败: ${(result.stderr || result.stdout).trim()}`);
    }
    return { worktreePath, baseCommit: input.baseCommit, repoHash: this.repoHash };
  }

  /** Removes a worktree created for baseline/probe runs (best effort; prunes stale metadata). */
  removeWorktree(worktreePath: string): void {
    const result = this.#git(["worktree", "remove", "--force", worktreePath]);
    if (!result.ok && existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true });
    }
    this.#git(["worktree", "prune"]);
  }

  #changedFiles(baseCommit: string, headCommit: string, cwd: string): ChangedFile[] {
    const nameStatus = this.#git(["diff", "--name-status", "--no-renames", `${baseCommit}..${headCommit}`], cwd);
    if (!nameStatus.ok) throw new RuntimeError(`读取改动文件列表失败: ${nameStatus.stderr.trim()}`);
    const statusByPath = new Map<string, ChangedFile["status"]>();
    for (const line of nameStatus.stdout.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      const [rawStatus, ...rest] = line.split("\t");
      const filePath = rest.join("\t");
      if (!rawStatus || filePath.length === 0) continue;
      const code = rawStatus[0] ?? "M";
      const status: ChangedFile["status"] =
        code === "A" ? "added" : code === "D" ? "deleted" : "modified";
      statusByPath.set(filePath, status);
    }

    const numstat = this.#git(["diff", "--numstat", "--no-renames", `${baseCommit}..${headCommit}`], cwd);
    if (!numstat.ok) throw new RuntimeError(`读取改动统计失败: ${numstat.stderr.trim()}`);
    const files: ChangedFile[] = [];
    for (const line of numstat.stdout.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const [addedRaw, deletedRaw, ...rest] = parts;
      const filePath = rest.join("\t");
      const additions = addedRaw === "-" ? 0 : Number.parseInt(addedRaw ?? "0", 10) || 0;
      const deletions = deletedRaw === "-" ? 0 : Number.parseInt(deletedRaw ?? "0", 10) || 0;
      files.push({
        path: filePath,
        status: statusByPath.get(filePath) ?? "modified",
        additions,
        deletions,
      });
    }
    // Include paths that appear in name-status but not in numstat (for example pure mode changes).
    const seen = new Set(files.map((file) => file.path));
    for (const [filePath, status] of statusByPath) {
      if (!seen.has(filePath)) files.push({ path: filePath, status, additions: 0, deletions: 0 });
    }
    return files;
  }

  /** `git diff` patch text between two commits (no color, no external diff drivers). */
  diffPatch(baseCommit: string, headCommit: string): string {
    const result = this.#git(
      ["diff", "--no-color", "--no-ext-diff", "--no-renames", `${baseCommit}..${headCommit}`],
      this.repoRoot,
    );
    if (!result.ok) throw new RuntimeError(`生成 diff 失败: ${result.stderr.trim()}`);
    return result.stdout;
  }

  /**
   * Collects whatever the worker left in its worktree:
   *  - uncommitted changes are committed by the system as `yf: attempt <id>`
   *  - no changes at all yields `emptyDiff: true`
   * Changed files and commits are always computed by git, never trusted from the worker.
   */
  collectSubmission(input: CollectSubmissionInput): CollectSubmissionResult {
    const status = this.#git(["status", "--porcelain"], input.worktreePath);
    if (!status.ok) throw new RuntimeError(`检查工作树状态失败: ${status.stderr.trim()}`);
    if (status.stdout.trim().length > 0) {
      const add = this.#git(["add", "-A"], input.worktreePath);
      if (!add.ok) throw new RuntimeError(`收集改动失败（git add）: ${add.stderr.trim()}`);
      const commit = this.#git(
        [...SYSTEM_IDENTITY, "commit", "--no-verify", "-m", `yf: attempt ${input.attemptId}`],
        input.worktreePath,
      );
      if (!commit.ok) {
        throw new RuntimeError(`系统提交失败: ${(commit.stderr || commit.stdout).trim()}`);
      }
    }

    const headResult = this.#git(["rev-parse", "HEAD"], input.worktreePath);
    if (!headResult.ok) throw new RuntimeError(`读取 worktree HEAD 失败: ${headResult.stderr.trim()}`);
    const headCommit = headResult.stdout.trim();
    const emptyDiff = headCommit === input.baseCommit;

    let commits: string[] = [];
    let changedFiles: ChangedFile[] = [];
    if (!emptyDiff) {
      const revList = this.#git(["rev-list", "--reverse", `${input.baseCommit}..${headCommit}`], input.worktreePath);
      if (!revList.ok) throw new RuntimeError(`读取提交列表失败: ${revList.stderr.trim()}`);
      commits = revList.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      changedFiles = this.#changedFiles(input.baseCommit, headCommit, input.worktreePath);
    }

    const envelope: DeliverableEnvelope = {
      contractId: input.contractId,
      attemptId: input.attemptId,
      status: "done",
      workerKind: input.workerKind,
      ...(input.workerVersion !== undefined ? { workerVersion: input.workerVersion } : {}),
      branch: input.branch,
      worktreePath: input.worktreePath,
      baseCommit: input.baseCommit,
      headCommit,
      commits,
      changedFiles,
      summary: input.summary,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.rawLogRef !== undefined ? { rawLogRef: input.rawLogRef } : {}),
      ...(input.tokens !== undefined ? { tokens: input.tokens } : {}),
      durationMs: input.durationMs,
      finishedAt: new Date().toISOString(),
    };
    return { envelope, emptyDiff };
  }

  #ensureIntegrationWorktree(runId: string, baseCommit: string): { branch: string; worktreePath: string } {
    const runShort = shortId(runId);
    const branch = `yf/integration/${runShort}`;
    const worktreePath = path.join(this.worktreesDir, this.repoHash, runShort, "integration");
    const branchExists = this.#git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
    if (branchExists) {
      if (!existsSync(worktreePath)) {
        mkdirSync(path.dirname(worktreePath), { recursive: true });
        const add = this.#git(["worktree", "add", worktreePath, branch]);
        if (!add.ok) throw new RuntimeError(`挂载集成分支 worktree 失败: ${(add.stderr || add.stdout).trim()}`);
      }
    } else {
      mkdirSync(path.dirname(worktreePath), { recursive: true });
      const add = this.#git(["worktree", "add", "-b", branch, worktreePath, baseCommit]);
      if (!add.ok) throw new RuntimeError(`创建集成分支失败: ${(add.stderr || add.stdout).trim()}`);
    }
    return { branch, worktreePath };
  }

  /**
   * Merges a verified attempt branch into the run's integration branch (in its own integration worktree).
   * Never touches the user's current branch/worktree. On conflict the merge is aborted and reported.
   */
  mergeAttemptIntoIntegration(input: { runId: string; baseCommit: string; branch: string; attemptId: string }): MergeResult {
    const integration = this.#ensureIntegrationWorktree(input.runId, input.baseCommit);
    const clean = this.#git(["status", "--porcelain"], integration.worktreePath);
    if (!clean.ok || clean.stdout.trim().length > 0) {
      return {
        ok: false,
        conflict: false,
        integrationBranch: integration.branch,
        integrationWorktreePath: integration.worktreePath,
        message: "集成分支工作区不干净，无法合并。",
      };
    }
    const merge = this.#git(
      [
        ...SYSTEM_IDENTITY,
        "merge",
        "--no-ff",
        "--no-edit",
        "-m",
        `yf: merge ${input.attemptId}`,
        input.branch,
      ],
      integration.worktreePath,
    );
    if (merge.ok) {
      const head = this.#git(["rev-parse", "HEAD"], integration.worktreePath);
      return {
        ok: true,
        conflict: false,
        integrationBranch: integration.branch,
        integrationWorktreePath: integration.worktreePath,
        mergeCommit: head.stdout.trim(),
        message: `已合并到 ${integration.branch}`,
      };
    }
    const combined = `${merge.stdout}\n${merge.stderr}`.trim();
    const conflict = /CONFLICT|Automatic merge failed|fix conflicts/i.test(combined);
    // Abort the failed merge so the integration worktree stays usable.
    if (existsSync(path.join(integration.worktreePath, ".git"))) {
      this.#git(["merge", "--abort"], integration.worktreePath);
    }
    return {
      ok: false,
      conflict,
      integrationBranch: integration.branch,
      integrationWorktreePath: integration.worktreePath,
      message: combined.length > 0 ? combined : "合并失败",
    };
  }
}
