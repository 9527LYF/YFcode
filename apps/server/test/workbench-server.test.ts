import { afterEach, describe, expect, it } from "vitest";
import { Ledger } from "@yfcode/core";
import { startWorkbenchServer, type WorkbenchServerHandle } from "../src/workbench-server.js";
import {
  ScriptedGateway,
  dispatchCall,
  fixCalcToolCall,
  makeConvoyRepo,
  planDraft,
  planSubmitCall,
  runConvoyHarness,
  textEvents,
  toolCallEvents,
  type ConvoyRepoFixture,
} from "../../../packages/orchestrator/test/helpers.js";

const fixtures: ConvoyRepoFixture[] = [];
const handles: WorkbenchServerHandle[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await delay(25);
  }
  throw new Error("waitFor timed out");
}

function parseSse(buffer: string): Array<{
  scope: string;
  sessionId?: string;
  runId?: string;
  event: { type: string; [key: string]: unknown };
}> {
  return buffer
    .split(/\n\n/)
    .map((block) => block.trim())
    .filter((block) => block.startsWith("data: "))
    .map(
      (block) =>
        JSON.parse(block.slice(6)) as {
          scope: string;
          sessionId?: string;
          runId?: string;
          event: { type: string; [key: string]: unknown };
        },
    );
}

