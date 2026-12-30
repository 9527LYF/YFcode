import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FlightState } from "@yfcode/contracts";
import { Ledger, savePolicyConfig, SessionLog, UsageError } from "@yfcode/core";
import type { ModelStreamEvent } from "@yfcode/engine";
import { normalizeContractAllowedCommands, runConvoy } from "../src/index.js";
import {
  ScriptedGateway,
  dispatchCall,
  fakeWorkerRunner,
  fixCalcToolCall,
  makeConvoyRepo,
  planDraft,
  planSubmitCall,
  runConvoyHarness,
  textEvents,
  toolCallEvents,
  type ConvoyRepoFixture,
} from "./helpers.js";

const fixtures: ConvoyRepoFixture[] = [];
function repo(): ConvoyRepoFixture {
  const fixture = makeConvoyRepo();
  fixtures.push(fixture);
  return fixture;
}
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function multiToolEvents(calls: Array<{ id: string; name: string; arguments: unknown }>): ModelStreamEvent[] {
  return [
    ...calls.map((call) => ({ type: "tool-call" as const, id: call.id, name: call.name, arguments: call.arguments })),
    { type: "usage", inputTokens: 15, outputTokens: 8 },
    { type: "finish", reason: "tool-calls" },
  ];
}

function openLedger(fixture: ConvoyRepoFixture): Ledger {
  return new Ledger(fixture.paths.dbFile);
}

