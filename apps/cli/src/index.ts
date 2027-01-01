#!/usr/bin/env node
import { Command } from "commander";
import { UsageError, YfError } from "@yfcode/core";
import { runInit } from "./commands/init.js";
import { runChatCommand } from "./commands/chat.js";
import { runAttestCreate, runAttestVerify } from "./commands/attest.js";
import { runDiff } from "./commands/diff.js";
import { runInboxList, runInboxShow, runInboxStart } from "./commands/inbox.js";
import { runPolicyAllow, runPolicyList, runPolicyRevoke } from "./commands/policy.js";
import { runConvoyCommand } from "./commands/run.js";
import { runResumeCommand } from "./commands/resume.js";
import { runRunsList, runRunsShow } from "./commands/runs.js";
import { runSolo } from "./commands/solo.js";
import { runTodoAdd, runTodoList, runTodoRemove } from "./commands/todo.js";
import { VERSION } from "./version.js";

interface GlobalOptions {
  cwd: string;
}

export function createProgram(): Command {
  const program = new Command();
  program
    .name("yf")
    .description("YFcode — 原生编码 Agent + Agent 车队工作台")
    .version(VERSION, "-V, --version", "输出版本号")
    .option("--cwd <dir>", "在指定目录执行（默认当前目录）", process.cwd())
    .showHelpAfterError();

  program
    .command("init")
    .description("初始化仓库：确保 git 仓库并生成 .yf/project.yaml")
    .option("--yes", "跳过交互确认，直接写入配置", false)
    .action(async (options: { yes: boolean }, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      const result = await runInit({ cwd: globals.cwd, yes: options.yes });
      process.exitCode = result.exitCode;
    });

  program
    .command("chat [goal...]")
    .description("交互式 Agent Shell（Ink TUI）：流式对话、工具卡片、审批面板、会话恢复与斜杠命令")
    .option("--continue", "恢复当前仓库最近一次 Agent Shell 会话", false)
    .option("--resume <id>", "恢复指定会话 id（或 last）")
    .option("--model <id>", "覆盖模型 id")
    .action(
      async (
        goalParts: string[],
        options: { continue?: boolean; resume?: string; model?: string },
        command: Command,
      ) => {
        const globals = command.optsWithGlobals<GlobalOptions>();
        const goal = goalParts.join(" ").trim();
        const result = await runChatCommand({
          cwd: globals.cwd,
          ...(goal.length > 0 ? { goal } : {}),
          ...(options.continue ? { continue: true } : {}),
          ...(options.resume ? { resume: options.resume } : {}),
          ...(options.model ? { model: options.model } : {}),
        });
        process.exitCode = result.exitCode;
      },
    );

  program
    .command("solo [goal...]")
    .description("Solo 模式：原生 Agent 在当前仓库就地编码（读写仓库内文件、命令逐条审批）")
    .option("--model <id>", "覆盖使用的模型 id")
    .action(async (goalParts: string[], options: { model?: string }, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      const goal = goalParts.join(" ").trim();
      const result = await runSolo({
        cwd: globals.cwd,
        ...(goal.length > 0 ? { goal } : {}),
        ...(options.model ? { model: options.model } : {}),
      });
      process.exitCode = result.exitCode;
    });

  program
    .command("run <goal...>")
    .description("Convoy 模式：Driver 只读规划并签合同，Worker 在隔离 worktree 执行，验证后交付证据")
    .option("--worker <kind>", "指定 Worker 类型（native、codex、claude 或 pi，默认取配置）")
    .option("--model <id>", "覆盖 Driver 模型 id")
    .action(async (goalParts: string[], options: { worker?: string; model?: string }, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      const result = await runConvoyCommand({
        cwd: globals.cwd,
        goal: goalParts.join(" "),
        ...(options.worker ? { worker: options.worker } : {}),
        ...(options.model ? { model: options.model } : {}),
      });
      process.exitCode = result.exitCode;
    });

  const runsCommand = program
    .command("runs")
    .description("列出本仓库的 Runs")
    .action((_options: unknown, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      process.exitCode = runRunsList({ cwd: globals.cwd });
    });

  runsCommand
    .command("show <runId>")
    .description("查看某个 Run 的状态、证据与事件时间线")
    .option("-v, --verbose", "显示完整事件 payload（不截断摘要）", false)
    .action((runId: string, options: { verbose?: boolean }, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      process.exitCode = runRunsShow(runId, { cwd: globals.cwd, verbose: options.verbose === true });
    });

  program
    .command("diff <attemptId>")
    .description("查看某个 Attempt 的逐行 diff 全文（从证据 artifact 读取）")
    .option("--intent", "显示按验收条款映射的 IntentMap（hunks/未映射/风险）", false)
    .action((attemptId: string, options: { intent?: boolean }, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      process.exitCode = runDiff(attemptId, { cwd: globals.cwd, intent: options.intent === true });
    });

  program
    .command("resume <runId>")
    .description("从 FlightState 恢复未完成的 Run；--model 可在轮次边界换脑继续驾驶")
    .option("--model <id>", "换用另一个已配置模型继续驾驶（省略则沿用原模型）")
    .action(async (runId: string, options: { model?: string }, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      const result = await runResumeCommand({
        runId,
        cwd: globals.cwd,
        ...(options.model ? { model: options.model } : {}),
      });
      process.exitCode = result.exitCode;
    });

  const policyCommand = program
    .command("policy")
    .description("管理项目级持久命令审批白名单（.yf/policy.yaml）");

  policyCommand
    .command("list")
    .description("列出已持久化的免审批命令类")
    .action((_options: unknown, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      process.exitCode = runPolicyList({ cwd: globals.cwd });
    });

  policyCommand
    .command("allow <classes...>")
    .description("把一个或多个非危险命令类加入白名单（例如 \"pnpm test\"）")
    .action((classes: string[], _options: unknown, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      process.exitCode = runPolicyAllow(classes, { cwd: globals.cwd });
    });

  policyCommand
    .command("revoke <classes...>")
    .description("从白名单移除一个或多个命令类")
    .action((classes: string[], _options: unknown, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      process.exitCode = runPolicyRevoke(classes, { cwd: globals.cwd });
    });

  const todoCommand = program
    .command("todo")
    .description("管理任务收件箱（yf todo add/list/remove）");

  todoCommand
    .command("add <goal...>")
    .description("向收件箱添加一个 queued 任务（默认由 yf inbox start 批量处理）")
    .option("--type <type>", "任务类型：bugfix|feature|refactor|tests|docs|chore")
    .option("--paths <paths>", "逗号分隔的 pathsHint（用于并发互不重叠判断）")
    .option("--depends-on <ids...>", "依赖的收件箱条目 id（一个或多个）")
    .action((goalParts: string[], options: { type?: string; paths?: string; dependsOn?: string[] }, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      process.exitCode = runTodoAdd(goalParts.join(" "), {
        cwd: globals.cwd,
        ...(options.type ? { type: options.type } : {}),
        ...(options.paths ? { pathHints: options.paths } : {}),
        ...(options.dependsOn ? { dependsOn: options.dependsOn } : {}),
      });
    });

  todoCommand
    .command("list")
    .description("列出收件箱条目及状态（needs_you/merged/blocked/queued 等）")
    .action((_options: unknown, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      process.exitCode = runTodoList({ cwd: globals.cwd });
    });

  todoCommand
    .command("remove <id>")
    .description("移除一个 queued 状态的收件箱条目")
    .action((id: string, _options: unknown, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      process.exitCode = runTodoRemove(id, { cwd: globals.cwd });
    });

  const inboxCommand = program
    .command("inbox")
    .description("批量车队：把收件箱 queued 任务在权限天花板内无人值守执行并产出 BatchReport");

  inboxCommand
    .command("start")
    .description("启动批次：自动规划/派单/验证/合并，越界或需人工审批的条目变 needs_you 不阻塞其余条目")
    .option("--budget-minutes <n>", "批次 active 预算（分钟，默认 30）")
    .option("--max-cost-usd <n>", "美元预算提示（订阅制费用 unknown，只记录不强制）")
    .option("--concurrency <n>", "并发 1 或 2（默认 1；仅所有条目 pathsHint 非空且两两不重叠时允许 2）")
    .option("--allow-protected <globs>", "逗号分隔：批次天花板允许修改的受保护路径/glob")
    .option("--allow-network", "批次天花板允许任务声明网络权限", false)
    .option("--allow-commands <classes>", "逗号分隔：额外预授权的非危险命令类（默认含项目 .yf/project.yaml 命名命令类）")
    .option("--worker <kind>", "覆盖 Worker 类型：native、codex、claude 或 pi")
    .option("--model <id>", "覆盖 Driver 模型 id")
    .action(
      async (
        options: {
          budgetMinutes?: string;
          maxCostUsd?: string;
          concurrency?: string;
          allowProtected?: string;
          allowNetwork?: boolean;
          allowCommands?: string;
          worker?: string;
          model?: string;
        },
        command: Command,
      ) => {
        const globals = command.optsWithGlobals<GlobalOptions>();
        const result = await runInboxStart({
          cwd: globals.cwd,
          ...(options.budgetMinutes !== undefined ? { budgetMinutes: Number(options.budgetMinutes) } : {}),
          ...(options.maxCostUsd !== undefined ? { maxCostUsd: Number(options.maxCostUsd) } : {}),
          ...(options.concurrency !== undefined ? { concurrency: Number(options.concurrency) } : {}),
          ...(options.allowProtected !== undefined ? { allowProtected: options.allowProtected } : {}),
          ...(options.allowNetwork ? { allowNetwork: true } : {}),
          ...(options.allowCommands !== undefined ? { allowCommands: options.allowCommands } : {}),
          ...(options.worker !== undefined ? { worker: options.worker } : {}),
          ...(options.model !== undefined ? { model: options.model } : {}),
        });
        process.exitCode = result.exitCode;
      },
    );

  inboxCommand
    .command("list")
    .description("列出本仓库的批量批次")
    .action((_options: unknown, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      process.exitCode = runInboxList({ cwd: globals.cwd });
    });

  inboxCommand
    .command("show <batchId>")
    .description("回看某个批次的 BatchReport")
    .action((batchId: string, _options: unknown, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      process.exitCode = runInboxShow(batchId, { cwd: globals.cwd });
    });

  program
    .command("attest <args...>")
    .description("生成或校验 Delivery Attestation：yf attest <attemptId> [--json] [--out file] | yf attest verify <file>")
    .option("--json", "以 JSON 输出凭证（默认 Markdown）", false)
    .option("--out <file>", "同时写入文件（.json 写 JSON，.md 写 Markdown）")
    .action((args: string[], options: { json?: boolean; out?: string }, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      if (args[0] === "verify") {
        if (!args[1]) throw new UsageError("用法：yf attest verify <attestation.json>");
        process.exitCode = runAttestVerify(args[1], { cwd: globals.cwd });
        return;
      }
      process.exitCode = runAttestCreate(args[0] ?? "", {
        cwd: globals.cwd,
        json: options.json === true,
        ...(options.out ? { out: options.out } : {}),
      });
    });

  // `yf` with no subcommand enters the default interactive Agent Shell.
  program.action(async (_options: unknown, command: Command) => {
    const globals = command.opts<GlobalOptions>();
    const result = await runChatCommand({ cwd: globals.cwd });
    process.exitCode = result.exitCode;
  });

  return program;
}

async function main(): Promise<void> {
  const program = createProgram();
  await program.parseAsync(process.argv);
}

main().catch((error: unknown) => {
  if (error instanceof YfError) {
    console.error(`错误：${error.message}`);
    if (error.hint) console.error(`提示：${error.hint}`);
    process.exitCode = error.exitCode;
    return;
  }
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
