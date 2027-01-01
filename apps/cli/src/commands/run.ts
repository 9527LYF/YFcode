import { statSync } from "node:fs";
import path from "node:path";
import { shortId, type ConcreteWorkerKind } from "@yfcode/contracts";
import {
  ArtifactStore,
  ensureYfDirs,
  loadConfig,
  loadProjectConfig,
  Redactor,
  resolveApiKey,
  resolveYfPaths,
  RuntimeError,
  UsageError,
  type YfPaths,
} from "@yfcode/core";
import type { EvidenceBundle } from "@yfcode/contracts";
import {
  createOpenAiCompatibleGateway,
  type AgentObserver,
  type Approver,
  type ModelGateway,
} from "@yfcode/engine";
import {
  runConvoy,
  type ConvoyCallbacks,
  type ConvoyResult,
  type ResultDecision,
} from "@yfcode/orchestrator";
import { createInteractiveApprover } from "../approval.js";
import { TerminalPrompter, type LinePrompter } from "../terminal.js";

export interface RunCommandOptions {
  cwd: string;
  goal: string;
  worker?: string;
  model?: string;
  env?: NodeJS.ProcessEnv;
  paths?: YfPaths;
  write?: (chunk: string) => void;
  printError?: (line: string) => void;
  prompter?: LinePrompter;
  isTTY?: boolean;
  approver?: Approver;
  gatewayFor?: (role: "driver" | "worker", model: string) => ModelGateway;
  callbacks?: Partial<ConvoyCallbacks>;
  observerFor?: (role: "driver" | "worker") => AgentObserver | undefined;
  /** Test hook: override the codex executable used by the default codex worker runner. */
  codexCommand?: string;
  /** Test hook: override the claude executable used by the default claude worker runner. */
  claudeCommand?: string;
  /** Test hook: override the pi executable used by the default pi worker runner. */
  piCommand?: string;
  /** Optional external cancellation signal (tests); SIGINT is wired to the same signal in interactive use. */
  signal?: AbortSignal;
}

export interface RunCommandResult {
  exitCode: number;
  runId?: string;
}

export function createCliObserver(role: "driver" | "worker", write: (chunk: string) => void): AgentObserver {
  const label = role === "driver" ? "Driver" : "Worker";
  let textOpen = false;
  return {
    onTextDelta: (delta) => {
      if (delta.length === 0) return;
      if (!textOpen) {
        write(`\n${label}> `);
        textOpen = true;
      }
      write(delta);
    },
    onToolStarted: (call) => {
      if (textOpen) {
        write("\n");
        textOpen = false;
      }
      const args = call.arguments as Record<string, unknown>;
      const truncate = (value: string, max = 140): string => (value.length > max ? `${value.slice(0, max)}…` : value);
      let detail = "";
      if (typeof args.command === "string") detail = `: ${truncate(args.command.replace(/\s+/g, " "))}`;
      else if (typeof args.path === "string") detail = ` ${truncate(args.path)}`;
      else if (typeof args.taskId === "string") detail = ` task=${args.taskId}`;
      else if (typeof args.pattern === "string") detail = ` ${truncate(args.pattern)}`;
      write(`\n[${label}] ⚙ ${call.name}${detail}\n`);
    },
    onToolFinished: (info) => {
      write(
        `  [${label}] ${info.isError ? "✗" : "✓"} ${info.toolName}${
          info.isError ? ` — ${info.preview}` : ` (${info.durationMs}ms)`
        }\n`,
      );
    },
    onToolDenied: (info) => {
      write(`  [${label}] ⊘ ${info.toolName}: ${info.reason}\n`);
    },
    onToolRejected: (info) => {
      write(`  [${label}] ⊘ ${info.toolName}: ${info.reason}\n`);
    },
  };
}

export function defaultConfirmPlan(prompter: LinePrompter | undefined, write: (chunk: string) => void): ConvoyCallbacks["confirmPlan"] {
  return async (input) => {
    write(`\n${input.cardText}\n`);
    if (!prompter) {
      write("（非交互环境无法确认计划，已按拒绝处理）\n");
      return { approved: false, reason: "非交互环境无法确认计划" };
    }
    const answer = (await prompter.question("确认并派发？[y]确认 [n]拒绝并说明 > "))?.trim().toLowerCase();
    if (answer === "y" || answer === "yes") return { approved: true };
    let reason = "";
    if (answer === "n" || answer === "no" || answer === undefined) {
      reason = (await prompter.question("拒绝原因（可留空）> "))?.trim() ?? "";
    }
    return { approved: false, reason: reason.length > 0 ? reason : "用户未确认计划" };
  };
}

