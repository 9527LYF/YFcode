import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface YfPaths {
  /** Root data directory, default `~/.yf`; overridable with `YF_HOME` (used by tests). */
  home: string;
  configFile: string;
  dbFile: string;
  sessionsDir: string;
  artifactsDir: string;
  worktreesDir: string;
  setupCacheDir: string;
  gatesDir: string;
  agentSessionsDir: string;
}

export interface ResolveYfPathsOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export function resolveYfPaths(options: ResolveYfPathsOptions = {}): YfPaths {
  const env = options.env ?? process.env;
  const baseHome = options.homeDir ?? homedir();
  const override = env.YF_HOME?.trim();
  const home = override && override.length > 0 ? path.resolve(override) : path.join(baseHome, ".yf");
  return {
    home,
    configFile: path.join(home, "config.yaml"),
    dbFile: path.join(home, "yf.db"),
    sessionsDir: path.join(home, "sessions"),
    artifactsDir: path.join(home, "artifacts"),
    worktreesDir: path.join(home, "worktrees"),
    setupCacheDir: path.join(home, "setup-cache"),
    gatesDir: path.join(home, "gates"),
    agentSessionsDir: path.join(home, "agent-sessions"),
  };
}

/** Creates the directories YFcode writes to. Idempotent. */
export function ensureYfDirs(paths: YfPaths): void {
  for (const dir of [
    paths.home,
    paths.sessionsDir,
    paths.artifactsDir,
    paths.worktreesDir,
    paths.setupCacheDir,
    paths.gatesDir,
    paths.agentSessionsDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
}
