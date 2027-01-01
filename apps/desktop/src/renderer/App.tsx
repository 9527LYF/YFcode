import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  ApiError,
  WorkbenchApi,
  type AttemptDetailDto,
  type BatchDto,
  type ConvoyRunDto,
  type EvidenceDto,
  type ProjectInfo,
  type RunDetailDto,
  type RunSummaryDto,
  type SessionSummary,
  type TodoItemDto,
} from "./api.js";
import {
  approvalKeyDecision,
  createUiConvoy,
  createUiChat,
  reduceConvoyEvent,
  reduceChatEvent,
  type ChatSnapshotDto,
  type ChatStateDto,
  type ConvoyActivity,
  type PendingApprovalDto,
  type SessionEventDto,
  type UiConvoy,
  type UiChat,
  type UiEntry,
} from "./state.js";

type View = "chat" | "convoy" | "runs" | "inbox";

const ICON_PATHS: Record<string, string> = {
  plus: "M12 5v14M5 12h14",
  chat: "M21 12a8 8 0 0 1-8 8H7l-4 3V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8Z",
  runs: "M4 6h16M4 12h16M4 18h10",
  inbox: "M4 4h16v16H4zM4 13h5l2 3h2l2-3h5",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z",
  send: "m22 2-7 20-4-9-9-4Z M22 2 11 13",
  stop: "M6 6h12v12H6z",
  refresh: "M21 12a9 9 0 1 1-2.6-6.4L21 8M21 3v5h-5",
  spark: "m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z",
  terminal: "m4 17 6-6-6-6M12 19h8",
  shield: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z",
  check: "m5 12 4 4L19 6",
  x: "M18 6 6 18M6 6l12 12",
  chevron: "m9 18 6-6-6-6",
  file: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z M14 2v6h6",
  bolt: "M13 2 4 14h7l-1 8 9-12h-7Z",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z",
};

function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICON_PATHS[name] ?? ""} />
    </svg>
  );
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.hint ? `${error.message}（${error.hint}）` : error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

function shortPath(value: string): string {
  const parts = value.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length <= 2 ? value : `…/${parts.slice(-2).join("/")}`;
}

