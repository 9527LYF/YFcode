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
  loadProjectConfig,
  Redactor,
  resolveApiKey,
  resolveYfPaths,
  RuntimeError,
  UsageError,
  YfError,
  type YfConfig,
  type YfPaths,
} from "@yfcode/core";
import { createOpenAiCompatibleGateway, type ModelGateway } from "@yfcode/engine";
import {
  AgentShellSession,
  buildDeliveryAttestation,
  listAgentSessions,
  loadRunShow,
  readAgentSession,
  renderAttestationMarkdown,
  type AgentShellEvent,
  type PersistedAgentSession,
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
  const sseClients = new Set<http.ServerResponse>();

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
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