describe("local workbench server (HTTP + SSE)", () => {
  it("serves auth-gated chat streaming/approval/slash APIs, sessions, SSE events, and runs/evidence/attestation endpoints", async () => {
    const fixture = makeConvoyRepo();
    fixtures.push(fixture);
    // Seed a completed real-ledger run (fake models) so Runs/Evidence/Attestation endpoints have data.
    await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("完成。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      resultDecisions: [{ action: "merge" }],
    });
    const seedLedger = new Ledger(fixture.paths.dbFile);
    seedLedger.addInboxItem({ goal: "待办一", taskType: "docs", pathsHint: ["README.md"] });
    seedLedger.close();

    const gatewayQueue: ScriptedGateway[] = [
      new ScriptedGateway([textEvents("你好！我是 YFcode。")]),
      new ScriptedGateway([
        toolCallEvents("c1", "bash", { command: "node -e \"console.log('approved-ok')\"" }),
        textEvents("命令完成。"),
      ]),
    ];
    const handle = await startWorkbenchServer({
      token: "test-token",
      env: { YF_HOME: fixture.paths.home, OPENCODE_API_KEY: "sk-canary-secret-123" },
      paths: fixture.paths,
      initialCwd: fixture.repo,
      gatewayFactory: () => {
        const next = gatewayQueue.shift();
        if (!next) throw new Error("no scripted gateway left");
        return next;
      },
    });
    handles.push(handle);
    const base = handle.url;
    const headers = { "content-type": "application/json", "x-yf-token": "test-token" };
    const getJson = async (route: string) => {
      const response = await fetch(`${base}${route}`, { headers: { "x-yf-token": "test-token" } });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const postJson = async (route: string, body: unknown) => {
      const response = await fetch(`${base}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };

    expect((await fetch(`${base}/api/health`)).status).toBe(200);
    expect((await fetch(`${base}/api/sessions`)).status).toBe(401);
    const project = await postJson("/api/open", { cwd: fixture.repo });
    expect(project.status).toBe(200);
    expect(project.body).toMatchObject({ cwd: fixture.repo, branch: "main" });
    expect((await getJson("/api/sessions?cwd=" + encodeURIComponent(fixture.repo))).body.sessions).toEqual([]);

    // SSE stream
    const abort = new AbortController();
    const sseResponse = await fetch(`${base}/api/events?token=test-token`, { signal: abort.signal });
    expect(sseResponse.headers.get("content-type")).toContain("text/event-stream");
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
        }
      } catch {
        // aborted at test end
      }
    })();

    const started = await postJson("/api/chat/start", { cwd: fixture.repo });
    const sessionId = started.body.sessionId as string;
    expect(sessionId).toMatch(/^session_/);
    expect(started.body.transcript).toEqual([]);
    const send = await postJson(`/api/chat/${sessionId}/send`, { text: "你好" });
    expect(send.status).toBe(202);
    await waitFor(() => parseSse(sseBuffer).some((item) => item.sessionId === sessionId && item.event.type === "assistant_message"));
    const helloEvents = parseSse(sseBuffer).filter((item) => item.sessionId === sessionId);
    expect(helloEvents.some((item) => item.event.type === "approval_requested")).toBe(false);
    expect(helloEvents.some((item) => item.event.type === "tool_started")).toBe(false);
    const hello = await getJson(`/api/chat/${sessionId}`);
    expect(hello.body.state).toMatchObject({ turns: 1, running: false });
    expect(hello.body.transcript).toEqual([
      { role: "user", text: "你好" },
      { role: "assistant", text: "你好！我是 YFcode。" },
    ]);

    // Slash command + model switch
    const modelChange = await postJson(`/api/chat/${sessionId}/slash`, { input: "/model other-model" });
    expect(modelChange.status).toBe(200);
    expect((modelChange.body.state as { model: string }).model).toBe("other-model");

    // Second session: approval round-trip via SSE + POST /approval
    const second = await postJson("/api/chat/start", { cwd: fixture.repo });
    const session2 = second.body.sessionId as string;
    await postJson(`/api/chat/${session2}/send`, { text: "运行命令" });
    await waitFor(() =>
      parseSse(sseBuffer).some((item) => item.sessionId === session2 && item.event.type === "approval_requested"),
    );
    const approval = parseSse(sseBuffer).find(
      (item) => item.sessionId === session2 && item.event.type === "approval_requested",
    )!;
    const requestId = approval.event.requestId as string;
    expect((await getJson(`/api/chat/${session2}`)).body.state).toMatchObject({ pendingApproval: true });
    const decided = await postJson(`/api/chat/${session2}/approval`, { requestId, decision: "allow_once" });
    expect(decided.body.ok).toBe(true);
    await waitFor(() => parseSse(sseBuffer).some((item) => item.sessionId === session2 && item.event.type === "turn_finished"));
    expect((await getJson(`/api/chat/${session2}`)).body.transcript).toEqual([
      { role: "user", text: "运行命令" },
      { role: "assistant", text: "命令完成。" },
    ]);

    // Persisted sessions list
    const sessions = await getJson("/api/sessions?cwd=" + encodeURIComponent(fixture.repo));
    expect((sessions.body.sessions as Array<{ id: string }>).map((item) => item.id)).toEqual(
      expect.arrayContaining([sessionId, session2]),
    );

    // Runs / run detail with evidence + diff + attestation Markdown
    const runs = await getJson("/api/runs?cwd=" + encodeURIComponent(fixture.repo));
    const runList = runs.body.runs as Array<{ id: string }>;
    expect(runList).toHaveLength(1);
    const detail = await getJson(`/api/runs/${runList[0]!.id}`);
    const attempts = detail.body.attempts as Array<{
      evidence: { verdict: string } | null;
      diff: string | null;
      attestationMarkdown: string | null;
    }>;
    expect(attempts[0]!.evidence?.verdict).toBe("verified");
    expect(attempts[0]!.diff).toContain("+exports.add = (a, b) => a + b;");
    expect(attempts[0]!.attestationMarkdown).toContain("## YFcode Verified Delivery");
    const attestation = await getJson(`/api/attempts/${(detail.body.attempts as Array<{ id: string }>)[0]!.id}/attestation`);
    expect((attestation.body.attestation as { bundleDigest: string }).bundleDigest).toMatch(/^sha256:/);

    // Todo / Inbox read APIs
    const todo = await getJson("/api/todo");
    expect(todo.body.items).toEqual([expect.objectContaining({ goal: "待办一", state: "queued" })]);
    const inbox = await getJson("/api/inbox?cwd=" + encodeURIComponent(fixture.repo));
    expect(Array.isArray(inbox.body.batches)).toBe(true);

    abort.abort();
    await pump;
  });

  it("runs an interactive Convoy over SSE: PlanCard approve, worker approval, ResultCard merge -> completed verified run", async () => {
    const fixture = makeConvoyRepo();
    fixtures.push(fixture);
    const workerGateway = new ScriptedGateway([
      fixCalcToolCall("w1"),
      toolCallEvents("w2", "bash", { command: "node -e \"console.log('ok')\"" }),
      textEvents("已修复。"),
    ]);
    const driverGateway = new ScriptedGateway([
      planSubmitCall(planDraft()),
      dispatchCall(),
      textEvents("任务完成。"),
    ]);
    let gatewayCall = 0;
    const handle = await startWorkbenchServer({
      token: "convoy-token",
      env: { YF_HOME: fixture.paths.home, OPENCODE_API_KEY: "sk-canary-secret-123" },
      paths: fixture.paths,
      initialCwd: fixture.repo,
      gatewayFactory: () => (gatewayCall++ === 0 ? workerGateway : driverGateway),
    });
    handles.push(handle);
    const base = handle.url;
    const headers = { "content-type": "application/json", "x-yf-token": "convoy-token" };
    const abort = new AbortController();
    const sseResponse = await fetch(`${base}/api/events?token=convoy-token`, { signal: abort.signal });
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
        }
      } catch {
        // aborted
      }
    })();
    const startResponse = await fetch(`${base}/api/convoy/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cwd: fixture.repo, goal: "修复 add 函数并让测试通过", worker: "native" }),
    });
    expect(startResponse.status).toBe(202);
    const started = (await startResponse.json()) as { runId: string; status: string };
    const runId = started.runId;
    expect(runId).toMatch(/^run_/);
    const eventsForRun = () => parseSse(sseBuffer).filter((item) => item.scope === "convoy" && item.runId === runId);
    const nextInteraction = async (kind: string) => {
      await waitFor(() => eventsForRun().some((item) => item.event.type === "interaction_requested" && item.event.kind === kind));
      const found = [...eventsForRun()]
        .reverse()
        .find((item) => item.event.type === "interaction_requested" && item.event.kind === kind)!;
      return found.event;
    };
    // PlanCard
    const planInteraction = await nextInteraction("plan");
    expect(planInteraction.interactionId).toBeTruthy();
    expect((planInteraction.payload as { contract: { taskId: string } }).contract.taskId).toBe("T1");
    const planReply = await fetch(`${base}/api/convoy/${runId}/interact`, {
      method: "POST",
      headers,
      body: JSON.stringify({ interactionId: planInteraction.interactionId, value: { approved: true } }),
    });
    expect(planReply.status).toBe(200);
    // Worker bash approval
    const approvalInteraction = await nextInteraction("approval");
    expect((approvalInteraction.payload as { command: string }).command).toContain("console.log");
    await fetch(`${base}/api/convoy/${runId}/interact`, {
      method: "POST",
      headers,
      body: JSON.stringify({ interactionId: approvalInteraction.interactionId, value: { decision: "allow_once" } }),
    });
    // ResultCard
    const resultInteraction = await nextInteraction("result");
    expect((resultInteraction.payload as { verdict: string }).verdict).toBe("verified");
    const mergeReply = await fetch(`${base}/api/convoy/${runId}/interact`, {
      method: "POST",
      headers,
      body: JSON.stringify({ interactionId: resultInteraction.interactionId, value: { action: "merge" } }),
    });
    expect(mergeReply.status).toBe(200);
    await waitFor(() => eventsForRun().some((item) => item.event.type === "finished"));
    const finished = eventsForRun().find((item) => item.event.type === "finished")!;
    expect((finished.event.result as { status: string }).status).toBe("completed");
    const detailResponse = await fetch(`${base}/api/runs/${runId}`, { headers: { "x-yf-token": "convoy-token" } });
    const detail = (await detailResponse.json()) as { run: { status: string }; attempts: Array<{ evidence: { verdict: string } }> };
    expect(detail.run.status).toBe("completed");
    expect(detail.attempts[0]!.evidence.verdict).toBe("verified");
    // Reject stale interaction
    const stale = await fetch(`${base}/api/convoy/${runId}/interact`, {
      method: "POST",
      headers,
      body: JSON.stringify({ interactionId: planInteraction.interactionId, value: { approved: true } }),
    });
    expect(stale.status).toBe(409);
    abort.abort();
    await pump;
  });

  it("supports desktop inbox operations (add/remove todo, policy whitelist, start batch) with SSE batch finish", async () => {
    const fixture = makeConvoyRepo();
    fixtures.push(fixture);
    const workerGateway = new ScriptedGateway([fixCalcToolCall("w1"), textEvents("已修复。")]);
    const driverGateway = new ScriptedGateway([
      planSubmitCall(planDraft()),
      dispatchCall(),
      textEvents("批量任务完成。"),
    ]);
    let call = 0;
    const handle = await startWorkbenchServer({
      token: "inbox-token",
      env: { YF_HOME: fixture.paths.home, OPENCODE_API_KEY: "sk-canary-secret-123" },
      paths: fixture.paths,
      initialCwd: fixture.repo,
      gatewayFactory: () => (call++ % 2 === 0 ? workerGateway : driverGateway),
    });
    handles.push(handle);
    const base = handle.url;
    const headers = { "content-type": "application/json", "x-yf-token": "inbox-token" };
    const post = async (route: string, body: unknown) => {
      const response = await fetch(`${base}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    // add two todo items, remove one
    const added1 = await post("/api/todo/add", { goal: "修复 add 函数", taskType: "bugfix", pathsHint: "src/**" });
    expect(added1.status).toBe(200);
    const item1 = (added1.body.item as { id: string; state: string; pathsHint: string[] });
    expect(item1.state).toBe("queued");
    expect(item1.pathsHint).toEqual(["src/**"]);
    const added2 = await post("/api/todo/add", { goal: "临时任务", taskType: "docs", pathsHint: "README.md" });
    const item2 = (added2.body.item as { id: string });
    expect((await post("/api/todo/remove", { id: item2.id })).status).toBe(200);
    // policy allow/revoke
    expect((await post("/api/policy/allow", { cwd: fixture.repo, command: "pnpm test" })).body.commands).toEqual(["pnpm test"]);
    expect((await post("/api/policy/revoke", { cwd: fixture.repo, command: "pnpm test" })).body.commands).toEqual([]);
    // SSE for batch finish
    const abort = new AbortController();
    const sseResponse = await fetch(`${base}/api/events?token=inbox-token`, { signal: abort.signal });
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
        }
      } catch {
        // aborted
      }
    })();
    const startBatch = await post("/api/inbox/start", {
      cwd: fixture.repo,
      budgetMinutes: 10,
      concurrency: 1,
      allowProtected: "",
      allowNetwork: false,
      allowCommands: "",
      worker: "native",
    });
    expect(startBatch.status).toBe(202);
    expect((startBatch.body.batchId as string)).toMatch(/^batch_/);
    await waitFor(() => parseSse(sseBuffer).some((item) => item.scope === "inbox" && item.event.type === "batch_finished"), 10_000);
    const inboxResponse = await fetch(`${base}/api/inbox?cwd=${encodeURIComponent(fixture.repo)}`, { headers: { "x-yf-token": "inbox-token" } });
    const inbox = (await inboxResponse.json()) as { batches: Array<{ id: string; report: { totals: { merged: number } } }> };
    expect(inbox.batches[0]!.id).toBe(startBatch.body.batchId);
    expect(inbox.batches[0]!.report.totals.merged).toBe(1);
    const todoResponse = await fetch(`${base}/api/todo`, { headers: { "x-yf-token": "inbox-token" } });
    const todo = (await todoResponse.json()) as { items: Array<{ id: string; state: string }> };
    expect(todo.items.find((item) => item.id === item1.id)?.state).toBe("merged");
    abort.abort();
    await pump;
  });
});
