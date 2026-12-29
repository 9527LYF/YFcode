import path from "node:path";
import { z } from "zod";
import {
  freezeContract,
  newId,
  planDraftSchema,
  shortId,
  type AttemptStatus,
  type ConcreteWorkerKind,
  type DeliverableEnvelope,
  type EvidenceBundle,
  type EvidenceVerdict,
  type FlightAttempt,
  type FlightPhase,
  type FlightState,
  type PlanDraft,
  type RunStatus,
  type TaskContract,
  type TaskStatus,
  type WorkerKind,
} from "@yfcode/contracts";
import {
  ArtifactStore,
  ensureYfDirs,
  Ledger,
  RuntimeError,
  SessionLog,
  UsageError,
  type AttemptRow,
  type NewEvent,
  type ProjectConfig,
  type Redactor,
  type RunRow,
  type TaskRow,
  type YfConfig,
  type YfPaths,
} from "@yfcode/core";
import {
  AgentLoop,
  createDriverReadTools,
  ToolPolicy,
  type AgentObserver,
  type Approver,
  type ModelGateway,
  type ToolDefinition,
  type ToolExecutionResult,
} from "@yfcode/engine";
import { GitWorkspace, runArgv, scrubEnv, type CollectSubmissionResult } from "@yfcode/workspace";
import { CodexWorkerRunner } from "@yfcode/adapter-codex";
import { renderPlanCard, renderResultCard } from "./cards.js";
import { buildDriverSystemPrompt } from "./prompts.js";
import { buildWorkerFailureEvidence, verifyAttempt } from "./verifier.js";
import { NativeWorkerRunner, type WorkerOutcome, type WorkerRunner } from "./worker.js";

export interface PlanApprovalInput {
  runId: string;
  goal: string;
  cardText: string;
  draft: PlanDraft;
  contract: TaskContract;
}

export interface ResultDecisionInput {
  runId: string;
  taskId: string;
  contract: TaskContract;
  attemptId: string;
  evidence: EvidenceBundle;
  cardText: string;
  verdict: EvidenceVerdict;
}

export type ResultDecisionAction = "merge" | "merge_override" | "rework" | "abandon" | "save";

export interface ResultDecision {
  action: ResultDecisionAction;
  reason?: string;
}

export interface AskUserInput {
  runId: string;
  question: string;
  options?: string[];
}

export interface ConvoyCallbacks {
  confirmPlan(input: PlanApprovalInput): Promise<{ approved: boolean; reason?: string }>;
  decideResult(input: ResultDecisionInput): Promise<ResultDecision>;
  askUser(input: AskUserInput): Promise<string>;
}

export interface RunConvoyOptions {
  repoRoot: string;
  goal: string;
  paths: YfPaths;
  config: YfConfig;
  projectConfig: ProjectConfig;
  driverModel: string;
  workerModel: string;
  workerOverride?: ConcreteWorkerKind;
  gatewayFor: (role: "driver" | "worker", model: string) => ModelGateway;
  approver?: Approver;
  redactor: Redactor;
  callbacks: ConvoyCallbacks;
  observerFor?: (role: "driver" | "worker") => AgentObserver | undefined;
  /** Override the codex executable (tests use a fake script); defaults to `codex`. */
  codexCommand?: string;
  /** Extra worker runners, e.g. codex added in M4. Native is always available. */
  extraWorkerRunners?: Partial<Record<ConcreteWorkerKind, WorkerRunner>>;
}

export interface ConvoyResult {
  runId: string;
  status: RunStatus;
  phase: FlightPhase;
  attempts: AttemptRow[];
  evidence?: EvidenceBundle;
  exitCode: number;
}

const taskDispatchSchema = z.object({
  taskId: z.string().min(1).describe("计划中提交并由用户确认的 taskId，例如 T1"),
  feedback: z.string().optional().describe("可选：打回或重做时给 Worker 的反馈"),
});

const evidenceReadSchema = z.object({
  attemptId: z.string().min(1).describe("要查看证据的 attemptId"),
});

const askUserSchema = z.object({
  question: z.string().min(1).describe("需要用户回答的问题"),
  options: z.array(z.string().min(1)).optional().describe("可选：建议选项"),
});

const ACTIVE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  "planning",
  "awaiting_plan_approval",
  "ready",
  "working",
  "verifying",
  "merging",
]);

const ACTIVE_ATTEMPT_STATUSES: ReadonlySet<AttemptStatus> = new Set<AttemptStatus>([
  "created",
  "running",
  "submitted",
  "verifying",
]);

function nowIso(): string {
  return new Date().toISOString();
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    return cause instanceof Error && cause.message !== error.message
      ? `${error.message}（原因：${cause.message}）`
      : error.message;
  }
  return String(error);
}

