import type {
  ChatSnapshotDto,
  ChatStateDto,
  PendingApprovalDto,
  SessionEventDto,
} from "./state.js";

export interface ProjectModels {
  driver: string;
  worker: string;
  codex: string;
  claude: string;
  pi: string;
  testAuthor: string;
}

export interface ProjectInfo {
  cwd: string;
  name: string;
  branch: string | null;
  models: ProjectModels;
  workerDefault: string;
  verificationCommands: string[];
}

export interface SessionSummary {
  id: string;
  title: string;
  model: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  turns: number;
  usage: { inputTokens: number; outputTokens: number };
}

export interface RunSummaryDto {
  id: string;
  goal: string;
  repoRoot: string;
  status: string;
  phase: string;
  driverModel: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EvidenceDto {
  id: string;
  digest: string;
  verdict: string;
  taskId: string;
  attemptId: string;
  changedFiles: Array<{ path: string; status: string; additions: number; deletions: number }>;
  verification: {
    verdict: string;
    commands: Array<{
      name: string;
      argv: string[];
      exitCode: number | null;
      timedOut: boolean;
      durationMs: number;
      stdoutTail?: string;
      stderrTail?: string;
    }>;
    scopeCheck: { withinAllowed: boolean; violations: string[]; touchedProtected: string[] };
    infraError?: string;
    level?: string;
    integrityViolations?: string[];
    repro?: { argv: string[]; passed: boolean; exitCode: number | null; baseline: { matched: boolean; exitCode: number | null; attempts: number } };
    gate?: {
      gateId: string;
      independenceTier: string;
      baselineRed: boolean;
      referenceGreen: boolean;
      specs: Array<{ id: string; visibility: string; passed: boolean; exitCode: number | null; durationMs: number }>;
    };
    testSelection?: { mode: string; selectedFiles: string[]; reason?: string };
  };
  intentMap?: {
    clauses: Array<{
      id: string;
      text: string;
      status: string;
      hunks: Array<{ file: string; hunkId: string; summary: string }>;
    }>;
    unmappedHunks: Array<{ file: string; hunkId: string; reason: string }>;
    scopeRisks: Array<{ type: string; detail: string }>;
    generatedBy: string;
  };
  cost?: { tokensIn?: number; tokensOut?: number };
}

export interface AttemptDetailDto {
  id: string;
  taskId: string;
  workerKind: string;
  status: string;
  branch: string | null;
  worktreePath: string | null;
  evidence: EvidenceDto | null;
  diff: string | null;
  attestation: Record<string, unknown> | null;
  attestationMarkdown: string | null;
}

export interface RunDetailDto {
  run: RunSummaryDto;
  flight: Record<string, unknown> | null;
  tasks: Array<Record<string, unknown>>;
  attempts: AttemptDetailDto[];
  events: Array<{ seq: number; type: string; payload: Record<string, unknown>; createdAt: string }>;
}

export interface TodoItemDto {
  id: string;
  goal: string;
  taskType: string | null;
  pathsHint: string[];
  dependsOn: string[];
  state: string;
  reason: string | null;
  runId: string | null;
  resultRef: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BatchReportDto {
  version: number;
  status: string;
  budget: { minutes: number; activeMs: number; humanWaitMs: number; exhausted: boolean };
  requestedConcurrency: number;
  effectiveConcurrency: number;
  concurrencyDowngradeReason?: string;
  totals: {
    merged: number;
    needsYou: number;
    blocked: number;
    failed: number;
    queued: number;
    tokensIn: number;
    tokensOut: number;
  };
  items: Array<{
    itemId: string;
    goal: string;
    state: string;
    reason?: string;
    runId?: string;
    verdict?: string;
    activeMs: number;
    tokens?: { input?: number; output?: number };
  }>;
  integration: {
    branch?: string;
    integrationTestStatus?: string;
    integrationTest?: { exitCode: number | null; durationMs: number; argv: string[] };
  };
  flags: string[];
  notes: string[];
}

export interface BatchDto {
  id: string;
  repoRoot: string;
  status: string;
  budgetMinutes: number;
  maxCostUsd: number | null;
  concurrency: number;
  createdAt: string;
  updatedAt: string;
  report: BatchReportDto | null;
}

export interface ConvoyPendingDto {
  interactionId: string;
  kind: "plan" | "result" | "question" | "approval";
  payload: Record<string, unknown>;
}

export interface ConvoyRunDto {
  runId: string;
  cwd: string;
  goal: string;
  status: "running" | "waiting" | "finished" | "failed";
  pending?: ConvoyPendingDto;
  result?: { runId: string; status: string; phase: string; exitCode: number };
  error?: string;
}

export type WorkbenchEventMessage =
  | { scope: "session"; sessionId: string; event: SessionEventDto }
  | { scope: "convoy"; runId: string; event: SessionEventDto }
  | { scope: "inbox"; event: SessionEventDto };

export class ApiError extends Error {
  readonly status: number;
  readonly hint?: string;
  constructor(status: number, message: string, hint?: string) {
    super(message);
    this.status = status;
    this.hint = hint;
  }
}

export class WorkbenchApi {
  readonly baseUrl: string;
  readonly token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.token = token;
  }

