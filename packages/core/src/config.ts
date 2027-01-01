import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { ConfigError, formatValidationIssues } from "./errors.js";
import type { YfPaths } from "./paths.js";
import { resolveYfPaths } from "./paths.js";

export const DEFAULT_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
export const DEFAULT_MODEL = "deepseek-v4.1-flash";
/** Codex CLI model id for DeepSeek V4.1 Flash through the OpenCode Go provider (`opencode-console` in ~/.codex/config.toml). */
export const DEFAULT_CODEX_MODEL = "opencode-go/deepseek-v4.1-flash";
export const DEFAULT_API_KEY_ENV = "OPENCODE_API_KEY";

export const openAiCompatibleConfigSchema = z.strictObject({
  baseUrl: z.string().url(),
  apiKey: z.string().min(1).optional(),
  apiKeyEnv: z.string().min(1),
});

export const retryConfigSchema = z.strictObject({
  maxAutoRetries: z.number().int().min(0),
  fallbackToNative: z.boolean(),
});

export type RetryConfig = z.infer<typeof retryConfigSchema>;

export const yfConfigSchema = z.strictObject({
  version: z.literal(1),
  provider: z.strictObject({
    "openai-compatible": openAiCompatibleConfigSchema,
  }),
  models: z.strictObject({
    driver: z.string().min(1),
    worker: z.string().min(1),
    codex: z.string().min(1),
    claude: z.string().min(1),
    pi: z.string().min(1),
    testAuthor: z.string().min(1),
  }),
  worker: z.strictObject({
    default: z.enum(["native", "codex", "claude", "pi", "auto"]),
  }),
  limits: z.strictObject({
    maxSteps: z.strictObject({
      driver: z.number().int().positive(),
      worker: z.number().int().positive(),
    }),
    commandTimeoutSec: z.number().int().positive(),
    codexTimeoutSec: z.number().int().positive(),
    claudeTimeoutSec: z.number().int().positive(),
    piTimeoutSec: z.number().int().positive(),
  }),
  retry: retryConfigSchema,
});

export type YfConfig = z.infer<typeof yfConfigSchema>;
export type OpenAiCompatibleConfig = YfConfig["provider"]["openai-compatible"];

export function defaultConfig(): YfConfig {
  return {
    version: 1,
    provider: {
      "openai-compatible": {
        baseUrl: DEFAULT_BASE_URL,
        apiKeyEnv: DEFAULT_API_KEY_ENV,
      },
    },
    models: {
      driver: DEFAULT_MODEL,
      worker: DEFAULT_MODEL,
      codex: DEFAULT_CODEX_MODEL,
      claude: "inherit",
      pi: "inherit",
      testAuthor: DEFAULT_MODEL,
    },
    worker: { default: "native" },
    limits: {
      maxSteps: { driver: 40, worker: 80 },
      commandTimeoutSec: 300,
      codexTimeoutSec: 1200,
      claudeTimeoutSec: 1200,
      piTimeoutSec: 1200,
    },
    retry: {
      maxAutoRetries: 1,
      fallbackToNative: true,
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Recursively merges plain objects; arrays and scalars from `override` replace the base value. */
export function deepMerge(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (isPlainObject(base) && isPlainObject(override)) {
    const output: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(override)) {
      output[key] = key in base ? deepMerge(base[key], value) : value;
    }
    return output;
  }
  return override;
}

export interface LoadConfigOptions {
  paths?: YfPaths;
  env?: NodeJS.ProcessEnv;
}

/**
 * Loads `~/.yf/config.yaml` (or `$YF_HOME/config.yaml`), merged over defaults.
 * A missing file is fine and yields the defaults. Unknown keys, wrong types and
 * invalid YAML raise `ConfigError` with a readable message.
 */
export function loadConfig(options: LoadConfigOptions = {}): YfConfig {
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  let text: string;
  try {
    text = readFileSync(paths.configFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return defaultConfig();
    }
    throw new ConfigError(`无法读取配置文件 ${paths.configFile}: ${(error as Error).message}`, {
      cause: error,
    });
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    throw new ConfigError(`配置文件 ${paths.configFile} 不是合法的 YAML: ${(error as Error).message}`, {
      cause: error,
      hint: "检查缩进、冒号和引号；可删除该文件以使用默认配置。",
    });
  }

  const root = parsed === null || parsed === undefined ? {} : parsed;
  if (!isPlainObject(root)) {
    throw new ConfigError(`配置文件 ${paths.configFile} 的顶层必须是一个映射（key: value）`);
  }

  const merged = deepMerge(defaultConfig(), root);
  const result = yfConfigSchema.safeParse(merged);
  if (!result.success) {
    throw new ConfigError(
      `配置文件 ${paths.configFile} 校验失败: ${formatValidationIssues(result.error.issues)}`,
      { hint: "对照 docs/v4-plan.md §16 的配置样例检查字段名与类型。" },
    );
  }
  return result.data;
}

/**
 * Resolves the API key: environment variable named by `apiKeyEnv` wins, then `apiKey` in config.
 * Throws a readable `ConfigError` when neither is present.
 */
export function resolveApiKey(config: YfConfig, env: NodeJS.ProcessEnv = process.env): string {
  const provider = config.provider["openai-compatible"];
  const fromEnv = env[provider.apiKeyEnv]?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  const fromFile = provider.apiKey?.trim();
  if (fromFile && fromFile.length > 0) return fromFile;
  throw new ConfigError(`未找到模型 API key（环境变量 ${provider.apiKeyEnv} 未设置，配置中也没有 apiKey）。`, {
    hint:
      `请设置环境变量 ${provider.apiKeyEnv}，或在 ~/.yf/config.yaml 的 ` +
      `provider.openai-compatible.apiKey 中填写。默认 provider 为 OpenCode Go：${provider.baseUrl}`,
  });
}
