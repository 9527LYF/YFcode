import type { EvidenceBundle, FlightState } from "@yfcode/contracts";
import type { AttemptRow, RunRow, TaskRow } from "@yfcode/core";

export interface FlightBriefingInput {
  flight: FlightState;
  run: RunRow;
  tasks: TaskRow[];
  attempts: AttemptRow[];
  /** Extra note for the resumed Driver turn (for example the pending plan decision or rework reason). */
  extraNote?: string;
}

function shorten(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max)}…` : single;
}

function parseEvidence(json: string | null): EvidenceBundle | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as EvidenceBundle;
  } catch {
    return null;
  }
}

/**
 * Model-agnostic handoff summary built exclusively from FlightState + ledger projections.
 * A resumed Driver session starts with this text as its first user message — never with the old transcript.
 */
export function buildFlightBriefing(input: FlightBriefingInput): string {
  const { flight } = input;
  const lines: string[] = [];
  lines.push("【YFcode FlightState 简报 · 恢复驾驶】");
  lines.push(
    "你是接手同一趟任务的 Driver（驾驶员座位，只读仓库 + 编排工具）。以下状态摘自账本与 FlightState，不是旧对话记录；请基于它继续驾驶，不要臆造未列出的历史。",
  );
  lines.push("");
  lines.push(`Run：${flight.runId}`);
  lines.push(`目标：${flight.goal}`);
  lines.push(`当前阶段：${flight.phase}（Run 状态：${input.run.status}）`);
  lines.push(`当前 Driver 模型：${flight.brain.model}`);
  lines.push("");

  lines.push(`已冻结合同（${flight.contracts.length}）：`);
  if (flight.contracts.length === 0) lines.push("- （无）");
  for (const contract of flight.contracts) {
    const taskRow = input.tasks.find((task) => {
      if (!task.contractJson) return false;
      try {
        return (JSON.parse(task.contractJson) as { taskId?: string }).taskId === contract.taskId;
      } catch {
        return false;
      }
    });
    lines.push(
      `- taskId=${contract.taskId} · ${contract.id} · ${contract.title}（${contract.taskType}）· Worker=${contract.worker.kind} · 合同状态=${taskRow?.status ?? "未知"}`,
    );
    lines.push(`  目标：${shorten(contract.goal, 160)}`);
    lines.push(`  allowedPaths：${contract.scope.allowedPaths.join(", ")}；mustNotEdit：${contract.scope.mustNotEdit.join(", ") || "（无）"}`);
    lines.push(`  verification.commands：${contract.verification.commands.join(", ") || "（无）"}`);
  }
  lines.push("");

  lines.push(`尝试与证据（${input.attempts.length}）：`);
  if (input.attempts.length === 0) lines.push("- （尚无尝试）");
  for (const attempt of input.attempts) {
    lines.push(
      `- ${attempt.id} · taskId=${attempt.taskId} · worker=${attempt.workerKind} · status=${attempt.status}${attempt.branch ? ` · branch=${attempt.branch}` : ""}`,
    );
    const evidence = parseEvidence(attempt.evidenceJson);
    if (evidence) {
      const commands = evidence.verification.commands
        .map((command) => `${command.name}:exit=${command.exitCode ?? "null"}${command.timedOut ? "(超时)" : ""}`)
        .join("，");
      lines.push(
        `  证据 ${evidence.id}：verdict=${evidence.verdict}；改动文件=${evidence.changedFiles.map((file) => file.path).join(", ") || "无"}；命令=${commands || "无"}；tokens=${evidence.cost.tokensIn ?? "?"}/${evidence.cost.tokensOut ?? "?"}`,
      );
      if (evidence.verification.infraError) lines.push(`  基础设施错误：${shorten(evidence.verification.infraError, 160)}`);
    } else {
      lines.push("  证据：（尚无 EvidenceBundle）");
    }
    if (attempt.status === "interrupted") {
      lines.push("  说明：该尝试被中断，其 worktree/分支可能留有未验证改动；不要把它当作已完成，必要时用 task_dispatch 创建新的尝试。");
    }
  }
  lines.push("");

  lines.push(`最近的用户/Driver 决策（共 ${flight.decisions.length} 条，最多显示最近 10 条）：`);
  const recent = flight.decisions.slice(-10);
  if (recent.length === 0) lines.push("- （无）");
  for (const decision of recent) {
    lines.push(`- [${decision.by}] ${decision.type}：${shorten(decision.detail, 200)}`);
  }
  if (flight.openQuestions.length > 0) {
    lines.push("");
    lines.push("未决问题：");
    for (const question of flight.openQuestions) {
      lines.push(`- ${question.id}：${question.question}${question.answer ? `（已回答：${question.answer}）` : "（未回答）"}`);
    }
  }
  lines.push("");
  lines.push(`下一步（nextAction）：${flight.nextAction ?? "（未指定，请根据阶段与待决事项自行判断）"}`);
  if (flight.pending) lines.push(`待决事项（pending）：${flight.pending.type}`);
  lines.push("");
  lines.push("驾驶规则提醒：");
  lines.push("- 你没有任何写文件或执行 shell 命令的工具；不要声称自己修改了文件或主工作区已被更新。");
  lines.push("- 只依据证据汇报；需要推进时直接调用编排工具（plan_submit / task_dispatch / evidence_read / ask_user）。");
  lines.push("- 如果合同已冻结且尚未交付，下一步通常是调用 task_dispatch(taskId)；如果用户打回了交付，可带 feedback 重新 task_dispatch。");
  if (input.extraNote && input.extraNote.trim().length > 0) {
    lines.push("");
    lines.push("【本次恢复的待处理事项】");
    lines.push(input.extraNote.trim());
  }
  return lines.join("\n");
}
