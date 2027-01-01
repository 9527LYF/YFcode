#!/usr/bin/env node
// Test double for Claude Code CLI (`claude -p --output-format stream-json --verbose`).
// Behaviour via env:
//   FAKE_CLAUDE_MODE = success | out-of-range | no-change | exit1 | error-result | timeout
//   FAKE_CLAUDE_LOG  = optional path to write { args, prompt, cwd } JSON
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const logFile = process.env.FAKE_CLAUDE_LOG;
const isVersion = args.includes("--version");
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
      hasClaudeRuntimeMarker: ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"].some(
        (key) => typeof process.env[key] === "string",
      ),
    }),
    "utf8",
  );
}
if (isVersion) {
  console.log("2.1.358 (Claude Code)");
  process.exit(0);
}

const mode = process.env.FAKE_CLAUDE_MODE ?? "success";
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const sessionId = "claude_fake_session_1";

emit({ type: "system", subtype: "init", session_id: sessionId, model: "fake-claude-model", cwd: process.cwd() });

if (mode === "timeout") {
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

if (mode === "exit1") {
  console.error("simulated claude failure");
  process.exit(1);
}

if (mode === "error-result") {
  emit({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    session_id: sessionId,
    result: "simulated claude error result",
    usage: { input_tokens: 10, output_tokens: 2 },
  });
  process.exit(0);
}

const calcPath = path.join(process.cwd(), "src", "calc.js");
if (mode !== "no-change" && existsSync(calcPath)) {
  const original = readFileSync(calcPath, "utf8");
  const updated = original.replace("a - b", "a + b");
  emit({
    type: "assistant",
    session_id: sessionId,
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Need to fix add in src/calc.js" },
        { type: "text", text: "我来修复 src/calc.js 的 add。" },
        { type: "tool_use", id: "toolu_1", name: "Edit", input: { file_path: calcPath, old_string: "a - b", new_string: "a + b" } },
      ],
    },
  });
  writeFileSync(calcPath, updated, "utf8");
  if (mode === "out-of-range") {
    const readme = path.join(process.cwd(), "README.md");
    writeFileSync(readme, `${readFileSync(readme, "utf8")}\nout-of-range\n`, "utf8");
  }
  emit({
    type: "user",
    session_id: sessionId,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Updated src/calc.js" }] },
  });
}

emit({
  type: "assistant",
  session_id: sessionId,
  message: { role: "assistant", content: [{ type: "text", text: "已完成修复。" }] },
});
emit({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: sessionId,
  result: "已完成修复。",
  usage: { input_tokens: 100, output_tokens: 20 },
  total_cost_usd: 0.0123,
});
process.exit(0);