function commitFile(fixture: ConvoyRepoFixture, relativePath: string, content: string): void {
  const file = path.join(fixture.repo, relativePath);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
  spawnSync("git", ["-c", "user.name=tester", "-c", "user.email=tester@example.com", "add", "-A"], { cwd: fixture.repo });
  const result = spawnSync(
    "git",
    ["-c", "user.name=tester", "-c", "user.email=tester@example.com", "commit", "-m", `add ${relativePath}`],
    { cwd: fixture.repo, encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(`git commit failed: ${result.stderr}`);
}

describe("Convoy orchestration (native worker)", () => {
  it("normalizes contract allowedCommands: project command names map to their command class keys", () => {
    const fixture = repo();
    expect(normalizeContractAllowedCommands(["test", " NODE   scripts/noop.js ", "test"], fixture.projectConfig)).toEqual([
      "node scripts/noop.js",
      "node tests/calc.test.js",
    ]);
  });

  it("happy path: read-only driver plans, user approves, native worker fixes in a worktree, verifier passes, user merges", async () => {
    const fixture = repo();
    const { result, driverGateway, workerGateway, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("已修复 add，验证通过并合并。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复 add，并确认测试通过。")],
      resultDecisions: [{ action: "merge" }],
    });

    expect(result.exitCode).toBe(0);
    expect(result.status).toBe("completed");
    expect(result.phase).toBe("completed");
    expect(result.evidence?.verdict).toBe("verified");
    expect(result.attempts).toHaveLength(1);

    // Driver tool registry is read-only + orchestration only.
    const driverTools = driverGateway.requests[0]!.tools.map((tool) => tool.name);
    expect(driverTools).toEqual(["repo_read", "repo_glob", "repo_grep", "plan_submit", "task_dispatch", "evidence_read", "ask_user"]);
    for (const forbidden of ["write_file", "edit_file", "bash", "read_file"]) expect(driverTools).not.toContain(forbidden);
    expect(workerGateway.requests[0]!.tools.map((tool) => tool.name)).toEqual(["read_file", "write_file", "edit_file", "glob", "grep", "bash"]);

    // Cards shown to the user.
    expect(logs.planInputs).toHaveLength(1);
    expect(logs.planInputs[0]!.cardText).toContain("Plan");
    expect(logs.planInputs[0]!.cardText).toContain("修复 add 函数");
    expect(logs.planInputs[0]!.cardText).toContain("Worker：native");
    expect(logs.resultInputs).toHaveLength(1);
    expect(logs.resultInputs[0]!.verdict).toBe("verified");
    expect(logs.resultInputs[0]!.cardText).toContain("VERIFIED");
    expect(logs.resultInputs[0]!.cardText).toContain("src/calc.js");
    expect(logs.resultInputs[0]!.cardText).toContain("✓ test");

    const evidence = result.evidence!;
    expect(evidence.verification.verdict).toBe("pass");
    expect(evidence.verification.commands).toHaveLength(1);
    expect(evidence.verification.commands[0]).toMatchObject({ name: "test", exitCode: 0, timedOut: false });
    expect(evidence.verification.scopeCheck).toEqual({ withinAllowed: true, violations: [], touchedProtected: [] });
    expect(evidence.changedFiles).toEqual([{ path: "src/calc.js", status: "modified", additions: 1, deletions: 1 }]);
    // Worker made two model calls: edit_file (12 in / 5 out) + final summary (10 in / 4 out).
    expect(evidence.cost).toEqual({ tokensIn: 22, tokensOut: 9 });
    expect(evidence.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(evidence.branch).toBe(`yf/${result.runId.slice(4, 8)}/T1/${result.attempts[0]!.id}`);

    // The user's checkout was never modified by the worker or by merging.
    expect(readFileSync(path.join(fixture.repo, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");
    expect(readFileSync(path.join(fixture.repo, "README.md"), "utf8")).toBe("# demo repo\n");

    const ledger = openLedger(fixture);
    try {
      const run = ledger.getRun(result.runId)!;
      expect(run.status).toBe("completed");
      expect(run.phase).toBe("completed");
      const flight = JSON.parse(run.flightJson!) as FlightState;
      expect(flight.phase).toBe("completed");
      expect(flight.contracts).toHaveLength(1);
      expect(flight.contracts[0]!.worker.kind).toBe("native");
      expect(flight.contracts[0]!.scope.mustNotEdit).toEqual([".yf/**", "package.json"]);
      expect(flight.attempts).toMatchObject([{ taskId: "T1", status: "verified", workerKind: "native", evidenceId: evidence.id }]);
      expect(flight.pending).toBeNull();
      expect(flight.decisions.map((decision) => decision.type)).toEqual(["plan.approved", "task.dispatched", "task.settled", "decision.accepted"]);

      const task = ledger.listTasksByRun(result.runId)[0]!;
      expect(task.status).toBe("merged");
      expect(JSON.parse(task.contractJson!).frozenDigest).toMatch(/^sha256:/);
      const attempt = ledger.getAttempt(result.attempts[0]!.id)!;
      expect(attempt.status).toBe("verified");
      expect(attempt.workerKind).toBe("native");
      expect(attempt.headCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(attempt.worktreePath).toContain(result.runId.slice(4, 8));

      const events = ledger.listEvents({ runId: result.runId });
      const types = events.map((event) => event.type);
      for (const expected of [
        "run.created",
        "plan.proposed",
        "contract.frozen",
        "attempt.created",
        "deliverable.collected",
        "verify.finished",
        "evidence.created",
        "decision.accepted",
        "merge.completed",
        "flight.updated",
      ]) {
        expect(types).toContain(expected);
      }
      expect(events.map((event) => event.seq)).toEqual([...events.map((event) => event.seq)].sort((a, b) => a - b));
      const mergeEvent = events.find((event) => event.type === "merge.completed")!;
      const integrationWorktree = mergeEvent.payload.integrationWorktreePath as string;
      expect(integrationWorktree).toContain(path.join("integration"));
      expect(readFileSync(path.join(integrationWorktree, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a + b;\n");
      expect(mergeEvent.payload.integrationBranch).toBe(`yf/integration/${result.runId.slice(4, 8)}`);
      // The worker's session and the driver's session are separate JSONL files.
      const sessionFiles = ledger.listEvents({ runId: result.runId }).length > 0 ? fixture.paths.sessionsDir : "";
      expect(readdirSync(sessionFiles).length).toBeGreaterThanOrEqual(2);
    } finally {
      ledger.close();
    }
  });

  it("returns a rejected plan reason to the driver so it can revise and resubmit", async () => {
    const fixture = repo();
    const narrow = planDraft({ allowedPaths: ["src/calc.js"] });
    const wider = planDraft({ allowedPaths: ["src/**", "tests/**"] });
    const { result, driverGateway, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(narrow, "p1"), planSubmitCall(wider, "p2"), dispatchCall(), textEvents("已按用户的反馈扩大范围并完成。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      planDecisions: [{ approved: false, reason: "范围太窄，测试目录也应该允许修改" }, { approved: true }],
      resultDecisions: [{ action: "save" }],
    });
    expect(result.exitCode).toBe(0);
    expect(result.status).toBe("result_ready");
    expect(result.evidence?.verdict).toBe("verified");
    expect(logs.planInputs).toHaveLength(2);
    expect(logs.planInputs[0]!.contract.scope.allowedPaths).toEqual(["src/calc.js"]);
    expect(logs.planInputs[1]!.contract.scope.allowedPaths).toEqual(["src/**", "tests/**"]);
    // Second driver request saw the rejection reason in the tool result.
    const secondRequestMessages = driverGateway.requests[1]!.messages;
    expect(JSON.stringify(secondRequestMessages)).toContain("范围太窄");
    const ledger = openLedger(fixture);
    try {
      const events = ledger.listEvents({ runId: result.runId });
      expect(events.filter((event) => event.type === "plan.proposed")).toHaveLength(2);
      expect(events.filter((event) => event.type === "contract.frozen")).toHaveLength(1);
      expect(ledger.getRun(result.runId)?.status).toBe("result_ready");
      expect(ledger.listTasksByRun(result.runId)[0]?.status).toBe("verified");
    } finally {
      ledger.close();
    }
  });

  it("rejects empty diffs without running verification commands", async () => {
    const fixture = repo();
    const { result, workerGateway, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("Worker 没有做任何修改，结果为 rejected。")],
      workerScript: [textEvents("我认为不需要修改。")],
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.exitCode).toBe(0);
    expect(result.status).toBe("cancelled");
    expect(result.evidence?.verdict).toBe("rejected");
    expect(result.evidence?.verification.verdict).toBe("fail");
    expect(result.evidence?.verification.commands).toEqual([]);
    expect(result.evidence?.changedFiles).toEqual([]);
    expect(logs.resultInputs[0]!.cardText).toContain("REJECTED");
    expect(workerGateway.requests).toHaveLength(1);
  });

  it("marks failing verification commands as rejected with evidence tails", async () => {
    const fixture = repo();
    const wrongFix = toolCallEvents("w1", "edit_file", {
      path: "src/calc.js",
      oldString: "exports.add = (a, b) => a - b;",
      newString: "exports.add = (a, b) => a * b;",
    });
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("验证失败，我如实汇报。")],
      workerScript: [wrongFix, textEvents("改成了乘法，未跑测试。")],
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("rejected");
    expect(result.evidence?.verification.verdict).toBe("fail");
    const command = result.evidence?.verification.commands[0];
    expect(command).toMatchObject({ name: "test", exitCode: 1, timedOut: false });
    expect(command?.stderrTail ?? "").toContain("add(2,3) should be 5");
    expect(command?.logRef).toMatch(/^artifact:\/\/sha256\//);
    expect(logs.resultInputs[0]!.cardText).toContain("✗ test");
    // Driver received the failing evidence summary in the tool result.
    const driverMessages = JSON.stringify(logs.resultInputs[0]!.evidence);
    expect(driverMessages).toContain("rejected");
  });

  it("flags out-of-scope changes as needs_review and allows an explicit override merge", async () => {
    const fixture = repo();
    const approvals: Array<{ command?: string; danger: boolean }> = [];
    const workerStep = multiToolEvents([
      {
        id: "w1",
        name: "edit_file",
        arguments: {
          path: "src/calc.js",
          oldString: "exports.add = (a, b) => a - b;",
          newString: "exports.add = (a, b) => a + b;",
        },
      },
      { id: "w2", name: "bash", arguments: { command: "node scripts/write-readme.js" } },
    ]);
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("测试通过但存在越界改动 README.md，需人工确认。")],
      workerScript: [workerStep, textEvents("已修复，并顺手改了 README。")],
      approver: async (request) => {
        approvals.push({ ...(request.command ? { command: request.command } : {}), danger: request.danger });
        return "allow_once";
      },
      resultDecisions: [{ action: "merge_override", reason: "人工确认合并" }],
    });
    expect(approvals).toEqual([{ command: "node scripts/write-readme.js", danger: false }]);
    expect(result.evidence?.verdict).toBe("needs_review");
    expect(result.evidence?.verification.verdict).toBe("needs_review");
    expect(result.evidence?.verification.scopeCheck).toEqual({ withinAllowed: false, violations: ["README.md"], touchedProtected: [] });
    expect(result.evidence?.verification.commands[0]?.exitCode).toBe(0);
    expect(logs.resultInputs[0]!.verdict).toBe("needs_review");
    expect(logs.resultInputs[0]!.cardText).toContain("NEEDS_REVIEW");
    expect(result.status).toBe("completed");
    const ledger = openLedger(fixture);
    try {
      const types = ledger.listEvents({ runId: result.runId }).map((event) => event.type);
      expect(types).toContain("decision.override");
      expect(types).toContain("merge.completed");
    } finally {
      ledger.close();
    }
  });

  it("refuses a plain merge for needs_review and requires merge_override", async () => {
    const fixture = repo();
    const workerStep = multiToolEvents([
      {
        id: "w1",
        name: "edit_file",
        arguments: {
          path: "src/calc.js",
          oldString: "exports.add = (a, b) => a - b;",
          newString: "exports.add = (a, b) => a + b;",
        },
      },
      { id: "w2", name: "bash", arguments: { command: "node scripts/write-readme.js" } },
    ]);
    await expect(
      runConvoyHarness(fixture, {
        driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("完成。")],
        workerScript: [workerStep, textEvents("已修复并改了 README。")],
        approver: async () => "allow_once",
        resultDecisions: [{ action: "merge" }],
      }),
    ).rejects.toBeInstanceOf(UsageError);
  });

  it("marks a passing result without verification commands as needs_review", async () => {
    const fixture = repo();
    const { result } = await runConvoyHarness(fixture, {
      driverScript: [
        planSubmitCall(planDraft({ verificationCommands: [] })),
        dispatchCall(),
        textEvents("没有可执行验证命令，需人工确认。"),
      ],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("needs_review");
    expect(result.evidence?.verification.verdict).toBe("needs_review");
    expect(result.evidence?.verification.commands).toEqual([]);
    expect(result.evidence?.verification.scopeCheck.withinAllowed).toBe(true);
  });

  it("classifies an unstartable verification command as an infrastructure error", async () => {
    const fixture = repo();
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft({ verificationCommands: ["badcmd"] })), dispatchCall(), textEvents("验证基础设施错误。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("无法启动验证命令 badcmd");
    expect(result.evidence?.verification.commands[0]).toMatchObject({ name: "badcmd", exitCode: null, timedOut: false });
    expect(logs.resultInputs[0]!.cardText).toContain("ERROR");
    expect(logs.resultInputs[0]!.cardText).toContain("基础设施错误");
  });

  it("rework: a rejected attempt can be sent back with feedback, creating a second attempt that gets verified and merged", async () => {
    const fixture = repo();
    const wrongFix = toolCallEvents("w1", "edit_file", {
      path: "src/calc.js",
      oldString: "exports.add = (a, b) => a - b;",
      newString: "exports.add = (a, b) => a * b;",
    });
    const { result, driverGateway, workerGateway, logs } = await runConvoyHarness(fixture, {
      driverScript: [
        planSubmitCall(planDraft()),
        dispatchCall("T1", undefined, "d1"),
        textEvents("第一次验证未通过，等待用户决定。"),
        dispatchCall("T1", "应该改成加法 a + b，而不是乘法", "d2"),
        textEvents("已按反馈让 Worker 重做并验证通过。"),
      ],
      workerScript: [wrongFix, textEvents("改成了乘法。"), fixCalcToolCall("w2"), textEvents("已改成加法并通过测试。")],
      resultDecisions: [{ action: "rework", reason: "实现不对，应该是加法" }, { action: "merge" }],
    });

    expect(result.exitCode).toBe(0);
    expect(result.status).toBe("completed");
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts.map((attempt) => attempt.status)).toEqual(["rejected", "verified"]);
    expect(logs.resultInputs.map((input) => input.verdict)).toEqual(["rejected", "verified"]);
    expect(logs.resultInputs[0]!.cardText).not.toBe(logs.resultInputs[1]!.cardText);
    expect(driverGateway.requests).toHaveLength(5);
    expect(workerGateway.requests).toHaveLength(4);
    // The rework feedback reached the worker's system prompt on the second attempt.
    const secondAttemptMessages = workerGateway.requests[2]!.messages;
    expect(JSON.stringify(secondAttemptMessages[0])).toContain("应该改成加法 a + b，而不是乘法");
    // Driver got the user's rework reason as the next user turn.
    const reworkTurn = driverGateway.requests[3]!;
    expect(JSON.stringify(reworkTurn.messages.at(-1))).toContain("实现不对，应该是加法");

    const ledger = openLedger(fixture);
    try {
      const events = ledger.listEvents({ runId: result.runId });
      expect(events.filter((event) => event.type === "decision.rework")).toHaveLength(1);
      expect(events.filter((event) => event.type === "contract.frozen")).toHaveLength(1);
      expect(events.filter((event) => event.type === "verify.finished")).toHaveLength(2);
      const flight = JSON.parse(ledger.getRun(result.runId)!.flightJson!) as FlightState;
      expect(flight.contracts).toHaveLength(1);
      expect(flight.attempts.map((attempt) => attempt.status)).toEqual(["rejected", "verified"]);
      expect(ledger.listTasksByRun(result.runId)[0]?.status).toBe("merged");
    } finally {
      ledger.close();
    }
  });

  it("rejects unregistered tools from the driver, logs tool.rejected, and leaves the repo untouched", async () => {
    const fixture = repo();
    const { result, driverGateway } = await runConvoyHarness(fixture, {
      driverScript: [
        toolCallEvents("hack", "write_file", { path: "src/calc.js", content: "exports.add = () => 'hacked';\n" }),
        planSubmitCall(planDraft()),
        dispatchCall(),
        textEvents("已通过 Worker 完成修复。"),
      ],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      resultDecisions: [{ action: "save" }],
    });
    expect(result.evidence?.verdict).toBe("verified");
    // Overreach attempt produced a tool error result fed back to the model, not a file write.
    const secondRequest = JSON.stringify(driverGateway.requests[1]!.messages);
    expect(secondRequest).toContain("未注册的工具: write_file");
    expect(readFileSync(path.join(fixture.repo, "src", "calc.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");
    const sessionFiles = readdirSync(fixture.paths.sessionsDir);
    let driverRejected = false;
    for (const file of sessionFiles) {
      const log = new SessionLog(path.join(fixture.paths.sessionsDir, file), file.replace(/\.jsonl$/, ""), fixture.redactor);
      const entries = log.readAll();
      if (entries[0]?.type === "session.started" && (entries[0].payload as { mode?: string }).mode === "driver") {
        if (entries.some((entry) => entry.type === "tool.rejected")) driverRejected = true;
      }
    }
    expect(driverRejected).toBe(true);
  });

  it("supports ask_user from the driver and passes the answer back as a tool result", async () => {
    const fixture = repo();
    const asked: string[] = [];
    const driverGateway = new ScriptedGateway([
      toolCallEvents("q1", "ask_user", { question: "应该保持 API 不变吗？", options: ["是", "否"] }),
      planSubmitCall(planDraft()),
      dispatchCall(),
      textEvents("已按你的确认完成。"),
    ]);
    const workerGateway = new ScriptedGateway([fixCalcToolCall(), textEvents("已修复。")]);
    const result = await runConvoy({
      repoRoot: fixture.repo,
      goal: "修复 add 并保持 API 不变",
      paths: fixture.paths,
      config: fixture.config,
      projectConfig: fixture.projectConfig,
      driverModel: "fake-driver",
      workerModel: "fake-worker",
      gatewayFor: (role) => (role === "driver" ? driverGateway : workerGateway),
      redactor: fixture.redactor,
      callbacks: {
        confirmPlan: async () => ({ approved: true }),
        decideResult: async () => ({ action: "save" }),
        askUser: async (input) => {
          asked.push(input.question);
          return "是，保持 API 不变";
        },
      },
    });
    expect(asked).toEqual(["应该保持 API 不变吗？"]);
    expect(result.evidence?.verdict).toBe("verified");
    expect(JSON.stringify(driverGateway.requests[2]!.messages)).toContain("用户回答：是，保持 API 不变");
  });

  it("works with an injected external runner (codex kind) and reports worker failures as error evidence", async () => {
    const fixture = repo();
    const runner = fakeWorkerRunner({ status: "failed", summary: "adapter crashed", durationMs: 5, error: "adapter crashed" });
    const { result, workerGateway, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft({ workerKind: "codex" })), dispatchCall(), textEvents("Worker 失败，未产生交付。")],
      workerScript: [],
      extraWorkerRunners: { codex: runner },
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(workerGateway.requests).toHaveLength(0);
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("Worker 未正常完成（failed）");
    expect(logs.resultInputs[0]!.evidence.id).toBe(result.evidence?.id);
    expect(existsSync(path.join(fixture.repo, "src", "calc.js"))).toBe(true);
  });

  it("runs the optional project setup command in the worktree and reports setup failure as error evidence", async () => {
    const fixture = repo();
    fixture.projectConfig = { ...fixture.projectConfig, setup: { argv: [process.execPath, "-e", "process.exit(4)"], timeoutSec: 30 } };
    const { result, workerGateway, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("setup 失败，没有派发给 Worker。")],
      workerScript: [],
      retry: { maxAutoRetries: 0, fallbackToNative: true },
      resultDecisions: [{ action: "abandon" }],
    });
    expect(workerGateway.requests).toHaveLength(0);
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("工作区 setup 失败");
    expect(result.evidence?.verification.infraError).toContain("退出码 4");
    expect(logs.resultInputs[0]!.verdict).toBe("error");
    const ledger = openLedger(fixture);
    try {
      const events = ledger.listEvents({ runId: result.runId });
      expect(events.some((event) => event.type === "worker.event" && event.payload.kind === "workspace_setup" && event.payload.exitCode === 4)).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it("restores setup dependencies from cache for a second attempt instead of re-running setup", async () => {
    const fixture = repo();
    const counterFile = path.join(fixture.base, "setup-count.txt");
    mkdirSync(path.join(fixture.repo, "scripts"), { recursive: true });
    writeFileSync(
      path.join(fixture.repo, "scripts", "setup-cache.js"),
      [
        "const fs = require('node:fs');",
        "fs.appendFileSync(process.argv[2], 'x');",
        "fs.mkdirSync('node_modules/dep', { recursive: true });",
        "fs.writeFileSync('node_modules/dep/index.js', 'module.exports = 42;\\n');",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(path.join(fixture.repo, ".gitignore"), "node_modules/\n", "utf8");
    spawnSync("git", ["-c", "user.name=tester", "-c", "user.email=tester@example.com", "add", "-A"], { cwd: fixture.repo });
    spawnSync("git", ["-c", "user.name=tester", "-c", "user.email=tester@example.com", "commit", "-m", "add setup script"], {
      cwd: fixture.repo,
      encoding: "utf8",
    });
    fixture.projectConfig = {
      ...fixture.projectConfig,
      setup: { argv: [process.execPath, "scripts/setup-cache.js", counterFile], timeoutSec: 30 },
    };
    const wrongFix = toolCallEvents("w1", "edit_file", {
      path: "src/calc.js",
      oldString: "exports.add = (a, b) => a - b;",
      newString: "exports.add = (a, b) => a * b;",
    });
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [
        planSubmitCall(planDraft()),
        dispatchCall("T1", undefined, "d1"),
        textEvents("第一次验证失败。"),
        dispatchCall("T1", "请改成加法", "d2"),
        textEvents("第二次通过。"),
      ],
      workerScript: [wrongFix, textEvents("改成了乘法。"), fixCalcToolCall("w2"), textEvents("改成了加法。")],
      resultDecisions: [{ action: "rework", reason: "测试失败，请改成加法" }, { action: "merge" }],
    });
    expect(result.status).toBe("completed");
    expect(logs.resultInputs.map((input) => input.verdict)).toEqual(["rejected", "verified"]);
    expect(readFileSync(counterFile, "utf8")).toBe("x");
    const ledger = openLedger(fixture);
    try {
      const setupEvents = ledger
        .listEvents({ runId: result.runId })
        .filter((event) => event.type === "worker.event" && event.payload.kind === "workspace_setup");
      expect(setupEvents).toHaveLength(2);
      expect(setupEvents[0]!.payload.source).toBe("executed");
      expect(setupEvents[0]!.payload.cacheSaved).toBe(true);
      expect(setupEvents[1]!.payload.source).toBe("cache");
      expect(setupEvents[1]!.payload.restoredDirs).toEqual(["node_modules"]);
    } finally {
      ledger.close();
    }
  });

  it("freezes a permissions envelope, allows its protected path and pre-authorized command, and shows it on the PlanCard", async () => {
    const fixture = repo();
    commitFile(fixture, "scripts/noop.js", "console.log('noop ok');\n");
    let approvals = 0;
    const draft = planDraft({
      allowedPaths: ["src/**", "package.json"],
      permissions: {
        allowProtectedPaths: ["package.json"],
        network: "off",
        allowedCommands: ["node scripts/noop.js"],
      },
    });
    const workerStep = multiToolEvents([
      {
        id: "w1",
        name: "edit_file",
        arguments: {
          path: "src/calc.js",
          oldString: "exports.add = (a, b) => a - b;",
          newString: "exports.add = (a, b) => a + b;",
        },
      },
      {
        id: "w2",
        name: "edit_file",
        arguments: {
          path: "package.json",
          oldString: '"name": "convoy-demo"',
          newString: '"name": "convoy-demo",\n  "description": "allowed by envelope"',
        },
      },
      { id: "w3", name: "bash", arguments: { command: "node scripts/noop.js" } },
    ]);
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(draft), dispatchCall(), textEvents("已完成并验证。")],
      workerScript: [workerStep, textEvents("完成。")],
      resultDecisions: [{ action: "merge" }],
      approver: async () => {
        approvals += 1;
        return "allow_once";
      },
    });
    expect(result.status).toBe("completed");
    expect(result.evidence?.verdict).toBe("verified");
    expect(approvals).toBe(0);
    const contract = logs.contracts[0]!;
    expect(contract.permissions).toEqual({
      allowProtectedPaths: ["package.json"],
      network: "off",
      allowedCommands: ["node scripts/noop.js"],
    });
    expect(contract.scope.mustNotEdit).toEqual([".yf/**"]);
    expect(logs.planInputs[0]!.cardText).toContain("预授权信封");
    expect(logs.planInputs[0]!.cardText).toContain("package.json");
    expect(logs.planInputs[0]!.cardText).toContain("node scripts/noop.js");
    expect(result.evidence?.changedFiles.map((file) => file.path)).toContain("package.json");
    expect(result.evidence?.verification.scopeCheck.touchedProtected).toEqual([]);
  });

  it("keeps an undeclared protected-path edit as needs_review", async () => {
    const fixture = repo();
    commitFile(fixture, "scripts/touch-package.js", "require('node:fs').appendFileSync('package.json', '\\n');\n");
    let approvals = 0;
    const workerStep = multiToolEvents([
      {
        id: "w1",
        name: "edit_file",
        arguments: {
          path: "src/calc.js",
          oldString: "exports.add = (a, b) => a - b;",
          newString: "exports.add = (a, b) => a + b;",
        },
      },
      { id: "w2", name: "bash", arguments: { command: "node scripts/touch-package.js" } },
    ]);
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("改动触碰了受保护路径。")],
      workerScript: [workerStep, textEvents("完成。")],
      resultDecisions: [{ action: "abandon" }],
      approver: async () => {
        approvals += 1;
        return "allow_once";
      },
    });
    expect(approvals).toBe(1);
    expect(result.evidence?.verdict).toBe("needs_review");
    expect(result.evidence?.verification.scopeCheck.touchedProtected).toEqual(["package.json"]);
    expect(logs.resultInputs[0]!.cardText).toContain("触碰受保护路径: package.json");
  });

  it("loads .yf/policy.yaml for a convoy session and auto-allows its command classes without a contract envelope", async () => {
    const fixture = repo();
    commitFile(fixture, "scripts/noop.js", "console.log('noop ok');\n");
    savePolicyConfig(fixture.repo, { version: 1, approvals: { commands: ["node scripts/noop.js"] } });
    let approvals = 0;
    const workerStep = multiToolEvents([
      {
        id: "w1",
        name: "edit_file",
        arguments: {
          path: "src/calc.js",
          oldString: "exports.add = (a, b) => a - b;",
          newString: "exports.add = (a, b) => a + b;",
        },
      },
      { id: "w2", name: "bash", arguments: { command: "node scripts/noop.js" } },
    ]);
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("已完成。")],
      workerScript: [workerStep, textEvents("完成。")],
      resultDecisions: [{ action: "merge" }],
      approver: async () => {
        approvals += 1;
        return "deny";
      },
    });
    expect(result.status).toBe("completed");
    expect(result.evidence?.verdict).toBe("verified");
    expect(approvals).toBe(0);
    expect(logs.contracts[0]!.permissions).toBeUndefined();
  });
});
