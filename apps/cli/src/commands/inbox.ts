import { statSync } from "node:fs";
import path from "node:path";
import type { ConcreteWorkerKind } from "@yfcode/contracts";
import {
  ensureYfDirs,
  Ledger,
  loadConfig,
  loadProjectConfig,
  normalizePolicyCommandClass,
  Redactor,
  resolveApiKey,
  resolveYfPaths,
  RuntimeError,
  UsageError,
  type YfPaths,
} from "@yfcode/core";
import {
  commandCacheKey,
  createOpenAiCompatibleGateway,
  type AgentObserver,
  type Approver,
  type ModelGateway,
} from "@yfcode/engine";
import {
  renderBatchList,
  renderBatchReport,
  runBatch,
  type BatchReport,
} from "@yfcode/orchestrator";
import { createCliObserver } from "./run.js";

export interface InboxOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  paths?: YfPaths;
  write?: (chunk: string) => void;
}

export interface InboxStartOptions extends InboxOptions {
  budgetMinutes?: number;
  maxCostUsd?: number;
  concurrency?: number;
  allowProtected?: string;
  allowNetwork?: boolean;
  allowCommands?: string;
  worker?: string;
  model?: string;
  approver?: Approver;
  gatewayFor?: (role: "driver" | "worker", model: string) => ModelGateway;
  observerFor?: (role: "driver" | "worker") => AgentObserver | undefined;
  codexCommand?: string;
  claudeCommand?: string;
  piCommand?: string;
  signal?: AbortSignal;
}

export interface InboxStartResult {
  exitCode: number;
  batchId: string;
  report: BatchReport;
}

function csv(value: string | undefined): string[] {
  if (!value) return [];
  return [...new Set(value.split(",").map((part) => part.trim()).filter((part) => part.length > 0))];
}

