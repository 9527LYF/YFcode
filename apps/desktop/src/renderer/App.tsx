import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  ApiError,
  WorkbenchApi,
  type AttemptDetailDto,
  type BatchDto,
  type EvidenceDto,
  type ProjectInfo,
  type RunDetailDto,
  type RunSummaryDto,
  type SessionSummary,
  type TodoItemDto,
} from "./api.js";
import {
  approvalKeyDecision,
  createUiChat,
  reduceChatEvent,
  type ChatSnapshotDto,
  type ChatStateDto,
  type PendingApprovalDto,
  type SessionEventDto,
  type UiChat,
  type UiEntry,
} from "./state.js";

type View = "chat" | "runs" | "inbox";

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
}) {
  return (
    <div className="view-page">
      <div className="view-header">
        <div>
          <div className="view-title">Runs & Evidence</div>
          <div className="view-subtitle">本仓库的 Convoy 运行、验证证据、IntentMap 与 Delivery Attestation</div>
        </div>
        <button className="btn ghost" onClick={onRefresh}>
          <Icon name="refresh" size={14} /> 刷新
        </button>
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
}: {
  batches: BatchDto[];
  todo: TodoItemDto[];
  selectedBatchId: string | null;
  onSelect: (id: string) => void;
  onRefresh: () => void;
}) {
  const selected = batches.find((batch) => batch.id === selectedBatchId) ?? batches[0] ?? null;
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
        if (selectFirst && list[0] && !selectedRunId) setSelectedRunId(list[0].id);
      } catch (err) {
        showToast(errorText(err), "error");
      }
    },
    [api, selectedRunId, showToast],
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
      if (batches[0] && !selectedBatchId) setSelectedBatchId(batches[0].id);
    } catch (err) {
      showToast(errorText(err), "error");
    }
  }, [api, selectedBatchId, showToast]);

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
    }, setConnected);
  }, [api, applySnapshot, refreshRuns, refreshSessions, view]);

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
      {toast ? (
        <div className={`toast ${toast.kind}`}>
          {toast.kind === "error" ? <Icon name="x" size={14} /> : <Icon name="check" size={14} />}
          {toast.text}
        </div>
      ) : null}
    </div>
  );
}
