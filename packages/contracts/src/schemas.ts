import { z } from "zod";

// ---------------------------------------------------------------------------
// Primitive building blocks
// ---------------------------------------------------------------------------

export const digestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/, "expected sha256:<64 hex>");
export const artifactRefSchema = z
  .string()
  .regex(/^artifact:\/\/sha256\/[0-9a-f]{64}$/, "expected artifact://sha256/<64 hex>");
export const gitObjectIdSchema = z.string().regex(/^[0-9a-f]{7,64}$/i, "expected git object id");
export const isoDateTimeSchema = z
  .string()
  .refine((value) => value.trim().length > 0 && !Number.isNaN(Date.parse(value)), "expected ISO datetime");

export const taskTypeSchema = z.enum(["bugfix", "feature", "refactor", "tests", "docs", "chore"]);
export type TaskType = z.infer<typeof taskTypeSchema>;

export const workerKindSchema = z.enum(["native", "codex", "auto"]);
export type WorkerKind = z.infer<typeof workerKindSchema>;

export const concreteWorkerKindSchema = z.enum(["native", "codex"]);
export type ConcreteWorkerKind = z.infer<typeof concreteWorkerKindSchema>;

export const changedFileSchema = z.object({
  path: z.string().min(1),
  status: z.enum(["added", "modified", "deleted", "renamed"]),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});
export type ChangedFile = z.infer<typeof changedFileSchema>;

// ---------------------------------------------------------------------------
// PlanDraft / PlanTaskDraft
// ---------------------------------------------------------------------------

export const taskPermissionsSchema = z.object({
  /** Exact protected-path entries to remove from the effective mustNotEdit list. */
  allowProtectedPaths: z
    .array(z.string().min(1))
    .describe("要从 mustNotEdit / project.protectedPaths 中放行的受保护路径条目（需与 protectedPaths 中的条目同名，例如 package.json）"),
  /** Network requirement declared by the task (S1 records it in the contract; no network sandbox yet). */
  network: z.enum(["off", "allowlist", "on"]).describe("任务网络需求：off 为默认；非 off 在无人值守批次中需要 --allow-network"),
  networkAllowlist: z.array(z.string().min(1)).optional().describe("network=allowlist 时允许的域名列表"),
  /** Non-dangerous command classes pre-authorized for this task (commandCacheKey form, e.g. "pnpm test"). */
  allowedCommands: z
    .array(z.string().min(1))
    .describe("预授权的非危险命令类（如 \"pnpm test\"、\"node tests/a.js\"）；也可填写项目命令名（如 \"test\"），冻结时会换算为命令类"),
});
export type TaskPermissions = z.infer<typeof taskPermissionsSchema>;

export const planTaskDraftSchema = z.object({
  taskId: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().min(1),
  taskType: taskTypeSchema,
  brief: z.string(),
  files: z.array(z.string().min(1)).optional(),
  allowedPaths: z.array(z.string().min(1)).min(1),
  mustNotEdit: z.array(z.string().min(1)).optional(),
  verificationCommands: z.array(z.string().min(1)).describe("验证命令名，只能从项目 .yf/project.yaml 的 commands 中选择（通常为 test）"),
  workerKind: workerKindSchema.optional(),
  permissions: taskPermissionsSchema.optional(),
});
export type PlanTaskDraft = z.infer<typeof planTaskDraftSchema>;

export const planDraftSchema = z.object({
  summary: z.string(),
  // Skeleton supports exactly one task per run; multiple tasks arrive in S1.
  tasks: z.array(planTaskDraftSchema).length(1),
});
export type PlanDraft = z.infer<typeof planDraftSchema>;

// ---------------------------------------------------------------------------
// TaskContract
// ---------------------------------------------------------------------------

export const taskContractSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  version: z.literal(1),
  title: z.string().min(1),
  goal: z.string().min(1),
  taskType: taskTypeSchema,
  baseCommit: gitObjectIdSchema,
  inputs: z.object({
    brief: z.string(),
    files: z.array(z.string().min(1)).optional(),
  }),
  scope: z.object({
    allowedPaths: z.array(z.string().min(1)).min(1),
    mustNotEdit: z.array(z.string().min(1)),
  }),
  verification: z.object({
    commands: z.array(z.string().min(1)),
  }),
  worker: z.object({
    kind: concreteWorkerKindSchema,
  }),
  permissions: taskPermissionsSchema.optional(),
  budget: z.object({
    maxSteps: z.number().int().positive().optional(),
    maxMinutes: z.number().positive().optional(),
  }),
  createdAt: isoDateTimeSchema,
  frozenDigest: digestSchema,
});
export type TaskContract = z.infer<typeof taskContractSchema>;

// ---------------------------------------------------------------------------
// DeliverableEnvelope
// ---------------------------------------------------------------------------

export const deliverableStatusSchema = z.enum(["done", "failed", "cancelled", "interrupted"]);
export type DeliverableStatus = z.infer<typeof deliverableStatusSchema>;

