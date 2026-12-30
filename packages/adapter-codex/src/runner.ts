import { StringDecoder } from "node:string_decoder";
import type { ChildProcess } from "node:child_process";
import { spawn } from "cross-spawn";
import { newId, type TaskContract } from "@yfcode/contracts";
import { SessionLog, type ArtifactStore, type Redactor } from "@yfcode/core";
import { killProcessTree, scrubEnv } from "@yfcode/workspace";
import type { AgentObserver } from "@yfcode/engine";
import { detectCodex } from "./detect.js";
import { CodexEventAccumulator, type CodexNormalizedEvent } from "./parser.js";

export interface CodexRunInput {
  runId: string;
  contract: TaskContract;
  attemptId: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  feedback?: string;
  signal?: AbortSignal;
}

export interface CodexRunnerOutcome {
  status: "done" | "failed" | "cancelled" | "interrupted";
  summary: string;
  sessionId?: string;
  rawLogRef?: string;
  workerVersion?: string;
  tokens?: { input?: number; output?: number };
  durationMs: number;
  error?: string;
}

export interface CodexWorkerRunnerOptions {
  codexCommand?: string;
  /** Codex sandbox mode; defaults to `workspace-write`. */
  sandbox?: "workspace-write" | "read-only" | "danger-full-access";
  /** Approval policy passed as `-c approval_policy="…"`; defaults to `never` (non-interactive). */
  approvalPolicy?: string;
  timeoutMs?: number;
  model?: string;
  env?: NodeJS.ProcessEnv;
  artifacts: ArtifactStore;
  redactor: Redactor;
  sessionsDir: string;
  observer?: AgentObserver;
}

/**
 * Builds the child environment for Codex: secrets are scrubbed, and host-injected `CODEX_*` runtime
 * variables are removed (only `CODEX_HOME` is kept) so a Codex CLI spawned from inside another Codex
 * session uses its own normal runtime/sandbox instead of the parent app's provisioning pipe.
 */
export function codexChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = scrubEnv(base);
  for (const key of Object.keys(env)) {
    if (/^CODEX_/i.test(key) && key.toUpperCase() !== "CODEX_HOME") delete env[key];
  }
  return env;
}

/** Builds the self-contained prompt passed to `codex exec` (frozen contract summary + optional feedback). */
export function buildCodexPrompt(contract: TaskContract, feedback?: string): string {
  const lines = [
    "你是 YFcode 车队的 Worker（由 Codex 外部适配器驱动）。请在当前工作区内完成下面的任务合同。",
    "",
    `合同 ID：${contract.id}`,
    `任务：${contract.title}（${contract.taskType}）`,
    `目标：${contract.goal}`,
    `允许修改的路径（allowedPaths）：${contract.scope.allowedPaths.join(", ")}`,
    `禁止修改（mustNotEdit / protectedPaths）：${contract.scope.mustNotEdit.join(", ") || "（无额外）"}`,
    `项目已定义的验证命令名（见 .yf/project.yaml）：${contract.verification.commands.join(", ") || "（无）"}`,
  ];
  if (contract.inputs.files && contract.inputs.files.length > 0) {
    lines.push(`参考文件：${contract.inputs.files.join(", ")}`);
  }
  if (contract.permissions) {
    lines.push(
      `权限信封：允许修改的受保护路径=${contract.permissions.allowProtectedPaths.join(", ") || "（无）"}；网络=${contract.permissions.network}；免审批命令=${contract.permissions.allowedCommands.join(", ") || "（无）"}`,
    );
  }
  if (contract.verification.repro) {
    const repro = contract.verification.repro;
    lines.push(
      `验证档位：L1（公开 repro：${repro.argv.join(" ")}；基线红 exit ${repro.baseline.exitCode ?? "null"}；repro 文件受保护不可修改）`,
      ...repro.files.map((file) => `repro 文件 ${file.path} (sha256 ${file.sha256.slice(0, 12)}…)`),
    );
  } else if (contract.verification.reproDegraded) {
    lines.push(`验证档位：L0（repro 降级：${contract.verification.reproDegraded.reason}）`);
  }
  if (contract.verification.gates) {
    const gates = contract.verification.gates;
    const publicSpecs = gates.specs.filter((spec) => spec.visibility === "public");
    lines.push(
      `验证档位：L2（公开门禁 ${publicSpecs.length} 条：${publicSpecs.map((spec) => `${spec.id}=${spec.argv.join(" ")}`).join("；")}；隐藏门禁 ${gates.specs.length - publicSpecs.length} 条不可见；独立性 ${gates.independenceTier}）`,
      "门禁文件受保护，禁止修改。",
    );
  } else if (contract.verification.gateDegraded) {
    lines.push(`验证档位：L0（L2 门禁降级：${contract.verification.gateDegraded.reason}）`);
  }
  if (contract.inputs.brief.trim().length > 0) {
    lines.push("", "补充说明：", contract.inputs.brief.trim());
  }
  lines.push(
    "",
    "要求：",
    "1. 只在当前工作区内活动，只修改 allowedPaths 内的文件，不要触碰禁止修改的路径。",
    "2. 不要执行 git commit / push；你的工作区改动会由系统收集和提交。",
    "3. 完成后自己运行相关验证（如果可行），并在一段简洁的文字里总结：改了什么、验证了什么、还有什么风险。",
  );
  if (feedback && feedback.trim().length > 0) {
    lines.push("", "上一轮交付被打回的反馈（本次必须处理）：", feedback.trim());
  }
  return lines.join("\n");
}

