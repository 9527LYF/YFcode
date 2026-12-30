import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { streamText, stepCountIs, type ModelMessage as SdkModelMessage } from "ai";
import type { z } from "zod";
import { ModelError } from "./errors.js";
import { createSessionAffinity } from "./session-affinity.js";
import type { ChatRequest, ModelGateway, ModelMessage, ModelStreamEvent, ModelToolSchema } from "./types.js";

export interface OpenAiCompatibleGatewayOptions {
  baseUrl: string;
  apiKey: string;
  providerName?: string;
  /** Number of retries after the initial attempt for retryable failures before any output was emitted. */
  maxRetries?: number;
  retryBaseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function readStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  for (const key of ["statusCode", "status"]) {
    const value = error[key];
    if (typeof value === "number") return value;
  }
  return undefined;
}

function readText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (isRecord(error)) {
    const parts: string[] = [];
    for (const key of ["message", "responseBody", "code"]) {
      const value = error[key];
      if (typeof value === "string" && value.length > 0) parts.push(value);
    }
    if (parts.length > 0) return parts.join(" | ");
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function bodyMentionsQuota(error: unknown, text: string): boolean {
  const haystack = `${text} ${isRecord(error) && typeof error.responseBody === "string" ? error.responseBody : ""}`.toLowerCase();
  return /insufficient[_\s-]?quota|quota[_\s-]?exceeded|exceeded your current quota|insufficient balance|余额不足|额度不足|欠费/.test(
    haystack,
  );
}

/** Normalizes provider/SDK errors into a `ModelError` with a stable `kind`. */
export function classifyModelError(error: unknown, signal?: AbortSignal): ModelError {
  if (error instanceof ModelError) {
    if (error.kind === "aborted" || signal?.aborted) {
      return error.kind === "aborted" ? error : new ModelError("aborted", "模型请求已取消", { cause: error });
    }
    return error;
  }
  if (signal?.aborted) {
    return new ModelError("aborted", "模型请求已取消", { cause: error });
  }
  const text = readText(error);
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError" || /\baborted?\b/i.test(text)) {
    return new ModelError("aborted", "模型请求已取消", { cause: error });
  }

  const status = readStatus(error);
  if (status === 401 || status === 403) {
    return new ModelError("auth", `模型服务鉴权失败（HTTP ${status}）: ${text}`, {
      retryable: false,
      statusCode: status,
      cause: error,
      hint: "检查 OPENCODE_API_KEY 或 ~/.yf/config.yaml 中 provider.openai-compatible.apiKey 是否有效。",
    });
  }
  if (status === 402) {
    return new ModelError("quota", `模型服务额度不足（HTTP 402）: ${text}`, {
      retryable: false,
      statusCode: status,
      cause: error,
      hint: "检查 OpenCode Go 套餐额度和账单状态。",
    });
  }
  if (status === 429) {
    if (bodyMentionsQuota(error, text)) {
      return new ModelError("quota", `模型服务额度不足（HTTP 429）: ${text}`, {
        retryable: false,
        statusCode: status,
        cause: error,
        hint: "检查 OpenCode Go 套餐的滚动/周/月额度。",
      });
    }
    return new ModelError("rate_limit", `模型服务限流（HTTP 429）: ${text}`, {
      retryable: true,
      statusCode: status,
      cause: error,
      hint: "已自动退避重试；若持续限流，请稍后再试、降低并发或换一个模型 id（--model / config.yaml 的 models）。",
    });
  }
  if (status !== undefined && status >= 500) {
    return new ModelError("model_error", `模型服务暂时不可用（HTTP ${status}）: ${text}`, {
      retryable: true,
      statusCode: status,
      cause: error,
      hint: "服务端暂时异常；可稍后重试，或换一个模型/供应商。",
    });
  }
  if (status !== undefined && status >= 400) {
    return new ModelError("model_error", `模型请求被拒绝（HTTP ${status}）: ${text}`, {
      retryable: false,
      statusCode: status,
      cause: error,
      hint: "检查模型 id 是否正确、该模型是否在你的 OpenCode Go 套餐中可用，以及 baseUrl 是否指向 OpenAI 兼容端点。",
    });
  }
  if (/fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|terminated|network/i.test(text)) {
    return new ModelError("network", `无法连接模型服务: ${text}`, {
      retryable: true,
      cause: error,
      hint: "检查网络连接与 provider.openai-compatible.baseUrl 配置。",
    });
  }
  return new ModelError("protocol", `模型服务返回了无法处理的错误: ${text}`, {
    retryable: false,
    cause: error,
  });
}