export const deliverableEnvelopeSchema = z.object({
  contractId: z.string().min(1),
  attemptId: z.string().min(1),
  status: deliverableStatusSchema,
  workerKind: concreteWorkerKindSchema,
  workerVersion: z.string().min(1).optional(),
  branch: z.string().min(1),
  worktreePath: z.string().min(1),
  baseCommit: gitObjectIdSchema,
  headCommit: gitObjectIdSchema.optional(),
  commits: z.array(gitObjectIdSchema),
  changedFiles: z.array(changedFileSchema),
  summary: z.string(),
  sessionId: z.string().min(1).optional(),
  rawLogRef: artifactRefSchema.optional(),
  tokens: z
    .object({
      input: z.number().int().nonnegative().optional(),
      output: z.number().int().nonnegative().optional(),
    })
    .optional(),
  durationMs: z.number().nonnegative(),
  finishedAt: isoDateTimeSchema,
});
export type DeliverableEnvelope = z.infer<typeof deliverableEnvelopeSchema>;

// ---------------------------------------------------------------------------
// EvidenceBundle (skeleton L0)
// ---------------------------------------------------------------------------

export const runStatusSchema = z.enum([
  "planning",
  "awaiting_plan_approval",
  "ready",
  "working",
  "verifying",
  "result_ready",
  "merging",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const taskStatusSchema = z.enum([
  "proposed",
  "contracted",
  "working",
  "verifying",
  "verified",
  "rejected",
  "needs_review",
  "error",
  "merged",
]);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

export const attemptStatusSchema = z.enum([
  "created",
  "running",
  "submitted",
  "verifying",
  "verified",
  "rejected",
  "needs_review",
  "error",
  "interrupted",
]);
export type AttemptStatus = z.infer<typeof attemptStatusSchema>;

export const commandResultSchema = z.object({
  name: z.string().min(1),
  argv: z.array(z.string().min(1)).min(1),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number().nonnegative(),
  logRef: artifactRefSchema,
  stdoutTail: z.string().optional(),
  stderrTail: z.string().optional(),
});
export type CommandResult = z.infer<typeof commandResultSchema>;

export const scopeCheckSchema = z.object({
  withinAllowed: z.boolean(),
  violations: z.array(z.string()),
  touchedProtected: z.array(z.string()),
});
export type ScopeCheck = z.infer<typeof scopeCheckSchema>;

export const verificationVerdictSchema = z.enum(["pass", "fail", "needs_review", "error"]);
export type VerificationVerdict = z.infer<typeof verificationVerdictSchema>;

export const evidenceVerdictSchema = z.enum(["verified", "rejected", "needs_review", "error"]);
export type EvidenceVerdict = z.infer<typeof evidenceVerdictSchema>;

export const verificationRecordSchema = z.object({
  workspace: z.literal("attempt-worktree@headCommit"),
  commands: z.array(commandResultSchema),
  scopeCheck: scopeCheckSchema,
  infraError: z.string().optional(),
  verdict: verificationVerdictSchema,
  startedAt: isoDateTimeSchema,
  endedAt: isoDateTimeSchema,
});
export type VerificationRecord = z.infer<typeof verificationRecordSchema>;

export const evidenceBundleSchema = z.object({
  id: z.string().min(1),
  digest: digestSchema,
  schemaVersion: z.literal(1),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  attemptId: z.string().min(1),
  contractDigest: digestSchema,
  baseCommit: gitObjectIdSchema,
  headCommit: gitObjectIdSchema,
  branch: z.string().min(1),
  diffRef: artifactRefSchema,
  changedFiles: z.array(changedFileSchema),
  worker: z
    .object({
      kind: concreteWorkerKindSchema,
      version: z.string().min(1).optional(),
    })
    .optional(),
  verification: verificationRecordSchema,
  verdict: evidenceVerdictSchema,
  cost: z.object({
    tokensIn: z.number().int().nonnegative().optional(),
    tokensOut: z.number().int().nonnegative().optional(),
    usd: z.number().nonnegative().optional(),
  }),
  createdAt: isoDateTimeSchema,
});
export type EvidenceBundle = z.infer<typeof evidenceBundleSchema>;

// ---------------------------------------------------------------------------
// FlightState (model-agnostic flight record used for brain swap / resume)
// ---------------------------------------------------------------------------

export const flightPhaseSchema = z.enum([
  "planning",
  "awaiting_plan_approval",
  "ready",
  "working",
  "verifying",
  "result_ready",
  "merging",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type FlightPhase = z.infer<typeof flightPhaseSchema>;

export const flightAttemptSchema = z.object({
  attemptId: z.string().min(1),
  taskId: z.string().min(1),
  status: attemptStatusSchema,
  workerKind: concreteWorkerKindSchema,
  evidenceId: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
  worktreePath: z.string().min(1).optional(),
});
export type FlightAttempt = z.infer<typeof flightAttemptSchema>;

export const flightDecisionSchema = z.object({
  at: isoDateTimeSchema,
  by: z.enum(["user", "driver", "policy"]),
  type: z.string().min(1),
  detail: z.string(),
});
export type FlightDecision = z.infer<typeof flightDecisionSchema>;

export const flightOpenQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  options: z.array(z.string()).optional(),
  answer: z.string().optional(),
});
export type FlightOpenQuestion = z.infer<typeof flightOpenQuestionSchema>;

export const flightPendingSchema = z.union([
  z.null(),
  z.object({
    type: z.literal("plan_approval"),
    taskId: z.string().min(1).optional(),
    /** Frozen-preview plan draft kept so a resumed Driver CLI can re-render the PlanCard without the old session. */
    draft: planDraftSchema.optional(),
    contract: taskContractSchema.optional(),
  }),
  z.object({
    type: z.literal("merge_decision"),
    attemptId: z.string().min(1),
    evidenceId: z.string().min(1),
  }),
]);
export type FlightPending = z.infer<typeof flightPendingSchema>;

export const flightStateSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  goal: z.string().min(1),
  repoRoot: z.string().min(1),
  baseCommit: gitObjectIdSchema,
  phase: flightPhaseSchema,
  brain: z.object({
    seat: z.literal("driver"),
    model: z.string().min(1),
  }),
  /** Every Driver session that has driven this run (initial + resumed / brain-switched sessions). */
  driverSessions: z
    .array(
      z.object({
        sessionId: z.string().min(1),
        model: z.string().min(1),
        startedAt: isoDateTimeSchema,
      }),
    )
    .optional(),
  plan: z
    .object({
      summary: z.string(),
      tasks: z.array(
        z.object({
          taskId: z.string().min(1),
          title: z.string().min(1),
          goal: z.string().min(1),
        }),
      ),
    })
    .optional(),
  contracts: z.array(taskContractSchema),
  attempts: z.array(flightAttemptSchema),
  decisions: z.array(flightDecisionSchema),
  openQuestions: z.array(flightOpenQuestionSchema),
  pending: flightPendingSchema,
  nextAction: z.string().min(1).optional(),
  /** Accumulated token usage for the run (S1.4). */
  usage: z
    .object({
      driverInputTokens: z.number().int().nonnegative(),
      driverOutputTokens: z.number().int().nonnegative(),
      workerInputTokens: z.number().int().nonnegative(),
      workerOutputTokens: z.number().int().nonnegative(),
    })
    .optional(),
  /** Wall-clock/human-wait/active timing for the run (S1.4). */
  timing: z
    .object({
      wallMs: z.number().nonnegative(),
      humanWaitMs: z.number().nonnegative(),
      activeMs: z.number().nonnegative(),
    })
    .optional(),
  updatedAt: isoDateTimeSchema,
});
export type FlightState = z.infer<typeof flightStateSchema>;

