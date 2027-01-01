export interface PiUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export interface PiNormalizedEvent {
  kind: string;
  itemId?: string;
  text?: string;
  summary: string;
  toolName?: string;
  toolDetail?: string;
  isError?: boolean;
  durationMs?: number;
  sessionId?: string;
  model?: string;
  stopReason?: string;
  usage?: Partial<PiUsage>;
  raw?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function shorten(text: string, max = 160): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max)}…` : single;
}

function readNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function deriveToolDetail(args: Record<string, unknown>): string {
  for (const key of ["command", "path", "file_path", "pattern", "query"]) {
    const value = args[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  for (const value of Object.values(args)) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return JSON.stringify(args);
}

/** Documented informational/streaming events that carry no normalized progress of their own. */
const KNOWN_NOOP_EVENTS = new Set([
  "tool_execution_update",
  "queue_update",
  "entry_appended",
  "session_info_changed",
  "thinking_level_changed",
  "summarization_retry_scheduled",
  "summarization_retry_attempt_start",
  "summarization_retry_finished",
  "bash_execution_update",
]);

/**
 * Incremental parser for `pi --mode json -p` JSONL output (calibrated against Pi 1.12.0).
 * Stdout is strict JSONL: session header + session/agent events. Unknown/malformed lines are
 * preserved verbatim and never thrown.
 */
export class PiEventAccumulator {
  readonly events: PiNormalizedEvent[] = [];
  readonly usage: PiUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
  readonly rawUnknownLines: string[] = [];
  sessionId?: string;
  model?: string;
  provider?: string;
  lastAssistantText?: string;
  stopReason?: string;
  errorMessage?: string;
  isError = false;
  settled = false;
  aborted = false;
  unknownLineCount = 0;
  malformedLineCount = 0;
  #assistantError?: string;
  #buffer = "";

  feed(chunk: string): PiNormalizedEvent[] {
    this.#buffer += chunk;
    const emitted: PiNormalizedEvent[] = [];
    let newline = this.#buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      const events = this.consumeLine(line);
      if (events.length > 0) emitted.push(...events);
      newline = this.#buffer.indexOf("\n");
    }
    return emitted;
  }

  finish(): PiNormalizedEvent[] {
    if (this.#buffer.trim().length === 0) {
      this.#buffer = "";
      return [];
    }
    const line = this.#buffer;
    this.#buffer = "";
    return this.consumeLine(line);
  }

  consumeLine(line: string): PiNormalizedEvent[] {
    const trimmed = line.trim();
    if (trimmed.length === 0) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      this.malformedLineCount += 1;
      this.unknownLineCount += 1;
      this.rawUnknownLines.push(trimmed);
      return [this.#push({ kind: "unknown", summary: `无法解析的原始行: ${shorten(trimmed)}`, raw: trimmed })];
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") {
      this.unknownLineCount += 1;
      this.rawUnknownLines.push(trimmed);
      return [this.#push({ kind: "unknown", summary: `结构未知的事件: ${shorten(trimmed)}`, raw: parsed })];
    }
    return this.#handle(parsed);
  }

  #push(event: PiNormalizedEvent): PiNormalizedEvent {
    this.events.push(event);
    return event;
  }

  #handle(obj: Record<string, unknown>): PiNormalizedEvent[] {
    const type = obj.type as string;
    const sessionPart = this.sessionId ? { sessionId: this.sessionId } : {};
    if (type === "session") {
      if (typeof obj.id === "string" && obj.id.length > 0) this.sessionId = obj.id;
      return [
        this.#push({
          kind: "session",
          ...(this.sessionId ? { sessionId: this.sessionId } : {}),
          summary: `Pi 会话已启动（${this.sessionId ?? "unknown"}）`,
        }),
      ];
    }
    if (type === "agent_start") {
      return [this.#push({ kind: "agent.start", summary: "Pi 开始执行", ...sessionPart })];
    }
    if (type === "turn_start") {
      return [this.#push({ kind: "turn.start", summary: "Pi 开始新一轮回复", ...sessionPart })];
    }
    if (type === "message_start") {
      return [];
    }
    if (type === "message_update") {
      const inner = isRecord(obj.assistantMessageEvent) ? obj.assistantMessageEvent : undefined;
      if (inner?.type === "text_delta" && typeof inner.delta === "string" && inner.delta.length > 0) {
        return [
          this.#push({
            kind: "assistant.delta",
            text: inner.delta,
            summary: shorten(inner.delta),
            ...sessionPart,
          }),
        ];
      }
      return [];
    }
    if (type === "message_end") {
      return this.#handleMessageEnd(obj);
    }
    if (type === "tool_execution_start") {
      const toolCallId = typeof obj.toolCallId === "string" ? obj.toolCallId : undefined;
      const toolName = typeof obj.toolName === "string" ? obj.toolName : "tool";
      const args = isRecord(obj.args) ? obj.args : {};
      const detail = shorten(deriveToolDetail(args), 300);
      return [
        this.#push({
          kind: "tool.start",
          ...(toolCallId ? { itemId: toolCallId } : {}),
          toolName,
          toolDetail: detail,
          summary: `工具调用 ${toolName}: ${shorten(detail, 100)}`,
          ...sessionPart,
        }),
      ];
    }
    if (type === "tool_execution_end") {
      const toolCallId = typeof obj.toolCallId === "string" ? obj.toolCallId : undefined;
      const toolName = typeof obj.toolName === "string" ? obj.toolName : undefined;
      const text = extractTextBlocks(isRecord(obj.result) ? obj.result.content : obj.result).slice(0, 2000);
      const isError = obj.isError === true;
      const durationMs = typeof obj.durationMs === "number" && Number.isFinite(obj.durationMs) ? obj.durationMs : undefined;
      return [
        this.#push({
          kind: "tool.end",
          ...(toolCallId ? { itemId: toolCallId } : {}),
          ...(toolName ? { toolName } : {}),
          text,
          isError,
          ...(durationMs !== undefined ? { durationMs } : {}),
          summary: `工具结果${isError ? "（失败）" : ""}: ${shorten(text, 100)}`,
          ...sessionPart,
        }),
      ];
    }
    if (type === "turn_end") {
      return [];
    }
    if (type === "agent_end") {
      const willRetry = obj.willRetry === true;
      return [
        this.#push({
          kind: "agent.end",
          summary: willRetry ? "Pi 本轮结束（将自动重试）" : "Pi 本轮结束",
          ...sessionPart,
        }),
      ];
    }
    if (type === "agent_settled") {
      this.settled = true;
      this.aborted = obj.aborted === true;
      if (this.aborted && this.errorMessage === undefined) {
        this.errorMessage = "Pi 执行被中止（aborted）";
        this.isError = true;
      }
      return [
        this.#push({
          kind: "agent.settled",
          isError: this.aborted,
          summary: this.aborted ? "Pi 执行已中止" : "Pi 已完成全部工作",
          ...sessionPart,
        }),
      ];
    }
    if (type === "auto_retry_start") {
      const attempt = readNumber(obj.attempt);
      const maxAttempts = readNumber(obj.maxAttempts);
      const errorMessage = typeof obj.errorMessage === "string" ? obj.errorMessage : "";
      return [
        this.#push({
          kind: "retry.start",
          summary: `Pi 自动重试 ${attempt}/${maxAttempts}${errorMessage ? `：${shorten(errorMessage, 80)}` : ""}`,
          ...sessionPart,
        }),
      ];
    }
    if (type === "auto_retry_end") {
      const success = obj.success !== false;
      if (!success) {
        const finalError = typeof obj.finalError === "string" && obj.finalError.length > 0 ? obj.finalError : "自动重试失败";
        this.errorMessage = `Pi 自动重试失败：${finalError}`;
        this.isError = true;
      }
      return [
        this.#push({
          kind: "retry.end",
          isError: !success,
          summary: success ? "Pi 自动重试成功" : `Pi 自动重试失败：${typeof obj.finalError === "string" ? shorten(obj.finalError, 120) : ""}`,
          ...sessionPart,
        }),
      ];
    }
    if (type === "compaction_start" || type === "compaction_end") {
      const reason = typeof obj.reason === "string" ? obj.reason : "";
      const errorMessage = typeof obj.errorMessage === "string" ? obj.errorMessage : undefined;
      const kind = type === "compaction_start" ? "compaction.start" : "compaction.end";
      return [
        this.#push({
          kind,
          ...(errorMessage ? { isError: true } : {}),
          summary: `${kind === "compaction.start" ? "Pi 开始压缩上下文" : "Pi 上下文压缩结束"}${reason ? ` (${reason})` : ""}${errorMessage ? `：${shorten(errorMessage, 80)}` : ""}`,
          ...sessionPart,
        }),
      ];
    }
    if (type === "extension_error") {
      const message = typeof obj.error === "string" ? obj.error : "未知错误";
      return [
        this.#push({
          kind: "extension.error",
          isError: false,
          summary: `Pi 扩展错误${typeof obj.event === "string" ? `（${obj.event}）` : ""}：${shorten(message, 100)}`,
          ...sessionPart,
        }),
      ];
    }
    if (KNOWN_NOOP_EVENTS.has(type)) {
      return [];
    }
    this.unknownLineCount += 1;
    this.rawUnknownLines.push(JSON.stringify(obj));
    return [this.#push({ kind: "unknown", summary: `未识别事件 type=${type}`, raw: obj, ...sessionPart })];
  }

  #handleMessageEnd(obj: Record<string, unknown>): PiNormalizedEvent[] {
    const message = isRecord(obj.message) ? obj.message : undefined;
    if (!message || message.role !== "assistant") return [];
    const text = extractTextBlocks(message.content);
    if (text.length > 0) this.lastAssistantText = text;
    if (typeof message.model === "string" && message.model.length > 0) this.model = message.model;
    if (typeof message.provider === "string" && message.provider.length > 0) this.provider = message.provider;

    const rawUsage = isRecord(message.usage) ? message.usage : {};
    const cost = isRecord(rawUsage.cost) ? rawUsage.cost : {};
    const messageUsage: PiUsage = {
      inputTokens: readNumber(rawUsage.input),
      outputTokens: readNumber(rawUsage.output),
      cacheReadTokens: readNumber(rawUsage.cacheRead),
      cacheWriteTokens: readNumber(rawUsage.cacheWrite),
      costUsd: readNumber(cost.total),
    };
    this.usage.inputTokens += messageUsage.inputTokens;
    this.usage.outputTokens += messageUsage.outputTokens;
    this.usage.cacheReadTokens += messageUsage.cacheReadTokens;
    this.usage.cacheWriteTokens += messageUsage.cacheWriteTokens;
    this.usage.costUsd += messageUsage.costUsd;

    const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
    if (stopReason && stopReason !== "pending") this.stopReason = stopReason;
    let messageError: string | undefined;
    if (typeof message.errorMessage === "string" && message.errorMessage.trim().length > 0) {
      messageError = message.errorMessage.trim();
    } else if (stopReason === "error") {
      messageError = "Pi 回复失败（stopReason=error）";
    } else if (stopReason === "aborted") {
      messageError = "Pi 回复被中止（stopReason=aborted）";
    } else if (stopReason === "length") {
      messageError = "Pi 输出达到 token 上限被截断（stopReason=length）";
    } else if (stopReason === "deferred") {
      messageError = "Pi 响应被推迟（stopReason=deferred）";
    }
    if (stopReason !== "pending") {
      if (messageError !== undefined) {
        this.#assistantError = messageError;
        this.errorMessage = messageError;
        this.isError = true;
      } else if (this.#assistantError !== undefined && this.errorMessage === this.#assistantError) {
        // A later successful assistant message after an auto-retried failure clears the transient error.
        this.#assistantError = undefined;
        this.errorMessage = undefined;
        this.isError = false;
      }
    }

    return [
      this.#push({
        kind: "assistant.message",
        ...(text.length > 0 ? { text } : {}),
        ...(typeof message.model === "string" && message.model.length > 0 ? { model: message.model } : {}),
        ...(stopReason ? { stopReason } : {}),
        isError: messageError !== undefined,
        usage: messageUsage,
        summary: messageError
          ? `助手消息失败：${messageError}`
          : `助手消息${text.length > 0 ? `：${shorten(text)}` : "（无文字）"}`,
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      }),
    ];
  }
}
