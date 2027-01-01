import { describe, expect, it } from "vitest";
import {
  approvalKeyDecision,
  createUiConvoy,
  createUiChat,
  reduceConvoyEvent,
  reduceChatEvent,
  type ChatSnapshotDto,
} from "../src/renderer/state.js";

function snapshot(): ChatSnapshotDto {
  return {
    sessionId: "session_demo",
    state: {
      sessionId: "session_demo",
      model: "model-a",
      cwd: "C:\\demo",
      title: "你好",
      running: false,
      turns: 1,
      usage: { inputTokens: 10, outputTokens: 5 },
      pendingApproval: false,
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:01.000Z",
    },
    transcript: [
      { role: "user", text: "你好" },
      { role: "assistant", text: "你好！" },
    ],
    pendingApproval: null,
  };
}

describe("desktop renderer state", () => {
  it("hydrates transcript and reduces streaming/tool/approval/notice events", () => {
    let chat = createUiChat(snapshot());
    expect(chat.entries.map((entry) => entry.kind)).toEqual(["user", "assistant"]);
    chat = reduceChatEvent(chat, { type: "turn_started", input: "修复 bug" });
    chat = reduceChatEvent(chat, { type: "user_message", text: "修复 bug" });
    chat = reduceChatEvent(chat, { type: "assistant_delta", text: "先看一下" });
    expect(chat.liveAssistant).toBe("先看一下");
    chat = reduceChatEvent(chat, {
      type: "tool_started",
      callId: "c1",
      name: "read_file",
      args: { path: "src/a.ts" },
    });
    // Tool start finalizes any live assistant text and registers a running tool.
    expect(chat.entries.at(-1)).toMatchObject({ kind: "assistant", text: "先看一下" });
    expect(chat.runningTools.c1).toMatchObject({ name: "read_file", summary: "src/a.ts" });
    chat = reduceChatEvent(chat, {
      type: "tool_finished",
      callId: "c1",
      toolName: "read_file",
      isError: false,
      preview: "ok",
      durationMs: 15,
    });
    expect(chat.runningTools).toEqual({});
    expect(chat.entries.at(-1)).toMatchObject({
      kind: "tool",
      name: "read_file",
      summary: "src/a.ts",
      status: "done",
      durationMs: 15,
    });
    chat = reduceChatEvent(chat, {
      type: "approval_requested",
      requestId: "approval_1",
      request: { toolName: "bash", command: "pnpm test", reason: "执行命令", danger: false, cacheKey: "pnpm test" },
    });
    expect(chat.pendingApproval?.requestId).toBe("approval_1");
    chat = reduceChatEvent(chat, { type: "approval_resolved", requestId: "approval_1", decision: "allow_session" });
    expect(chat.pendingApproval).toBeNull();
    expect(chat.entries.at(-1)).toMatchObject({ kind: "notice", text: "审批：本会话允许同类命令" });
    chat = reduceChatEvent(chat, { type: "assistant_message", text: "已完成。" });
    expect(chat.entries.at(-1)).toMatchObject({ kind: "assistant", text: "已完成。" });
    chat = reduceChatEvent(chat, { type: "turn_finished", result: { status: "completed" } });
    expect(chat.liveAssistant).toBe("");
    chat = reduceChatEvent(chat, { type: "state", state: { ...snapshot().state, running: false, turns: 2 } });
    expect(chat.state.turns).toBe(2);
  });

  it("applies safe approval shortcuts for dangerous/compound commands", () => {
    const base = { toolName: "bash", reason: "x", danger: false, cacheKey: "pnpm test" };
    expect(approvalKeyDecision("a", { ...base, command: "pnpm test" }).decision).toBe("allow_once");
    expect(approvalKeyDecision("s", { ...base, command: "pnpm test" }).decision).toBe("allow_session");
    expect(approvalKeyDecision("s", { ...base, command: "git push", danger: true }).decision).toBeUndefined();
    expect(approvalKeyDecision("s", { ...base, command: "a; b", cacheKey: undefined }).decision).toBe("allow_once");
    expect(approvalKeyDecision("d", { ...base, command: "pnpm test" }).decision).toBe("deny");
  });

  it("reduces Convoy activity and Plan/Result interactions", () => {
    let convoy = createUiConvoy({ runId: "run_demo", goal: "修复 bug", status: "running" });
    convoy = reduceConvoyEvent(convoy, { type: "activity", role: "driver", kind: "text", text: "我先看看仓库" });
    convoy = reduceConvoyEvent(convoy, { type: "activity", role: "driver", kind: "text", text: "，然后规划。" });
    expect(convoy.activities).toHaveLength(1);
    expect(convoy.activities[0]!.text).toBe("我先看看仓库，然后规划。");
    convoy = reduceConvoyEvent(convoy, {
      type: "activity",
      role: "worker",
      kind: "tool_started",
      callId: "c1",
      name: "edit_file",
      args: { path: "src/a.ts" },
    });
    convoy = reduceConvoyEvent(convoy, {
      type: "activity",
      role: "worker",
      kind: "tool_finished",
      callId: "c1",
      name: "edit_file",
      isError: false,
      preview: "ok",
      durationMs: 12,
    });
    expect(convoy.activities[1]).toMatchObject({ kind: "tool", status: "done", summary: "src/a.ts", durationMs: 12 });
    convoy = reduceConvoyEvent(convoy, {
      type: "interaction_requested",
      interactionId: "int_1",
      kind: "plan",
      payload: { contract: { taskId: "T1" } },
    });
    expect(convoy.status).toBe("waiting");
    expect(convoy.pending?.kind).toBe("plan");
    convoy = reduceConvoyEvent(convoy, { type: "interaction_resolved", interactionId: "int_1" });
    expect(convoy.pending).toBeNull();
    expect(convoy.status).toBe("running");
    convoy = reduceConvoyEvent(convoy, {
      type: "finished",
      result: { runId: "run_demo", status: "completed", phase: "completed", exitCode: 0 },
    });
    expect(convoy.status).toBe("finished");
    expect(convoy.result?.status).toBe("completed");
  });
});