// ---------------------------------------------------------------------------
// S1.3 Inbox / Batch schemas
// ---------------------------------------------------------------------------

export const inboxItemStateSchema = z.enum(["queued", "working", "merged", "needs_you", "blocked", "failed", "cancelled"]);
export type InboxItemState = z.infer<typeof inboxItemStateSchema>;

export const batchStatusSchema = z.enum(["created", "running", "settled", "cancelled"]);
export type BatchStatus = z.infer<typeof batchStatusSchema>;

export const batchCeilingSchema = z.object({
  allowProtectedPaths: z.array(z.string()),
  allowNetwork: z.boolean(),
  allowedCommands: z.array(z.string()),
});
export type BatchCeiling = z.infer<typeof batchCeilingSchema>;

// ---------------------------------------------------------------------------
// Event types (minimal skeleton set, v4-plan §14)
// ---------------------------------------------------------------------------

export const EVENT_TYPES = [
  "run.created",
  "run.completed",
  "state.changed",
  "flight.updated",
  "brain.switched",
  "driver.session_started",
  "plan.proposed",
  "contract.frozen",
  "attempt.created",
  "worker.event",
  "deliverable.collected",
  "verify.finished",
  "evidence.created",
  "decision.accepted",
  "decision.rework",
  "decision.abandoned",
  "decision.override",
  "merge.completed",
  "merge.failed",
  "approval.requested",
  "approval.resolved",
  "policy.denied",
  "tool.rejected",
  "interrupt.received",
  "inbox.item_added",
  "inbox.item_removed",
  "batch.started",
  "batch.item_started",
  "batch.item_settled",
  "batch.settled",
  "batch.report_created",
  "budget.exceeded",
  "policy.auto_approved",
  "decision.auto_retry",
] as const;

export const eventTypeSchema = z.enum(EVENT_TYPES);
export type EventType = z.infer<typeof eventTypeSchema>;

export const eventPayloadSchema = z.record(z.string(), z.unknown());
export type EventPayload = z.infer<typeof eventPayloadSchema>;

export const eventRecordSchema = z.object({
  seq: z.number().int().positive(),
  runId: z.string().min(1).nullable(),
  type: eventTypeSchema,
  payload: eventPayloadSchema,
  createdAt: isoDateTimeSchema,
});
export type EventRecord = z.infer<typeof eventRecordSchema>;
