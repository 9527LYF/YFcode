#!/usr/bin/env node
import { Command } from "commander";
import { YfError } from "@yfcode/core";
import { runInit } from "./commands/init.js";
import { runDiff } from "./commands/diff.js";
import { runPolicyAllow, runPolicyList, runPolicyRevoke } from "./commands/policy.js";
import { runConvoyCommand } from "./commands/run.js";
import { runResumeCommand } from "./commands/resume.js";
import { runRunsList, runRunsShow } from "./commands/runs.js";
import { runSolo } from "./commands/solo.js";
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
    .option("--worker <kind>", "指定 Worker 类型（native 或 codex，默认取配置）")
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
    .action((attemptId: string, _options: unknown, command: Command) => {
      const globals = command.optsWithGlobals<GlobalOptions>();
      process.exitCode = runDiff(attemptId, { cwd: globals.cwd });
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
