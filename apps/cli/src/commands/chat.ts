import { statSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { render } from "ink";
import {
  ensureYfDirs,
  loadConfig,
  Redactor,
  resolveApiKey,
  resolveYfPaths,
  RuntimeError,
  UsageError,
  type YfPaths,
} from "@yfcode/core";
import { createOpenAiCompatibleGateway, type ModelGateway } from "@yfcode/engine";
import {
  AgentShellSession,
  listAgentSessions,
  readAgentSession,
  type PersistedAgentSession,
} from "@yfcode/orchestrator";
import { AgentShellApp } from "../tui/AgentShellApp.js";
import { runRunsList, runRunsShow } from "./runs.js";
import { runTodoList } from "./todo.js";
import { runInboxList, runInboxShow } from "./inbox.js";
import { runAttestCreate } from "./attest.js";
import { runConvoyCommand } from "./run.js";
import { runSolo } from "./solo.js";

export interface ChatCommandOptions {
  cwd: string;
  goal?: string;
  continue?: boolean;
  resume?: string;
  model?: string;
  env?: NodeJS.ProcessEnv;
  paths?: YfPaths;
  isTTY?: boolean;
  gateway?: ModelGateway;
  write?: (chunk: string) => void;
  printError?: (line: string) => void;
  /** Test hook: skip Ink render and run against an injected session. */
  sessionFactory?: (options: { cwd: string; paths: YfPaths; config: ReturnType<typeof loadConfig>; gateway: ModelGateway; model?: string; resume?: PersistedAgentSession; redactor: Redactor }) => AgentShellSession;
}

export interface ChatCommandResult {
  exitCode: number;
  sessionId?: string;
}

function inspectHandler(options: { cwd: string; env: NodeJS.ProcessEnv; paths: YfPaths }) {
  return async (input: string): Promise<string | null> => {
    const tokens = input.trim().split(/\s+/);
    const command = tokens[0];
    const collect = (fn: (write: (chunk: string) => void) => number): string => {
      let text = "";
      fn((chunk) => {
        text += chunk;
      });
      return text.trimEnd();
    };
    switch (command) {
      case "/runs": {
        if (tokens[1]) {
          const verbose = tokens.includes("-v") || tokens.includes("--verbose");
          return collect((write) =>
            runRunsShow(tokens[1]!, { cwd: options.cwd, env: options.env, paths: options.paths, write, verbose }),
          );
        }
        return collect((write) => runRunsList({ cwd: options.cwd, env: options.env, paths: options.paths, write }));
      }
      case "/todo":
        return collect((write) => runTodoList({ cwd: options.cwd, env: options.env, paths: options.paths, write }));
      case "/inbox": {
        if (tokens[1]) {
          return collect((write) => runInboxShow(tokens[1]!, { cwd: options.cwd, env: options.env, paths: options.paths, write }));
        }
        return collect((write) => runInboxList({ cwd: options.cwd, env: options.env, paths: options.paths, write }));
      }
      case "/attest": {
        const attemptId = tokens.slice(1).find((token) => !token.startsWith("-"));
        if (!attemptId) throw new UsageError("用法：/attest <attemptId> [--json]");
        const json = tokens.includes("--json");
        return collect((write) =>
          runAttestCreate(attemptId, { cwd: options.cwd, env: options.env, paths: options.paths, write, json }),
        );
      }
      default:
        return null;
    }
  };
}

/** `yf chat [goal...]` / no-arg `yf`: interactive Agent Shell (Ink TUI). */
export async function runChatCommand(options: ChatCommandOptions): Promise<ChatCommandResult> {
  const cwd = path.resolve(options.cwd);
  let stat;
  try {
    stat = statSync(cwd);
  } catch {
    throw new RuntimeError(`目录不存在: ${cwd}`);
  }
  if (!stat.isDirectory()) throw new RuntimeError(`不是目录: ${cwd}`);
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const goal = options.goal?.trim();

  if (!isTTY) {
    if (!goal) {
      throw new UsageError("交互式 Agent Shell 需要 TTY。非交互请使用：yf solo \"<目标>\" 或 yf run \"<目标>\"。");
    }
    const result = await runSolo({
      cwd,
      goal,
      ...(options.model ? { model: options.model } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.paths ? { paths: options.paths } : {}),
      ...(options.write ? { write: options.write } : {}),
      ...(options.printError ? { printError: options.printError } : {}),
      ...(options.gateway ? { gateway: options.gateway } : {}),
    });
    return { exitCode: result.exitCode, ...(result.sessionId ? { sessionId: result.sessionId } : {}) };
  }

  const config = loadConfig({ paths, env });
  const apiKey = resolveApiKey(config, env);
  const redactor = new Redactor().register(apiKey);
  ensureYfDirs(paths);
  const gateway =
    options.gateway ??
    createOpenAiCompatibleGateway({
      baseUrl: config.provider["openai-compatible"].baseUrl,
      apiKey,
    });

  let resume: PersistedAgentSession | undefined;
  if (options.resume) {
    if (options.resume === "last") {
      resume = listAgentSessions(paths, cwd)[0];
    } else {
      resume = readAgentSession(paths, options.resume);
    }
    if (!resume) throw new RuntimeError(`未找到可恢复的会话: ${options.resume}`);
  } else if (options.continue) {
    resume = listAgentSessions(paths, cwd)[0];
  }

  const session =
    options.sessionFactory?.({
      cwd,
      paths,
      config,
      gateway,
      ...(options.model ? { model: options.model } : {}),
      ...(resume ? { resume } : {}),
      redactor,
    }) ??
    new AgentShellSession({
      cwd,
      paths,
      config,
      gateway,
      ...(options.model ? { model: options.model } : {}),
      ...(resume ? { resume } : {}),
      redactor,
    });

  const historyFile = path.join(paths.home, "history");
  let pendingConvoyGoal: string | undefined;
  const app = createElement(AgentShellApp, {
    session,
    ...(goal && goal.length > 0 ? { initialGoal: goal } : {}),
    historyFile,
    runInspection: inspectHandler({ cwd, env, paths }),
    onRunConvoy: (goal: string) => {
      pendingConvoyGoal = goal;
    },
  });
  const instance = render(app, { exitOnCtrlC: false });
  await instance.waitUntilExit();
  session.save();
  if (pendingConvoyGoal) {
    const convoy = await runConvoyCommand({
      cwd,
      goal: pendingConvoyGoal,
      ...(options.model ? { model: options.model } : {}),
      env,
      paths,
      ...(options.write ? { write: options.write } : {}),
      ...(options.printError ? { printError: options.printError } : {}),
    });
    return { exitCode: convoy.exitCode, sessionId: session.state.sessionId };
  }
  return { exitCode: 0, sessionId: session.state.sessionId };
}