  async #request<T>(route: string, init?: { method?: string; body?: unknown }): Promise<T> {
    const response = await fetch(`${this.baseUrl}${route}`, {
      method: init?.method ?? "GET",
      headers: {
        "content-type": "application/json",
        "x-yf-token": this.token,
      },
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const record = (parsed ?? {}) as { error?: string; hint?: string };
      throw new ApiError(response.status, record.error ?? `请求失败（${response.status}）`, record.hint);
    }
    return parsed as T;
  }

  open(cwd: string): Promise<ProjectInfo> {
    return this.#request("/api/open", { method: "POST", body: { cwd } });
  }

  async sessions(cwd: string): Promise<SessionSummary[]> {
    const data = await this.#request<{ sessions: SessionSummary[] }>(`/api/sessions?cwd=${encodeURIComponent(cwd)}`);
    return data.sessions;
  }

  startChat(body: { cwd: string; sessionId?: string; continue?: boolean; model?: string }): Promise<ChatSnapshotDto> {
    return this.#request("/api/chat/start", { method: "POST", body });
  }

  getChat(sessionId: string): Promise<ChatSnapshotDto> {
    return this.#request(`/api/chat/${encodeURIComponent(sessionId)}`);
  }

  send(sessionId: string, text: string): Promise<{ accepted: boolean; queued: boolean }> {
    return this.#request(`/api/chat/${encodeURIComponent(sessionId)}/send`, { method: "POST", body: { text } });
  }

  interrupt(sessionId: string): Promise<{ ok: boolean }> {
    return this.#request(`/api/chat/${encodeURIComponent(sessionId)}/interrupt`, { method: "POST", body: {} });
  }

