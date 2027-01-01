import { describe, expect, it } from "vitest";
import { ClaudeEventAccumulator } from "../src/index.js";

function jsonl(events: unknown[]): string {
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

const successEvents = [
  { type: "system", subtype: "init", session_id: "claude_sess_1", model: "claude-sonnet-4-5", cwd: "C:/work" },
  { type: "system", subtype: "thinking_tokens", session_id: "claude_sess_1" },
  {
    type: "assistant",
    session_id: "claude_sess_1",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Let me inspect the file first" },
        { type: "text", text: "我先查看相关文件。" },
        { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "src/calc.js" } },
      ],
    },
  },
  {
    type: "assistant",
    session_id: "claude_sess_1",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "node tests/calc.test.js" } }],
    },
  },
  {
    type: "user",
    session_id: "claude_sess_1",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "exports.add = (a, b) => a - b;" }] },
        { type: "tool_result", tool_use_id: "toolu_2", content: "calc tests passed", is_error: false },
      ],
    },
  },
  {
    type: "assistant",
    session_id: "claude_sess_1",
    message: { role: "assistant", content: [{ type: "text", text: "修复完成。" }] },
  },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: "claude_sess_1",
    result: "已完成修复，测试通过。",
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 },
    total_cost_usd: 0.0123,
  },
];

