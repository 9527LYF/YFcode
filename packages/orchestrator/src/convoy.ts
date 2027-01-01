import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { z } from "zod";
import {
  freezeContract,
  flightStateSchema,
  newId,
  planDraftSchema,
  sha256Hex,
  sha256Digest,
  shortId,
  type AttemptStatus,
  type BatchCeiling,
  type ConcreteWorkerKind,
  type DeliverableEnvelope,
  type EvidenceBundle,
  type EvidenceVerdict,
  type FlightAttempt,
  type FlightPhase,
  type FlightState,
  type GateDegraded,
  type GateRevision,
  type GateSpec,
  type PlanDraft,
  type ReproBaseline,
  type ReproDegraded,
  type ReproDraft,
  type ReproFile,
  type ReproSpec,
  type RunStatus,
  type TaskContract,
  type TaskPermissions,
  type TaskStatus,
  type VerificationLevel,
  type WorkerKind,
} from "@yfcode/contracts";
import {
  ArtifactStore,
  ensureYfDirs,
  formatValidationIssues,
  Ledger,
  loadPolicyConfig,
  normalizePolicyCommandClass,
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
  commandCacheKey,
  createDriverReadTools,
  ToolPolicy,
  type AgentObserver,
  type Approver,
  type ModelGateway,
  type ToolDefinition,
  type ToolExecutionResult,
} from "@yfcode/engine";
import {
  checkScope,
  GitWorkspace,
  SetupCache,
  computeSetupCacheKey,
  runArgv,
  scrubEnv,
  type CollectSubmissionResult,
} from "@yfcode/workspace";
import { CodexWorkerRunner } from "@yfcode/adapter-codex";
import { ClaudeWorkerRunner } from "@yfcode/adapter-claude";
import { PiWorkerRunner } from "@yfcode/adapter-pi";
import { buildFlightBriefing } from "./briefing.js";
import { renderPlanCard, renderResultCard } from "./cards.js";
import { buildDriverSystemPrompt } from "./prompts.js";
import {
  evaluateGreenRun,
  evaluateRedRun,
  executeRepro,
  freezeReproFiles,
  safeRelativePath,
  writeOverlayFiles,
} from "./repro.js";
import { LlmTestAuthorRunner, type GateDraft, type TestAuthorRunner } from "./test-author.js";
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

/** Permission ceiling used by unattended batch runs (S1.3). */
export type UnattendedPolicy = BatchCeiling;

export interface UnattendedOptions {
  policy: UnattendedPolicy;
}

export interface RunConvoyOptions {
  repoRoot: string;
  goal: string;
  /** Optional caller-supplied run id (used by external frontends to correlate streaming events). */
  runId?: string;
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
  /** Override the Claude Code executable (tests use a fake script); defaults to `claude`. */
  claudeCommand?: string;
  /** Override the Pi executable (tests use a fake script); defaults to `pi`. */
  piCommand?: string;
  /** Optional cancellation signal (CLI wires SIGINT to it): aborts model calls, workers, subprocesses and tools. */
  signal?: AbortSignal;
  /** Extra worker runner overrides keyed by worker kind; native/codex/claude/pi are always wired by default. */
  extraWorkerRunners?: Partial<Record<ConcreteWorkerKind, WorkerRunner>>;
  /** When present, plan/result/approval decisions are made automatically inside this ceiling; outside it the run stops with needsYouReason. */
  unattended?: UnattendedOptions;
  /** Optional active-time budget (wall minus human waits). */
  budget?: { maxMinutes?: number };
  /** Injectable Test Author runner (tests / embedding); defaults to an independent LLM session. */
  testAuthorRunner?: TestAuthorRunner;
}

export interface ConvoyUsage {
  driver: { inputTokens: number; outputTokens: number };
  worker: { inputTokens: number; outputTokens: number };
  total: { inputTokens: number; outputTokens: number };
}

export interface ConvoyTiming {
  wallMs: number;
  humanWaitMs: number;
  activeMs: number;
}

export interface ConvoyResult {
  runId: string;
  status: RunStatus;
  phase: FlightPhase;
  attempts: AttemptRow[];
  evidence?: EvidenceBundle;
  exitCode: number;
  /** Set when unattended execution stopped because a human decision is required. */
  needsYouReason?: string;
  usage: ConvoyUsage;
  timing: ConvoyTiming;
  budgetExceeded?: boolean;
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

/** Maps project command names to command-class keys, then normalizes every requested class. */
export function normalizeContractAllowedCommands(classes: readonly string[], project: ProjectConfig): string[] {
  const mapped = classes.map((requested) => {
    const trimmed = requested.trim();
    const command = project.commands[trimmed];
    if (command) {
      const key = commandCacheKey(command.argv.join(" "));
      if (key !== undefined) return key;
    }
    return trimmed;
  });
  return [...new Set(mapped.map((item) => normalizePolicyCommandClass(item)))].sort();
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
      const tasks = ledger.listTasksByRun(run.id);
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
        const taskRow = tasks.find((task) => {
          if (!task.contractJson) return false;
          try {
            return (JSON.parse(task.contractJson) as TaskContract).taskId === attempt.taskId;
          } catch {
            return false;
          }
        });
        if (taskRow && (taskRow.status === "working" || taskRow.status === "verifying")) {
          const from = taskRow.status;
          taskRow.status = "error";
          taskRow.updatedAt = now;
          ledger.upsertTask(taskRow);
          events.push({
            runId: run.id,
            type: "state.changed",
            payload: { entity: "task", id: taskRow.id, from, to: "error", reason: "attempt_interrupted" },
            createdAt: now,
          });
        }
      }
      if (flight) {
        flight.phase = "interrupted";
        flight.updatedAt = now;
        flight.nextAction =
          flight.contracts.length > 0
            ? "上一次运行在派单/验证期间被中断：请检查已有合同与尝试（被中断的尝试标记为 interrupted），可调用 task_dispatch 为同一合同创建新尝试，或向用户说明。"
            : "上一次运行在规划阶段被中断：请重新只读调研仓库并调用 plan_submit 提交计划。";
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
  if (evidence.verification.gate) {
    const gate = evidence.verification.gate;
    const passed = gate.specs.filter((spec) => spec.passed).length;
    lines.push(`门禁：${gate.gateId}（独立性 ${gate.independenceTier}）通过 ${passed}/${gate.specs.length}；隐藏门禁细节仅在控制面证据中保留。`);
  }
  if (evidence.verification.integrityViolations && evidence.verification.integrityViolations.length > 0) {
    lines.push(`完整性违规：${evidence.verification.integrityViolations.join(", ")}`);
  }
  lines.push(`证据 ID：${evidence.id}（可用 evidence_read 查看完整证据 JSON）。下一步等待用户对 ResultCard 做出合并/打回/放弃的决定。`);
  return lines.join("\n");
}

class ConvoySession {
  readonly #options: RunConvoyOptions;
  readonly #ledger: Ledger;
  readonly #artifacts: ArtifactStore;
  readonly #runners: Partial<Record<ConcreteWorkerKind, WorkerRunner>>;
  readonly #taskState = new Map<string, { rowId: string; contract: TaskContract }>();
  readonly #internalAbort = new AbortController();
  readonly #signal: AbortSignal;
  readonly #setupCache: SetupCache;
  readonly #projectApprovalCommands: string[];
  readonly #unattendedApprover?: Approver;
  readonly #humanApprover?: Approver;
  readonly #startedAtMs = Date.now();
  readonly #budgetMaxMinutes?: number;
  readonly #autoRetriesUsed = new Map<string, number>();
  #humanWaitMs = 0;
  #budgetExceeded = false;
  #usage = { driverInputTokens: 0, driverOutputTokens: 0, workerInputTokens: 0, workerOutputTokens: 0 };

  #workspace!: GitWorkspace;
  #runId = "";
  #runShort = "";
  #baseCommit = "";
  #run!: RunRow;
  #flight!: FlightState;
  #driverLog?: SessionLog;
  #driverLoop?: AgentLoop;
  #driverSessionId?: string;
  #needsYouReason?: string;