function toSdkMessages(messages: readonly ModelMessage[]): { instructions: string | undefined; messages: SdkModelMessage[] } {
  const systemParts: string[] = [];
  const converted: SdkModelMessage[] = [];
  for (const message of messages) {
    switch (message.role) {
      case "system":
        if (message.content.trim().length > 0) systemParts.push(message.content);
        break;
      case "user":
        converted.push({ role: "user", content: message.content } as SdkModelMessage);
        break;
      case "assistant": {
        if (!message.toolCalls || message.toolCalls.length === 0) {
          converted.push({ role: "assistant", content: message.content } as SdkModelMessage);
          break;
        }
        const parts: Array<Record<string, unknown>> = [];
        if (message.content.length > 0) parts.push({ type: "text", text: message.content });
        for (const call of message.toolCalls) {
          parts.push({ type: "tool-call", toolCallId: call.id, toolName: call.name, input: call.arguments });
        }
        converted.push({ role: "assistant", content: parts } as unknown as SdkModelMessage);
        break;
      }
      case "tool": {
        const parts = message.results.map((result) => ({
          type: "tool-result",
          toolCallId: result.toolCallId,
          toolName: result.toolName,
          output: result.isError
            ? { type: "error-text", value: result.content }
            : { type: "text", value: result.content },
        }));
        converted.push({ role: "tool", content: parts } as unknown as SdkModelMessage);
        break;
      }
    }
  }
  return {
    instructions: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    messages: converted,
  };
}

function toSdkTools(tools: readonly ModelToolSchema[]): Record<string, { description: string; inputSchema: z.ZodType }> {
  const output: Record<string, { description: string; inputSchema: z.ZodType }> = {};
  for (const tool of tools) {
    output[tool.name] = { description: tool.description, inputSchema: tool.inputSchema };
  }
  return output;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * ModelGateway backed by Vercel AI SDK Core's OpenAI-compatible provider.
 * Handles retries for retryable failures that occur before any output event was emitted.
 */
export class OpenAiCompatibleGateway implements ModelGateway {
  readonly provider: string;
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #maxRetries: number;
  readonly #retryBaseDelayMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #fallbackAffinity = createSessionAffinity();

  constructor(options: OpenAiCompatibleGatewayOptions) {
    this.provider = options.providerName ?? "openai-compatible";
    this.#baseUrl = options.baseUrl;
    this.#apiKey = options.apiKey;
    this.#maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.#retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? 300);
    this.#sleep = options.sleep ?? defaultSleep;
  }

  async *stream(request: ChatRequest): AsyncIterable<ModelStreamEvent> {
    let attempt = 0;
    while (true) {
      if (request.signal?.aborted) {
        throw new ModelError("aborted", "模型请求已取消");
      }
      let emitted = false;
      try {
        const tools = toSdkTools(request.tools);
        const prompt = toSdkMessages(request.messages);
        const affinity = request.sessionAffinity ?? this.#fallbackAffinity;
        // OpenCode Go requires session attribution even for single calls; these headers mirror what
        // opencode itself sends (packages/core/src/session/model-request.ts) and are ignored by other
        // OpenAI-compatible providers.
        const provider = createOpenAICompatible({
          name: this.provider,
          baseURL: this.#baseUrl,
          apiKey: this.#apiKey,
          headers: {
            "x-opencode-session": affinity,
            "x-opencode-session-id": affinity,
            "x-session-affinity": affinity,
            "X-Session-Id": affinity,
          },
        });
        const result = streamText({
          model: provider.chatModel(request.model),
          ...(prompt.instructions !== undefined ? { instructions: prompt.instructions } : {}),
          messages: prompt.messages,
          ...(request.tools.length > 0 ? { tools } : {}),
          stopWhen: stepCountIs(1),
          maxRetries: 0,
          ...(request.signal ? { abortSignal: request.signal } : {}),
          ...(request.maxOutputTokens !== undefined ? { maxOutputTokens: request.maxOutputTokens } : {}),
        } as Parameters<typeof streamText>[0]);

        for await (const part of result.fullStream) {
          switch (part.type) {
            case "text-delta": {
              if (part.text.length === 0) break;
              emitted = true;
              yield { type: "text-delta", text: part.text };
              break;
            }
            case "reasoning-delta": {
              if (part.text.length === 0) break;
              emitted = true;
              yield { type: "reasoning-delta", text: part.text };
              break;
            }
            case "tool-call": {
              emitted = true;
              const call = part as unknown as { toolCallId: string; toolName: string; input?: unknown };
              yield { type: "tool-call", id: call.toolCallId, name: call.toolName, arguments: call.input ?? {} };
              break;
            }
            case "error": {
              throw part.error;
            }
            case "abort": {
              throw new ModelError("aborted", "模型请求已取消");
            }
            case "finish": {
              const usage = part.totalUsage;
              yield {
                type: "usage",
                ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
                ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
              };
              yield { type: "finish", reason: String(part.finishReason) };
              break;
            }
            default:
              break;
          }
        }
        return;
      } catch (error) {
        const classified = classifyModelError(error, request.signal);
        if (classified.kind === "aborted" || request.signal?.aborted) {
          throw classified;
        }
        if (classified.retryable && !emitted && attempt < this.#maxRetries) {
          const delay = this.#retryBaseDelayMs * 2 ** attempt;
          attempt += 1;
          if (delay > 0) await this.#sleep(delay);
          continue;
        }
        throw classified;
      }
    }
  }
}

export function createOpenAiCompatibleGateway(options: OpenAiCompatibleGatewayOptions): ModelGateway {
  return new OpenAiCompatibleGateway(options);
}
