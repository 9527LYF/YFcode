import { StringDecoder } from "node:string_decoder";
import type { ChildProcess } from "node:child_process";
import { spawn } from "cross-spawn";
import { newId, type TaskContract } from "@yfcode/contracts";
import { SessionLog, type ArtifactStore, type Redactor } from "@yfcode/core";
import { killProcessTree, scrubEnv } from "@yfcode/workspace";
import type { AgentObserver } from "@yfcode/engine";
import { detectClaude } from "./detect.js";
import { ClaudeEventAccumulator, type ClaudeNormalizedEvent } from "./parser.js";

export interface ClaudeRunInput {
  runId: string;
  contract: TaskContract;
  attemptId: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  feedback?: string;
  signal?: AbortSignal;
}

export interface ClaudeRunnerOutcome {
  status: "done" | "failed" | "cancelled" | "interrupted";
  summary: string;
  sessionId?: string;
  rawLogRef?: string;
  workerVersion?: string;
  tokens?: { input?: number; output?: number };
  durationMs: number;
  error?: string;
}

export interface ClaudeWorkerRunnerOptions {
  claudeCommand?: string;
  /** Model passed as `--model`; omit / `inherit` to use Claude Code's own configured model. */
  model?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  artifacts: ArtifactStore;
  redactor: Redactor;
  sessionsDir: string;
  observer?: AgentObserver;
  /** Bypass Claude Code permission prompts inside the isolated attempt worktree (default true). */
  skipPermissions?: boolean;
}

/**
 * Builds the child environment for Claude Code: credentials are scrubbed and host-injected
 * Claude Code runtime markers are removed so a `claude` spawned from inside another Claude Code
 * session behaves like a normal standalone CLI (config dir/auth files are kept). Claude Code's
 * own auth environment variables are preserved because the CLI needs them to authenticate;
 * unrelated credentials (e.g. OPENCODE_API_KEY) are still stripped.
 */
