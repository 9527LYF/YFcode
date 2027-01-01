import path from "node:path";
import {
  shortId,
  type BatchCeiling,
  type BatchStatus,
  type ConcreteWorkerKind,
  type EvidenceBundle,
  type EvidenceVerdict,
  type InboxItemState,
} from "@yfcode/contracts";
import {
  ArtifactStore,
  ensureYfDirs,
  Ledger,
  RuntimeError,
  UsageError,
  type BatchRow,
  type InboxItemRow,
  type ProjectConfig,
  type Redactor,
  type YfConfig,
  type YfPaths,
} from "@yfcode/core";
import type { AgentObserver, Approver, ModelGateway } from "@yfcode/engine";
import { GitWorkspace, runArgv, scrubEnv } from "@yfcode/workspace";
import type { ConvoyCallbacks, ConvoyResult, RunConvoyOptions, UnattendedPolicy } from "./convoy.js";
import { runConvoy } from "./convoy.js";
import type { TestAuthorRunner } from "./test-author.js";
import type { WorkerRunner } from "./worker.js";

export interface BatchReportItem {
  itemId: string;
  goal: string;
  state: InboxItemState;
  reason?: string;
  detail?: string;
  runId?: string;
  attemptId?: string;
  evidenceId?: string;
  verdict?: EvidenceVerdict;
  workerKind?: ConcreteWorkerKind;
  branch?: string;
  worktreePath?: string;
  resultRef?: string;
  activeMs: number;
  humanWaitMs: number;
  tokens: { input?: number; output?: number };
  merge?: {
    ok: boolean;
    conflict?: boolean;
    integrationBranch?: string;
    mergeCommit?: string;
    message?: string;
  };
}

export interface BatchIntegrationTest {
  name: "test";
  argv: string[];
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  logRef?: string;
  stdoutTail?: string;
  stderrTail?: string;
}

export interface BatchReport {
  version: 1;
  batchId: string;
  repoRoot: string;
  status: BatchStatus;
  startedAt: string;
  endedAt: string;
  budget: {
    minutes: number;
    maxCostUsd: number | null;
    activeMs: number;
    humanWaitMs: number;
    exhausted: boolean;
    costNote?: string;
  };
  requestedConcurrency: number;
  effectiveConcurrency: number;
  concurrencyDowngradeReason?: string;
  ceiling: BatchCeiling;
  items: BatchReportItem[];
  integration: {
    baseCommit: string;
    branch?: string;
    worktreePath?: string;
    mergedItemIds: string[];
    integrationTest?: BatchIntegrationTest;
    integrationTestStatus: "passed" | "failed" | "skipped";
    integrationTestSkipReason?: string;
  };
  totals: {
    items: number;
    merged: number;
    needsYou: number;
    blocked: number;
    failed: number;
    queued: number;
    activeMs: number;
    humanWaitMs: number;
    tokensIn: number;
    tokensOut: number;
    costUsd: "unknown";
  };
  flags: string[];
  notes: string[];
}

export interface RunBatchOptions {
  repoRoot: string;
  paths: YfPaths;
  config: YfConfig;
  projectConfig: ProjectConfig;
  driverModel: string;
  workerModel: string;
  workerOverride?: ConcreteWorkerKind;
  gatewayFor: (role: "driver" | "worker", model: string) => ModelGateway;
  approver?: Approver;
  redactor: Redactor;
  observerFor?: (role: "driver" | "worker") => AgentObserver | undefined;
  codexCommand?: string;
  claudeCommand?: string;
  piCommand?: string;
  signal?: AbortSignal;
  extraWorkerRunners?: Partial<Record<ConcreteWorkerKind, WorkerRunner>>;
  testAuthorRunner?: TestAuthorRunner;
  budgetMinutes: number;
  maxCostUsd?: number;
  concurrency: number;
  ceiling: BatchCeiling;
  /** Test hooks: deterministic clock and Convoy implementation. */
  now?: () => number;
  runConvoyImpl?: (options: RunConvoyOptions) => Promise<ConvoyResult>;
  /** Invoked as soon as the batch row is created (so HTTP clients can return its id immediately). */
  onBatchCreated?: (batch: BatchRow) => void;
}

export interface RunBatchResult {
  batch: BatchRow;
  report: BatchReport;
}

