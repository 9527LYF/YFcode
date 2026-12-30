import { randomBytes } from "node:crypto";
import path from "node:path";
import { formatValidationIssues, UsageError } from "@yfcode/core";
import { ModelError } from "./errors.js";
import { createSessionAffinity } from "./session-affinity.js";
import type {
  AgentLoopOptions,
  AgentObserver,
  ApprovalRequest,
  ApprovalResponse,
  ModelMessage,
  ModelToolCall,
  ModelToolSchema,
  ToolCallResult,
  ToolDefinition,
  ToolExecutionResult,
  TurnResult,
  TurnStatus,
} from "./types.js";

const DEFAULT_MAX_STEPS = 40;
const DEFAULT_MAX_TOOL_CONTENT_CHARS = 12_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function makeTurnId(): string {
  return `turn_${randomBytes(4).toString("hex")}`;
}

function firstLine(text: string, maxLength = 160): string {
  const line = text.split(/\r?\n/).find((item) => item.trim().length > 0) ?? "";
  const trimmed = line.trim();
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}…` : trimmed;
}

/**
 * The single engine behind every seat. It runs a streaming model -> tool -> observe loop,
 * enforces ToolPolicy and approvals on every tool call, and logs everything the model saw.
 */
export class AgentLoop {
  readonly #gateway: AgentLoopOptions["gateway"];
  #model: string;
  readonly #systemPrompt: string;
  readonly #tools: ToolDefinition[];
  readonly #toolSchemas: ModelToolSchema[];
  readonly #policy: AgentLoopOptions["policy"];
  readonly #workingDir: string;
  readonly #workspaceRoot: string;
  readonly #approver?: AgentLoopOptions["approver"];
  readonly #sessionLog?: AgentLoopOptions["sessionLog"];
  readonly #artifacts?: AgentLoopOptions["artifacts"];
  readonly #observer?: AgentObserver;
  readonly #maxSteps: number;
  readonly #maxToolContentChars: number;
  readonly #maxOutputTokens?: number;
  readonly #sessionAffinity: string;

  readonly #messages: ModelMessage[];
  readonly #steerQueue: string[] = [];
  readonly #followUpQueue: string[] = [];
  #controller: AbortController | null = null;
  #running = false;

  constructor(options: AgentLoopOptions) {
    if (options.maxSteps !== undefined && (!Number.isInteger(options.maxSteps) || options.maxSteps < 1)) {
      throw new UsageError("maxSteps 必须是正整数");
    }
    if (options.maxToolContentChars !== undefined && options.maxToolContentChars < 1) {
      throw new UsageError("maxToolContentChars 必须是正整数");
    }
    this.#gateway = options.gateway;
    this.#model = options.model;
    this.#systemPrompt = options.systemPrompt;
    this.#tools = [...options.tools];
    this.#toolSchemas = this.#tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
    this.#policy = options.policy;
    this.#workingDir = path.resolve(options.workingDir);
    this.#workspaceRoot = path.resolve(options.workspaceRoot ?? options.workingDir);
    this.#approver = options.approver;
    this.#sessionLog = options.sessionLog;
    this.#artifacts = options.artifacts;
    this.#observer = options.observer;
    this.#maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.#maxToolContentChars = options.maxToolContentChars ?? DEFAULT_MAX_TOOL_CONTENT_CHARS;
    this.#maxOutputTokens = options.maxOutputTokens;
    this.#sessionAffinity = options.sessionAffinity ?? createSessionAffinity();
    this.#messages =
      options.initialMessages && options.initialMessages.length > 0
        ? options.initialMessages.map((message) => ({ ...message }))
        : [{ role: "system", content: this.#systemPrompt }];
  }

  get model(): string {
    return this.#model;
  }

  setModel(model: string): void {
    const trimmed = model.trim();
    if (trimmed.length === 0) throw new UsageError("模型 id 不能为空");
    if (this.#running) throw new UsageError("AgentLoop 正在运行中，不能在回合中切换模型");
    this.#model = trimmed;
  }

  get systemPrompt(): string {
    return this.#systemPrompt;
  }

  get messages(): readonly ModelMessage[] {
    return this.#messages;
  }

  get running(): boolean {
    return this.#running;
  }

  /** Stable conversation affinity sent to the provider for session routing / prompt cache. */
  get sessionAffinity(): string {
    return this.#sessionAffinity;
  }

  /** Queue a message to be injected before the next model request of the active turn. */
  steer(text: string): void {
    const trimmed = text.trim();
    if (trimmed.length > 0) this.#steerQueue.push(trimmed);
  }

  /** Queue a message to start a new step after the model finishes without tool calls. */
  followUp(text: string): void {
    const trimmed = text.trim();
    if (trimmed.length > 0) this.#followUpQueue.push(trimmed);
  }

  /** Abort the model request and/or tool currently running in this turn. */
  interrupt(): void {
    this.#controller?.abort(new Error("interrupted"));
  }

  async runTurn(userInput: string, options: { signal?: AbortSignal; disableTools?: boolean } = {}): Promise<TurnResult> {
    if (this.#running) throw new UsageError("AgentLoop 正在运行中，不能并发调用 runTurn");
    this.#running = true;
    const turnId = makeTurnId();
    const controller = new AbortController();
    this.#controller = controller;
    const externalSignal = options.signal;
    const onExternalAbort = (): void => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort(externalSignal.reason);
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    this.#messages.push({ role: "user", content: userInput });
    const usage = { inputTokens: 0, outputTokens: 0 };
    const textParts: string[] = [];
    const activeTools = options.disableTools ? [] : this.#tools;
    const activeToolSchemas = options.disableTools ? [] : this.#toolSchemas;
    let steps = 0;
    let status: TurnStatus = "completed";
    let error: string | undefined;
    this.#log("turn.started", { turnId, model: this.#model, userInput });

    try {
      while (true) {
        if (controller.signal.aborted) {
          status = "cancelled";
          break;
        }
        if (steps >= this.#maxSteps) {
          status = "max_steps";
          break;
        }
        this.#drainQueue(this.#steerQueue, "steer.injected", turnId);

        const step = steps + 1;
        this.#log("model.request", {
          turnId,
          step,
          model: this.#model,
          messages: this.#messages,
          tools: activeToolSchemas.map((tool) => tool.name),
        });

        let assistantText = "";
        let reasoningText = "";
        let finishReason = "unknown";
        const toolCalls: ModelToolCall[] = [];
        let streamFailed = false;
        try {
          const stream = this.#gateway.stream({
            model: this.#model,
            messages: [...this.#messages],
            tools: activeToolSchemas,
            signal: controller.signal,
            sessionAffinity: this.#sessionAffinity,
            ...(this.#maxOutputTokens !== undefined ? { maxOutputTokens: this.#maxOutputTokens } : {}),
          });
          for await (const event of stream) {
            switch (event.type) {
              case "text-delta":
                assistantText += event.text;
                this.#observer?.onTextDelta?.(event.text);
                break;
              case "reasoning-delta":
                reasoningText += event.text;
                this.#observer?.onReasoningDelta?.(event.text);
                break;
              case "tool-call":
                toolCalls.push({ id: event.id, name: event.name, arguments: event.arguments });
                break;
              case "usage":
                if (event.inputTokens !== undefined) usage.inputTokens += event.inputTokens;
                if (event.outputTokens !== undefined) usage.outputTokens += event.outputTokens;
                break;
              case "finish":
                finishReason = event.reason;
                break;
            }
          }
        } catch (streamError) {
          streamFailed = true;
          if (controller.signal.aborted || (streamError instanceof ModelError && streamError.kind === "aborted")) {
            status = "cancelled";
          } else {
            status = "error";
            error = errorMessage(streamError);
            this.#log("turn.error", { turnId, step, error });
          }
        }

        if (assistantText.length > 0) textParts.push(assistantText);
        if (assistantText.length > 0 || reasoningText.length > 0 || toolCalls.length > 0) {
          this.#messages.push({
            role: "assistant",
            content: assistantText,
            ...(reasoningText.length > 0 ? { reasoning: reasoningText } : {}),
            ...(toolCalls.length > 0 ? { toolCalls } : {}),
          });
        }
        if (streamFailed) break;

        steps += 1;
        this.#log("model.response", {
          turnId,
          step,
          text: assistantText,
          ...(reasoningText.length > 0 ? { reasoning: reasoningText } : {}),
          toolCalls,
          usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
          finishReason,
        });

        if (controller.signal.aborted) {
          status = "cancelled";
          break;
        }

        if (toolCalls.length === 0) {
          if (this.#followUpQueue.length > 0) {
            this.#drainQueue(this.#followUpQueue, "followup.injected", turnId);
            continue;
          }
          status = "completed";
          break;
        }

        const results: ToolCallResult[] = [];
        for (const call of toolCalls) {
          if (controller.signal.aborted) break;
          results.push(await this.#executeToolCall(call, controller.signal, turnId, step, activeTools));
        }
        if (results.length > 0) this.#messages.push({ role: "tool", results });
        if (controller.signal.aborted) {
          status = "cancelled";
          break;
        }
      }
    } finally {
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
      this.#controller = null;
      this.#running = false;
    }

    const result: TurnResult = {
      status,
      text: textParts.join("\n"),
      steps,
      usage,
      ...(error !== undefined ? { error } : {}),
    };
    this.#log("turn.completed", {
      turnId,
      status,
      steps,
      usage,
      text: result.text,
      ...(error !== undefined ? { error } : {}),
    });
    return result;
  }

  #drainQueue(queue: string[], eventType: "steer.injected" | "followup.injected", turnId: string): void {
    if (queue.length === 0) return;
    const texts = queue.splice(0, queue.length);
    for (const text of texts) this.#messages.push({ role: "user", content: text });
    this.#log(eventType, { turnId, texts });
  }

  #log(type: string, payload: Record<string, unknown>): void {
    this.#sessionLog?.append(type, payload);
  }

  #truncateToolContent(content: string): { content: string; artifactRef?: string } {
    if (content.length <= this.#maxToolContentChars) return { content };
    const artifact = this.#artifacts?.put(content);
    const budget = this.#maxToolContentChars;
    const head = Math.floor(budget * 0.4);
    const tail = budget - head;
    const marker = `\n...[输出过长已截断，完整内容 ${artifact ? artifact.ref : "未保存"}，原始长度 ${content.length} 字符]...\n`;
    return {
      content: content.slice(0, head) + marker + content.slice(-tail),
      ...(artifact ? { artifactRef: artifact.ref } : {}),
    };
  }

  async #executeToolCall(
    call: ModelToolCall,
    signal: AbortSignal,
    turnId: string,
    step: number,
    availableTools: ToolDefinition[],
  ): Promise<ToolCallResult> {
    const tool = availableTools.find((item) => item.name === call.name);
    if (!tool) {
      const reason = `模型调用了未注册的工具: ${call.name}（可用工具: ${availableTools.map((item) => item.name).join(", ") || "本轮无工具"}）`;
      this.#log("tool.rejected", { turnId, step, toolCallId: call.id, toolName: call.name, reason });
      this.#observer?.onToolRejected?.({ toolName: call.name, reason });
      return { toolCallId: call.id, toolName: call.name, content: reason, isError: true };
    }

    const parsed = tool.inputSchema.safeParse(call.arguments);
    if (!parsed.success) {
      const reason = `工具参数校验失败: ${formatValidationIssues(parsed.error.issues)}`;
      this.#log("tool.rejected", {
        turnId,
        step,
        toolCallId: call.id,
        toolName: call.name,
        reason,
        arguments: call.arguments,
      });
      this.#observer?.onToolRejected?.({ toolName: call.name, reason });
      return { toolCallId: call.id, toolName: call.name, content: reason, isError: true };
    }

    const args = parsed.data as Record<string, unknown>;
    const decision = this.#policy.evaluate(tool, args);
    if (decision.action === "deny") {
      this.#log("policy.denied", { turnId, step, toolCallId: call.id, toolName: call.name, reason: decision.reason });
      this.#observer?.onToolDenied?.({ toolName: call.name, reason: decision.reason });
      return { toolCallId: call.id, toolName: call.name, content: `策略拒绝: ${decision.reason}`, isError: true };
    }

    if (decision.action === "ask") {
      const request: ApprovalRequest = {
        toolName: tool.name,
        reason: decision.reason,
        danger: decision.danger,
        ...(decision.command !== undefined ? { command: decision.command } : {}),
        ...(decision.cacheKey !== undefined ? { cacheKey: decision.cacheKey } : {}),
        ...(decision.targetPath !== undefined ? { targetPath: decision.targetPath } : {}),
      };
      this.#log("approval.requested", { turnId, step, toolCallId: call.id, ...request });
      let response: ApprovalResponse = "deny";
      if (this.#approver && !signal.aborted) {
        try {
          response = await this.#approver(request);
        } catch {
          response = "deny";
        }
      }
      if (signal.aborted) response = "deny";
      this.#log("approval.resolved", {
        turnId,
        step,
        toolCallId: call.id,
        toolName: tool.name,
        decision: response,
        danger: decision.danger,
        ...(decision.command !== undefined ? { command: decision.command } : {}),
      });
      if (response === "deny") {
        const reason = decision.command ? `用户拒绝执行命令: ${decision.command}` : `用户拒绝执行工具: ${tool.name}`;
        this.#observer?.onToolDenied?.({ toolName: tool.name, reason: "用户拒绝执行" });
        return { toolCallId: call.id, toolName: call.name, content: reason, isError: true };
      }
      if (response === "allow_session" && decision.cacheKey && !decision.danger) {
        this.#policy.rememberCommand(decision.cacheKey);
      }
    }

    this.#log("tool.called", { turnId, step, toolCallId: call.id, toolName: tool.name, arguments: args });
    this.#observer?.onToolStarted?.({ id: call.id, name: tool.name, arguments: args });
    const startedAt = Date.now();
    let result: ToolExecutionResult;
    try {
      result = await tool.execute(args, {
        workingDir: this.#workingDir,
        workspaceRoot: this.#workspaceRoot,
        ...(this.#artifacts ? { artifacts: this.#artifacts } : {}),
        signal,
      });
    } catch (toolError) {
      const message = signal.aborted ? "工具执行被取消" : `工具执行失败: ${errorMessage(toolError)}`;
      result = { content: message, isError: true };
    }
    const durationMs = Date.now() - startedAt;
    const isError = Boolean(result.isError);
    const truncated = this.#truncateToolContent(result.content);
    const artifactRef = result.artifactRef ?? truncated.artifactRef;
    this.#log("tool.result", {
      turnId,
      step,
      toolCallId: call.id,
      toolName: tool.name,
      isError,
      durationMs,
      content: truncated.content,
      ...(artifactRef !== undefined ? { artifactRef } : {}),
    });
    this.#observer?.onToolFinished?.({
      toolCallId: call.id,
      toolName: tool.name,
      isError,
      preview: firstLine(truncated.content),
      durationMs,
    });
    return { toolCallId: call.id, toolName: call.name, content: truncated.content, isError };
  }
}