export function claudeChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = scrubEnv(base);
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    const value = base[key];
    if (value !== undefined && value.trim().length > 0) env[key] = value;
  }
  for (const key of Object.keys(env)) {
    if (/^(?:CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CLAUDE_CODE_SSE_PORT|CLAUDE_CODE_AGENT|CLAUDE_CODE_PARENT_SESSION_ID)$/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

/** Builds the prompt passed to `claude -p` via stdin. */
export function buildClaudePrompt(contract: TaskContract, feedback?: string): string {
  const lines = [
    "你是 YFcode 车队的 Worker（由 Claude Code 适配器驱动）。请在当前工作区内完成下面的任务合同。",
    "",
    `合同 ID：${contract.id}`,
    `任务：${contract.title}（${contract.taskType}）`,
    `目标：${contract.goal}`,
    `允许修改的路径（allowedPaths）：${contract.scope.allowedPaths.join(", ")}`,
    `禁止修改（mustNotEdit / protectedPaths）：${contract.scope.mustNotEdit.join(", ") || "（无额外）"}`,
    `项目已定义的验证命令名（见 .yf/project.yaml）：${contract.verification.commands.join(", ") || "（无）"}`,
  ];
  if (contract.inputs.files && contract.inputs.files.length > 0) lines.push(`参考文件：${contract.inputs.files.join(", ")}`);
  if (contract.permissions) {
    lines.push(
      `权限信封：允许修改的受保护路径=${contract.permissions.allowProtectedPaths.join(", ") || "（无）"}；网络=${contract.permissions.network}；免审批命令=${contract.permissions.allowedCommands.join(", ") || "（无）"}`,
    );
  }
  if (contract.verification.repro) {
    lines.push(
      `验证档位：L1（公开 repro：${contract.verification.repro.argv.join(" ")}；repro 文件受保护不可修改）`,
      ...contract.verification.repro.files.map((file) => `repro 文件 ${file.path} (sha256 ${file.sha256.slice(0, 12)}…)`),
    );
  } else if (contract.verification.reproDegraded) {
    lines.push(`验证档位：L0（repro 降级：${contract.verification.reproDegraded.reason}）`);
  }
  if (contract.verification.gates) {
    const gates = contract.verification.gates;
    const publicSpecs = gates.specs.filter((spec) => spec.visibility === "public");
    lines.push(
      `验证档位：L2（公开门禁 ${publicSpecs.length} 条；隐藏门禁 ${gates.specs.length - publicSpecs.length} 条不可见；独立性 ${gates.independenceTier}）`,
      "门禁文件受保护，禁止修改。",
    );
  } else if (contract.verification.gateDegraded) {
    lines.push(`验证档位：L0（L2 门禁降级：${contract.verification.gateDegraded.reason}）`);
  }
  if (contract.inputs.brief.trim().length > 0) lines.push("", "补充说明：", contract.inputs.brief.trim());
  lines.push(
    "",
    "要求：",
    "1. 只在当前工作区内活动，只修改 allowedPaths 内的文件，不要触碰禁止修改的路径。",
    "2. 不要执行 git commit / push；你的工作区改动会由系统收集和提交。",
    "3. 完成后在一段简洁的文字里总结：改了什么、验证了什么、还有什么风险。",
  );
  if (feedback && feedback.trim().length > 0) lines.push("", "上一轮交付被打回的反馈（本次必须处理）：", feedback.trim());
  return lines.join("\n");
}

/** Claude Code Worker adapter: `claude -p --output-format stream-json --verbose` with prompt via stdin. */
export class ClaudeWorkerRunner {
  readonly kind = "claude" as const;
  readonly #options: ClaudeWorkerRunnerOptions;
  readonly #command: string;
  readonly #timeoutMs: number;

  constructor(options: ClaudeWorkerRunnerOptions) {
    this.#options = options;
    this.#command = options.claudeCommand ?? "claude";
    this.#timeoutMs = options.timeoutMs ?? 20 * 60 * 1000;
  }

  async run(input: ClaudeRunInput): Promise<ClaudeRunnerOutcome> {
    const options = this.#options;
    const startedAt = Date.now();
    const sessionId = newId("session");
    const sessionLog = SessionLog.forSession(options.sessionsDir, sessionId, options.redactor);
    const env = claudeChildEnv(options.env ?? process.env);
    const detection = await detectClaude(this.#command, env);
    const workerVersion = detection.installed ? detection.version : undefined;
    sessionLog.append("session.started", {
      mode: "worker",
      workerKind: "claude",
      ...(workerVersion ? { workerVersion } : {}),
      runId: input.runId,
      taskId: input.contract.taskId,
      attemptId: input.attemptId,
      worktreePath: input.worktreePath,
      command: this.#command,
    });
    if (!detection.installed) {
      const message = `Claude Code CLI 不可用（${this.#command}）：${detection.error ?? "未安装或未在 PATH 中"}`;
      sessionLog.append("session.closed", { status: "failed", error: message });
      return { status: "failed", summary: message, sessionId, durationMs: Date.now() - startedAt, error: message };
    }
    if (input.signal?.aborted) {
      const message = "Claude Code 执行被取消（收到中断信号）";
      sessionLog.append("session.closed", { status: "cancelled", cancelled: true, error: message });
      return { status: "cancelled", summary: message, sessionId, ...(workerVersion ? { workerVersion } : {}), durationMs: Date.now() - startedAt, error: message };
    }

    const model = options.model?.trim();
    const useModel = model && model.length > 0 && model.toLowerCase() !== "inherit";
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      ...(useModel ? ["--model", model!] : []),
      ...(options.skipPermissions === false ? [] : ["--dangerously-skip-permissions"]),
    ];
    const prompt = buildClaudePrompt(input.contract, input.feedback);
    const observer = options.observer;
    const accumulator = new ClaudeEventAccumulator();

    return await new Promise<ClaudeRunnerOutcome>((resolve) => {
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
      const toolStarts = new Map<string, { name: string; detail: string; startedAt: number }>();

      const dispatch = (event: ClaudeNormalizedEvent): void => {
        sessionLog.append("claude.event", event);
        if (event.kind === "assistant.tool_use" && event.toolName) {
          const id = event.itemId ?? "claude_item";
          const detail = event.toolDetail ?? "";
          toolStarts.set(id, { name: event.toolName, detail, startedAt: Date.now() });
          observer?.onToolStarted?.({ id, name: event.toolName, arguments: { detail } });
          return;
        }
        if (event.kind === "user.tool_result") {
          const id = event.itemId ?? "";
          const started = toolStarts.get(id);
          toolStarts.delete(id);
          observer?.onToolFinished?.({
            toolCallId: id || "claude_tool",
            toolName: started?.name ?? "tool",
            isError: event.isError === true,
            preview: (event.text ?? event.summary).slice(0, 300),
            durationMs: started ? Date.now() - started.startedAt : 0,
          });
          return;
        }
        if (event.kind === "assistant.text" && event.text) observer?.onTextDelta?.(event.text);
      };

      const finalize = (code: number | null): void => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (onAbort) input.signal?.removeEventListener("abort", onAbort);
        const durationMs = Date.now() - startedAt;
        const rawLogRef = options.artifacts.put(
          [
            `$ ${this.#command} ${args.join(" ")}`,
            `exitCode=${code === null ? "null" : code} timedOut=${timedOut} cancelled=${cancelled}`,
            "--- prompt ---",
            prompt,
            "--- stdout ---",
            Buffer.concat(stdoutChunks).toString("utf8"),
            "--- stderr ---",
            Buffer.concat(stderrChunks).toString("utf8"),
            "",
          ].join("\n"),
        ).ref;
        const tokens = {
          ...(accumulator.usage.inputTokens > 0 ? { input: accumulator.usage.inputTokens } : {}),
          ...(accumulator.usage.outputTokens > 0 ? { output: accumulator.usage.outputTokens } : {}),
        };
        const hasTokens = Object.keys(tokens).length > 0;
        if (cancelled) {
          const message = "Claude Code 执行被取消（收到中断信号）";
          sessionLog.append("session.closed", { status: "cancelled", error: message, durationMs, ...(accumulator.sessionId ? { claudeSessionId: accumulator.sessionId } : {}) });
          resolve({
            status: input.signal?.aborted ? "cancelled" : "interrupted",
            summary: message,
            sessionId,
            rawLogRef,
            ...(workerVersion ? { workerVersion } : {}),
            ...(hasTokens ? { tokens } : {}),
            durationMs,
            error: message,
          });
          return;
        }
        if (timedOut) {
          const message = `Claude Code 执行超时（${this.#timeoutMs}ms）`;
          sessionLog.append("session.closed", { status: "failed", error: message, durationMs, timedOut: true, ...(accumulator.sessionId ? { claudeSessionId: accumulator.sessionId } : {}) });
          resolve({
            status: "failed",
            summary: message,
            sessionId,
            rawLogRef,
            ...(workerVersion ? { workerVersion } : {}),
            ...(hasTokens ? { tokens } : {}),
            durationMs,
            error: message,
          });
          return;
        }
        if (spawnError !== undefined) {
          const message = `无法启动 Claude Code（${this.#command}）: ${spawnError}`;
          sessionLog.append("session.closed", { status: "failed", error: message, durationMs, ...(accumulator.sessionId ? { claudeSessionId: accumulator.sessionId } : {}) });
          resolve({
            status: "failed",
            summary: message,
            sessionId,
            rawLogRef,
            ...(workerVersion ? { workerVersion } : {}),
            durationMs,
            error: message,
          });
          return;
        }
        const failed = code !== 0 || accumulator.isError || accumulator.errorMessage !== undefined;
        if (failed || code === null) {
          const stderrDetail = Buffer.concat(stderrChunks).toString("utf8").trim().slice(-500);
          const error =
            accumulator.errorMessage ??
            (code === null ? "Claude Code 未正常退出" : `Claude Code 退出码 ${code}${stderrDetail.length > 0 ? `：${stderrDetail}` : ""}`);
          sessionLog.append("session.closed", { status: "failed", error, durationMs, ...(accumulator.sessionId ? { claudeSessionId: accumulator.sessionId } : {}) });
          resolve({
            status: "failed",
            summary: error,
            sessionId,
            rawLogRef,
            ...(workerVersion ? { workerVersion } : {}),
            ...(hasTokens ? { tokens } : {}),
            durationMs,
            error,
          });
          return;
        }
        const summary =
          (accumulator.lastResultText && accumulator.lastResultText.trim().length > 0
            ? accumulator.lastResultText.trim()
            : accumulator.events
                .filter((event) => event.kind === "assistant.text" && event.text)
                .map((event) => event.text)
                .join("\n")
                .trim()
          ).slice(-4000) || "（Claude Code 未输出文字总结）";
        sessionLog.append("session.closed", { status: "done", durationMs, ...(accumulator.sessionId ? { claudeSessionId: accumulator.sessionId } : {}) });
        resolve({
          status: "done",
          summary,
          sessionId,
          rawLogRef,
          ...(workerVersion ? { workerVersion } : {}),
          ...(hasTokens ? { tokens } : {}),
          durationMs,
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
        });
      } catch (error) {
        spawnError = error instanceof Error ? error.message : String(error);
        finalize(null);
        return;
      }
      child.stdin?.on("error", () => {
        // ignore EPIPE if CLI exits before reading stdin
      });
      child.stdin?.end(prompt, "utf8");
      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutChunks.push(chunk);
        for (const event of accumulator.feed(decoder.write(chunk))) dispatch(event);
      });
      child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
      child.once("error", (error: Error) => {
        spawnError = error.message;
        finalize(null);
      });
      child.once("close", (code: number | null) => {
        for (const event of accumulator.finish()) dispatch(event);
        finalize(code);
      });
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killProcessTree(child.pid, child);
        killTimer = setTimeout(() => finalize(null), 1500);
        killTimer.unref?.();
      }, this.#timeoutMs);
      timeoutTimer.unref?.();
      onAbort = (): void => {
        if (settled) return;
        cancelled = true;
        killProcessTree(child.pid, child);
        killTimer = setTimeout(() => finalize(null), 1500);
        killTimer.unref?.();
      };
      input.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
