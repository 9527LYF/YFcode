export interface CodexUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface CodexNormalizedEvent {
  kind: string;
  itemType?: string;
  itemId?: string;
  text?: string;
  summary: string;
  toolName?: string;
  toolDetail?: string;
  isError?: boolean;
  usage?: Partial<CodexUsage>;
  threadId?: string;
  /** Original line/text, kept for malformed or unknown events. */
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

/**
 * Incremental parser for `codex exec --json` JSONL output (calibrated against codex-cli 0.180.0).
 * It never throws on unknown/malformed lines: those are preserved and counted so the caller can keep
 * the raw stdout artifact for diagnosis.
 */
export class CodexEventAccumulator {
  readonly events: CodexNormalizedEvent[] = [];
  readonly usage: CodexUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
  readonly rawUnknownLines: string[] = [];
  threadId?: string;
  lastAgentMessage?: string;
  errorMessage?: string;
  itemCount = 0;
  unknownLineCount = 0;
  malformedLineCount = 0;
  #buffer = "";

  feed(chunk: string): CodexNormalizedEvent[] {
    this.#buffer += chunk;
    const emitted: CodexNormalizedEvent[] = [];
    let newline = this.#buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      const event = this.consumeLine(line);
      if (event) emitted.push(event);
      newline = this.#buffer.indexOf("\n");
    }
    return emitted;
  }

  finish(): CodexNormalizedEvent[] {
    if (this.#buffer.trim().length === 0) {
      this.#buffer = "";
      return [];
    }
    const line = this.#buffer;
    this.#buffer = "";
    const event = this.consumeLine(line);
    return event ? [event] : [];
  }

  consumeLine(line: string): CodexNormalizedEvent | null {
    const trimmed = line.trim();
    if (trimmed.length === 0) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      this.malformedLineCount += 1;
      this.unknownLineCount += 1;
      this.rawUnknownLines.push(trimmed);
      return this.#push({
        kind: "unknown",
        summary: `无法解析的原始行: ${shorten(trimmed)}`,
        raw: trimmed,
      });
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") {
      this.unknownLineCount += 1;
      this.rawUnknownLines.push(trimmed);
      return this.#push({
        kind: "unknown",
        summary: `结构未知的事件: ${shorten(trimmed)}`,
        raw: parsed,
      });
    }
    return this.#handle(parsed);
  }

  #push(event: CodexNormalizedEvent): CodexNormalizedEvent {
    this.events.push(event);
    return event;
  }

  #handle(obj: Record<string, unknown>): CodexNormalizedEvent {
    const type = obj.type as string;
    switch (type) {
      case "thread.started": {
        const threadId = typeof obj.thread_id === "string" ? obj.thread_id : undefined;
        if (threadId !== undefined) this.threadId = threadId;
        return this.#push({
          kind: type,
          ...(threadId !== undefined ? { threadId } : {}),
          summary: `线程已启动${threadId ? `: ${threadId}` : ""}`,
        });
      }
      case "turn.started":
        return this.#push({ kind: type, summary: "回合开始" });
      case "turn.completed": {
        const rawUsage = isRecord(obj.usage) ? obj.usage : {};
        const usage = {
          inputTokens: readNumber(rawUsage.input_tokens),
          cachedInputTokens: readNumber(rawUsage.cached_input_tokens),
          outputTokens: readNumber(rawUsage.output_tokens),
          reasoningOutputTokens: readNumber(rawUsage.reasoning_output_tokens),
        };
        this.usage.inputTokens += usage.inputTokens;
        this.usage.cachedInputTokens += usage.cachedInputTokens;
        this.usage.outputTokens += usage.outputTokens;
        this.usage.reasoningOutputTokens += usage.reasoningOutputTokens;
        return this.#push({
          kind: type,
          usage,
          summary: `回合完成（in ${usage.inputTokens} / out ${usage.outputTokens} tokens）`,
        });
      }
      case "turn.failed":
      case "error": {
        const errorObj = isRecord(obj.error) ? obj.error : undefined;
        const message =
          (errorObj && typeof errorObj.message === "string" && errorObj.message) ||
          (typeof obj.message === "string" && obj.message) ||
          (typeof obj.error === "string" && obj.error) ||
          "未知错误";
        if (this.errorMessage === undefined) this.errorMessage = message;
        return this.#push({ kind: type, summary: `错误: ${shorten(message)}`, isError: true });
      }
      case "item.started":
      case "item.updated":
      case "item.completed":
        return this.#handleItem(type, obj);
      default: {
        this.unknownLineCount += 1;
        this.rawUnknownLines.push(JSON.stringify(obj));
        return this.#push({ kind: type, summary: `未知事件 ${type}: ${shorten(JSON.stringify(obj))}`, raw: obj });
      }
    }
  }

  #handleItem(kind: string, obj: Record<string, unknown>): CodexNormalizedEvent {
    const item = isRecord(obj.item) ? obj.item : {};
    const itemType = typeof item.type === "string" ? item.type : "unknown";
    const itemId = typeof item.id === "string" ? item.id : undefined;
    if (kind === "item.completed") this.itemCount += 1;
    const base = { kind, itemType, ...(itemId !== undefined ? { itemId } : {}) };

    switch (itemType) {
      case "agent_message": {
        const text = typeof item.text === "string" ? item.text : "";
        if (kind === "item.completed" && typeof item.text === "string") this.lastAgentMessage = text;
        // Keep the session-log copy bounded; the complete raw stdout is always stored as an artifact.
        const loggedText = text.length > 4000 ? `${text.slice(0, 4000)}…[已截断，完整内容见 codex 原始日志 artifact]` : text;
        return this.#push({ ...base, text: loggedText, summary: `agent_message: ${shorten(text, 120)}` });
      }
      case "reasoning": {
        const text = typeof item.text === "string" ? item.text : "";
        return this.#push({ ...base, summary: `reasoning: ${shorten(text, 80)}` });
      }
      case "command_execution": {
        const command = Array.isArray(item.command)
          ? item.command.map(String).join(" ")
          : typeof item.command === "string"
            ? item.command
            : "";
        const exitCode = typeof item.exit_code === "number" ? item.exit_code : undefined;
        const failed = (exitCode !== undefined && exitCode !== 0) || item.status === "failed";
        return this.#push({
          ...base,
          toolName: "command_execution",
          toolDetail: command,
          isError: failed,
          summary:
            kind === "item.completed"
              ? `command_execution: ${shorten(command, 100)}（exit ${exitCode ?? "?"}${failed ? "，失败" : ""}）`
              : `command_execution: ${shorten(command, 100)}`,
        });
      }
      case "file_change": {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const paths = changes
          .map((change) => (isRecord(change) && typeof change.path === "string" ? change.path : undefined))
          .filter((value): value is string => value !== undefined);
        const failed = item.status === "failed";
        return this.#push({
          ...base,
          toolName: "file_change",
          toolDetail: paths.join(", "),
          isError: failed,
          summary: `file_change: ${paths.join(", ") || shorten(JSON.stringify(changes), 100)}${failed ? "（失败）" : ""}`,
        });
      }
      case "mcp_tool_call": {
        const detail = `${typeof item.server === "string" ? item.server : ""}.${typeof item.tool === "string" ? item.tool : ""}`;
        return this.#push({
          ...base,
          toolName: "mcp_tool_call",
          toolDetail: detail,
          isError: item.status === "failed",
          summary: `mcp_tool_call: ${detail}`,
        });
      }
      case "web_search": {
        const detail = typeof item.query === "string" ? item.query : "";
        return this.#push({ ...base, toolName: "web_search", toolDetail: detail, summary: `web_search: ${shorten(detail, 100)}` });
      }
      case "error": {
        const message = typeof item.message === "string" ? item.message : JSON.stringify(item);
        if (this.errorMessage === undefined) this.errorMessage = message;
        return this.#push({ ...base, isError: true, summary: `错误条目: ${shorten(message)}` });
      }
      default:
        return this.#push({ ...base, summary: `条目 ${itemType}${itemId ? ` (${itemId})` : ""}` });
    }
  }
}
