import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { newId } from "@yfcode/contracts";
import {
  ArtifactStore,
  ensureYfDirs,
  loadPolicyConfig,
  Redactor,
  resolveApiKey,
  RuntimeError,
  SessionLog,
  UsageError,
  type YfConfig,
  type YfPaths,
} from "@yfcode/core";
import {
  AgentLoop,
  buildWorkerSystemPrompt,
  createOpenAiCompatibleGateway,
  createWorkerTools,
  ToolPolicy,
  type ApprovalRequest,
  type ApprovalResponse,
  type ModelGateway,
  type ModelMessage,
  type TurnResult,
} from "@yfcode/engine";

export interface AgentShellUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface AgentShellState {
  sessionId: string;
  model: string;
  cwd: string;
  title: string;
  running: boolean;
  turns: number;
  usage: AgentShellUsage;
  pendingApproval: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ShellApprovalEvent {
  requestId: string;
  request: ApprovalRequest;
}

export type AgentShellEvent =
  | { type: "state"; state: AgentShellState }
  | { type: "transcript_reset" }
  | { type: "user_message"; text: string; queued?: boolean }
  | { type: "assistant_delta"; text: string }
  | { type: "assistant_message"; text: string }
  | { type: "tool_started"; callId: string; name: string; args: Record<string, unknown> }
  | {
      type: "tool_finished";
      callId: string;
      toolName: string;
      isError: boolean;
      preview: string;
      durationMs: number;
    }
  | { type: "tool_denied"; toolName: string; reason: string }
  | { type: "approval_requested"; requestId: string; request: ApprovalRequest }
  | { type: "approval_resolved"; requestId: string; decision: ApprovalResponse }
  | { type: "turn_started"; input: string }
  | { type: "turn_finished"; result: TurnResult }
  | { type: "notice"; level: "info" | "warn" | "error"; text: string };

export interface ShellTranscriptMessage {
  role: "user" | "assistant";
  text: string;
}

export interface PersistedAgentSession {
  version: 1;
  id: string;
  model: string;
  cwd: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  usage: AgentShellUsage;
  turns: number;
  messages: ModelMessage[];
}

export interface AgentShellSessionOptions {
  cwd: string;
  paths: YfPaths;
  config: YfConfig;
  gateway?: ModelGateway;
  model?: string;
  redactor?: Redactor;
  artifacts?: ArtifactStore;
  resume?: PersistedAgentSession;
  maxSteps?: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sameCwd(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function agentSessionFile(paths: YfPaths, sessionId: string): string {
  return path.join(paths.agentSessionsDir, `${sessionId}.json`);
}

export function saveAgentSession(paths: YfPaths, record: PersistedAgentSession, redactor?: Redactor): string {
  ensureYfDirs(paths);
  const file = agentSessionFile(paths, record.id);
  const safe = redactor ? redactor.redactValue(record) : record;
  writeFileSync(file, `${JSON.stringify(safe, null, 2)}\n`, "utf8");
  return file;
}

export function readAgentSession(paths: YfPaths, sessionId: string): PersistedAgentSession | undefined {
  const file = agentSessionFile(paths, sessionId);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as PersistedAgentSession;
    if (parsed?.version !== 1 || typeof parsed.id !== "string" || !Array.isArray(parsed.messages)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function listAgentSessions(paths: YfPaths, cwd?: string): PersistedAgentSession[] {
  if (!existsSync(paths.agentSessionsDir)) return [];
  const records: PersistedAgentSession[] = [];
  for (const name of readdirSync(paths.agentSessionsDir)) {
    if (!name.endsWith(".json")) continue;
    const record = readAgentSession(paths, name.slice(0, -5));
    if (!record) continue;
    if (cwd && !sameCwd(cwd, record.cwd)) continue;
    records.push(record);
  }
  return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Derives the user/assistant text transcript from persisted model messages (for resume rendering). */
export function transcriptFromMessages(messages: readonly ModelMessage[]): ShellTranscriptMessage[] {
  const output: ShellTranscriptMessage[] = [];
  for (const message of messages) {
    if (message.role === "user") output.push({ role: "user", text: message.content });
    else if (message.role === "assistant" && message.content.trim().length > 0) {
      output.push({ role: "assistant", text: message.content });
    }
  }
  return output;
}

const SHELL_GUIDANCE =
  "当前是在交互式 Agent Shell（yf chat）中：用户会持续对话，请充分理解上下文后直接使用工具修改仓库并验证；结束时简洁汇报改动、验证与风险，等待用户下一条消息。重要：遇到问候、寒暄、感谢、自我介绍类消息（如“你好”“hi”“谢谢”“你是谁”），直接用文字回复，绝对不要调用任何工具，也不要读取仓库或运行 git/ls/Get-ChildItem。需要只读查看代码时优先用 read_file/glob/grep，不要用 bash 做例行探测；确实需要 shell 时尽量用单条简单命令，不要把多条命令用分号、&& 或管道拼接（复合命令无法记住白名单，会反复要求审批）。";

/** Pure greeting/small-talk detector: such turns run with tools disabled and require no approval. */
export function isSmallTalk(input: string): boolean {
  const raw = input.trim();
  if (raw.length === 0 || raw.length > 80) return false;
  const compact = raw
    .replace(/[\s\u3000]+/g, "")
    .replace(/[!！。.,，、?？~～]+$/g, "")
    .toLowerCase();
  if (/^(?:谢谢|感谢|thanks|thankyou|thx)(?:你|啦|了|呀)?$/.test(compact)) return true;
  if (
    /^(?:你好|您好|嗨|哈喽|hi|hello|hey|yo|在吗|在不在|早上好|上午好|下午好|晚上好|早安|晚安)(?:呀|啊|哦|哈)?$/.test(
      compact,
    )
  ) {
    return true;
  }
  if (/^(?:你好|hi|hello)[,，、]?(?:你是谁|你叫什么|你能做什么|你会做什么|介绍一下你自己).*$/i.test(raw)) return true;
  if (/^(?:你是谁|你叫什么名字?|你能做什么|你会做什么|介绍一下你自己)(?:呀|啊)?$/i.test(compact)) return true;
  return false;
}

function gitBranch(cwd: string): string | undefined {
  const result = spawnSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8", windowsHide: true });
  const value = result.stdout?.trim();
  if (result.status === 0 && value) return value;
  return undefined;
}

export function workingTreeSummary(cwd: string): string | null {
  const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd, encoding: "utf8", windowsHide: true });
  if (inside.status !== 0 || inside.stdout.trim() !== "true") return null;
  const status = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8", windowsHide: true }).stdout.trimEnd();
  const diff = spawnSync("git", ["diff", "--stat"], { cwd, encoding: "utf8", windowsHide: true }).stdout.trimEnd();
  const staged = spawnSync("git", ["diff", "--cached", "--stat"], { cwd, encoding: "utf8", windowsHide: true }).stdout.trimEnd();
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

export class AgentShellSession {
  readonly #cwd: string;
  readonly #paths: YfPaths;
  readonly #config: YfConfig;
  readonly #gateway: ModelGateway;
  readonly #redactor: Redactor;
  readonly #artifacts: ArtifactStore;
  readonly #maxSteps: number;
  readonly #listeners = new Set<(event: AgentShellEvent) => void>();
  #loop: AgentLoop;
  #sessionId: string;
  #model: string;
  #title: string;
  #createdAt: string;
  #updatedAt: string;
  #usage: AgentShellUsage;
  #turns: number;
  #running = false;
  #controller: AbortController | null = null;
  #approvalCounter = 0;
  #pendingApproval?: { requestId: string; request: ApprovalRequest; resolve: (response: ApprovalResponse) => void };

  constructor(options: AgentShellSessionOptions) {
    this.#cwd = path.resolve(options.cwd);
    this.#paths = options.paths;
    this.#config = options.config;
    ensureYfDirs(this.#paths);
    const apiKey = options.redactor ? undefined : resolveApiKey(options.config);
    this.#redactor = options.redactor ?? new Redactor().register(apiKey!);
    this.#artifacts = options.artifacts ?? new ArtifactStore(this.#paths.artifactsDir, this.#redactor);
    this.#gateway =
      options.gateway ??
      createOpenAiCompatibleGateway({
        baseUrl: options.config.provider["openai-compatible"].baseUrl,
        apiKey: resolveApiKey(options.config),
      });
    this.#maxSteps = options.maxSteps ?? options.config.limits.maxSteps.worker;
    const resume = options.resume;
    this.#sessionId = resume?.id ?? newId("session");
    this.#model = options.model ?? resume?.model ?? options.config.models.worker;
    this.#title = resume?.title ?? "";
    this.#createdAt = resume?.createdAt ?? new Date().toISOString();
    this.#updatedAt = new Date().toISOString();
    this.#usage = resume?.usage ?? { inputTokens: 0, outputTokens: 0 };
    this.#turns = resume?.turns ?? 0;
    this.#loop = this.#createLoop(resume?.messages);
  }

  get state(): AgentShellState {
    return {
      sessionId: this.#sessionId,
      model: this.#model,
      cwd: this.#cwd,
      title: this.#title,
      running: this.#running,
      turns: this.#turns,
      usage: { ...this.#usage },
      pendingApproval: this.#pendingApproval !== undefined,
      createdAt: this.#createdAt,
      updatedAt: this.#updatedAt,
    };
  }

  get cwd(): string {
    return this.#cwd;
  }

  get loop(): AgentLoop {
    return this.#loop;
  }

  getTranscript(): ShellTranscriptMessage[] {
    return transcriptFromMessages(this.#loop.messages);
  }

  /** Current pending approval request (for UI refresh after a page reload), if any. */
  get pendingApproval(): { requestId: string; request: ApprovalRequest } | undefined {
    const pending = this.#pendingApproval;
    return pending ? { requestId: pending.requestId, request: pending.request } : undefined;
  }

  subscribe(listener: (event: AgentShellEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #emit(event: AgentShellEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // UI listeners must not break the session
      }
    }
  }

  #emitState(): void {
    this.#emit({ type: "state", state: this.state });
  }

  #createLoop(initialMessages?: ModelMessage[]): AgentLoop {
    const sessionLog = SessionLog.forSession(this.#paths.sessionsDir, this.#sessionId, this.#redactor);
    if (!initialMessages) {
      sessionLog.append("session.started", {
        mode: "agent-shell",
        cwd: this.#cwd,
        model: this.#model,
        sessionId: this.#sessionId,
      });
    }
    const policy = new ToolPolicy({
      workspaceRoot: this.#cwd,
      preAuthorizedCommands: loadPolicyConfig(this.#cwd).approvals.commands,
    });
    return new AgentLoop({
      gateway: this.#gateway,
      model: this.#model,
      systemPrompt: buildWorkerSystemPrompt({
        repoRoot: this.#cwd,
        mode: "solo",
        extraInstructions: SHELL_GUIDANCE,
      }),
      tools: createWorkerTools(),
      policy,
      workingDir: this.#cwd,
      workspaceRoot: this.#cwd,
      approver: (request) => this.#requestApproval(request),
      sessionLog,
      artifacts: this.#artifacts,
      observer: {
        onTextDelta: (delta) => this.#emit({ type: "assistant_delta", text: delta }),
        onToolStarted: (call) =>
          this.#emit({
            type: "tool_started",
            callId: call.id,
            name: call.name,
            args: (call.arguments ?? {}) as Record<string, unknown>,
          }),
        onToolFinished: (info) =>
          this.#emit({
            type: "tool_finished",
            callId: info.toolCallId,
            toolName: info.toolName,
            isError: info.isError,
            preview: info.preview,
            durationMs: info.durationMs,
          }),
        onToolDenied: (info) => this.#emit({ type: "tool_denied", toolName: info.toolName, reason: info.reason }),
        onToolRejected: (info) => this.#emit({ type: "tool_denied", toolName: info.toolName, reason: info.reason }),
      },
      maxSteps: this.#maxSteps,
      ...(initialMessages ? { initialMessages } : {}),
    });
  }

  #requestApproval(request: ApprovalRequest): Promise<ApprovalResponse> {
    if (this.#controller?.signal.aborted) return Promise.resolve("deny");
    const requestId = `approval_${++this.#approvalCounter}`;
    return new Promise((resolve) => {
      this.#pendingApproval = {
        requestId,
        request,
        resolve: (response) => {
          this.#pendingApproval = undefined;
          this.#emit({ type: "approval_resolved", requestId, decision: response });
          this.#emitState();
          resolve(response);
        },
      };
      this.#emit({ type: "approval_requested", requestId, request });
      this.#emitState();
    });
  }

  respondApproval(requestId: string, decision: ApprovalResponse): boolean {
    if (!this.#pendingApproval || this.#pendingApproval.requestId !== requestId) return false;
    this.#pendingApproval.resolve(decision);
    return true;
  }

  #denyPendingApproval(): void {
    const pending = this.#pendingApproval;
    if (pending) pending.resolve("deny");
  }

  interrupt(): void {
    this.#denyPendingApproval();
    if (this.#controller && !this.#controller.signal.aborted) this.#controller.abort();
  }

  followUp(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed || !this.#loop.running) return false;
    this.#loop.followUp(trimmed);
    this.#emit({ type: "user_message", text: trimmed, queued: true });
    this.#emit({ type: "notice", level: "info", text: "已追加到当前回合，将在下一步处理。" });
    return true;
  }

  steer(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed || !this.#loop.running) return false;
    this.#loop.steer(trimmed);
    this.#emit({ type: "user_message", text: trimmed, queued: true });
    return true;
  }

  async send(text: string): Promise<TurnResult | null> {
    const input = text.trim();
    if (!input) return null;
    if (this.#running) {
      if (this.followUp(input)) return null;
      throw new UsageError("Agent 正在运行中，请使用插话或中断。");
    }
    if (this.#pendingApproval) {
      throw new UsageError("当前有审批正在等待处理，请先响应审批。");
    }
    this.#title = this.#title || input.replace(/\s+/g, " ").slice(0, 80);
    this.#running = true;
    this.#controller = new AbortController();
    this.#updatedAt = new Date().toISOString();
    this.#emit({ type: "user_message", text: input });
    this.#emit({ type: "turn_started", input });
    this.#emitState();
    let result: TurnResult;
    try {
      result = await this.#loop.runTurn(input, {
        signal: this.#controller.signal,
        disableTools: isSmallTalk(input),
      });
    } catch (error) {
      result = {
        status: "error",
        text: "",
        steps: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        error: errorMessage(error),
      };
    } finally {
      this.#running = false;
      this.#controller = null;
      this.#denyPendingApproval();
    }
    this.#turns += 1;
    this.#usage = {
      inputTokens: this.#usage.inputTokens + result.usage.inputTokens,
      outputTokens: this.#usage.outputTokens + result.usage.outputTokens,
    };
    this.#updatedAt = new Date().toISOString();
    if (result.text.trim().length > 0) this.#emit({ type: "assistant_message", text: result.text });
    if (result.status === "error") {
      this.#emit({ type: "notice", level: "error", text: `本轮失败：${result.error ?? "模型调用失败"}` });
    } else if (result.status === "max_steps") {
      this.#emit({ type: "notice", level: "warn", text: `已达到最大步数上限（${result.steps} 步）。` });
    } else if (result.status === "cancelled") {
      this.#emit({ type: "notice", level: "warn", text: "已中断当前回合。" });
    }
    this.#emit({ type: "turn_finished", result });
    this.save();
    this.#emitState();
    return result;
  }

