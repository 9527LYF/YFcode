import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ArtifactStore, Redactor, SessionLog } from "@yfcode/core";
import {
  AgentLoop,
  createWorkerTools,
  ToolPolicy,
  type AgentLoopOptions,
  type AgentObserver,
  type Approver,
  type ApprovalRequest,
  type ModelStreamEvent,
  type ToolDefinition,
} from "../src/index.js";
import { ScriptedGateway } from "./helpers.js";

const text = (value: string): ModelStreamEvent[] => [
  { type: "text-delta", text: value },
  { type: "finish", reason: "stop" },
];

const toolCall = (id: string, name: string, args: unknown): ModelStreamEvent[] => [
  { type: "tool-call", id, name, arguments: args },
  { type: "finish", reason: "tool-calls" },
];

describe("AgentLoop", () => {
  let root: string;
  let home: string;
  let redactor: Redactor;
  let artifacts: ArtifactStore;
  let sessionLog: SessionLog;
  let cleanup: () => void;

  beforeEach(() => {
    const base = mkdtempSync(path.join(tmpdir(), "yf-loop-"));
    root = path.join(base, "repo");
    home = path.join(base, "home");
    cleanup = () => rmSync(base, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(root, "a.txt"), "hello\nworld\n");
    redactor = new Redactor().register("sk-canary-secret-123");
    artifacts = new ArtifactStore(path.join(home, "artifacts"), redactor);
    sessionLog = SessionLog.forSession(path.join(home, "sessions"), "session_test_1", redactor);
  });

  afterEach(() => cleanup());

  function makeLoop(gateway: ScriptedGateway, overrides: Partial<AgentLoopOptions> = {}) {
    return new AgentLoop({
      gateway,
      model: "fake-model",
      systemPrompt: "你是测试 Worker。",
      tools: overrides.tools ?? createWorkerTools(),
      policy: new ToolPolicy({ workspaceRoot: root }),
      workingDir: root,
      workspaceRoot: root,
      sessionLog,
      artifacts,
      ...overrides,
    });
  }

  it("completes a text-only turn, logs model-visible content, and accumulates usage", async () => {
    const gateway = new ScriptedGateway([
      [
        { type: "reasoning-delta", text: "思考" },
        { type: "text-delta", text: "你好" },
        { type: "text-delta", text: "！" },
        { type: "usage", inputTokens: 10, outputTokens: 3 },
        { type: "finish", reason: "stop" },
      ],
    ]);
    const deltas: string[] = [];
    const observer: AgentObserver = { onTextDelta: (delta) => deltas.push(delta) };
    const loop = makeLoop(gateway, { observer });
    const result = await loop.runTurn("打个招呼");

    expect(result).toMatchObject({ status: "completed", text: "你好！", steps: 1, usage: { inputTokens: 10, outputTokens: 3 } });
    expect(deltas.join("")).toBe("你好！");
    expect(loop.messages.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
    const assistant = loop.messages[2];
    expect(assistant).toMatchObject({ role: "assistant", content: "你好！", reasoning: "思考" });

    expect(gateway.requests).toHaveLength(1);
    expect(gateway.requests[0]?.model).toBe("fake-model");
    expect(gateway.requests[0]?.tools.map((tool) => tool.name)).toEqual([
      "read_file",
      "write_file",
      "edit_file",
      "glob",
      "grep",
      "bash",
    ]);
    const events = sessionLog.readAll();
    expect(events.map((event) => event.type)).toEqual([
      "turn.started",
      "model.request",
      "model.response",
      "turn.completed",
    ]);
    const request = events[1]?.payload as { messages: Array<{ role: string; content: string }> };
    expect(request.messages[0]).toMatchObject({ role: "system", content: "你是测试 Worker。" });
    expect(request.messages[1]).toMatchObject({ role: "user", content: "打个招呼" });
  });

  it("executes tool calls, feeds results back, and continues to a final answer", async () => {
    const gateway = new ScriptedGateway([
      toolCall("call_1", "read_file", { path: "a.txt" }),
      text("读到了 hello"),
    ]);
    const started: string[] = [];
    const finished: Array<{ name: string; isError: boolean }> = [];
    const loop = makeLoop(gateway, {
      observer: {
        onToolStarted: (call) => started.push(call.name),
        onToolFinished: (info) => finished.push({ name: info.toolName, isError: info.isError }),
      },
    });
    const result = await loop.runTurn("读一下 a.txt");
    expect(result).toMatchObject({ status: "completed", text: "读到了 hello", steps: 2 });
    expect(started).toEqual(["read_file"]);
    expect(finished).toEqual([{ name: "read_file", isError: false }]);
    expect(gateway.requests).toHaveLength(2);
    expect(gateway.requests[0]?.sessionAffinity).toMatch(/^ses_[0-9A-Za-z]{26}$/);
    expect(gateway.requests[1]?.sessionAffinity).toBe(gateway.requests[0]?.sessionAffinity);
    expect(gateway.requests[1]?.messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "tool"]);

    const toolMessage = loop.messages[3];
    expect(toolMessage?.role).toBe("tool");
    if (toolMessage?.role === "tool") {
      expect(toolMessage.results[0]).toMatchObject({ toolCallId: "call_1", toolName: "read_file", isError: false });
      expect(toolMessage.results[0]?.content).toContain("1: hello");
    }
    const types = sessionLog.readAll().map((event) => event.type);
    expect(types).toContain("tool.called");
    expect(types).toContain("tool.result");
  });

  it("returns error results for unregistered tools and invalid arguments, then continues", async () => {
    const gateway = new ScriptedGateway([
      [
        { type: "tool-call", id: "c_unknown", name: "delete_everything", arguments: {} },
        { type: "tool-call", id: "c_invalid", name: "read_file", arguments: { path: 123 } },
        { type: "finish", reason: "tool-calls" },
      ],
      text("我改用正确方式"),
    ]);
    const rejected: string[] = [];
    const loop = makeLoop(gateway, { observer: { onToolRejected: (info) => rejected.push(info.toolName) } });
    const result = await loop.runTurn("试试错误工具");
    expect(result.status).toBe("completed");
    expect(rejected).toEqual(["delete_everything", "read_file"]);
    const toolMessage = loop.messages.find((message) => message.role === "tool");
    expect(toolMessage?.role).toBe("tool");
    if (toolMessage?.role === "tool") {
      expect(toolMessage.results).toHaveLength(2);
      expect(toolMessage.results[0]).toMatchObject({ toolName: "delete_everything", isError: true });
      expect(toolMessage.results[0]?.content).toContain("未注册的工具");
      expect(toolMessage.results[1]).toMatchObject({ toolName: "read_file", isError: true });
      expect(toolMessage.results[1]?.content).toContain("参数校验失败");
    }
    expect(sessionLog.readAll().filter((event) => event.type === "tool.rejected")).toHaveLength(2);
  });

  it("denies shell commands when no approver is configured (fail-closed)", async () => {
    const command = `node -e "require('fs').writeFileSync('denied.txt','x')"`;
    const gateway = new ScriptedGateway([toolCall("c1", "bash", { command }), text("命令被拒绝")]);
    const loop = makeLoop(gateway);
    const result = await loop.runTurn("创建文件");
    expect(result.status).toBe("completed");
    expect(existsSync(path.join(root, "denied.txt"))).toBe(false);
    const toolMessage = loop.messages.find((message) => message.role === "tool");
    if (toolMessage?.role === "tool") {
      expect(toolMessage.results[0]?.isError).toBe(true);
      expect(toolMessage.results[0]?.content).toContain("用户拒绝执行");
    }
    const types = sessionLog.readAll().map((event) => event.type);
    expect(types).toContain("approval.requested");
    expect(types).toContain("approval.resolved");
  });

  it("respects deny, remembers allow_session for simple command classes, and reuses it", async () => {
    writeFileSync(path.join(root, "touch.js"), "require('fs').writeFileSync('approved.txt', String(Date.now()));\n");
    const command = "node touch.js";
    const requests: ApprovalRequest[] = [];
    const approver: Approver = async (request) => {
      requests.push(request);
      return "allow_session";
    };
    const gateway = new ScriptedGateway([
      toolCall("c1", "bash", { command }),
      toolCall("c2", "bash", { command }),
      text("完成了两次"),
    ]);
    const loop = makeLoop(gateway, { approver });
    const result = await loop.runTurn("运行两次");
    expect(result.status).toBe("completed");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ toolName: "bash", danger: false, cacheKey: "node touch.js" });
    expect(existsSync(path.join(root, "approved.txt"))).toBe(true);

    const deniedCommand = "node touch.js";
    const denyRequests: ApprovalRequest[] = [];
    const denyLoop = makeLoop(new ScriptedGateway([toolCall("c3", "bash", { command: deniedCommand }), text("好")]), {
      approver: async (request) => {
        denyRequests.push(request);
        return "deny";
      },
    });
    await denyLoop.runTurn("再运行");
    expect(denyRequests).toHaveLength(1);
    expect(existsSync(path.join(root, "denied2.txt"))).toBe(false);
  });

  it("stops with max_steps and does not call the model again", async () => {
    const gateway = new ScriptedGateway([
      toolCall("c1", "read_file", { path: "a.txt" }),
      toolCall("c2", "read_file", { path: "a.txt" }),
      toolCall("c3", "read_file", { path: "a.txt" }),
    ]);
    const loop = makeLoop(gateway, { maxSteps: 2 });
    const result = await loop.runTurn("无限读文件");
    expect(result.status).toBe("max_steps");
    expect(result.steps).toBe(2);
    expect(gateway.requests).toHaveLength(2);
    expect(gateway.remaining).toBe(1);
  });

  it("queues follow-up input after a no-tool response and keeps going within the same turn", async () => {
    const gateway = new ScriptedGateway([text("第一段"), text("第二段")]);
    const loop = makeLoop(gateway);
    loop.followUp("再补充一句");
    const result = await loop.runTurn("开始");
    expect(result).toMatchObject({ status: "completed", text: "第一段\n第二段", steps: 2 });
    expect(gateway.requests).toHaveLength(2);
    const secondRequest = gateway.requests[1];
    expect(secondRequest?.messages.at(-1)).toEqual({ role: "user", content: "再补充一句" });
    expect(sessionLog.readAll().some((event) => event.type === "followup.injected")).toBe(true);
  });

  it("injects steered input before the next model request", async () => {
    const gateway = new ScriptedGateway([text("收到")]);
    const loop = makeLoop(gateway);
    loop.steer("插话：用中文");
    const result = await loop.runTurn("开始");
    expect(result.status).toBe("completed");
    const request = gateway.requests[0];
    expect(request?.messages.slice(1)).toEqual([
      { role: "user", content: "开始" },
      { role: "user", content: "插话：用中文" },
    ]);
    expect(sessionLog.readAll().some((event) => event.type === "steer.injected")).toBe(true);
  });

  it("cancels an in-flight model stream via interrupt()", async () => {
    const gateway = new ScriptedGateway([
      async function* slow(request) {
        yield { type: "text-delta", text: "部分" };
        await new Promise<never>((_, reject) => {
          const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          if (request.signal?.aborted) abort();
          else request.signal?.addEventListener("abort", abort, { once: true });
        });
      },
    ]);
    const loop = makeLoop(gateway);
    const pending = loop.runTurn("慢任务");
    setTimeout(() => loop.interrupt(), 20);
    const result = await pending;
    expect(result.status).toBe("cancelled");
    expect(result.text).toBe("部分");
    expect(loop.running).toBe(false);
    expect(sessionLog.readAll().at(-1)).toMatchObject({ type: "turn.completed", payload: { status: "cancelled" } });
  });

  it("converts gateway failures into an error turn result", async () => {
    const gateway = new ScriptedGateway([new Error("boom")]);
    const loop = makeLoop(gateway);
    const result = await loop.runTurn("会失败");
    expect(result.status).toBe("error");
    expect(result.error).toContain("boom");
    expect(sessionLog.readAll().some((event) => event.type === "turn.error")).toBe(true);
  });

  it("handles an empty model response without crashing or fabricating content", async () => {
    const gateway = new ScriptedGateway([[{ type: "finish", reason: "stop" }]]);
    const loop = makeLoop(gateway);
    const result = await loop.runTurn("空响应");
    expect(result).toMatchObject({ status: "completed", text: "", steps: 1, usage: { inputTokens: 0, outputTokens: 0 } });
    expect(loop.messages.map((message) => message.role)).toEqual(["system", "user"]);
    const response = sessionLog.readAll().find((event) => event.type === "model.response");
    expect(response).toBeDefined();
    expect((response?.payload as { finishReason: string; text: string })).toMatchObject({ finishReason: "stop", text: "" });
  });

  it("truncates oversized tool results and stores the full content as an artifact", async () => {
    const bigTool: ToolDefinition = {
      name: "big",
      description: "returns a large string",
      inputSchema: z.object({}),
      risk: "read",
      execute: () => ({ content: "x".repeat(5000) }),
    };
    const gateway = new ScriptedGateway([toolCall("c1", "big", {}), text("完成")]);
    const loop = makeLoop(gateway, { tools: [bigTool], maxToolContentChars: 500 });
    const result = await loop.runTurn("取大输出");
    expect(result.status).toBe("completed");
    const toolMessage = loop.messages.find((message) => message.role === "tool");
    expect(toolMessage?.role).toBe("tool");
    if (toolMessage?.role === "tool") {
      const content = toolMessage.results[0]?.content ?? "";
      expect(content.length).toBeLessThan(1000);
      expect(content).toContain("输出过长已截断");
      const match = /artifact:\/\/sha256\/[0-9a-f]{64}/.exec(content);
      expect(match).not.toBeNull();
      expect(artifacts.readText(match![0])).toBe("x".repeat(5000));
    }
    const toolResult = sessionLog.readAll().find((event) => event.type === "tool.result");
    expect((toolResult?.payload as { artifactRef?: string }).artifactRef).toMatch(/^artifact:\/\/sha256\//);
  });
});
