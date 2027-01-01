import { StringDecoder } from "node:string_decoder";
import type { ChildProcess } from "node:child_process";
import { spawn } from "cross-spawn";
import { newId, type TaskContract } from "@yfcode/contracts";
import { SessionLog, type ArtifactStore, type Redactor } from "@yfcode/core";
import { killProcessTree, scrubEnv } from "@yfcode/workspace";
import type { AgentObserver } from "@yfcode/engine";
import { detectPi } from "./detect.js";
import { PiEventAccumulator, type PiNormalizedEvent } from "./parser.js";

export interface PiRunInput {
  runId: string;
  contract: TaskContract;
  attemptId: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  feedback?: string;
  signal?: AbortSignal;
}

export interface PiRunnerOutcome {
  status: "done" | "failed" | "cancelled" | "interrupted";
  summary: string;
  sessionId?: string;
  rawLogRef?: string;
  workerVersion?: string;
  tokens?: { input?: number; output?: number };
  durationMs: number;
  error?: string;
}

export interface PiWorkerRunnerOptions {
  piCommand?: string;
  /** Model passed as `--model`; omit / `inherit` to use Pi's own configured default model. */
  model?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  artifacts: ArtifactStore;
  redactor: Redactor;
  sessionsDir: string;
  observer?: AgentObserver;
  /** Trust project-local `.pi` config/extensions for this run (`--approve`); defaults to `--no-approve`. */
  approveProject?: boolean;
}

/** Provider credential environment variables documented by Pi (`pi --help`). */
const PI_AUTH_ENV_KEYS = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANT_LING_API_KEY",
  "OPENAI_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "NVIDIA_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "CEREBRAS_API_KEY",
  "XAI_API_KEY",
  "FIREWORKS_API_KEY",
  "TOGETHER_API_KEY",
  "BASETEN_API_KEY",
  "OPENROUTER_API_KEY",
  "AI_GATEWAY_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
  "MISTRAL_API_KEY",
  "MINIMAX_API_KEY",
  "MOONSHOT_API_KEY",
  "OPENCODE_API_KEY",
  "KIMI_API_KEY",
  "META_API_KEY",
  "CLOUDFLARE_API_KEY",
  "QWEN_TOKEN_PLAN_TEAM_API_KEY",
  "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY",
  "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY",
  "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY",
  "XIAOMI_API_KEY",
  "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
] as const;

/**
 * Builds the child environment for Pi: unrelated credentials are scrubbed, while Pi's own
 * documented provider credential variables are preserved so the CLI can authenticate the same
 * way it does when the user runs it directly. Config/session variables (`PI_*`) survive scrub.
 */
export function piChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = scrubEnv(base);
  for (const key of PI_AUTH_ENV_KEYS) {
    const value = base[key];
    if (value !== undefined && value.trim().length > 0) env[key] = value;
  }
  return env;
}