function truncateTail(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(-max)}`;
}

/**
 * Marks runs/attempts that were still in flight when the previous process died as `interrupted`.
 * Runs waiting on `result_ready` (saved by the user) are left untouched for resume.
 */
export function reconcileInterrupted(ledger: Ledger): number {
  const now = nowIso();
  let changed = 0;
  for (const run of ledger.listRuns()) {
    if (!ACTIVE_RUN_STATUSES.has(run.status)) continue;
    changed += 1;
    ledger.withTransaction(() => {
      let flight: FlightState | null = null;
      if (run.flightJson) {
        try {
          flight = JSON.parse(run.flightJson) as FlightState;
        } catch {
          flight = null;
        }
      }
      const events: NewEvent[] = [
        {
          runId: run.id,
          type: "state.changed",
          payload: { entity: "run", from: run.status, to: "interrupted", reason: "reconcile_interrupted" },
          createdAt: now,
        },
      ];
      for (const attempt of ledger.listAttemptsByRun(run.id)) {
        if (!ACTIVE_ATTEMPT_STATUSES.has(attempt.status)) continue;
        ledger.upsertAttempt({ ...attempt, status: "interrupted", updatedAt: now });
        events.push({
          runId: run.id,
          type: "state.changed",
          payload: { entity: "attempt", id: attempt.id, from: attempt.status, to: "interrupted" },
          createdAt: now,
        });
        const flightAttempt = flight?.attempts.find((item) => item.attemptId === attempt.id);
        if (flightAttempt) flightAttempt.status = "interrupted";
      }
      if (flight) {
        flight.phase = "interrupted";
        flight.updatedAt = now;
      }
      ledger.upsertRun({
        ...run,
        status: "interrupted",
        phase: "interrupted",
        flightJson: flight ? JSON.stringify(flight) : run.flightJson,
        updatedAt: now,
      });
      ledger.appendEvents(events);
    });
  }
  return changed;
}

function describeEvidenceForDriver(contract: TaskContract, attemptId: string, evidence: EvidenceBundle): string {
  const lines: string[] = [];
  lines.push(`任务 ${contract.taskId} 的尝试 ${attemptId} 已结算。`);
  lines.push(`判定：${evidence.verdict}`);
  const files = evidence.changedFiles;
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  lines.push(
    `改动文件（${files.length} 个${files.length > 0 ? `，+${additions} −${deletions}` : ""}）：${
      files.length > 0
        ? files.map((file) => `${file.path}（${file.status} +${file.additions} −${file.deletions}）`).join("、")
        : "无改动"
    }`,
  );
  if (evidence.verification.commands.length === 0) {
    const reason =
      evidence.verification.infraError ??
      (evidence.verdict === "rejected" ? "空改动，未执行验证命令" : "没有可执行的验证命令，需要人工确认");
    lines.push(`验证命令：无（${reason}）`);
  } else {
    lines.push("验证命令：");
    for (const command of evidence.verification.commands) {
      const ok = !command.timedOut && command.exitCode === 0;
      lines.push(
        `- ${ok ? "通过" : "失败"} ${command.name}（${command.argv.join(" ")}）exit=${command.exitCode ?? "null"}${
          command.timedOut ? " 超时" : ""
        } ${command.durationMs}ms`,
      );
      if (!ok) {
        if (command.stderrTail) lines.push(`  stderr 末尾：${truncateTail(command.stderrTail, 600)}`);
        if (command.stdoutTail) lines.push(`  stdout 末尾：${truncateTail(command.stdoutTail, 600)}`);
      }
    }
  }
  const scope = evidence.verification.scopeCheck;
  lines.push(
    `范围检查：${scope.withinAllowed ? "全部改动在 allowedPaths 内" : `越界文件：${scope.violations.join(", ")}`}${
      scope.touchedProtected.length > 0 ? `；触碰受保护路径：${scope.touchedProtected.join(", ")}` : ""
    }`,
  );
  if (evidence.verification.infraError) lines.push(`基础设施错误：${evidence.verification.infraError}`);
  lines.push(`证据 ID：${evidence.id}（可用 evidence_read 查看完整证据 JSON）。下一步等待用户对 ResultCard 做出合并/打回/放弃的决定。`);
  return lines.join("\n");
}

class ConvoySession {
  readonly #options: RunConvoyOptions;
  readonly #ledger: Ledger;
  readonly #artifacts: ArtifactStore;
  readonly #runners: Partial<Record<ConcreteWorkerKind, WorkerRunner>>;
  readonly #taskState = new Map<string, { rowId: string; contract: TaskContract }>();

  #workspace!: GitWorkspace;
  #runId = "";
  #runShort = "";
  #baseCommit = "";
  #run!: RunRow;
  #flight!: FlightState;
  #driverLog!: SessionLog;
  #driverLoop!: AgentLoop;

  constructor(options: RunConvoyOptions, ledger: Ledger, artifacts: ArtifactStore) {
    this.#options = options;
    this.#ledger = ledger;
    this.#artifacts = artifacts;
    const workerObserver = options.observerFor?.("worker");
    const nativeRunner = new NativeWorkerRunner({
      gateway: options.gatewayFor("worker", options.workerModel),
      model: options.workerModel,
      maxSteps: options.config.limits.maxSteps.worker,
      artifacts,
      redactor: options.redactor,
      sessionsDir: options.paths.sessionsDir,
      ...(options.approver ? { approver: options.approver } : {}),
      ...(workerObserver ? { observer: workerObserver } : {}),
    });
    const codexRunner = new CodexWorkerRunner({
      artifacts,
      redactor: options.redactor,
      sessionsDir: options.paths.sessionsDir,
      timeoutMs: options.config.limits.codexTimeoutSec * 1000,
      ...(options.codexCommand ? { codexCommand: options.codexCommand } : {}),
      ...(workerObserver ? { observer: workerObserver } : {}),
    });
    this.#runners = { native: nativeRunner, codex: codexRunner, ...options.extraWorkerRunners };
  }

  async run(): Promise<ConvoyResult> {
    reconcileInterrupted(this.#ledger);
    const options = this.#options;
    const repoRoot = path.resolve(options.repoRoot);
    this.#workspace = new GitWorkspace({
      repoRoot,
      worktreesDir: options.paths.worktreesDir,
      guardDir: path.join(options.paths.home, "git-guard"),
    });
    this.#baseCommit = this.#workspace.getBaseCommit();
    const now = nowIso();
    this.#runId = newId("run");
    this.#runShort = shortId(this.#runId);
    this.#run = {
      id: this.#runId,
      goal: options.goal,
      repoRoot,
      status: "planning",
      phase: "planning",
      baseCommit: this.#baseCommit,
      flightJson: null,
      driverModel: options.driverModel,
      createdAt: now,
      updatedAt: now,
    };
    this.#flight = {
      version: 1,
      runId: this.#runId,
      goal: options.goal,
      repoRoot,
      baseCommit: this.#baseCommit,
      phase: "planning",
      brain: { seat: "driver", model: options.driverModel },
      contracts: [],
      attempts: [],
      decisions: [],
      openQuestions: [],
      pending: null,
      updatedAt: now,
    };
    this.#driverLog = SessionLog.forSession(options.paths.sessionsDir, newId("session"), options.redactor);
    this.#driverLog.append("session.started", {
      mode: "driver",
      runId: this.#runId,
      model: options.driverModel,
      goal: options.goal,
      repoRoot,
    });
    this.#ledger.withTransaction(() => {
      this.#commit([
        {
          runId: this.#runId,
          type: "run.created",
          payload: { goal: options.goal, repoRoot, baseCommit: this.#baseCommit, driverModel: options.driverModel },
          createdAt: now,
        },
      ]);
    });
    const driverObserver = options.observerFor?.("driver");
    this.#driverLoop = new AgentLoop({
      gateway: options.gatewayFor("driver", options.driverModel),
      model: options.driverModel,
      systemPrompt: buildDriverSystemPrompt({ repoRoot, projectConfig: options.projectConfig }),
      tools: this.#buildDriverTools(),
      policy: new ToolPolicy({ workspaceRoot: repoRoot }),
      workingDir: repoRoot,
      workspaceRoot: repoRoot,
      ...(options.approver ? { approver: options.approver } : {}),
      sessionLog: this.#driverLog,
      artifacts: this.#artifacts,
      ...(driverObserver ? { observer: driverObserver } : {}),
      maxSteps: options.config.limits.maxSteps.driver,
    });
    try {
      return await this.#mainLoop();
    } finally {
      this.#driverLog.append("session.closed", { status: this.#run.status });
    }
  }

  /** Updates flight state, run phase projection, and appends events (+flight.updated) atomically. */
  #commit(events: NewEvent[] = []): void {
    const now = nowIso();
    this.#flight.updatedAt = now;
    this.#run.phase = this.#flight.phase;
    this.#run.flightJson = JSON.stringify(this.#flight);
    this.#run.updatedAt = now;
    this.#ledger.upsertRun(this.#run);
    this.#ledger.appendEvents([
      ...events,
      {
        runId: this.#runId,
        type: "flight.updated",
        payload: { phase: this.#flight.phase, pending: this.#flight.pending ? this.#flight.pending.type : null },
        createdAt: now,
      },
    ]);
  }

  #result(exitCode: number): ConvoyResult {
    const attempts = this.#ledger.listAttemptsByRun(this.#runId);
    let evidence: EvidenceBundle | undefined;
    for (const attempt of attempts) {
      if (!attempt.evidenceJson) continue;
      try {
        evidence = JSON.parse(attempt.evidenceJson) as EvidenceBundle;
      } catch {
        // ignore malformed evidence in the convenience summary
      }
    }
    return {
      runId: this.#runId,
      status: this.#run.status,
      phase: this.#flight.phase,
      attempts,
      ...(evidence ? { evidence } : {}),
      exitCode,
    };
  }

  #finishRun(status: RunStatus, phase: FlightPhase, eventType: "run.completed" | "state.changed", payload: Record<string, unknown>): void {
    this.#flight.pending = null;
    this.#flight.phase = phase;
    this.#run.status = status;
    this.#ledger.withTransaction(() => {
      this.#commit([{ runId: this.#runId, type: eventType, payload, createdAt: nowIso() }]);
    });
  }

  #buildDriverTools(): ToolDefinition[] {
    const orchestrationTools: ToolDefinition[] = [
      {
        name: "plan_submit",
        description:
          "提交计划与任务合同草案（恰好 1 个任务）。会向用户展示 PlanCard 并等待确认；确认后合同冻结，拒绝则返回原因供你修改后重试。",
        inputSchema: planDraftSchema,
        risk: "orchestrate",
        execute: async (args) => this.#handlePlanSubmit(args as PlanDraft),
      },
      {
        name: "task_dispatch",
        description:
          "把已冻结的任务合同派发给 Worker，等待其完成与验证，然后返回证据摘要。可用 feedback 让 Worker 按打回原因重做（创建新 attempt）。",
        inputSchema: taskDispatchSchema,
        risk: "orchestrate",
        execute: async (args) => {
          const input = args as z.infer<typeof taskDispatchSchema>;
          return this.#handleTaskDispatch(input);
        },
      },
      {
        name: "evidence_read",
        description: "读取某个 attempt 的完整 EvidenceBundle JSON（判定、命令、范围检查、成本）。",
        inputSchema: evidenceReadSchema,
        risk: "orchestrate",
        execute: (args) => this.#handleEvidenceRead(args as z.infer<typeof evidenceReadSchema>),
      },
      {
        name: "ask_user",
        description: "当且仅当缺少无法从仓库推断的关键信息时，向用户提问并等待回答。",
        inputSchema: askUserSchema,
        risk: "orchestrate",
        execute: async (args) => {
          const input = args as z.infer<typeof askUserSchema>;
          const answer = await this.#options.callbacks.askUser({
            runId: this.#runId,
            question: input.question,
            ...(input.options ? { options: input.options } : {}),
          });
          return { content: `用户回答：${answer}` };
        },
      },
    ];
    return [...createDriverReadTools(), ...orchestrationTools];
  }

  #resolveWorkerKind(requested?: WorkerKind): ConcreteWorkerKind {
    const configuredDefault: WorkerKind = this.#options.config.worker.default;
    let kind: WorkerKind = this.#options.workerOverride ?? requested ?? configuredDefault;
    if (kind === "auto") kind = configuredDefault === "codex" ? "codex" : "native";
    return kind === "codex" ? "codex" : "native";
  }

  async #handlePlanSubmit(draft: PlanDraft): Promise<ToolExecutionResult> {
    if (this.#taskState.size > 0) {
      return { content: "本合同已冻结，不能重复提交计划。", isError: true };
    }
    const draftTask = draft.tasks[0]!;
    const project = this.#options.projectConfig;
    const unknownCommands = draftTask.verificationCommands.filter((name) => !(name in project.commands));
    if (unknownCommands.length > 0) {
      return {
        content: `验证命令未在 .yf/project.yaml 中定义: ${unknownCommands.join(", ")}。可用命令: ${
          Object.keys(project.commands).join(", ") || "（无）"
        }`,
        isError: true,
      };
    }
    const workerKind = this.#resolveWorkerKind(draftTask.workerKind);
    if (!this.#runners[workerKind]) {
      return {
        content: `Worker 类型 "${workerKind}" 尚未接入；当前可用: ${Object.keys(this.#runners).join(", ") || "（无）"}。请改用可用的 workerKind。`,
        isError: true,
      };
    }
    const mustNotEdit = [...new Set([...(draftTask.mustNotEdit ?? []), ...project.protectedPaths])];
    const now = nowIso();
    const contract = freezeContract({
      id: `contract_${this.#runShort}_${draftTask.taskId}_v1`,
      runId: this.#runId,
      taskId: draftTask.taskId,
      version: 1,
      title: draftTask.title,
      goal: draftTask.goal,
      taskType: draftTask.taskType,
      baseCommit: this.#baseCommit,
      inputs: {
        brief: draftTask.brief,
        ...(draftTask.files && draftTask.files.length > 0 ? { files: draftTask.files } : {}),
      },
      scope: { allowedPaths: draftTask.allowedPaths, mustNotEdit },
      verification: { commands: draftTask.verificationCommands },
      worker: { kind: workerKind },
      budget: { maxSteps: this.#options.config.limits.maxSteps.worker },
      createdAt: now,
    });

    this.#flight.plan = {
      summary: draft.summary,
      tasks: [{ taskId: draftTask.taskId, title: draftTask.title, goal: draftTask.goal }],
    };
    this.#flight.phase = "awaiting_plan_approval";
    this.#flight.pending = { type: "plan_approval", taskId: draftTask.taskId };
    this.#run.status = "awaiting_plan_approval";
    this.#ledger.withTransaction(() => {
      this.#commit([
        {
          runId: this.#runId,
          type: "plan.proposed",
          payload: { summary: draft.summary, taskId: draftTask.taskId, contractId: contract.id, frozenDigest: contract.frozenDigest },
          createdAt: now,
        },
        { runId: this.#runId, type: "state.changed", payload: { entity: "run", from: "planning", to: "awaiting_plan_approval" }, createdAt: now },
      ]);
    });

    const cardText = renderPlanCard({
      runId: this.#runId,
      goal: this.#options.goal,
      driverModel: this.#options.driverModel,
      draft,
      contract,
      projectConfig: project,
    });
    const decision = await this.#options.callbacks.confirmPlan({
      runId: this.#runId,
      goal: this.#options.goal,
      cardText,
      draft,
      contract,
    });

    if (decision.approved) {
      const taskRowId = `task_${this.#runShort}_${draftTask.taskId}`;
      this.#taskState.set(draftTask.taskId, { rowId: taskRowId, contract });
      const taskRow: TaskRow = {
        id: taskRowId,
        runId: this.#runId,
        title: draftTask.title,
        goal: draftTask.goal,
        contractJson: JSON.stringify(contract),
        status: "contracted",
        createdAt: now,
        updatedAt: now,
      };
      const approvedAt = nowIso();
      this.#flight.contracts.push(contract);
      this.#flight.pending = null;
      this.#flight.phase = "ready";
      this.#flight.decisions.push({ at: approvedAt, by: "user", type: "plan.approved", detail: `${draftTask.taskId} 合同冻结` });
      this.#run.status = "ready";
      this.#ledger.withTransaction(() => {
        this.#ledger.upsertTask(taskRow);
        this.#commit([
          {
            runId: this.#runId,
            type: "contract.frozen",
            payload: { contractId: contract.id, taskId: contract.taskId, frozenDigest: contract.frozenDigest, workerKind: contract.worker.kind },
            createdAt: approvedAt,
          },
          { runId: this.#runId, type: "state.changed", payload: { entity: "run", from: "awaiting_plan_approval", to: "ready" }, createdAt: approvedAt },
        ]);
      });
      return {
        content: `计划已由用户确认，合同已冻结：${contract.id}（taskId="${draftTask.taskId}"，Worker=${contract.worker.kind}）。下一步请调用 task_dispatch(taskId="${draftTask.taskId}") 派发任务。`,
      };
    }

    const rejectedAt = nowIso();
    const reason = decision.reason?.trim() || "未说明原因";
    this.#flight.pending = null;
    this.#flight.phase = "planning";
    this.#flight.decisions.push({ at: rejectedAt, by: "user", type: "plan.rejected", detail: reason });
    this.#run.status = "planning";
    this.#ledger.withTransaction(() => {
      this.#commit([
        { runId: this.#runId, type: "state.changed", payload: { entity: "run", from: "awaiting_plan_approval", to: "planning", reason }, createdAt: rejectedAt },
      ]);
    });
    return { content: `用户拒绝了计划，原因：${reason}。请根据反馈修改计划后重新调用 plan_submit。` };
  }

  #handleEvidenceRead(args: { attemptId: string }): ToolExecutionResult {
    const attempt = this.#ledger.getAttempt(args.attemptId);
    if (!attempt) return { content: `未找到 Attempt: ${args.attemptId}`, isError: true };
    if (!attempt.evidenceJson) return { content: `Attempt ${args.attemptId} 尚无证据（当前状态：${attempt.status}）`, isError: true };
    try {
      const parsed = JSON.parse(attempt.evidenceJson) as EvidenceBundle;
      return { content: JSON.stringify(parsed, null, 2) };
    } catch {
      return { content: attempt.evidenceJson };
    }
  }

  async #handleTaskDispatch(args: { taskId: string; feedback?: string }): Promise<ToolExecutionResult> {
    const taskRef = this.#taskState.get(args.taskId);
    if (!taskRef) {
      return { content: `未找到已冻结的任务 "${args.taskId}"。请先调用 plan_submit 并获得用户确认。`, isError: true };
    }
    const taskRow = this.#ledger.getTask(taskRef.rowId);
    if (!taskRow) return { content: `内部错误：找不到任务投影 ${taskRef.rowId}`, isError: true };
    const allowedStatuses: TaskStatus[] = ["contracted", "rejected", "needs_review", "error"];
    if (!allowedStatuses.includes(taskRow.status)) {
      return { content: `任务 ${args.taskId} 当前状态为 ${taskRow.status}，不能派发。`, isError: true };
    }
    const contract = taskRef.contract;
    const runner = this.#runners[contract.worker.kind];
    if (!runner) return { content: `Worker 类型 "${contract.worker.kind}" 尚未接入。`, isError: true };

    const attemptId = newId("attempt");
    const createdAt = nowIso();
    let worktree;
    try {
      worktree = this.#workspace.createAttemptWorktree({
        baseCommit: this.#baseCommit,
        runId: this.#runId,
        taskId: contract.taskId,
        attemptId,
      });
    } catch (error) {
      return { content: `创建隔离工作树失败: ${errorMessage(error)}`, isError: true };
    }
    const previousRunStatus = this.#run.status;
    const attemptRow: AttemptRow = {
      id: attemptId,
      runId: this.#runId,
      taskId: contract.taskId,
      workerKind: contract.worker.kind,
      status: "created",
      branch: worktree.branch,
      worktreePath: worktree.worktreePath,
      baseCommit: this.#baseCommit,
      headCommit: null,
      sessionId: null,
      evidenceJson: null,
      createdAt,
      updatedAt: createdAt,
    };
    taskRow.status = "working";
    taskRow.updatedAt = createdAt;
    this.#flight.attempts.push({
      attemptId,
      taskId: contract.taskId,
      status: "created",
      workerKind: contract.worker.kind,
      branch: worktree.branch,
      worktreePath: worktree.worktreePath,
    });
    this.#flight.pending = null;
    this.#flight.phase = "working";
    this.#flight.decisions.push({ at: createdAt, by: "driver", type: "task.dispatched", detail: `${contract.taskId} → ${attemptId}（${contract.worker.kind}）` });
    this.#run.status = "working";
    this.#ledger.withTransaction(() => {
      this.#ledger.upsertTask(taskRow);
      this.#ledger.upsertAttempt(attemptRow);
      this.#commit([
        {
          runId: this.#runId,
          type: "attempt.created",
          payload: { attemptId, taskId: contract.taskId, workerKind: contract.worker.kind, branch: worktree.branch, worktreePath: worktree.worktreePath },
          createdAt,
        },
        { runId: this.#runId, type: "state.changed", payload: { entity: "run", from: previousRunStatus, to: "working" }, createdAt },
      ]);
    });

    // Mark running before invoking the worker.
    const runningAt = nowIso();
    attemptRow.status = "running";
    attemptRow.updatedAt = runningAt;
    const flightAttempt = this.#flight.attempts.find((item) => item.attemptId === attemptId);
    if (flightAttempt) flightAttempt.status = "running";
    this.#ledger.withTransaction(() => {
      this.#ledger.upsertAttempt(attemptRow);
      this.#commit([{ runId: this.#runId, type: "state.changed", payload: { entity: "attempt", id: attemptId, from: "created", to: "running" }, createdAt: runningAt }]);
    });

    let outcome: WorkerOutcome;
    const setup = this.#options.projectConfig.setup;
    let setupError: string | undefined;
    if (setup) {
      const setupAt = nowIso();
      const result = await runArgv(setup.argv, {
        cwd: worktree.worktreePath,
        env: scrubEnv(process.env),
        timeoutMs: (setup.timeoutSec ?? this.#options.config.limits.commandTimeoutSec) * 1000,
      });
      const logRef = this.#artifacts.put(
        `$ ${setup.argv.join(" ")}\nexitCode=${result.exitCode === null ? "null" : result.exitCode} timedOut=${result.timedOut}\ndurationMs=${result.durationMs}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}\n`,
      ).ref;
      this.#ledger.withTransaction(() => {
        this.#commit([
          {
            runId: this.#runId,
            type: "worker.event",
            payload: {
              attemptId,
              kind: "workspace_setup",
              argv: [...setup.argv],
              exitCode: result.exitCode,
              timedOut: result.timedOut,
              durationMs: result.durationMs,
              logRef,
              ...(result.spawnError !== undefined ? { spawnError: result.spawnError } : {}),
            },
            createdAt: setupAt,
          },
        ]);
      });
      if (result.spawnError !== undefined || result.timedOut || result.exitCode !== 0) {
        setupError = `工作区 setup 失败（${setup.argv.join(" ")}）：${
          result.spawnError ?? (result.timedOut ? "超时" : `退出码 ${result.exitCode ?? "null"}`)
        }`;
      }
    }
    if (setupError !== undefined) {
      outcome = { status: "failed", summary: setupError, durationMs: 0, error: setupError };
    } else {
      try {
        outcome = await runner.run({
          runId: this.#runId,
          contract,
          attemptId,
          worktreePath: worktree.worktreePath,
          branch: worktree.branch,
          baseCommit: this.#baseCommit,
          ...(args.feedback !== undefined && args.feedback.trim().length > 0 ? { feedback: args.feedback } : {}),
        });
      } catch (error) {
        outcome = { status: "failed", summary: errorMessage(error), durationMs: 0, error: errorMessage(error) };
      }
    }

    const emptyRef = this.#artifacts.put("").ref;
    let evidence: EvidenceBundle | undefined;

    if (outcome.status !== "done") {
      evidence = buildWorkerFailureEvidence({
        runId: this.#runId,
        contract,
        attemptId,
        branch: worktree.branch,
        baseCommit: this.#baseCommit,
        diffRef: emptyRef,
        changedFiles: [],
        message: `Worker 未正常完成（${outcome.status}）：${outcome.error ?? outcome.summary}`,
        ...(outcome.tokens ? { tokens: outcome.tokens } : {}),
        ...(outcome.workerVersion ? { workerVersion: outcome.workerVersion } : {}),
      });
    } else {
      let collected: CollectSubmissionResult | undefined;
      try {
        collected = this.#workspace.collectSubmission({
          contractId: contract.id,
          attemptId,
          workerKind: contract.worker.kind,
          ...(outcome.workerVersion ? { workerVersion: outcome.workerVersion } : {}),
          baseCommit: this.#baseCommit,
          branch: worktree.branch,
          worktreePath: worktree.worktreePath,
          summary: outcome.summary,
          durationMs: outcome.durationMs,
          ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
          ...(outcome.rawLogRef ? { rawLogRef: outcome.rawLogRef } : {}),
          ...(outcome.tokens ? { tokens: outcome.tokens } : {}),
        });
      } catch (error) {
        evidence = buildWorkerFailureEvidence({
          runId: this.#runId,
          contract,
          attemptId,
          branch: worktree.branch,
          baseCommit: this.#baseCommit,
          diffRef: emptyRef,
          changedFiles: [],
          message: `收集 Worker 提交失败：${errorMessage(error)}`,
          ...(outcome.tokens ? { tokens: outcome.tokens } : {}),
          ...(outcome.workerVersion ? { workerVersion: outcome.workerVersion } : {}),
        });
      }
      if (collected) {
        const envelope: DeliverableEnvelope = collected.envelope;
        attemptRow.headCommit = envelope.headCommit ?? null;
        attemptRow.sessionId = outcome.sessionId ?? null;
        const verifyingAt = nowIso();
        taskRow.status = "verifying";
        taskRow.updatedAt = verifyingAt;
        attemptRow.status = "submitted";
        attemptRow.updatedAt = verifyingAt;
        if (flightAttempt) flightAttempt.status = "submitted";
        this.#flight.phase = "verifying";
        this.#run.status = "verifying";
        this.#ledger.withTransaction(() => {
          this.#ledger.upsertTask(taskRow);
          this.#ledger.upsertAttempt(attemptRow);
          this.#commit([
            {
              runId: this.#runId,
              type: "deliverable.collected",
              payload: {
                attemptId,
                taskId: contract.taskId,
                status: envelope.status,
                headCommit: envelope.headCommit ?? null,
                commits: envelope.commits.length,
                changedFiles: envelope.changedFiles.length,
                durationMs: outcome?.durationMs ?? 0,
              },
              createdAt: verifyingAt,
            },
            { runId: this.#runId, type: "state.changed", payload: { entity: "run", from: "working", to: "verifying" }, createdAt: verifyingAt },
          ]);
        });
        try {
          evidence = await verifyAttempt({
            runId: this.#runId,
            contract,
            attemptId,
            envelope,
            projectConfig: this.#options.projectConfig,
            workspace: this.#workspace,
            artifacts: this.#artifacts,
            defaultCommandTimeoutSec: this.#options.config.limits.commandTimeoutSec,
          });
        } catch (error) {
          evidence = buildWorkerFailureEvidence({
            runId: this.#runId,
            contract,
            attemptId,
            branch: worktree.branch,
            baseCommit: this.#baseCommit,
            headCommit: envelope.headCommit,
            diffRef: emptyRef,
            changedFiles: envelope.changedFiles,
            message: `验证器内部错误：${errorMessage(error)}`,
            ...(outcome.tokens ? { tokens: outcome.tokens } : {}),
            ...(outcome.workerVersion ? { workerVersion: outcome.workerVersion } : {}),
          });
        }
      }
    }

    if (!evidence) {
      evidence = buildWorkerFailureEvidence({
        runId: this.#runId,
        contract,
        attemptId,
        branch: worktree.branch,
        baseCommit: this.#baseCommit,
        diffRef: emptyRef,
        changedFiles: [],
        message: "内部错误：未生成证据",
      });
    }

    const settledAt = nowIso();
    const attemptStatus = evidence.verdict as AttemptStatus;
    const taskStatus = evidence.verdict as TaskStatus;
    attemptRow.status = attemptStatus;
    attemptRow.evidenceJson = JSON.stringify(evidence);
    attemptRow.headCommit = evidence.headCommit;
    attemptRow.updatedAt = settledAt;
    if (outcome?.sessionId) attemptRow.sessionId = outcome.sessionId;
    taskRow.status = taskStatus;
    taskRow.updatedAt = settledAt;
    if (flightAttempt) {
      flightAttempt.status = attemptStatus;
      flightAttempt.evidenceId = evidence.id;
    }
    this.#flight.pending = { type: "merge_decision", attemptId, evidenceId: evidence.id };
    this.#flight.phase = "result_ready";
    this.#flight.decisions.push({ at: settledAt, by: "driver", type: "task.settled", detail: `${contract.taskId}/${attemptId} → ${evidence.verdict}` });
    this.#run.status = "result_ready";
    this.#ledger.withTransaction(() => {
      this.#ledger.upsertTask(taskRow);
      this.#ledger.upsertAttempt(attemptRow);
      this.#commit([
        {
          runId: this.#runId,
          type: "verify.finished",
          payload: {
            attemptId,
            taskId: contract.taskId,
            verdict: evidence.verification.verdict,
            evidenceVerdict: evidence.verdict,
            commands: evidence.verification.commands.map((command) => ({
              name: command.name,
              argv: command.argv,
              exitCode: command.exitCode,
              timedOut: command.timedOut,
              durationMs: command.durationMs,
            })),
            scopeCheck: evidence.verification.scopeCheck,
            ...(evidence.verification.infraError ? { infraError: evidence.verification.infraError } : {}),
          },
          createdAt: settledAt,
        },
        {
          runId: this.#runId,
          type: "evidence.created",
          payload: {
            evidenceId: evidence.id,
            attemptId,
            taskId: contract.taskId,
            verdict: evidence.verdict,
            digest: evidence.digest,
            changedFiles: evidence.changedFiles.length,
          },
          createdAt: settledAt,
        },
        { runId: this.#runId, type: "state.changed", payload: { entity: "run", to: "result_ready" }, createdAt: settledAt },
      ]);
    });
    return { content: describeEvidenceForDriver(contract, attemptId, evidence) };
  }

  async #mainLoop(): Promise<ConvoyResult> {
    let nextInput = this.#options.goal;
    while (true) {
      const turn = await this.#driverLoop.runTurn(nextInput);
      nextInput = "";
      if (turn.status === "error") {
        this.#finishRun("failed", "failed", "state.changed", { entity: "run", to: "failed", reason: `driver_error: ${turn.error ?? "未知错误"}` });
        return this.#result(1);
      }
      if (turn.status === "cancelled") {
        this.#finishRun("cancelled", "cancelled", "state.changed", { entity: "run", to: "cancelled", reason: "driver_cancelled" });
        return this.#result(1);
      }

      const pending = this.#flight.pending;
      if (pending && pending.type === "merge_decision") {
        const attemptRow = this.#ledger.getAttempt(pending.attemptId);
        let evidence: EvidenceBundle | undefined;
        if (attemptRow?.evidenceJson) {
          try {
            evidence = JSON.parse(attemptRow.evidenceJson) as EvidenceBundle;
          } catch {
            evidence = undefined;
          }
        }
        const entry = [...this.#taskState.values()].find((item) => item.contract.taskId === evidence?.taskId);
        if (!attemptRow || !evidence || !entry) {
          this.#finishRun("failed", "failed", "state.changed", { entity: "run", to: "failed", reason: "missing_evidence_for_pending_decision" });
          return this.#result(1);
        }
        const contract = entry.contract;
        const cardText = renderResultCard({ runId: this.#runId, contract, attemptId: attemptRow.id, evidence });
        const decision = await this.#options.callbacks.decideResult({
          runId: this.#runId,
          taskId: contract.taskId,
          contract,
          attemptId: attemptRow.id,
          evidence,
          cardText,
          verdict: evidence.verdict,
        });

        if (decision.action === "save") {
          return this.#result(0);
        }
        if (decision.action === "abandon") {
          const at = nowIso();
          this.#flight.pending = null;
          this.#flight.phase = "cancelled";
          this.#flight.decisions.push({ at, by: "user", type: "decision.abandoned", detail: decision.reason ?? "" });
          this.#run.status = "cancelled";
          this.#ledger.withTransaction(() => {
            this.#commit([
              { runId: this.#runId, type: "decision.abandoned", payload: { attemptId: attemptRow.id, taskId: contract.taskId, reason: decision.reason ?? "" }, createdAt: at },
            ]);
          });
          return this.#result(0);
        }
        if (decision.action === "merge" || decision.action === "merge_override") {
          if (decision.action === "merge" && evidence.verdict !== "verified") {
            throw new UsageError(`只有 verified 的结果才能直接合并（当前 verdict=${evidence.verdict}）。`);
          }
          if (decision.action === "merge_override" && evidence.verdict !== "needs_review") {
            throw new UsageError(`merge_override 只适用于 needs_review 的结果（当前 verdict=${evidence.verdict}）。`);
          }
          const merge = this.#workspace.mergeAttemptIntoIntegration({
            runId: this.#runId,
            baseCommit: this.#baseCommit,
            branch: attemptRow.branch ?? evidence.branch,
            attemptId: attemptRow.id,
          });
          const at = nowIso();
          if (!merge.ok) {
            this.#flight.decisions.push({ at, by: "user", type: "merge.failed", detail: merge.message });
            this.#ledger.withTransaction(() => {
              this.#commit([
                {
                  runId: this.#runId,
                  type: "merge.failed",
                  payload: { attemptId: attemptRow.id, taskId: contract.taskId, conflict: merge.conflict, message: merge.message.slice(0, 2000) },
                  createdAt: at,
                },
              ]);
            });
            return this.#result(1);
          }
          const taskRow = this.#ledger.getTask(entry.rowId);
          if (taskRow) {
            taskRow.status = "merged";
            taskRow.updatedAt = at;
          }
          this.#flight.pending = null;
          this.#flight.phase = "completed";
          const decisionType = decision.action === "merge_override" ? "decision.override" : "decision.accepted";
          this.#flight.decisions.push({ at, by: "user", type: decisionType, detail: `attempt ${attemptRow.id} merged into ${merge.integrationBranch}` });
          this.#run.status = "completed";
          const events: NewEvent[] = [];
          if (decision.action === "merge_override") {
            events.push({
              runId: this.#runId,
              type: "decision.override",
              payload: { attemptId: attemptRow.id, taskId: contract.taskId, verdict: evidence.verdict, reason: decision.reason ?? "" },
              createdAt: at,
            });
          }
          events.push(
            {
              runId: this.#runId,
              type: "decision.accepted",
              payload: { attemptId: attemptRow.id, taskId: contract.taskId, override: decision.action === "merge_override", integrationBranch: merge.integrationBranch, mergeCommit: merge.mergeCommit ?? null },
              createdAt: at,
            },
            {
              runId: this.#runId,
              type: "merge.completed",
              payload: {
                attemptId: attemptRow.id,
                branch: attemptRow.branch,
                integrationBranch: merge.integrationBranch,
                integrationWorktreePath: merge.integrationWorktreePath,
                mergeCommit: merge.mergeCommit ?? null,
              },
              createdAt: at,
            },
          );
          this.#ledger.withTransaction(() => {
            if (taskRow) this.#ledger.upsertTask(taskRow);
            this.#commit(events);
          });
          return this.#result(0);
        }
        if (decision.action === "rework") {
          const reason = decision.reason?.trim() || "未说明原因";
          const at = nowIso();
          const taskRow = this.#ledger.getTask(entry.rowId);
          if (taskRow) {
            taskRow.status = "rejected";
            taskRow.updatedAt = at;
          }
          this.#flight.pending = null;
          this.#flight.phase = "working";
          this.#flight.decisions.push({ at, by: "user", type: "decision.rework", detail: reason });
          this.#run.status = "working";
          this.#ledger.withTransaction(() => {
            if (taskRow) this.#ledger.upsertTask(taskRow);
            this.#commit([
              {
                runId: this.#runId,
                type: "decision.rework",
                payload: { attemptId: attemptRow.id, taskId: contract.taskId, reason },
                createdAt: at,
              },
            ]);
          });
          nextInput = `用户打回了尝试 ${attemptRow.id} 的交付（任务 ${contract.taskId}），原因：${reason}。请查看已有证据后决定：可以调用 task_dispatch(taskId="${contract.taskId}", feedback="...") 让 Worker 按反馈重做（会创建新的尝试），或向用户说明你的建议。`;
          continue;
        }
        throw new UsageError(`未知的结果决策动作: ${String(decision.action)}`);
      }

      if (this.#run.status === "completed" || this.#run.status === "cancelled") break;
      if (this.#flight.contracts.length === 0) {
        this.#finishRun("completed", "completed", "run.completed", { reason: "driver_replied_without_plan" });
        return this.#result(0);
      }
      this.#finishRun("failed", "failed", "state.changed", {
        entity: "run",
        from: this.#run.status,
        to: "failed",
        reason: "driver_ended_without_delivery",
      });
      return this.#result(1);
    }
    return this.#result(0);
  }
}

/** Runs a complete convoy session (driver -> plan -> native/extra worker -> verification -> evidence -> user decision). */
export async function runConvoy(options: RunConvoyOptions): Promise<ConvoyResult> {
  ensureYfDirs(options.paths);
  const ledger = new Ledger(options.paths.dbFile);
  const artifacts = new ArtifactStore(options.paths.artifactsDir, options.redactor);
  try {
    const session = new ConvoySession(options, ledger, artifacts);
    return await session.run();
  } finally {
    ledger.close();
  }
}

/** Exposes an attempt's evidence parsed from the projection (for CLI/tests). */
export function parseEvidenceJson(json: string | null): EvidenceBundle | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as EvidenceBundle;
  } catch {
    return null;
  }
}

export type { FlightAttempt, WorkerOutcome };
