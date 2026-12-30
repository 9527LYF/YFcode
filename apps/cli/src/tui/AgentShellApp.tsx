import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Box, Static, Text, useApp, useInput, useStdout } from "ink";
import type { ApprovalRequest, ApprovalResponse } from "@yfcode/engine";
import {
  type AgentShellEvent,
  type AgentShellSession,
  type AgentShellState,
} from "@yfcode/orchestrator";
import {
  applyCompletion,
  approvalDecisionForKey,
  fileSuggestions,
  formatDuration,
  listWorkspaceFiles,
  slashSuggestions,
  summarizeToolArgs,
  truncated,
} from "./utils.js";

type EntryBody =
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

type StaticEntry = EntryBody & { id: number };

interface RunningTool {
  name: string;
  summary: string;
  startedAt: number;
}

interface PendingApproval {
  requestId: string;
  request: ApprovalRequest;
}

export interface AgentShellAppProps {
  session: AgentShellSession;
  initialGoal?: string;
  historyFile?: string;
  /** Adapter hook for CLI inspection commands like /runs, /todo, /inbox, /attest. */
  runInspection?: (input: string) => Promise<string | null>;
  /** Adapter hook: leave the Ink shell and start a Convoy run for /run <goal>. */
  onRunConvoy?: (goal: string) => void;
}

function loadHistory(file?: string): string[] {
  if (!file || !existsSync(file)) return [];
  try {
    return readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .slice(-500);
  } catch {
    return [];
  }
}

function initialEntries(session: AgentShellSession): StaticEntry[] {
  let id = 0;
  return session
    .getTranscript()
    .map((message) => ({ id: ++id, kind: message.role, text: message.text }) as StaticEntry);
}

function EntryView({ entry }: { entry: StaticEntry }): ReactElement {
  if (entry.kind === "user") {
    return (
      <Box marginTop={1}>
        <Text color="cyan" bold>
          你{entry.queued ? "（插话）" : ""}&gt;{" "}
        </Text>
        <Text>{entry.text}</Text>
      </Box>
    );
  }
  if (entry.kind === "assistant") {
    return (
      <Box marginTop={1}>
        <Text color="green" bold>
          助手&gt;{" "}
        </Text>
        <Text>{entry.text}</Text>
      </Box>
    );
  }
  if (entry.kind === "tool") {
    const ok = entry.status === "done";
    return (
      <Box marginTop={1} flexDirection="column">
        <Text color={ok ? "yellow" : "red"}>
          ⚙ {entry.name}
          {entry.summary ? `: ${entry.summary}` : ""}
        </Text>
        <Text dimColor>
          {"  "}
          {ok ? "✓" : "✗"} {entry.durationMs !== undefined ? formatDuration(entry.durationMs) : ""}
          {!ok && entry.preview ? ` · ${truncated(entry.preview, 180)}` : ""}
        </Text>
      </Box>
    );
  }
  const color = entry.level === "error" ? "red" : entry.level === "warn" ? "yellow" : "gray";
  return (
    <Box marginTop={1}>
      <Text color={color}>{entry.text}</Text>
    </Box>
  );
}

function ApprovalBox({ approval }: { approval: PendingApproval }): ReactElement {
  const request = approval.request;
  const subject = request.command ?? request.targetPath ?? request.toolName;
  return (
    <Box
      marginTop={1}
      flexDirection="column"
      borderStyle="round"
      borderColor="yellow"
      paddingX={1}
    >
      <Text color="yellow" bold>
        ⚠ 需要审批{request.danger ? "（危险命令）" : ""}
      </Text>
      <Text>{subject}</Text>
      <Text dimColor>原因：{request.reason}</Text>
      {request.cacheKey ? (
        <Text dimColor>命令类：{request.cacheKey}</Text>
      ) : (
        <Text dimColor>复合命令/带选项命令不会加入会话白名单</Text>
      )}
      <Text>
        <Text color="green">[a]</Text> 允许一次{"  "}
        <Text color="green">[s]</Text> 本会话允许同类{"  "}
        <Text color="red">[d]</Text> 拒绝
      </Text>
    </Box>
  );
}

