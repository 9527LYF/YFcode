import { newId, type ConcreteWorkerKind, type TaskContract } from "@yfcode/contracts";
import { SessionLog, type ArtifactStore, type Redactor } from "@yfcode/core";
import {
  AgentLoop,
  buildWorkerSystemPrompt,
  createWorkerTools,
  ToolPolicy,
  type AgentObserver,
  type Approver,
  type ModelGateway,
} from "@yfcode/engine";

export interface WorkerRunInput {
  runId: string;
  contract: TaskContract;
  attemptId: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  feedback?: string;
  /** Optional extra system-prompt instructions (e.g. unattended mode constraints). */
  extraInstructions?: string;
  signal?: AbortSignal;
}

export type WorkerOutcomeStatus = "done" | "failed" | "cancelled" | "interrupted";

export interface WorkerOutcome {
  status: WorkerOutcomeStatus;
  summary: string;
  sessionId?: string;
  rawLogRef?: string;
  workerVersion?: string;
  tokens?: { input?: number; output?: number };
  durationMs: number;
  error?: string;
}

export interface WorkerRunner {
  readonly kind: ConcreteWorkerKind;
  run(input: WorkerRunInput): Promise<WorkerOutcome>;
}

/** System-prompt addendum that turns the generic worker prompt into a concrete task contract. */
export function renderContractBrief(contract: TaskContract, feedback?: string): string {
  const lines = [
    `## 任务合同 ${contract.id}`,
    `- 任务：${contract.title}（${contract.taskType}）`,
    `- 目标：${contract.goal}`,
    `- 允许修改的路径（allowedPaths）：${contract.scope.allowedPaths.join(", ")}`,
    `- 禁止修改（mustNotEdit / protectedPaths）：${contract.scope.mustNotEdit.join(", ") || "（无额外）"}`,
    `- 合同验证命令名（来自 .yf/project.yaml）：${contract.verification.commands.join(", ") || "（无）"}`,
  ];
  if (contract.inputs.files && contract.inputs.files.length > 0) {
    lines.push(`- 参考文件：${contract.inputs.files.join(", ")}`);
  }
  if (contract.permissions) {
    const network =
      contract.permissions.network === "allowlist"
        ? `allowlist（${(contract.permissions.networkAllowlist ?? []).join(", ") || "未列域名"}）`
        : contract.permissions.network;
    lines.push(
      `- 预授权信封：允许修改的受保护路径=${contract.permissions.allowProtectedPaths.join(", ") || "（无）"}；网络=${network}；免审批命令=${contract.permissions.allowedCommands.join(", ") || "（无）"}`,
    );
  }
  if (contract.verification.repro) {
    const repro = contract.verification.repro;
    lines.push(
      `- 验证档位：L1（公开 repro：${repro.argv.join(" ")}；基线红灯已确认 exit ${repro.baseline.exitCode ?? "null"}）`,
      "- 以下公开 repro 文件已冻结为受保护路径，禁止修改：",
    );
    for (const file of repro.files) {
      const content = file.content.length > 2000 ? `${file.content.slice(0, 2000)}…` : file.content;
      lines.push(`  --- ${file.path} (sha256 ${file.sha256.slice(0, 12)}…) ---`, content);
    }
  } else if (contract.verification.reproDegraded) {
    lines.push(
      `- 验证档位：L0（repro 降级：${contract.verification.reproDegraded.reason}${contract.verification.reproDegraded.detail ? ` — ${contract.verification.reproDegraded.detail}` : ""}）`,
    );
  }
  if (contract.verification.gates) {
    const gates = contract.verification.gates;
    const publicSpecs = gates.specs.filter((spec) => spec.visibility === "public");
    lines.push(
      `- 验证档位：L2（公开门禁 ${publicSpecs.length} 条；隐藏门禁 ${gates.specs.length - publicSpecs.length} 条不可见；独立性 ${gates.independenceTier}）`,
      "- 门禁文件受保护，禁止修改；隐藏门禁与参考补丁不会出现在你的工作区。",
    );
    for (const spec of publicSpecs) {
      lines.push(`  公开门禁 ${spec.id}：${spec.argv.join(" ")}（${spec.derivation}）`);
      for (const file of spec.files) {
        if (file.content !== undefined) {
          const content = file.content.length > 1200 ? `${file.content.slice(0, 1200)}…` : file.content;
          lines.push(`    --- ${file.path} ---`, content);
        }
      }
    }
  } else if (contract.verification.gateDegraded) {
    lines.push(`- 验证档位：L0（L2 门禁降级：${contract.verification.gateDegraded.reason}）`);
  }
  if (contract.inputs.brief.trim().length > 0) {
    lines.push("", "## 补充说明", contract.inputs.brief.trim());
  }
  lines.push(
    "",
    "## 合同约束（重要）",
    "- 只允许在 allowedPaths 范围内写文件；越界写入会被工具策略拒绝并返回错误。",
    "- 不要修改 mustNotEdit / protectedPaths 中的文件。",
    "- 不要 git commit / push；系统会在你结束后自动收集并提交工作区改动。",
    "- 完成后用一段简洁的文字总结：改了什么、自己运行了哪些检查、还有什么风险或未决问题。",
  );
  if (feedback && feedback.trim().length > 0) {
    lines.push("", "## 上一轮交付被打回的反馈（本次必须处理）", feedback.trim());
  }
  return lines.join("\n");
}

