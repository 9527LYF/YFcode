import { describe, expect, it } from "vitest";
import { PiEventAccumulator } from "../src/index.js";

function jsonl(events: unknown[]): string {
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

const msgUsage = (input: number, output: number, cacheRead = 0, cacheWrite = 0, costTotal = 0) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
});

const successEvents = [
  { type: "session", version: 3, id: "pi_sess_1", timestamp: "2027-01-01T00:00:00.000Z", cwd: "C:/work" },
  { type: "agent_start" },
  { type: "turn_start" },
  {
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text: "修复 add" }], timestamp: 1 },
  },
  {
    type: "message_end",
    message: { role: "user", content: [{ type: "text", text: "修复 add" }], timestamp: 1 },
  },
  {
    type: "message_start",
    message: {
      role: "assistant",
      content: [],
      provider: "opencode-go",
      model: "pi-model",
      usage: msgUsage(0, 0),
      stopReason: "pending",
      timestamp: 2,
    },
  },
  { type: "message_update", usage: msgUsage(0, 0), assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
  {
    type: "message_update",
    usage: msgUsage(0, 0),
    assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hidden chain of thought" },
  },
  {
    type: "message_update",
    usage: msgUsage(0, 0),
    assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "hidden chain of thought" },
  },
  {
    type: "message_update",
    usage: msgUsage(0, 0),
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "pi_call_1", toolName: "edit" },
  },
  {
    type: "message_update",
    usage: msgUsage(0, 0),
    assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: '{"path":"src/calc.js"}' },
  },
  {
    type: "message_update",
    usage: msgUsage(0, 0),
    assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: { id: "pi_call_1", name: "edit" } },
  },
  {
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hidden chain of thought" },
        { type: "toolCall", id: "pi_call_1", name: "edit", arguments: { path: "src/calc.js", oldText: "a - b", newText: "a + b" } },
      ],
      provider: "opencode-go",
      model: "pi-model",
      usage: msgUsage(40, 8, 0, 0, 0.002),
      stopReason: "toolUse",
      timestamp: 2,
    },
  },
  {
    type: "tool_execution_start",
    toolCallId: "pi_call_1",
    toolName: "edit",
    args: { path: "src/calc.js", oldText: "a - b", newText: "a + b" },
  },
  {
    type: "tool_execution_update",
    toolCallId: "pi_call_1",
    toolName: "edit",
    args: { path: "src/calc.js" },
    partialResult: { content: [{ type: "text", text: "working..." }] },
  },
  {
    type: "tool_execution_end",
    toolCallId: "pi_call_1",
    toolName: "edit",
    result: { content: [{ type: "text", text: "Updated src/calc.js" }], structuredContent: "Updated src/calc.js" },
    isError: false,
    durationMs: 12,
  },
  { type: "turn_end", message: { role: "assistant", content: [] }, toolResults: [] },
  {
    type: "message_start",
    message: { role: "assistant", content: [], model: "pi-model", usage: msgUsage(0, 0), stopReason: "pending", timestamp: 3 },
  },
  { type: "message_update", usage: msgUsage(0, 0), assistantMessageEvent: { type: "text_start", contentIndex: 0 } },
  {
    type: "message_update",
    usage: msgUsage(0, 0),
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "已完成" },
  },
  {
    type: "message_update",
    usage: msgUsage(0, 0),
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "修复。" },
  },
  {
    type: "message_update",
    usage: msgUsage(60, 12, 5, 1, 0.0103),
    assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "已完成修复。" },
  },
  {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "已完成修复。" }],
      provider: "opencode-go",
      model: "pi-model",
      usage: msgUsage(60, 12, 5, 1, 0.0103),
      stopReason: "stop",
      timestamp: 3,
    },
  },
  { type: "turn_end", message: { role: "assistant", content: [] }, toolResults: [] },
  { type: "agent_end", messages: [], willRetry: false },
  { type: "agent_settled", aborted: false },
];

function eventCounts(events: Array<{ kind: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const event of events) counts[event.kind] = (counts[event.kind] ?? 0) + 1;
  return counts;
}