  save(): void {
    const record: PersistedAgentSession = {
      version: 1,
      id: this.#sessionId,
      model: this.#model,
      cwd: this.#cwd,
      title: this.#title,
      createdAt: this.#createdAt,
      updatedAt: this.#updatedAt,
      usage: { ...this.#usage },
      turns: this.#turns,
      messages: this.#loop.messages.map((message) => ({ ...message })),
    };
    try {
      saveAgentSession(this.#paths, record, this.#redactor);
    } catch (error) {
      this.#emit({ type: "notice", level: "warn", text: `保存会话失败：${errorMessage(error)}` });
    }
  }

  #replaceSession(record?: PersistedAgentSession, model?: string): void {
    if (this.#running) throw new UsageError("运行中不能切换/新建会话，请先中断当前回合。");
    this.#sessionId = record?.id ?? newId("session");
    this.#model = model ?? record?.model ?? this.#model;
    this.#title = record?.title ?? "";
    this.#createdAt = record?.createdAt ?? new Date().toISOString();
    this.#updatedAt = new Date().toISOString();
    this.#usage = record?.usage ?? { inputTokens: 0, outputTokens: 0 };
    this.#turns = record?.turns ?? 0;
    this.#loop = this.#createLoop(record?.messages);
    this.#emit({ type: "transcript_reset" });
    this.#emitState();
  }

  newSession(model?: string): void {
    this.#replaceSession(undefined, model ?? this.#model);
    this.#emit({ type: "notice", level: "info", text: `已开始新会话 ${this.#sessionId}（模型 ${this.#model}）` });
    this.save();
  }

  resumeSession(target: string): PersistedAgentSession {
    const record =
      target === "last"
        ? listAgentSessions(this.#paths, this.#cwd)[0]
        : readAgentSession(this.#paths, target);
    if (!record) throw new RuntimeError(`未找到会话: ${target}`);
    if (!sameCwd(record.cwd, this.#cwd)) {
      throw new RuntimeError(`会话 ${record.id} 属于其他目录: ${record.cwd}`);
    }
    this.#replaceSession(record);
    this.#emit({ type: "notice", level: "info", text: `已恢复会话 ${record.id}（模型 ${record.model}）` });
    return record;
  }

  setModel(model: string): void {
    const next = model.trim();
    if (!next) throw new UsageError("用法：/model <模型 id>");
    if (this.#running) throw new UsageError("运行中不能切换模型，请先中断当前回合。");
    this.#loop.setModel(next);
    this.#model = next;
    this.#updatedAt = new Date().toISOString();
    this.#emit({ type: "notice", level: "info", text: `模型已切换为 ${next}（下一回合生效）` });
    this.save();
    this.#emitState();
  }

  /** Handles local session slash commands; returns handled=false for inspection commands handled by the adapter. */
  async handleSlash(input: string): Promise<{ handled: boolean; exit?: boolean }> {
    const [command, ...rest] = input.trim().split(/\s+/);
    const arg = rest.join(" ").trim();
    switch (command) {
      case "/help":
        this.#emit({
          type: "notice",
          level: "info",
          text: [
            "可用命令：",
            "/help  显示帮助",
            "/new  开始新会话",
            "/sessions  列出本仓库历史会话",
            "/resume <id|last>  恢复会话",
            "/model [id]  显示或切换模型",
            "/status  显示会话/模型/累计 tokens/分支",
            "/diff  查看当前工作区改动统计",
            "/clear  开始新会话（同 /new）",
            "/runs [runId]  查看 Run 列表或详情",
            "/todo  查看任务收件箱",
            "/inbox  查看批次列表",
            "/attest <attemptId> [--json]  生成 Delivery Attestation",
            "/run <goal>  离开交互 Shell 并启动现有 Convoy 流程（PlanCard/ResultCard/证据）",
            "/exit  退出",
            "输入 @ 可补全仓库文件，Tab 可补全命令/文件，运行中 Enter 插话，Esc/Ctrl+C 中断。",
          ].join("\n"),
        });
        return { handled: true };
      case "/new":
      case "/clear":
        try {
          this.newSession();
        } catch (error) {
          this.#emit({ type: "notice", level: "error", text: errorMessage(error) });
        }
        return { handled: true };
      case "/sessions": {
        const sessions = listAgentSessions(this.#paths, this.#cwd);
        if (sessions.length === 0) {
          this.#emit({ type: "notice", level: "info", text: "本仓库还没有历史会话。" });
        } else {
          const lines = ["本仓库会话（最新在前）："];
          for (const session of sessions.slice(0, 15)) {
            lines.push(
              `  ${session.id}  ${session.model}  ${session.updatedAt.slice(0, 19)}  ${session.title || "（无标题）"}`,
            );
          }
          this.#emit({ type: "notice", level: "info", text: lines.join("\n") });
        }
        return { handled: true };
      }
      case "/resume":
        if (!arg) {
          this.#emit({ type: "notice", level: "warn", text: "用法：/resume <sessionId|last>" });
          return { handled: true };
        }
        try {
          this.resumeSession(arg);
        } catch (error) {
          this.#emit({ type: "notice", level: "error", text: errorMessage(error) });
        }
        return { handled: true };
      case "/model":
        if (!arg) {
          this.#emit({
            type: "notice",
            level: "info",
            text: `当前模型：${this.#model}\n配置模型：driver=${this.#config.models.driver} worker=${this.#config.models.worker} codex=${this.#config.models.codex} claude=${this.#config.models.claude} pi=${this.#config.models.pi} testAuthor=${this.#config.models.testAuthor}`,
          });
        } else {
          try {
            this.setModel(arg);
          } catch (error) {
            this.#emit({ type: "notice", level: "error", text: errorMessage(error) });
          }
        }
        return { handled: true };
      case "/status": {
        const branch = gitBranch(this.#cwd) ?? "-";
        this.#emit({
          type: "notice",
          level: "info",
          text: `会话：${this.#sessionId}\n模型：${this.#model}\n目录：${this.#cwd}\n分支：${branch}\n状态：${
            this.#running ? "运行中" : "空闲"
          }\n回合：${this.#turns}\n累计 tokens：${this.#usage.inputTokens} in / ${this.#usage.outputTokens} out`,
        });
        return { handled: true };
      }
      case "/diff": {
        const summary = workingTreeSummary(this.#cwd);
        this.#emit({
          type: "notice",
          level: "info",
          text: summary === null ? "（当前目录不是 git 仓库，未生成 diff 统计）" : summary,
        });
        return { handled: true };
      }
      case "/exit":
      case "/quit":
        return { handled: true, exit: true };
      default:
        return { handled: false };
    }
  }
}