export interface NativeWorkerRunnerOptions {
  gateway: ModelGateway;
  model: string;
  maxSteps: number;
  artifacts: ArtifactStore;
  redactor: Redactor;
  sessionsDir: string;
  approver?: Approver;
  observer?: AgentObserver;
  /** Project-level persistent approval whitelist from `.yf/policy.yaml` (non-dangerous command classes). */
  projectApprovalCommands?: string[];
}

/** Runs the native Worker seat (same AgentLoop engine, write tools, worktree-scoped policy). */
export class NativeWorkerRunner implements WorkerRunner {
  readonly kind = "native" as const;
  readonly #options: NativeWorkerRunnerOptions;

  constructor(options: NativeWorkerRunnerOptions) {
    this.#options = options;
  }

  async run(input: WorkerRunInput): Promise<WorkerOutcome> {
    const startedAt = Date.now();
    const options = this.#options;
    const sessionId = newId("session");
    const sessionLog = SessionLog.forSession(options.sessionsDir, sessionId, options.redactor);
    sessionLog.append("session.started", {
      mode: "worker",
      workerKind: "native",
      runId: input.runId,
      taskId: input.contract.taskId,
      attemptId: input.attemptId,
      model: options.model,
      worktreePath: input.worktreePath,
    });

    const policy = new ToolPolicy({
      workspaceRoot: input.worktreePath,
      allowedWriteGlobs: input.contract.scope.allowedPaths,
      mustNotEditGlobs: input.contract.scope.mustNotEdit,
      preAuthorizedCommands: [
        ...(options.projectApprovalCommands ?? []),
        ...(input.contract.permissions?.allowedCommands ?? []),
      ],
    });
    const extraInstructions = [
      renderContractBrief(input.contract, input.feedback),
      ...(input.extraInstructions && input.extraInstructions.trim().length > 0 ? [input.extraInstructions.trim()] : []),
    ].join("\n\n");
    const systemPrompt = buildWorkerSystemPrompt({
      repoRoot: input.worktreePath,
      mode: "worker",
      extraInstructions,
    });
    const loop = new AgentLoop({
      gateway: options.gateway,
      model: options.model,
      systemPrompt,
      tools: createWorkerTools(),
      policy,
      workingDir: input.worktreePath,
      workspaceRoot: input.worktreePath,
      ...(options.approver ? { approver: options.approver } : {}),
      sessionLog,
      artifacts: options.artifacts,
      ...(options.observer ? { observer: options.observer } : {}),
      maxSteps: options.maxSteps,
    });

    const result = await loop.runTurn("请按任务合同完成工作。", input.signal ? { signal: input.signal } : {});
    const durationMs = Date.now() - startedAt;
    const tokens = { input: result.usage.inputTokens, output: result.usage.outputTokens };
    sessionLog.append("session.closed", { status: result.status });
    if (result.status === "completed") {
      return {
        status: "done",
        summary: result.text.trim().slice(-4000) || "（Worker 未输出文字总结）",
        sessionId,
        tokens,
        durationMs,
      };
    }
    return {
      status: result.status === "cancelled" ? "cancelled" : "failed",
      summary: result.error ?? result.text.trim(),
      sessionId,
      tokens,
      durationMs,
      error: result.error ?? `Worker 未正常完成（${result.status}）`,
    };
  }
}
