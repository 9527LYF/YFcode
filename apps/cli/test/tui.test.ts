import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { UsageError } from "@yfcode/core";
import { AgentShellSession } from "@yfcode/orchestrator";
import { AgentShellApp } from "../src/tui/AgentShellApp.js";
import {
  applyCompletion,
  approvalDecisionForKey,
  fileSuggestions,
  fileTokenAt,
  slashSuggestions,
  summarizeToolArgs,
} from "../src/tui/utils.js";
import { runChatCommand } from "../src/commands/chat.js";
import {
  ScriptedGateway,
  makeConvoyRepo,
  textEvents,
  toolCallEvents,
  type ConvoyRepoFixture,
} from "../../../packages/orchestrator/test/helpers.js";

const fixtures: ConvoyRepoFixture[] = [];
const temps: string[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 2500): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await delay(20);
  }
  throw new Error("waitFor timed out");
}

describe("CLI TUI helpers and Ink app", () => {
  it("completes slash commands and @files deterministically", () => {
    expect(slashSuggestions("/he").map((item) => item.name)).toEqual(["/help"]);
    expect(slashSuggestions("/model gpt")).toEqual([]);
    const input = "看看 @src/ca";
    const token = fileTokenAt(input, input.length);
    expect(token).toEqual({ start: 3, end: 10, query: "src/ca" });
    expect(fileSuggestions(input, input.length, ["src/calc.js", "src/a.ts"])).toEqual(["src/calc.js"]);
    const applied = applyCompletion("看看 @src/ca", 10, "src/calc.js");
    expect(applied.input).toBe("看看 @src/calc.js");
    expect(applied.cursor).toBe(15);
  });

  it("maps approval keys with dangerous/compound safety and summarizes tool args", () => {
    const request = {
      toolName: "bash",
      command: "pnpm test",
      reason: "执行命令",
      danger: false,
      cacheKey: "pnpm test",
    };
    expect(approvalDecisionForKey("a", request).decision).toBe("allow_once");
    expect(approvalDecisionForKey("s", request).decision).toBe("allow_session");
    expect(approvalDecisionForKey("d", request).decision).toBe("deny");
    expect(approvalDecisionForKey("s", { ...request, danger: true }).decision).toBeUndefined();
    expect(approvalDecisionForKey("s", { ...request, danger: true }).notice).toContain("危险命令");
    const compound = approvalDecisionForKey("s", { ...request, command: "pnpm test; echo hi", cacheKey: undefined });
    expect(compound.decision).toBe("allow_once");
    expect(compound.notice).toContain("本次仅允许");
    expect(summarizeToolArgs("bash", { command: "echo hi" })).toBe("echo hi");
    expect(summarizeToolArgs("edit_file", { path: "src/a.ts" })).toBe("src/a.ts");
  });

  it("renders the Ink shell, sends a turn, streams assistant output and handles /help", async () => {
    const fixture = makeConvoyRepo();
    fixtures.push(fixture);
    const gateway = new ScriptedGateway([textEvents("你好，我是 YFcode。")]);
    const session = new AgentShellSession({
      cwd: fixture.repo,
      paths: fixture.paths,
      config: fixture.config,
      gateway,
      model: "fake-worker",
      redactor: fixture.redactor,
    });
    const view = render(createElement(AgentShellApp, { session }));
    await delay(30);
    expect(view.lastFrame()).toContain("YFcode");
    view.stdin.write("你好\r");
    await waitFor(() => (view.lastFrame() ?? "").includes("你好，我是 YFcode。"));
    const frame = view.lastFrame() ?? "";
    expect(frame).toContain("你>");
    expect(frame).toContain("助手>");
    expect(frame).toContain("fake-worker");
    view.stdin.write("/help\r");
    await waitFor(() => (view.lastFrame() ?? "").includes("可用命令"));
    expect(view.lastFrame()).toContain("/resume");
    view.unmount();
  });

  it("shows an approval panel and accepts [a] to continue the turn", async () => {
    const fixture = makeConvoyRepo();
    fixtures.push(fixture);
    const gateway = new ScriptedGateway([
      toolCallEvents("c1", "bash", { command: "node -e \"console.log('approved-ok')\"" }),
      textEvents("命令已执行。"),
    ]);
    const session = new AgentShellSession({
      cwd: fixture.repo,
      paths: fixture.paths,
      config: fixture.config,
      gateway,
      model: "fake-worker",
      redactor: fixture.redactor,
    });
    const view = render(createElement(AgentShellApp, { session }));
    await delay(20);
    view.stdin.write("跑个命令\r");
    await waitFor(() => (view.lastFrame() ?? "").includes("需要审批"));
    expect(view.lastFrame()).toContain("[a]");
    expect(view.lastFrame()).toContain("[s]");
    expect(view.lastFrame()).toContain("[d]");
    view.stdin.write("a");
    await waitFor(() => (view.lastFrame() ?? "").includes("命令已执行。"));
    expect(session.state.pendingApproval).toBe(false);
    view.unmount();
  });

  it("requires a TTY for interactive chat without a goal and has a readable error", async () => {
    const fixture = makeConvoyRepo();
    fixtures.push(fixture);
    await expect(
      runChatCommand({
        cwd: fixture.repo,
        env: { YF_HOME: fixture.paths.home, OPENCODE_API_KEY: "sk-canary-secret-123" },
        paths: fixture.paths,
        isTTY: false,
      }),
    ).rejects.toBeInstanceOf(UsageError);
  });
});
