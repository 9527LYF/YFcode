import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import {
  ArtifactStore,
  ensureYfDirs,
  loadConfig,
  loadPolicyConfig,
  Redactor,
  resolveApiKey,
  resolveYfPaths,
  RuntimeError,
  SessionLog,
  UsageError,
  type YfPaths,
} from "@yfcode/core";
import {
  AgentLoop,
  buildWorkerSystemPrompt,
  createOpenAiCompatibleGateway,
  createWorkerTools,
  ToolPolicy,
  type AgentObserver,
  type ApprovalRequest,
  type ApprovalResponse,
  type Approver,
  type ModelGateway,
  type TurnResult,
} from "@yfcode/engine";
import { createInteractiveApprover } from "../approval.js";
import { TerminalPrompter, type LinePrompter } from "../terminal.js";

export interface SoloOptions {
  cwd: string;
  /** When omitted, starts an interactive REPL. */
  goal?: string;
  env?: NodeJS.ProcessEnv;
  paths?: YfPaths;
  /** Raw stdout writer (chunks); defaults to process.stdout.write. */
  write?: (text: string) => void;
  /** stderr line writer; defaults to console.error. */
  printError?: (line: string) => void;
  /** Injected approver for tests; when omitted an interactive TTY prompt (or fail-closed deny) is used. */
  approver?: Approver;
  /** Injected line prompter (tests / embedding). */
  prompter?: LinePrompter;
  /** Injected model gateway (tests). */
  gateway?: ModelGateway;
  model?: string;
  isTTY?: boolean;
}

export interface SoloResult {
  exitCode: number;
  sessionId: string | null;
  turns: TurnResult[];
}

function gitOutput(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  return { ok: result.status === 0, stdout: result.stdout ?? "" };
}