export function defaultDecideResult(
  prompter: LinePrompter | undefined,
  write: (chunk: string) => void,
  readDiff?: (evidence: EvidenceBundle) => string,
): ConvoyCallbacks["decideResult"] {
  return async (input): Promise<ResultDecision> => {
    write(`\n${input.cardText}\n`);
    if (!prompter) {
      write("（非交互环境无法做出合并决策，已保存 Run）\n");
      return { action: "save" };
    }
    while (true) {
      const prompt =
        input.verdict === "verified"
          ? "[m]合并  [r]打回并说明  [d]放弃  [v]查看 diff  [s]保存并退出 > "
          : input.verdict === "needs_review"
            ? "[m]人工确认合并（override）  [r]打回并说明  [d]放弃  [v]查看 diff  [s]保存并退出 > "
            : "[r]打回并说明  [d]放弃  [v]查看 diff  [s]保存并退出 > ";
      const raw = await prompter.question(prompt);
      if (raw === null) return { action: "save" };
      const choice = raw.trim().toLowerCase();
      if (choice === "m" || choice === "merge") {
        if (input.verdict === "verified") return { action: "merge" };
        if (input.verdict === "needs_review") {
          const confirm = (
            await prompter.question("该结果未通过自动验证（needs_review）。仍要人工确认合并吗？[y/N] > ")
          )
            ?.trim()
            .toLowerCase();
          if (confirm === "y" || confirm === "yes") return { action: "merge_override", reason: "人工确认合并 needs_review 结果" };
          write("已取消合并。\n");
          continue;
        }
        write("只有 verified 或 needs_review 的结果才能合并。\n");
        continue;
      }
      if (choice === "r" || choice === "rework") {
        const reason = (await prompter.question("打回原因（给 Driver/Worker 的反馈）> "))?.trim();
        return { action: "rework", reason: reason && reason.length > 0 ? reason : "未说明原因" };
      }
      if (choice === "d" || choice === "abandon") return { action: "abandon" };
      if (choice === "v" || choice === "diff") {
        if (!readDiff) {
          write("当前环境不支持查看 diff；可在终端执行 yf diff <attemptId>。\n");
        } else {
          try {
            const patch = readDiff(input.evidence);
            write(`\n${patch.endsWith("\n") ? patch : `${patch}\n`}`);
          } catch (error) {
            write(`无法读取 diff：${error instanceof Error ? error.message : String(error)}\n`);
          }
        }
        continue;
      }
      if (choice === "s" || choice === "save" || choice === "") return { action: "save" };
      write("无法识别的选项，请重新输入。\n");
    }
  };
}

export function defaultAskUser(prompter: LinePrompter | undefined, write: (chunk: string) => void): ConvoyCallbacks["askUser"] {
  return async (input) => {
    write(`\n❓ ${input.question}${input.options && input.options.length > 0 ? `\n可选：${input.options.join(" / ")}` : ""}\n`);
    if (!prompter) return "（非交互环境无用户回答）";
    const answer = await prompter.question("回答 > ");
    return answer?.trim() || "（用户未回答）";
  };
}

export function formatRunMetrics(result: Pick<ConvoyResult, "usage" | "timing">): string[] {
  const usage = result.usage;
  const timing = result.timing;
  return [
    `用量：Driver ${usage.driver.inputTokens} in / ${usage.driver.outputTokens} out · Worker ${usage.worker.inputTokens} in / ${usage.worker.outputTokens} out · 合计 ${usage.total.inputTokens} in / ${usage.total.outputTokens} out · 费用 unknown（订阅制）\n`,
    `计时：wall ${(timing.wallMs / 1000).toFixed(1)}s · humanWait ${(timing.humanWaitMs / 1000).toFixed(1)}s · active ${(timing.activeMs / 1000).toFixed(1)}s\n`,
  ];
}