/**
 * Codex Worker adapter (M4): runs `codex exec --json` non-interactively once per attempt.
 * Contract: `codex exec --json -s <sandbox> -c approval_policy="<policy>" --cd <worktree> -`
 * The prompt is written to stdin (the trailing `-` tells Codex to read instructions from stdin). This avoids
 * Windows cmd.exe/.cmd shim limits on multi-line or very long command-line arguments.
 * No live approval forwarding / steer / app-server JSON-RPC in this milestone (Codex rejects approval requests
 * itself; our policy is `never` with the workspace-write sandbox).
 */
export class CodexWorkerRunner {
  readonly kind = "codex" as const;
  readonly #options: CodexWorkerRunnerOptions;
  readonly #command: string;
  readonly #sandbox: string;
  readonly #approvalPolicy: string;
  readonly #timeoutMs: number;

  constructor(options: CodexWorkerRunnerOptions) {
    this.#options = options;
    this.#command = options.codexCommand ?? "codex";
    this.#sandbox = options.sandbox ?? "workspace-write";
    this.#approvalPolicy = options.approvalPolicy ?? "never";
    this.#timeoutMs = options.timeoutMs ?? 20 * 60 * 1000;
  }

  async run(input: CodexRunInput): Promise<CodexRunnerOutcome> {
    const options = this.#options;
    const startedAt = Date.now();
    const sessionId = newId("session");
    const sessionLog = SessionLog.forSession(options.sessionsDir, sessionId, options.redactor);
    const env = codexChildEnv(options.env ?? process.env);
    const detection = await detectCodex(this.#command, env);
    const workerVersion = detection.installed ? detection.version : undefined;
    sessionLog.append("session.started", {
      mode: "worker",
      workerKind: "codex",
      ...(workerVersion ? { workerVersion } : {}),
      runId: input.runId,
      taskId: input.contract.taskId,
      attemptId: input.attemptId,
      worktreePath: input.worktreePath,
      command: this.#command,
    });
    if (!detection.installed) {
      const message = `Codex CLI 不可用（${this.#command}）：${detection.error ?? "未安装或未在 PATH 中"}`;
      sessionLog.append("session.closed", { status: "failed", error: message });
      return { status: "failed", summary: message, sessionId, durationMs: Date.now() - startedAt, error: message };
    }
    if (input.signal?.aborted) {
      const message = "Codex 执行被取消（收到中断信号）";
      sessionLog.append("session.closed", { status: "cancelled", cancelled: true, error: message });
      return { status: "cancelled", summary: message, sessionId, ...(workerVersion ? { workerVersion } : {}), durationMs: Date.now() - startedAt, error: message };
    }

    const prompt = buildCodexPrompt(input.contract, input.feedback);
    const args = [
      "exec",
      "--json",
      "-s",
      this.#sandbox,
      "-c",
      `approval_policy="${this.#approvalPolicy}"`,
      "--cd",
      input.worktreePath,
      ...(options.model ? ["-m", options.model] : []),
      "-",
    ];
    const observer = options.observer;
    const accumulator = new CodexEventAccumulator();

    return await new Promise<CodexRunnerOutcome>((resolve) => {
      let settled = false;
      let timedOut = false;
      let cancelled = false;
      let spawnError: string | undefined;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      const decoder = new StringDecoder("utf8");

      const dispatch = (event: CodexNormalizedEvent): void => {
        sessionLog.append("codex.event", event);
        if (event.kind !== "item.completed") return;
        if (event.itemType === "agent_message" && event.text) observer?.onTextDelta?.(event.text);
        if (event.toolName) {
          const id = event.itemId ?? "codex_item";
          const detail = (event.toolDetail ?? "").slice(0, 160);
          observer?.onToolStarted?.({ id, name: event.toolName, arguments: { command: detail } });
          observer?.onToolFinished?.({
            toolCallId: id,
            toolName: event.toolName,
            isError: Boolean(event.isError),
            preview: detail,
            durationMs: 0,
          });
        }
      };

      const finalize = (code: number | null): void => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (onAbort) input.signal?.removeEventListener("abort", onAbort);
        for (const event of accumulator.finish()) dispatch(event);

        const rawStdout = Buffer.concat(stdoutChunks).toString("utf8");
        const rawStderr = Buffer.concat(stderrChunks).toString("utf8");
        const stdoutRef = options.artifacts.put(rawStdout).ref;
        const stderrRef = options.artifacts.put(rawStderr).ref;
        const durationMs = Date.now() - startedAt;
        const tokens =
          accumulator.usage.inputTokens > 0 || accumulator.usage.outputTokens > 0
            ? { input: accumulator.usage.inputTokens, output: accumulator.usage.outputTokens }
            : undefined;

        let status: CodexRunnerOutcome["status"] = "done";
        let summary = accumulator.lastAgentMessage?.trim() ?? "";
        let error: string | undefined;
        if (cancelled) {
          status = "cancelled";
          error = "Codex 执行被取消（收到中断信号）";
          summary = summary.length > 0 ? summary : error;
        } else if (timedOut) {
          status = "failed";
          error = `Codex 执行超时（${this.#timeoutMs}ms），已终止进程树`;
          summary = summary.length > 0 ? summary : error;
        } else if (spawnError !== undefined) {
          status = "failed";
          error = `无法启动 Codex CLI（${this.#command}）：${spawnError}`;
          summary = error;
        } else if (code !== 0) {
          status = "failed";
          const detail = accumulator.errorMessage ?? (rawStderr.trim().length > 0 ? rawStderr.trim().slice(-300) : "");
          error = `Codex 退出码 ${code ?? "null"}${detail.length > 0 ? `：${detail}` : ""}`;
          summary = summary.length > 0 ? summary : error;
        } else if (accumulator.errorMessage !== undefined) {
          status = "failed";
          error = `Codex 报告错误：${accumulator.errorMessage}`;
          summary = summary.length > 0 ? summary : error;
        } else if (summary.length === 0) {
          summary = "（Codex 未输出文字总结）";
        }
        summary = summary.slice(-4000);

        sessionLog.append("session.closed", {
          status,
          exitCode: code,
          timedOut,
          ...(workerVersion ? { workerVersion } : {}),
          rawLogRef: stdoutRef,
          stderrRef,
          durationMs,
          summary: summary.slice(0, 300),
          ...(error !== undefined ? { error } : {}),
        });
        resolve({
          status,
          summary,
          sessionId,
          rawLogRef: stdoutRef,
          ...(workerVersion ? { workerVersion } : {}),
          ...(tokens ? { tokens } : {}),
          durationMs,
          ...(error !== undefined ? { error } : {}),
        });
      };

      let child: ChildProcess;
      try {
        child = spawn(this.#command, args, {
          cwd: input.worktreePath,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          detached: process.platform !== "win32",
        }) as unknown as ChildProcess;
      } catch (error) {
        spawnError = error instanceof Error ? error.message : String(error);
        finalize(null);
        return;
      }

      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child.pid, child);
        killTimer = setTimeout(() => finalize(null), 1500);
        killTimer.unref?.();
      }, Math.max(1, this.#timeoutMs));
      timeoutTimer.unref?.();

      child.stdin?.on("error", () => {
        // The child may exit before reading stdin (spawn error / early exit); the close/error handlers report it.
      });
      try {
        child.stdin?.end(prompt, "utf8");
      } catch {
        // Ignore write failures; the exit code / error event decides the outcome.
      }
      onAbort = (): void => {
        cancelled = true;
        killProcessTree(child.pid, child);
        killTimer = setTimeout(() => finalize(null), 1500);
        killTimer.unref?.();
      };
      input.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutChunks.push(chunk);
        for (const event of accumulator.feed(decoder.write(chunk))) dispatch(event);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk);
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        spawnError = error.message;
        finalize(null);
      });
      child.once("close", (code: number | null) => finalize(code));
    });
  }
}
