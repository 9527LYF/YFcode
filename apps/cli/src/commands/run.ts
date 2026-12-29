import { statSync } from "node:fs";
import path from "node:path";
import { shortId, type ConcreteWorkerKind } from "@yfcode/contracts";
import {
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
import {
  createOpenAiCompatibleGateway,
  type AgentObserver,
  type ApprovalRequest,
  type ApprovalResponse,
  type Approver,
  type ModelGateway,
} from "@yfcode/engine";
import {
  runConvoy,
  type ConvoyCallbacks,
  type ResultDecision,
} from "@yfcode/orchestrator";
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
}

export interface RunCommandResult {
  exitCode: number;
  runId?: string;
}

function createCliObserver(role: "driver" | "worker", write: (chunk: string) => void): AgentObserver {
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
      let detail = "";
      if (typeof args.command === "string") detail = `: ${args.command}`;
      else if (typeof args.path === "string") detail = ` ${args.path}`;
      else if (typeof args.taskId === "string") detail = ` task=${args.taskId}`;
      else if (typeof args.pattern === "string") detail = ` ${args.pattern}`;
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

function defaultConfirmPlan(prompter: LinePrompter | undefined, write: (chunk: string) => void): ConvoyCallbacks["confirmPlan"] {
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

function defaultDecideResult(prompter: LinePrompter | undefined, write: (chunk: string) => void): ConvoyCallbacks["decideResult"] {
  return async (input): Promise<ResultDecision> => {
    write(`\n${input.cardText}\n`);
    if (!prompter) {
      write("（非交互环境无法做出合并决策，已保存 Run）\n");
      return { action: "save" };
    }
    while (true) {
      const prompt =
        input.verdict === "verified"
          ? "[m]合并  [r]打回并说明  [d]放弃  [s]保存并退出 > "
          : input.verdict === "needs_review"
            ? "[m]人工确认合并（override）  [r]打回并说明  [d]放弃  [s]保存并退出 > "
            : "[r]打回并说明  [d]放弃  [s]保存并退出 > ";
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
      if (choice === "s" || choice === "save" || choice === "") return { action: "save" };
      write("无法识别的选项，请重新输入。\n");
    }
  };
}

function defaultAskUser(prompter: LinePrompter | undefined, write: (chunk: string) => void): ConvoyCallbacks["askUser"] {
  return async (input) => {
    write(`\n❓ ${input.question}${input.options && input.options.length > 0 ? `\n可选：${input.options.join(" / ")}` : ""}\n`);
    if (!prompter) return "（非交互环境无用户回答）";
    const answer = await prompter.question("回答 > ");
    return answer?.trim() || "（用户未回答）";
  };
}

function createInteractiveApprover(prompter: LinePrompter | undefined, write: (chunk: string) => void): Approver {
  return async (request: ApprovalRequest): Promise<ApprovalResponse> => {
    if (!prompter) {
      write(`\n[需要审批] ${request.command ?? request.toolName} → 非交互环境无法确认，已拒绝\n`);
      return "deny";
    }
    write(`\n⚠ 需要审批${request.danger ? "（危险命令）" : ""}：${request.command ?? request.toolName}\n  原因：${request.reason}\n`);
    const answer = (await prompter.question("允许执行？[a]允许一次  [s]本会话始终允许同类  [d]拒绝（默认）> "))
      ?.trim()
      .toLowerCase();
    if (answer === "a" || answer === "allow" || answer === "y") return "allow_once";
    if (answer === "s" || answer === "session") {
      if (request.cacheKey && !request.danger) return "allow_session";
      write("  该命令不支持“本会话始终允许”，按拒绝处理。\n");
      return "deny";
    }
    return "deny";
  };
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
    if (options.worker !== "native" && options.worker !== "codex") {
      throw new UsageError(`不支持的 --worker 值: ${options.worker}（可用: native；codex 将在 M4 接入）`);
    }
    if (options.worker === "codex") {
      throw new UsageError("Codex Worker 尚未接入（将在 M4 提供）；当前请使用 --worker native。");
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
    decideResult: options.callbacks?.decideResult ?? defaultDecideResult(prompter, write),
    askUser: options.callbacks?.askUser ?? defaultAskUser(prompter, write),
  };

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
    });
    write("\n");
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
    if (ownsPrompter) prompter?.close();
  }
}