export function AgentShellApp({
  session,
  initialGoal,
  historyFile,
  runInspection,
  onRunConvoy,
}: AgentShellAppProps): ReactElement {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [snapshot, setSnapshot] = useState<AgentShellState>(() => session.state);
  const [entries, setEntries] = useState<StaticEntry[]>(() => initialEntries(session));
  const [liveAssistant, setLiveAssistant] = useState("");
  const liveAssistantRef = useRef("");
  const [runningTools, setRunningTools] = useState<Record<string, RunningTool>>({});
  const runningToolsRef = useRef<Record<string, RunningTool>>({});
  runningToolsRef.current = runningTools;
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
  const [input, setInput] = useState("");
  const [cursor, setCursor] = useState(0);
  const [history, setHistory] = useState<string[]>(() => loadHistory(historyFile));
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [files, setFiles] = useState<string[]>(() => listWorkspaceFiles(session.cwd));
  const [tick, setTick] = useState(0);
  const [staticKey, setStaticKey] = useState(0);
  const lastCtrlC = useRef(0);
  const nextId = useRef(100000);
  const sentInitial = useRef(false);
  const pendingApprovalRef = useRef<PendingApproval | null>(null);
  pendingApprovalRef.current = pendingApproval;

  const push = useCallback((entry: EntryBody) => {
    const id = nextId.current++;
    setEntries((previous) => [...previous, { ...entry, id }]);
  }, []);

  const finalizeLiveAssistant = useCallback(
    (override?: string) => {
      const text = override ?? liveAssistantRef.current;
      if (text.trim().length > 0) {
        push({ kind: "assistant", text });
      }
      liveAssistantRef.current = "";
      setLiveAssistant("");
    },
    [push],
  );

  useEffect(() => {
    const unsubscribe = session.subscribe((event: AgentShellEvent) => {
      switch (event.type) {
        case "state":
          setSnapshot(event.state);
          break;
        case "transcript_reset": {
          if ((stdout as unknown as { isTTY?: boolean }).isTTY) {
            stdout.write("\x1b[2J\x1b[3J\x1b[H");
          }
          setStaticKey((value) => value + 1);
          setEntries(initialEntries(session));
          nextId.current = Math.max(nextId.current, 100000);
          liveAssistantRef.current = "";
          setLiveAssistant("");
          setRunningTools({});
          setPendingApproval(null);
          break;
        }
        case "user_message":
          push({ kind: "user", text: event.text, ...(event.queued ? { queued: true } : {}) });
          break;
        case "assistant_delta":
          liveAssistantRef.current += event.text;
          setLiveAssistant(liveAssistantRef.current);
          break;
        case "assistant_message":
          finalizeLiveAssistant(event.text);
          break;
        case "tool_started": {
          if (liveAssistantRef.current.trim().length > 0) finalizeLiveAssistant();
          const summary = summarizeToolArgs(event.name, event.args);
          setRunningTools((previous) => {
            const next = { ...previous, [event.callId]: { name: event.name, summary, startedAt: Date.now() } };
            runningToolsRef.current = next;
            return next;
          });
          break;
        }
        case "tool_finished":
          {
          const summary = runningToolsRef.current[event.callId]?.summary ?? "";
          setRunningTools((previous) => {
            const next = { ...previous };
            delete next[event.callId];
            runningToolsRef.current = next;
            return next;
          });
          push({
            kind: "tool",
            name: event.toolName,
            summary,
            status: event.isError ? "error" : "done",
            preview: event.preview,
            durationMs: event.durationMs,
          });
          }
          break;
        case "tool_denied":
          push({ kind: "notice", level: "warn", text: `⊘ ${event.toolName}: ${event.reason}` });
          break;
        case "approval_requested":
          setPendingApproval({ requestId: event.requestId, request: event.request });
          break;
        case "approval_resolved":
          setPendingApproval(null);
          push({
            kind: "notice",
            level: "info",
            text:
              event.decision === "deny"
                ? "审批：已拒绝"
                : event.decision === "allow_session"
                  ? "审批：本会话允许同类命令"
                  : "审批：允许一次",
          });
          break;
        case "turn_started":
          liveAssistantRef.current = "";
          setLiveAssistant("");
          setRunningTools({});
          break;
        case "turn_finished":
          finalizeLiveAssistant();
          setRunningTools({});
          setFiles(listWorkspaceFiles(session.cwd));
          break;
        case "notice":
          push({ kind: "notice", level: event.level, text: event.text });
          break;
      }
    });
    return unsubscribe;
  }, [session, push, finalizeLiveAssistant]);

  useEffect(() => {
    if (!initialGoal || sentInitial.current) return;
    sentInitial.current = true;
    void session.send(initialGoal);
  }, [initialGoal, session]);

  useEffect(() => {
    if (!snapshot.running && Object.keys(runningTools).length === 0) return;
    const timer = setInterval(() => setTick((value) => value + 1), 120);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [snapshot.running, runningTools]);

  const spinner = useMemo(() => ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"][tick % 10] ?? "⠋", [tick]);

  const appendHistory = useCallback(
    (text: string) => {
      setHistory((previous) => {
        const next = [...previous, text].slice(-500);
        if (historyFile) {
          try {
            appendFileSync(historyFile, `${text.replace(/\r?\n/g, " ")}\n`, "utf8");
          } catch {
            // history is best effort
          }
        }
        return next;
      });
    },
    [historyFile],
  );

  const submit = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (text.length === 0) return;
      appendHistory(text);
      setInput("");
      setCursor(0);
      setHistoryIndex(null);
      if (text.startsWith("/")) {
        if (text === "/run" || text === "/convoy") {
          push({ kind: "notice", level: "warn", text: "用法：/run <goal>（将离开交互 Shell 并启动 Convoy 流程）" });
          return;
        }
        if (text.startsWith("/run ") || text.startsWith("/convoy ")) {
          const goal = text.replace(/^\/(?:run|convoy)\s+/, "").trim();
          if (!goal) {
            push({ kind: "notice", level: "warn", text: "用法：/run <goal>" });
            return;
          }
          if (onRunConvoy) {
            push({ kind: "notice", level: "info", text: `正在离开交互 Shell，启动 Convoy：${goal}` });
            onRunConvoy(goal);
            exit();
          } else {
            push({ kind: "notice", level: "warn", text: '当前环境不支持从 Shell 启动 Convoy，请退出后运行 yf run "<goal>"。' });
          }
          return;
        }
        if (runInspection) {
          try {
            const output = await runInspection(text);
            if (output !== null) {
              push({ kind: "notice", level: "info", text: output.length > 0 ? output : "（无输出）" });
              return;
            }
          } catch (error) {
            push({
              kind: "notice",
              level: "error",
              text: error instanceof Error ? error.message : String(error),
            });
            return;
          }
        }
        const result = await session.handleSlash(text);
        if (result.handled) {
          if (result.exit) exit();
          return;
        }
        push({ kind: "notice", level: "error", text: `未知命令：${text.split(/\s+/)[0]}（输入 /help 查看帮助）` });
        return;
      }
      if (session.state.running) {
        session.followUp(text);
        return;
      }
      void session.send(text).catch((error: unknown) => {
        push({
          kind: "notice",
          level: "error",
          text: error instanceof Error ? error.message : String(error),
        });
      });
    },
    [appendHistory, exit, onRunConvoy, push, runInspection, session],
  );

  const commitCompletion = useCallback(() => {
    const slash = slashSuggestions(input);
    if (slash.length > 0 && input.startsWith("/") && !/\s/.test(input.trimStart())) {
      const next = `${slash[0]!.name} `;
      setInput(next);
      setCursor(next.length);
      return true;
    }
    const suggestions = fileSuggestions(input, cursor, files);
    if (suggestions.length > 0) {
      const completed = applyCompletion(input, cursor, suggestions[0]!);
      setInput(completed.input);
      setCursor(completed.cursor);
      return true;
    }
    return false;
  }, [cursor, files, input]);

  useInput((inputChar, key) => {
    const approval = pendingApprovalRef.current;
    if (approval) {
      if (key.ctrl && inputChar === "c") {
        session.respondApproval(approval.requestId, "deny");
        return;
      }
      if (key.escape) {
        session.respondApproval(approval.requestId, "deny");
        return;
      }
      if (inputChar.length === 1) {
        const mapped = approvalDecisionForKey(inputChar, approval.request);
        if (mapped.notice) push({ kind: "notice", level: "warn", text: mapped.notice });
        if (mapped.decision) session.respondApproval(approval.requestId, mapped.decision as ApprovalResponse);
      }
      return;
    }

    if (key.ctrl && inputChar === "c") {
      if (session.state.running) {
        session.interrupt();
        push({ kind: "notice", level: "warn", text: "正在中断当前回合…" });
        return;
      }
      if (input.length > 0) {
        setInput("");
        setCursor(0);
        return;
      }
      if (Date.now() - lastCtrlC.current < 1500) {
        exit();
        return;
      }
      lastCtrlC.current = Date.now();
      push({ kind: "notice", level: "info", text: "再按一次 Ctrl+C 退出（输入 /exit 也可退出）" });
      return;
    }
    if (key.escape) {
      if (session.state.running) {
        session.interrupt();
        push({ kind: "notice", level: "warn", text: "正在中断当前回合…" });
      } else if (input.length > 0) {
        setInput("");
        setCursor(0);
      }
      return;
    }
    if (key.tab) {
      commitCompletion();
      return;
    }
    if (!key.ctrl && /[\r\n]/.test(inputChar)) {
      const cleaned = inputChar.replace(/[\r\n]/g, "");
      const combined = input.slice(0, cursor) + cleaned + input.slice(cursor);
      if (combined.trim().length > 0) void submit(combined);
      return;
    }
    if (key.return) {
      if (key.shift) {
        setInput((previous) => previous.slice(0, cursor) + "\n" + previous.slice(cursor));
        setCursor((value) => value + 1);
        return;
      }
      if (input.trim().length > 0) void submit(input);
      return;
    }
    if (key.ctrl && inputChar === "j") {
      setInput((previous) => previous.slice(0, cursor) + "\n" + previous.slice(cursor));
      setCursor((value) => value + 1);
      return;
    }
    if (key.upArrow) {
      if (history.length === 0) return;
      const nextIndex = historyIndex === null ? history.length - 1 : Math.max(0, historyIndex - 1);
      const value = history[nextIndex] ?? "";
      setHistoryIndex(nextIndex);
      setInput(value);
      setCursor(value.length);
      return;
    }
    if (key.downArrow) {
      if (historyIndex === null) return;
      const nextIndex = historyIndex + 1;
      if (nextIndex >= history.length) {
        setHistoryIndex(null);
        setInput("");
        setCursor(0);
      } else {
        const value = history[nextIndex] ?? "";
        setHistoryIndex(nextIndex);
        setInput(value);
        setCursor(value.length);
      }
      return;
    }
    if (key.leftArrow) {
      setCursor((value) => Math.max(0, value - 1));
      return;
    }
    if (key.rightArrow) {
      setCursor((value) => Math.min(input.length, value + 1));
      return;
    }
    if (key.ctrl && inputChar === "a") {
      setCursor(0);
      return;
    }
    if (key.ctrl && inputChar === "e") {
      setCursor(input.length);
      return;
    }
    if (key.backspace) {
      if (cursor > 0) {
        setInput((previous) => previous.slice(0, cursor - 1) + previous.slice(cursor));
        setCursor((value) => value - 1);
      }
      return;
    }
    if (key.delete) {
      if (cursor < input.length) {
        setInput((previous) => previous.slice(0, cursor) + previous.slice(cursor + 1));
      }
      return;
    }
    if (inputChar.length > 0) {
      const sanitized = inputChar.replace(/\r/g, "");
      if (sanitized.length === 0) return;
      setInput((previous) => previous.slice(0, cursor) + sanitized + previous.slice(cursor));
      setCursor((value) => value + sanitized.length);
      if (sanitized.includes("@")) {
        if (files.length === 0) setFiles(listWorkspaceFiles(session.cwd));
      }
    }
  });

  const slash = pendingApproval ? [] : slashSuggestions(input);
  const fileHints = pendingApproval || slash.length > 0 ? [] : fileSuggestions(input, cursor, files);
  const before = input.slice(0, cursor);
  const cursorChar = input[cursor];
  const afterCursor = input.slice(cursor + (cursorChar !== undefined ? 1 : 0));
  const branchText = useMemo(() => {
    const result = spawnSync("git", ["branch", "--show-current"], { cwd: session.cwd, encoding: "utf8", windowsHide: true });
    const value = result.stdout?.trim();
    return result.status === 0 && value ? value : "-";
  }, [session.cwd]);

  return (
    <Box flexDirection="column">
      <Static key={staticKey} items={entries}>
        {(entry) => <EntryView key={entry.id} entry={entry} />}
      </Static>

      {liveAssistant.length > 0 ? (
        <Box marginTop={1}>
          <Text color="green" bold>
            助手&gt;{" "}
          </Text>
          <Text>{liveAssistant}</Text>
        </Box>
      ) : null}

      {Object.entries(runningTools).map(([id, tool]) => (
        <Box key={id} marginTop={1}>
          <Text color="yellow">
            {spinner} {tool.name}
            {tool.summary ? `: ${tool.summary}` : ""} …
          </Text>
        </Box>
      ))}

      {pendingApproval ? <ApprovalBox approval={pendingApproval} /> : null}

      <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor={snapshot.running ? "yellow" : "cyan"} paddingX={1}>
        <Text color="gray">
          YFcode · {snapshot.running ? `${spinner} 运行中（Enter 插话 · Esc/Ctrl+C 中断）` : "空闲"}
          {" · "}
          {path.basename(snapshot.cwd)}
          {" · "}
          {branchText}
          {" · "}
          {snapshot.model}
          {" · "}
          {snapshot.sessionId.slice(0, 16)}
          {" · "}
          {snapshot.usage.inputTokens}/{snapshot.usage.outputTokens} tok
        </Text>
        <Box>
          <Text color="cyan" bold>
            {"你> "}
          </Text>
          {input.length === 0 ? (
            <Text>
              <Text inverse> </Text>
              <Text dimColor> 输入消息或 /command，@ 补全文件，/help 查看帮助</Text>
            </Text>
          ) : (
            <Text>
              {before}
              <Text inverse>{cursorChar === "\n" ? "↵" : cursorChar ?? " "}</Text>
              {cursorChar === "\n" ? `\n${afterCursor}` : afterCursor}
            </Text>
          )}
        </Box>
        {slash.length > 0 ? (
          <Box flexDirection="column">
            {slash.slice(0, 6).map((command) => (
              <Text key={command.name} dimColor>
                {"  "}
                {command.name.padEnd(12)} {command.description}
              </Text>
            ))}
            <Text dimColor>  Tab 补全命令</Text>
          </Box>
        ) : null}
        {fileHints.length > 0 ? (
          <Box flexDirection="column">
            {fileHints.slice(0, 6).map((file) => (
              <Text key={file} dimColor>
                {"  @"}
                {file}
              </Text>
            ))}
            <Text dimColor>  Tab 补全路径</Text>
          </Box>
        ) : null}
      </Box>
      <Text dimColor>
        Enter 发送 · Ctrl+J/Shift+Enter 换行 · Tab 补全 · @ 文件 · ↑↓ 历史 · Esc 中断 · Ctrl+C 取消/再按退出 · /help
      </Text>
    </Box>
  );
}
