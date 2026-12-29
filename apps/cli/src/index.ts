#!/usr/bin/env node
import { Command } from "commander";
import { YfError } from "@yfcode/core";
import { runInit } from "./commands/init.js";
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
