#!/usr/bin/env node
// Test double for Pi CLI (`pi --mode json -p --no-session --no-approve`).
// Behaviour via env:
//   FAKE_PI_MODE = success | out-of-range | no-change | exit1 | error-result | aborted | length | timeout
//   FAKE_PI_LOG  = optional path to write { args, prompt, cwd, env flags } JSON
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const logFile = process.env.FAKE_PI_LOG;
const isVersion = args.includes("--version") || args.includes("-v");
let prompt = "";
if (!isVersion) {
  try {
    prompt = readFileSync(0, "utf8");
  } catch {
    prompt = "";
  }
}
if (logFile) {
  writeFileSync(
    logFile,
    JSON.stringify({
      args,
      prompt,
      cwd: process.cwd(),
      hasOpenCodeKey: typeof process.env.OPENCODE_API_KEY === "string",
      hasOtherSecret: typeof process.env.GH_TOKEN === "string" || typeof process.env.NPM_TOKEN === "string",
    }),
    "utf8",
  );
}
if (isVersion) {
  console.log("1.12.0");
  process.exit(0);
}

const mode = process.env.FAKE_PI_MODE ?? "success";
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const sessionId = "pi_fake_session_1";
const model = "fake-pi-model";
const usage = (input, output, cacheRead = 0, costTotal = 0) => ({
  input,
  output,
  cacheRead,
  cacheWrite: 0,
  totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
});
const assistantMessage = (content, stopReason, messageUsage, extra = {}) => ({
  role: "assistant",
  content,
  api: "openai-completions",
  provider: "opencode-go",
  model,
  usage: messageUsage,
  stopReason,
  timestamp: Date.now(),
  ...extra,
});
const start = (withSession = true) => {
  if (withSession) {
    emit({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() });
  }
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() },
  });
  emit({
    type: "message_end",
    message: { role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() },
  });
};
const settle = (aborted = false) => {
  emit({ type: "agent_end", messages: [], willRetry: false });
  emit({ type: "agent_settled", aborted });
  process.exit(0);
};

start();

if (mode === "timeout") {
  emit({
    type: "message_start",
    message: assistantMessage([], "pending", usage(0, 0)),
  });
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

if (mode === "exit1") {
  console.error("simulated pi failure");
  process.exit(1);
}

if (mode === "error-result") {
  emit({ type: "message_start", message: assistantMessage([], "pending", usage(0, 0)) });
  emit({
    type: "message_end",
    message: assistantMessage([], "error", usage(10, 2, 0, 0.0005), { errorMessage: "simulated pi error" }),
  });
  emit({ type: "turn_end", message: assistantMessage([], "error", usage(10, 2)), toolResults: [] });
  settle(false);
}

if (mode === "aborted") {
  emit({ type: "message_start", message: assistantMessage([], "pending", usage(0, 0)) });
  emit({
    type: "message_end",
    message: assistantMessage([], "aborted", usage(5, 1, 0, 0.0002), { errorMessage: "simulated pi abort" }),
  });
  emit({ type: "turn_end", message: assistantMessage([], "aborted", usage(5, 1)), toolResults: [] });
  settle(true);
}

if (mode === "length") {
  emit({ type: "message_start", message: assistantMessage([], "pending", usage(0, 0)) });
  emit({
    type: "message_update",
    usage: usage(20, 5, 0, 0.001),
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial answer" },
  });
  emit({
    type: "message_end",
    message: assistantMessage([{ type: "text", text: "partial answer" }], "length", usage(20, 5, 0, 0.001)),
  });
  emit({ type: "turn_end", message: assistantMessage([{ type: "text", text: "partial answer" }], "length", usage(20, 5)), toolResults: [] });
  settle(false);
}

if (mode === "no-change") {
  emit({ type: "message_start", message: assistantMessage([], "pending", usage(0, 0)) });
  emit({
    type: "message_update",
    usage: usage(0, 0, 0, 0),
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "已完成修复。" },
  });
  const finalMessage = assistantMessage([{ type: "text", text: "已完成修复。" }], "stop", usage(100, 20, 5, 0.0123));
  emit({ type: "message_end", message: finalMessage });
  emit({ type: "turn_end", message: finalMessage, toolResults: [] });
  settle(false);
}

// success / out-of-range: two assistant turns (edit tool call, then final answer).
const calcPath = path.join(process.cwd(), "src", "calc.js");
const editToolCall = {
  type: "toolCall",
  id: "pi_call_edit_1",
  name: "edit",
  arguments: { path: "src/calc.js", oldText: "a - b", newText: "a + b" },
};
const toolCallMessage = assistantMessage(
  [{ type: "thinking", thinking: "Need to fix add in src/calc.js" }, editToolCall],
  "toolUse",
  usage(40, 8, 0, 0.002),
);
emit({ type: "message_start", message: assistantMessage([], "pending", usage(0, 0)) });
emit({
  type: "message_update",
  usage: usage(0, 0, 0, 0),
  assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: editToolCall.id, toolName: editToolCall.name },
});
emit({ type: "message_end", message: toolCallMessage });
emit({
  type: "tool_execution_start",
  toolCallId: editToolCall.id,
  toolName: editToolCall.name,
  args: editToolCall.arguments,
});
if (existsSync(calcPath)) {
  const original = readFileSync(calcPath, "utf8");
  writeFileSync(calcPath, original.replace("a - b", "a + b"), "utf8");
  if (mode === "out-of-range") {
    const readme = path.join(process.cwd(), "README.md");
    writeFileSync(readme, `${readFileSync(readme, "utf8")}\nout-of-range\n`, "utf8");
  }
}
emit({
  type: "tool_execution_end",
  toolCallId: editToolCall.id,
  toolName: editToolCall.name,
  result: { content: [{ type: "text", text: "Updated src/calc.js" }], structuredContent: "Updated src/calc.js" },
  isError: false,
  durationMs: 12,
});
emit({
  type: "turn_end",
  message: toolCallMessage,
  toolResults: [
    {
      role: "toolResult",
      toolCallId: editToolCall.id,
      toolName: editToolCall.name,
      content: [{ type: "text", text: "Updated src/calc.js" }],
      isError: false,
      durationMs: 12,
      timestamp: Date.now(),
    },
  ],
});

const finalMessage = assistantMessage([{ type: "text", text: "已完成修复。" }], "stop", usage(60, 12, 5, 0.0103));
emit({ type: "message_start", message: assistantMessage([], "pending", usage(0, 0)) });
emit({
  type: "message_update",
  usage: usage(0, 0, 0, 0),
  assistantMessageEvent: { type: "text_start", contentIndex: 0 },
});
emit({
  type: "message_update",
  usage: usage(0, 0, 0, 0),
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "已完成" },
});
emit({
  type: "message_update",
  usage: usage(0, 0, 0, 0),
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "修复。" },
});
emit({
  type: "message_update",
  usage: usage(60, 12, 5, 0.0103),
  assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "已完成修复。" },
});
emit({ type: "message_end", message: finalMessage });
emit({ type: "turn_end", message: finalMessage, toolResults: [] });
settle(false);
