export interface ClaudeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface ClaudeNormalizedEvent {
  kind: string;
  itemId?: string;
  text?: string;
  summary: string;
  toolName?: string;
  toolDetail?: string;
  isError?: boolean;
  sessionId?: string;
  model?: string;
  usage?: Partial<ClaudeUsage>;
  costUsd?: number;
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
 * Incremental parser for `claude -p --output-format stream-json --verbose` JSONL output
 * (calibrated against Claude Code 2.1.358). Unknown/malformed lines are preserved, never thrown.
 */
export class ClaudeEventAccumulator {
  readonly events: ClaudeNormalizedEvent[] = [];
  readonly usage: ClaudeUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
  readonly rawUnknownLines: string[] = [];
  sessionId?: string;
  model?: string;
  lastResultText?: string;
  errorMessage?: string;
  costUsd?: number;
  isError = false;
  unknownLineCount = 0;
  malformedLineCount = 0;
  #buffer = "";

  feed(chunk: string): ClaudeNormalizedEvent[] {
    this.#buffer += chunk;
    const emitted: ClaudeNormalizedEvent[] = [];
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

  finish(): ClaudeNormalizedEvent[] {
    if (this.#buffer.trim().length === 0) {
      this.#buffer = "";
      return [];
    }
    const line = this.#buffer;
    this.#buffer = "";
    return this.consumeLine(line);
  }

  consumeLine(line: string): ClaudeNormalizedEvent[] {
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

  #push(event: ClaudeNormalizedEvent): ClaudeNormalizedEvent {
    this.events.push(event);
    return event;
  }

  #handle(obj: Record<string, unknown>): ClaudeNormalizedEvent[] {
    const type = obj.type as string;
    const sessionId = typeof obj.session_id === "string" ? obj.session_id : undefined;
    if (sessionId) this.sessionId = sessionId;
    if (type === "system") {
      const subtype = typeof obj.subtype === "string" ? obj.subtype : "system";
      if (subtype === "init") {
        const model = typeof obj.model === "string" ? obj.model : undefined;
        if (model) this.model = model;
        return [this.#push({
          kind: "system.init",
          ...(sessionId ? { sessionId } : {}),
          ...(model ? { model } : {}),
          summary: `Claude 会话已启动${model ? `（模型 ${model}）` : ""}`,
        })];
      }
      if (subtype === "thinking_tokens") return [];
      return [this.#push({ kind: `system.${subtype}`, summary: `system/${subtype}`, ...(sessionId ? { sessionId } : {}) })];
    }
    if (type === "assistant") {
      const message = isRecord(obj.message) ? obj.message : {};
      const content = Array.isArray(message.content) ? message.content : [];
      const emitted: ClaudeNormalizedEvent[] = [];
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string") {
          emitted.push(
            this.#push({
              kind: "assistant.text",
              text: block.text,
              summary: shorten(block.text),
              ...(sessionId ? { sessionId } : {}),
            }),
          );
        } else if (block.type === "tool_use") {
          const name = typeof block.name === "string" ? block.name : "tool";
          const id = typeof block.id === "string" ? block.id : undefined;
          const input = isRecord(block.input) ? block.input : {};
          const detail =
            typeof input.command === "string"
              ? input.command
              : typeof input.file_path === "string"
                ? input.file_path
                : typeof input.path === "string"
                  ? input.path
                  : typeof input.pattern === "string"
                    ? input.pattern
                    : JSON.stringify(input);
          emitted.push(
            this.#push({
              kind: "assistant.tool_use",
              ...(id ? { itemId: id } : {}),
              toolName: name,
              toolDetail: shorten(detail, 300),
              summary: `工具调用 ${name}: ${shorten(detail, 100)}`,
              ...(sessionId ? { sessionId } : {}),
            }),
          );
        }
      }
      return emitted;
    }
    if (type === "user") {
      const message = isRecord(obj.message) ? obj.message : {};
      const content = Array.isArray(message.content) ? message.content : [];
      const emitted: ClaudeNormalizedEvent[] = [];
      for (const block of content) {
        if (!isRecord(block) || block.type !== "tool_result") continue;
        const id = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
        const isError = block.is_error === true;
        let preview = "";
        if (typeof block.content === "string") preview = block.content;
        else if (Array.isArray(block.content)) {
          preview = block.content
            .map((item) => (isRecord(item) && typeof item.text === "string" ? item.text : ""))
            .filter(Boolean)
            .join("\n");
        }
        emitted.push(this.#push({
          kind: "user.tool_result",
          ...(id ? { itemId: id } : {}),
          text: preview,
          isError,
          summary: `工具结果${isError ? "（失败）" : ""}: ${shorten(preview, 100)}`,
          ...(sessionId ? { sessionId } : {}),
        }));
      }
      return emitted;
    }
    if (type === "result") {
      const usage = isRecord(obj.usage) ? obj.usage : {};
      this.usage.inputTokens = readNumber(usage.input_tokens);
      this.usage.outputTokens = readNumber(usage.output_tokens);
      this.usage.cacheReadTokens = readNumber(usage.cache_read_input_tokens);
      this.usage.cacheCreationTokens = readNumber(usage.cache_creation_input_tokens);
      this.costUsd = typeof obj.total_cost_usd === "number" ? obj.total_cost_usd : undefined;
      const subtype = typeof obj.subtype === "string" ? obj.subtype : "unknown";
      const isError = obj.is_error === true || subtype !== "success";
      this.isError = isError;
      const resultText = typeof obj.result === "string" ? obj.result : undefined;
      if (resultText !== undefined) this.lastResultText = resultText;
      const apiError = typeof obj.api_error_status === "string" ? obj.api_error_status : undefined;
      if (isError) {
        this.errorMessage =
          resultText && resultText.length > 0 ? resultText : `Claude 结束（subtype=${subtype}${apiError ? `, api_error=${apiError}` : ""}）`;
      }
      return [this.#push({
        kind: "result",
        ...(resultText !== undefined ? { text: resultText } : {}),
        isError,
        ...(sessionId ? { sessionId } : {}),
        usage: { ...this.usage },
        ...(this.costUsd !== undefined ? { costUsd: this.costUsd } : {}),
        summary: `Claude 结束: subtype=${subtype}${isError ? "（失败）" : ""}${resultText ? ` · ${shorten(resultText, 120)}` : ""}`,
      })];
    }
    this.unknownLineCount += 1;
    this.rawUnknownLines.push(JSON.stringify(obj));
    return [this.#push({ kind: "unknown", summary: `未识别事件 type=${type}`, raw: obj })];
  }
}