  approve(
    sessionId: string,
    requestId: string,
    decision: "allow_once" | "allow_session" | "deny",
  ): Promise<{ ok: boolean }> {
    return this.#request(`/api/chat/${encodeURIComponent(sessionId)}/approval`, {
      method: "POST",
      body: { requestId, decision },
    });
  }

  setModel(sessionId: string, model: string): Promise<{ state: ChatStateDto }> {
    return this.#request(`/api/chat/${encodeURIComponent(sessionId)}/model`, { method: "POST", body: { model } });
  }

  slash(
    sessionId: string,
    input: string,
  ): Promise<{ handled: boolean; exit: boolean; state: ChatStateDto; transcript: ChatSnapshotDto["transcript"] }> {
    return this.#request(`/api/chat/${encodeURIComponent(sessionId)}/slash`, { method: "POST", body: { input } });
  }

  async runs(cwd: string): Promise<RunSummaryDto[]> {
    const data = await this.#request<{ runs: RunSummaryDto[] }>(`/api/runs?cwd=${encodeURIComponent(cwd)}`);
    return data.runs;
  }

  runDetail(runId: string): Promise<RunDetailDto> {
    return this.#request(`/api/runs/${encodeURIComponent(runId)}`);
  }

  attestation(attemptId: string): Promise<{ attestation: Record<string, unknown>; markdown: string }> {
    return this.#request(`/api/attempts/${encodeURIComponent(attemptId)}/attestation`);
  }

  async todo(): Promise<TodoItemDto[]> {
    const data = await this.#request<{ items: TodoItemDto[] }>("/api/todo");
    return data.items;
  }

  async inbox(cwd: string): Promise<BatchDto[]> {
    const data = await this.#request<{ batches: BatchDto[] }>(`/api/inbox?cwd=${encodeURIComponent(cwd)}`);
    return data.batches;
  }

  startConvoy(body: { cwd: string; goal: string; worker?: "native" | "codex" | "claude" | "pi"; model?: string }): Promise<ConvoyRunDto> {
    return this.#request("/api/convoy/start", { method: "POST", body });
  }

  async activeConvoys(cwd: string): Promise<ConvoyRunDto[]> {
    const data = await this.#request<{ runs: ConvoyRunDto[] }>(`/api/convoy/active?cwd=${encodeURIComponent(cwd)}`);
    return data.runs;
  }

  getConvoy(runId: string): Promise<ConvoyRunDto> {
    return this.#request(`/api/convoy/${encodeURIComponent(runId)}`);
  }

  convoyInteract(runId: string, interactionId: string, value: Record<string, unknown>): Promise<{ ok: boolean }> {
    return this.#request(`/api/convoy/${encodeURIComponent(runId)}/interact`, {
      method: "POST",
      body: { interactionId, value },
    });
  }

  convoyInterrupt(runId: string): Promise<{ ok: boolean }> {
    return this.#request(`/api/convoy/${encodeURIComponent(runId)}/interrupt`, { method: "POST", body: {} });
  }

  addTodo(body: { goal: string; taskType?: string | null; pathsHint?: string; dependsOn?: string }): Promise<{ item: TodoItemDto }> {
    return this.#request("/api/todo/add", { method: "POST", body });
  }

  removeTodo(id: string): Promise<{ ok: boolean }> {
    return this.#request("/api/todo/remove", { method: "POST", body: { id } });
  }

  startInbox(body: {
    cwd: string;
    budgetMinutes?: number;
    maxCostUsd?: number | null;
    concurrency?: 1 | 2;
    allowProtected?: string;
    allowNetwork?: boolean;
    allowCommands?: string;
    worker?: "native" | "codex" | "claude" | "pi" | "default";
    model?: string;
  }): Promise<{ batchId: string }> {
    return this.#request("/api/inbox/start", { method: "POST", body });
  }

  async policy(cwd: string): Promise<string[]> {
    const data = await this.#request<{ commands: string[] }>(`/api/policy?cwd=${encodeURIComponent(cwd)}`);
    return data.commands;
  }

  async policyAllow(cwd: string, command: string): Promise<string[]> {
    const data = await this.#request<{ commands: string[] }>("/api/policy/allow", {
      method: "POST",
      body: { cwd, command },
    });
    return data.commands;
  }

  async policyRevoke(cwd: string, command: string): Promise<string[]> {
    const data = await this.#request<{ commands: string[] }>("/api/policy/revoke", {
      method: "POST",
      body: { cwd, command },
    });
    return data.commands;
  }

  connectEvents(
    onMessage: (message: WorkbenchEventMessage) => void,
    onStatus?: (connected: boolean) => void,
  ): () => void {
    const source = new EventSource(`${this.baseUrl}/api/events?token=${encodeURIComponent(this.token)}`);
    source.onopen = () => onStatus?.(true);
    source.onerror = () => onStatus?.(false);
    source.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data) as WorkbenchEventMessage;
        if (parsed.scope === "session" && parsed.sessionId && parsed.event) onMessage(parsed);
        else if (parsed.scope === "convoy" && parsed.runId && parsed.event) onMessage(parsed);
        else if (parsed.scope === "inbox" && parsed.event) onMessage(parsed);
      } catch {
        // ignore malformed SSE payloads
      }
    };
    return () => source.close();
  }
}

export function getPendingApproval(snapshot: ChatSnapshotDto): PendingApprovalDto | null {
  return snapshot.pendingApproval ?? null;
}