/** `yf run "<goal>"`: drive one convoy run with the native driver + worker(s). */
export async function runConvoyCommand(options: RunCommandOptions): Promise<RunCommandResult> {
  const cwd = path.resolve(options.cwd);
  let stat;
  try {
    stat = statSync(cwd);
  } catch {
    throw new RuntimeError(`目录不存在: ${cwd}`);
  }
  if (!stat.isDirectory()) throw new RuntimeError(`不是目录: ${cwd}`);

  const goal = options.goal.trim();
  if (goal.length === 0) throw new UsageError("请提供任务目标，例如：yf run \"修复某个测试\"");

  let workerOverride: ConcreteWorkerKind | undefined;
  if (options.worker !== undefined) {
    if (options.worker !== "native" && options.worker !== "codex" && options.worker !== "claude" && options.worker !== "pi") {
      throw new UsageError(`不支持的 --worker 值: ${options.worker}（可用: native, codex, claude, pi）`);
    }
    workerOverride = options.worker;
  }

  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  const config = loadConfig({ paths, env });
  const apiKey = resolveApiKey(config, env);
  const redactor = new Redactor().register(apiKey);
  ensureYfDirs(paths);
  const projectConfig = loadProjectConfig(cwd);
  const artifacts = new ArtifactStore(paths.artifactsDir, redactor);
  const driverModel = options.model ?? config.models.driver;
  const workerModel = config.models.worker;
  const baseUrl = config.provider["openai-compatible"].baseUrl;
  const gatewayFor =
    options.gatewayFor ??
    ((_role: "driver" | "worker", _model: string): ModelGateway =>
      createOpenAiCompatibleGateway({ baseUrl, apiKey }));

  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const printError = options.printError ?? ((line: string) => console.error(line));
  const tty = options.isTTY ?? Boolean(process.stdin.isTTY);
  const prompter: LinePrompter | undefined = options.prompter ?? (tty ? new TerminalPrompter() : undefined);
  const ownsPrompter = options.prompter === undefined && prompter !== undefined;
  const observerFor = options.observerFor ?? ((role: "driver" | "worker") => createCliObserver(role, write));
  const approver: Approver = options.approver ?? createInteractiveApprover(prompter, write);

  const callbacks: ConvoyCallbacks = {
    confirmPlan: options.callbacks?.confirmPlan ?? defaultConfirmPlan(prompter, write),
    decideResult:
      options.callbacks?.decideResult ??
      defaultDecideResult(prompter, write, (evidence) => artifacts.readText(evidence.diffRef)),
    askUser: options.callbacks?.askUser ?? defaultAskUser(prompter, write),
  };

  const controller = new AbortController();
  const onSigint = (): void => {
    if (!controller.signal.aborted) {
      controller.abort();
      write("\n收到中断信号（SIGINT），正在停止当前模型请求/子进程，并保留已有账本与工作树…\n");
    }
  };
  process.on("SIGINT", onSigint);
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  try {
    write(`YFcode Convoy · Driver 模型 ${driverModel} · 目录 ${cwd}\n`);
    const result = await runConvoy({
      repoRoot: cwd,
      goal,
      paths,
      config,
      projectConfig,
      driverModel,
      workerModel,
      ...(workerOverride ? { workerOverride } : {}),
      gatewayFor,
      approver,
      redactor,
      callbacks,
      observerFor,
      ...(options.codexCommand ? { codexCommand: options.codexCommand } : {}),
      ...(options.claudeCommand ? { claudeCommand: options.claudeCommand } : {}),
      ...(options.piCommand ? { piCommand: options.piCommand } : {}),
      signal: controller.signal,
    });
    write("\n");
    for (const line of formatRunMetrics(result)) write(line);
    if (result.status === "completed") {
      const branch = `yf/integration/${shortId(result.runId)}`;
      write(`✓ Run ${result.runId} 已完成。\n`);
      write(`集成分支：${branch}（合并到当前分支请手动执行：git merge ${branch}）\n`);
      write(`查看详情：yf runs show ${result.runId}\n`);
    } else if (result.phase === "result_ready") {
      write(`已保存 Run ${result.runId}（result_ready）。查看详情：yf runs show ${result.runId}\n`);
    } else if (result.exitCode !== 0) {
      printError(`Run ${result.runId} 未完成（status=${result.status}, phase=${result.phase}）。查看详情：yf runs show ${result.runId}`);
    }
    return { exitCode: result.exitCode, runId: result.runId };
  } finally {
    process.off("SIGINT", onSigint);
    if (ownsPrompter) prompter?.close();
  }
}
