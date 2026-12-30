import type { BatchRow, InboxItemRow } from "@yfcode/core";
import type { BatchReport, BatchReportItem } from "./batch.js";

function shorten(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max)}…` : single;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function tokensText(tokens: { input?: number; output?: number }): string {
  return `${tokens.input ?? 0} in / ${tokens.output ?? 0} out`;
}

export function renderTodoList(items: readonly InboxItemRow[]): string {
  if (items.length === 0) return "收件箱为空。用 yf todo add \"<目标>\" 添加任务。";
  const lines = ["ID                  STATE        TYPE      PATHS                         DEPENDS                       GOAL"];
  for (const item of items) {
    lines.push(
      [
        item.id.padEnd(19),
        item.state.padEnd(12),
        (item.taskType ?? "-").padEnd(9),
        (item.pathsHint.join(",") || "-").padEnd(29),
        (item.dependsOn.join(",") || "-").padEnd(29),
        shorten(item.goal, 60),
      ].join(" "),
    );
    if (item.reason) lines.push(`  └ 原因: ${shorten(item.reason, 120)}`);
  }
  return lines.join("\n");
}

export function parseBatchReport(batch: BatchRow): BatchReport | null {
  if (!batch.reportJson) return null;
  try {
    const parsed = JSON.parse(batch.reportJson) as BatchReport;
    return parsed && parsed.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

export function renderBatchList(batches: readonly BatchRow[]): string {
  if (batches.length === 0) return "本仓库还没有批量批次（yf inbox start 创建）。";
  const lines = ["BATCH ID            STATUS      BUDGET(min)  CONCURRENCY  ITEMS  SUMMARY                                     CREATED"];
  for (const batch of batches) {
    const report = parseBatchReport(batch);
    const summary = report
      ? `merged=${report.totals.merged} needs_you=${report.totals.needsYou} blocked=${report.totals.blocked} failed=${report.totals.failed} queued=${report.totals.queued}`
      : "-";
    lines.push(
      [
        batch.id.padEnd(19),
        batch.status.padEnd(11),
        String(batch.budgetMinutes).padEnd(12),
        String(batch.concurrency).padEnd(12),
        String(batch.itemIds.length).padEnd(6),
        summary.padEnd(43),
        batch.createdAt.slice(0, 19),
      ].join(" "),
    );
  }
  return lines.join("\n");
}

function iconFor(state: BatchReportItem["state"]): string {
  switch (state) {
    case "merged":
      return "✓";
    case "needs_you":
      return "⚠";
    case "blocked":
      return "⛔";
    case "failed":
      return "✗";
    case "working":
      return "…";
    case "cancelled":
      return "-";
    default:
      return "·";
  }
}

export function renderBatchReport(report: BatchReport): string {
  const ceiling = report.ceiling;
  const lines: string[] = [
    `── Batch ${report.batchId} · ${report.status} ${"─".repeat(Math.max(4, 48 - report.batchId.length))}`,
    ` 仓库: ${report.repoRoot}`,
    ` 预算: ${report.budget.minutes} min · active ${seconds(report.budget.activeMs)} · humanWait ${seconds(report.budget.humanWaitMs)} · ${
      report.budget.exhausted ? "已耗尽" : "未耗尽"
    }`,
    ` 并发: 请求 ${report.requestedConcurrency} / 实际 ${report.effectiveConcurrency}${
      report.concurrencyDowngradeReason ? `（${report.concurrencyDowngradeReason}）` : ""
    }`,
    ` 天花板: 受保护路径=[${ceiling.allowProtectedPaths.join(", ") || "-"}] · 网络=${ceiling.allowNetwork ? "on" : "off"} · 命令=[${
      ceiling.allowedCommands.join(", ") || "-"
    }]`,
    ` 条目 ${report.totals.items}: merged=${report.totals.merged} needs_you=${report.totals.needsYou} blocked=${report.totals.blocked} failed=${report.totals.failed} queued=${report.totals.queued}`,
  ];
  for (const item of report.items) {
    lines.push(`  ${iconFor(item.state)} ${item.itemId} [${item.state}] ${shorten(item.goal, 80)}`);
    const meta = [
      `active ${seconds(item.activeMs)}`,
      `humanWait ${seconds(item.humanWaitMs)}`,
      `tokens ${tokensText(item.tokens)}`,
      "费用 unknown（订阅制）",
    ];
    if (item.runId) meta.unshift(`run=${item.runId}`);
    if (item.attemptId) meta.push(`attempt=${item.attemptId}`);
    if (item.evidenceId) meta.push(`evidence=${item.evidenceId}`);
    if (item.verdict) meta.push(`verdict=${item.verdict}`);
    lines.push(`      ${meta.join(" · ")}`);
    if (item.reason) lines.push(`      原因: ${shorten(item.reason, 160)}`);
    if (item.detail) lines.push(`      详情: ${shorten(item.detail, 160)}`);
    if (item.merge?.ok) {
      lines.push(
        `      合并: ${item.merge.integrationBranch ?? "-"}${item.merge.mergeCommit ? ` @ ${item.merge.mergeCommit}` : ""}`,
      );
    } else if (item.merge) {
      lines.push(`      合并失败: ${shorten(item.merge.message ?? "未知原因", 160)}`);
    }
  }
  lines.push(
    ` 集成: 分支=${report.integration.branch ?? "-"} · worktree=${report.integration.worktreePath ?? "-"} · merged=${report.integration.mergedItemIds.length}`,
  );
  if (report.integration.integrationTest) {
    const test = report.integration.integrationTest;
    lines.push(
      ` 集成测试: ${report.integration.integrationTestStatus} · test ${test.argv.join(" ")} · exit ${test.exitCode ?? "null"}${
        test.timedOut ? "（超时）" : ""
      } · ${test.durationMs}ms`,
    );
  } else {
    lines.push(
      ` 集成测试: ${report.integration.integrationTestStatus}${report.integration.integrationTestSkipReason ? `（${report.integration.integrationTestSkipReason}）` : ""}`,
    );
  }
  lines.push(
    ` 合计: active ${seconds(report.totals.activeMs)} · humanWait ${seconds(report.totals.humanWaitMs)} · tokens ${report.totals.tokensIn} in / ${report.totals.tokensOut} out · 费用 unknown（订阅制）`,
  );
  if (report.flags.length > 0) lines.push(` 标记: ${report.flags.join(", ")}`);
  if (report.notes.length > 0) {
    lines.push(" 备注:");
    for (const note of report.notes) lines.push(`   - ${note}`);
  }
  lines.push("────────────────────────────────────────────────────────────────");
  return lines.join("\n");
}
