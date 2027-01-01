export interface ApprovalRequestDto {
  toolName: string;
  command?: string;
  targetPath?: string;
  reason: string;
  danger: boolean;
  cacheKey?: string;
}

export interface ChatStateDto {
  sessionId: string;
  model: string;
  cwd: string;
  title: string;
  running: boolean;
  turns: number;
  usage: { inputTokens: number; outputTokens: number };
  pendingApproval: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TranscriptMessageDto {
  role: "user" | "assistant";
  text: string;
}

export interface PendingApprovalDto {
  requestId: string;
  request: ApprovalRequestDto;
}

export interface ChatSnapshotDto {
  sessionId: string;
  state: ChatStateDto;
  transcript: TranscriptMessageDto[];
  pendingApproval?: PendingApprovalDto | null;
}

type UiEntryBody =
  | { kind: "user"; text: string; queued?: boolean }
  | { kind: "assistant"; text: string }
  | {
      kind: "tool";
      name: string;
      summary: string;
      status: "done" | "error";
      preview?: string;
      durationMs?: number;
    }
  | { kind: "notice"; level: "info" | "warn" | "error"; text: string };

export type UiEntry = UiEntryBody & { id: number };

export interface RunningToolDto {
  name: string;
  summary: string;
  startedAt: number;
}

export interface UiChat {
  sessionId: string;
  state: ChatStateDto;
  entries: UiEntry[];
  liveAssistant: string;
  runningTools: Record<string, RunningToolDto>;
  pendingApproval: PendingApprovalDto | null;
  nextId: number;
}

export interface ConvoyActivity {
  id: number;
  role: "driver" | "worker";
  kind: "text" | "tool" | "notice";
  text: string;
  callId?: string;
  name?: string;
  summary?: string;
  status?: "running" | "done" | "error";
  durationMs?: number;
  preview?: string;
  level?: "info" | "warn" | "error";
}

export interface UiConvoy {
  runId: string;
  goal: string;
  status: "running" | "waiting" | "finished" | "failed";
  pending: { interactionId: string; kind: "plan" | "result" | "question" | "approval"; payload: Record<string, unknown> } | null;
  activities: ConvoyActivity[];
  result?: { runId: string; status: string; phase: string; exitCode: number };
  error?: string;
  nextId: number;
}

export function createUiConvoy(run: {
  runId: string;
  goal: string;
  status: UiConvoy["status"];
  pending?: UiConvoy["pending"];
  result?: UiConvoy["result"];
  error?: string;
}): UiConvoy {
  return {
    runId: run.runId,
    goal: run.goal,
    status: run.status,
    pending: run.pending ?? null,
    activities: [],
    ...(run.result ? { result: run.result } : {}),
    ...(run.error ? { error: run.error } : {}),
    nextId: 1,
  };
}

export function reduceConvoyEvent(convoy: UiConvoy, event: SessionEventDto): UiConvoy {
  switch (event.type) {
    case "state": {
      const state = event.state as {
        status: UiConvoy["status"];
        pending?: UiConvoy["pending"];
        result?: UiConvoy["result"];
        error?: string;
      };
      return {
        ...convoy,
        status: state.status,
        pending: state.pending ?? convoy.pending,
        ...(state.result ? { result: state.result } : {}),
        ...(state.error ? { error: state.error } : {}),
      };
    }
    case "interaction_requested":
      return {
        ...convoy,
        status: "waiting",
        pending: {
          interactionId: event.interactionId as string,
          kind: event.kind as NonNullable<UiConvoy["pending"]>["kind"],
          payload: event.payload as Record<string, unknown>,
        },
      };
    case "interaction_resolved":
      return { ...convoy, pending: null, status: "running" };
    case "finished": {
      const result = event.result as UiConvoy["result"];
      return { ...convoy, status: "finished", pending: null, ...(result ? { result } : {}) };
    }
    case "failed":
      return { ...convoy, status: "failed", pending: null, error: event.error as string };
    case "activity": {
      const role = (event.role as "driver" | "worker") ?? "driver";
      const kind = event.kind as string;
      if (kind === "text") {
        const text = (event.text as string) ?? "";
        const last = convoy.activities[convoy.activities.length - 1];
        if (last && last.role === role && last.kind === "text" && last.text.length < 6000) {
          const activities = [...convoy.activities];
          activities[activities.length - 1] = { ...last, text: last.text + text };
          return { ...convoy, activities };
        }
        const id = convoy.nextId;
        return {
          ...convoy,
          nextId: id + 1,
          activities: [...convoy.activities, { id, role, kind: "text", text }],
        };
      }
      if (kind === "tool_started") {
        const id = convoy.nextId;
        return {
          ...convoy,
          nextId: id + 1,
          activities: [
            ...convoy.activities,
            {
              id,
              role,
              kind: "tool",
              text: "",
              callId: event.callId as string,
              name: event.name as string,
              summary: summarizeToolArgs((event.name as string) ?? "", (event.args as Record<string, unknown>) ?? {}),
              status: "running",
            },
          ],
        };
      }
      if (kind === "tool_finished") {
        const callId = event.callId as string;
        let found = false;
        const activities = convoy.activities.map((activity) => {
          if (activity.kind !== "tool" || activity.callId !== callId) return activity;
          found = true;
          return {
            ...activity,
            status: event.isError === true ? ("error" as const) : ("done" as const),
            durationMs: event.durationMs as number,
            preview: (event.preview as string) ?? "",
          };
        });
        if (found) return { ...convoy, activities };
        const id = convoy.nextId;
        return {
          ...convoy,
          nextId: id + 1,
          activities: [
            ...convoy.activities,
            {
              id,
              role,
              kind: "tool",
              text: "",
              callId,
              name: event.name as string,
              status: event.isError === true ? "error" : "done",
              durationMs: event.durationMs as number,
              preview: (event.preview as string) ?? "",
            },
          ],
        };
      }
      if (kind === "notice") {
        const id = convoy.nextId;
        return {
          ...convoy,
          nextId: id + 1,
          activities: [
            ...convoy.activities,
            {
              id,
              role,
              kind: "notice",
              text: (event.text as string) ?? "",
              level: (event.level as "info" | "warn" | "error") ?? "info",
            },
          ],
        };
      }
      return convoy;
    }
    default:
      return convoy;
  }
}

export interface SessionEventDto {
  type: string;
  [key: string]: unknown;
}

export function summarizeToolArgs(name: string, args: Record<string, unknown>): string {
  if (typeof args.command === "string") return args.command.replace(/\s+/g, " ").slice(0, 160);
  if (typeof args.path === "string") return args.path;
  if (typeof args.pattern === "string") return args.pattern;
  if (typeof args.file === "string") return args.file;
  const json = JSON.stringify(args ?? {});
  return json === "{}" ? "" : json.slice(0, 120);
}

export function createUiChat(snapshot: ChatSnapshotDto): UiChat {
  let id = 0;
  const entries: UiEntry[] = snapshot.transcript.map((message) => {
    id += 1;
    return message.role === "user"
      ? { id, kind: "user", text: message.text }
      : { id, kind: "assistant", text: message.text };
  });
  id += 1;
  return {
    sessionId: snapshot.sessionId,
    state: snapshot.state,
    entries,
    liveAssistant: "",
    runningTools: {},
    pendingApproval: snapshot.pendingApproval ?? null,
    nextId: id + 1000,
  };
}

function push(chat: UiChat, entry: UiEntryBody): UiChat {
  const id = chat.nextId;
  return { ...chat, nextId: id + 1, entries: [...chat.entries, { ...entry, id }] };
}

function finalizeLive(chat: UiChat, override?: string): UiChat {
  const text = override ?? chat.liveAssistant;
  const cleared = { ...chat, liveAssistant: "" };
  return text.trim().length > 0 ? push(cleared, { kind: "assistant", text }) : cleared;
}

export function reduceChatEvent(chat: UiChat, event: SessionEventDto): UiChat {
  switch (event.type) {
    case "state": {
      const state = event.state as ChatStateDto;
      return { ...chat, sessionId: state.sessionId, state };
    }
    case "transcript_reset":
      return chat;
    case "user_message":
      return push(chat, {
        kind: "user",
        text: event.text as string,
        ...(event.queued === true ? { queued: true } : {}),
      });
    case "assistant_delta":
      return { ...chat, liveAssistant: chat.liveAssistant + (event.text as string) };
    case "assistant_message":
      return finalizeLive(chat, event.text as string);
    case "tool_started": {
      const base = chat.liveAssistant.trim().length > 0 ? finalizeLive(chat) : chat;
      const callId = event.callId as string;
      const name = event.name as string;
      const summary = summarizeToolArgs(name, (event.args as Record<string, unknown>) ?? {});
      return {
        ...base,
        runningTools: { ...base.runningTools, [callId]: { name, summary, startedAt: Date.now() } },
      };
    }
    case "tool_finished": {
      const callId = event.callId as string;
      const running = chat.runningTools[callId];
      const runningTools = { ...chat.runningTools };
      delete runningTools[callId];
      return push(
        { ...chat, runningTools },
        {
          kind: "tool",
          name: (event.toolName as string) ?? running?.name ?? "tool",
          summary: running?.summary ?? "",
          status: event.isError === true ? "error" : "done",
          preview: (event.preview as string) ?? "",
          durationMs: event.durationMs as number,
        },
      );
    }
    case "tool_denied":
      return push(chat, { kind: "notice", level: "warn", text: `⊘ ${event.toolName as string}: ${event.reason as string}` });
    case "approval_requested":
      return {
        ...chat,
        pendingApproval: {
          requestId: event.requestId as string,
          request: event.request as ApprovalRequestDto,
        },
      };
    case "approval_resolved":
      return push(
        { ...chat, pendingApproval: null },
        {
          kind: "notice",
          level: "info",
          text:
            event.decision === "deny"
              ? "审批：已拒绝"
              : event.decision === "allow_session"
                ? "审批：本会话允许同类命令"
                : "审批：允许一次",
        },
      );
    case "turn_started":
      return { ...chat, liveAssistant: "", runningTools: {} };
    case "turn_finished":
      return { ...finalizeLive(chat), runningTools: {} };
    case "notice":
      return push(chat, {
        kind: "notice",
        level: (event.level as "info" | "warn" | "error") ?? "info",
        text: event.text as string,
      });
    default:
      return chat;
  }
}

export function approvalKeyDecision(
  key: string,
  request: ApprovalRequestDto,
): { decision?: "allow_once" | "allow_session" | "deny"; notice?: string } {
  if (key === "a") return { decision: "allow_once" };
  if (key === "s") {
    if (request.cacheKey && !request.danger) return { decision: "allow_session" };
    if (request.danger) return { notice: "危险命令不能加入会话白名单；如确需执行请选择“允许一次”。" };
    return { decision: "allow_once", notice: "复合命令/带选项命令无法记住白名单，本次仅允许一次。" };
  }
  if (key === "d") return { decision: "deny" };
  return {};
}
