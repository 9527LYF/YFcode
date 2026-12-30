import { ensureYfDirs, Ledger, resolveYfPaths, RuntimeError, UsageError, type YfPaths } from "@yfcode/core";
import { taskTypeSchema, type TaskType } from "@yfcode/contracts";
import { renderTodoList } from "@yfcode/orchestrator";

export interface TodoCommandOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  paths?: YfPaths;
  write?: (chunk: string) => void;
}

export interface TodoAddOptions extends TodoCommandOptions {
  type?: string;
  pathHints?: string | string[];
  dependsOn?: string | string[];
}

function listFrom(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  const parts = Array.isArray(value) ? value : [value];
  return [...new Set(parts.flatMap((part) => part.split(",")).map((part) => part.trim()).filter((part) => part.length > 0))];
}

/** `yf todo add "<goal>" [--type t] [--paths a,b] [--depends-on id...]` */
export function runTodoAdd(goalInput: string, options: TodoAddOptions): number {
  const goal = goalInput.trim();
  if (goal.length === 0) throw new UsageError("请提供任务目标，例如：yf todo add \"修复登录测试\"");
  let taskType: TaskType | null = null;
  if (options.type !== undefined) {
    const parsed = taskTypeSchema.safeParse(options.type);
    if (!parsed.success) {
      throw new UsageError(`不支持的 --type 值: ${options.type}（可用: bugfix, feature, refactor, tests, docs, chore）`);
    }
    taskType = parsed.data;
  }
  const pathsHint = listFrom(options.pathHints);
  const dependsOn = listFrom(options.dependsOn);
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  ensureYfDirs(paths);
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const ledger = new Ledger(paths.dbFile);
  try {
    for (const dependency of dependsOn) {
      if (!ledger.getInboxItem(dependency)) {
        throw new UsageError(`--depends-on 引用了不存在的收件箱条目: ${dependency}`, {
          hint: "用 yf todo list 查看已有条目 id。",
        });
      }
    }
    let createdId = "";
    ledger.withTransaction(() => {
      const item = ledger.addInboxItem({ goal, taskType, pathsHint, dependsOn });
      createdId = item.id;
      ledger.appendEvents([
        {
          runId: null,
          type: "inbox.item_added",
          payload: {
            itemId: item.id,
            goal: item.goal,
            taskType: item.taskType,
            pathsHint: item.pathsHint,
            dependsOn: item.dependsOn,
          },
        },
      ]);
    });
    write(`已加入收件箱：${createdId}\n`);
    write(` 目标: ${goal}\n`);
    if (taskType) write(` 类型: ${taskType}\n`);
    if (pathsHint.length > 0) write(` 路径: ${pathsHint.join(", ")}\n`);
    if (dependsOn.length > 0) write(` 依赖: ${dependsOn.join(", ")}\n`);
    return 0;
  } finally {
    ledger.close();
  }
}

/** `yf todo list`: lists all inbox items and their current states. */
export function runTodoList(options: TodoCommandOptions): number {
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  ensureYfDirs(paths);
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const ledger = new Ledger(paths.dbFile);
  try {
    const items = ledger.listInboxItems();
    write(`${renderTodoList(items)}\n`);
    return 0;
  } finally {
    ledger.close();
  }
}

/** `yf todo remove <id>`: removes a still-queued inbox item. */
export function runTodoRemove(itemId: string, options: TodoCommandOptions): number {
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  ensureYfDirs(paths);
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const ledger = new Ledger(paths.dbFile);
  try {
    const item = ledger.getInboxItem(itemId);
    if (!item) throw new RuntimeError(`未找到收件箱条目: ${itemId}`, { hint: "用 yf todo list 查看已有条目。" });
    if (item.state !== "queued") {
      throw new UsageError(`条目 ${itemId} 当前状态为 ${item.state}，只能移除 queued 条目。`);
    }
    ledger.withTransaction(() => {
      ledger.removeInboxItem(itemId);
      ledger.appendEvents([
        { runId: null, type: "inbox.item_removed", payload: { itemId, goal: item.goal }, createdAt: new Date().toISOString() },
      ]);
    });
    write(`已移除收件箱条目：${itemId}\n`);
    return 0;
  } finally {
    ledger.close();
  }
}