  constructor(options: RunConvoyOptions, ledger: Ledger, artifacts: ArtifactStore) {
    this.#options = options;
    this.#ledger = ledger;
    this.#artifacts = artifacts;
    this.#signal = options.signal ? AbortSignal.any([options.signal, this.#internalAbort.signal]) : this.#internalAbort.signal;
    this.#setupCache = new SetupCache(options.paths.setupCacheDir);
    this.#projectApprovalCommands = loadPolicyConfig(path.resolve(options.repoRoot)).approvals.commands;
    this.#budgetMaxMinutes = options.budget?.maxMinutes;
    if (options.unattended) {
      const ceiling = options.unattended.policy;
      this.#unattendedApprover = async (request) => {
        if (!request.danger && request.cacheKey && ceiling.allowedCommands.includes(request.cacheKey)) {
          return "allow_session";
        }
        const target = request.command ?? request.targetPath ?? request.toolName;
        this.#markNeedsYou(`Worker 需要人工审批：${target}（${request.reason}）`);
        return "deny";
      };
    }
    if (!options.unattended && options.approver) {
      const innerApprover = options.approver;
      this.#humanApprover = (request) => this.#measureHumanWait(() => innerApprover(request));
    }
    const workerApprover = this.#unattendedApprover ?? this.#humanApprover;
    const workerObserver = options.observerFor?.("worker");
    const nativeRunner = new NativeWorkerRunner({
      gateway: options.gatewayFor("worker", options.workerModel),
      model: options.workerModel,
      maxSteps: options.config.limits.maxSteps.worker,
      artifacts,
      redactor: options.redactor,
      sessionsDir: options.paths.sessionsDir,
      projectApprovalCommands: [
        ...this.#projectApprovalCommands,
        ...(options.unattended ? options.unattended.policy.allowedCommands : []),
      ],
      ...(workerApprover ? { approver: workerApprover } : {}),
      ...(workerObserver ? { observer: workerObserver } : {}),
    });
    const codexModel = options.config.models.codex.trim();
    const codexModelOption =
      codexModel.length > 0 && codexModel.toLowerCase() !== "inherit" ? { model: codexModel } : {};
    const codexRunner = new CodexWorkerRunner({
      artifacts,
      redactor: options.redactor,
      sessionsDir: options.paths.sessionsDir,
      timeoutMs: options.config.limits.codexTimeoutSec * 1000,
      ...codexModelOption,
      ...(options.codexCommand ? { codexCommand: options.codexCommand } : {}),
      ...(workerObserver ? { observer: workerObserver } : {}),
    });
    const claudeModel = options.config.models.claude.trim();
    const claudeModelOption =
      claudeModel.length > 0 && claudeModel.toLowerCase() !== "inherit" ? { model: claudeModel } : {};
    const claudeRunner = new ClaudeWorkerRunner({
      artifacts,
      redactor: options.redactor,
      sessionsDir: options.paths.sessionsDir,
      timeoutMs: options.config.limits.claudeTimeoutSec * 1000,
      ...claudeModelOption,
      ...(options.claudeCommand ? { claudeCommand: options.claudeCommand } : {}),
      ...(workerObserver ? { observer: workerObserver } : {}),
    });
    const piModel = options.config.models.pi.trim();
    const piModelOption = piModel.length > 0 && piModel.toLowerCase() !== "inherit" ? { model: piModel } : {};
    const piRunner = new PiWorkerRunner({
      artifacts,
      redactor: options.redactor,
      sessionsDir: options.paths.sessionsDir,
      timeoutMs: options.config.limits.piTimeoutSec * 1000,
      ...piModelOption,
      ...(options.piCommand ? { piCommand: options.piCommand } : {}),
      ...(workerObserver ? { observer: workerObserver } : {}),
    });
    this.#runners = { native: nativeRunner, codex: codexRunner, claude: claudeRunner, pi: piRunner, ...options.extraWorkerRunners };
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
    this.#runId = options.runId ?? newId("run");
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
      driverSessions: [],
      contracts: [],
      attempts: [],
      decisions: [],
      openQuestions: [],
      pending: null,
      nextAction: "只读调研仓库并调用 plan_submit 提交恰好一个任务的计划",
      updatedAt: now,
    };
    const driverSessionId = this.#createDriverSession(options.driverModel);
    this.#ledger.withTransaction(() => {
      this.#commit([
        {
          runId: this.#runId,
          type: "run.created",
          payload: { goal: options.goal, repoRoot, baseCommit: this.#baseCommit, driverModel: options.driverModel, driverSessionId },
          createdAt: now,
        },
        {
          runId: this.#runId,
          type: "driver.session_started",
          payload: { sessionId: driverSessionId, model: options.driverModel, resumed: false },
          createdAt: now,
        },
      ]);
    });
    try {
      return await this.#mainLoop(options.goal);
    } finally {
      this.#driverLog?.append("session.closed", { status: this.#run.status });
    }
  }

  /** Resumes an existing Run from its FlightState (pending plan, pending result card, ready/planning, or interrupted). */
  async resume(runId: string, resumeModel?: string): Promise<ConvoyResult> {
    const options = this.#options;
    const run = this.#ledger.getRun(runId);
    if (!run) throw new RuntimeError(`未找到 Run: ${runId}`, { hint: "用 yf runs 查看已有 Run。" });
    if (!run.flightJson) throw new RuntimeError(`Run ${runId} 缺少 FlightState，无法恢复。`);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(run.flightJson) as unknown;
    } catch (error) {
      throw new RuntimeError(`Run ${runId} 的 FlightState 不是合法 JSON：${errorMessage(error)}`);
    }
    const parsed = flightStateSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new RuntimeError(`Run ${runId} 的 FlightState 校验失败：${formatValidationIssues(parsed.error.issues)}`);
    }
    if (run.status === "completed" || run.status === "cancelled" || run.status === "failed") {
      throw new UsageError(`Run ${runId} 已处于终态（${run.status}），无需恢复。`, {
        hint: "可用 yf runs show <runId> 查看记录。",
      });
    }
    this.#runId = run.id;
    this.#runShort = shortId(run.id);
    this.#run = run;
    this.#flight = parsed.data;
    this.#baseCommit = run.baseCommit;
    this.#workspace = new GitWorkspace({
      repoRoot: run.repoRoot,
      worktreesDir: options.paths.worktreesDir,
      guardDir: path.join(options.paths.home, "git-guard"),
    });
    for (const contract of this.#flight.contracts) {
      this.#taskState.set(contract.taskId, { rowId: `task_${this.#runShort}_${contract.taskId}`, contract });
    }
    try {
      return await this.#resumeFlow(resumeModel);
    } finally {
      this.#driverLog?.append("session.closed", { status: this.#run.status });
    }
  }

  /** Records a user-requested brain swap at the resume boundary (before any new Driver turn). */
  #switchBrainIfRequested(resumeModel?: string): void {
    const requested = resumeModel?.trim();
    if (!requested || requested.length === 0) return;
    const previousModel = this.#flight.brain.model;
    if (requested === previousModel) return;
    const previousSessionId = this.#flight.driverSessions?.at(-1)?.sessionId ?? null;
    const at = nowIso();
    this.#flight.brain.model = requested;
    this.#run.driverModel = requested;
    this.#flight.decisions.push({ at, by: "user", type: "brain.switched", detail: `${previousModel} → ${requested}` });
    this.#ledger.withTransaction(() => {
      this.#commit([
        {
          runId: this.#runId,
          type: "brain.switched",
          payload: { from: previousModel, to: requested, fromSessionId: previousSessionId },
          createdAt: at,
        },
      ]);
    });
  }

  /** Creates a fresh Driver session using flight.brain.model (old session JSONL stays read-only). */
  #startResumedDriver(reason: string): void {
    const model = this.#flight.brain.model;
    const previousSessionId = this.#flight.driverSessions?.at(-1)?.sessionId ?? null;
    const at = nowIso();
    const newSessionId = this.#createDriverSession(model);
    const events: NewEvent[] = [
      {
        runId: this.#runId,
        type: "driver.session_started",
        payload: { sessionId: newSessionId, model, resumed: true, reason, fromSessionId: previousSessionId },
        createdAt: at,
      },
    ];
    this.#ledger.withTransaction(() => {
      this.#commit(events);
    });
  }

  #briefing(extraNote?: string): string {
    return buildFlightBriefing({
      flight: this.#flight,
      run: this.#run,
      tasks: this.#ledger.listTasksByRun(this.#runId),
      attempts: this.#ledger.listAttemptsByRun(this.#runId),
      ...(extraNote !== undefined ? { extraNote } : {}),
    });
  }

  async #resumeFlow(resumeModel?: string): Promise<ConvoyResult> {
    this.#switchBrainIfRequested(resumeModel);
    const pending = this.#flight.pending;
    if (pending?.type === "plan_approval") {
      if (!pending.draft || !pending.contract) {
        throw new RuntimeError("无法恢复待确认的计划：FlightState 缺少 draft/contract（可能由旧版本写入）。");
      }
      const draft = pending.draft;
      const contract = pending.contract;
      const cardText = renderPlanCard({
        runId: this.#runId,
        goal: this.#flight.goal,
        driverModel: this.#flight.brain.model,
        draft,
        contract,
        projectConfig: this.#options.projectConfig,
      });
      const decision = await this.#options.callbacks.confirmPlan({
        runId: this.#runId,
        goal: this.#flight.goal,
        cardText,
        draft,
        contract,
      });
      const toolMessage = this.#applyPlanDecision(draft, contract, decision);
      this.#startResumedDriver("resume_pending_plan");
      const extraNote = decision.approved
        ? `用户刚刚在恢复会话中确认了计划：${toolMessage}`
        : `用户刚刚在恢复会话中拒绝了计划：${toolMessage}`;
      return await this.#mainLoop(this.#briefing(extraNote));
    }
    if (pending?.type === "merge_decision") {
      const outcome = await this.#processPendingMergeDecision();
      if (outcome.stop) return this.#result(outcome.exitCode);
      this.#startResumedDriver("resume_after_rework");
      return await this.#mainLoop(this.#briefing(outcome.nextInput));
    }
    // No pending card: resume from planning / ready / interrupted with a fresh Driver session carrying the FlightState briefing.
    if (this.#run.status === "interrupted") {
      const fromStatus = this.#run.status;
      const phase: FlightPhase = this.#flight.contracts.length > 0 ? "ready" : "planning";
      this.#flight.phase = phase;
      this.#run.status = phase;
      this.#flight.decisions.push({ at: nowIso(), by: "driver", type: "run.resumed", detail: `从 interrupted 恢复为 ${phase}` });
      this.#ledger.withTransaction(() => {
        this.#commit([
          {
            runId: this.#runId,
            type: "state.changed",
            payload: { entity: "run", from: fromStatus, to: phase, reason: "resume_interrupted" },
            createdAt: nowIso(),
          },
        ]);
      });
    } else if (this.#flight.phase === "interrupted") {
      this.#flight.phase = this.#run.status === "ready" ? "ready" : "planning";
      this.#flight.decisions.push({ at: nowIso(), by: "driver", type: "run.resumed", detail: `恢复为 ${this.#flight.phase}` });
    }
    this.#startResumedDriver("resume");
    return await this.#mainLoop(this.#briefing());
  }

  /** Creates a fresh Driver session (initial, resumed, or brain-switched). The old session JSONL stays read-only. */
  #createDriverSession(model: string): string {
    const options = this.#options;
    const repoRoot = path.resolve(options.repoRoot);
    const sessionId = newId("session");
    const log = SessionLog.forSession(options.paths.sessionsDir, sessionId, options.redactor);
    const resumed = (this.#flight.driverSessions?.length ?? 0) > 0;
    log.append("session.started", {
      mode: "driver",
      runId: this.#runId,
      model,
      goal: options.goal,
      repoRoot,
      resumed,
    });
    this.#flight.driverSessions = [
      ...(this.#flight.driverSessions ?? []),
      { sessionId, model, startedAt: nowIso() },
    ];
    const driverObserver = options.observerFor?.("driver");
    this.#driverLog = log;
    this.#driverSessionId = sessionId;
    this.#driverLoop = new AgentLoop({
      gateway: options.gatewayFor("driver", model),
      model,
      systemPrompt: buildDriverSystemPrompt({ repoRoot, projectConfig: options.projectConfig }),
      tools: this.#buildDriverTools(),
      policy: new ToolPolicy({ workspaceRoot: repoRoot }),
      workingDir: repoRoot,
      workspaceRoot: repoRoot,
      ...(this.#humanApprover ? { approver: this.#humanApprover } : {}),
      sessionLog: log,
      artifacts: this.#artifacts,
      ...(driverObserver ? { observer: driverObserver } : {}),
      maxSteps: options.config.limits.maxSteps.driver,
    });
    return sessionId;
  }

  /** Updates flight state, run phase projection, and appends events (+flight.updated) atomically. */
  #commit(events: NewEvent[] = []): void {
    const now = nowIso();
    this.#flight.updatedAt = now;
    this.#syncFlightMetrics(now);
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

  async #measureHumanWait<T>(fn: () => Promise<T>): Promise<T> {
    const started = Date.now();
    try {
      return await fn();
    } finally {
      this.#humanWaitMs += Math.max(0, Date.now() - started);
      if (this.#flight) this.#syncFlightMetrics(nowIso());
    }
  }

  #activeMs(nowMs = Date.now()): number {
    const wallMs = Math.max(0, nowMs - this.#startedAtMs);
    const humanWaitMs = Math.min(wallMs, this.#humanWaitMs);
    return Math.max(0, wallMs - humanWaitMs);
  }

  #timingSnapshot(): ConvoyTiming {
    const nowMs = Date.now();
    const wallMs = Math.max(0, nowMs - this.#startedAtMs);
    const humanWaitMs = Math.min(wallMs, this.#humanWaitMs);
    return { wallMs, humanWaitMs, activeMs: Math.max(0, wallMs - humanWaitMs) };
  }

  #usageSnapshot(): ConvoyUsage {
    const driver = { inputTokens: this.#usage.driverInputTokens, outputTokens: this.#usage.driverOutputTokens };
    const worker = { inputTokens: this.#usage.workerInputTokens, outputTokens: this.#usage.workerOutputTokens };
    return {
      driver,
      worker,
      total: {
        inputTokens: driver.inputTokens + worker.inputTokens,
        outputTokens: driver.outputTokens + worker.outputTokens,
      },
    };
  }

  #syncFlightMetrics(at = nowIso()): void {
    this.#flight.usage = { ...this.#usage };
    const timing = this.#timingSnapshot();
    this.#flight.timing = timing;
    void at;
  }

  #checkBudgetExceeded(): boolean {
    if (this.#budgetMaxMinutes === undefined) return false;
    if (this.#activeMs() > this.#budgetMaxMinutes * 60_000) {
      this.#budgetExceeded = true;
      return true;
    }
    return false;
  }

  #evidenceEvents(attemptId: string, evidence: EvidenceBundle, createdAt: string): NewEvent[] {
    return [
      {
        runId: this.#runId,
        type: "verify.finished",
        payload: {
          attemptId,
          taskId: evidence.taskId,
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
        createdAt,
      },
      {
        runId: this.#runId,
        type: "evidence.created",
        payload: {
          evidenceId: evidence.id,
          attemptId,
          taskId: evidence.taskId,
          verdict: evidence.verdict,
          digest: evidence.digest,
          changedFiles: evidence.changedFiles.length,
        },
        createdAt,
      },
    ];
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
      ...(this.#needsYouReason ? { needsYouReason: this.#needsYouReason } : {}),
      usage: this.#usageSnapshot(),
      timing: this.#timingSnapshot(),
      ...(this.#budgetExceeded ? { budgetExceeded: true } : {}),
    };
  }

  #markNeedsYou(reason: string): void {
    if (!this.#needsYouReason) this.#needsYouReason = reason;
    if (!this.#internalAbort.signal.aborted) this.#internalAbort.abort();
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
          if (this.#options.unattended) {
            this.#markNeedsYou(`Driver 请求用户澄清：${input.question}`);
            return { content: "无人值守批次无法向用户提问，本条目已中止并等待人工处理（needs_you）。", isError: true };
          }
          const answer = await this.#measureHumanWait(() =>
            this.#options.callbacks.askUser({
              runId: this.#runId,
              question: input.question,
              ...(input.options ? { options: input.options } : {}),
            }),
          );
          return { content: `用户回答：${answer}` };
        },
      },
    ];
    return [...createDriverReadTools(), ...orchestrationTools];
  }

  #resolveWorkerKind(requested?: WorkerKind): ConcreteWorkerKind {
    const configuredDefault: WorkerKind = this.#options.config.worker.default;
    let kind: WorkerKind = this.#options.workerOverride ?? requested ?? configuredDefault;
    if (kind === "auto") {
      kind =
        configuredDefault === "codex"
          ? "codex"
          : configuredDefault === "claude"
            ? "claude"
            : configuredDefault === "pi"
              ? "pi"
              : "native";
    }
    if (kind === "codex") return "codex";
    if (kind === "claude") return "claude";
    if (kind === "pi") return "pi";
    return "native";
  }

  async #prepareReproBaseline(
    draftTask: PlanDraft["tasks"][number],
    files: ReproFile[],
  ): Promise<{ spec?: ReproSpec; degraded?: ReproDegraded; events: NewEvent[] }> {
    const repro = draftTask.repro!;
    const at = nowIso();
    const makeDegraded = (
      reason: ReproDegraded["reason"],
      detail: string,
      run?: { exitCode: number | null; timedOut: boolean },
      attempts = 1,
    ): { degraded: ReproDegraded; events: NewEvent[] } => {
      const degraded: ReproDegraded = {
        reason,
        detail,
        ...(run ? { exitCode: run.exitCode, timedOut: run.timedOut } : {}),
        attempts,
      };
      return {
        degraded,
        events: [
          {
            runId: this.#runId,
            type: "repro.degraded",
            payload: { taskId: draftTask.taskId, argv: repro.argv, reason, detail, attempts },
            createdAt: at,
          },
        ],
      };
    };
    if (draftTask.taskType !== "bugfix") {
      return makeDegraded("not_bugfix", `L1 仅适用于 bugfix（当前 ${draftTask.taskType}）`);
    }
    let baselineWorktree: string | undefined;
    try {
      const created = this.#workspace.createDetachedWorktree({
        baseCommit: this.#baseCommit,
        runId: this.#runId,
        label: `baseline-${draftTask.taskId}-${Date.now()}`,
      });
      baselineWorktree = created.worktreePath;
      const setup = this.#options.projectConfig.setup;
      if (setup) {
        const cacheKey = computeSetupCacheKey(baselineWorktree, setup.argv);
        const restored = this.#setupCache.restore(this.#workspace.repoHash, cacheKey, baselineWorktree);
        if (!restored.restored) {
          const setupResult = await runArgv(setup.argv, {
            cwd: baselineWorktree,
            env: scrubEnv(process.env),
            timeoutMs: (setup.timeoutSec ?? this.#options.config.limits.commandTimeoutSec) * 1000,
            ...(this.#signal ? { signal: this.#signal } : {}),
          });
          if (setupResult.spawnError !== undefined || setupResult.timedOut || setupResult.exitCode !== 0) {
            const out = makeDegraded(
              "environment_error",
              `基线 setup 失败: ${setupResult.spawnError ?? (setupResult.timedOut ? "超时" : `退出码 ${setupResult.exitCode ?? "null"}`)}`,
              { exitCode: setupResult.exitCode, timedOut: setupResult.timedOut },
            );
            return { ...out, events: out.events };
          }
          try {
            this.#setupCache.save(this.#workspace.repoHash, cacheKey, baselineWorktree, setup.argv);
          } catch {
            // baseline setup cache save is best-effort
          }
        }
      }
      const defaultTimeoutMs = this.#options.config.limits.commandTimeoutSec * 1000;
      const first = await executeRepro({
        worktreePath: baselineWorktree,
        argv: repro.argv,
        ...(repro.cwd ? { cwd: repro.cwd } : {}),
        ...(repro.timeoutSec ? { timeoutSec: repro.timeoutSec } : {}),
        files,
        artifacts: this.#artifacts,
        defaultTimeoutMs,
        ...(this.#signal ? { signal: this.#signal } : {}),
      });
      const firstRed = evaluateRedRun(first.run, repro.redSignature);
      if (!firstRed.ok) {
        const reason = firstRed.environmentError ? "environment_error" : "no_valid_red";
        const out = makeDegraded(reason, firstRed.detail ?? "基线 repro 未形成有效红灯", first.run, 1);
        return out;
      }
      // Re-run once to reject flaky repros (a red that flips green is not a valid gate).
      const second = await executeRepro({
        worktreePath: baselineWorktree,
        argv: repro.argv,
        ...(repro.cwd ? { cwd: repro.cwd } : {}),
        ...(repro.timeoutSec ? { timeoutSec: repro.timeoutSec } : {}),
        files,
        artifacts: this.#artifacts,
        defaultTimeoutMs,
        ...(this.#signal ? { signal: this.#signal } : {}),
      });
      const secondRed = evaluateRedRun(second.run, repro.redSignature);
      if (!secondRed.ok) {
        const reason = secondRed.environmentError ? "environment_error" : "flaky";
        const out = makeDegraded(
          reason,
          secondRed.environmentError ? (secondRed.detail ?? "复跑环境错误") : "基线 repro 第一次失败、第二次通过（flaky），不作为有效红灯",
          second.run,
          2,
        );
        return out;
      }
      const baseline: ReproBaseline = {
        ranAt: nowIso(),
        exitCode: second.run.exitCode,
        timedOut: second.run.timedOut,
        durationMs: second.run.durationMs,
        matched: true,
        attempts: 2,
        logRef: second.logRef,
        ...(second.stdoutTail !== undefined ? { stdoutTail: second.stdoutTail } : {}),
        ...(second.stderrTail !== undefined ? { stderrTail: second.stderrTail } : {}),
      };
      const spec: ReproSpec = {
        id: `repro_${this.#runShort}_${draftTask.taskId}`,
        argv: [...repro.argv],
        ...(repro.cwd ? { cwd: repro.cwd } : {}),
        ...(repro.timeoutSec ? { timeoutSec: repro.timeoutSec } : {}),
        files,
        ...(repro.redSignature ? { redSignature: repro.redSignature } : {}),
        baseline,
      };
      return {
        spec,
        events: [
          {
            runId: this.#runId,
            type: "repro.baseline",
            payload: {
              taskId: draftTask.taskId,
              reproId: spec.id,
              argv: spec.argv,
              exitCode: baseline.exitCode,
              attempts: baseline.attempts,
              matched: true,
              logRef: baseline.logRef ?? null,
            },
            createdAt: baseline.ranAt,
          },
        ],
      };
    } catch (error) {
      return makeDegraded("environment_error", `基线 repro 执行失败: ${errorMessage(error)}`);
    } finally {
      if (baselineWorktree) {
        try {
          this.#workspace.removeWorktree(baselineWorktree);
        } catch {
          // best effort cleanup
        }
      }
    }
  }

  async #prepareL2Gates(
    draftTask: PlanDraft["tasks"][number],
    project: ProjectConfig,
    preliminaryContract: TaskContract,
  ): Promise<{ gate?: GateRevision; degraded?: GateDegraded; events: NewEvent[] }> {
    const at = nowIso();
    const degrade = (reason: GateDegraded["reason"], detail: string) => ({
      degraded: { reason, detail } satisfies GateDegraded,
      events: [
        {
          runId: this.#runId,
          type: "gate.probed" as const,
          payload: { taskId: draftTask.taskId, success: false, reason, detail },
          createdAt: at,
        },
      ],
    });
    let draft: GateDraft & { authorSessionId?: string };
    try {
      const runner =
        this.#options.testAuthorRunner ??
        new LlmTestAuthorRunner({
          gateway: this.#options.gatewayFor("worker", this.#options.config.models.testAuthor),
          model: this.#options.config.models.testAuthor,
          artifacts: this.#artifacts,
          redactor: this.#options.redactor,
          sessionsDir: this.#options.paths.sessionsDir,
        });
      draft = await runner.run({
        contract: preliminaryContract,
        repoRoot: path.resolve(this.#options.repoRoot),
        taskId: draftTask.taskId,
        runId: this.#runId,
        ...(this.#signal ? { signal: this.#signal } : {}),
      });
    } catch (error) {
      return degrade("test_author_failed", errorMessage(error));
    }
    if (!draft.specs.some((spec) => spec.visibility === "hidden")) {
      return degrade("no_hidden_gate", "Test Author 未提供 hidden 门禁");
    }
    if (draft.referenceFiles.length === 0) {
      return degrade("no_reference", "Test Author 未提供私有参考补丁");
    }
    const gateFileContents = new Map<string, string>();
    const specMetas: GateSpec[] = [];
    try {
      for (const spec of draft.specs) {
        const metaFiles: GateSpec["files"] = [];
        for (const file of spec.files ?? []) {
          const relative = safeRelativePath(file.path);
          const previous = gateFileContents.get(relative);
          if (previous !== undefined && previous !== file.content) {
            throw new RuntimeError(`门禁文件路径冲突: ${relative}`);
          }
          gateFileContents.set(relative, file.content);
          metaFiles.push({
            path: relative,
            sha256: sha256Hex(file.content),
            ...(spec.visibility === "public" ? { content: file.content } : {}),
          });
        }
        specMetas.push({
          id: spec.id,
          kind: "test",
          visibility: spec.visibility,
          argv: [...spec.argv],
          ...(spec.cwd ? { cwd: safeRelativePath(spec.cwd) } : {}),
          ...(spec.timeoutSec ? { timeoutSec: spec.timeoutSec } : {}),
          expectedBefore: "fail",
          expectedAfter: "pass",
          ...(spec.redSignature ? { redSignature: spec.redSignature } : {}),
          contractClause: spec.contractClause,
          derivation: spec.derivation,
          files: metaFiles,
        });
      }
      for (const file of draft.referenceFiles) {
        const relative = safeRelativePath(file.path);
        if (gateFileContents.has(relative)) {
          throw new RuntimeError(`参考补丁不得修改门禁文件: ${relative}`);
        }
        if (checkScope([relative], project.protectedPaths, []).withinAllowed) {
          throw new RuntimeError(`参考补丁不得修改受保护路径: ${relative}`);
        }
      }
    } catch (error) {
      return degrade("invalid_gate", errorMessage(error));
    }
    const gateId = newId("gate");
    const gateDir = path.join(this.#options.paths.gatesDir, this.#workspace.repoHash, draftTask.taskId, gateId);
    const gateFilesMeta = [...gateFileContents.entries()]
      .map(([filePath, content]) => {
        const visibility = draft.specs.find((spec) => (spec.files ?? []).some((file) => safeRelativePath(file.path) === filePath))?.visibility;
        return {
          path: filePath,
          sha256: sha256Hex(content),
          ...(visibility === "public" ? { content } : {}),
        };
      })
      .sort((a, b) => a.path.localeCompare(b.path));
    const referenceFilesMeta = draft.referenceFiles
      .map((file) => ({ path: safeRelativePath(file.path), sha256: sha256Hex(file.content) }))
      .sort((a, b) => a.path.localeCompare(b.path));
    try {
      for (const [filePath, content] of gateFileContents) {
        const target = path.join(gateDir, "files", filePath);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, content, "utf8");
      }
      for (const file of draft.referenceFiles) {
        const target = path.join(gateDir, "reference", safeRelativePath(file.path));
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, file.content, "utf8");
      }
    } catch (error) {
      return degrade("invalid_gate", `写入门禁控制面目录失败: ${errorMessage(error)}`);
    }

    let probeWorktree: string | undefined;
    try {
      const created = this.#workspace.createDetachedWorktree({
        baseCommit: this.#baseCommit,
        runId: this.#runId,
        label: `gate-probe-${draftTask.taskId}-${Date.now()}`,
      });
      probeWorktree = created.worktreePath;
      const setup = project.setup;
      if (setup) {
        const cacheKey = computeSetupCacheKey(probeWorktree, setup.argv);
        const restored = this.#setupCache.restore(this.#workspace.repoHash, cacheKey, probeWorktree);
        if (!restored.restored) {
          const setupResult = await runArgv(setup.argv, {
            cwd: probeWorktree,
            env: scrubEnv(process.env),
            timeoutMs: (setup.timeoutSec ?? this.#options.config.limits.commandTimeoutSec) * 1000,
            ...(this.#signal ? { signal: this.#signal } : {}),
          });
          if (setupResult.spawnError !== undefined || setupResult.timedOut || setupResult.exitCode !== 0) {
            return degrade("unproven", `门禁 probe 的 setup 失败: ${setupResult.spawnError ?? setupResult.exitCode}`);
          }
          try {
            this.#setupCache.save(this.#workspace.repoHash, cacheKey, probeWorktree, setup.argv);
          } catch {
            // best effort
          }
        }
      }
      const runSpecs = async (phase: "baseline" | "reference") => {
        for (const spec of specMetas) {
          const cwd = path.resolve(probeWorktree!, spec.cwd ?? ".");
          const root = path.resolve(probeWorktree!);
          if (cwd !== root && !cwd.startsWith(`${root}${path.sep}`)) {
            return { ok: false, detail: `门禁 ${spec.id} cwd 越界` };
          }
          const run = await runArgv(spec.argv, {
            cwd,
            env: scrubEnv(process.env),
            timeoutMs: (spec.timeoutSec ?? this.#options.config.limits.commandTimeoutSec) * 1000,
            ...(this.#signal ? { signal: this.#signal } : {}),
          });
          const evaluation = phase === "baseline" ? evaluateRedRun(run, spec.redSignature) : evaluateGreenRun(run);
          if (!evaluation.ok) {
            return { ok: false, detail: `门禁 ${spec.id} ${phase} 未通过: ${evaluation.detail ?? "unknown"}` };
          }
        }
        return { ok: true };
      };
      const allGateFiles = [...gateFileContents.entries()].map(([filePath, content]) => ({ path: filePath, content }));
      const restoreGate = writeOverlayFiles(probeWorktree, allGateFiles);
      let restoreRef: (() => void) | undefined;
      try {
        const baseline = await runSpecs("baseline");
        if (!baseline.ok) return degrade("unproven", baseline.detail ?? "baseline red probe failed");
        restoreRef = writeOverlayFiles(
          probeWorktree,
          draft.referenceFiles.map((file) => ({ path: safeRelativePath(file.path), content: file.content })),
        );
        const reference = await runSpecs("reference");
        if (!reference.ok) return degrade("unproven", reference.detail ?? "reference green probe failed");
      } finally {
        restoreRef?.();
        restoreGate();
      }
    } catch (error) {
      return degrade("unproven", `门禁 probe 执行异常: ${errorMessage(error)}`);
    } finally {
      if (probeWorktree) {
        try {
          this.#workspace.removeWorktree(probeWorktree);
        } catch {
          // best effort
        }
      }
    }
    const model = this.#options.config.models.testAuthor;
    const independenceTier: "T0" | "T1" = model === this.#options.workerModel ? "T0" : "T1";
    const createdAt = nowIso();
    const body = {
      id: gateId,
      taskId: draftTask.taskId,
      version: 1 as const,
      profile: "red_green" as const,
      specs: specMetas,
      gateDir,
      files: gateFilesMeta,
      referenceFiles: referenceFilesMeta,
      independenceTier,
      authorSessionId: draft.authorSessionId ?? "test_author_external",
      probeResult: { baselineRed: true, referenceGreen: true, signatureMatched: true },
      createdAt,
    };
    const gate: GateRevision = { ...body, digest: sha256Digest(body) };
    return {
      gate,
      events: [
        {
          runId: this.#runId,
          type: "gate.probed",
          payload: {
            taskId: draftTask.taskId,
            gateId,
            success: true,
            independenceTier,
            specCount: specMetas.length,
            hiddenCount: specMetas.filter((spec) => spec.visibility === "hidden").length,
            baselineRed: true,
            referenceGreen: true,
          },
          createdAt,
        },
      ],
    };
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
    let permissions: TaskPermissions | undefined;
    if (draftTask.permissions) {
      const allowedCommands: string[] = [];
      try {
        allowedCommands.push(...normalizeContractAllowedCommands(draftTask.permissions.allowedCommands, project));
      } catch (error) {
        return {
          content: `permissions.allowedCommands 非法：${errorMessage(error)}。请使用命令类（例如 "pnpm test"）或项目命令名（例如 "test"），不要包含选项开关或 shell 链接。`,
          isError: true,
        };
      }
      const allowProtectedPaths = [
        ...new Set(draftTask.permissions.allowProtectedPaths.map((item) => item.trim()).filter((item) => item.length > 0)),
      ];
      permissions = {
        allowProtectedPaths,
        network: draftTask.permissions.network,
        ...(draftTask.permissions.networkAllowlist !== undefined
          ? {
              networkAllowlist: [
                ...new Set(draftTask.permissions.networkAllowlist.map((item) => item.trim()).filter((item) => item.length > 0)),
              ],
            }
          : {}),
        allowedCommands,
      };
    }
    const allowedProtected = new Set(permissions?.allowProtectedPaths ?? []);
    const baseMustNotEdit = [...new Set([...(draftTask.mustNotEdit ?? []), ...project.protectedPaths])].filter(
      (pattern) => !allowedProtected.has(pattern),
    );
    const requestedLevel = draftTask.verificationLevel ?? "auto";
    let reproSpec: ReproSpec | undefined;
    let reproDegraded: ReproDegraded | undefined;
    let reproEvents: NewEvent[] = [];
    let gateRevision: GateRevision | undefined;
    let gateDegraded: GateDegraded | undefined;
    let gateEvents: NewEvent[] = [];
    if (requestedLevel === "l2") {
      const preliminary = freezeContract({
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
          ...(draftTask.acceptanceClauses && draftTask.acceptanceClauses.length > 0
            ? { acceptanceClauses: draftTask.acceptanceClauses }
            : {}),
        },
        scope: { allowedPaths: draftTask.allowedPaths, mustNotEdit: baseMustNotEdit },
        verification: { commands: draftTask.verificationCommands },
        worker: { kind: workerKind },
        ...(permissions ? { permissions } : {}),
        budget: { maxSteps: this.#options.config.limits.maxSteps.worker },
        createdAt: nowIso(),
      });
      const prepared = await this.#prepareL2Gates(draftTask, project, preliminary);
      gateRevision = prepared.gate;
      gateDegraded = prepared.degraded;
      gateEvents = prepared.events;
      if (!gateRevision && draftTask.repro) {
        let frozenFiles: ReproFile[];
        try {
          frozenFiles = freezeReproFiles(draftTask.repro.files);
        } catch (error) {
          return { content: `repro.files 非法：${errorMessage(error)}`, isError: true };
        }
        const fallback = await this.#prepareReproBaseline(draftTask, frozenFiles);
        reproSpec = fallback.spec;
        if (fallback.degraded) reproDegraded = fallback.degraded;
        reproEvents = fallback.events;
      }
    } else if (requestedLevel !== "l0" && (draftTask.repro || requestedLevel === "l1")) {
      if (!draftTask.repro) {
        const at = nowIso();
        reproDegraded = { reason: "no_repro", detail: "请求 L1 但计划没有提供 repro 提案" };
        reproEvents = [
          {
            runId: this.#runId,
            type: "repro.degraded",
            payload: { taskId: draftTask.taskId, reason: "no_repro", detail: reproDegraded.detail },
            createdAt: at,
          },
        ];
      } else {
        let frozenFiles: ReproFile[];
        try {
          frozenFiles = freezeReproFiles(draftTask.repro.files);
        } catch (error) {
          return { content: `repro.files 非法：${errorMessage(error)}`, isError: true };
        }
        const prepared = await this.#prepareReproBaseline(draftTask, frozenFiles);
        reproSpec = prepared.spec;
        reproDegraded = prepared.degraded;
        reproEvents = prepared.events;
      }
    }
    const mustNotEdit = [
      ...new Set([
        ...baseMustNotEdit,
        ...(reproSpec?.files.map((file) => file.path) ?? []),
        ...(gateRevision?.files.map((file) => file.path) ?? []),
      ]),
    ];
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
        ...(draftTask.acceptanceClauses && draftTask.acceptanceClauses.length > 0
          ? { acceptanceClauses: draftTask.acceptanceClauses }
          : {}),
      },
      scope: { allowedPaths: draftTask.allowedPaths, mustNotEdit },
      verification: {
        commands: draftTask.verificationCommands,
        ...(gateRevision
          ? { level: "L2" as VerificationLevel }
          : reproSpec
            ? { level: "L1" as VerificationLevel }
            : reproDegraded || gateDegraded
              ? { level: "L0" as VerificationLevel }
              : {}),
        ...(reproSpec ? { repro: reproSpec } : {}),
        ...(reproDegraded ? { reproDegraded } : {}),
        ...(gateRevision ? { gates: gateRevision } : {}),
        ...(gateDegraded ? { gateDegraded } : {}),
      },
      worker: { kind: workerKind },
      ...(permissions ? { permissions } : {}),
      budget: { maxSteps: this.#options.config.limits.maxSteps.worker },
      createdAt: now,
    });

    this.#flight.plan = {
      summary: draft.summary,
      tasks: [{ taskId: draftTask.taskId, title: draftTask.title, goal: draftTask.goal }],
    };
    this.#flight.phase = "awaiting_plan_approval";
    this.#flight.pending = { type: "plan_approval", taskId: draftTask.taskId, draft, contract };
    this.#flight.nextAction = "等待用户确认计划";
    this.#run.status = "awaiting_plan_approval";
    this.#ledger.withTransaction(() => {
      this.#commit([
        ...gateEvents,
        ...reproEvents,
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
      driverModel: this.#flight.brain.model,
      draft,
      contract,
      projectConfig: project,
    });
    if (this.#options.unattended) {
      const violation = this.#unattendedPlanViolation(contract);
      if (violation) {
        this.#markNeedsYou(`计划超出批次权限天花板：${violation}`);
        const at = nowIso();
        this.#ledger.withTransaction(() => {
          this.#commit([
            {
              runId: this.#runId,
              type: "policy.denied",
              payload: { taskId: contract.taskId, contractId: contract.id, reason: violation, source: "unattended_ceiling" },
              createdAt: at,
            },
          ]);
        });
        return { content: `无人值守策略拒绝该计划（${violation}）。本条目已中止并等待人工处理（needs_you）。`, isError: true };
      }
      return { content: this.#applyPlanDecision(draft, contract, { approved: true }, "policy") };
    }
    const decision = await this.#measureHumanWait(() =>
      this.#options.callbacks.confirmPlan({
        runId: this.#runId,
        goal: this.#options.goal,
        cardText,
        draft,
        contract,
      }),
    );

    return { content: this.#applyPlanDecision(draft, contract, decision) };
  }

  #coveredByCeiling(requirement: string, ceiling: readonly string[]): boolean {
    if (ceiling.includes(requirement)) return true;
    if (ceiling.length === 0) return false;
    if (/[*?[\]{}!]/.test(requirement)) return false;
    return checkScope([requirement], ceiling, []).withinAllowed;
  }

  #unattendedPlanViolation(contract: TaskContract): string | undefined {
    const unattended = this.#options.unattended;
    if (!unattended) return undefined;
    const ceiling = unattended.policy;
    const permissions = contract.permissions;
    for (const entry of permissions?.allowProtectedPaths ?? []) {
      if (!this.#coveredByCeiling(entry, ceiling.allowProtectedPaths)) {
        return `受保护路径 ${entry} 未被批次 --allow-protected 覆盖`;
      }
    }
    const removedProjectProtected = this.#options.projectConfig.protectedPaths.filter(
      (pattern) => !contract.scope.mustNotEdit.includes(pattern),
    );
    for (const pattern of removedProjectProtected) {
      if (!this.#coveredByCeiling(pattern, ceiling.allowProtectedPaths)) {
        return `受保护路径 ${pattern} 未被批次 --allow-protected 覆盖`;
      }
    }
    if (permissions) {
      if (permissions.network !== "off" && !ceiling.allowNetwork) {
        return `网络权限 ${permissions.network} 需要批次 --allow-network`;
      }
      for (const commandClass of permissions.allowedCommands) {
        if (!ceiling.allowedCommands.includes(commandClass)) {
          return `预授权命令 ${commandClass} 不在批次 --allow-commands / 项目命令天花板内`;
        }
      }
    }
    return undefined;
  }

  /** Applies an approve/reject decision to the pending plan draft & contract, persisting flight state and ledger events. */
  #applyPlanDecision(
    draft: PlanDraft,
    contract: TaskContract,
    decision: { approved: boolean; reason?: string },
    actor: "user" | "policy" = "user",
  ): string {
    const draftTask = draft.tasks[0]!;
    const now = nowIso();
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
        createdAt: contract.createdAt,
        updatedAt: now,
      };
      const approvedAt = now;
      this.#flight.contracts.push(contract);
      this.#flight.pending = null;
      this.#flight.phase = "ready";
      this.#flight.decisions.push({
        at: approvedAt,
        by: actor,
        type: actor === "policy" ? "policy.auto_approved" : "plan.approved",
        detail: `${draftTask.taskId} 合同冻结`,
      });
      this.#flight.nextAction = `${
        actor === "policy" ? "策略已自动批准（unattended ceiling）" : "用户已确认计划并"
      }冻结合同 ${contract.id}（taskId="${draftTask.taskId}"）；请调用 task_dispatch(taskId="${draftTask.taskId}") 派发任务。`;
      this.#run.status = "ready";
      this.#ledger.withTransaction(() => {
        this.#ledger.upsertTask(taskRow);
        const events: NewEvent[] = [
          ...(actor === "policy"
            ? [
                {
                  runId: this.#runId,
                  type: "policy.auto_approved" as const,
                  payload: { contractId: contract.id, taskId: contract.taskId, source: "unattended_ceiling" },
                  createdAt: approvedAt,
                },
              ]
            : []),
          {
            runId: this.#runId,
            type: "contract.frozen",
            payload: { contractId: contract.id, taskId: contract.taskId, frozenDigest: contract.frozenDigest, workerKind: contract.worker.kind },
            createdAt: approvedAt,
          },
          { runId: this.#runId, type: "state.changed", payload: { entity: "run", from: "awaiting_plan_approval", to: "ready" }, createdAt: approvedAt },
        ];
        this.#commit(events);
      });
      return `计划已由${actor === "policy" ? "策略" : "用户"}确认，合同已冻结：${contract.id}（taskId="${draftTask.taskId}"，Worker=${contract.worker.kind}）。下一步请调用 task_dispatch(taskId="${draftTask.taskId}") 派发任务。`;
    }

    const rejectedAt = nowIso();
    const reason = decision.reason?.trim() || "未说明原因";
    this.#flight.pending = null;
    this.#flight.phase = "planning";
    this.#flight.decisions.push({ at: rejectedAt, by: actor, type: "plan.rejected", detail: reason });
    this.#flight.nextAction = "根据用户的拒绝原因修改计划并重新调用 plan_submit";
    this.#run.status = "planning";
    this.#ledger.withTransaction(() => {
      this.#commit([
        { runId: this.#runId, type: "state.changed", payload: { entity: "run", from: "awaiting_plan_approval", to: "planning", reason }, createdAt: rejectedAt },
      ]);
    });
    return `用户拒绝了计划，原因：${reason}。请根据反馈修改计划后重新调用 plan_submit。`;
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
    let retriesUsed = this.#autoRetriesUsed.get(contract.taskId) ?? 0;
    let workerKind: ConcreteWorkerKind = contract.worker.kind;
    while (true) {
    const runner = this.#runners[workerKind];
    if (!runner) return { content: `Worker 类型 "${workerKind}" 尚未接入。`, isError: true };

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
      workerKind,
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
      workerKind,
      branch: worktree.branch,
      worktreePath: worktree.worktreePath,
    });
    this.#flight.pending = null;
    this.#flight.phase = "working";
    this.#flight.decisions.push({ at: createdAt, by: "driver", type: "task.dispatched", detail: `${contract.taskId} → ${attemptId}（${workerKind}）` });
    this.#flight.nextAction = "等待 Worker 完成并验证";
    this.#run.status = "working";
    this.#ledger.withTransaction(() => {
      this.#ledger.upsertTask(taskRow);
      this.#ledger.upsertAttempt(attemptRow);
      this.#commit([
        {
          runId: this.#runId,
          type: "attempt.created",
          payload: { attemptId, taskId: contract.taskId, workerKind, branch: worktree.branch, worktreePath: worktree.worktreePath },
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
      const cacheKey = computeSetupCacheKey(worktree.worktreePath, setup.argv);
      const cacheRestore = this.#setupCache.restore(this.#workspace.repoHash, cacheKey, worktree.worktreePath);
      if (cacheRestore.restored) {
        this.#ledger.withTransaction(() => {
          this.#commit([
            {
              runId: this.#runId,
              type: "worker.event",
              payload: {
                attemptId,
                kind: "workspace_setup",
                source: "cache",
                cacheKey,
                restoredDirs: cacheRestore.dirs,
                durationMs: cacheRestore.durationMs,
              },
              createdAt: setupAt,
            },
          ]);
        });
      } else {
        const result = await runArgv(setup.argv, {
          cwd: worktree.worktreePath,
          env: scrubEnv(process.env),
          timeoutMs: (setup.timeoutSec ?? this.#options.config.limits.commandTimeoutSec) * 1000,
          ...(this.#signal ? { signal: this.#signal } : {}),
        });
        const logRef = this.#artifacts.put(
          `$ ${setup.argv.join(" ")}\nexitCode=${result.exitCode === null ? "null" : result.exitCode} timedOut=${result.timedOut}\ndurationMs=${result.durationMs}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}\n`,
        ).ref;
        let cacheSaved = false;
        let cacheSaveError: string | undefined;
        if (result.spawnError === undefined && !result.timedOut && result.exitCode === 0 && !this.#signal?.aborted) {
          try {
            cacheSaved = this.#setupCache.save(this.#workspace.repoHash, cacheKey, worktree.worktreePath, setup.argv).saved;
          } catch (error) {
            cacheSaveError = errorMessage(error);
          }
        }
        this.#ledger.withTransaction(() => {
          this.#commit([
            {
              runId: this.#runId,
              type: "worker.event",
              payload: {
                attemptId,
                kind: "workspace_setup",
                source: "executed",
                cacheKey,
                cacheSaved,
                ...(cacheRestore.error !== undefined ? { cacheRestoreError: cacheRestore.error } : {}),
                ...(cacheSaveError !== undefined ? { cacheSaveError } : {}),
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
          ...(this.#signal ? { signal: this.#signal } : {}),
          ...(args.feedback !== undefined && args.feedback.trim().length > 0 ? { feedback: args.feedback } : {}),
          ...(this.#options.unattended
            ? {
                extraInstructions:
                  "当前为无人值守（unattended）批次：只使用文件工具和在权限天花板内预授权的简单命令；不要使用复合命令、管道、重定向、选项开关或任何危险命令。任何需要人工审批的调用都会中止本条目并标记为 needs_you。请按合同完成并在结束时简要总结。",
              }
            : {}),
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
        workerKind,
      });
    } else {
      let collected: CollectSubmissionResult | undefined;
      try {
        collected = this.#workspace.collectSubmission({
          contractId: contract.id,
          attemptId,
          workerKind,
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
          workerKind,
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
            ...(this.#signal ? { signal: this.#signal } : {}),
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
            workerKind,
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
        workerKind,
      });
    }

    this.#usage.workerInputTokens += evidence.cost.tokensIn ?? 0;
    this.#usage.workerOutputTokens += evidence.cost.tokensOut ?? 0;
    if (
      evidence.verdict === "error" &&
      retriesUsed < this.#options.config.retry.maxAutoRetries &&
      !this.#signal.aborted &&
      !this.#needsYouReason
    ) {
      const retryAt = nowIso();
      const attemptStatus = evidence.verdict as AttemptStatus;
      attemptRow.status = attemptStatus;
      attemptRow.evidenceJson = JSON.stringify(evidence);
      attemptRow.headCommit = evidence.headCommit;
      attemptRow.updatedAt = retryAt;
      if (outcome?.sessionId) attemptRow.sessionId = outcome.sessionId;
      taskRow.status = evidence.verdict as TaskStatus;
      taskRow.updatedAt = retryAt;
      if (flightAttempt) {
        flightAttempt.status = attemptStatus;
        flightAttempt.evidenceId = evidence.id;
      }
      const nextWorker: ConcreteWorkerKind =
        contract.worker.kind !== "native" && this.#options.config.retry.fallbackToNative ? "native" : workerKind;
      const retryIndex = retriesUsed + 1;
      this.#autoRetriesUsed.set(contract.taskId, retryIndex);
      this.#flight.decisions.push({
        at: retryAt,
        by: "policy",
        type: "decision.auto_retry",
        detail: `${attemptId} ${evidence.verdict} → ${nextWorker}（第 ${retryIndex} 次自动重试）`,
      });
      this.#flight.pending = null;
      this.#flight.phase = "working";
      this.#flight.nextAction = "基础设施失败，自动重试 Worker";
      this.#run.status = "working";
      this.#ledger.withTransaction(() => {
        this.#ledger.upsertTask(taskRow);
        this.#ledger.upsertAttempt(attemptRow);
        this.#commit([
          ...this.#evidenceEvents(attemptId, evidence, retryAt),
          {
            runId: this.#runId,
            type: "decision.auto_retry",
            payload: {
              taskId: contract.taskId,
              contractId: contract.id,
              failedAttemptId: attemptId,
              failedEvidenceId: evidence.id,
              failedVerdict: evidence.verdict,
              nextWorker,
              retryIndex,
              maxAutoRetries: this.#options.config.retry.maxAutoRetries,
              reason: evidence.verification.infraError ?? "error",
            },
            createdAt: retryAt,
          },
        ]);
      });
      retriesUsed = retryIndex;
      workerKind = nextWorker;
      continue;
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
    this.#flight.nextAction = "等待用户对 ResultCard 做出合并/打回/放弃决定";
    this.#run.status = "result_ready";
    this.#ledger.withTransaction(() => {
      this.#ledger.upsertTask(taskRow);
      this.#ledger.upsertAttempt(attemptRow);
      this.#commit([
        ...this.#evidenceEvents(attemptId, evidence, settledAt),
        { runId: this.#runId, type: "state.changed", payload: { entity: "run", to: "result_ready" }, createdAt: settledAt },
      ]);
    });
    return { content: describeEvidenceForDriver(contract, attemptId, evidence) };
    }
  }

  async #mainLoop(initialInput: string): Promise<ConvoyResult> {
    let nextInput = initialInput;
    while (true) {
      if (this.#checkBudgetExceeded()) {
        this.#finishRun("failed", "failed", "state.changed", { entity: "run", to: "failed", reason: "budget_exceeded" });
        return this.#result(1);
      }
      const turn = await this.#driverLoop!.runTurn(nextInput, this.#signal ? { signal: this.#signal } : {});
      nextInput = "";
      this.#usage.driverInputTokens += turn.usage.inputTokens;
      this.#usage.driverOutputTokens += turn.usage.outputTokens;
      if (this.#needsYouReason) {
        this.#finishRun("cancelled", "cancelled", "state.changed", {
          entity: "run",
          to: "cancelled",
          reason: `needs_you: ${this.#needsYouReason}`,
        });
        return this.#result(1);
      }
      if (this.#checkBudgetExceeded()) {
        this.#finishRun("failed", "failed", "state.changed", { entity: "run", to: "failed", reason: "budget_exceeded" });
        return this.#result(1);
      }
      if (turn.status === "error") {
        this.#finishRun("failed", "failed", "state.changed", { entity: "run", to: "failed", reason: `driver_error: ${turn.error ?? "未知错误"}` });
        return this.#result(1);
      }
      if (turn.status === "cancelled") {
        this.#finishRun("cancelled", "cancelled", "state.changed", { entity: "run", to: "cancelled", reason: "driver_cancelled" });
        return this.#result(1);
      }
      if (this.#signal?.aborted) {
        this.#finishRun("cancelled", "cancelled", "state.changed", { entity: "run", to: "cancelled", reason: "interrupted_by_signal" });
        return this.#result(1);
      }

      if (this.#flight.pending?.type === "merge_decision") {
        const outcome = await this.#processPendingMergeDecision();
        if (outcome.stop) return this.#result(outcome.exitCode);
        nextInput = outcome.nextInput;
        continue;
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

  /**
   * Presents the pending ResultCard decision and applies the user's choice.
   * stop=true → run is finished/saved/failed; stop=false → a Driver turn is needed with `nextInput` (rework).
   */
  async #processPendingMergeDecision(): Promise<{ stop: true; exitCode: number } | { stop: false; nextInput: string }> {
    const pending = this.#flight.pending;
    if (!pending || pending.type !== "merge_decision") {
      throw new RuntimeError("当前没有待处理的 ResultCard 决策。");
    }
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
      return { stop: true, exitCode: 1 };
    }
    const contract = entry.contract;
    const cardText = renderResultCard({ runId: this.#runId, contract, attemptId: attemptRow.id, evidence });
    if (this.#options.unattended) {
      if (evidence.verdict === "verified") {
        // Leave the verified result at result_ready/pending=merge_decision so BatchRunner can merge the
        // attempt branch into the batch integration branch (yf/integration/<batchShort>).
        return { stop: true, exitCode: 0 };
      }
      this.#finishRun("failed", "failed", "state.changed", {
        entity: "run",
        to: "failed",
        reason: `unattended_not_verified:${evidence.verdict}`,
      });
      return { stop: true, exitCode: 1 };
    }
    const decision = await this.#measureHumanWait(() =>
      this.#options.callbacks.decideResult({
        runId: this.#runId,
        taskId: contract.taskId,
        contract,
        attemptId: attemptRow.id,
        evidence,
        cardText,
        verdict: evidence.verdict,
      }),
    );

    if (decision.action === "save") {
      return { stop: true, exitCode: 0 };
    }
    if (decision.action === "abandon") {
      const at = nowIso();
      this.#flight.pending = null;
      this.#flight.phase = "cancelled";
      delete this.#flight.nextAction;
      this.#flight.decisions.push({ at, by: "user", type: "decision.abandoned", detail: decision.reason ?? "" });
      this.#run.status = "cancelled";
      this.#ledger.withTransaction(() => {
        this.#commit([
          { runId: this.#runId, type: "decision.abandoned", payload: { attemptId: attemptRow.id, taskId: contract.taskId, reason: decision.reason ?? "" }, createdAt: at },
        ]);
      });
      return { stop: true, exitCode: 0 };
    }
    if (decision.action === "merge" || decision.action === "merge_override") {
      if (decision.action === "merge" && evidence.verdict !== "verified") {
        throw new UsageError(`只有 verified 的结果才能直接合并（当前 verdict=${evidence.verdict}）。`);
      }
      if (decision.action === "merge_override" && evidence.verdict !== "needs_review") {
        throw new UsageError(`merge_override 只适用于 needs_review 的结果（当前 verdict=${evidence.verdict}）。`);
      }
      const slimming = this.#options.projectConfig.verification.testSlimming;
      if (
        evidence.verification.testSelection?.mode === "related" &&
        slimming?.enabled === true &&
        (slimming.fullTestPolicy ?? "on-merge") === "on-merge"
      ) {
        const fullTest = this.#options.projectConfig.commands.test;
        if (fullTest && attemptRow.worktreePath) {
          const gateResult = await runArgv(fullTest.argv, {
            cwd: attemptRow.worktreePath,
            env: scrubEnv(process.env),
            timeoutMs: (fullTest.timeoutSec ?? this.#options.config.limits.commandTimeoutSec) * 1000,
            ...(this.#signal ? { signal: this.#signal } : {}),
          });
          if (gateResult.spawnError !== undefined || gateResult.timedOut || gateResult.exitCode !== 0) {
            const at = nowIso();
            const detail = `合并前全量 test 失败：${gateResult.spawnError ?? (gateResult.timedOut ? "超时" : `退出码 ${gateResult.exitCode ?? "null"}`)}`;
            this.#flight.decisions.push({ at, by: "policy", type: "merge.failed", detail });
            this.#ledger.withTransaction(() => {
              this.#commit([
                {
                  runId: this.#runId,
                  type: "merge.failed",
                  payload: { attemptId: attemptRow.id, taskId: contract.taskId, reason: "full_test_failed", exitCode: gateResult.exitCode },
                  createdAt: at,
                },
              ]);
            });
            return { stop: true, exitCode: 1 };
          }
        }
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
        return { stop: true, exitCode: 1 };
      }
      const taskRow = this.#ledger.getTask(entry.rowId);
      if (taskRow) {
        taskRow.status = "merged";
        taskRow.updatedAt = at;
      }
      this.#flight.pending = null;
      this.#flight.phase = "completed";
      delete this.#flight.nextAction;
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
      return { stop: true, exitCode: 0 };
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
      this.#flight.nextAction = `用户打回了尝试 ${attemptRow.id}（任务 ${contract.taskId}），原因：${reason}；请调用 task_dispatch(taskId="${contract.taskId}", feedback="...") 让 Worker 按反馈重做，或向用户说明建议。`;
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
      return {
        stop: false,
        nextInput: `用户打回了尝试 ${attemptRow.id} 的交付（任务 ${contract.taskId}），原因：${reason}。请查看已有证据后决定：可以调用 task_dispatch(taskId="${contract.taskId}", feedback="...") 让 Worker 按反馈重做（会创建新的尝试），或向用户说明你的建议。`,
      };
    }
    throw new UsageError(`未知的结果决策动作: ${String(decision.action)}`);
  }
}

