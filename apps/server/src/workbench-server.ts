import http from "node:http";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  ArtifactStore,
  ensureYfDirs,
  Ledger,
  loadConfig,
  loadPolicyConfig,
  loadProjectConfig,
  normalizePolicyCommandClass,
  Redactor,
  resolveApiKey,
  resolveYfPaths,
  savePolicyConfig,
  RuntimeError,
  UsageError,
  YfError,
  type ProjectConfig,
  type YfConfig,
  type YfPaths,
} from "@yfcode/core";
import { newId, taskTypeSchema, type EvidenceBundle, type PlanDraft, type TaskContract } from "@yfcode/contracts";
import {
  commandCacheKey,
  createOpenAiCompatibleGateway,
  type AgentObserver,
  type ApprovalRequest,
  type ApprovalResponse,
  type ModelGateway,
} from "@yfcode/engine";
import {
  AgentShellSession,
  buildDeliveryAttestation,
  listAgentSessions,
  loadRunShow,
  readAgentSession,
  renderAttestationMarkdown,
  runBatch,
  runConvoy,
  type AgentShellEvent,
  type AskUserInput,
  type ConvoyCallbacks,
  type ConvoyResult,
  type PlanApprovalInput,
  type PersistedAgentSession,
  type ResultDecision,
  type ResultDecisionInput,
} from "@yfcode/orchestrator";

export interface WorkbenchServerOptions {
  host?: string;
  port?: number;
  token?: string;
  env?: NodeJS.ProcessEnv;
  paths?: YfPaths;
  initialCwd?: string;
  gatewayFactory?: (model: string, config: YfConfig, apiKey?: string) => ModelGateway;
}

export interface WorkbenchServerHandle {
  url: string;
  token: string;
  port: number;
  close: () => Promise<void>;
}

interface SessionEntry {
  session: AgentShellSession;
  unsubscribe: () => void;
}

type ConvoyInteractionKind = "plan" | "result" | "question" | "approval";

interface ConvoyPendingInteraction {
  id: string;
  kind: ConvoyInteractionKind;
  payload: Record<string, unknown>;
  resolve: (value: Record<string, unknown>) => void;
}

interface ActiveConvoyEntry {
  runId: string;
  cwd: string;
  goal: string;
  status: "running" | "waiting" | "finished" | "failed";
  pending?: ConvoyPendingInteraction;
  controller: AbortController;
  result?: { runId: string; status: string; phase: string; exitCode: number };
  error?: string;
}

function samePath(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function gitBranch(cwd: string): string | undefined {
  const result = spawnSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8", windowsHide: true });
  const value = result.stdout?.trim();
  return result.status === 0 && value ? value : undefined;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type,x-yf-token",
    "access-control-allow-methods": "GET,POST,OPTIONS",
  });
  res.end(text);
}

function errorStatus(error: unknown): number {
  if (error instanceof UsageError || error instanceof RuntimeError) {
    const message = error.message;
    if (/未找到|不存在/.test(message)) return 404;
    if (error instanceof UsageError) return 400;
  }
  if (error instanceof YfError) return error.exitCode === 2 ? 400 : 500;
  return 500;
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 2 * 1024 * 1024) throw new UsageError("请求体过大");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new UsageError(`请求体不是合法 JSON 对象: ${(error as Error).message}`);
  }
}