describe("ClaudeEventAccumulator", () => {
  it("normalizes init, assistant text/tool_use, tool_result and result events with usage/cost", () => {
    const acc = new ClaudeEventAccumulator();
    const events = [...acc.feed(jsonl(successEvents)), ...acc.finish()];

    expect(acc.sessionId).toBe("claude_sess_1");
    expect(acc.model).toBe("claude-sonnet-4-5");
    expect(acc.lastResultText).toBe("已完成修复，测试通过。");
    expect(acc.usage).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheCreationTokens: 2 });
    expect(acc.costUsd).toBe(0.0123);
    expect(acc.isError).toBe(false);
    expect(acc.errorMessage).toBeUndefined();
    expect(acc.unknownLineCount).toBe(0);
    expect(acc.malformedLineCount).toBe(0);

    expect(events.map((event) => event.kind)).toEqual([
      "system.init",
      "assistant.text",
      "assistant.tool_use",
      "assistant.tool_use",
      "user.tool_result",
      "user.tool_result",
      "assistant.text",
      "result",
    ]);
    expect(events[0]).toMatchObject({ kind: "system.init", sessionId: "claude_sess_1", model: "claude-sonnet-4-5" });
    expect(events[1]).toMatchObject({ kind: "assistant.text", text: "我先查看相关文件。", summary: "我先查看相关文件。" });
    expect(events[2]).toMatchObject({ kind: "assistant.tool_use", itemId: "toolu_1", toolName: "Read", toolDetail: "src/calc.js" });
    expect(events[3]).toMatchObject({ kind: "assistant.tool_use", itemId: "toolu_2", toolName: "Bash", toolDetail: "node tests/calc.test.js" });
    expect(events[4]).toMatchObject({
      kind: "user.tool_result",
      itemId: "toolu_1",
      text: "exports.add = (a, b) => a - b;",
      isError: false,
    });
    expect(events[5]).toMatchObject({ kind: "user.tool_result", itemId: "toolu_2", text: "calc tests passed", isError: false });
    expect(events[6]).toMatchObject({ kind: "assistant.text", text: "修复完成。" });
    expect(events[7]).toMatchObject({
      kind: "result",
      isError: false,
      text: "已完成修复，测试通过。",
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheCreationTokens: 2 },
      costUsd: 0.0123,
    });
  });

  it("handles arbitrarily chunked input and a final line without a trailing newline", () => {
    const text = jsonl(successEvents).trimEnd();
    const acc = new ClaudeEventAccumulator();
    const events = [];
    for (let index = 0; index < text.length; index += 5) {
      events.push(...acc.feed(text.slice(index, index + 5)));
    }
    events.push(...acc.finish());
    expect(acc.sessionId).toBe("claude_sess_1");
    expect(acc.lastResultText).toBe("已完成修复，测试通过。");
    expect(acc.usage.inputTokens).toBe(100);
    expect(acc.usage.outputTokens).toBe(20);
    expect(events.filter((event) => event.kind === "assistant.tool_use")).toHaveLength(2);
    expect(events.filter((event) => event.kind === "result")).toHaveLength(1);
    expect(acc.finish()).toEqual([]);
  });

  it("preserves malformed lines and unknown events without throwing, and extracts every tool input shape", () => {
    const acc = new ClaudeEventAccumulator();
    const events = [
      ...acc.feed(
        [
          "this line is not json at all",
          JSON.stringify({ foo: 1 }),
          JSON.stringify({ type: "future.event", foo: "bar", nested: [1, 2] }),
          JSON.stringify({ type: "system", subtype: "thinking_tokens", session_id: "sess_late" }),
          JSON.stringify({
            type: "assistant",
            message: {
              content: [
                { type: "tool_use", id: "toolu_grep", name: "Grep", input: { pattern: "add\\(" } },
                { type: "tool_use", id: "toolu_path", name: "Glob", input: { path: "src" } },
                { type: "tool_use", id: "toolu_custom", name: "Custom", input: { b: 2, a: 1 } },
                { type: "tool_use", id: "toolu_no_input", name: "NoInput" },
              ],
            },
          }),
          JSON.stringify({
            type: "user",
            message: {
              content: [
                { type: "tool_result", tool_use_id: "toolu_grep", content: "permission denied", is_error: true },
                { type: "tool_result", content: [{ type: "text", text: "first" }, { type: "image" }, { type: "text", text: "second" }] },
              ],
            },
          }),
          "",
        ].join("\n"),
      ),
      ...acc.finish(),
    ];

    expect(acc.malformedLineCount).toBe(1);
    expect(acc.unknownLineCount).toBe(3);
    expect(acc.rawUnknownLines).toHaveLength(3);
    expect(acc.rawUnknownLines).toContain("this line is not json at all");
    expect(acc.rawUnknownLines).toContain(JSON.stringify({ foo: 1 }));
    const future = events.find(
      (event) => event.kind === "unknown" && typeof event.raw === "object" && (event.raw as { type?: string }).type === "future.event",
    );
    expect(future?.raw).toEqual({ type: "future.event", foo: "bar", nested: [1, 2] });

    const uses = events.filter((event) => event.kind === "assistant.tool_use");
    expect(uses.map((event) => [event.toolName, event.toolDetail])).toEqual([
      ["Grep", "add\\("],
      ["Glob", "src"],
      ["Custom", '{"b":2,"a":1}'],
      ["NoInput", "{}"],
    ]);
    const results = events.filter((event) => event.kind === "user.tool_result");
    expect(results[0]).toMatchObject({ itemId: "toolu_grep", text: "permission denied", isError: true });
    expect(results[0]?.summary).toContain("失败");
    expect(results[1]).toMatchObject({ text: "first\nsecond", isError: false });
    expect(results[1]?.itemId).toBeUndefined();
    expect(acc.sessionId).toBe("sess_late");
  });

  it("flags failed results and falls back to readable error messages", () => {
    const failed = new ClaudeEventAccumulator();
    failed.feed(
      jsonl([
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "simulated claude error result",
          usage: { input_tokens: 10, output_tokens: 2 },
        },
      ]),
    );
    expect(failed.isError).toBe(true);
    expect(failed.errorMessage).toBe("simulated claude error result");
    expect(failed.lastResultText).toBe("simulated claude error result");
    expect(failed.events[0]).toMatchObject({ kind: "result", isError: true, usage: { inputTokens: 10, outputTokens: 2 } });

    const emptyResult = new ClaudeEventAccumulator();
    emptyResult.feed(
      jsonl([
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          api_error_status: "rate_limit",
          result: "",
          usage: { input_tokens: "bad", output_tokens: null },
        },
      ]),
    );
    expect(emptyResult.isError).toBe(true);
    expect(emptyResult.errorMessage).toContain("subtype=error_during_execution");
    expect(emptyResult.errorMessage).toContain("api_error=rate_limit");
    expect(emptyResult.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 });
    expect(emptyResult.costUsd).toBeUndefined();

    const successSubtypeButError = new ClaudeEventAccumulator();
    successSubtypeButError.feed(
      jsonl([{ type: "result", subtype: "success", is_error: true, result: "boom", usage: { input_tokens: 3, output_tokens: 1 } }]),
    );
    expect(successSubtypeButError.isError).toBe(true);
    expect(successSubtypeButError.errorMessage).toBe("boom");
  });
});