describe("PiEventAccumulator", () => {
  it("normalizes session/agent/text deltas/tool execution/assistant turns and sums usage across turns", () => {
    const acc = new PiEventAccumulator();
    const events = [...acc.feed(jsonl(successEvents)), ...acc.finish()];

    expect(acc.sessionId).toBe("pi_sess_1");
    expect(acc.model).toBe("pi-model");
    expect(acc.provider).toBe("opencode-go");
    expect(acc.lastAssistantText).toBe("已完成修复。");
    expect(acc.stopReason).toBe("stop");
    expect(acc.usage).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 1, costUsd: 0.0123 });
    expect(acc.settled).toBe(true);
    expect(acc.aborted).toBe(false);
    expect(acc.isError).toBe(false);
    expect(acc.errorMessage).toBeUndefined();
    expect(acc.unknownLineCount).toBe(0);
    expect(acc.malformedLineCount).toBe(0);

    expect(eventCounts(events)).toEqual({
      session: 1,
      "agent.start": 1,
      "turn.start": 1,
      "assistant.delta": 2,
      "assistant.message": 2,
      "tool.start": 1,
      "tool.end": 1,
      "agent.end": 1,
      "agent.settled": 1,
    });
    const deltas = events.filter((event) => event.kind === "assistant.delta").map((event) => event.text);
    expect(deltas).toEqual(["已完成", "修复。"]);
    const messages = events.filter((event) => event.kind === "assistant.message");
    expect(messages[0]).toMatchObject({
      kind: "assistant.message",
      model: "pi-model",
      stopReason: "toolUse",
      isError: false,
      usage: { inputTokens: 40, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.002 },
    });
    expect(messages[0]?.text).toBeUndefined();
    expect(messages[1]).toMatchObject({
      kind: "assistant.message",
      text: "已完成修复。",
      model: "pi-model",
      stopReason: "stop",
      isError: false,
      usage: { inputTokens: 60, outputTokens: 12, cacheReadTokens: 5, cacheWriteTokens: 1, costUsd: 0.0103 },
    });
    const toolStart = events.find((event) => event.kind === "tool.start");
    expect(toolStart).toMatchObject({ itemId: "pi_call_1", toolName: "edit", toolDetail: "src/calc.js" });
    const toolEnd = events.find((event) => event.kind === "tool.end");
    expect(toolEnd).toMatchObject({ itemId: "pi_call_1", toolName: "edit", text: "Updated src/calc.js", isError: false, durationMs: 12 });
    expect(events.at(-1)).toMatchObject({ kind: "agent.settled", isError: false });
  });

  it("handles arbitrarily chunked input and a final line without a trailing newline", () => {
    const text = jsonl(successEvents).trimEnd();
    const acc = new PiEventAccumulator();
    const events = [];
    for (let index = 0; index < text.length; index += 7) {
      events.push(...acc.feed(text.slice(index, index + 7)));
    }
    events.push(...acc.finish());
    expect(acc.sessionId).toBe("pi_sess_1");
    expect(acc.lastAssistantText).toBe("已完成修复。");
    expect(acc.usage.inputTokens).toBe(100);
    expect(acc.usage.outputTokens).toBe(20);
    expect(events.filter((event) => event.kind === "assistant.delta").map((event) => event.text).join("")).toBe("已完成修复。");
    expect(acc.finish()).toEqual([]);
  });

  it("preserves malformed lines and unknown events, ignores documented no-ops, and extracts tool shapes", () => {
    const acc = new PiEventAccumulator();
    const events = acc.feed(
      [
        "this line is not json at all",
        JSON.stringify({ foo: 1 }),
        JSON.stringify({ type: "future.event", foo: "bar" }),
        JSON.stringify({ type: "queue_update", steering: [], followUp: [] }),
        JSON.stringify({ type: "thinking_level_changed", level: "high" }),
        JSON.stringify({ type: "extension_error", extensionPath: "x.ts", event: "tool_call", error: "boom" }),
        JSON.stringify({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "node tests/calc.test.js" } }),
        JSON.stringify({ type: "tool_execution_start", toolCallId: "t2", toolName: "grep", args: { pattern: "add\\(" } }),
        JSON.stringify({ type: "tool_execution_start", toolCallId: "t3", toolName: "write", args: { file_path: "src/calc.js" } }),
        JSON.stringify({ type: "tool_execution_start", toolCallId: "t4", toolName: "custom", args: { b: 2, a: 1 } }),
        JSON.stringify({
          type: "tool_execution_end",
          toolCallId: "t1",
          toolName: "bash",
          result: { content: [{ type: "text", text: "failed output" }] },
          isError: true,
        }),
        JSON.stringify({
          type: "tool_execution_end",
          toolCallId: "t2",
          toolName: "grep",
          result: { content: [{ type: "text", text: "first" }, { type: "image" }, { type: "text", text: "second" }] },
          isError: false,
          durationMs: 5,
        }),
        JSON.stringify({ type: "tool_execution_end", toolCallId: "t3", result: "plain string result", isError: false }),
        "",
      ].join("\n"),
    );
    events.push(...acc.finish());

    expect(acc.malformedLineCount).toBe(1);
    expect(acc.unknownLineCount).toBe(3);
    expect(acc.rawUnknownLines).toHaveLength(3);
    expect(acc.rawUnknownLines).toContain("this line is not json at all");
    expect(acc.rawUnknownLines).toContain(JSON.stringify({ foo: 1 }));
    const future = events.find(
      (event) => event.kind === "unknown" && typeof event.raw === "object" && (event.raw as { type?: string }).type === "future.event",
    );
    expect(future?.raw).toEqual({ type: "future.event", foo: "bar" });

    const extension = events.find((event) => event.kind === "extension.error");
    expect(extension).toMatchObject({ isError: false });
    expect(extension?.summary).toContain("boom");

    const starts = events.filter((event) => event.kind === "tool.start");
    expect(starts.map((event) => [event.itemId, event.toolName, event.toolDetail])).toEqual([
      ["t1", "bash", "node tests/calc.test.js"],
      ["t2", "grep", "add\\("],
      ["t3", "write", "src/calc.js"],
      ["t4", "custom", '{"b":2,"a":1}'],
    ]);
    const ends = events.filter((event) => event.kind === "tool.end");
    expect(ends[0]).toMatchObject({ itemId: "t1", toolName: "bash", text: "failed output", isError: true });
    expect(ends[0]?.summary).toContain("失败");
    expect(ends[1]).toMatchObject({ itemId: "t2", text: "first\nsecond", isError: false, durationMs: 5 });
    expect(ends[2]).toMatchObject({ itemId: "t3", text: "plain string result", isError: false });
  });

  it("treats error/aborted/length/deferred assistant messages as failures and reflects settled aborts", () => {
    const errorAcc = new PiEventAccumulator();
    errorAcc.feed(
      jsonl([
        { type: "session", id: "s1" },
        {
          type: "message_end",
          message: { role: "assistant", content: [], model: "m", usage: msgUsage(10, 2, 0, 0, 0.001), stopReason: "error", errorMessage: "simulated pi error" },
        },
      ]),
    );
    expect(errorAcc.isError).toBe(true);
    expect(errorAcc.errorMessage).toBe("simulated pi error");
    expect(errorAcc.stopReason).toBe("error");
    expect(errorAcc.events.at(-1)).toMatchObject({ kind: "assistant.message", isError: true });
    expect(errorAcc.usage.inputTokens).toBe(10);
    expect(errorAcc.usage.outputTokens).toBe(2);

    const lengthAcc = new PiEventAccumulator();
    lengthAcc.feed(
      jsonl([
        {
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "partial" }], usage: msgUsage(20, 5), stopReason: "length" },
        },
      ]),
    );
    expect(lengthAcc.isError).toBe(true);
    expect(lengthAcc.errorMessage).toContain("token 上限");
    expect(lengthAcc.lastAssistantText).toBe("partial");

    const abortedAcc = new PiEventAccumulator();
    abortedAcc.feed(
      jsonl([
        { type: "agent_settled", aborted: true },
        { type: "message_end", message: { role: "assistant", content: [], usage: msgUsage(1, 1), stopReason: "aborted" } },
      ]),
    );
    expect(abortedAcc.settled).toBe(true);
    expect(abortedAcc.aborted).toBe(true);
    expect(abortedAcc.isError).toBe(true);
    expect(abortedAcc.errorMessage).toContain("aborted");

    const deferredAcc = new PiEventAccumulator();
    deferredAcc.feed(
      jsonl([{ type: "message_end", message: { role: "assistant", content: [], usage: msgUsage(1, 1), stopReason: "deferred" } }]),
    );
    expect(deferredAcc.isError).toBe(true);
    expect(deferredAcc.errorMessage).toContain("deferred");
  });

  it("clears a transient assistant error after an auto-retried success but keeps fatal retry failure", () => {
    const recovered = new PiEventAccumulator();
    recovered.feed(
      jsonl([
        {
          type: "message_end",
          message: { role: "assistant", content: [], usage: msgUsage(10, 2), stopReason: "error", errorMessage: "529 overloaded" },
        },
        { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" },
        { type: "auto_retry_end", success: true, attempt: 1 },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "重试成功。" }],
            usage: msgUsage(30, 6),
            stopReason: "stop",
          },
        },
        { type: "agent_settled", aborted: false },
      ]),
    );
    expect(recovered.isError).toBe(false);
    expect(recovered.errorMessage).toBeUndefined();
    expect(recovered.lastAssistantText).toBe("重试成功。");
    expect(recovered.usage).toMatchObject({ inputTokens: 40, outputTokens: 8 });
    expect(recovered.events.some((event) => event.kind === "retry.start")).toBe(true);
    expect(recovered.events.some((event) => event.kind === "retry.end" && event.isError === false)).toBe(true);

    const failedRetry = new PiEventAccumulator();
    failedRetry.feed(
      jsonl([
        { type: "auto_retry_start", attempt: 3, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" },
        { type: "auto_retry_end", success: false, attempt: 3, finalError: "still overloaded" },
        { type: "agent_settled", aborted: false },
      ]),
    );
    expect(failedRetry.isError).toBe(true);
    expect(failedRetry.errorMessage).toBe("Pi 自动重试失败：still overloaded");
    expect(failedRetry.events.at(-1)).toMatchObject({ kind: "agent.settled", isError: false });
  });
});