/** Runs a complete convoy session (driver -> plan -> native/extra worker -> verification -> evidence -> user decision). */
export async function runConvoy(options: RunConvoyOptions): Promise<ConvoyResult> {
  ensureYfDirs(options.paths);
  const ledger = new Ledger(options.paths.dbFile, { redactor: options.redactor });
  const artifacts = new ArtifactStore(options.paths.artifactsDir, options.redactor);
  try {
    const session = new ConvoySession(options, ledger, artifacts);
    return await session.run();
  } finally {
    ledger.close();
  }
}

export interface ResumeConvoyOptions {
  runId: string;
  /** `--model`: switch the Driver brain at this resume boundary. Omitted → keep flight.brain.model. */
  resumeModel?: string;
  paths: YfPaths;
  config: YfConfig;
  projectConfig: ProjectConfig;
  workerModel: string;
  workerOverride?: ConcreteWorkerKind;
  gatewayFor: (role: "driver" | "worker", model: string) => ModelGateway;
  approver?: Approver;
  redactor: Redactor;
  callbacks: ConvoyCallbacks;
  observerFor?: (role: "driver" | "worker") => AgentObserver | undefined;
  codexCommand?: string;
  claudeCommand?: string;
  piCommand?: string;
  signal?: AbortSignal;
  extraWorkerRunners?: Partial<Record<ConcreteWorkerKind, WorkerRunner>>;
}

