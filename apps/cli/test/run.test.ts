import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeError } from "@yfcode/core";
import { runDiff } from "../src/commands/diff.js";
import { runAttestCreate, runAttestVerify } from "../src/commands/attest.js";
import { runConvoyCommand } from "../src/commands/run.js";
import { runResumeCommand } from "../src/commands/resume.js";
import { runRunsList, runRunsShow } from "../src/commands/runs.js";
import type { LinePrompter } from "../src/terminal.js";
import {
  ScriptedGateway,
  createFakeClaudeCommand,
  createFakeCodexCommand,
  createFakePiCommand,
  dispatchCall,
  fixCalcToolCall,
  makeConvoyRepo,
  planDraft,
  planSubmitCall,
  textEvents,
  toolCallEvents,
  type ConvoyRepoFixture,
} from "../../../packages/orchestrator/test/helpers.js";

const cliPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const fixtures: ConvoyRepoFixture[] = [];
function repo(): ConvoyRepoFixture {
  const fixture = makeConvoyRepo();
  fixtures.push(fixture);
  return fixture;
}
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

class ScriptedPrompter implements LinePrompter {
  readonly prompts: string[] = [];
  readonly #lines: string[];
  constructor(lines: string[]) {
    this.#lines = [...lines];
  }
  async question(prompt: string): Promise<string | null> {
    this.prompts.push(prompt);
    return this.#lines.shift() ?? null;
  }
  close(): void {}
}

function collector(): { text: string; write: (chunk: string) => void; errors: string[]; printError: (line: string) => void } {
  let text = "";
  const errors: string[] = [];
  return {
    get text() {
      return text;
    },
    write: (chunk: string) => {
      text += chunk;
    },
    errors,
    printError: (line: string) => {
      errors.push(line);
    },
  };
}

function envFor(fixture: ConvoyRepoFixture): NodeJS.ProcessEnv {
  return { YF_HOME: fixture.paths.home, OPENCODE_API_KEY: "sk-canary-secret-123" };
}

