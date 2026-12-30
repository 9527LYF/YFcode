import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { ConfigError, formatValidationIssues } from "./errors.js";

const EXECUTABLE_NAME = /^[A-Za-z][A-Za-z0-9._-]*$/;

export const projectCommandSchema = z.strictObject({
  argv: z
    .array(z.string().min(1))
    .min(1)
    .refine((argv) => EXECUTABLE_NAME.test(argv[0] ?? ""), {
      message: "argv[0] 必须是可执行文件名（不含路径、空格或 shell 元字符）",
    }),
  timeoutSec: z.number().int().positive().optional(),
});
export type ProjectCommand = z.infer<typeof projectCommandSchema>;

export const projectSetupSchema = z.strictObject({
  argv: z
    .array(z.string().min(1))
    .min(1)
    .refine((argv) => EXECUTABLE_NAME.test(argv[0] ?? ""), {
      message: "argv[0] 必须是可执行文件名（不含路径、空格或 shell 元字符）",
    }),
  timeoutSec: z.number().int().positive().optional(),
});
export type ProjectSetup = z.infer<typeof projectSetupSchema>;

const projectConfigFileSchema = z.strictObject({
  version: z.literal(1),
  name: z.string().min(1),
  commands: z.record(z.string().min(1), projectCommandSchema),
  /** Optional one-time preparation command run in every fresh attempt worktree (e.g. dependency install). */
  setup: projectSetupSchema.optional(),
  verification: z
    .strictObject({
      commands: z.array(z.string().min(1)),
      testSlimming: z
        .strictObject({
          enabled: z.boolean().optional(),
          strategy: z.enum(["auto", "related", "off"]).optional(),
          fullTestPolicy: z.enum(["on-merge", "always"]).optional(),
        })
        .optional(),
    })
    .optional(),
  protectedPaths: z.array(z.string().min(1)).optional(),
  riskPaths: z.array(z.string().min(1)).optional(),
});

export const projectConfigSchema = z.strictObject({
  version: z.literal(1),
  name: z.string().min(1),
  commands: z.record(z.string().min(1), projectCommandSchema),
  setup: projectSetupSchema.optional(),
  verification: z.strictObject({
    commands: z.array(z.string().min(1)),
    testSlimming: z
      .strictObject({
        enabled: z.boolean(),
        strategy: z.enum(["auto", "related", "off"]),
        fullTestPolicy: z.enum(["on-merge", "always"]),
      })
      .optional(),
  }),
  protectedPaths: z.array(z.string().min(1)),
  riskPaths: z.array(z.string().min(1)),
});
export type ProjectConfig = z.infer<typeof projectConfigSchema>;

export const PROJECT_CONFIG_RELATIVE_PATH = path.join(".yf", "project.yaml");
export const DEFAULT_PROTECTED_PATH = ".yf/**";

export function projectConfigPath(repoRoot: string): string {
  return path.join(repoRoot, PROJECT_CONFIG_RELATIVE_PATH);
}

/** Parses and validates the text of `.yf/project.yaml`. */
export function parseProjectConfig(text: string, sourceLabel = ".yf/project.yaml"): ProjectConfig {
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    throw new ConfigError(`${sourceLabel} 不是合法的 YAML: ${(error as Error).message}`, { cause: error });
  }
  const result = projectConfigFileSchema.safeParse(parsed);
  if (!result.success) {
    throw new ConfigError(
      `${sourceLabel} 校验失败: ${formatValidationIssues(result.error.issues)}`,
      { hint: "对照 docs/v4-plan.md §16 的项目配置样例检查字段名与类型。" },
    );
  }
  const file = result.data;
  const verificationCommands = file.verification?.commands ?? [];
  const missing = verificationCommands.filter((name) => !(name in file.commands));
  if (missing.length > 0) {
    throw new ConfigError(
      `${sourceLabel} 中 verification.commands 引用了未定义的命令: ${missing.join(", ")}`,
      { hint: "verification.commands 只能引用 commands 下已定义的命令名。" },
    );
  }
  const protectedPaths = [...(file.protectedPaths ?? [])];
  if (!protectedPaths.includes(DEFAULT_PROTECTED_PATH)) {
    protectedPaths.push(DEFAULT_PROTECTED_PATH);
  }
  return {
    version: file.version,
    name: file.name,
    commands: file.commands,
    ...(file.setup ? { setup: file.setup } : {}),
    verification: {
      commands: verificationCommands,
      ...(file.verification?.testSlimming
        ? {
            testSlimming: {
              enabled: file.verification.testSlimming.enabled ?? false,
              strategy: file.verification.testSlimming.strategy ?? "auto",
              fullTestPolicy: file.verification.testSlimming.fullTestPolicy ?? "on-merge",
            },
          }
        : {}),
    },
    protectedPaths: [...new Set(protectedPaths)],
    riskPaths: [...new Set(file.riskPaths ?? [])],
  };
}

/** Loads and validates `<repoRoot>/.yf/project.yaml`. */
export function loadProjectConfig(repoRoot: string): ProjectConfig {
  const file = projectConfigPath(repoRoot);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfigError(`未找到 ${file}`, {
        cause: error,
        hint: "在仓库根目录运行 yf init 生成项目配置。",
      });
    }
    throw new ConfigError(`无法读取 ${file}: ${(error as Error).message}`, { cause: error });
  }
  return parseProjectConfig(text, file);
}