/** Returns a human readable diff stat for the working tree, or null when cwd is not inside a git repository. */
export function workingTreeSummary(cwd: string): string | null {
  const inside = gitOutput(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") return null;
  const status = gitOutput(cwd, ["status", "--porcelain"]).stdout.trimEnd();
  const diff = gitOutput(cwd, ["diff", "--stat"]).stdout.trimEnd();
  const staged = gitOutput(cwd, ["diff", "--cached", "--stat"]).stdout.trimEnd();
  if (status.length === 0 && diff.length === 0 && staged.length === 0) return "工作区无改动。";

  const sections: string[] = [];
  if (diff.length > 0) sections.push(`未暂存改动：\n${diff}`);
  if (staged.length > 0) sections.push(`已暂存改动：\n${staged}`);
  const untracked = status
    .split(/\r?\n/)
    .filter((line) => line.startsWith("?? "))
    .map((line) => line.slice(3));
  if (untracked.length > 0) sections.push(`未跟踪文件：\n${untracked.join("\n")}`);
  if (sections.length === 0) sections.push(status);
  return sections.join("\n\n");
}

function createDenyApprover(write: (text: string) => void): Approver {
  return async (request: ApprovalRequest): Promise<ApprovalResponse> => {
    write(`\n[需要审批] ${request.command ?? request.toolName} → 非交互环境无法确认，已拒绝\n`);
    return "deny";
  };
}

function newTurnSessionId(): string {
  return `session_${randomBytes(6).toString("hex")}`;
}

/**
 * `yf solo`: native Worker seat coding directly in the current repository with per-tool approvals.
 * Without `goal`, runs a multi-turn REPL (`/new`, `/exit`).
 */
export async function runSolo(options: SoloOptions): Promise<SoloResult> {
  const cwd = path.resolve(options.cwd);
  let stat;
  try {
    stat = statSync(cwd);
  } catch {
    throw new RuntimeError(`目录不存在: ${cwd}`);
  }
  if (!stat.isDirectory()) throw new RuntimeError(`不是目录: ${cwd}`);

  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  const config = loadConfig({ paths, env });
  const apiKey = resolveApiKey(config, env);
  const redactor = new Redactor().register(apiKey);
  ensureYfDirs(paths);
  const artifacts = new ArtifactStore(paths.artifactsDir, redactor);
  const gateway =
    options.gateway ??
    createOpenAiCompatibleGateway({
      baseUrl: config.provider["openai-compatible"].baseUrl,
      apiKey,
    });
  const model = options.model ?? config.models.worker;
  const tools = createWorkerTools();

  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const printError = options.printError ?? ((line: string) => console.error(line));
  const tty = options.isTTY ?? Boolean(process.stdin.isTTY);
  const wantsRepl = options.goal === undefined;
  if (wantsRepl && !options.prompter && !tty) {
    throw new UsageError("yf solo 不带目标时需要交互式终端；非交互环境请使用 yf solo \"<目标>\"。");
  }

  let prompter: LinePrompter | undefined = options.prompter;
  let ownsPrompter = false;
  if (wantsRepl && !prompter) {
    prompter = new TerminalPrompter();
    ownsPrompter = true;
  }
  const approver: Approver =
    options.approver ??
    (prompter ? createInteractiveApprover(prompter, write) : createDenyApprover(write));

  let sawText = false;
  const observer: AgentObserver = {
    onTextDelta: (delta) => {
      sawText = true;
      write(delta);
    },
    onToolStarted: (call) => {
      if (sawText) {
        write("\n");
        sawText = false;
      }
      const args = call.arguments as Record<string, unknown>;
      const rawCommand = typeof args.command === "string" ? args.command.replace(/\s+/g, " ") : "";
      const command = rawCommand.length > 0 ? `: ${rawCommand.length > 140 ? `${rawCommand.slice(0, 140)}…` : rawCommand}` : "";
      const target = typeof args.path === "string" ? ` ${args.path}` : "";
      write(`\n⚙ ${call.name}${command || target}\n`);
    },
    onToolFinished: (info) => {
      write(
        `  ${info.isError ? "✗" : "✓"} ${info.toolName}${
          info.isError ? ` — ${info.preview}` : ` (${info.durationMs}ms)`
        }\n`,
      );
    },
    onToolDenied: (info) => {
      write(`  ⊘ ${info.toolName}: ${info.reason}\n`);
    },
    onToolRejected: (info) => {
      write(`  ⊘ ${info.toolName}: ${info.reason}\n`);
    },
  };

  const systemPrompt = buildWorkerSystemPrompt({ repoRoot: cwd, mode: "solo" });

  interface SoloSession {
    sessionId: string;
    loop: AgentLoop;
  }
  const createSession = (): SoloSession => {
    const sessionId = newTurnSessionId();
    const sessionLog = SessionLog.forSession(paths.sessionsDir, sessionId, redactor);
    sessionLog.append("session.started", { mode: "solo", model, cwd, sessionId });
    const policy = new ToolPolicy({
      workspaceRoot: cwd,
      preAuthorizedCommands: loadPolicyConfig(cwd).approvals.commands,
    });
    const loop = new AgentLoop({
      gateway,
      model,
      systemPrompt,
      tools,
      policy,
      workingDir: cwd,
      workspaceRoot: cwd,
      approver,
      sessionLog,
      artifacts,
      observer,
      maxSteps: config.limits.maxSteps.worker,
    });
    return { sessionId, loop };
  };

  const printDiffSummary = (): void => {
    const summary = workingTreeSummary(cwd);
    if (summary === null) {
      write("\n（当前目录不是 git 仓库，未生成 diff 统计）\n");
    } else {
      write(`\n改动统计：\n${summary}\n`);
    }
  };

  const reportTurn = (result: TurnResult): number => {
    if (sawText || (result.text.length > 0 && !result.text.endsWith("\n"))) {
      write("\n");
      sawText = false;
    }
    if (result.status === "completed") {
      printDiffSummary();
      return 0;
    }
    if (result.status === "max_steps") {
      printError(`已达到最大步数上限（${result.steps} 步），任务未完成。`);
      printDiffSummary();
      return 1;
    }
    if (result.status === "cancelled") {
      printError("已取消。");
      return 1;
    }
    printError(`错误：${result.error ?? "模型调用失败"}`);
    return 1;
  };

  const turns: TurnResult[] = [];
  let session: SoloSession | null = null;
  let lastSessionId: string | null = null;
  let activeController: AbortController | null = null;
  const onSigint = (): void => {
    if (activeController && !activeController.signal.aborted) {
      activeController.abort();
      write("\n收到中断信号（SIGINT），正在停止当前模型请求/工具/子进程…\n");
    } else {
      write("\n");
    }
  };
  process.on("SIGINT", onSigint);
  const runTurnWithSignal = async (loop: AgentLoop, input: string): Promise<TurnResult> => {
    const controller = new AbortController();
    activeController = controller;
    try {
      return await loop.runTurn(input, { signal: controller.signal });
    } finally {
      activeController = null;
    }
  };
  try {
    if (wantsRepl) {
      session = createSession();
      lastSessionId = session.sessionId;
      write(`YFcode Solo · 模型 ${model} · 目录 ${cwd}\n会话 ${session.sessionId} · /new 新会话 · /exit 退出\n`);
      while (true) {
        const line = await prompter!.question("\n你> ");
        if (line === null) break;
        const input = line.trim();
        if (input.length === 0) continue;
        if (input === "/exit" || input === "/quit") break;
        if (input === "/new") {
          session = createSession();
          lastSessionId = session.sessionId;
          write(`\n已开始新会话 ${session.sessionId}\n`);
          continue;
        }
        const result = await runTurnWithSignal(session.loop, input);
        turns.push(result);
        reportTurn(result);
      }
      return { exitCode: 0, sessionId: lastSessionId, turns };
    }

    session = createSession();
    lastSessionId = session.sessionId;
    write(`YFcode Solo · 模型 ${model} · 目录 ${cwd}\n会话 ${session.sessionId}\n`);
    const result = await runTurnWithSignal(session.loop, options.goal!.trim());
    turns.push(result);
    const exitCode = reportTurn(result);
    return { exitCode, sessionId: lastSessionId, turns };
  } finally {
    process.off("SIGINT", onSigint);
    if (ownsPrompter) prompter?.close();
  }
}