/**
 * Resumes an existing run from its persisted FlightState. Handles pending PlanCard / ResultCard directly
 * (without needing the old model session), starts a brand-new Driver session with a FlightState briefing,
 * and optionally swaps the Driver brain to `resumeModel`.
 */
export async function runConvoyResume(options: ResumeConvoyOptions): Promise<ConvoyResult> {
  ensureYfDirs(options.paths);
  const ledger = new Ledger(options.paths.dbFile, { redactor: options.redactor });
  const artifacts = new ArtifactStore(options.paths.artifactsDir, options.redactor);
  try {
    reconcileInterrupted(ledger);
    const run = ledger.getRun(options.runId);
    if (!run) throw new RuntimeError(`未找到 Run: ${options.runId}`, { hint: "用 yf runs 查看已有 Run。" });
    if (run.status === "completed" || run.status === "cancelled" || run.status === "failed") {
      throw new UsageError(`Run ${run.id} 已处于终态（${run.status}），无需恢复。`, { hint: "可运行 yf runs show <runId> 查看记录。" });
    }
    let currentModel = run.driverModel ?? "unknown";
    if (run.flightJson) {
      try {
        const parsed = flightStateSchema.safeParse(JSON.parse(run.flightJson) as unknown);
        if (parsed.success) currentModel = parsed.data.brain.model;
      } catch {
        // The session itself will report a precise validation error.
      }
    }
    const sessionOptions: RunConvoyOptions = {
      repoRoot: run.repoRoot,
      goal: run.goal,
      paths: options.paths,
      config: options.config,
      projectConfig: options.projectConfig,
      driverModel: currentModel,
      workerModel: options.workerModel,
      ...(options.workerOverride ? { workerOverride: options.workerOverride } : {}),
      gatewayFor: options.gatewayFor,
      ...(options.approver ? { approver: options.approver } : {}),
      redactor: options.redactor,
      callbacks: options.callbacks,
      ...(options.observerFor ? { observerFor: options.observerFor } : {}),
      ...(options.codexCommand ? { codexCommand: options.codexCommand } : {}),
      ...(options.claudeCommand ? { claudeCommand: options.claudeCommand } : {}),
      ...(options.piCommand ? { piCommand: options.piCommand } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.extraWorkerRunners ? { extraWorkerRunners: options.extraWorkerRunners } : {}),
    };
    const session = new ConvoySession(sessionOptions, ledger, artifacts);
    return await session.resume(options.runId, options.resumeModel);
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