function normalizeSlash(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function staticPrefix(pattern: string): string {
  return normalizeSlash(pattern).split(/[*?[{(]/)[0]!.replace(/\/+$/, "").toLowerCase();
}

/** Conservative overlap check for pathsHint entries (globs are compared by their static prefix). */
export function pathsHintsOverlap(a: string, b: string): boolean {
  const pa = staticPrefix(a);
  const pb = staticPrefix(b);
  if (pa.length === 0 || pb.length === 0) return true;
  if (pa === pb) return true;
  const sa = pa.split("/");
  const sb = pb.split("/");
  const shared = Math.min(sa.length, sb.length);
  for (let index = 0; index < shared; index++) {
    if (sa[index] !== sb[index]) return false;
  }
  return true;
}

export function evaluateBatchConcurrency(
  items: readonly InboxItemRow[],
  requested: number,
): { effectiveConcurrency: number; downgradeReason?: string } {
  if (requested !== 2) return { effectiveConcurrency: 1 };
  if (items.length < 2) {
    return { effectiveConcurrency: 1, downgradeReason: "少于 2 个条目" };
  }
  for (const item of items) {
    if (item.pathsHint.length === 0) {
      return { effectiveConcurrency: 1, downgradeReason: `条目 ${item.id} 缺少 pathsHint` };
    }
  }
  for (let left = 0; left < items.length; left++) {
    for (let right = left + 1; right < items.length; right++) {
      const a = items[left]!;
      const b = items[right]!;
      for (const pathA of a.pathsHint) {
        for (const pathB of b.pathsHint) {
          if (pathsHintsOverlap(pathA, pathB)) {
            return {
              effectiveConcurrency: 1,
              downgradeReason: `pathsHint 重叠: ${a.id}(${pathA}) 与 ${b.id}(${pathB})`,
            };
          }
        }
      }
    }
  }
  return { effectiveConcurrency: 2 };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function extractEvidence(result: ConvoyResult | undefined): EvidenceBundle | undefined {
  if (!result) return undefined;
  const targetAttemptId = result.evidence?.attemptId;
  if (targetAttemptId) {
    for (const attempt of result.attempts) {
      if (attempt.id !== targetAttemptId || !attempt.evidenceJson) continue;
      try {
        return JSON.parse(attempt.evidenceJson) as EvidenceBundle;
      } catch {
        // fall through
      }
    }
  }
  if (result.evidence) return result.evidence;
  for (let index = result.attempts.length - 1; index >= 0; index--) {
    const attempt = result.attempts[index]!;
    if (!attempt.evidenceJson) continue;
    try {
      return JSON.parse(attempt.evidenceJson) as EvidenceBundle;
    } catch {
      // ignore malformed evidence
    }
  }
  return undefined;
}

function tail(text: string, max = 2000): string | undefined {
  if (text.length === 0) return undefined;
  return text.length <= max ? text : `…${text.slice(-max)}`;
}

const UNATTENDED_STUB_CALLBACKS: ConvoyCallbacks = {
  confirmPlan: async () => ({ approved: false, reason: "unattended 模式不应调用交互式计划确认" }),
  decideResult: async () => ({ action: "save" }),
  askUser: async () => "（无人值守批次无法向用户提问）",
};

/**
 * S1.3 BatchRunner: drains all queued inbox items under an unattended permission ceiling,
 * merges verified attempts into yf/integration/<batchShort>, runs project `test` once on the
 * integration worktree, and persists/returns a BatchReport.
 */
export async function runBatch(options: RunBatchOptions): Promise<RunBatchResult> {
  if (!Number.isFinite(options.budgetMinutes) || options.budgetMinutes <= 0) {
    throw new UsageError("批次预算必须大于 0 分钟。");
  }
  if (options.concurrency !== 1 && options.concurrency !== 2) {
    throw new UsageError("并发数只支持 1 或 2。");
  }
  const repoRoot = path.resolve(options.repoRoot);
  ensureYfDirs(options.paths);
  const ledger = new Ledger(options.paths.dbFile, { redactor: options.redactor });
  const artifacts = new ArtifactStore(options.paths.artifactsDir, options.redactor);
  const now = options.now ?? Date.now;
  const runConvoyImpl = options.runConvoyImpl ?? runConvoy;
  try {
    const queued = ledger.listInboxItems({ state: "queued" });
    if (queued.length === 0) {
      throw new UsageError("收件箱没有 queued 任务。", { hint: "先用 yf todo add \"<目标>\" 添加任务。" });
    }
    const ceiling: BatchCeiling = {
      allowProtectedPaths: [...new Set(options.ceiling.allowProtectedPaths)].sort(),
      allowNetwork: options.ceiling.allowNetwork === true,
      allowedCommands: [...new Set(options.ceiling.allowedCommands.map((item) => item.trim().toLowerCase()).filter(Boolean))].sort(),
    };
    const unattendedPolicy: UnattendedPolicy = ceiling;
    const startedMs = now();
    const startedAt = new Date(startedMs).toISOString();
    const deadlineMs = startedMs + options.budgetMinutes * 60_000;
    const concurrencyDecision = evaluateBatchConcurrency(queued, options.concurrency);
    const effectiveConcurrency = concurrencyDecision.effectiveConcurrency;
    const batch = ledger.createBatch({
      repoRoot,
      itemIds: queued.map((item) => item.id),
      budgetMinutes: options.budgetMinutes,
      maxCostUsd: options.maxCostUsd ?? null,
      concurrency: options.concurrency,
      ceiling,
      status: "running",
    });
    options.onBatchCreated?.(batch);
    const notes: string[] = [];
    const flags: string[] = [];
    if (concurrencyDecision.downgradeReason) {
      notes.push(`并发从 ${options.concurrency} 降级为 ${effectiveConcurrency}：${concurrencyDecision.downgradeReason}`);
    }
    const costNote =
      options.maxCostUsd !== undefined
        ? `已设置 --max-cost-usd ${options.maxCostUsd}，但订阅制费用 unknown，本次只记录 token，不强制按美元限制。`
        : undefined;
    if (costNote) notes.push(costNote);

    ledger.withTransaction(() => {
      ledger.appendEvents([
        {
          runId: batch.id,
          type: "batch.started",
          payload: {
            batchId: batch.id,
            itemIds: batch.itemIds,
            budgetMinutes: batch.budgetMinutes,
            requestedConcurrency: options.concurrency,
            effectiveConcurrency,
            ceiling,
          },
          createdAt: startedAt,
        },
      ]);
    });

    const workspace = new GitWorkspace({
      repoRoot,
      worktreesDir: options.paths.worktreesDir,
      guardDir: path.join(options.paths.home, "git-guard"),
    });
    let baseCommit: string;
    try {
      baseCommit = workspace.getBaseCommit();
    } catch (error) {
      const at = new Date(now()).toISOString();
      ledger.withTransaction(() => {
        ledger.upsertBatch({ ...batch, status: "cancelled", updatedAt: at });
        ledger.appendEvents([
          { runId: batch.id, type: "batch.settled", payload: { batchId: batch.id, status: "cancelled", error: errorMessage(error) }, createdAt: at },
        ]);
      });
      throw error;
    }

    const reportItems = new Map<string, BatchReportItem>();
    for (const item of queued) {
      reportItems.set(item.id, {
        itemId: item.id,
        goal: item.goal,
        state: "queued",
        activeMs: 0,
        humanWaitMs: 0,
        tokens: {},
      });
    }
    const selectedIds = new Set(queued.map((item) => item.id));
    const pending = [...queued];
    const launched = new Set<string>();
    const settled = new Set<string>();
    const running = new Map<string, Promise<void>>();
    let budgetExhausted = false;
    let externalCancelled = false;
    let integrationBranch: string | undefined;
    let integrationWorktreePath: string | undefined;
    const mergedItemIds: string[] = [];

    const settleRow = (
      row: InboxItemRow,
      state: InboxItemState,
      reason: string | undefined,
      runId: string | undefined,
      resultRef: string | undefined,
      batchIdForRow: string | null,
    ): InboxItemRow => {
      const at = new Date(now()).toISOString();
      const updated: InboxItemRow = {
        ...row,
        state,
        reason: reason ?? null,
        runId: runId ?? row.runId,
        resultRef: resultRef ?? row.resultRef,
        batchId: batchIdForRow,
        updatedAt: at,
      };
      ledger.withTransaction(() => {
        ledger.upsertInboxItem(updated);
        ledger.appendEvents([
          {
            runId: batch.id,
            type: "batch.item_settled",
            payload: { batchId: batch.id, itemId: row.id, state, reason: reason ?? null, runId: runId ?? null },
            createdAt: at,
          },
        ]);
      });
      settled.add(row.id);
      return updated;
    };

    const markDependencyBlocked = (item: InboxItemRow, detail: string): void => {
      settleRow(item, "blocked", "dependency_blocked", undefined, undefined, batch.id);
      const reportItem = reportItems.get(item.id)!;
      reportItem.state = "blocked";
      reportItem.reason = "dependency_blocked";
      reportItem.detail = detail;
      reportItem.activeMs = 0;
      reportItem.humanWaitMs = 0;
    };

    const dependencyStatus = (dependencyId: string): string => {
      if (selectedIds.has(dependencyId)) {
        if (settled.has(dependencyId)) return reportItems.get(dependencyId)?.state ?? "failed";
        if (launched.has(dependencyId)) return "working";
        return "pending";
      }
      return ledger.getInboxItem(dependencyId)?.state ?? "missing";
    };

    const checkDependencies = (
      item: InboxItemRow,
    ): { ready: boolean; pending: boolean; blockedDetail?: string } => {
      let anyPending = false;
      for (const dependencyId of item.dependsOn) {
        const status = dependencyStatus(dependencyId);
        if (status === "merged") continue;
        if (status === "pending" || status === "working" || status === "queued") {
          anyPending = true;
          continue;
        }
        return {
          ready: false,
          pending: false,
          blockedDetail:
            status === "missing"
              ? `依赖条目不存在: ${dependencyId}`
              : `依赖条目 ${dependencyId} 状态为 ${status}`,
        };
      }
      return { ready: !anyPending, pending: anyPending };
    };

    const processItem = async (item: InboxItemRow): Promise<void> => {
      const itemStartedMs = now();
      const startedIso = new Date(itemStartedMs).toISOString();
      const workingRow: InboxItemRow = {
        ...item,
        state: "working",
        reason: null,
        batchId: batch.id,
        updatedAt: startedIso,
      };
      ledger.withTransaction(() => {
        ledger.upsertInboxItem(workingRow);
        ledger.appendEvents([
          {
            runId: batch.id,
            type: "batch.item_started",
            payload: { batchId: batch.id, itemId: item.id, goal: item.goal },
            createdAt: startedIso,
          },
        ]);
      });

      const remainingMs = Math.max(0, deadlineMs - now());
      const itemAbort = new AbortController();
      let timerFired = false;
      const timer = setTimeout(() => {
        timerFired = true;
        itemAbort.abort();
      }, remainingMs);
      if (typeof timer.unref === "function") timer.unref();
      const combinedSignal = options.signal
        ? AbortSignal.any([options.signal, itemAbort.signal])
        : itemAbort.signal;

      let result: ConvoyResult | undefined;
      let runError: unknown;
      try {
        result = await runConvoyImpl({
          repoRoot,
          goal: item.goal,
          paths: options.paths,
          config: options.config,
          projectConfig: options.projectConfig,
          driverModel: options.driverModel,
          workerModel: options.workerModel,
          ...(options.workerOverride ? { workerOverride: options.workerOverride } : {}),
          gatewayFor: options.gatewayFor,
          ...(options.approver ? { approver: options.approver } : {}),
          redactor: options.redactor,
          callbacks: UNATTENDED_STUB_CALLBACKS,
          ...(options.observerFor ? { observerFor: options.observerFor } : {}),
          ...(options.codexCommand ? { codexCommand: options.codexCommand } : {}),
          ...(options.claudeCommand ? { claudeCommand: options.claudeCommand } : {}),
          ...(options.piCommand ? { piCommand: options.piCommand } : {}),
          ...(options.extraWorkerRunners ? { extraWorkerRunners: options.extraWorkerRunners } : {}),
          ...(options.testAuthorRunner ? { testAuthorRunner: options.testAuthorRunner } : {}),
          signal: combinedSignal,
          unattended: { policy: unattendedPolicy },
          budget: { maxMinutes: Math.max(0.0001, remainingMs / 60_000) },
        });
      } catch (error) {
        runError = error;
      } finally {
        clearTimeout(timer);
      }

      const evidence = extractEvidence(result);
      const attempt =
        result?.attempts.find((itemAttempt) => itemAttempt.id === evidence?.attemptId) ??
        result?.attempts.at(-1);
      let state: InboxItemState = "failed";
      let reason: string | undefined;
      let detail: string | undefined;
      let resultRef: string | undefined;
      let mergeInfo: BatchReportItem["merge"];
      if (timerFired) {
        state = "blocked";
        reason = "budget_exhausted";
        budgetExhausted = true;
      } else if (options.signal?.aborted) {
        externalCancelled = true;
        state = "failed";
        reason = "cancelled";
      } else if (result?.needsYouReason) {
        state = "needs_you";
        reason = result.needsYouReason;
      } else if (runError !== undefined) {
        state = "failed";
        reason = "infrastructure_error";
        detail = errorMessage(runError);
      } else if (result?.budgetExceeded) {
        state = "blocked";
        reason = "budget_exhausted";
        budgetExhausted = true;
      } else if (evidence?.verdict === "verified") {
        const branch = attempt?.branch ?? evidence.branch;
        const attemptId = attempt?.id ?? evidence.attemptId;
        const slimming = options.projectConfig.verification.testSlimming;
        let fullGateFailed = false;
        if (
          evidence.verification.testSelection?.mode === "related" &&
          slimming?.enabled === true &&
          (slimming.fullTestPolicy ?? "on-merge") === "on-merge"
        ) {
          const fullTest = options.projectConfig.commands.test;
          if (fullTest && attempt?.worktreePath) {
            const gateResult = await runArgv(fullTest.argv, {
              cwd: attempt.worktreePath,
              env: scrubEnv(process.env),
              timeoutMs: (fullTest.timeoutSec ?? options.config.limits.commandTimeoutSec) * 1000,
              ...(options.signal ? { signal: options.signal } : {}),
            });
            if (gateResult.spawnError !== undefined || gateResult.timedOut || gateResult.exitCode !== 0) {
              fullGateFailed = true;
              state = "blocked";
              reason = "full_test_failed";
              detail = `合并前全量 test 失败：${gateResult.spawnError ?? (gateResult.timedOut ? "超时" : `退出码 ${gateResult.exitCode ?? "null"}`)}`;
              resultRef = evidence.id;
              notes.push(`条目 ${item.id} 合并前全量 test 失败（full_test_failed）。`);
            }
          }
        }
        if (!fullGateFailed) {
          const merge = workspace.mergeAttemptIntoIntegration({
            runId: batch.id,
            baseCommit,
            branch,
            attemptId,
          });
          mergeInfo = {
            ok: merge.ok,
            conflict: merge.conflict,
            integrationBranch: merge.integrationBranch,
            ...(merge.mergeCommit ? { mergeCommit: merge.mergeCommit } : {}),
            message: merge.message.slice(0, 2000),
          };
          if (merge.ok) {
            state = "merged";
            resultRef = merge.mergeCommit ?? evidence.id;
            integrationBranch = merge.integrationBranch;
            integrationWorktreePath = merge.integrationWorktreePath;
            mergedItemIds.push(item.id);
          } else {
            state = "blocked";
            reason = merge.conflict ? "merge_conflict" : "merge_failed";
            detail = merge.message.slice(0, 2000);
            notes.push(`条目 ${item.id} 合并失败（${reason}）：${merge.message.slice(0, 300)}`);
          }
        }
      } else if (evidence?.verdict === "needs_review") {
        state = "needs_you";
        reason = "needs_review";
        resultRef = evidence.id;
      } else if (evidence?.verdict === "rejected") {
        state = "blocked";
        reason = "verification_failed";
        resultRef = evidence.id;
      } else {
        state = "failed";
        reason = "worker_error";
        detail = evidence?.verification.infraError ?? (result ? `run status=${result.status}, phase=${result.phase}` : "没有证据");
        if (evidence) resultRef = evidence.id;
      }
      const endedMs = now();
      const finalRow = settleRow(workingRow, state, reason, result?.runId, resultRef, batch.id);
      const reportItem = reportItems.get(item.id)!;
      reportItem.state = finalRow.state;
      reportItem.reason = reason;
      if (detail !== undefined) reportItem.detail = detail;
      if (result?.runId) reportItem.runId = result.runId;
      if (attempt) {
        reportItem.attemptId = attempt.id;
        if (attempt.workerKind) reportItem.workerKind = attempt.workerKind;
        if (attempt.branch) reportItem.branch = attempt.branch;
        if (attempt.worktreePath) reportItem.worktreePath = attempt.worktreePath;
      }
      if (evidence) {
        reportItem.evidenceId = evidence.id;
        reportItem.verdict = evidence.verdict;
        if (evidence.worker?.kind) reportItem.workerKind = evidence.worker.kind;
        if (evidence.branch) reportItem.branch = evidence.branch;
      }
      if (result?.usage) {
        reportItem.tokens = { input: result.usage.total.inputTokens, output: result.usage.total.outputTokens };
      } else if (evidence) {
        if (evidence.cost.tokensIn !== undefined) reportItem.tokens.input = evidence.cost.tokensIn;
        if (evidence.cost.tokensOut !== undefined) reportItem.tokens.output = evidence.cost.tokensOut;
      }
      if (resultRef !== undefined) reportItem.resultRef = resultRef;
      if (mergeInfo) reportItem.merge = mergeInfo;
      reportItem.activeMs = result?.timing?.activeMs ?? Math.max(0, endedMs - itemStartedMs);
      reportItem.humanWaitMs = result?.timing?.humanWaitMs ?? 0;
      if (options.signal?.aborted) externalCancelled = true;
    };

    while (pending.length > 0 || running.size > 0) {
      if (options.signal?.aborted) {
        externalCancelled = true;
        if (running.size === 0) break;
      }
      // Propagate dependency failures/blocks without launching dependents.
      let removed = true;
      while (removed) {
        removed = false;
        for (const item of [...pending]) {
          if (running.has(item.id)) continue;
          const dep = checkDependencies(item);
          if (dep.blockedDetail) {
            pending.splice(pending.indexOf(item), 1);
            markDependencyBlocked(item, dep.blockedDetail);
            removed = true;
          }
        }
      }
      if (pending.length > 0 && (budgetExhausted || now() >= deadlineMs)) {
        budgetExhausted = true;
        break;
      }
      if (pending.length === 0 && running.size === 0) break;

      let launchedOne = false;
      if (!budgetExhausted && !externalCancelled) {
        for (const item of [...pending]) {
          if (running.size >= effectiveConcurrency) break;
          const dep = checkDependencies(item);
          if (!dep.ready) continue;
          pending.splice(pending.indexOf(item), 1);
          launched.add(item.id);
          launchedOne = true;
          const task = processItem(item).finally(() => {
            running.delete(item.id);
          });
          running.set(item.id, task);
        }
      }
      if (running.size === 0) {
        if (pending.length > 0) {
          // No ready item and nothing running: dependency cycle or unsatisfiable relation.
          for (const item of pending.splice(0)) {
            markDependencyBlocked(item, "依赖关系形成环或无法满足");
          }
        }
        break;
      }
      await Promise.race(running.values());
      if (!launchedOne && pending.length === 0 && running.size === 0) break;
    }

    // Anything not launched stays queued in the ledger and is marked budget_exhausted in the report.
    for (const item of pending) {
      const reportItem = reportItems.get(item.id)!;
      reportItem.state = "queued";
      if (budgetExhausted) {
        reportItem.reason = "budget_exhausted";
        if (!flags.includes("budget_exhausted")) flags.push("budget_exhausted");
      } else if (externalCancelled) {
        reportItem.reason = "cancelled";
      }
    }
    if (budgetExhausted) {
      if (!flags.includes("budget_exhausted")) flags.push("budget_exhausted");
      notes.push("批次预算已耗尽：未开始条目保持 queued，等待下次 yf inbox start。");
      ledger.withTransaction(() => {
        ledger.appendEvents([
          {
            runId: batch.id,
            type: "budget.exceeded",
            payload: { batchId: batch.id, budgetMinutes: options.budgetMinutes, remainingQueued: pending.map((item) => item.id) },
            createdAt: new Date(now()).toISOString(),
          },
        ]);
      });
    }

    let integrationTest: BatchIntegrationTest | undefined;
    let integrationTestStatus: "passed" | "failed" | "skipped" = "skipped";
    let integrationTestSkipReason: string | undefined;
    if (mergedItemIds.length > 0 && integrationBranch && integrationWorktreePath) {
      const testCommand = options.projectConfig.commands.test;
      if (!testCommand) {
        integrationTestSkipReason = "项目 .yf/project.yaml 未定义 test 命令";
      } else {
        const testResult = await runArgv(testCommand.argv, {
          cwd: integrationWorktreePath,
          env: scrubEnv(process.env),
          timeoutMs: (testCommand.timeoutSec ?? options.config.limits.commandTimeoutSec) * 1000,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        const logRef = artifacts.put(
          `$ ${testCommand.argv.join(" ")}\nexitCode=${testResult.exitCode === null ? "null" : testResult.exitCode} timedOut=${testResult.timedOut}\ndurationMs=${testResult.durationMs}\n--- stdout ---\n${testResult.stdout}\n--- stderr ---\n${testResult.stderr}\n`,
        ).ref;
        integrationTest = {
          name: "test",
          argv: [...testCommand.argv],
          exitCode: testResult.exitCode,
          timedOut: testResult.timedOut,
          durationMs: testResult.durationMs,
          logRef,
          ...(tail(testResult.stdout) !== undefined ? { stdoutTail: tail(testResult.stdout) } : {}),
          ...(tail(testResult.stderr) !== undefined ? { stderrTail: tail(testResult.stderr) } : {}),
        };
        integrationTestStatus = testResult.timedOut || testResult.exitCode !== 0 ? "failed" : "passed";
        if (integrationTestStatus === "failed") {
          flags.push("integration_test_failed");
          notes.push(`集成 worktree 全量 test 失败（exit=${testResult.exitCode ?? "null"}），未自动回滚已合并条目。`);
        }
      }
    } else if (mergedItemIds.length === 0) {
      integrationTestSkipReason = "没有成功合并的条目";
    }

    const endedMs = now();
    const endedAt = new Date(endedMs).toISOString();
    const items = queued.map((item) => reportItems.get(item.id)!);
    const humanWaitMs = items.reduce((sum, item) => sum + item.humanWaitMs, 0);
    const wallMs = Math.max(0, endedMs - startedMs);
    const activeMs = Math.max(0, wallMs - humanWaitMs);
    const totals = {
      items: items.length,
      merged: items.filter((item) => item.state === "merged").length,
      needsYou: items.filter((item) => item.state === "needs_you").length,
      blocked: items.filter((item) => item.state === "blocked").length,
      failed: items.filter((item) => item.state === "failed").length,
      queued: items.filter((item) => item.state === "queued").length,
      activeMs,
      humanWaitMs,
      tokensIn: items.reduce((sum, item) => sum + (item.tokens.input ?? 0), 0),
      tokensOut: items.reduce((sum, item) => sum + (item.tokens.output ?? 0), 0),
      costUsd: "unknown" as const,
    };
    const batchStatus: BatchStatus = externalCancelled ? "cancelled" : "settled";
    const report: BatchReport = {
      version: 1,
      batchId: batch.id,
      repoRoot,
      status: batchStatus,
      startedAt,
      endedAt,
      budget: {
        minutes: options.budgetMinutes,
        maxCostUsd: options.maxCostUsd ?? null,
        activeMs,
        humanWaitMs,
        exhausted: budgetExhausted,
        ...(costNote ? { costNote } : {}),
      },
      requestedConcurrency: options.concurrency,
      effectiveConcurrency,
      ...(concurrencyDecision.downgradeReason ? { concurrencyDowngradeReason: concurrencyDecision.downgradeReason } : {}),
      ceiling,
      items,
      integration: {
        baseCommit,
        ...(integrationBranch ? { branch: integrationBranch } : {}),
        ...(integrationWorktreePath ? { worktreePath: integrationWorktreePath } : {}),
        mergedItemIds: [...mergedItemIds],
        ...(integrationTest ? { integrationTest } : {}),
        integrationTestStatus,
        ...(integrationTestSkipReason ? { integrationTestSkipReason } : {}),
      },
      totals,
      flags,
      notes,
    };
    const updatedBatch: BatchRow = {
      ...batch,
      status: batchStatus,
      reportJson: JSON.stringify(report),
      updatedAt: endedAt,
    };
    ledger.withTransaction(() => {
      ledger.upsertBatch(updatedBatch);
      ledger.appendEvents([
        {
          runId: batch.id,
          type: "batch.settled",
          payload: { batchId: batch.id, status: batchStatus, totals, flags },
          createdAt: endedAt,
        },
        {
          runId: batch.id,
          type: "batch.report_created",
          payload: {
            batchId: batch.id,
            merged: totals.merged,
            needsYou: totals.needsYou,
            blocked: totals.blocked,
            failed: totals.failed,
            queued: totals.queued,
            integrationTestStatus,
            branch: integrationBranch ?? null,
          },
          createdAt: endedAt,
        },
      ]);
    });
    return { batch: updatedBatch, report };
  } finally {
    ledger.close();
  }
}

/** Short helper used by CLI summary printing. */
export function batchBranchName(batchId: string): string {
  return `yf/integration/${shortId(batchId)}`;
}
