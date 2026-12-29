#!/usr/bin/env node
// Test double for `codex` used by adapter/orchestrator tests. Behaviour is controlled by env vars:
//   FAKE_CODEX_MODE = success | out-of-range | no-change | exit3 | error-event | timeout
//   FAKE_CODEX_LOG  = optional path to write { args, env summary } as JSON
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const logFile = process.env.FAKE_CODEX_LOG;
const isVersion = args.includes("--version");
let prompt = "";
if (!isVersion && args.at(-1) === "-") {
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
      hasOpenCodeKey: Boolean(process.env.OPENCODE_API_KEY),
      hasCodexThread: Boolean(process.env.CODEX_THREAD_ID),
      hasCodexHome: Object.prototype.hasOwnProperty.call(process.env, "CODEX_HOME"),
    }),
  );
}

if (isVersion) {
  console.log("codex-cli 0.180.0-fake");
  process.exit(0);
}

const cdIndex = args.indexOf("--cd");
const workdir = cdIndex >= 0 && args[cdIndex + 1] ? path.resolve(args[cdIndex + 1]) : process.cwd();
const mode = process.env.FAKE_CODEX_MODE ?? "success";

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

if (mode === "timeout") {
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

if (mode === "exit3") {
  emit({ type: "thread.started", thread_id: "thread_fake_failure" });
  emit({ type: "turn.started" });
  console.error("simulated codex failure on stderr");
  process.exit(3);
}

if (mode === "error-event") {
  emit({ type: "thread.started", thread_id: "thread_fake_error" });
  emit({ type: "turn.started" });
  emit({ type: "item.completed", item: { id: "item_0", type: "error", message: "sandbox unavailable in fake codex" } });
  emit({ type: "turn.failed", error: { message: "turn failed due to sandbox" } });
  process.exit(0);
}

emit({ type: "thread.started", thread_id: "thread_fake_0001" });
emit({ type: "turn.started" });
emit({
  type: "item.started",
  item: { id: "item_0", type: "command_execution", command: "Get-Content -LiteralPath src/calc.js", aggregated_output: "", exit_code: null, status: "in_progress" },
});
emit({
  type: "item.completed",
  item: { id: "item_0", type: "command_execution", command: "Get-Content -LiteralPath src/calc.js", aggregated_output: "exports.add = (a, b) => a - b;\n", exit_code: 0, status: "completed" },
});

const calcPath = path.join(workdir, "src", "calc.js");
if (mode !== "no-change" && existsSync(calcPath)) {
  const original = readFileSync(calcPath, "utf8");
  writeFileSync(calcPath, original.replace("a - b", "a + b"), "utf8");
  emit({
    type: "item.completed",
    item: { id: "item_1", type: "file_change", changes: [{ path: "src/calc.js", kind: "update" }], status: "completed" },
  });
  if (mode === "out-of-range") {
    const readme = path.join(workdir, "README.md");
    appendFileSync(readme, "\nextra line from codex\n", "utf8");
    emit({
      type: "item.completed",
      item: { id: "item_2", type: "file_change", changes: [{ path: "README.md", kind: "update" }], status: "completed" },
    });
  }
}

emit({
  type: "item.completed",
  item: {
    id: "item_9",
    type: "agent_message",
    text:
      mode === "no-change"
        ? "我没有修改任何文件。"
        : mode === "out-of-range"
          ? "我已修复 src/calc.js，并顺手改了 README.md。"
          : "已修复 add 为返回 a + b，node tests/calc.test.js 通过。",
  },
});
emit({
  type: "turn.completed",
  usage: { input_tokens: 123, cached_input_tokens: 20, cache_write_input_tokens: 0, output_tokens: 45, reasoning_output_tokens: 12 },
});
