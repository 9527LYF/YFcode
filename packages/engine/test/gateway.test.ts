import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createOpenAiCompatibleGateway,
  ModelError,
  type ChatRequest,
  type ModelGateway,
  type ModelStreamEvent,
  type ModelToolSchema,
} from "../src/index.js";

interface CapturedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

interface FakeServer {
  baseUrl: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

const servers: FakeServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

async function startServer(
  handler: (context: { res: ServerResponse; index: number; request: CapturedRequest }) => void,
): Promise<FakeServer> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        body = { raw };
      }
      const captured: CapturedRequest = { method: req.method, url: req.url, headers: req.headers, body };
      const index = requests.length;
      requests.push(captured);
      handler({ res, index, request: captured });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  const fake: FakeServer = {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
  servers.push(fake);
  return fake;
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null): Record<string, unknown> {
  return {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model: "deepseek-v4.1-flash",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function sendSse(res: ServerResponse, chunks: Record<string, unknown>[]): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  for (const item of chunks) res.write(`data: ${JSON.stringify(item)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

async function collect(gateway: ModelGateway, request: ChatRequest): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of gateway.stream(request)) events.push(event);
  return events;
}

const readFileTool: ModelToolSchema = {
  name: "read_file",
  description: "读取文件",
  inputSchema: z.object({ path: z.string() }),
};

function baseRequest(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: "deepseek-v4.1-flash",
    messages: [
      { role: "system", content: "你是测试助手" },
      { role: "user", content: "打个招呼" },
    ],
    tools: [],
    ...overrides,
  };
}

describe("OpenAiCompatibleGateway", () => {
  it("streams text deltas, usage and finish reason from an OpenAI-compatible SSE endpoint", async () => {
    const server = await startServer(({ res, index }) => {
      if (index > 0) {
        sendJson(res, 500, { error: { message: "unexpected extra request" } });
        return;
      }
      sendSse(res, [
        chunk({ role: "assistant", content: "你好" }),
        chunk({ content: "！" }),
        {
          ...chunk({}, "stop"),
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        },
      ]);
    });
    const gateway = createOpenAiCompatibleGateway({ baseUrl: server.baseUrl, apiKey: "sk-test-secret" });
    const events = await collect(gateway, baseRequest());
    expect(events.filter((event) => event.type === "text-delta").map((event) => ("text" in event ? event.text : ""))).toEqual([
      "你好",
      "！",
    ]);
    expect(events.find((event) => event.type === "finish")).toEqual({ type: "finish", reason: "stop" });
    const usage = events.find((event) => event.type === "usage");
    expect(usage).toMatchObject({ type: "usage", inputTokens: 10, outputTokens: 4 });

    expect(server.requests).toHaveLength(1);
    const request = server.requests[0]!;
    expect(request.url).toBe("/v1/chat/completions");
    expect(request.headers.authorization).toBe("Bearer sk-test-secret");
    expect(request.headers["x-opencode-session"]).toMatch(/^ses_[0-9A-Za-z]{26}$/);
    expect(request.headers["x-opencode-session-id"]).toBe(request.headers["x-opencode-session"]);
    expect(request.headers["x-session-affinity"]).toBe(request.headers["x-opencode-session"]);
    expect(request.body.model).toBe("deepseek-v4.1-flash");
    expect(request.body.stream).toBe(true);
    const messages = request.body.messages as Array<{ role: string; content: unknown }>;
    expect(messages[0]).toMatchObject({ role: "system" });
    expect(messages[1]).toMatchObject({ role: "user", content: "打个招呼" });
  });

  it("parses streamed tool calls, sends tool schemas, and round-trips tool results", async () => {
    const server = await startServer(({ res, index }) => {
      if (index === 0) {
        sendSse(res, [
          chunk({
            role: "assistant",
            tool_calls: [
              { index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":' } },
            ],
          }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] }),
          chunk({}, "tool_calls"),
        ]);
        return;
      }
      sendSse(res, [chunk({ role: "assistant", content: "读到了" }), chunk({}, "stop")]);
    });
    const gateway = createOpenAiCompatibleGateway({ baseUrl: server.baseUrl, apiKey: "sk-test-secret" });

    const firstEvents = await collect(gateway, baseRequest({ tools: [readFileTool] }));
    expect(firstEvents).toContainEqual({ type: "tool-call", id: "call_1", name: "read_file", arguments: { path: "a.txt" } });
    expect(firstEvents.find((event) => event.type === "finish")).toEqual({ type: "finish", reason: "tool-calls" });
    const sentTools = server.requests[0]!.body.tools as Array<{ type: string; function: { name: string; parameters: unknown } }>;
    expect(sentTools[0]).toMatchObject({ type: "function", function: { name: "read_file" } });
    expect((sentTools[0]!.function.parameters as { properties?: Record<string, unknown> }).properties).toHaveProperty("path");

    const secondEvents = await collect(
      gateway,
      baseRequest({
        tools: [readFileTool],
        messages: [
          { role: "system", content: "你是测试助手" },
          { role: "user", content: "读一下 a.txt" },
          { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "read_file", arguments: { path: "a.txt" } }] },
          {
            role: "tool",
            results: [{ toolCallId: "call_1", toolName: "read_file", content: "1: hello", isError: false }],
          },
        ],
      }),
    );
    expect(secondEvents.filter((event) => event.type === "text-delta").map((event) => ("text" in event ? event.text : "")).join("")).toBe(
      "读到了",
    );
    const secondMessages = server.requests[1]!.body.messages as Array<Record<string, unknown>>;
    const assistantMessage = secondMessages.find((message) => message.role === "assistant");
    expect(assistantMessage?.tool_calls).toEqual([
      expect.objectContaining({ id: "call_1", type: "function", function: expect.objectContaining({ name: "read_file" }) }),
    ]);
    const toolMessage = secondMessages.find((message) => message.role === "tool");
    expect(toolMessage).toMatchObject({ role: "tool", tool_call_id: "call_1" });
    expect(String(toolMessage?.content)).toContain("1: hello");
  });

  it("retries HTTP 429 before any output is emitted, then succeeds", async () => {
    const server = await startServer(({ res, index }) => {
      if (index === 0) {
        sendJson(res, 429, { error: { message: "rate limited", type: "rate_limit_error" } });
        return;
      }
      sendSse(res, [chunk({ role: "assistant", content: "ok" }), chunk({}, "stop")]);
    });
    const sleeps: number[] = [];
    const gateway = createOpenAiCompatibleGateway({
      baseUrl: server.baseUrl,
      apiKey: "sk-test-secret",
      maxRetries: 2,
      retryBaseDelayMs: 5,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const events = await collect(gateway, baseRequest());
    expect(events.filter((event) => event.type === "text-delta").map((event) => ("text" in event ? event.text : "")).join("")).toBe("ok");
    expect(server.requests).toHaveLength(2);
    expect(sleeps).toEqual([5]);
  });

  it("classifies authentication failures as non-retryable auth errors", async () => {
    const server = await startServer(({ res }) => {
      sendJson(res, 401, { error: { message: "invalid api key", type: "authentication_error" } });
    });
    const sleeps: number[] = [];
    const gateway = createOpenAiCompatibleGateway({
      baseUrl: server.baseUrl,
      apiKey: "sk-test-secret",
      retryBaseDelayMs: 5,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    try {
      await collect(gateway, baseRequest());
      expect.unreachable("expected auth error");
    } catch (error) {
      expect(error).toBeInstanceOf(ModelError);
      const modelError = error as ModelError;
      expect(modelError.kind).toBe("auth");
      expect(modelError.retryable).toBe(false);
      expect(modelError.statusCode).toBe(401);
      expect(modelError.hint).toContain("OPENCODE_API_KEY");
    }
    expect(server.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("retries 5xx up to maxRetries and surfaces a retryable model_error", async () => {
    const server = await startServer(({ res }) => {
      sendJson(res, 503, { error: { message: "service unavailable" } });
    });
    const sleeps: number[] = [];
    const gateway = createOpenAiCompatibleGateway({
      baseUrl: server.baseUrl,
      apiKey: "sk-test-secret",
      maxRetries: 1,
      retryBaseDelayMs: 5,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    try {
      await collect(gateway, baseRequest());
      expect.unreachable("expected model error");
    } catch (error) {
      expect(error).toBeInstanceOf(ModelError);
      const modelError = error as ModelError;
      expect(modelError.kind).toBe("model_error");
      expect(modelError.retryable).toBe(true);
      expect(modelError.statusCode).toBe(503);
    }
    expect(server.requests).toHaveLength(2);
    expect(sleeps).toEqual([5]);
  });

  it("rejects immediately as aborted when the signal is already aborted", async () => {
    const server = await startServer(({ res }) => {
      sendSse(res, [chunk({ role: "assistant", content: "should not happen" }), chunk({}, "stop")]);
    });
    const gateway = createOpenAiCompatibleGateway({ baseUrl: server.baseUrl, apiKey: "sk-test-secret" });
    const controller = new AbortController();
    controller.abort();
    try {
      await collect(gateway, baseRequest({ signal: controller.signal }));
      expect.unreachable("expected aborted error");
    } catch (error) {
      expect(error).toBeInstanceOf(ModelError);
      expect((error as ModelError).kind).toBe("aborted");
    }
    expect(server.requests).toHaveLength(0);
  });

  it("uses the caller-provided session affinity so a conversation keeps one routing id", async () => {
    const server = await startServer(({ res }) => {
      sendSse(res, [chunk({ role: "assistant", content: "ok" }), chunk({}, "stop")]);
    });
    const gateway = createOpenAiCompatibleGateway({ baseUrl: server.baseUrl, apiKey: "sk-test-secret" });
    const affinity = "ses_AbCdEfGhIjKlMnOpQrStUvWxYz";
    await collect(gateway, baseRequest({ sessionAffinity: affinity }));
    await collect(gateway, baseRequest({ sessionAffinity: affinity }));
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]!.headers["x-opencode-session"]).toBe(affinity);
    expect(server.requests[1]!.headers["x-opencode-session"]).toBe(affinity);
  });
});
