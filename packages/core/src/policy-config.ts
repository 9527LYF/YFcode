import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { ConfigError, UsageError, formatValidationIssues } from "./errors.js";

export const POLICY_CONFIG_RELATIVE_PATH = path.join(".yf", "policy.yaml");

const policyConfigSchema = z.strictObject({
  version: z.literal(1),
  approvals: z.strictObject({
    commands: z.array(z.string().min(1)),
  }),
});

export type PolicyConfig = z.infer<typeof policyConfigSchema>;

export function policyConfigPath(repoRoot: string): string {
  return path.join(repoRoot, POLICY_CONFIG_RELATIVE_PATH);
}

export function defaultPolicyConfig(): PolicyConfig {
  return { version: 1, approvals: { commands: [] } };
}

// Command classes are commandCacheKey() outputs: executable basename + optional first argument
// (which may be a path such as scripts/noop.js), never shell chaining, quotes or redirection.
const COMMAND_CLASS_PATTERN = /^[^\s"';&|<>()$]+(?: [^\s"';&|<>()$]+)?$/;

/**
 * Normalizes a user-supplied command class to the same form as `commandCacheKey()`:
 * lower-case, trimmed, at most two whitespace-separated tokens, and never a flag-like class.
 */
export function normalizePolicyCommandClass(value: string): string {
  const normalized = value.trim().replace(/\s+/g, " ").toLowerCase();
  if (normalized.length === 0) {
    throw new UsageError("命令类不能为空，例如：pnpm test");
  }
  if (!COMMAND_CLASS_PATTERN.test(normalized)) {
    throw new UsageError(`非法的命令类: ${value}`, {
      hint: "命令类形如 \"pnpm test\" 或 \"pytest\"（1-2 个 token，不能包含 shell 链接、重定向或选项开关）。",
    });
  }
  if (normalized.split(" ").some((token) => token.startsWith("-"))) {
    throw new UsageError(`命令类不能包含选项开关: ${value}`, {
      hint: "带选项开关的命令不会被记入命令类白名单。",
    });
  }
  return normalized;
}

export function parsePolicyConfig(text: string, sourceLabel = ".yf/policy.yaml"): PolicyConfig {
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    throw new ConfigError(`${sourceLabel} 不是合法的 YAML: ${(error as Error).message}`, { cause: error });
  }
  const root = parsed === null || parsed === undefined ? {} : parsed;
  const result = policyConfigSchema.safeParse(root);
  if (!result.success) {
    throw new ConfigError(
      `${sourceLabel} 校验失败: ${formatValidationIssues(result.error.issues)}`,
      { hint: "期望内容：version: 1；approvals: { commands: [] }。" },
    );
  }
  const commands = [...new Set(result.data.approvals.commands.map((item) => normalizePolicyCommandClass(item)))].sort();
  return { version: 1, approvals: { commands } };
}

export function loadPolicyConfig(repoRoot: string): PolicyConfig {
  const file = policyConfigPath(repoRoot);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaultPolicyConfig();
    throw new ConfigError(`无法读取 ${file}: ${(error as Error).message}`, { cause: error });
  }
  return parsePolicyConfig(text, file);
}

export function savePolicyConfig(repoRoot: string, config: PolicyConfig): string {
  const file = policyConfigPath(repoRoot);
  const normalized = parsePolicyConfig(stringifyYaml(config), file);
  mkdirSync(path.dirname(file), { recursive: true });
  const header = [
    "# 由 yf policy 管理：项目级持久命令审批白名单（仅非危险命令类）",
    "# 危险命令（递归删除、git push、下载即执行等）永远需要人工确认，不因本文件放开。",
    "",
  ].join("\n");
  writeFileSync(file, `${header}${stringifyYaml(normalized, { lineWidth: 0 })}`, "utf8");
  return file;
}
