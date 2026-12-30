import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentShellSession,
  isSmallTalk,
  listAgentSessions,
  readAgentSession,
  type AgentShellEvent,
} from "../src/index.js";
import {
  ScriptedGateway,
  makeConvoyRepo,
  textEvents,
  toolCallEvents,
  type ConvoyRepoFixture,
} from "./helpers.js";

const fixtures: ConvoyRepoFixture[] = [];
function repo(): ConvoyRepoFixture {
  const fixture = makeConvoyRepo();
  fixtures.push(fixture);
  return fixture;
}
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function makeSession(fixture: ConvoyRepoFixture, gateway: ScriptedGateway, extra: Record<string, unknown> = {}): AgentShellSession {
  return new AgentShellSession({
    cwd: fixture.repo,
    paths: fixture.paths,
    config: fixture.config,
    gateway,
    model: "fake-worker",
    redactor: fixture.redactor,
    ...extra,
  });
}

class ControlledGateway {
  readonly provider = "fake";
  readonly requests: Array<{ model: string; messages: unknown[] }> = [];
  #release!: () => void;
  readonly gate = new Promise<void>((resolve) => {
    this.#release = resolve;
  });
  release(): void {
    this.#release();
  }
  async *stream(request: { model: string; messages: unknown[] }) {
    this.requests.push(request);
    if (this.requests.length === 1) {
      await this.gate;
      yield* textEvents("第一段");
    } else {
      yield* textEvents("第二段");
    }
  }
}

