import { statSync } from "node:fs";
import {
  loadPolicyConfig,
  normalizePolicyCommandClass,
  policyConfigPath,
  RuntimeError,
  savePolicyConfig,
} from "@yfcode/core";

export interface PolicyCommandOptions {
  cwd: string;
  write?: (chunk: string) => void;
}

function requireRepoDir(cwd: string): string {
  try {
    if (!statSync(cwd).isDirectory()) throw new RuntimeError(`不是目录: ${cwd}`);
    return cwd;
  } catch (error) {
    if (error instanceof RuntimeError) throw error;
    throw new RuntimeError(`目录不存在: ${cwd}`);
  }
}

function renderPolicy(cwd: string, commands: readonly string[]): string {
  const lines = [`项目审批白名单（${policyConfigPath(cwd)}）：`];
  if (commands.length === 0) lines.push("  （空）");
  else for (const command of commands) lines.push(`  - ${command}`);
  return `${lines.join("\n")}\n`;
}

/** `yf policy list`: shows the persisted project-level command-class whitelist. */
export function runPolicyList(options: PolicyCommandOptions): number {
  const cwd = requireRepoDir(options.cwd);
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const config = loadPolicyConfig(cwd);
  write(renderPolicy(cwd, config.approvals.commands));
  return 0;
}

/** `yf policy allow <class...>`: adds non-dangerous command classes to `.yf/policy.yaml`. */
export function runPolicyAllow(classes: string[], options: PolicyCommandOptions): number {
  const cwd = requireRepoDir(options.cwd);
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const config = loadPolicyConfig(cwd);
  const normalized = classes.map((item) => normalizePolicyCommandClass(item));
  const before = new Set(config.approvals.commands);
  const commands = [...new Set([...config.approvals.commands, ...normalized])].sort();
  savePolicyConfig(cwd, { version: 1, approvals: { commands } });
  const added = commands.filter((item) => !before.has(item));
  write(`已写入 .yf/policy.yaml${added.length > 0 ? `；新增：${added.join(", ")}` : "；没有新增命令类"}\n`);
  write(renderPolicy(cwd, commands));
  return 0;
}

/** `yf policy revoke <class...>`: removes command classes from `.yf/policy.yaml`. */
export function runPolicyRevoke(classes: string[], options: PolicyCommandOptions): number {
  const cwd = requireRepoDir(options.cwd);
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const config = loadPolicyConfig(cwd);
  const normalized = new Set(classes.map((item) => normalizePolicyCommandClass(item)));
  const removed = config.approvals.commands.filter((item) => normalized.has(item));
  const commands = config.approvals.commands.filter((item) => !normalized.has(item));
  savePolicyConfig(cwd, { version: 1, approvals: { commands } });
  write(`已更新 .yf/policy.yaml${removed.length > 0 ? `；移除：${removed.join(", ")}` : "；没有命令类被移除"}\n`);
  write(renderPolicy(cwd, commands));
  return 0;
}