function shortTime(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  return sameDay
    ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

function statusClass(status: string): string {
  if (["completed", "verified", "merged", "settled", "passed"].includes(status)) return "ok";
  if (["failed", "error", "rejected", "blocked", "cancelled"].includes(status)) return "bad";
  if (["needs_review", "needs_you", "result_ready", "queued"].includes(status)) return "warn";
  return "muted";
}

function ToolSummary({ args }: { args: Record<string, unknown> }) {
  const text =
    typeof args.command === "string"
      ? args.command
      : typeof args.path === "string"
        ? args.path
        : typeof args.pattern === "string"
          ? args.pattern
          : "";
  return text ? <code className="tool-arg">{text.replace(/\s+/g, " ").slice(0, 140)}</code> : null;
}

function EntryView({ entry }: { entry: UiEntry }) {
  if (entry.kind === "user") {
    return (
      <div className="msg user">
        <div className="bubble user-bubble">
          {entry.queued ? <span className="queued-tag">插话</span> : null}
          {entry.text}
        </div>
      </div>
    );
  }
  if (entry.kind === "assistant") {
    return (
      <div className="msg assistant">
        <div className="avatar ai">
          <Icon name="spark" size={14} />
        </div>
        <div className="assistant-body">
          <div className="assistant-name">YFcode</div>
          <div className="assistant-text">{entry.text}</div>
        </div>
      </div>
    );
  }
  if (entry.kind === "tool") {
    return (
      <div className={`tool-card ${entry.status === "error" ? "tool-error" : ""}`}>
        <div className="tool-head">
          <span className={`tool-status ${entry.status === "error" ? "bad" : "ok"}`}>
            <Icon name={entry.status === "error" ? "x" : "check"} size={12} />
          </span>
          <span className="tool-name">{entry.name}</span>
          {entry.summary ? <code className="tool-arg">{entry.summary}</code> : null}
          {entry.durationMs !== undefined ? (
            <span className="tool-duration">
              {entry.durationMs < 1000 ? `${entry.durationMs}ms` : `${(entry.durationMs / 1000).toFixed(1)}s`}
            </span>
          ) : null}
        </div>
        {entry.status === "error" && entry.preview ? <pre className="tool-preview">{entry.preview.slice(0, 600)}</pre> : null}
      </div>
    );
  }
  return (
    <div className={`notice notice-${entry.level}`}>
      <pre>{entry.text}</pre>
    </div>
  );
}

function ApprovalCard({
  approval,
  onDecision,
}: {
  approval: PendingApprovalDto;
  onDecision: (decision: "allow_once" | "allow_session" | "deny") => void;
}) {
  const request = approval.request;
  const subject = request.command ?? request.targetPath ?? request.toolName;
  const sessionAllowed = Boolean(request.cacheKey && !request.danger);
  return (
    <div className={`approval-card ${request.danger ? "danger" : ""}`}>
      <div className="approval-head">
        <span className="approval-icon">
          <Icon name="shield" size={18} />
        </span>
        <div>
          <div className="approval-title">需要审批{request.danger ? " · 危险命令" : ""}</div>
          <div className="approval-reason">{request.reason}</div>
        </div>
      </div>
      <pre className="approval-command">{subject}</pre>
      <div className="approval-meta">
        {request.cacheKey ? <span>命令类：{request.cacheKey}</span> : <span>复合命令/带选项命令不会加入会话白名单</span>}
      </div>
      <div className="approval-actions">
        <button className="btn primary" onClick={() => onDecision("allow_once")}>
          允许一次 <kbd>a</kbd>
        </button>
        <button
          className="btn"
          disabled={!sessionAllowed}
          title={sessionAllowed ? "本会话允许同类命令" : "危险命令或复合命令不能加入会话白名单"}
          onClick={() => onDecision("allow_session")}
        >
          本会话允许 <kbd>s</kbd>
        </button>
        <button className="btn danger" onClick={() => onDecision("deny")}>
          拒绝 <kbd>d</kbd>
        </button>
      </div>
    </div>
  );
}

function EvidenceView({ attempt }: { attempt: AttemptDetailDto }) {
  const [showDiff, setShowDiff] = useState(false);
  const [showAttestation, setShowAttestation] = useState(false);
  const evidence = attempt.evidence;
  if (!evidence) {
    return (
      <div className="attempt-block">
        <div className="attempt-head">
          <span className={`pill ${statusClass(attempt.status)}`}>{attempt.status}</span>
          <span className="mono">{attempt.workerKind}</span>
          <span className="muted">{attempt.id}</span>
        </div>
        <div className="empty-inline">此 attempt 还没有证据。</div>
      </div>
    );
  }
  const v = evidence.verification;
  const intent = evidence.intentMap;
  return (
    <div className="attempt-block">
      <div className="attempt-head">
        <span className={`pill ${statusClass(evidence.verdict)}`}>{evidence.verdict}</span>
        <span className="mono">{attempt.workerKind}</span>
        <span className="muted">{attempt.id}</span>
        {v.level ? <span className="pill violet">{v.level}</span> : null}
        {v.testSelection ? <span className="pill subtle">tests: {v.testSelection.mode}</span> : null}
      </div>
      <div className="evidence-grid">
        <div className="evidence-stat">
          <span className="label">改动</span>
          <strong>{evidence.changedFiles.length} files</strong>
        </div>
        <div className="evidence-stat">
          <span className="label">范围</span>
          <strong className={v.scopeCheck.withinAllowed && v.scopeCheck.touchedProtected.length === 0 ? "text-ok" : "text-bad"}>
            {v.scopeCheck.withinAllowed && v.scopeCheck.touchedProtected.length === 0 ? "干净" : "需复核"}
          </strong>
        </div>
        <div className="evidence-stat">
          <span className="label">Tokens</span>
          <strong>
            {evidence.cost?.tokensIn ?? "?"}/{evidence.cost?.tokensOut ?? "?"}
          </strong>
        </div>
        <div className="evidence-stat">
          <span className="label">证据</span>
          <strong className="mono">{evidence.id.slice(0, 18)}…</strong>
        </div>
      </div>
      {v.infraError ? <div className="banner error">基础设施错误：{v.infraError}</div> : null}
      {v.integrityViolations?.length ? (
        <div className="banner warn">完整性违规：{v.integrityViolations.join("、")}</div>
      ) : null}
      {v.commands.length > 0 ? (
        <div className="section">
          <div className="section-title">验证命令</div>
          {v.commands.map((command) => (
            <div key={command.name} className="command-row">
              <span className={`pill ${command.exitCode === 0 && !command.timedOut ? "ok" : "bad"}`}>
                {command.timedOut ? "timeout" : `exit ${command.exitCode ?? "null"}`}
              </span>
              <span className="mono">{command.name}</span>
              <code>{command.argv.join(" ")}</code>
              <span className="muted">{command.durationMs}ms</span>
            </div>
          ))}
        </div>
      ) : null}
      {v.repro ? (
        <div className="section">
          <div className="section-title">L1 repro</div>
          <div className="command-row">
            <span className={`pill ${v.repro.passed ? "ok" : "bad"}`}>{v.repro.passed ? "pass" : "fail"}</span>
            <code>{v.repro.argv.join(" ")}</code>
            <span className="muted">
              baseline exit {v.repro.baseline.exitCode ?? "null"} · matched {String(v.repro.baseline.matched)} ·{" "}
              {v.repro.baseline.attempts} 次
            </span>
          </div>
        </div>
      ) : null}
      {v.gate ? (
        <div className="section">
          <div className="section-title">
            L2 门禁 <span className="muted">· independence {v.gate.independenceTier}</span>
          </div>
          {v.gate.specs.map((spec) => (
            <div key={spec.id} className="command-row">
              <span className={`pill ${spec.passed ? "ok" : "bad"}`}>{spec.passed ? "pass" : "fail"}</span>
              <span className="pill subtle">{spec.visibility}</span>
              <span className="mono">{spec.id}</span>
              <span className="muted">{spec.durationMs}ms</span>
            </div>
          ))}
        </div>
      ) : null}
      {intent ? (
        <div className="section">
          <div className="section-title">IntentMap</div>
          {intent.clauses.map((clause) => (
            <div key={clause.id} className="intent-clause">
              <div className="intent-clause-head">
                <span className={`pill ${clause.status === "satisfied" ? "ok" : clause.status === "not_addressed" ? "warn" : "subtle"}`}>
                  {clause.status}
                </span>
                <span className="mono">{clause.id}</span>
                <span>{clause.text}</span>
              </div>
              {clause.hunks.map((hunk) => (
                <div key={hunk.hunkId} className="intent-hunk">
                  <code>{hunk.hunkId}</code> <span className="muted">{hunk.summary}</span>
                </div>
              ))}
            </div>
          ))}
          {intent.unmappedHunks.length > 0 ? (
            <div className="intent-sub">
              未映射 hunk：
              {intent.unmappedHunks.map((hunk) => (
                <div key={hunk.hunkId} className="intent-hunk warn">
                  <code>{hunk.hunkId}</code> {hunk.reason}
                </div>
              ))}
            </div>
          ) : null}
          {intent.scopeRisks.length > 0 ? (
            <div className="intent-sub">
              风险：
              {intent.scopeRisks.map((risk, index) => (
                <div key={`${risk.type}-${index}`} className="intent-hunk bad">
                  <span className="pill bad">{risk.type}</span> {risk.detail}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {attempt.diff ? (
        <div className="section">
          <button className="collapsible-btn" onClick={() => setShowDiff((value) => !value)}>
            <Icon name="chevron" size={13} /> {showDiff ? "收起" : "查看"}逐行 diff
          </button>
          {showDiff ? <pre className="diff-view">{attempt.diff}</pre> : null}
        </div>
      ) : null}
      {attempt.attestationMarkdown ? (
        <div className="section">
          <button className="collapsible-btn" onClick={() => setShowAttestation((value) => !value)}>
            <Icon name="chevron" size={13} /> {showAttestation ? "收起" : "查看"} Delivery Attestation
          </button>
          {showAttestation ? <pre className="attestation-view">{attempt.attestationMarkdown}</pre> : null}
        </div>
      ) : null}
    </div>
  );
}

function RunsView({
  api,
  cwd,
  runs,
  selectedRunId,
  detail,
  loading,
  onRefresh,
  onSelect,
  onAttestation,
  onCreateConvoy,
}: {
  api: WorkbenchApi;
  cwd: string;
  runs: RunSummaryDto[];
  selectedRunId: string | null;
  detail: RunDetailDto | null;
  loading: boolean;
  onRefresh: () => void;
  onSelect: (id: string) => void;
  onAttestation: (attemptId: string) => void;
  onCreateConvoy: () => void;
}) {
  return (
    <div className="view-page">
      <div className="view-header">
        <div>
          <div className="view-title">Runs & Evidence</div>
          <div className="view-subtitle">本仓库的 Convoy 运行、验证证据、IntentMap 与 Delivery Attestation</div>
        </div>
        <div className="header-actions">
          <button className="btn primary small" onClick={onCreateConvoy}>
            <Icon name="plus" size={14} /> 启动 Convoy
          </button>
          <button className="btn ghost small" onClick={onRefresh}>
            <Icon name="refresh" size={14} /> 刷新
          </button>
        </div>
      </div>
      <div className="split-view">
        <div className="split-list">
          {runs.length === 0 ? (
            <div className="empty-state">
              <Icon name="runs" size={26} />
              <div>还没有 Run 记录</div>
              <div className="muted">用 yf run 或 /run 启动一次 Convoy。</div>
            </div>
          ) : (
            runs.map((run) => (
              <button
                key={run.id}
                className={`run-row ${selectedRunId === run.id ? "active" : ""}`}
                onClick={() => onSelect(run.id)}
              >
                <div className="run-row-top">
                  <span className={`pill ${statusClass(run.status)}`}>{run.status}</span>
                  <span className="muted mono">{run.id.slice(0, 14)}</span>
                </div>
                <div className="run-goal">{run.goal}</div>
                <div className="run-meta">
                  <span>{run.driverModel ?? "unknown"}</span>
                  <span>{shortTime(run.updatedAt)}</span>
                </div>
              </button>
            ))
          )}
        </div>
        <div className="split-detail">
          {loading ? (
            <div className="empty-state">
              <span className="spinner" /> 加载中…
            </div>
          ) : !detail ? (
            <div className="empty-state">
              <Icon name="file" size={26} />
              <div>选择一个 Run 查看证据</div>
            </div>
          ) : (
            <div className="detail-scroll">
              <div className="detail-header">
                <div>
                  <div className="detail-title">{detail.run.goal}</div>
                  <div className="detail-meta">
                    <span className={`pill ${statusClass(detail.run.status)}`}>{detail.run.status}</span>
                    <span className="pill subtle">{detail.run.phase}</span>
                    <span className="mono">{detail.run.id}</span>
                    <span className="muted">{detail.run.driverModel}</span>
                  </div>
                </div>
              </div>
              <div className="section">
                <div className="section-title">Attempts ({detail.attempts.length})</div>
                {detail.attempts.length === 0 ? <div className="empty-inline">暂无 Attempt</div> : null}
                {detail.attempts.map((attempt) => (
                  <div key={attempt.id} className="attempt-wrap">
                    <EvidenceView attempt={attempt} />
                    {attempt.evidence ? (
                      <button className="btn ghost small" onClick={() => onAttestation(attempt.id)}>
                        刷新 /api/attestation
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
              {detail.flight ? (
                <details className="section details-box">
                  <summary>FlightState / 决策记录</summary>
                  <pre className="json-view">{JSON.stringify(detail.flight, null, 2)}</pre>
                </details>
              ) : null}
              <details className="section details-box">
                <summary>事件时间线 ({detail.events.length})</summary>
                <pre className="json-view">
                  {detail.events
                    .slice(-80)
                    .map((event) => `#${event.seq} ${event.createdAt} ${event.type} ${JSON.stringify(event.payload)}`)
                    .join("\n")}
                </pre>
              </details>
              <div className="muted tiny">api base: {api.baseUrl} · cwd: {cwd}</div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function InboxView({
  batches,
  todo,
  selectedBatchId,
  onSelect,
  onRefresh,
  onAddTodo,
  onRemoveTodo,
  onStartBatch,
}: {
  batches: BatchDto[];
  todo: TodoItemDto[];
  selectedBatchId: string | null;
  onSelect: (id: string) => void;
  onRefresh: () => void;
  onAddTodo: (input: { goal: string; taskType?: string | null; pathsHint?: string; dependsOn?: string }) => Promise<void>;
  onRemoveTodo: (id: string) => Promise<void>;
  onStartBatch: (input: {
    budgetMinutes: number;
    concurrency: 1 | 2;
    allowProtected?: string;
    allowNetwork: boolean;
    allowCommands?: string;
    worker?: "native" | "codex" | "claude" | "pi" | "default";
  }) => Promise<void>;
}) {
  const selected = batches.find((batch) => batch.id === selectedBatchId) ?? batches[0] ?? null;
  const [todoGoal, setTodoGoal] = useState("");
  const [todoType, setTodoType] = useState("");
  const [todoPaths, setTodoPaths] = useState("");
  const [todoDeps, setTodoDeps] = useState("");
  const [todoBusy, setTodoBusy] = useState(false);
  const [batchBudget, setBatchBudget] = useState("30");
  const [batchConcurrency, setBatchConcurrency] = useState<"1" | "2">("1");
  const [batchProtected, setBatchProtected] = useState("");
  const [batchNetwork, setBatchNetwork] = useState(false);
  const [batchCommands, setBatchCommands] = useState("");
  const [batchWorker, setBatchWorker] = useState<"default" | "native" | "codex" | "claude" | "pi">("default");
  const [batchBusy, setBatchBusy] = useState(false);
  const addTodo = async () => {
    const goal = todoGoal.trim();
    if (!goal || todoBusy) return;
    setTodoBusy(true);
    try {
      await onAddTodo({
        goal,
        taskType: todoType || null,
        pathsHint: todoPaths,
        dependsOn: todoDeps,
      });
      setTodoGoal("");
      setTodoPaths("");
      setTodoDeps("");
    } finally {
      setTodoBusy(false);
    }
  };
  const startBatch = async () => {
    if (batchBusy) return;
    setBatchBusy(true);
    try {
      await onStartBatch({
        budgetMinutes: Number(batchBudget) || 30,
        concurrency: batchConcurrency === "2" ? 2 : 1,
        ...(batchProtected.trim() ? { allowProtected: batchProtected.trim() } : {}),
        allowNetwork: batchNetwork,
        ...(batchCommands.trim() ? { allowCommands: batchCommands.trim() } : {}),
        worker: batchWorker,
      });
    } finally {
      setBatchBusy(false);
    }
  };
  return (
    <div className="view-page">
      <div className="view-header">
        <div>
          <div className="view-title">Inbox & Batch</div>
          <div className="view-subtitle">任务收件箱与无人值守批量车队报告</div>
        </div>
        <button className="btn ghost" onClick={onRefresh}>
          <Icon name="refresh" size={14} /> 刷新
        </button>
      </div>
      <div className="inbox-grid">
        <div className="panel-card">
          <div className="panel-card-title">
            <Icon name="inbox" size={15} /> 任务收件箱
            <span className="count-badge">{todo.length}</span>
          </div>
          <div className="inbox-form">
            <input
              className="text-input compact"
              placeholder='新任务目标，例如：修复登录测试'
              value={todoGoal}
              onChange={(event) => setTodoGoal(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void addTodo();
              }}
            />
            <div className="inbox-form-row">
              <select className="select compact" value={todoType} onChange={(event) => setTodoType(event.target.value)}>
                <option value="">类型（可选）</option>
                {["bugfix", "feature", "refactor", "tests", "docs", "chore"].map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </select>
              <input
                className="text-input compact"
                placeholder="pathsHint（逗号分隔）"
                value={todoPaths}
                onChange={(event) => setTodoPaths(event.target.value)}
              />
            </div>
            <div className="inbox-form-row">
              <input
                className="text-input compact"
                placeholder="依赖条目 id（逗号分隔，可选）"
                value={todoDeps}
                onChange={(event) => setTodoDeps(event.target.value)}
              />
              <button className="btn primary small" disabled={!todoGoal.trim() || todoBusy} onClick={() => void addTodo()}>
                <Icon name="plus" size={13} /> 添加任务
              </button>
            </div>
          </div>
          {todo.length === 0 ? (
            <div className="empty-inline">{"收件箱为空。用 yf todo add \"<目标>\" 添加任务。"}</div>
          ) : (
            <div className="todo-list">
              {todo.map((item) => (
                <div key={item.id} className="todo-row">
                  <div className="todo-top">
                    <span className={`pill ${statusClass(item.state)}`}>{item.state}</span>
                    <span className="pill subtle">{item.taskType ?? "-"}</span>
                    <span className="muted mono">{item.id.slice(0, 16)}</span>
                    {item.state === "queued" ? (
                      <button
                        className="btn ghost small row-action"
                        title="移除 queued 条目"
                        onClick={() => void onRemoveTodo(item.id)}
                      >
                        <Icon name="x" size={12} />
                      </button>
                    ) : null}
                  </div>
                  <div className="todo-goal">{item.goal}</div>
                  {item.reason ? <div className="todo-reason">{item.reason}</div> : null}
                  <div className="todo-paths">
                    {item.pathsHint.length > 0 ? item.pathsHint.join(", ") : "-"}
                    {item.dependsOn.length > 0 ? ` · 依赖 ${item.dependsOn.join(", ")}` : ""}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="panel-card batch-panel">
          <div className="panel-card-title">
            <Icon name="runs" size={15} /> 批量批次
            <span className="count-badge">{batches.length}</span>
          </div>
          <div className="inbox-form batch-form">
            <div className="inbox-form-row">
              <label className="inline-field">
                预算(min)
                <input
                  className="text-input compact narrow"
                  value={batchBudget}
                  onChange={(event) => setBatchBudget(event.target.value)}
                />
              </label>
              <label className="inline-field">
                并发
                <select
                  className="select compact"
                  value={batchConcurrency}
                  onChange={(event) => setBatchConcurrency(event.target.value === "2" ? "2" : "1")}
                >
                  <option value="1">1</option>
                  <option value="2">2（pathsHint 不重叠时）</option>
                </select>
              </label>
              <label className="inline-field">
                Worker
                <select
                  className="select compact"
                  value={batchWorker}
                  onChange={(event) => setBatchWorker(event.target.value as "default" | "native" | "codex" | "claude" | "pi")}
                >
                  <option value="default">默认</option>
                  <option value="native">native</option>
                  <option value="codex">codex</option>
                  <option value="claude">claude</option>
                  <option value="pi">pi</option>
                </select>
              </label>
            </div>
            <div className="inbox-form-row">
              <input
                className="text-input compact"
                placeholder="--allow-protected（逗号分隔 glob）"
                value={batchProtected}
                onChange={(event) => setBatchProtected(event.target.value)}
              />
              <input
                className="text-input compact"
                placeholder="--allow-commands（逗号分隔命令类）"
                value={batchCommands}
                onChange={(event) => setBatchCommands(event.target.value)}
              />
            </div>
            <div className="inbox-form-row">
              <label className="checkbox-label">
                <input type="checkbox" checked={batchNetwork} onChange={(event) => setBatchNetwork(event.target.checked)} />
                允许任务声明网络（--allow-network）
              </label>
              <button className="btn primary small" disabled={batchBusy || !todo.some((item) => item.state === "queued")} onClick={() => void startBatch()}>
                {batchBusy ? <span className="spinner small" /> : <Icon name="bolt" size={13} />} 启动批量车队
              </button>
            </div>
          </div>
          <div className="batch-layout">
            <div className="batch-list">
              {batches.length === 0 ? (
                <div className="empty-inline">还没有 BatchReport。用 `yf inbox start` 启动批量车队。</div>
              ) : (
                batches.map((batch) => (
                  <button
                    key={batch.id}
                    className={`run-row ${selected?.id === batch.id ? "active" : ""}`}
                    onClick={() => onSelect(batch.id)}
                  >
                    <div className="run-row-top">
                      <span className={`pill ${statusClass(batch.status)}`}>{batch.status}</span>
                      <span className="muted mono">{batch.id.slice(0, 14)}</span>
                    </div>
                    <div className="run-meta">
                      <span>{batch.budgetMinutes} min</span>
                      <span>并发 {batch.concurrency}</span>
                      {batch.report ? (
                        <span>
                          merged {batch.report.totals.merged} / needs_you {batch.report.totals.needsYou}
                        </span>
                      ) : null}
                    </div>
                  </button>
                ))
              )}
            </div>
            <div className="batch-detail">
              {!selected ? (
                <div className="empty-inline">选择一个批次查看 BatchReport。</div>
              ) : !selected.report ? (
                <div className="empty-inline">该批次还没有报告。</div>
              ) : (
                <div className="report-view">
                  <div className="report-head">
                    <span className={`pill ${statusClass(selected.report.status)}`}>{selected.report.status}</span>
                    <span className="mono">{selected.id}</span>
                    <span className="muted">
                      active {(selected.report.budget.activeMs / 1000).toFixed(1)}s · humanWait{" "}
                      {(selected.report.budget.humanWaitMs / 1000).toFixed(1)}s
                    </span>
                  </div>
                  <div className="report-totals">
                    <div>
                      <span className="label">merged</span>
                      <strong>{selected.report.totals.merged}</strong>
                    </div>
                    <div>
                      <span className="label">needs_you</span>
                      <strong>{selected.report.totals.needsYou}</strong>
                    </div>
                    <div>
                      <span className="label">blocked</span>
                      <strong>{selected.report.totals.blocked}</strong>
                    </div>
                    <div>
                      <span className="label">failed</span>
                      <strong>{selected.report.totals.failed}</strong>
                    </div>
                    <div>
                      <span className="label">tokens</span>
                      <strong>
                        {selected.report.totals.tokensIn}/{selected.report.totals.tokensOut}
                      </strong>
                    </div>
                  </div>
                  {selected.report.items.map((item) => (
                    <div key={item.itemId} className="report-item">
                      <div className="report-item-top">
                        <span className={`pill ${statusClass(item.state)}`}>{item.state}</span>
                        <span className="mono">{item.itemId.slice(0, 16)}</span>
                        {item.verdict ? <span className="pill subtle">{item.verdict}</span> : null}
                        <span className="muted tiny">
                          active {(item.activeMs / 1000).toFixed(1)}s · tokens {item.tokens?.input ?? 0}/
                          {item.tokens?.output ?? 0}
                        </span>
                      </div>
                      <div className="todo-goal">{item.goal}</div>
                      {item.reason ? <div className="todo-reason">{item.reason}</div> : null}
                    </div>
                  ))}
                  <div className="report-integration">
                    集成分支：{selected.report.integration.branch ?? "-"} · 集成测试：
                    {selected.report.integration.integrationTestStatus ?? "skipped"}
                    {selected.report.integration.integrationTest
                      ? ` (exit ${selected.report.integration.integrationTest.exitCode ?? "null"}, ${selected.report.integration.integrationTest.durationMs}ms)`
                      : ""}
                  </div>
                  {selected.report.notes.length > 0 ? (
                    <ul className="report-notes">
                      {selected.report.notes.map((note, index) => (
                        <li key={index}>{note}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

interface ConvoyPlanPayloadUi {
  goal?: string;
  draft?: {
    summary?: string;
    tasks?: Array<{
      taskId?: string;
      title?: string;
      goal?: string;
      taskType?: string;
      brief?: string;
      allowedPaths?: string[];
      mustNotEdit?: string[];
      verificationCommands?: string[];
    }>;
  };
  contract?: {
    id?: string;
    taskId?: string;
    title?: string;
    scope?: { allowedPaths?: string[]; mustNotEdit?: string[] };
    verification?: {
      commands?: string[];
      level?: string;
      repro?: { argv?: string[]; baseline?: { exitCode?: number | null; attempts?: number } };
      reproDegraded?: { reason?: string };
      gates?: { id?: string; independenceTier?: string; specs?: Array<{ id: string; visibility: string }> };
      gateDegraded?: { reason?: string };
    };
    permissions?: { allowProtectedPaths?: string[]; network?: string; allowedCommands?: string[] };
    worker?: { kind?: string };
  };
  cardText?: string;
}

interface ConvoyResultPayloadUi {
  attemptId?: string;
  taskId?: string;
  verdict?: string;
  evidence?: EvidenceDto;
  contract?: { taskId?: string; title?: string };
}

function ConvoyActivityView({ activity }: { activity: ConvoyActivity }) {
  if (activity.kind === "text") {
    return (
      <div className={`msg ${activity.role === "driver" ? "convoy-driver" : "assistant"}`}>
        <div className="avatar convoy-role">{activity.role === "driver" ? "D" : "W"}</div>
        <div className="assistant-body">
          <div className="assistant-name">{activity.role === "driver" ? "Driver" : "Worker"}</div>
          <div className="assistant-text">{activity.text}</div>
        </div>
      </div>
    );
  }
  if (activity.kind === "tool") {
    return (
      <div className={`tool-card ${activity.status === "running" ? "running" : ""} ${activity.status === "error" ? "tool-error" : ""}`}>
        <div className="tool-head">
          {activity.status === "running" ? (
            <span className="spinner small" />
          ) : (
            <span className={`tool-status ${activity.status === "error" ? "bad" : "ok"}`}>
              <Icon name={activity.status === "error" ? "x" : "check"} size={12} />
            </span>
          )}
          <span className="pill subtle">{activity.role}</span>
          <span className="tool-name">{activity.name}</span>
          {activity.summary ? <code className="tool-arg">{activity.summary}</code> : null}
          {activity.durationMs !== undefined ? <span className="tool-duration">{activity.durationMs}ms</span> : null}
        </div>
        {activity.status === "error" && activity.preview ? <pre className="tool-preview">{activity.preview.slice(0, 500)}</pre> : null}
      </div>
    );
  }
  return (
    <div className={`notice notice-${activity.level ?? "info"}`}>
      <pre>{activity.text}</pre>
    </div>
  );
}

function ConvoyView({
  convoy,
  onStart,
  onInteract,
  onInterrupt,
  onOpenRun,
}: {
  convoy: UiConvoy | null;
  onStart: () => void;
  onInteract: (value: Record<string, unknown>) => Promise<void>;
  onInterrupt: () => void;
  onOpenRun: (runId: string) => void;
}) {
  const [planReason, setPlanReason] = useState("");
  const [reworkReason, setReworkReason] = useState("");
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement | null>(null);
  const pendingId = convoy?.pending?.interactionId;
  useEffect(() => {
    setPlanReason("");
    setReworkReason("");
    setAnswer("");
  }, [pendingId]);
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [convoy?.activities.length, pendingId]);

  const submit = async (value: Record<string, unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await onInteract(value);
    } finally {
      setBusy(false);
    }
  };

  const pending = convoy?.pending;
  const planPayload = (pending?.kind === "plan" ? pending.payload : {}) as ConvoyPlanPayloadUi;
  const resultPayload = (pending?.kind === "result" ? pending.payload : {}) as ConvoyResultPayloadUi;
  const questionPayload = (pending?.kind === "question" ? pending.payload : {}) as { question?: string; options?: string[] };
  const approvalPayload =
    pending?.kind === "approval"
      ? ({
          requestId: pending.interactionId,
          request: pending.payload as unknown as PendingApprovalDto["request"],
        } satisfies PendingApprovalDto)
      : null;
  const contract = planPayload.contract;
  const task = planPayload.draft?.tasks?.[0];
  const verificationLevel = contract?.verification?.level ?? "L0";
  const pseudoAttempt: AttemptDetailDto | null = resultPayload.evidence
    ? {
        id: resultPayload.attemptId ?? "attempt",
        taskId: resultPayload.taskId ?? resultPayload.contract?.taskId ?? "T1",
        workerKind: "native",
        status: resultPayload.verdict ?? "unknown",
        branch: null,
        worktreePath: null,
        evidence: resultPayload.evidence,
        diff: null,
        attestation: null,
        attestationMarkdown: null,
      }
    : null;

  return (
    <div className="view-page convoy-page">
      <div className="view-header">
        <div>
          <div className="view-title">Convoy 车队</div>
          <div className="view-subtitle">Driver 只读规划 → 用户确认 PlanCard → Worker 隔离执行 → 验证证据 → ResultCard 决策</div>
        </div>
        <button className="btn primary" onClick={onStart}>
          <Icon name="plus" size={15} /> 启动 Convoy
        </button>
      </div>

      {!convoy ? (
        <div className="convoy-empty">
          <div className="empty-chat-icon">
            <Icon name="bolt" size={26} />
          </div>
          <h2>启动一次有证据的交付</h2>
          <p>输入目标后，Driver 会规划并提交任务合同；你确认后 Worker 在隔离 worktree 执行并返回验证证据，最后你决定合并、打回或放弃。</p>
          <button className="btn primary large" onClick={onStart}>
            <Icon name="bolt" size={16} /> 启动 Convoy
          </button>
        </div>
      ) : (
        <div className="convoy-layout">
          <div className="convoy-main">
            <div className="convoy-run-header">
              <div>
                <div className="detail-title">{convoy.goal}</div>
                <div className="detail-meta">
                  <span className={`pill ${convoy.status === "finished" ? "ok" : convoy.status === "failed" ? "bad" : convoy.status === "waiting" ? "warn" : "violet"}`}>
                    {convoy.status === "waiting" ? "等待你的决策" : convoy.status === "running" ? "运行中" : convoy.status === "finished" ? "已结束" : "失败"}
                  </span>
                  <span className="mono">{convoy.runId}</span>
                </div>
              </div>
              {convoy.status === "running" || convoy.status === "waiting" ? (
                <button className="btn danger small" onClick={onInterrupt}>
                  <Icon name="stop" size={12} /> 中断
                </button>
              ) : null}
            </div>
            <div className="convoy-feed">
              {convoy.activities.length === 0 ? (
                <div className="empty-inline">{convoy.status === "waiting" ? "等待你的下一步决定…" : "Driver 正在调研仓库并规划任务…"}</div>
              ) : (
                convoy.activities.map((activity) => <ConvoyActivityView key={activity.id} activity={activity} />)
              )}
              <div ref={endRef} />
            </div>
          </div>

          <div className="convoy-side">
            {pending?.kind === "plan" ? (
              <div className="convoy-card">
                <div className="convoy-card-head">
                  <span className="pill violet">PlanCard</span>
                  <span className="mono">{contract?.id ?? ""}</span>
                </div>
                <div className="convoy-card-title">{task?.title ?? contract?.title ?? "任务计划"}</div>
                <div className="convoy-kv">
                  <div>
                    <span className="label">Worker</span>
                    <strong>{contract?.worker?.kind ?? "-"}</strong>
                  </div>
                  <div>
                    <span className="label">验证档位</span>
                    <strong>{verificationLevel}</strong>
                  </div>
                </div>
                <div className="convoy-field">
                  <span className="label">允许路径</span>
                  <div className="chip-row">
                    {(contract?.scope?.allowedPaths ?? task?.allowedPaths ?? []).map((item) => (
                      <span key={item} className="pill subtle">
                        {item}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="convoy-field">
                  <span className="label">禁止修改</span>
                  <div className="chip-row">
                    {(contract?.scope?.mustNotEdit ?? task?.mustNotEdit ?? []).map((item) => (
                      <span key={item} className="pill warn">
                        {item}
                      </span>
                    ))}
                  </div>
                </div>
                {contract?.permissions ? (
                  <div className="convoy-field">
                    <span className="label">权限信封</span>
                    <div className="convoy-field-value">
                      受保护路径：{contract.permissions.allowProtectedPaths?.join(", ") || "无"} · 网络：{contract.permissions.network ?? "off"} · 免审批命令：
                      {contract.permissions.allowedCommands?.join(", ") || "无"}
                    </div>
                  </div>
                ) : null}
                {contract?.verification?.repro ? (
                  <div className="convoy-field">
                    <span className="label">L1 repro</span>
                    <div className="convoy-field-value mono">{contract.verification.repro.argv?.join(" ")}</div>
                  </div>
                ) : null}
                {contract?.verification?.gates ? (
                  <div className="convoy-field">
                    <span className="label">L2 门禁</span>
                    <div className="convoy-field-value">
                      {contract.verification.gates.id} · {contract.verification.gates.specs?.length ?? 0} 条 · 独立性 {contract.verification.gates.independenceTier}
                    </div>
                  </div>
                ) : null}
                <div className="convoy-field">
                  <span className="label">验证命令</span>
                  <div className="convoy-field-value">{contract?.verification?.commands?.join(", ") || "（无）"}</div>
                </div>
                <div className="convoy-brief">{task?.brief ?? contract?.scope?.allowedPaths?.join(", ")}</div>
                <textarea
                  className="mini-textarea"
                  placeholder="拒绝原因（可选，拒绝时发送给 Driver）"
                  value={planReason}
                  onChange={(event) => setPlanReason(event.target.value)}
                />
                <div className="convoy-actions">
                  <button
                    className="btn primary"
                    disabled={busy}
                    onClick={() => void submit({ approved: true })}
                  >
                    <Icon name="check" size={14} /> 批准并派发
                  </button>
                  <button
                    className="btn danger"
                    disabled={busy}
                    onClick={() => void submit({ approved: false, reason: planReason.trim() || "用户拒绝计划" })}
                  >
                    <Icon name="x" size={14} /> 拒绝
                  </button>
                </div>
              </div>
            ) : null}

            {pending?.kind === "result" && pseudoAttempt ? (
              <div className="convoy-card">
                <div className="convoy-card-head">
                  <span className={`pill ${statusClass(resultPayload.verdict ?? "")}`}>ResultCard · {resultPayload.verdict}</span>
                  <span className="mono">{resultPayload.attemptId}</span>
                </div>
                <div className="result-evidence-wrap">
                  <EvidenceView attempt={pseudoAttempt} />
                </div>
                {resultPayload.verdict === "verified" || resultPayload.verdict === "needs_review" ? (
                  <div className="convoy-actions">
                    {resultPayload.verdict === "verified" ? (
                      <button className="btn primary" disabled={busy} onClick={() => void submit({ action: "merge" })}>
                        <Icon name="check" size={14} /> 合并到集成分支
                      </button>
                    ) : (
                      <button
                        className="btn primary"
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm("该结果未通过自动验证（needs_review）。仍要人工确认合并吗？")) {
                            void submit({ action: "merge_override", reason: "工作台人工确认合并 needs_review 结果" });
                          }
                        }}
                      >
                        人工确认合并
                      </button>
                    )}
                    <button className="btn" disabled={busy} onClick={() => void submit({ action: "save" })}>
                      保存退出
                    </button>
                  </div>
                ) : null}
                <textarea
                  className="mini-textarea"
                  placeholder="打回原因（给 Driver / Worker 的反馈）"
                  value={reworkReason}
                  onChange={(event) => setReworkReason(event.target.value)}
                />
                <div className="convoy-actions">
                  <button
                    className="btn"
                    disabled={busy}
                    onClick={() => void submit({ action: "rework", reason: reworkReason.trim() || "请根据证据重做" })}
                  >
                    打回并重做
                  </button>
                  <button className="btn danger" disabled={busy} onClick={() => void submit({ action: "abandon" })}>
                    放弃
                  </button>
                </div>
              </div>
            ) : null}

            {pending?.kind === "question" ? (
              <div className="convoy-card">
                <div className="convoy-card-head">
                  <span className="pill warn">需要你的回答</span>
                </div>
                <div className="convoy-card-title">{questionPayload.question}</div>
                {questionPayload.options?.length ? (
                  <div className="chip-row">
                    {questionPayload.options.map((option) => (
                      <button key={option} className="pill subtle clickable" onClick={() => setAnswer(option)}>
                        {option}
                      </button>
                    ))}
                  </div>
                ) : null}
                <textarea className="mini-textarea" placeholder="输入回答…" value={answer} onChange={(event) => setAnswer(event.target.value)} />
                <div className="convoy-actions">
                  <button className="btn primary" disabled={busy || !answer.trim()} onClick={() => void submit({ answer: answer.trim() })}>
                    提交回答
                  </button>
                </div>
              </div>
            ) : null}

            {pending?.kind === "approval" && approvalPayload ? (
              <ApprovalCard
                approval={approvalPayload}
                onDecision={(decision) => void submit({ decision })}
              />
            ) : null}

            {!pending && convoy.status === "finished" ? (
              <div className="convoy-card">
                <div className="convoy-card-head">
                  <span className="pill ok">Run 已结束</span>
                </div>
                <div className="convoy-card-title">
                  status={convoy.result?.status ?? "-"} · phase={convoy.result?.phase ?? "-"} · exit={convoy.result?.exitCode ?? "-"}
                </div>
                <div className="convoy-actions">
                  <button className="btn primary" onClick={() => onOpenRun(convoy.runId)}>
                    查看 Run 详情与证据
                  </button>
                </div>
              </div>
            ) : null}
            {!pending && convoy.status === "failed" ? (
              <div className="convoy-card">
                <div className="convoy-card-head">
                  <span className="pill bad">Run 启动/运行失败</span>
                </div>
                <div className="banner error">{convoy.error}</div>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

export function App() {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const api = useMemo(
    () => new WorkbenchApi(params.get("api") ?? "http://127.0.0.1:8787", params.get("token") ?? ""),
    [params],
  );
  const initialProject = params.get("project") ?? "";
  const [view, setView] = useState<View>("chat");
  const [connected, setConnected] = useState(false);
  const [project, setProject] = useState<ProjectInfo | null>(null);
  const [projectInput, setProjectInput] = useState(initialProject);
  const [showOpen, setShowOpen] = useState(initialProject.length === 0);
  const [booting, setBooting] = useState(initialProject.length > 0);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = activeId;
  const projectRef = useRef<ProjectInfo | null>(null);
  projectRef.current = project;
  const [chat, setChat] = useState<UiChat | null>(null);
  const [input, setInput] = useState("");
  const [runs, setRuns] = useState<RunSummaryDto[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [runDetail, setRunDetail] = useState<RunDetailDto | null>(null);
  const [loadingRun, setLoadingRun] = useState(false);
  const [inbox, setInbox] = useState<BatchDto[]>([]);
  const [todo, setTodo] = useState<TodoItemDto[]>([]);
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);
  const [convoy, setConvoy] = useState<UiConvoy | null>(null);
  const convoyRef = useRef<UiConvoy | null>(null);
  convoyRef.current = convoy;
  const [convoyModalOpen, setConvoyModalOpen] = useState(false);
  const [convoyGoal, setConvoyGoal] = useState("");
  const [convoyWorker, setConvoyWorker] = useState<"default" | "native" | "codex" | "claude" | "pi">("default");
  const [convoyModel, setConvoyModel] = useState("");
  const [convoySubmitting, setConvoySubmitting] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [policyCommands, setPolicyCommands] = useState<string[]>([]);
  const [policyInput, setPolicyInput] = useState("");
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const showToast = useCallback((text: string, kind: "info" | "error" = "info") => {
    setToast({ kind, text });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const applySnapshot = useCallback((snapshot: ChatSnapshotDto) => {
    activeIdRef.current = snapshot.sessionId;
    setActiveId(snapshot.sessionId);
    setChat(createUiChat(snapshot));
  }, []);

  const refreshSessions = useCallback(
    async (cwdOverride?: string) => {
      const cwd = cwdOverride ?? projectRef.current?.cwd;
      if (!cwd) return;
      try {
        setSessions(await api.sessions(cwd));
      } catch {
        // session list refresh is non-fatal
      }
    },
    [api],
  );

  const startNewChat = useCallback(
    async (cwdArg?: string) => {
      const cwd = cwdArg ?? projectRef.current?.cwd;
      if (!cwd) return;
      const snapshot = await api.startChat({ cwd });
      applySnapshot(snapshot);
      setView("chat");
      await refreshSessions(cwd);
    },
    [api, applySnapshot, refreshSessions],
  );

  const switchSession = useCallback(
    async (sessionId: string) => {
      const cwd = projectRef.current?.cwd;
      if (!cwd) return;
      try {
        const snapshot = await api.startChat({ cwd, sessionId });
        applySnapshot(snapshot);
        setView("chat");
      } catch (err) {
        showToast(errorText(err), "error");
      }
    },
    [api, applySnapshot, showToast],
  );

  const loadProject = useCallback(
    async (cwdInput: string) => {
      setError(null);
      setBooting(true);
      try {
        const info = await api.open(cwdInput.trim());
        setProject(info);
        setProjectInput(info.cwd);
        setShowOpen(false);
        const list = await api.sessions(info.cwd);
        setSessions(list);
        if (list[0]) {
          const snapshot = await api.startChat({ cwd: info.cwd, sessionId: list[0].id });
          applySnapshot(snapshot);
        } else {
          const snapshot = await api.startChat({ cwd: info.cwd });
          applySnapshot(snapshot);
          await refreshSessions(info.cwd);
        }
        try {
          const activeRuns = await api.activeConvoys(info.cwd);
          const activeRun = activeRuns.find((run) => run.status === "running" || run.status === "waiting");
          if (activeRun) setConvoy(createUiConvoy(activeRun));
        } catch {
          // active convoy restore is best effort
        }
        setView("chat");
      } catch (err) {
        setError(errorText(err));
      } finally {
        setBooting(false);
      }
    },
    [api, applySnapshot, refreshSessions],
  );

  useEffect(() => {
    if (initialProject) void loadProject(initialProject);
    // boot only once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshRuns = useCallback(
    async (selectFirst = false) => {
      const cwd = projectRef.current?.cwd;
      if (!cwd) return;
      try {
        const list = await api.runs(cwd);
        setRuns(list);
        if (selectFirst && list[0]) setSelectedRunId((previous) => previous ?? list[0]!.id);
      } catch (err) {
        showToast(errorText(err), "error");
      }
    },
    [api, showToast],
  );

  const loadRunDetail = useCallback(
    async (runId: string) => {
      setSelectedRunId(runId);
      setLoadingRun(true);
      try {
        setRunDetail(await api.runDetail(runId));
      } catch (err) {
        showToast(errorText(err), "error");
        setRunDetail(null);
      } finally {
        setLoadingRun(false);
      }
    },
    [api, showToast],
  );

  const refreshInbox = useCallback(async () => {
    const cwd = projectRef.current?.cwd;
    if (!cwd) return;
    try {
      const [batches, items] = await Promise.all([api.inbox(cwd), api.todo()]);
      setInbox(batches);
      setTodo(items);
      if (batches[0]) setSelectedBatchId((previous) => previous ?? batches[0]!.id);
    } catch (err) {
      showToast(errorText(err), "error");
    }
  }, [api, showToast]);

  useEffect(() => {
    if (view === "runs") {
      void refreshRuns(true);
    } else if (view === "inbox") {
      void refreshInbox();
    }
  }, [view, refreshRuns, refreshInbox]);

  // SSE stream: route events to the active session.
  useEffect(() => {
    return api.connectEvents((message) => {
      if (message.scope === "session") {
        if (message.sessionId !== activeIdRef.current) return;
        const event = message.event;
        if (event.type === "transcript_reset") {
          const id = activeIdRef.current;
          if (id) {
            void api
              .getChat(id)
              .then((snapshot) => applySnapshot(snapshot))
              .catch(() => undefined);
          }
          return;
        }
        if (event.type === "state") {
          const next = event.state as ChatStateDto;
          if (next.sessionId !== activeIdRef.current) {
            activeIdRef.current = next.sessionId;
            setActiveId(next.sessionId);
          }
        }
        setChat((previous) => (previous ? reduceChatEvent(previous, event) : previous));
        if (event.type === "turn_finished") {
          void refreshSessions();
          if (view === "runs") void refreshRuns();
        }
      } else if (message.scope === "convoy") {
        setConvoy((previous) =>
          previous && previous.runId === message.runId ? reduceConvoyEvent(previous, message.event) : previous,
        );
        if (message.event.type === "finished" || message.event.type === "failed") {
          void refreshRuns();
          void refreshSessions();
        }
      } else if (message.scope === "inbox") {
        if (message.event.type === "batch_finished") {
          showToast("批量批次已完成，报告已刷新");
          void refreshInbox();
        } else if (message.event.type === "batch_failed") {
          showToast((message.event.error as string) ?? "批量批次失败", "error");
        }
      }
    }, setConnected);
  }, [api, applySnapshot, refreshInbox, refreshRuns, refreshSessions, showToast, view]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [chat?.entries.length, chat?.liveAssistant, chat?.pendingApproval]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(180, Math.max(24, textarea.scrollHeight))}px`;
  }, [input]);

  const pushLocalNotice = useCallback((text: string, level: "info" | "warn" | "error" = "error") => {
    setChat((previous) => (previous ? reduceChatEvent(previous, { type: "notice", level, text }) : previous));
  }, []);

  const decideApproval = useCallback(
    async (decision: "allow_once" | "allow_session" | "deny") => {
      const current = chat;
      const id = activeIdRef.current;
      if (!current?.pendingApproval || !id) return;
      try {
        await api.approve(id, current.pendingApproval.requestId, decision);
      } catch (err) {
        pushLocalNotice(errorText(err));
      }
    },
    [api, chat, pushLocalNotice],
  );

  // Keyboard shortcuts for pending approval (when not typing in composer).
  useEffect(() => {
    if (!chat?.pendingApproval) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.tagName === "SELECT")) return;
      const key = event.key.toLowerCase();
      if (!["a", "s", "d"].includes(key)) return;
      const mapped = approvalKeyDecision(key, chat.pendingApproval!.request);
      if (mapped.notice) showToast(mapped.notice, "info");
      if (mapped.decision) void decideApproval(mapped.decision);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [chat?.pendingApproval, decideApproval, showToast]);

  const handleSlash = useCallback(
    async (text: string) => {
      if (!project) return;
      const [command, ...rest] = text.trim().split(/\s+/);
      const arg = rest.join(" ").trim();
      if (command === "/new" || command === "/clear") {
        await startNewChat(project.cwd);
        return;
      }
      if (command === "/runs") {
        setView("runs");
        await refreshRuns(true);
        return;
      }
      if (command === "/todo" || command === "/inbox") {
        setView("inbox");
        await refreshInbox();
        return;
      }
      if (command === "/resume") {
        if (!arg) {
          pushLocalNotice("用法：/resume <sessionId|last>", "warn");
          return;
        }
        const target =
          arg === "last" ? (sessions.find((session) => session.id !== activeId)?.id ?? sessions[0]?.id) : arg;
        if (!target) {
          pushLocalNotice("没有可恢复的会话", "warn");
          return;
        }
        await switchSession(target);
        return;
      }
      if (command === "/exit") {
        showToast("桌面端直接关闭窗口即可退出。");
        return;
      }
      if (!activeId) return;
      try {
        if (command === "/attest" && arg) {
          const result = await api.attestation(arg);
          pushLocalNotice(result.markdown, "info");
          return;
        }
        const result = await api.slash(activeId, text);
        if (!result.handled) {
          pushLocalNotice(`未知命令：${command}（/help 查看帮助）`, "warn");
        }
        if (command === "/model" && arg) {
          setChat((previous) =>
            previous ? { ...previous, state: { ...previous.state, model: arg } } : previous,
          );
        }
      } catch (err) {
        pushLocalNotice(errorText(err));
      }
    },
    [
      activeId,
      api,
      project,
      pushLocalNotice,
      refreshInbox,
      refreshRuns,
      sessions,
      showToast,
      startNewChat,
      switchSession,
    ],
  );

  const handleSend = useCallback(async () => {
    const text = input.trim();
    if (!text || !project) return;
    setInput("");
    if (text.startsWith("/")) {
      await handleSlash(text);
      return;
    }
    try {
      let id = activeId;
      if (!id) {
        const snapshot = await api.startChat({ cwd: project.cwd });
        applySnapshot(snapshot);
        id = snapshot.sessionId;
      }
      await api.send(id, text);
    } catch (err) {
      pushLocalNotice(errorText(err));
    }
  }, [activeId, api, applySnapshot, handleSlash, input, project, pushLocalNotice]);

  const handleComposerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
        event.preventDefault();
        void handleSend();
      }
    },
    [handleSend],
  );

  const changeModel = useCallback(
    async (model: string) => {
      const id = activeId;
      if (!id) return;
      try {
        const result = await api.setModel(id, model);
        setChat((previous) => (previous ? { ...previous, state: result.state } : previous));
      } catch (err) {
        showToast(errorText(err), "error");
      }
    },
    [activeId, api, showToast],
  );

  const stopTurn = useCallback(async () => {
    const id = activeIdRef.current;
    if (!id) return;
    try {
      await api.interrupt(id);
    } catch (err) {
      showToast(errorText(err), "error");
    }
  }, [api, showToast]);

  const startConvoy = useCallback(async () => {
    const cwd = projectRef.current?.cwd;
    const goal = convoyGoal.trim();
    if (!cwd || !goal || convoySubmitting) return;
    setConvoySubmitting(true);
    try {
      const run = await api.startConvoy({
        cwd,
        goal,
        ...(convoyWorker !== "default" ? { worker: convoyWorker } : {}),
        ...(convoyModel.trim() ? { model: convoyModel.trim() } : {}),
      });
      setConvoy(createUiConvoy(run));
      setConvoyModalOpen(false);
      setConvoyGoal("");
      setView("convoy");
      setToast({ kind: "info", text: `Convoy 已启动：${run.runId}` });
      // Catch up any interaction/state emitted by the local service between start and SSE subscription state.
      try {
        const latest = await api.getConvoy(run.runId);
        setConvoy((previous) =>
          previous && previous.runId === latest.runId
            ? reduceConvoyEvent(previous, { type: "state", state: latest as unknown as Record<string, unknown> })
            : createUiConvoy(latest),
        );
      } catch {
        // best effort catch-up
      }
    } catch (err) {
      showToast(errorText(err), "error");
    } finally {
      setConvoySubmitting(false);
    }
  }, [api, convoyGoal, convoyModel, convoySubmitting, convoyWorker, showToast]);

  const interactConvoy = useCallback(
    async (value: Record<string, unknown>) => {
      const current = convoyRef.current;
      if (!current?.pending) return;
      try {
        await api.convoyInteract(current.runId, current.pending.interactionId, value);
      } catch (err) {
        showToast(errorText(err), "error");
      }
    },
    [api, showToast],
  );

  const interruptConvoy = useCallback(async () => {
    const current = convoyRef.current;
    if (!current) return;
    try {
      await api.convoyInterrupt(current.runId);
    } catch (err) {
      showToast(errorText(err), "error");
    }
  }, [api, showToast]);

  const openRunDetail = useCallback(
    async (runId: string) => {
      setView("runs");
      await refreshRuns();
      await loadRunDetail(runId);
    },
    [loadRunDetail, refreshRuns],
  );

  const addTodo = useCallback(
    async (input: { goal: string; taskType?: string | null; pathsHint?: string; dependsOn?: string }) => {
      try {
        await api.addTodo(input);
        showToast("已加入收件箱");
        await refreshInbox();
      } catch (err) {
        showToast(errorText(err), "error");
      }
    },
    [api, refreshInbox, showToast],
  );

  const removeTodo = useCallback(
    async (id: string) => {
      try {
        await api.removeTodo(id);
        showToast("已移除收件箱条目");
        await refreshInbox();
      } catch (err) {
        showToast(errorText(err), "error");
      }
    },
    [api, refreshInbox, showToast],
  );

  const startBatch = useCallback(
    async (input: {
      budgetMinutes: number;
      concurrency: 1 | 2;
      allowProtected?: string;
      allowNetwork: boolean;
      allowCommands?: string;
      worker?: "native" | "codex" | "claude" | "pi" | "default";
    }) => {
      const cwd = projectRef.current?.cwd;
      if (!cwd) return;
      try {
        const result = await api.startInbox({ cwd, ...input });
        showToast(`批次已启动：${result.batchId}（完成后自动刷新）`);
        await refreshInbox();
      } catch (err) {
        showToast(errorText(err), "error");
      }
    },
    [api, refreshInbox, showToast],
  );

  const loadPolicy = useCallback(async () => {
    const cwd = projectRef.current?.cwd;
    if (!cwd) return;
    try {
      setPolicyCommands(await api.policy(cwd));
    } catch (err) {
      showToast(errorText(err), "error");
    }
  }, [api, showToast]);

  const allowPolicy = useCallback(async () => {
    const cwd = projectRef.current?.cwd;
    const command = policyInput.trim();
    if (!cwd || !command) return;
    try {
      setPolicyCommands(await api.policyAllow(cwd, command));
      setPolicyInput("");
      showToast("已写入 .yf/policy.yaml");
    } catch (err) {
      showToast(errorText(err), "error");
    }
  }, [api, policyInput, showToast]);

  const revokePolicy = useCallback(
    async (command: string) => {
      const cwd = projectRef.current?.cwd;
      if (!cwd) return;
      try {
        setPolicyCommands(await api.policyRevoke(cwd, command));
        showToast("已从白名单移除");
      } catch (err) {
        showToast(errorText(err), "error");
      }
    },
    [api, showToast],
  );

  const modelOptions = useMemo(() => {
    const values = new Set<string>();
    if (chat?.state.model) values.add(chat.state.model);
    if (project) {
      for (const value of Object.values(project.models)) values.add(value);
    }
    return [...values];
  }, [chat?.state.model, project]);

  const recentTools = useMemo(
    () => (chat ? chat.entries.filter((entry): entry is Extract<UiEntry, { kind: "tool" }> => entry.kind === "tool").slice(-6).reverse() : []),
    [chat],
  );

  const openProjectModal = (
    <div className="modal-overlay" onClick={() => project && setShowOpen(false)}>
      <div className="modal-card" onClick={(event) => event.stopPropagation()}>
        <div className="modal-icon">
          <Icon name="folder" size={24} />
        </div>
        <h2>打开项目</h2>
        <p className="muted">输入本地仓库的绝对路径。工作台会读取 `.yf/project.yaml` 与 `~/.yf` 配置。</p>
        <input
          className="text-input"
          value={projectInput}
          onChange={(event) => setProjectInput(event.target.value)}
          placeholder="例如 C:\Users\you\project 或 D:\YFcode"
          onKeyDown={(event) => {
            if (event.key === "Enter" && projectInput.trim()) void loadProject(projectInput);
          }}
          autoFocus
        />
        {error ? <div className="banner error">{error}</div> : null}
        <div className="modal-actions">
          {project ? (
            <button className="btn ghost" onClick={() => setShowOpen(false)}>
              取消
            </button>
          ) : null}
          <button className="btn primary" disabled={!projectInput.trim() || booting} onClick={() => void loadProject(projectInput)}>
            {booting ? <span className="spinner small" /> : <Icon name="folder" size={14} />} 打开项目
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">
            <Icon name="spark" size={17} />
          </div>
          <div>
            <div className="brand-name">YFcode</div>
            <div className="brand-sub">Agent Workbench</div>
          </div>
        </div>
        <button className="project-pill" onClick={() => setShowOpen(true)} title={project?.cwd ?? "打开项目"}>
          <Icon name="folder" size={14} />
          <span>{project ? project.name : "未打开项目"}</span>
          {project ? <span className="project-path">{shortPath(project.cwd)}</span> : null}
        </button>
        {project?.branch ? (
          <span className="branch-badge">
            <Icon name="bolt" size={12} /> {project.branch}
          </span>
        ) : null}
        <div className="topbar-spacer" />
        {project && chat ? (
          <div className="model-select-wrap">
            <span className="model-label">模型</span>
            <select className="select" value={chat.state.model} onChange={(event) => void changeModel(event.target.value)}>
              {modelOptions.map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {project ? (
          <button className="btn ghost small" onClick={() => void refreshSessions()}>
            <Icon name="refresh" size={13} /> 刷新
          </button>
        ) : null}
        {project ? (
          <button
            className="btn ghost small"
            title="项目设置与命令审批白名单"
            onClick={() => {
              setSettingsOpen(true);
              void loadPolicy();
            }}
          >
            <Icon name="settings" size={14} />
          </button>
        ) : null}
        <div className={`connection ${connected ? "online" : "offline"}`} title={connected ? "本地服务已连接" : "本地服务未连接"}>
          <span className="dot" />
          {connected ? "本地服务" : "连接中"}
        </div>
      </header>

      <div className="workspace">
        <aside className="sidebar">
          <div className="sidebar-section">
            <button className="new-chat-btn" disabled={!project} onClick={() => void startNewChat()}>
              <span className="new-plus">
                <Icon name="plus" size={16} />
              </span>
              新对话
              <span className="new-hint">Ctrl N</span>
            </button>
          </div>
          <nav className="sidebar-nav">
            <button className={`nav-item ${view === "chat" ? "active" : ""}`} onClick={() => setView("chat")}>
              <Icon name="chat" size={15} /> 对话
            </button>
            <button className={`nav-item ${view === "convoy" ? "active" : ""}`} onClick={() => setView("convoy")}>
              <Icon name="bolt" size={15} /> Convoy 车队
              {convoy && (convoy.status === "running" || convoy.status === "waiting") ? <span className="nav-live-dot" /> : null}
            </button>
            <button className={`nav-item ${view === "runs" ? "active" : ""}`} onClick={() => setView("runs")}>
              <Icon name="runs" size={15} /> Runs & 证据
            </button>
            <button className={`nav-item ${view === "inbox" ? "active" : ""}`} onClick={() => setView("inbox")}>
              <Icon name="inbox" size={15} /> 收件箱
            </button>
          </nav>
          <div className="sidebar-label">
            会话 <span>{sessions.length}</span>
          </div>
          <div className="session-list">
            {sessions.length === 0 ? (
              <div className="sidebar-empty">{project ? "还没有历史会话" : "先打开一个项目"}</div>
            ) : (
              sessions.map((session) => (
                <button
                  key={session.id}
                  className={`session-item ${activeId === session.id ? "active" : ""}`}
                  onClick={() => void switchSession(session.id)}
                  title={session.title || session.id}
                >
                  <div className="session-title">{session.title || "（无标题会话）"}</div>
                  <div className="session-meta">
                    <span>{session.model.replace(/^.*\//, "")}</span>
                    <span>{shortTime(session.updatedAt)}</span>
                  </div>
                </button>
              ))
            )}
          </div>
          <div className="sidebar-footer">
            <div className="footer-pill">
              <Icon name="terminal" size={13} /> CLI 命令保留：yf run / inbox / attest
            </div>
          </div>
        </aside>

        <main className="main-area">
          {!project ? (
            <div className="welcome-screen">
              <div className="welcome-icon">
                <Icon name="spark" size={34} />
              </div>
              <h1>YFcode Workbench</h1>
              <p>你的本地优先编码 Agent 工作台。打开一个仓库开始对话，或查看 Convoy 运行、证据与收件箱。</p>
              <button className="btn primary large" onClick={() => setShowOpen(true)}>
                <Icon name="folder" size={16} /> 打开项目
              </button>
              {error ? <div className="banner error">{error}</div> : null}
            </div>
          ) : view === "convoy" ? (
            <ConvoyView
              convoy={convoy}
              onStart={() => setConvoyModalOpen(true)}
              onInteract={interactConvoy}
              onInterrupt={() => void interruptConvoy()}
              onOpenRun={(runId) => void openRunDetail(runId)}
            />
          ) : view === "runs" ? (
            <RunsView
              api={api}
              cwd={project.cwd}
              runs={runs}
              selectedRunId={selectedRunId}
              detail={runDetail}
              loading={loadingRun}
              onRefresh={() => void refreshRuns()}
              onSelect={(id) => void loadRunDetail(id)}
              onCreateConvoy={() => setConvoyModalOpen(true)}
              onAttestation={(attemptId) =>
                void api
                  .attestation(attemptId)
                  .then((result) => {
                    if (selectedRunId) void loadRunDetail(selectedRunId);
                    showToast("已刷新 Attestation 证据");
                    return result;
                  })
                  .catch((err) => showToast(errorText(err), "error"))
              }
            />
          ) : view === "inbox" ? (
            <InboxView
              batches={inbox}
              todo={todo}
              selectedBatchId={selectedBatchId}
              onSelect={setSelectedBatchId}
              onRefresh={() => void refreshInbox()}
              onAddTodo={addTodo}
              onRemoveTodo={removeTodo}
              onStartBatch={startBatch}
            />
          ) : (
            <div className="chat-layout">
              <section className="chat-main">
                <div className="chat-header">
                  <div>
                    <div className="chat-title">{chat?.state.title || "新对话"}</div>
                    <div className="chat-subtitle">
                      <span>Solo Agent</span>
                      <span className="dot-sep">·</span>
                      <span>{project.name}</span>
                      {chat ? (
                        <>
                          <span className="dot-sep">·</span>
                          <span>{chat.state.model}</span>
                        </>
                      ) : null}
                    </div>
                  </div>
                  <div className="chat-header-actions">
                    {chat?.state.running ? (
                      <button className="btn danger small" onClick={() => void stopTurn()}>
                        <Icon name="stop" size={12} /> 停止
                      </button>
                    ) : null}
                    <button className="btn ghost small" onClick={() => void startNewChat()}>
                      <Icon name="plus" size={13} /> 新对话
                    </button>
                  </div>
                </div>

                <div className="messages">
                  {booting ? (
                    <div className="empty-state">
                      <span className="spinner" /> 正在连接本地工作台…
                    </div>
                  ) : !chat ? (
                    <div className="empty-state">
                      <Icon name="chat" size={28} />
                      <div>开始新对话</div>
                    </div>
                  ) : chat.entries.length === 0 && !chat.liveAssistant ? (
                    <div className="empty-chat">
                      <div className="empty-chat-icon">
                        <Icon name="spark" size={26} />
                      </div>
                      <h2>今天想让 YFcode 做什么？</h2>
                      <p>直接描述任务，我会读写当前仓库、运行命令并汇报验证结果；需要执行命令时会先请求审批。</p>
                      <div className="suggestion-grid">
                        {[
                          "解释一下这个仓库的结构",
                          "修复失败的测试并验证",
                          "查看当前工作区改动并总结",
                          "帮我新增一个功能并补测试",
                        ].map((suggestion) => (
                          <button
                            key={suggestion}
                            className="suggestion-btn"
                            onClick={() => {
                              setInput(suggestion);
                              textareaRef.current?.focus();
                            }}
                          >
                            {suggestion}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="message-list">
                      {chat.entries.map((entry) => (
                        <EntryView key={entry.id} entry={entry} />
                      ))}
                      {chat.liveAssistant ? (
                        <div className="msg assistant">
                          <div className="avatar ai">
                            <Icon name="spark" size={14} />
                          </div>
                          <div className="assistant-body">
                            <div className="assistant-name">YFcode</div>
                            <div className="assistant-text">
                              {chat.liveAssistant}
                              <span className="typing-cursor" />
                            </div>
                          </div>
                        </div>
                      ) : null}
                      {Object.entries(chat.runningTools).map(([id, tool]) => (
                        <div key={id} className="tool-card running">
                          <div className="tool-head">
                            <span className="spinner small" />
                            <span className="tool-name">{tool.name}</span>
                            {tool.summary ? <code className="tool-arg">{tool.summary}</code> : null}
                          </div>
                        </div>
                      ))}
                      <div ref={chatEndRef} />
                    </div>
                  )}
                </div>

                <div className="composer-wrap">
                  {chat?.pendingApproval ? (
                    <ApprovalCard approval={chat.pendingApproval} onDecision={(decision) => void decideApproval(decision)} />
                  ) : null}
                  <div className={`composer ${chat?.state.running ? "running" : ""}`}>
                    <textarea
                      ref={textareaRef}
                      className="composer-input"
                      value={input}
                      rows={1}
                      placeholder={
                        chat?.state.running
                          ? "运行中：Enter 追加指令（followUp），Shift+Enter 换行"
                          : "给 YFcode 发消息，或输入 /help 查看命令…"
                      }
                      onChange={(event) => setInput(event.target.value)}
                      onKeyDown={handleComposerKeyDown}
                      spellCheck={false}
                    />
                    <div className="composer-actions">
                      {chat?.state.running ? (
                        <button className="btn ghost small" onClick={() => void stopTurn()} title="中断当前回合 (Esc)">
                          <Icon name="x" size={13} />
                        </button>
                      ) : null}
                      <button
                        className="send-btn"
                        disabled={!input.trim()}
                        onClick={() => void handleSend()}
                        title={chat?.state.running ? "插话（Enter）" : "发送（Enter）"}
                      >
                        <Icon name={chat?.state.running ? "plus" : "send"} size={16} />
                      </button>
                    </div>
                  </div>
                  <div className="composer-hint">
                    <span>
                      Enter 发送 · Shift+Enter 换行 · /help 命令 · @文件由 CLI 支持
                    </span>
                    <span>{chat?.state.running ? "Agent 正在执行…" : "本地优先 · 审批后才执行命令"}</span>
                  </div>
                </div>
              </section>

              <aside className="inspector">
                <div className="inspector-card">
                  <div className="inspector-title">
                    <Icon name="bolt" size={14} /> 运行状态
                  </div>
                  <div className="status-row">
                    <span className={`pill ${chat?.state.running ? "warn" : "ok"}`}>{chat?.state.running ? "运行中" : "空闲"}</span>
                    {chat?.pendingApproval ? <span className="pill warn">等待审批</span> : null}
                  </div>
                  <div className="kv-grid">
                    <div>
                      <span className="label">回合</span>
                      <strong>{chat?.state.turns ?? 0}</strong>
                    </div>
                    <div>
                      <span className="label">Tokens</span>
                      <strong>
                        {chat?.state.usage.inputTokens ?? 0}/{chat?.state.usage.outputTokens ?? 0}
                      </strong>
                    </div>
                    <div>
                      <span className="label">Session</span>
                      <strong className="mono">{chat?.sessionId.slice(0, 15) ?? "-"}</strong>
                    </div>
                    <div>
                      <span className="label">模型</span>
                      <strong className="model-inline">{chat?.state.model.replace(/^.*\//, "") ?? "-"}</strong>
                    </div>
                  </div>
                </div>

                <div className="inspector-card">
                  <div className="inspector-title">
                    <Icon name="terminal" size={14} /> 快捷命令
                  </div>
                  <div className="quick-grid">
                    {[
                      ["/status", "状态"],
                      ["/diff", "改动统计"],
                      ["/help", "帮助"],
                    ].map(([cmd, label]) => (
                      <button
                        key={cmd}
                        className="quick-btn"
                        onClick={() => {
                          void handleSlash(cmd!);
                        }}
                      >
                        <span>{label}</span>
                        <code>{cmd}</code>
                      </button>
                    ))}
                  </div>
                  <div className="quick-grid two">
                    <button className="quick-btn" onClick={() => setView("runs")}>
                      <span>Runs / 证据</span>
                      <Icon name="chevron" size={13} />
                    </button>
                    <button className="quick-btn" onClick={() => setView("inbox")}>
                      <span>收件箱 / 批次</span>
                      <Icon name="chevron" size={13} />
                    </button>
                  </div>
                </div>

                <div className="inspector-card">
                  <div className="inspector-title">
                    <Icon name="file" size={14} /> 最近工具
                  </div>
                  {recentTools.length === 0 ? (
                    <div className="empty-inline">还没有工具调用</div>
                  ) : (
                    <div className="recent-tools">
                      {recentTools.map((tool) => (
                        <div key={tool.id} className="recent-tool">
                          <span className={`tool-dot ${tool.status === "error" ? "bad" : "ok"}`} />
                          <span className="recent-tool-name">{tool.name}</span>
                          <span className="muted tiny">{tool.summary.slice(0, 40)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="inspector-card">
                  <div className="inspector-title">
                    <Icon name="folder" size={14} /> 项目
                  </div>
                  <div className="project-detail-path">{project.cwd}</div>
                  <div className="project-chips">
                    <span className="pill subtle">worker: {project.workerDefault}</span>
                    {project.verificationCommands.map((name) => (
                      <span key={name} className="pill subtle">
                        verify: {name}
                      </span>
                    ))}
                  </div>
                </div>
              </aside>
            </div>
          )}
        </main>
      </div>

      {showOpen ? openProjectModal : null}
      {convoyModalOpen && project ? (
        <div className="modal-overlay" onClick={() => setConvoyModalOpen(false)}>
          <div className="modal-card wide" onClick={(event) => event.stopPropagation()}>
            <div className="modal-icon">
              <Icon name="bolt" size={24} />
            </div>
            <h2>启动 Convoy</h2>
            <p className="muted">Driver 只读规划并提交 PlanCard，确认后在隔离 worktree 执行 Worker 并返回证据。</p>
            <textarea
              className="text-input modal-textarea"
              placeholder="描述任务目标，例如：修复 src/calc.js 的 add 函数并让测试通过"
              value={convoyGoal}
              onChange={(event) => setConvoyGoal(event.target.value)}
              autoFocus
            />
            <div className="inbox-form-row modal-row">
              <label className="inline-field">
                Worker
                <select
                  className="select"
                  value={convoyWorker}
                  onChange={(event) => setConvoyWorker(event.target.value as "default" | "native" | "codex" | "claude" | "pi")}
                >
                  <option value="default">配置默认（{project.workerDefault}）</option>
                  <option value="native">native</option>
                  <option value="codex">codex</option>
                  <option value="claude">claude</option>
                  <option value="pi">pi</option>
                </select>
              </label>
              <label className="inline-field">
                Driver 模型
                <select
                  className="select"
                  value={convoyModel || project.models.driver}
                  onChange={(event) => setConvoyModel(event.target.value)}
                >
                  {[...new Set([project.models.driver, project.models.worker, project.models.testAuthor])].map((model) => (
                    <option key={model} value={model}>
                      {model}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="modal-actions">
              <button className="btn ghost" onClick={() => setConvoyModalOpen(false)}>
                取消
              </button>
              <button className="btn primary" disabled={!convoyGoal.trim() || convoySubmitting} onClick={() => void startConvoy()}>
                {convoySubmitting ? <span className="spinner small" /> : <Icon name="bolt" size={14} />} 启动
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {settingsOpen && project ? (
        <div className="modal-overlay" onClick={() => setSettingsOpen(false)}>
          <div className="modal-card wide" onClick={(event) => event.stopPropagation()}>
            <div className="modal-icon">
              <Icon name="settings" size={24} />
            </div>
            <h2>项目设置</h2>
            <p className="muted">
              项目：<span className="mono">{project.cwd}</span>
              {project.branch ? ` · 分支 ${project.branch}` : ""}
            </p>
            <div className="settings-section">
              <div className="section-title">模型配置（~/.yf/config.yaml）</div>
              <div className="settings-grid">
                <span className="label">Driver</span>
                <span className="mono">{project.models.driver}</span>
                <span className="label">Worker</span>
                <span className="mono">{project.models.worker}</span>
                <span className="label">Codex</span>
                <span className="mono">{project.models.codex}</span>
                <span className="label">Claude</span>
                <span className="mono">{project.models.claude}</span>
                <span className="label">Pi</span>
                <span className="mono">{project.models.pi}</span>
                <span className="label">Test Author</span>
                <span className="mono">{project.models.testAuthor}</span>
              </div>
            </div>
            <div className="settings-section">
              <div className="section-title">命令审批白名单（.yf/policy.yaml）</div>
              <div className="inbox-form-row">
                <input
                  className="text-input compact"
                  placeholder='命令类，例如 "pnpm test"'
                  value={policyInput}
                  onChange={(event) => setPolicyInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void allowPolicy();
                  }}
                />
                <button className="btn primary small" disabled={!policyInput.trim()} onClick={() => void allowPolicy()}>
                  添加白名单
                </button>
              </div>
              {policyCommands.length === 0 ? (
                <div className="empty-inline">白名单为空</div>
              ) : (
                <div className="policy-list">
                  {policyCommands.map((command) => (
                    <div key={command} className="policy-row">
                      <code>{command}</code>
                      <button className="btn ghost small" onClick={() => void revokePolicy(command)}>
                        移除
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="muted tiny">危险命令（递归删除、git push、下载即执行等）永远不会被白名单放行。</div>
            </div>
            <div className="modal-actions">
              <button className="btn primary" onClick={() => setSettingsOpen(false)}>
                完成
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {toast ? (
        <div className={`toast ${toast.kind}`}>
          {toast.kind === "error" ? <Icon name="x" size={14} /> : <Icon name="check" size={14} />}
          {toast.text}
        </div>
      ) : null}
    </div>
  );
}