describe("AgentShellSession (headless core for CLI/TUI/Web)", () => {
  it("treats greetings as small talk with tools disabled and no approvals", async () => {
    expect(isSmallTalk("你好")).toBe(true);
    expect(isSmallTalk("你好呀！")).toBe(true);
    expect(isSmallTalk("Hello")).toBe(true);
    expect(isSmallTalk("谢谢")).toBe(true);
    expect(isSmallTalk("你是谁？")).toBe(true);
    expect(isSmallTalk("你好，帮我修复登录 bug")).toBe(false);
    expect(isSmallTalk("修复 add 函数")).toBe(false);

    const fixture = repo();
    // Even if a model hallucinates a tool call, a greeting turn exposes no tools and needs no approval.
    const gateway = new ScriptedGateway([
      toolCallEvents("c1", "bash", { command: "git status" }),
      textEvents("你好！我是 YFcode。"),
    ]);
    const session = makeSession(fixture, gateway);
    const events: AgentShellEvent[] = [];
    session.subscribe((event) => events.push(event));
    const result = await session.send("你好");
    expect(result?.status).toBe("completed");
    expect(result?.text).toContain("你好！我是 YFcode。");
    expect(gateway.requests[0]!.tools).toEqual([]);
    expect(events.some((event) => event.type === "approval_requested")).toBe(false);
    expect(events.some((event) => event.type === "tool_started")).toBe(false);
  });

  it("streams events, runs tools, persists the session, and exposes transcript/usage", async () => {
    const fixture = repo();
    const gateway = new ScriptedGateway([
      toolCallEvents("c1", "edit_file", {
        path: "src/calc.js",
        oldString: "exports.add = (a, b) => a - b;",
        newString: "exports.add = (a, b) => a + b;",
      }),
      textEvents("已把 add 改成加法。"),
    ]);
    const session = makeSession(fixture, gateway);
    const events: AgentShellEvent[] = [];
    session.subscribe((event) => events.push(event));
    expect(session.state.running).toBe(false);
    const result = await session.send("修复 add 函数");
    expect(result?.status).toBe("completed");
    expect(session.state).toMatchObject({
      running: false,
      model: "fake-worker",
      turns: 1,
      usage: { inputTokens: 22, outputTokens: 9 },
    });
    expect(readFileSync(`${fixture.repo}/src/calc.js`, "utf8")).toContain("a + b");
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["user_message", "turn_started", "assistant_delta", "assistant_message", "tool_started", "tool_finished", "turn_finished"]),
    );
    expect(events.filter((event) => event.type === "tool_started")).toHaveLength(1);
    expect(events.filter((event) => event.type === "tool_finished")[0]).toMatchObject({ toolName: "edit_file", isError: false });
    expect(session.getTranscript()).toEqual([
      { role: "user", text: "修复 add 函数" },
      { role: "assistant", text: "已把 add 改成加法。" },
    ]);

    const file = `${fixture.paths.agentSessionsDir}/${session.state.sessionId}.json`;
    expect(existsSync(file)).toBe(true);
    const sessions = listAgentSessions(fixture.paths, fixture.repo);
    expect(sessions[0]?.id).toBe(session.state.sessionId);
    expect(sessions[0]?.title).toBe("修复 add 函数");
    const saved = readAgentSession(fixture.paths, session.state.sessionId)!;
    expect(saved.messages.length).toBeGreaterThan(2);
    expect(JSON.stringify(saved.messages)).not.toContain("sk-canary-secret-123");
  });

  it("pauses for approval, resumes with the decision, and denies when interrupted", async () => {
    const fixture = repo();
    const gateway = new ScriptedGateway([
      toolCallEvents("c1", "bash", { command: "node -e \"console.log('ok')\"" }),
      textEvents("测试运行完毕。"),
    ]);
    const session = makeSession(fixture, gateway);
    const events: AgentShellEvent[] = [];
    session.subscribe((event) => events.push(event));
    const pending = session.send("运行测试");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const approvalEvent = events.find((event) => event.type === "approval_requested");
    expect(approvalEvent).toBeDefined();
    if (!approvalEvent || approvalEvent.type !== "approval_requested") throw new Error("missing approval");
    expect(approvalEvent.request.command).toBe("node -e \"console.log('ok')\"");
    expect(session.state.pendingApproval).toBe(true);
    expect(session.respondApproval(approvalEvent.requestId, "allow_once")).toBe(true);
    await pending;
    expect(session.state.pendingApproval).toBe(false);
    expect(events.some((event) => event.type === "approval_resolved" && event.decision === "allow_once")).toBe(true);
    expect(events.some((event) => event.type === "tool_finished" && !event.isError)).toBe(true);

    const fixture2 = repo();
    const gateway2 = new ScriptedGateway([
      toolCallEvents("c1", "bash", { command: "npm test" }),
      textEvents("不会到达"),
    ]);
    const session2 = makeSession(fixture2, gateway2);
    const pending2 = session2.send("运行测试");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session2.state.pendingApproval).toBe(true);
    session2.interrupt();
    const result2 = await pending2;
    expect(result2?.status).toBe("cancelled");
    expect(session2.state.pendingApproval).toBe(false);
  });

  it("queues followUp while a turn is running and processes it in the same turn", async () => {
    const fixture = repo();
    const gateway = new ControlledGateway();
    const session = makeSession(fixture, gateway as never);
    const events: AgentShellEvent[] = [];
    session.subscribe((event) => events.push(event));
    const pending = session.send("开始");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.state.running).toBe(true);
    expect(session.followUp("再补充一条")).toBe(true);
    gateway.release();
    const result = await pending;
    expect(result?.status).toBe("completed");
    expect(gateway.requests.length).toBe(2);
    expect(JSON.stringify(gateway.requests[1]!.messages)).toContain("再补充一条");
    expect(result?.text).toContain("第一段");
    expect(result?.text).toContain("第二段");
    expect(events.some((event) => event.type === "user_message" && event.queued === true)).toBe(true);
  });

  it("interrupts an active stream and leaves the session usable", async () => {
    const fixture = repo();
    class SlowGateway {
      readonly provider = "fake";
      async *stream() {
        await new Promise((resolve) => setTimeout(resolve, 150));
        yield* textEvents("late");
      }
    }
    const session = makeSession(fixture, new SlowGateway() as never);
    const pending = session.send("慢任务");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.state.running).toBe(true);
    session.interrupt();
    const result = await pending;
    expect(result?.status).toBe("cancelled");
    expect(session.state.running).toBe(false);
    expect(session.state.turns).toBe(1);
  });

  it("supports resume with prior messages and model switching, plus slash commands", async () => {
    const fixture = repo();
    const gateway1 = new ScriptedGateway([textEvents("第一次回答")]);
    const session1 = makeSession(fixture, gateway1);
    await session1.send("记住暗号 ALPHA");
    const savedId = session1.state.sessionId;
    const record = readAgentSession(fixture.paths, savedId)!;

    const gateway2 = new ScriptedGateway([textEvents("第二次回答"), textEvents("第三次回答")]);
    const session2 = makeSession(fixture, gateway2, { resume: record });
    expect(session2.getTranscript()).toEqual([
      { role: "user", text: "记住暗号 ALPHA" },
      { role: "assistant", text: "第一次回答" },
    ]);
    await session2.send("继续");
    expect(JSON.stringify(gateway2.requests[0]!.messages)).toContain("记住暗号 ALPHA");
    expect(gateway2.requests[0]!.messages.length).toBeGreaterThanOrEqual(4);

    session2.setModel("other-model");
    expect(session2.state.model).toBe("other-model");
    await session2.send("再聊一句");
    expect(gateway2.requests.at(-1)!.model).toBe("other-model");
    await session2.handleSlash("/help");
    await session2.handleSlash("/status");
    await session2.handleSlash("/diff");
    await session2.handleSlash("/sessions");
    await session2.handleSlash("/model other-model");
    const events: AgentShellEvent[] = [];
    session2.subscribe((event) => events.push(event));
    await session2.handleSlash("/help");
    expect(events.some((event) => event.type === "notice" && event.text.includes("/resume"))).toBe(true);
    const oldId = session2.state.sessionId;
    session2.newSession();
    expect(session2.state.sessionId).not.toBe(oldId);
    expect(session2.getTranscript()).toEqual([]);
    session2.resumeSession(savedId);
    expect(session2.state.sessionId).toBe(savedId);
    expect(session2.getTranscript()[0]).toEqual({ role: "user", text: "记住暗号 ALPHA" });
    expect((await session2.handleSlash("/exit")).exit).toBe(true);
  });
});
