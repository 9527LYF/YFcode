import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CodexEventAccumulator } from "../src/index.js";

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../../../fixtures/codex/${name}`, import.meta.url)), "utf8");
}

describe("CodexEventAccumulator", () => {
  it("parses the recorded success fixture: thread, items, tool summaries, final message and usage", () => {
    const acc = new CodexEventAccumulator();
    const events = [...acc.feed(fixture("success-fix-calc.jsonl")), ...acc.finish()];
    expect(acc.threadId).toBe("thread_fixture_0001");
    expect(acc.lastAgentMessage).toBe("已把 add 改为返回 a + b，node tests/calc.test.js 通过。");
    expect(acc.usage).toEqual({ inputTokens: 1200, cachedInputTokens: 200, outputTokens: 45, reasoningOutputTokens: 10 });
    expect(acc.itemCount).toBe(5);
    expect(acc.unknownLineCount).toBe(0);
    expect(acc.malformedLineCount).toBe(0);
    expect(acc.errorMessage).toBeUndefined();

    const kinds = events.map((event) => event.kind);
    expect(kinds).toContain("thread.started");
    expect(kinds).toContain("turn.started");
    expect(kinds).toContain("turn.completed");
    const completedCommands = events.filter((event) => event.itemType === "command_execution" && event.kind === "item.completed");
    expect(completedCommands.map((event) => event.toolDetail)).toEqual(["Get-Content -LiteralPath src/calc.js", "node tests/calc.test.js"]);
    expect(completedCommands.every((event) => event.isError === false)).toBe(true);
    const fileChange = events.find((event) => event.itemType === "file_change");
    expect(fileChange).toMatchObject({ toolName: "file_change", toolDetail: "src/calc.js", isError: false });
    const agentMessage = events.find((event) => event.itemType === "agent_message");
    expect(agentMessage?.text).toContain("a + b");
  });

  it("handles arbitrarily chunked input, including the final line without trailing newline", () => {
    const text = fixture("success-fix-calc.jsonl").trimEnd();
    const acc = new CodexEventAccumulator();
    const events = [];
    for (let index = 0; index < text.length; index += 7) events.push(...acc.feed(text.slice(index, index + 7)));
    events.push(...acc.finish());
    expect(acc.threadId).toBe("thread_fixture_0001");
    expect(acc.lastAgentMessage).toContain("a + b");
    expect(events.filter((event) => event.kind === "turn.completed")).toHaveLength(1);
    expect(acc.usage.outputTokens).toBe(45);
  });

  it("keeps malformed lines and unknown events verbatim without throwing, and flags failing commands", () => {
    const acc = new CodexEventAccumulator();
    acc.feed(fixture("unknown-and-malformed.jsonl"));
    acc.finish();
    expect(acc.malformedLineCount).toBe(1);
    expect(acc.unknownLineCount).toBe(3);
    expect(acc.rawUnknownLines).toHaveLength(3);
    expect(acc.rawUnknownLines).toContain("this line is not json at all");
    const unknown = acc.events.find((event) => event.kind === "future.event");
    expect(unknown?.raw).toEqual({ type: "future.event", foo: 1, bar: [1, 2, 3] });
    expect(acc.lastAgentMessage).toBe("暴风雨前的平静。");
    const failedCommand = acc.events.find((event) => event.itemType === "command_execution" && event.kind === "item.completed");
    expect(failedCommand).toMatchObject({ isError: true, toolDetail: `node -e "process.exit(2)"` });
    expect(acc.usage.inputTokens).toBe(100);
  });

  it("tolerates out-of-order events and accumulates usage across multiple turns", () => {
    const acc = new CodexEventAccumulator();
    acc.feed(fixture("out-of-order.jsonl"));
    acc.finish();
    expect(acc.threadId).toBe("thread_fixture_late");
    expect(acc.lastAgentMessage).toBe("最终消息");
    expect(acc.usage).toEqual({ inputTokens: 33, cachedInputTokens: 3, outputTokens: 7, reasoningOutputTokens: 1 });
    expect(acc.events.filter((event) => event.kind === "turn.completed")).toHaveLength(2);
  });

  it("captures error items and turn.failed messages", () => {
    const acc = new CodexEventAccumulator();
    acc.feed(fixture("error-event.jsonl"));
    acc.finish();
    expect(acc.errorMessage).toBe("sandbox unavailable");
    expect(acc.events.some((event) => event.kind === "turn.failed" && event.isError === true)).toBe(true);
    expect(acc.lastAgentMessage).toBeUndefined();
  });

  it("keeps huge agent messages out of the normalized event/log copy while preserving the final message", () => {
    const huge = `开头-${"x".repeat(20000)}-结尾`;
    const acc = new CodexEventAccumulator();
    acc.consumeLine(JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: huge } }));
    expect(acc.lastAgentMessage).toBe(huge);
    const event = acc.events[0]!;
    expect(event.text!.length).toBeLessThan(4200);
    expect(event.text).toContain("已截断");
    expect(event.text).toContain("开头-");
    expect(event.summary.length).toBeLessThan(200);
  });
});