describe("yf run / yf runs (CLI layer)", () => {
  it("drives a full convoy interactively: PlanCard confirm, ResultCard merge, completion summary, runs list/show", async () => {
    const fixture = repo();
    const driver = new ScriptedGateway([planSubmitCall(planDraft()), dispatchCall(), textEvents("已修复 add，测试通过并已合并。")]);
    const worker = new ScriptedGateway([fixCalcToolCall(), textEvents("已修复 add。")]);
    const prompter = new ScriptedPrompter(["y", "m"]);
    const out = collector();

    const result = await runConvoyCommand({
      cwd: fixture.repo,
      goal: "修复 add 函数，让测试通过",
      env: envFor(fixture),
      paths: fixture.paths,
      isTTY: false,
      prompter,
      gatewayFor: (role) => (role === "driver" ? driver : worker),
      write: out.write,
      printError: out.printError,
    });

    expect(result.exitCode).toBe(0);
    expect(result.runId).toMatch(/^run_[0-9a-f]{12}$/);
    expect(out.errors).toEqual([]);
    expect(out.text).toContain("YFcode Convoy · Driver 模型 deepseek-v4.1-flash");
    expect(out.text).toContain("Plan · ");
    expect(out.text).toContain("修复 add 函数");
    expect(out.text).toContain("Result · T1");
    expect(out.text).toContain("VERIFIED");
    expect(out.text).toContain("✓ test");
    expect(out.text).toContain(`Run ${result.runId} 已完成`);
    expect(out.text).toContain(`集成分支：yf/integration/${result.runId!.slice(4, 8)}`);
    expect(out.text).toContain(`查看详情：yf runs show ${result.runId}`);
    expect(out.text).toContain("用量：Driver");
    expect(out.text).toContain("计时：wall");
    // Prompts asked in order: plan confirm, then result action.
    expect(prompter.prompts).toHaveLength(2);
    expect(prompter.prompts[0]).toContain("确认并派发");
    expect(prompter.prompts[1]).toContain("[m]合并");
    // Simulated output lines include driver/worker activity.
    expect(out.text).toContain("[Driver] ⚙ plan_submit");
    expect(out.text).toContain("[Worker] ⚙ edit_file src/calc.js");
    // User checkout untouched; integration worktree merged.
    expect(readFileSync(path.join(fixture.repo, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");

    const listOut = collector();
    expect(runRunsList({ cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: listOut.write })).toBe(0);
    expect(listOut.text).toContain(result.runId!);
    expect(listOut.text).toContain("completed");
    expect(listOut.text).toContain("修复 add 函数");

    const showOut = collector();
    expect(runRunsShow(result.runId!, { cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: showOut.write })).toBe(0);
    expect(showOut.text).toContain(`Run ${result.runId}`);
    expect(showOut.text).toContain("evidence_");
    expect(showOut.text).toContain("verdict=verified");
    expect(showOut.text).toContain("merge.completed");
    expect(showOut.text).toContain("用量: Driver");
    expect(showOut.text).toContain("计时: wall");
    expect(showOut.text).toContain("事件时间线");
    expect(() => runRunsShow("run_doesnotexist", { cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: () => {} })).toThrow(
      RuntimeError,
    );
  });

  it("requires a second confirmation before merging a needs_review result (override)", async () => {
    const fixture = repo();
    const workerStep = [
      ...fixCalcToolCall("w1"),
      { type: "tool-call" as const, id: "w2", name: "bash", arguments: { command: "node scripts/write-readme.js" } },
    ];
    // Put both tool calls in one assistant step (replace the finish with tool-calls finish).
    const multi: typeof workerStep = [
      workerStep[0]!,
      { type: "tool-call", id: "w2", name: "bash", arguments: { command: "node scripts/write-readme.js" } },
      { type: "usage", inputTokens: 15, outputTokens: 8 },
      { type: "finish", reason: "tool-calls" },
    ];
    const driver = new ScriptedGateway([
      planSubmitCall(planDraft()),
      dispatchCall(),
      textEvents("测试通过但改动越界，需人工确认。"),
    ]);
    const worker = new ScriptedGateway([multi, textEvents("已修复并改了 README。")]);
    // First answer "m" then decline the override ("n"), then choose merge again and confirm ("y").
    const prompter = new ScriptedPrompter(["y", "m", "n", "m", "y"]);
    const out = collector();
    const result = await runConvoyCommand({
      cwd: fixture.repo,
      goal: "修复 add 函数，让测试通过",
      env: envFor(fixture),
      paths: fixture.paths,
      isTTY: false,
      prompter,
      gatewayFor: (role) => (role === "driver" ? driver : worker),
      approver: async () => "allow_once",
      write: out.write,
      printError: out.printError,
    });
    expect(result.exitCode).toBe(0);
    expect(out.text).toContain("NEEDS_REVIEW");
    expect(out.text).toContain("已取消合并");
    expect(prompter.prompts.some((prompt) => prompt.includes("仍要人工确认合并吗"))).toBe(true);
    const showOut = collector();
    runRunsShow(result.runId!, { cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: showOut.write });
    expect(showOut.text).toContain("decision.override");
    expect(showOut.text).toContain("merge.completed");
  });

  it("lets the user view the line-level diff from the ResultCard prompt and via yf diff", async () => {
    const fixture = repo();
    const driver = new ScriptedGateway([planSubmitCall(planDraft()), dispatchCall(), textEvents("已修复并合并。")]);
    const worker = new ScriptedGateway([fixCalcToolCall(), textEvents("已修复 add。")]);
    const prompter = new ScriptedPrompter(["y", "v", "m"]);
    const out = collector();
    const result = await runConvoyCommand({
      cwd: fixture.repo,
      goal: "修复 add 函数，让测试通过",
      env: envFor(fixture),
      paths: fixture.paths,
      isTTY: false,
      prompter,
      gatewayFor: (role) => (role === "driver" ? driver : worker),
      write: out.write,
      printError: out.printError,
    });
    expect(result.exitCode).toBe(0);
    expect(prompter.prompts).toHaveLength(3);
    expect(prompter.prompts[1]).toContain("[v]查看 diff");
    expect(out.text).toContain("diff --git a/src/calc.js b/src/calc.js");
    expect(out.text).toContain("+exports.add = (a, b) => a + b;");
    expect(out.text).toContain("查看逐行 diff：yf diff attempt_");

    const attemptMatch = out.text.match(/Result · T1 · (attempt_[0-9a-f]+) · VERIFIED/);
    expect(attemptMatch).toBeTruthy();
    const diffOut = collector();
    expect(runDiff(attemptMatch![1]!, { cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: diffOut.write })).toBe(0);
    expect(diffOut.text).toContain("diff --git a/src/calc.js b/src/calc.js");
    expect(diffOut.text).toContain("-exports.add = (a, b) => a - b;");
    expect(diffOut.text).toContain("+exports.add = (a, b) => a + b;");
    const intentOut = collector();
    expect(
      runDiff(attemptMatch![1]!, {
        cwd: fixture.repo,
        env: envFor(fixture),
        paths: fixture.paths,
        write: intentOut.write,
        intent: true,
      }),
    ).toBe(0);
    expect(intentOut.text).toContain("IntentMap");
    expect(intentOut.text).toContain("[C3] satisfied");
    expect(intentOut.text).toContain("src/calc.js#0");
    const attestJsonFile = path.join(fixture.base, "attestation.json");
    const attestOut = collector();
    expect(
      runAttestCreate(attemptMatch![1]!, {
        cwd: fixture.repo,
        env: envFor(fixture),
        paths: fixture.paths,
        write: attestOut.write,
        out: attestJsonFile,
      }),
    ).toBe(0);
    expect(attestOut.text).toContain("## YFcode Verified Delivery");
    expect(attestOut.text).toContain("Reproduce");
    const verifyOut = collector();
    expect(
      runAttestVerify(attestJsonFile, {
        cwd: fixture.repo,
        env: envFor(fixture),
        paths: fixture.paths,
        write: verifyOut.write,
      }),
    ).toBe(0);
    expect(verifyOut.text).toContain("Attestation 校验通过");
    expect(() =>
      runDiff("attempt_doesnotexist", { cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: () => {} }),
    ).toThrow(RuntimeError);
  });

  it("supports rework from the ResultCard prompt and then merges the second attempt", async () => {
    const fixture = repo();
    const wrongFix = toolCallEvents("w1", "edit_file", {
      path: "src/calc.js",
      oldString: "exports.add = (a, b) => a - b;",
      newString: "exports.add = (a, b) => a * b;",
    });
    const driver = new ScriptedGateway([
      planSubmitCall(planDraft()),
      dispatchCall("T1", undefined, "d1"),
      textEvents("第一次验证失败。"),
      dispatchCall("T1", "请改成 a + b", "d2"),
      textEvents("已重做并验证通过。"),
    ]);
    const worker = new ScriptedGateway([wrongFix, textEvents("改成了乘法。"), fixCalcToolCall("w2"), textEvents("已改成加法。")]);
    const prompter = new ScriptedPrompter(["y", "r", "测试失败，请改成加法", "m"]);
    const out = collector();
    const result = await runConvoyCommand({
      cwd: fixture.repo,
      goal: "修复 add 函数",
      env: envFor(fixture),
      paths: fixture.paths,
      isTTY: false,
      prompter,
      gatewayFor: (role) => (role === "driver" ? driver : worker),
      write: out.write,
      printError: out.printError,
    });
    expect(result.exitCode).toBe(0);
    expect(out.text).toContain("REJECTED");
    expect(out.text).toContain("VERIFIED");
    expect(out.text).toContain("✗ test");
    expect(out.text).toContain("✓ test");
    expect(prompter.prompts.some((prompt) => prompt.includes("打回原因"))).toBe(true);
    const showOut = collector();
    runRunsShow(result.runId!, { cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: showOut.write });
    expect(showOut.text).toContain("decision.rework");
    expect(showOut.text).toContain("decision.accepted");
  });

  it("fails closed and saves the run when no interactive prompter is available", async () => {
    const fixture = repo();
    const driver = new ScriptedGateway([
      planSubmitCall(planDraft()),
      textEvents("非交互环境拒绝了计划，需要用户手动确认。"),
    ]);
    const worker = new ScriptedGateway([]);
    const out = collector();
    const result = await runConvoyCommand({
      cwd: fixture.repo,
      goal: "修复 add 函数",
      env: envFor(fixture),
      paths: fixture.paths,
      isTTY: false,
      gatewayFor: (role) => (role === "driver" ? driver : worker),
      write: out.write,
      printError: out.printError,
    });
    // Driver was told the plan was rejected in a non-interactive environment, then replied.
    expect(result.exitCode).toBe(0);
    expect(out.text).toContain("非交互环境无法确认计划");
    expect(driver.requests).toHaveLength(2);
    expect(JSON.stringify(driver.requests[1]!.messages)).toContain("非交互环境无法确认计划");
  });

  it("prints readable errors with exit code 2 for missing key and codex worker", () => {
    const fixture = repo();
    const home = path.join(fixture.base, "empty-home");
    const env: NodeJS.ProcessEnv = { ...process.env, YF_HOME: home };
    delete env.OPENCODE_API_KEY;
    const missingKey = spawnSync(process.execPath, ["--import", "tsx", cliPath, "--cwd", fixture.repo, "run", "修复 add"], {
      cwd: repoRoot,
      encoding: "utf8",
      env,
    });
    expect(missingKey.status).toBe(2);
    expect(missingKey.stderr).toContain("OPENCODE_API_KEY");

    const bogus = spawnSync(process.execPath, ["--import", "tsx", cliPath, "--cwd", fixture.repo, "run", "--worker", "bogus", "修复 add"], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...env, OPENCODE_API_KEY: "sk-dummy-not-used" },
    });
    expect(bogus.status).toBe(2);
    expect(bogus.stderr).toContain("不支持的 --worker");
  });

  it("dispatches to the real Codex worker adapter (fake codex executable) and shows its version on the ResultCard", async () => {
    const fixture = repo();
    const fakeCodex = createFakeCodexCommand(path.join(fixture.base, "fake-codex-bin"));
    const previousMode = process.env.FAKE_CODEX_MODE;
    const previousLog = process.env.FAKE_CODEX_LOG;
    const fakeLog = path.join(fixture.base, "fake-codex-call.json");
    process.env.FAKE_CODEX_MODE = "success";
    process.env.FAKE_CODEX_LOG = fakeLog;
    try {
      const driver = new ScriptedGateway([
        planSubmitCall(planDraft({ workerKind: "codex" })),
        dispatchCall(),
        textEvents("Codex Worker 已修复并验证通过。"),
      ]);
      const prompter = new ScriptedPrompter(["y", "m"]);
      const out = collector();
      const result = await runConvoyCommand({
        cwd: fixture.repo,
        goal: "修复 add 函数",
        env: envFor(fixture),
        paths: fixture.paths,
        isTTY: false,
        prompter,
        gatewayFor: (role) => (role === "driver" ? driver : new ScriptedGateway([])),
        codexCommand: fakeCodex,
        write: out.write,
        printError: out.printError,
      });
      expect(result.exitCode).toBe(0);
      expect(out.text).toContain("Worker: codex 0.180.0-fake");
      expect(out.text).toContain("VERIFIED");
      expect(out.text).toContain("✓ test");
      expect(out.text).toContain(`Run ${result.runId} 已完成`);
      expect(driver.requests).toHaveLength(3);
      expect(readFileSync(path.join(fixture.repo, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");
      const call = JSON.parse(readFileSync(fakeLog, "utf8")) as { args: string[]; prompt: string; hasOpenCodeKey: boolean };
      expect(call.hasOpenCodeKey).toBe(false);
      expect(call.args.at(-1)).toBe("-");
      expect(call.args).toEqual(expect.arrayContaining(["-m", "opencode-go/deepseek-v4.1-flash"]));
      expect(call.prompt).toContain("修复 add 函数");
    } finally {
      if (previousMode === undefined) delete process.env.FAKE_CODEX_MODE;
      else process.env.FAKE_CODEX_MODE = previousMode;
      if (previousLog === undefined) delete process.env.FAKE_CODEX_LOG;
      else process.env.FAKE_CODEX_LOG = previousLog;
    }
  });

  it("dispatches to the real Claude Code worker adapter via --worker claude (fake claude executable) and shows its version on the ResultCard", async () => {
    const fixture = repo();
    const fakeClaude = createFakeClaudeCommand(path.join(fixture.base, "fake-claude-bin"));
    const previousMode = process.env.FAKE_CLAUDE_MODE;
    const previousLog = process.env.FAKE_CLAUDE_LOG;
    const previousKey = process.env.OPENCODE_API_KEY;
    const fakeLog = path.join(fixture.base, "fake-claude-call.json");
    process.env.FAKE_CLAUDE_MODE = "success";
    process.env.FAKE_CLAUDE_LOG = fakeLog;
    process.env.OPENCODE_API_KEY = "sk-canary-secret-123";
    try {
      const driver = new ScriptedGateway([
        planSubmitCall(planDraft()),
        dispatchCall(),
        textEvents("Claude Worker 已修复并验证通过。"),
      ]);
      const prompter = new ScriptedPrompter(["y", "m"]);
      const out = collector();
      const result = await runConvoyCommand({
        cwd: fixture.repo,
        goal: "修复 add 函数",
        env: envFor(fixture),
        paths: fixture.paths,
        isTTY: false,
        prompter,
        worker: "claude",
        gatewayFor: (role) => (role === "driver" ? driver : new ScriptedGateway([])),
        claudeCommand: fakeClaude,
        write: out.write,
        printError: out.printError,
      });
      expect(result.exitCode).toBe(0);
      expect(out.text).toContain("Worker: claude 2.1.358");
      expect(out.text).toContain("VERIFIED");
      expect(out.text).toContain("✓ test");
      expect(out.text).toContain(`Run ${result.runId} 已完成`);
      expect(driver.requests).toHaveLength(3);
      expect(readFileSync(path.join(fixture.repo, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");
      const call = JSON.parse(readFileSync(fakeLog, "utf8")) as {
        args: string[];
        prompt: string;
        hasOpenCodeKey: boolean;
      };
      expect(call.hasOpenCodeKey).toBe(false);
      expect(call.args).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"]);
      expect(call.prompt).toContain("修复 add 函数");
    } finally {
      if (previousMode === undefined) delete process.env.FAKE_CLAUDE_MODE;
      else process.env.FAKE_CLAUDE_MODE = previousMode;
      if (previousLog === undefined) delete process.env.FAKE_CLAUDE_LOG;
      else process.env.FAKE_CLAUDE_LOG = previousLog;
      if (previousKey === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = previousKey;
    }
  });

  it("dispatches to the real Pi worker adapter via --worker pi (fake pi executable) and shows its version on the ResultCard", async () => {
    const fixture = repo();
    const fakePi = createFakePiCommand(path.join(fixture.base, "fake-pi-bin"));
    const previousMode = process.env.FAKE_PI_MODE;
    const previousLog = process.env.FAKE_PI_LOG;
    const previousKey = process.env.OPENCODE_API_KEY;
    const previousGh = process.env.GH_TOKEN;
    const fakeLog = path.join(fixture.base, "fake-pi-call.json");
    process.env.FAKE_PI_MODE = "success";
    process.env.FAKE_PI_LOG = fakeLog;
    process.env.OPENCODE_API_KEY = "sk-canary-secret-123";
    process.env.GH_TOKEN = "ghp_canary_token";
    try {
      const driver = new ScriptedGateway([
        planSubmitCall(planDraft()),
        dispatchCall(),
        textEvents("Pi Worker 已修复并验证通过。"),
      ]);
      const prompter = new ScriptedPrompter(["y", "m"]);
      const out = collector();
      const result = await runConvoyCommand({
        cwd: fixture.repo,
        goal: "修复 add 函数",
        env: envFor(fixture),
        paths: fixture.paths,
        isTTY: false,
        prompter,
        worker: "pi",
        gatewayFor: (role) => (role === "driver" ? driver : new ScriptedGateway([])),
        piCommand: fakePi,
        write: out.write,
        printError: out.printError,
      });
      expect(result.exitCode).toBe(0);
      expect(out.text).toContain("Worker: pi 1.12.0");
      expect(out.text).toContain("VERIFIED");
      expect(out.text).toContain("✓ test");
      expect(out.text).toContain(`Run ${result.runId} 已完成`);
      expect(driver.requests).toHaveLength(3);
      expect(readFileSync(path.join(fixture.repo, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");
      const call = JSON.parse(readFileSync(fakeLog, "utf8")) as {
        args: string[];
        prompt: string;
        hasOpenCodeKey: boolean;
        hasOtherSecret: boolean;
      };
      expect(call.hasOpenCodeKey).toBe(true);
      expect(call.hasOtherSecret).toBe(false);
      expect(call.args).toEqual(["--mode", "json", "-p", "--no-session", "--no-approve"]);
      expect(call.prompt).toContain("修复 add 函数");
    } finally {
      if (previousMode === undefined) delete process.env.FAKE_PI_MODE;
      else process.env.FAKE_PI_MODE = previousMode;
      if (previousLog === undefined) delete process.env.FAKE_PI_LOG;
      else process.env.FAKE_PI_LOG = previousLog;
      if (previousKey === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = previousKey;
      if (previousGh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = previousGh;
    }
  });

  it("yf resume --model: resumes a saved run at the ResultCard boundary, swaps brains, reworks as attempt 2 and records both Driver sessions", async () => {
    const fixture = repo();
    const wrongFix = toolCallEvents("w1", "edit_file", {
      path: "src/calc.js",
      oldString: "exports.add = (a, b) => a - b;",
      newString: "exports.add = (a, b) => a * b;",
    });
    const driverA = new ScriptedGateway([
      planSubmitCall(planDraft()),
      dispatchCall("T1", undefined, "a1"),
      textEvents("第一次交付未通过，等待用户决定。"),
    ]);
    const workerA = new ScriptedGateway([wrongFix, textEvents("改成了乘法。")]);
    const outA = collector();
    const first = await runConvoyCommand({
      cwd: fixture.repo,
      goal: "修复 add 函数，让测试通过",
      env: envFor(fixture),
      paths: fixture.paths,
      isTTY: false,
      prompter: new ScriptedPrompter(["y", "s"]),
      gatewayFor: (role) => (role === "driver" ? driverA : workerA),
      write: outA.write,
      printError: outA.printError,
    });
    expect(first.exitCode).toBe(0);
    expect(first.runId).toBeTruthy();
    const runId = first.runId!;
    expect(outA.text).toContain("REJECTED");
    expect(outA.text).toContain("result_ready");

    const requestedModels: Array<{ role: string; model: string }> = [];
    const driverB = new ScriptedGateway([
      dispatchCall("T1", "请把实现改成加法 a + b", "b1"),
      textEvents("已按反馈重做并验证通过。"),
    ]);
    const workerB = new ScriptedGateway([fixCalcToolCall("w2"), textEvents("已改成加法。")]);
    const outB = collector();
    const prompterB = new ScriptedPrompter(["r", "请把乘法改成加法 a + b", "m"]);
    const resumed = await runResumeCommand({
      runId,
      model: "deepseek-v4.1-flash-fast",
      cwd: fixture.repo,
      env: envFor(fixture),
      paths: fixture.paths,
      isTTY: false,
      prompter: prompterB,
      gatewayFor: (role, model) => {
        requestedModels.push({ role, model });
        return role === "driver" ? driverB : workerB;
      },
      write: outB.write,
      printError: outB.printError,
    });
    expect(resumed.exitCode).toBe(0);
    expect(resumed.runId).toBe(runId);
    expect(outB.errors).toEqual([]);
    expect(outB.text).toContain(`YFcode Resume · Run ${runId}`);
    expect(outB.text).toContain("REJECTED");
    expect(outB.text).toContain("VERIFIED");
    expect(outB.text).toContain(`Run ${runId} 已完成`);
    expect(outB.text).toContain("用量：Driver");
    expect(outB.text).toContain("计时：wall");
    // Brain swap reached the gateway with the requested model.
    expect(requestedModels).toContainEqual({ role: "driver", model: "deepseek-v4.1-flash-fast" });
    expect(driverB.requests).toHaveLength(2);
    expect(driverB.requests[0]!.messages).toHaveLength(2);
    const briefing = JSON.stringify(driverB.requests[0]!.messages[1]);
    expect(briefing).toContain("FlightState 简报");
    expect(briefing).toContain("请把乘法改成加法 a + b");
    expect(briefing).toContain("本次恢复的待处理事项");
    expect(briefing).not.toContain("第一次交付未通过，等待用户决定。");
    expect(prompterB.prompts.some((prompt) => prompt.includes("[r]打回并说明"))).toBe(true);
    expect(prompterB.prompts.some((prompt) => prompt.includes("[m]合并"))).toBe(true);
    expect(readFileSync(path.join(fixture.repo, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");

    const showOut = collector();
    runRunsShow(runId, { cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: showOut.write });
    expect(showOut.text).toContain("状态: completed");
    expect(showOut.text).toContain("brain.switched");
    expect(showOut.text).toContain("driver.session_started");
    expect(showOut.text).toContain("Driver 会话:");
    expect(showOut.text).toContain("deepseek-v4.1-flash");
    expect(showOut.text).toContain("deepseek-v4.1-flash-fast");
    expect(showOut.text).toContain("decision.rework");
    expect(showOut.text).toContain("merge.completed");
  });
});