/** `yf inbox start`: drains queued todo items as an unattended batch under the given ceiling. */
export async function runInboxStart(options: InboxStartOptions): Promise<InboxStartResult> {
  const cwd = path.resolve(options.cwd);
  let stat;
  try {
    stat = statSync(cwd);
  } catch {
    throw new RuntimeError(`目录不存在: ${cwd}`);
  }
  if (!stat.isDirectory()) throw new RuntimeError(`不是目录: ${cwd}`);

  const budgetMinutes = options.budgetMinutes ?? 30;
  if (!Number.isFinite(budgetMinutes) || budgetMinutes <= 0) {
    throw new UsageError("--budget-minutes 必须是大于 0 的数字。");
  }
  if (options.maxCostUsd !== undefined && (!Number.isFinite(options.maxCostUsd) || options.maxCostUsd < 0)) {
    throw new UsageError("--max-cost-usd 必须是非负数字。");
  }
  const concurrency = options.concurrency ?? 1;
  if (concurrency !== 1 && concurrency !== 2) {
    throw new UsageError("--concurrency 只支持 1 或 2。");
  }
  let workerOverride: ConcreteWorkerKind | undefined;
  if (options.worker !== undefined) {
    if (options.worker !== "native" && options.worker !== "codex" && options.worker !== "claude" && options.worker !== "pi") {
      throw new UsageError(`不支持的 --worker 值: ${options.worker}（可用: native, codex, claude, pi）`);
    }
    workerOverride = options.worker;
  }
  const allowProtectedPaths = csv(options.allowProtected);
  const allowNetwork = options.allowNetwork === true;
  let extraCommands: string[];
  try {
    extraCommands = csv(options.allowCommands).map((item) => normalizePolicyCommandClass(item));
  } catch (error) {
    throw new UsageError(`--allow-commands 非法：${error instanceof Error ? error.message : String(error)}`);
  }

  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  const config = loadConfig({ paths, env });
  const apiKey = resolveApiKey(config, env);
  const redactor = new Redactor().register(apiKey);
  ensureYfDirs(paths);
  const projectConfig = loadProjectConfig(cwd);
  const driverModel = options.model ?? config.models.driver;
  const workerModel = config.models.worker;
  const baseUrl = config.provider["openai-compatible"].baseUrl;
  const gatewayFor =
    options.gatewayFor ??
    ((_role: "driver" | "worker", _model: string): ModelGateway =>
      createOpenAiCompatibleGateway({ baseUrl, apiKey }));
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const observerFor = options.observerFor ?? ((role: "driver" | "worker") => createCliObserver(role, write));
  const projectCommandClasses = Object.values(projectConfig.commands)
    .map((command) => commandCacheKey(command.argv.join(" ")))
    .filter((item): item is string => item !== undefined);
  const ceiling = {
    allowProtectedPaths,
    allowNetwork,
    allowedCommands: [...new Set([...projectCommandClasses, ...extraCommands])].sort(),
  };

  const controller = new AbortController();
  const onSigint = (): void => {
    if (!controller.signal.aborted) {
      controller.abort();
      write("\n收到中断信号（SIGINT），正在停止当前条目并保留账本与工作树…\n");
    }
  };
  process.on("SIGINT", onSigint);
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  try {
    write(`YFcode Inbox Batch · Driver ${driverModel} · Worker ${workerOverride ?? config.worker.default} · 预算 ${budgetMinutes}min · 并发 ${concurrency}\n`);
    const { report } = await runBatch({
      repoRoot: cwd,
      paths,
      config,
      projectConfig,
      driverModel,
      workerModel,
      ...(workerOverride ? { workerOverride } : {}),
      gatewayFor,
      ...(options.approver ? { approver: options.approver } : {}),
      redactor,
      observerFor,
      ...(options.codexCommand ? { codexCommand: options.codexCommand } : {}),
      ...(options.claudeCommand ? { claudeCommand: options.claudeCommand } : {}),
      ...(options.piCommand ? { piCommand: options.piCommand } : {}),
      signal: controller.signal,
      budgetMinutes,
      ...(options.maxCostUsd !== undefined ? { maxCostUsd: options.maxCostUsd } : {}),
      concurrency,
      ceiling,
    });
    write("\n");
    write(`${renderBatchReport(report)}\n`);
    write(`查看批次：yf inbox show ${report.batchId}\n`);
    if (report.integration.branch) {
      write(`集成分支：${report.integration.branch}（合并到当前分支请手动执行：git merge ${report.integration.branch}）\n`);
    }
    return { exitCode: report.status === "cancelled" ? 1 : 0, batchId: report.batchId, report };
  } finally {
    process.off("SIGINT", onSigint);
  }
}

/** `yf inbox list`: lists batches belonging to the current repository. */
export function runInboxList(options: InboxOptions): number {
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  ensureYfDirs(paths);
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const ledger = new Ledger(paths.dbFile);
  try {
    const batches = ledger.listBatches(path.resolve(options.cwd));
    write(`${renderBatchList(batches)}\n`);
    return 0;
  } finally {
    ledger.close();
  }
}

/** `yf inbox show <batchId>`: re-renders the persisted BatchReport. */
export function runInboxShow(batchId: string, options: InboxOptions): number {
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  ensureYfDirs(paths);
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const ledger = new Ledger(paths.dbFile);
  try {
    const batch = ledger.getBatch(batchId);
    if (!batch) throw new RuntimeError(`未找到批次: ${batchId}`, { hint: "用 yf inbox list 查看已有批次。" });
    if (!batch.reportJson) {
      write(`Batch ${batch.id} · ${batch.status} · 尚无报告（items=${batch.itemIds.length}）\n`);
      return 0;
    }
    let report: BatchReport | null = null;
    try {
      report = JSON.parse(batch.reportJson) as BatchReport;
    } catch {
      report = null;
    }
    if (!report) {
      write(`Batch ${batch.id} 的 reportJson 无法解析。\n`);
      return 1;
    }
    write(`${renderBatchReport(report)}\n`);
    return 0;
  } finally {
    ledger.close();
  }
}