export async function startWorkbenchServer(options: WorkbenchServerOptions = {}): Promise<WorkbenchServerHandle> {
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  ensureYfDirs(paths);
  const token = options.token ?? randomBytes(24).toString("hex");
  const host = options.host ?? "127.0.0.1";
  const sessions = new Map<string, SessionEntry>();
  const convoys = new Map<string, ActiveConvoyEntry>();
  const sseClients = new Set<http.ServerResponse>();
  let interactionCounter = 0;

  const broadcast = (payload: unknown): void => {
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...sseClients]) {
      try {
        client.write(data);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const attachSession = (session: AgentShellSession): SessionEntry => {
    // Closing an old active entry with the same id should not normally happen, but make attach idempotent.
    const existing = sessions.get(session.state.sessionId);
    if (existing && existing.session === session) return existing;
    existing?.unsubscribe();
    const unsubscribe = session.subscribe((event: AgentShellEvent) => {
      broadcast({ scope: "session", sessionId: session.state.sessionId, event });
    });
    const entry: SessionEntry = { session, unsubscribe };
    sessions.set(session.state.sessionId, entry);
    return entry;
  };

  const projectInfo = (cwdInput: string) => {
    const cwd = path.resolve(cwdInput);
    let stat;
    try {
      stat = statSync(cwd);
    } catch {
      throw new RuntimeError(`目录不存在: ${cwd}`);
    }
    if (!stat.isDirectory()) throw new RuntimeError(`不是目录: ${cwd}`);
    const config = loadConfig({ paths, env });
    let projectConfig = null;
    try {
      projectConfig = loadProjectConfig(cwd);
    } catch {
      projectConfig = null;
    }
    return {
      cwd,
      name: projectConfig?.name ?? path.basename(cwd),
      branch: gitBranch(cwd) ?? null,
      models: config.models,
      workerDefault: config.worker.default,
      verificationCommands: projectConfig?.verification.commands ?? [],
    };
  };

  const sessionPayload = (session: AgentShellSession) => ({
    sessionId: session.state.sessionId,
    state: session.state,
    transcript: session.getTranscript(),
    pendingApproval: session.pendingApproval ?? null,
  });

  const convoyPayload = (entry: ActiveConvoyEntry) => ({
    runId: entry.runId,
    cwd: entry.cwd,
    goal: entry.goal,
    status: entry.status,
    ...(entry.pending
      ? { pending: { interactionId: entry.pending.id, kind: entry.pending.kind, payload: entry.pending.payload } }
      : {}),
    ...(entry.result ? { result: entry.result } : {}),
    ...(entry.error ? { error: entry.error } : {}),
  });

  const defaultInteractionValue = (kind: ConvoyInteractionKind): Record<string, unknown> => {
    if (kind === "plan") return { approved: false, reason: "工作台已中断" };
    if (kind === "result") return { action: "save" };
    if (kind === "question") return { answer: "" };
    return { decision: "deny" };
  };

  const resolvePending = (entry: ActiveConvoyEntry, value: Record<string, unknown>): boolean => {
    const pending = entry.pending;
    if (!pending) return false;
    entry.pending = undefined;
    if (entry.status === "waiting") entry.status = "running";
    pending.resolve(value);
    return true;
  };

  const requestConvoyInteraction = (
    entry: ActiveConvoyEntry,
    kind: ConvoyInteractionKind,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const id = `convoy_${++interactionCounter}`;
    entry.status = "waiting";
    return new Promise((resolve) => {
      entry.pending = { id, kind, payload, resolve };
      broadcast({
        scope: "convoy",
        runId: entry.runId,
        event: { type: "interaction_requested", interactionId: id, kind, payload },
      });
      broadcast({ scope: "convoy", runId: entry.runId, event: { type: "state", state: convoyPayload(entry) } });
    });
  };

  const convoyObserver = (entry: ActiveConvoyEntry, role: "driver" | "worker"): AgentObserver => ({
    onTextDelta: (delta) =>
      broadcast({ scope: "convoy", runId: entry.runId, event: { type: "activity", role, kind: "text", text: delta } }),
    onToolStarted: (call) =>
      broadcast({
        scope: "convoy",
        runId: entry.runId,
        event: {
          type: "activity",
          role,
          kind: "tool_started",
          callId: call.id,
          name: call.name,
          args: (call.arguments ?? {}) as Record<string, unknown>,
        },
      }),
    onToolFinished: (info) =>
      broadcast({
        scope: "convoy",
        runId: entry.runId,
        event: {
          type: "activity",
          role,
          kind: "tool_finished",
          callId: info.toolCallId,
          name: info.toolName,
          isError: info.isError,
          preview: info.preview,
          durationMs: info.durationMs,
        },
      }),
    onToolDenied: (info) =>
      broadcast({
        scope: "convoy",
        runId: entry.runId,
        event: { type: "activity", role, kind: "notice", level: "warn", text: `${info.toolName}: ${info.reason}` },
      }),
    onToolRejected: (info) =>
      broadcast({
        scope: "convoy",
        runId: entry.runId,
        event: { type: "activity", role, kind: "notice", level: "warn", text: `${info.toolName}: ${info.reason}` },
      }),
  });

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "content-type,x-yf-token",
        "access-control-allow-methods": "GET,POST,OPTIONS",
      });
      res.end();
      return;
    }
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${host}:${options.port ?? 0}`}`);
      if (url.pathname !== "/api/health") {
        const supplied = url.searchParams.get("token") ?? req.headers["x-yf-token"];
        if (supplied !== token) {
          json(res, 401, { error: "未授权：缺少或错误的 token" });
          return;
        }
      }
      const method = req.method ?? "GET";

      if (method === "GET" && url.pathname === "/api/health") {
        json(res, 200, {
          ok: true,
          version: "0.0.1",
          cwd: options.initialCwd ?? process.cwd(),
          yfHome: paths.home,
          authRequired: true,
        });
        return;
      }

      if (method === "POST" && url.pathname === "/api/open") {
        const body = await readBody(req);
        const cwd = typeof body.cwd === "string" ? body.cwd : options.initialCwd ?? process.cwd();
        json(res, 200, projectInfo(cwd));
        return;
      }

      if (method === "GET" && url.pathname === "/api/sessions") {
        const cwd = url.searchParams.get("cwd") ?? undefined;
        const records = listAgentSessions(paths, cwd ?? undefined).map((record) => ({
          id: record.id,
          title: record.title,
          model: record.model,
          cwd: record.cwd,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          turns: record.turns,
          usage: record.usage,
        }));
        json(res, 200, { sessions: records });
        return;
      }

      if (method === "POST" && url.pathname === "/api/chat/start") {
        const body = await readBody(req);
        const cwd = path.resolve(typeof body.cwd === "string" && body.cwd.length > 0 ? body.cwd : options.initialCwd ?? process.cwd());
        const requestedId = typeof body.sessionId === "string" ? body.sessionId : undefined;
        if (requestedId) {
          const active = sessions.get(requestedId);
          if (active) {
            json(res, 200, sessionPayload(active.session));
            return;
          }
        }
        const modelOverride = typeof body.model === "string" && body.model.trim().length > 0 ? body.model.trim() : undefined;
        let resume: PersistedAgentSession | undefined;
        if (requestedId) {
          resume = readAgentSession(paths, requestedId);
          if (!resume) throw new RuntimeError(`未找到会话: ${requestedId}`);
        } else if (body.continue === true) {
          resume = listAgentSessions(paths, cwd)[0];
        }
        const config = loadConfig({ paths, env });
        let apiKey: string | undefined;
        try {
          apiKey = resolveApiKey(config, env);
        } catch (error) {
          if (!options.gatewayFactory) throw error;
        }
        const redactor = new Redactor();
        if (apiKey) redactor.register(apiKey);
        const model = modelOverride ?? resume?.model ?? config.models.worker;
        const gateway =
          options.gatewayFactory?.(model, config, apiKey) ??
          createOpenAiCompatibleGateway({
            baseUrl: config.provider["openai-compatible"].baseUrl,
            apiKey: apiKey!,
          });
        const session = new AgentShellSession({
          cwd,
          paths,
          config,
          gateway,
          model,
          redactor,
          ...(resume ? { resume } : {}),
        });
        attachSession(session);
        session.save();
        json(res, 200, sessionPayload(session));
        return;
      }

      const chatMatch = url.pathname.match(/^\/api\/chat\/([^/]+)(?:\/([a-z-]+))?$/);
      if (chatMatch) {
        const sessionId = decodeURIComponent(chatMatch[1]!);
        const action = chatMatch[2];
        const entry = sessions.get(sessionId);
        if (!entry) {
          json(res, 404, { error: `未找到活动会话: ${sessionId}` });
          return;
        }
        const session = entry.session;
        if (method === "GET" && action === undefined) {
          json(res, 200, sessionPayload(session));
          return;
        }
        if (method === "POST" && action === "send") {
          const body = await readBody(req);
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text) throw new UsageError("消息不能为空");
          if (session.state.running) {
            const queued = session.followUp(text);
            json(res, 202, { accepted: true, queued });
            return;
          }
          void session.send(text).catch((error: unknown) => {
            broadcast({
              scope: "session",
              sessionId,
              event: { type: "notice", level: "error", text: error instanceof Error ? error.message : String(error) },
            });
          });
          json(res, 202, { accepted: true, queued: false });
          return;
        }
        if (method === "POST" && action === "follow-up") {
          const body = await readBody(req);
          const text = typeof body.text === "string" ? body.text.trim() : "";
          const ok = session.followUp(text);
          json(res, 200, { ok });
          return;
        }
        if (method === "POST" && action === "interrupt") {
          session.interrupt();
          json(res, 200, { ok: true });
          return;
        }
        if (method === "POST" && action === "approval") {
          const body = await readBody(req);
          const requestId = typeof body.requestId === "string" ? body.requestId : "";
          const decision = body.decision;
          if (decision !== "allow_once" && decision !== "allow_session" && decision !== "deny") {
            throw new UsageError("decision 必须是 allow_once/allow_session/deny");
          }
          const ok = session.respondApproval(requestId, decision);
          json(res, 200, { ok });
          return;
        }
        if (method === "POST" && action === "model") {
          const body = await readBody(req);
          const model = typeof body.model === "string" ? body.model.trim() : "";
          session.setModel(model);
          json(res, 200, { state: session.state });
          return;
        }
        if (method === "POST" && action === "slash") {
          const body = await readBody(req);
          const input = typeof body.input === "string" ? body.input.trim() : "";
          if (!input.startsWith("/")) throw new UsageError("slash input 必须以 / 开头");
          const result = await session.handleSlash(input);
          json(res, 200, { handled: result.handled, exit: result.exit === true, state: session.state, transcript: session.getTranscript() });
          return;
        }
        json(res, 404, { error: "未知的会话操作" });
        return;
      }

      if (method === "POST" && url.pathname === "/api/convoy/start") {
        const body = await readBody(req);
        const cwd = path.resolve(typeof body.cwd === "string" && body.cwd ? body.cwd : options.initialCwd ?? process.cwd());
        const goal = typeof body.goal === "string" ? body.goal.trim() : "";
        if (!goal) throw new UsageError("goal 不能为空");
        let workerOverride: "native" | "codex" | "claude" | "pi" | undefined;
        if (body.worker !== undefined) {
          if (body.worker !== "native" && body.worker !== "codex" && body.worker !== "claude" && body.worker !== "pi") {
            throw new UsageError("worker 只支持 native、codex、claude 或 pi");
          }
          workerOverride = body.worker;
        }
        const config = loadConfig({ paths, env });
        const projectConfig = loadProjectConfig(cwd);
        let apiKey: string | undefined;
        try {
          apiKey = resolveApiKey(config, env);
        } catch (error) {
          if (!options.gatewayFactory) throw error;
        }
        const redactor = new Redactor();
        if (apiKey) redactor.register(apiKey);
        const runId = newId("run");
        const entry: ActiveConvoyEntry = {
          runId,
          cwd,
          goal,
          status: "running",
          controller: new AbortController(),
        };
        convoys.set(runId, entry);
        const gatewayFor = (_role: "driver" | "worker", model: string): ModelGateway =>
          options.gatewayFactory?.(model, config, apiKey) ??
          createOpenAiCompatibleGateway({
            baseUrl: config.provider["openai-compatible"].baseUrl,
            apiKey: apiKey!,
          });
        const callbacks: ConvoyCallbacks = {
          confirmPlan: async (input: PlanApprovalInput) => {
            const value = await requestConvoyInteraction(entry, "plan", {
              goal: input.goal,
              draft: input.draft,
              contract: input.contract,
              cardText: input.cardText,
            });
            return {
              approved: value.approved === true,
              ...(typeof value.reason === "string" && value.reason.length > 0 ? { reason: value.reason } : {}),
            };
          },
          decideResult: async (input: ResultDecisionInput): Promise<ResultDecision> => {
            const value = await requestConvoyInteraction(entry, "result", {
              attemptId: input.attemptId,
              taskId: input.taskId,
              verdict: input.verdict,
              evidence: input.evidence,
              contract: input.contract,
              cardText: input.cardText,
            });
            return {
              action: value.action as ResultDecision["action"],
              ...(typeof value.reason === "string" && value.reason.length > 0 ? { reason: value.reason } : {}),
            };
          },
          askUser: async (input: AskUserInput) => {
            const value = await requestConvoyInteraction(entry, "question", {
              question: input.question,
              ...(input.options ? { options: input.options } : {}),
            });
            return typeof value.answer === "string" ? value.answer : "";
          },
        };
        const approver = async (request: ApprovalRequest): Promise<ApprovalResponse> => {
          const value = await requestConvoyInteraction(entry, "approval", { ...request });
          const decision = value.decision;
          return decision === "allow_once" || decision === "allow_session" || decision === "deny" ? decision : "deny";
        };
        void runConvoy({
          repoRoot: cwd,
          goal,
          runId,
          paths,
          config,
          projectConfig,
          driverModel:
            typeof body.model === "string" && body.model.trim().length > 0 ? body.model.trim() : config.models.driver,
          workerModel: config.models.worker,
          ...(workerOverride ? { workerOverride } : {}),
          gatewayFor,
          approver,
          redactor,
          callbacks,
          observerFor: (role) => convoyObserver(entry, role),
          signal: entry.controller.signal,
        })
          .then((result: ConvoyResult) => {
            entry.status = "finished";
            entry.result = { runId: result.runId, status: result.status, phase: result.phase, exitCode: result.exitCode };
            broadcast({ scope: "convoy", runId, event: { type: "finished", result: entry.result } });
          })
          .catch((error: unknown) => {
            entry.status = "failed";
            entry.error = error instanceof Error ? error.message : String(error);
            broadcast({ scope: "convoy", runId, event: { type: "failed", error: entry.error } });
          });
        json(res, 202, convoyPayload(entry));
        return;
      }

      if (method === "GET" && url.pathname === "/api/convoy/active") {
        const cwd = url.searchParams.get("cwd");
        const entries = [...convoys.values()]
          .filter((entry) => !cwd || samePath(entry.cwd, cwd))
          .map((entry) => convoyPayload(entry));
        json(res, 200, { runs: entries });
        return;
      }

      const convoyMatch = url.pathname.match(/^\/api\/convoy\/([^/]+)(?:\/(interact|interrupt))?$/);
      if (convoyMatch) {
        const runId = decodeURIComponent(convoyMatch[1]!);
        const action = convoyMatch[2];
        const entry = convoys.get(runId);
        if (!entry) {
          json(res, 404, { error: `未找到活动 Convoy Run: ${runId}` });
          return;
        }
        if (method === "GET" && action === undefined) {
          json(res, 200, convoyPayload(entry));
          return;
        }
        if (method === "POST" && action === "interrupt") {
          if (entry.pending) {
            const kind = entry.pending.kind;
            resolvePending(entry, defaultInteractionValue(kind));
          }
          entry.controller.abort();
          broadcast({ scope: "convoy", runId, event: { type: "activity", role: "driver", kind: "notice", level: "warn", text: "已请求中断当前 Run。" } });
          json(res, 200, { ok: true });
          return;
        }
        if (method === "POST" && action === "interact") {
          const body = await readBody(req);
          const interactionId = typeof body.interactionId === "string" ? body.interactionId : "";
          if (!entry.pending || entry.pending.id !== interactionId) {
            json(res, 409, { error: "交互请求已过期或不存在" });
            return;
          }
          const raw = body.value;
          if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new UsageError("value 必须是对象");
          const value = raw as Record<string, unknown>;
          const kind = entry.pending.kind;
          let normalized: Record<string, unknown>;
          if (kind === "plan") {
            if (typeof value.approved !== "boolean") throw new UsageError("plan value 需要布尔 approved");
            normalized = {
              approved: value.approved,
              ...(typeof value.reason === "string" && value.reason.length > 0 ? { reason: value.reason } : {}),
            };
          } else if (kind === "result") {
            const allowed = ["merge", "merge_override", "rework", "abandon", "save"];
            if (typeof value.action !== "string" || !allowed.includes(value.action)) {
              throw new UsageError("result value 需要合法 action");
            }
            normalized = {
              action: value.action,
              ...(typeof value.reason === "string" && value.reason.length > 0 ? { reason: value.reason } : {}),
            };
          } else if (kind === "question") {
            if (typeof value.answer !== "string") throw new UsageError("question value 需要字符串 answer");
            normalized = { answer: value.answer };
          } else {
            if (value.decision !== "allow_once" && value.decision !== "allow_session" && value.decision !== "deny") {
              throw new UsageError("approval value 需要 allow_once/allow_session/deny");
            }
            normalized = { decision: value.decision };
          }
          resolvePending(entry, normalized);
          broadcast({
            scope: "convoy",
            runId,
            event: { type: "interaction_resolved", interactionId, kind },
          });
          broadcast({ scope: "convoy", runId, event: { type: "state", state: convoyPayload(entry) } });
          json(res, 200, { ok: true });
          return;
        }
        json(res, 404, { error: "未知的 Convoy 操作" });
        return;
      }

      if (method === "POST" && url.pathname === "/api/todo/add") {
        const body = await readBody(req);
        const goal = typeof body.goal === "string" ? body.goal.trim() : "";
        if (!goal) throw new UsageError("goal 不能为空");
        let taskType: ReturnType<typeof taskTypeSchema.parse> | null = null;
        if (body.taskType !== undefined && body.taskType !== null && body.taskType !== "") {
          const parsed = taskTypeSchema.safeParse(body.taskType);
          if (!parsed.success) throw new UsageError("非法 taskType");
          taskType = parsed.data;
        }
        const toList = (value: unknown): string[] => {
          if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
          if (typeof value === "string") return value.split(",").map((item) => item.trim()).filter(Boolean);
          return [];
        };
        const pathsHint = toList(body.pathsHint);
        const dependsOn = toList(body.dependsOn);
        const ledger = new Ledger(paths.dbFile);
        try {
          for (const dep of dependsOn) {
            if (!ledger.getInboxItem(dep)) throw new UsageError(`依赖条目不存在: ${dep}`);
          }
          let createdItem: ReturnType<Ledger["addInboxItem"]> | undefined;
          ledger.withTransaction(() => {
            const item = ledger.addInboxItem({ goal, taskType, pathsHint, dependsOn });
            createdItem = item;
            ledger.appendEvents([
              {
                runId: null,
                type: "inbox.item_added",
                payload: { itemId: item.id, goal: item.goal, taskType: item.taskType, pathsHint, dependsOn },
              },
            ]);
          });
          json(res, 200, { item: createdItem });
        } finally {
          ledger.close();
        }
        return;
      }

      if (method === "POST" && url.pathname === "/api/todo/remove") {
        const body = await readBody(req);
        const id = typeof body.id === "string" ? body.id.trim() : "";
        if (!id) throw new UsageError("id 不能为空");
        const ledger = new Ledger(paths.dbFile);
        try {
          const item = ledger.getInboxItem(id);
          if (!item) throw new RuntimeError(`未找到收件箱条目: ${id}`);
          if (item.state !== "queued") throw new UsageError(`条目当前状态为 ${item.state}，只能移除 queued 条目`);
          ledger.withTransaction(() => {
            ledger.removeInboxItem(id);
            ledger.appendEvents([
              { runId: null, type: "inbox.item_removed", payload: { itemId: id, goal: item.goal }, createdAt: new Date().toISOString() },
            ]);
          });
          json(res, 200, { ok: true });
        } finally {
          ledger.close();
        }
        return;
      }

      if (method === "POST" && url.pathname === "/api/inbox/start") {
        const body = await readBody(req);
        const cwd = path.resolve(typeof body.cwd === "string" && body.cwd ? body.cwd : options.initialCwd ?? process.cwd());
        const budgetMinutes = body.budgetMinutes === undefined ? 30 : Number(body.budgetMinutes);
        if (!Number.isFinite(budgetMinutes) || budgetMinutes <= 0) throw new UsageError("budgetMinutes 必须大于 0");
        const concurrency = body.concurrency === undefined ? 1 : Number(body.concurrency);
        if (concurrency !== 1 && concurrency !== 2) throw new UsageError("concurrency 只支持 1 或 2");
        let maxCostUsd: number | undefined;
        if (body.maxCostUsd !== undefined && body.maxCostUsd !== null && body.maxCostUsd !== "") {
          maxCostUsd = Number(body.maxCostUsd);
          if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0) throw new UsageError("maxCostUsd 必须是非负数字");
        }
        let workerOverride: "native" | "codex" | "claude" | "pi" | undefined;
        if (body.worker !== undefined && body.worker !== "" && body.worker !== "default") {
          if (body.worker !== "native" && body.worker !== "codex" && body.worker !== "claude" && body.worker !== "pi") {
            throw new UsageError("worker 只支持 native、codex、claude 或 pi");
          }
          workerOverride = body.worker;
        }
        const split = (value: unknown): string[] =>
          typeof value === "string"
            ? [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))]
            : Array.isArray(value)
              ? [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean))]
              : [];
        const extraCommands = split(body.allowCommands).map((item) => normalizePolicyCommandClass(item));
        const config = loadConfig({ paths, env });
        const projectConfig = loadProjectConfig(cwd);
        let apiKey: string | undefined;
        try {
          apiKey = resolveApiKey(config, env);
        } catch (error) {
          if (!options.gatewayFactory) throw error;
        }
        const redactor = new Redactor();
        if (apiKey) redactor.register(apiKey);
        const projectCommandClasses = Object.values(projectConfig.commands)
          .map((command) => commandCacheKey(command.argv.join(" ")))
          .filter((item): item is string => item !== undefined);
        const ceiling = {
          allowProtectedPaths: split(body.allowProtected),
          allowNetwork: body.allowNetwork === true,
          allowedCommands: [...new Set([...projectCommandClasses, ...extraCommands])].sort(),
        };
        const gatewayFor = (_role: "driver" | "worker", model: string): ModelGateway =>
          options.gatewayFactory?.(model, config, apiKey) ??
          createOpenAiCompatibleGateway({
            baseUrl: config.provider["openai-compatible"].baseUrl,
            apiKey: apiKey!,
          });
        let batchIdResolve!: (id: string) => void;
        let batchIdReject!: (error: unknown) => void;
        const batchIdPromise = new Promise<string>((resolve, reject) => {
          batchIdResolve = resolve;
          batchIdReject = reject;
        });
        const batchPromise = runBatch({
          repoRoot: cwd,
          paths,
          config,
          projectConfig,
          driverModel:
            typeof body.model === "string" && body.model.trim().length > 0 ? body.model.trim() : config.models.driver,
          workerModel: config.models.worker,
          ...(workerOverride ? { workerOverride } : {}),
          gatewayFor,
          redactor,
          budgetMinutes,
          ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
          concurrency,
          ceiling,
          signal: new AbortController().signal,
          onBatchCreated: (batch) => batchIdResolve(batch.id),
        });
        batchPromise
          .then(({ batch }) => {
            broadcast({ scope: "inbox", event: { type: "batch_finished", batchId: batch.id, status: batch.status } });
          })
          .catch((error: unknown) => {
            batchIdReject(error);
            broadcast({
              scope: "inbox",
              event: { type: "batch_failed", error: error instanceof Error ? error.message : String(error) },
            });
          });
        const batchId = await batchIdPromise;
        json(res, 202, { batchId });
        return;
      }

      if (method === "GET" && url.pathname === "/api/policy") {
        const cwd = path.resolve(url.searchParams.get("cwd") ?? options.initialCwd ?? process.cwd());
        json(res, 200, { commands: loadPolicyConfig(cwd).approvals.commands });
        return;
      }

      if (method === "POST" && (url.pathname === "/api/policy/allow" || url.pathname === "/api/policy/revoke")) {
        const body = await readBody(req);
        const cwd = path.resolve(typeof body.cwd === "string" && body.cwd ? body.cwd : options.initialCwd ?? process.cwd());
        const requested = body.command ?? body.class;
        if (typeof requested !== "string") throw new UsageError("缺少命令类");
        const commandClass = normalizePolicyCommandClass(requested);
        const current = loadPolicyConfig(cwd);
        let commands: string[];
        if (url.pathname === "/api/policy/allow") {
          commands = [...new Set([...current.approvals.commands, commandClass])].sort();
        } else {
          commands = current.approvals.commands.filter((item) => item !== commandClass);
        }
        savePolicyConfig(cwd, { version: 1, approvals: { commands } });
        json(res, 200, { commands });
        return;
      }

      if (method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "access-control-allow-origin": "*",
          "x-accel-buffering": "no",
        });
        res.write(": connected\n\n");
        sseClients.add(res);
        const heartbeat = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {
            // ignore
          }
        }, 20_000);
        heartbeat.unref?.();
        req.on("close", () => {
          clearInterval(heartbeat);
          sseClients.delete(res);
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/runs") {
        const cwd = url.searchParams.get("cwd");
        const ledger = new Ledger(paths.dbFile);
        try {
          const runs = ledger
            .listRuns()
            .filter((run) => !cwd || samePath(run.repoRoot, cwd))
            .map((run) => ({
              id: run.id,
              goal: run.goal,
              repoRoot: run.repoRoot,
              status: run.status,
              phase: run.phase,
              driverModel: run.driverModel,
              createdAt: run.createdAt,
              updatedAt: run.updatedAt,
            }));
          json(res, 200, { runs });
        } finally {
          ledger.close();
        }
        return;
      }

      const runMatch = url.pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (method === "GET" && runMatch) {
        const runId = decodeURIComponent(runMatch[1]!);
        const ledger = new Ledger(paths.dbFile);
        try {
          const input = loadRunShow(ledger, runId);
          if (!input) throw new RuntimeError(`未找到 Run: ${runId}`);
          const artifacts = new ArtifactStore(paths.artifactsDir, new Redactor());
          const attempts = input.attempts.map((attempt) => {
            let evidence = null;
            let diff = null;
            let attestation = null;
            let attestationMarkdown = null;
            if (attempt.evidenceJson) {
              try {
                evidence = JSON.parse(attempt.evidenceJson) as unknown;
                const diffRef = (evidence as { diffRef?: string }).diffRef;
                if (diffRef) {
                  try {
                    diff = artifacts.readText(diffRef);
                  } catch {
                    diff = null;
                  }
                }
                try {
                  attestation = buildDeliveryAttestation({ ledger, attemptId: attempt.id, yfVersion: "0.0.1" });
                  attestationMarkdown = renderAttestationMarkdown(attestation);
                } catch {
                  attestation = null;
                  attestationMarkdown = null;
                }
              } catch {
                evidence = null;
              }
            }
            return { ...attempt, evidence, diff, attestation, attestationMarkdown };
          });
          json(res, 200, {
            run: input.run,
            flight: input.flight,
            tasks: input.tasks,
            attempts,
            events: input.events,
          });
        } finally {
          ledger.close();
        }
        return;
      }

      const attestMatch = url.pathname.match(/^\/api\/attempts\/([^/]+)\/attestation$/);
      if (method === "GET" && attestMatch) {
        const attemptId = decodeURIComponent(attestMatch[1]!);
        const ledger = new Ledger(paths.dbFile);
        try {
          const attestation = buildDeliveryAttestation({ ledger, attemptId, yfVersion: "0.0.1" });
          json(res, 200, { attestation, markdown: renderAttestationMarkdown(attestation) });
        } finally {
          ledger.close();
        }
        return;
      }

      if (method === "GET" && url.pathname === "/api/todo") {
        const ledger = new Ledger(paths.dbFile);
        try {
          json(res, 200, { items: ledger.listInboxItems() });
        } finally {
          ledger.close();
        }
        return;
      }

      if (method === "GET" && url.pathname === "/api/inbox") {
        const cwd = url.searchParams.get("cwd");
        const ledger = new Ledger(paths.dbFile);
        try {
          const batches = ledger
            .listBatches(cwd ? path.resolve(cwd) : undefined)
            .map((batch) => {
              let report = null;
              if (batch.reportJson) {
                try {
                  report = JSON.parse(batch.reportJson) as unknown;
                } catch {
                  report = null;
                }
              }
              return { ...batch, report };
            });
          json(res, 200, { batches });
        } finally {
          ledger.close();
        }
        return;
      }

      json(res, 404, { error: `未找到 API: ${method} ${url.pathname}` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const hint = error instanceof YfError ? error.hint : undefined;
      json(res, errorStatus(error), { error: message, ...(hint ? { hint } : {}) });
    }
  };

  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port ?? 0;
  const url = `http://${host}:${port}`;

  return {
    url,
    token,
    port,
    close: async () => {
      for (const client of [...sseClients]) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      for (const entry of sessions.values()) {
        entry.unsubscribe();
        entry.session.save();
      }
      sessions.clear();
      for (const entry of convoys.values()) {
        if (entry.pending) {
          const kind = entry.pending.kind;
          resolvePending(entry, defaultInteractionValue(kind));
        }
        entry.controller.abort();
      }
      convoys.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