/** Builds the prompt passed to `pi --mode json -p` via stdin. */
export function buildPiPrompt(contract: TaskContract, feedback?: string): string {
  const lines = [
    "你是 YFcode 车队的 Worker（由 Pi 外部适配器驱动）。请在当前工作区内完成下面的任务合同。",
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

/**
 * Pi Worker adapter: `pi --mode json -p --no-session --no-approve [--approve] [--model <id>]`
 * with the prompt written to stdin. Runs once per attempt, parses JSONL events into a normalized
 * SessionLog, and stores raw stdout/stderr/prompt in the ArtifactStore.
 */
export class PiWorkerRunner {
  readonly kind = "pi" as const;
  readonly #options: PiWorkerRunnerOptions;
  readonly #command: string;
  readonly #timeoutMs: number;

  constructor(options: PiWorkerRunnerOptions) {
    this.#options = options;
    this.#command = options.piCommand ?? "pi";
    this.#timeoutMs = options.timeoutMs ?? 20 * 60 * 1000;
  }

  async run(input: PiRunInput): Promise<PiRunnerOutcome> {
    const options = this.#options;
    const startedAt = Date.now();
    const sessionId = newId("session");
    const sessionLog = SessionLog.forSession(options.sessionsDir, sessionId, options.redactor);
    const env = piChildEnv(options.env ?? process.env);
    const detection = await detectPi(this.#command, env);
    const workerVersion = detection.installed ? detection.version : undefined;
    sessionLog.append("session.started", {
      mode: "worker",
      workerKind: "pi",
      ...(workerVersion ? { workerVersion } : {}),
      runId: input.runId,
      taskId: input.contract.taskId,
      attemptId: input.attemptId,
      worktreePath: input.worktreePath,
      command: this.#command,
    });
    if (!detection.installed) {
      const message = `Pi CLI 不可用（${this.#command}）：${detection.error ?? "未安装或未在 PATH 中"}`;
      sessionLog.append("session.closed", { status: "failed", error: message });
      return { status: "failed", summary: message, sessionId, durationMs: Date.now() - startedAt, error: message };
    }
    if (input.signal?.aborted) {
      const message = "Pi 执行被取消（收到中断信号）";
      sessionLog.append("session.closed", { status: "cancelled", cancelled: true, error: message });
      return { status: "cancelled", summary: message, sessionId, ...(workerVersion ? { workerVersion } : {}), durationMs: Date.now() - startedAt, error: message };
    }

    const model = options.model?.trim();
    const useModel = model !== undefined && model.length > 0 && model.toLowerCase() !== "inherit";
    const args = [
      "--mode",
      "json",
      "-p",
      "--no-session",
      ...(options.approveProject === true ? ["--approve"] : ["--no-approve"]),
      ...(useModel ? ["--model", model!] : []),
    ];
    const prompt = buildPiPrompt(input.contract, input.feedback);
    const observer = options.observer;
    const accumulator = new PiEventAccumulator();

    return await new Promise<PiRunnerOutcome>((resolve) => {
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

      const dispatch = (event: PiNormalizedEvent): void => {
        sessionLog.append("pi.event", event);
        if (event.kind === "assistant.delta" && event.text) {
          observer?.onTextDelta?.(event.text);
          return;
        }
        if (event.kind === "tool.start" && event.toolName) {
          const id = event.itemId ?? "pi_item";
          const detail = event.toolDetail ?? "";
          toolStarts.set(id, { name: event.toolName, detail, startedAt: Date.now() });
          observer?.onToolStarted?.({ id, name: event.toolName, arguments: { detail } });
          return;
        }
        if (event.kind === "tool.end") {
          const id = event.itemId ?? "";
          const started = toolStarts.get(id);
          toolStarts.delete(id);
          observer?.onToolFinished?.({
            toolCallId: id || "pi_tool",
            toolName: event.toolName ?? started?.name ?? "tool",
            isError: event.isError === true,
            preview: (event.text ?? event.summary).slice(0, 300),
            durationMs: event.durationMs ?? (started ? Date.now() - started.startedAt : 0),
          });
        }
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
        const closeExtra = {
          exitCode: code,
          ...(accumulator.sessionId ? { piSessionId: accumulator.sessionId } : {}),
          ...(accumulator.model ? { model: accumulator.model } : {}),
        };
        if (cancelled) {
          const message = "Pi 执行被取消（收到中断信号）";
          sessionLog.append("session.closed", { status: "cancelled", error: message, durationMs, ...closeExtra });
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
          const message = `Pi 执行超时（${this.#timeoutMs}ms）`;
          sessionLog.append("session.closed", { status: "failed", error: message, durationMs, timedOut: true, ...closeExtra });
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
          const message = `无法启动 Pi（${this.#command}）: ${spawnError}`;
          sessionLog.append("session.closed", { status: "failed", error: message, durationMs, ...closeExtra });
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
            (code === null ? "Pi 未正常退出" : `Pi 退出码 ${code}${stderrDetail.length > 0 ? `：${stderrDetail}` : ""}`);
          sessionLog.append("session.closed", { status: "failed", error, durationMs, ...closeExtra });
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
        const summary = (accumulator.lastAssistantText?.trim() || "（Pi 未输出文字总结）").slice(-4000);
        sessionLog.append("session.closed", { status: "done", durationMs, ...closeExtra });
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
