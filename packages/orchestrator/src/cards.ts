import type { AttemptRow, Ledger, ProjectConfig, RunRow, TaskRow } from "@yfcode/core";
import type { EventRecord, EvidenceBundle, FlightState, PlanDraft, TaskContract } from "@yfcode/contracts";

function rule(title: string): string {
  return `── ${title} ${"─".repeat(Math.max(4, 66 - title.length))}`;
}

function shorten(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max)}…` : single;
}

export interface PlanCardInput {
  runId: string;
  goal: string;
  driverModel: string;
  draft: PlanDraft;
  contract: TaskContract;
  projectConfig: ProjectConfig;
}

export function renderPlanCard(input: PlanCardInput): string {
  const task = input.draft.tasks[0]!;
  const commandText =
    input.contract.verification.commands.length > 0
      ? input.contract.verification.commands
          .map((name) => `${name} (${input.projectConfig.commands[name]?.argv.join(" ") ?? "未定义"})`)
          .join("；")
      : "（无，结果需人工确认）";
  const permissions = input.contract.permissions;
  const networkText = permissions
    ? permissions.network === "allowlist"
      ? `allowlist（${(permissions.networkAllowlist ?? []).join(", ") || "未列域名"}）`
      : permissions.network
    : "off";
  const envelopeText = permissions
    ? `允许修改受保护路径=${permissions.allowProtectedPaths.join(", ") || "（无）"}；网络=${networkText}；免审批命令=${permissions.allowedCommands.join(", ") || "（无）"}`
    : "无（最严格默认：不改受保护路径、不联网、不预授权命令）";
  const level = input.contract.verification.level ?? "L0";
  const repro = input.contract.verification.repro;
  const degraded = input.contract.verification.reproDegraded;
  const gates = input.contract.verification.gates;
  const gateDegraded = input.contract.verification.gateDegraded;
  const verificationLevelText = gates
    ? `L2（gate ${gates.id} · 公开 ${gates.specs.filter((spec) => spec.visibility === "public").length} / 隐藏 ${
        gates.specs.filter((spec) => spec.visibility === "hidden").length
      } 门禁 · 基线红/参考绿探针通过 · 独立性 ${gates.independenceTier}）`
    : gateDegraded
      ? `L0（L2 门禁降级：${gateDegraded.reason}${gateDegraded.detail ? ` — ${shorten(gateDegraded.detail, 80)}` : ""}）`
      : repro
    ? `${level}（repro: ${repro.argv.join(" ")}；基线红 exit ${repro.baseline.exitCode ?? "null"}，${repro.baseline.attempts} 次确认）`
    : degraded
      ? `L0（repro 降级：${degraded.reason}${degraded.detail ? ` — ${shorten(degraded.detail, 80)}` : ""}）`
      : level;
  const lines = [
    rule(`Plan · ${input.runId}`),
    ` 目标：${shorten(input.goal, 100)}`,
    ` 任务 ${task.taskId}：${task.title}（${task.taskType}）  Worker：${input.contract.worker.kind}`,
    `   目标：${shorten(task.goal, 100)}`,
    `   范围：${input.contract.scope.allowedPaths.join(", ")}`,
    `   禁止修改：${input.contract.scope.mustNotEdit.join(", ") || "（无额外）"}`,
    `   预授权信封：${envelopeText}`,
    `   验证：${commandText}`,
    `   验证档位：${verificationLevelText}`,
    `   说明：${shorten(task.brief, 140)}`,
    ` Driver 模型：${input.driverModel} · 如由 Driver 说明，见上方文字`,
    `────────────────────────────────────────────────────────────────`,
  ];
  return lines.join("\n");
}

export interface ResultCardInput {
  runId: string;
  contract: TaskContract;
  attemptId: string;
  evidence: EvidenceBundle;
}

export function renderResultCard(input: ResultCardInput): string {
  const { contract, evidence } = input;
  const files = evidence.changedFiles;
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const lines: string[] = [
    rule(`Result · ${contract.taskId} · ${input.attemptId} · ${evidence.verdict.toUpperCase()}`),
    ` Worker: ${evidence.worker?.kind ?? contract.worker.kind}${evidence.worker?.version ? ` ${evidence.worker.version}` : ""} · 分支 ${evidence.branch}`,
    ` 改动: ${files.length} files, +${additions} −${deletions}`,
  ];
  for (const file of files.slice(0, 10)) {
    lines.push(`   ${file.status.padEnd(8)} ${file.path} (+${file.additions} −${file.deletions})`);
  }
  if (files.length > 10) lines.push(`   … 还有 ${files.length - 10} 个文件`);
  if (files.length === 0) lines.push("   （无改动）");

  if (evidence.verification.commands.length === 0) {
    lines.push(" 验证: （没有执行验证命令）");
  } else {
    lines.push(" 验证:");
    for (const command of evidence.verification.commands) {
      const ok = !command.timedOut && command.exitCode === 0;
      lines.push(
        `   ${ok ? "✓" : "✗"} ${command.name}  ${command.argv.join(" ")}  exit ${command.exitCode ?? "null"}${
          command.timedOut ? "（超时）" : ""
        }  ${command.durationMs}ms`,
      );
    }
  }
  const scope = evidence.verification.scopeCheck;
  const scopeText =
    scope.withinAllowed && scope.touchedProtected.length === 0
      ? "通过（全部在 allowedPaths 内，未触碰保护路径）"
      : `${
          scope.withinAllowed ? "" : `越界: ${scope.violations.join(", ")}`
        }${scope.violations.length > 0 && scope.touchedProtected.length > 0 ? "；" : ""}${
          scope.touchedProtected.length > 0 ? `触碰受保护路径: ${scope.touchedProtected.join(", ")}` : ""
        }`;
  lines.push(` 范围检查: ${scopeText}`);
  if (evidence.verification.infraError) lines.push(` 基础设施错误: ${shorten(evidence.verification.infraError, 140)}`);
  const tokens = `tokens ${evidence.cost.tokensIn ?? "?"} in / ${evidence.cost.tokensOut ?? "?"} out`;
  lines.push(` 用量: ${tokens} · 费用 unknown（订阅制）`);
  if (evidence.intentMap) {
    const satisfied = evidence.intentMap.clauses.filter((clause) => clause.status === "satisfied").length;
    const riskText =
      evidence.intentMap.scopeRisks.length > 0
        ? ` · risks ${[...new Set(evidence.intentMap.scopeRisks.map((risk) => risk.type))].join(",")}`
        : "";
    lines.push(
      ` 意图映射: clauses ${satisfied}/${evidence.intentMap.clauses.length} · unmapped ${evidence.intentMap.unmappedHunks.length}${riskText}`,
    );
  }
  lines.push(` 证据: ${evidence.id} · digest ${evidence.digest.slice(0, 23)}…`);
  lines.push(` 查看逐行 diff：yf diff ${input.attemptId}`);
  if (evidence.intentMap) lines.push(` 查看意图映射：yf diff ${input.attemptId} --intent`);
  lines.push(`────────────────────────────────────────────────────────────────`);
  return lines.join("\n");
}

function eventSummary(event: EventRecord, verbose: boolean): string {
  let text: string;
  try {
    text = JSON.stringify(event.payload);
  } catch {
    text = String(event.payload);
  }
  return verbose ? text : shorten(text, 140);
}

export function renderRunList(runs: readonly RunRow[]): string {
  if (runs.length === 0) return "本仓库还没有任何 Run。";
  const lines = ["RUN ID          STATUS             PHASE               MODEL                   UPDATED                     GOAL"];
  for (const run of runs) {
    lines.push(
      [
        run.id.padEnd(15),
        run.status.padEnd(18),
        run.phase.padEnd(19),
        (run.driverModel ?? "-").padEnd(23),
        run.updatedAt.slice(0, 19).padEnd(27),
        shorten(run.goal, 50),
      ].join(" "),
    );
  }
  return lines.join("\n");
}

export interface RunShowInput {
  run: RunRow;
  flight: FlightState | null;
  tasks: TaskRow[];
  attempts: AttemptRow[];
  events: EventRecord[];
}

export function renderRunShow(input: RunShowInput, options: { verbose?: boolean } = {}): string {
  const verbose = options.verbose === true;
  const { run, flight } = input;
  const lines: string[] = [
    rule(`Run ${run.id}`),
    ` 状态: ${run.status} · 阶段: ${run.phase}`,
    ` 目标: ${run.goal}`,
    ` 仓库: ${run.repoRoot}`,
    ` 基线提交: ${run.baseCommit}`,
    ` Driver 模型: ${run.driverModel ?? "-"}`,
    ` 创建: ${run.createdAt} · 更新: ${run.updatedAt}`,
  ];
  if (!flight) {
    lines.push(" FlightState: （缺失或无法解析）");
  } else {
    lines.push(` FlightState: phase=${flight.phase} · brain=${flight.brain.model} · pending=${flight.pending ? flight.pending.type : "null"}`);
    if (flight.driverSessions && flight.driverSessions.length > 0) {
      lines.push(` Driver 会话: ${flight.driverSessions.map((session) => `${session.sessionId} (${session.model})`).join(" → ")}`);
    }
    if (flight.plan) lines.push(` 计划: ${shorten(flight.plan.summary, 120)}`);
    for (const contract of flight.contracts) {
      lines.push(
        ` 合同 ${contract.id}: ${contract.title} [${contract.taskType}] worker=${contract.worker.kind} 范围=${contract.scope.allowedPaths.join(",")} 验证=${contract.verification.commands.join(",") || "无"}`,
      );
    }
    if (flight.decisions.length > 0) {
      lines.push(" 决策:");
      for (const decision of flight.decisions) {
        lines.push(`   ${decision.at} [${decision.by}] ${decision.type}: ${shorten(decision.detail, 120)}`);
      }
    }
    if (flight.usage) {
      const totalIn = flight.usage.driverInputTokens + flight.usage.workerInputTokens;
      const totalOut = flight.usage.driverOutputTokens + flight.usage.workerOutputTokens;
      lines.push(
        ` 用量: Driver ${flight.usage.driverInputTokens} in / ${flight.usage.driverOutputTokens} out · Worker ${flight.usage.workerInputTokens} in / ${flight.usage.workerOutputTokens} out · 合计 ${totalIn} in / ${totalOut} out · 费用 unknown（订阅制）`,
      );
    }
    if (flight.timing) {
      lines.push(
        ` 计时: wall ${(flight.timing.wallMs / 1000).toFixed(1)}s · humanWait ${(flight.timing.humanWaitMs / 1000).toFixed(1)}s · active ${(flight.timing.activeMs / 1000).toFixed(1)}s`,
      );
    }
    if (flight.nextAction) lines.push(` 下一步: ${flight.nextAction}`);
  }

  lines.push("", ` Attempts (${input.attempts.length}):`);
  if (input.attempts.length === 0) lines.push("  （无）");
  for (const attempt of input.attempts) {
    lines.push(
      `  ${attempt.id} · task=${attempt.taskId} · worker=${attempt.workerKind} · status=${attempt.status} · branch=${attempt.branch ?? "-"}`,
    );
    if (attempt.worktreePath) lines.push(`    worktree: ${attempt.worktreePath}`);
    if (attempt.evidenceJson) {
      try {
        const evidence = JSON.parse(attempt.evidenceJson) as EvidenceBundle;
        lines.push(
          `    证据: ${evidence.id} · verdict=${evidence.verdict} · digest=${evidence.digest.slice(0, 23)}… · 改动 ${evidence.changedFiles.length} 个文件 · tokens ${evidence.cost.tokensIn ?? "?"}/${evidence.cost.tokensOut ?? "?"}`,
        );
        const scope = evidence.verification.scopeCheck;
        lines.push(
          `    范围检查: ${scope.withinAllowed ? "withinAllowed" : `violations=[${scope.violations.join(", ")}]`} · touchedProtected=[${scope.touchedProtected.join(", ")}]`,
        );
        for (const file of evidence.changedFiles) {
          lines.push(`      ${file.status} ${file.path} (+${file.additions} −${file.deletions})`);
        }
        if (evidence.verification.commands.length === 0) lines.push("    命令: （无）");
        for (const command of evidence.verification.commands) {
          lines.push(
            `    命令 ${command.name}: ${command.argv.join(" ")} → exit ${command.exitCode ?? "null"}${
              command.timedOut ? " (超时)" : ""
            } ${command.durationMs}ms · log ${command.logRef}`,
          );
        }
        if (evidence.verification.infraError) lines.push(`    基础设施错误: ${evidence.verification.infraError}`);
        lines.push(`    diff: ${evidence.diffRef}`);
      } catch {
        lines.push("    证据: （无法解析 evidenceJson）");
      }
    }
  }

  lines.push("", ` 事件时间线 (${input.events.length}):`);
  for (const event of input.events) {
    lines.push(`  #${event.seq} ${event.createdAt} ${event.type} ${eventSummary(event, verbose)}`);
  }
  return lines.join("\n");
}

/** Convenience for CLI: reads projection + events from a ledger into a RunShowInput. */
export function loadRunShow(ledger: Ledger, runId: string): RunShowInput | null {
  const run = ledger.getRun(runId);
  if (!run) return null;
  let flight: FlightState | null = null;
  if (run.flightJson) {
    try {
      flight = JSON.parse(run.flightJson) as FlightState;
    } catch {
      flight = null;
    }
  }
  return {
    run,
    flight,
    tasks: ledger.listTasksByRun(runId),
    attempts: ledger.listAttemptsByRun(runId),
    events: ledger.listEvents({ runId }),
  };
}
