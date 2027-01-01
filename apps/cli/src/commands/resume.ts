import path from "node:path";
import { shortId } from "@yfcode/contracts";
import {
  ArtifactStore,
  ensureYfDirs,
  loadConfig,
  loadProjectConfig,
  Redactor,
  resolveApiKey,
  resolveYfPaths,
  type YfPaths,
} from "@yfcode/core";
import {
  createOpenAiCompatibleGateway,
  type AgentObserver,
  type Approver,
  type ModelGateway,
} from "@yfcode/engine";
import { runConvoyResume, type ConvoyCallbacks } from "@yfcode/orchestrator";
import { createInteractiveApprover } from "../approval.js";
import { TerminalPrompter, type LinePrompter } from "../terminal.js";
import { createCliObserver, defaultAskUser, defaultConfirmPlan, defaultDecideResult, formatRunMetrics } from "./run.js";

export interface ResumeCommandOptions {
  runId: string;
  /** `--model`: switch the Driver brain at the resume boundary. */
  model?: string;
  cwd: string;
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
  codexCommand?: string;
  claudeCommand?: string;
  piCommand?: string;
  signal?: AbortSignal;
}

export interface ResumeCommandResult {
  exitCode: number;
  runId: string;
}

/** `yf resume <runId> [--model <id>]`: continue a run from its FlightState (pending cards handled directly). */
export async function runResumeCommand(options: ResumeCommandOptions): Promise<ResumeCommandResult> {
  const cwd = path.resolve(options.cwd);
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  const config = loadConfig({ paths, env });
  const apiKey = resolveApiKey(config, env);
  const redactor = new Redactor().register(apiKey);
  ensureYfDirs(paths);
  const projectConfig = loadProjectConfig(cwd);
  const artifacts = new ArtifactStore(paths.artifactsDir, redactor);
  const workerModel = config.models.worker;
  const baseUrl = config.provider["openai-compatible"].baseUrl;
  const gatewayFor =
    options.gatewayFor ??
    ((_role: "driver" | "worker", _model: string): ModelGateway => createOpenAiCompatibleGateway({ baseUrl, apiKey }));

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
    write(`YFcode Resume · Run ${options.runId}${options.model ? ` · 目标 Driver 模型 ${options.model}` : " · 沿用原 Driver 模型"}\n`);
    const result = await runConvoyResume({
      runId: options.runId,
      ...(options.model && options.model.trim().length > 0 ? { resumeModel: options.model.trim() } : {}),
      paths,
      config,
      projectConfig,
      workerModel,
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
