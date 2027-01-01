import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_API_KEY_ENV,
  DEFAULT_BASE_URL,
  DEFAULT_CODEX_MODEL,
  DEFAULT_MODEL,
  defaultConfig,
  loadConfig,
  resolveApiKey,
  resolveYfPaths,
} from "../src/index.js";

const tempDirs: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "yf-config-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("resolveYfPaths", () => {
  it("defaults to ~/.yf and honors YF_HOME", () => {
    const base = path.join("C:", "Users", "tester");
    const paths = resolveYfPaths({ env: {}, homeDir: base });
    expect(paths.home).toBe(path.join(base, ".yf"));
    expect(paths.configFile).toBe(path.join(base, ".yf", "config.yaml"));
    expect(paths.dbFile).toBe(path.join(base, ".yf", "yf.db"));

    const override = path.join(base, "custom-yf-home");
    const overridden = resolveYfPaths({ env: { YF_HOME: override }, homeDir: base });
    expect(overridden.home).toBe(override);
    expect(overridden.sessionsDir).toBe(path.join(override, "sessions"));
    expect(overridden.artifactsDir).toBe(path.join(override, "artifacts"));
  });
});

describe("loadConfig", () => {
  it("returns defaults when the config file is missing", () => {
    const home = tempHome();
    const config = loadConfig({ paths: resolveYfPaths({ env: { YF_HOME: home } }) });
    expect(config).toEqual(defaultConfig());
    expect(config.provider["openai-compatible"].baseUrl).toBe(DEFAULT_BASE_URL);
    expect(config.provider["openai-compatible"].apiKeyEnv).toBe(DEFAULT_API_KEY_ENV);
    expect(config.models.driver).toBe(DEFAULT_MODEL);
    expect(config.models.worker).toBe(DEFAULT_MODEL);
    expect(config.models.claude).toBe("inherit");
    expect(config.models.pi).toBe("inherit");
    expect(config.worker.default).toBe("native");
    expect(config.limits.claudeTimeoutSec).toBe(1200);
    expect(config.limits.piTimeoutSec).toBe(1200);
    expect(config.retry).toEqual({ maxAutoRetries: 1, fallbackToNative: true });
  });

  it("accepts claude as the default worker and a Claude Code model override", () => {
    const home = tempHome();
    writeFileSync(
      path.join(home, "config.yaml"),
      [
        "models:",
        "  claude: claude-sonnet-4-5",
        "worker:",
        "  default: claude",
        "limits:",
        "  claudeTimeoutSec: 900",
      ].join("\n"),
      "utf8",
    );
    const config = loadConfig({ paths: resolveYfPaths({ env: { YF_HOME: home } }) });
    expect(config.models.claude).toBe("claude-sonnet-4-5");
    expect(config.models.codex).toBe(DEFAULT_CODEX_MODEL);
    expect(config.worker.default).toBe("claude");
    expect(config.limits.claudeTimeoutSec).toBe(900);
  });

  it("accepts pi as the default worker and a Pi model override", () => {
    const home = tempHome();
    writeFileSync(
      path.join(home, "config.yaml"),
      [
        "models:",
        "  pi: opencode-go/deepseek-v4.1-flash",
        "worker:",
        "  default: pi",
        "limits:",
        "  piTimeoutSec: 600",
      ].join("\n"),
      "utf8",
    );
    const config = loadConfig({ paths: resolveYfPaths({ env: { YF_HOME: home } }) });
    expect(config.models.pi).toBe("opencode-go/deepseek-v4.1-flash");
    expect(config.models.claude).toBe("inherit");
    expect(config.worker.default).toBe("pi");
    expect(config.limits.piTimeoutSec).toBe(600);
  });

  it("deep-merges a partial config over defaults", () => {
    const home = tempHome();
    writeFileSync(
      path.join(home, "config.yaml"),
      [
        "models:",
        "  worker: fast-model",
        "provider:",
        "  openai-compatible:",
        "    apiKey: file-secret",
        "limits:",
        "  maxSteps:",
        "    worker: 120",
        "retry:",
        "  maxAutoRetries: 2",
        "  fallbackToNative: false",
      ].join("\n"),
      "utf8",
    );
    const config = loadConfig({ paths: resolveYfPaths({ env: { YF_HOME: home } }) });
    expect(config.models.worker).toBe("fast-model");
    expect(config.models.driver).toBe(DEFAULT_MODEL);
    expect(config.provider["openai-compatible"].apiKey).toBe("file-secret");
    expect(config.provider["openai-compatible"].baseUrl).toBe(DEFAULT_BASE_URL);
    expect(config.limits.maxSteps).toEqual({ driver: 40, worker: 120 });
    expect(config.limits.commandTimeoutSec).toBe(300);
    expect(config.retry).toEqual({ maxAutoRetries: 2, fallbackToNative: false });
  });

  it("treats an empty file as defaults", () => {
    const home = tempHome();
    writeFileSync(path.join(home, "config.yaml"), "", "utf8");
    expect(loadConfig({ paths: resolveYfPaths({ env: { YF_HOME: home } }) })).toEqual(defaultConfig());
  });

  it("reports invalid YAML with the file path", () => {
    const home = tempHome();
    writeFileSync(path.join(home, "config.yaml"), "models: [unclosed", "utf8");
    expect(() => loadConfig({ paths: resolveYfPaths({ env: { YF_HOME: home } }) })).toThrowError(ConfigError);
    expect(() => loadConfig({ paths: resolveYfPaths({ env: { YF_HOME: home } }) })).toThrow(/config\.yaml.*YAML/);
  });

  it("rejects unknown keys and wrong types with readable field paths", () => {
    const home = tempHome();
    const configFile = path.join(home, "config.yaml");
    writeFileSync(configFile, "models:\n  driver: ok\n  drive: typo\n", "utf8");
    expect(() => loadConfig({ paths: resolveYfPaths({ env: { YF_HOME: home } }) })).toThrow(/models: .*drive|Unrecognized key/i);

    writeFileSync(configFile, "limits:\n  maxSteps:\n    driver: 0\n", "utf8");
    expect(() => loadConfig({ paths: resolveYfPaths({ env: { YF_HOME: home } }) })).toThrow(/limits\.maxSteps\.driver/);
    writeFileSync(configFile, "retry:\n  maxAutoRetries: -1\n", "utf8");
    expect(() => loadConfig({ paths: resolveYfPaths({ env: { YF_HOME: home } }) })).toThrow(/retry\.maxAutoRetries/);
  });
});

describe("resolveApiKey", () => {
  it("prefers the environment variable over the config file value", () => {
    const config = defaultConfig();
    config.provider["openai-compatible"].apiKey = "from-file";
    expect(resolveApiKey(config, { OPENCODE_API_KEY: "from-env" })).toBe("from-env");
  });

  it("falls back to apiKey in config and honors a custom apiKeyEnv name", () => {
    const config = defaultConfig();
    config.provider["openai-compatible"].apiKey = "from-file";
    expect(resolveApiKey(config, {})).toBe("from-file");

    config.provider["openai-compatible"].apiKeyEnv = "MY_GATEWAY_KEY";
    expect(resolveApiKey(config, { MY_GATEWAY_KEY: "custom" })).toBe("custom");
  });

  it("throws a readable ConfigError with exit code 2 when no key is present", () => {
    const config = defaultConfig();
    try {
      resolveApiKey(config, {});
      expect.unreachable("expected resolveApiKey to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const configError = error as ConfigError;
      expect(configError.exitCode).toBe(2);
      expect(configError.message).toContain("OPENCODE_API_KEY");
      expect(configError.hint).toContain(DEFAULT_BASE_URL);
      expect(configError.hint).toContain("apiKey");
    }
  });
});

describe("loadConfig from disk with environment", () => {
  it("creates the home directory only when needed and reads via explicit paths", () => {
    const home = tempHome();
    mkdirSync(path.join(home, "nested"), { recursive: true });
    const config = loadConfig({ paths: resolveYfPaths({ env: { YF_HOME: home }, homeDir: home }) });
    expect(config.version).toBe(1);
  });
});
