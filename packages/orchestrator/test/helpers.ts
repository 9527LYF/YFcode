import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PlanDraft, TaskContract } from "@yfcode/contracts";
import {
  defaultConfig,
  ensureYfDirs,
  loadProjectConfig,
  Redactor,
  resolveYfPaths,
  type ProjectConfig,
  type YfConfig,
  type YfPaths,
} from "@yfcode/core";
import type { Approver, ChatRequest, ModelGateway, ModelStreamEvent } from "@yfcode/engine";
import type {
  ConvoyCallbacks,
  PlanApprovalInput,
  ResultDecision,
  ResultDecisionInput,
  RunConvoyOptions,
  WorkerOutcome,
  WorkerRunner,
  TestAuthorRunner,
} from "../src/index.js";
import { runConvoy, type ConvoyResult } from "../src/index.js";

export class ScriptedGateway implements ModelGateway {
  readonly provider = "fake";
  readonly requests: ChatRequest[] = [];
  readonly #script: ModelStreamEvent[][];

  constructor(script: ModelStreamEvent[][]) {
    this.#script = [...script];
  }

  get remaining(): number {
    return this.#script.length;
  }

  async *stream(request: ChatRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    const next = this.#script.shift();
    if (next === undefined) throw new Error("ScriptedGateway: no more scripted responses");
    for (const event of next) yield event;
  }
}

export function textEvents(text: string): ModelStreamEvent[] {
  return [
    { type: "text-delta", text },
    { type: "usage", inputTokens: 10, outputTokens: 4 },
    { type: "finish", reason: "stop" },
  ];
}

export function toolCallEvents(id: string, name: string, args: unknown): ModelStreamEvent[] {
  return [
    { type: "tool-call", id, name, arguments: args },
    { type: "usage", inputTokens: 12, outputTokens: 5 },
    { type: "finish", reason: "tool-calls" },
  ];
}

export interface ConvoyRepoFixture {
  base: string;
  repo: string;
  paths: YfPaths;
  config: YfConfig;
  projectConfig: ProjectConfig;
  redactor: Redactor;
  cleanup: () => void;
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", ["-c", "user.name=tester", "-c", "user.email=tester@example.com", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
}

/** Temp git repo with a deliberately failing test (calc.add is wrong) and .yf/project.yaml. */
export function makeConvoyRepo(): ConvoyRepoFixture {
  const base = mkdtempSync(path.join(tmpdir(), "yf-convoy-"));
  const repo = path.join(base, "repo");
  const home = path.join(base, "home");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  mkdirSync(path.join(repo, "tests"), { recursive: true });
  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  mkdirSync(path.join(repo, ".yf"), { recursive: true });
  mkdirSync(home, { recursive: true });

  writeFileSync(path.join(repo, "src", "calc.js"), "exports.add = (a, b) => a - b;\n", "utf8");
  writeFileSync(
    path.join(repo, "tests", "calc.test.js"),
    [
      "const assert = require('node:assert');",
      "const { add } = require('../src/calc.js');",
      "assert.strictEqual(add(2, 3), 5, 'add(2,3) should be 5');",
      "console.log('calc tests passed');",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(repo, "scripts", "write-readme.js"),
    "require('node:fs').appendFileSync('README.md', '\\nextra line\\n');\n",
    "utf8",
  );
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "convoy-demo", scripts: { test: "node tests/calc.test.js" } }, null, 2) + "\n", "utf8");
  writeFileSync(path.join(repo, "README.md"), "# demo repo\n", "utf8");
  writeFileSync(
    path.join(repo, ".yf", "project.yaml"),
    [
      "version: 1",
      "name: convoy-demo",
      "commands:",
      "  test:",
      '    argv: ["node", "tests/calc.test.js"]',
      "    timeoutSec: 30",
      "  badcmd:",
      '    argv: ["yf-missing-executable-xyz"]',
      "verification:",
      '  commands: ["test"]',
      "protectedPaths:",
      '  - ".yf/**"',
      '  - "package.json"',
      "",
    ].join("\n"),
    "utf8",
  );
  git(repo, ["init", "-b", "main"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "init failing calc test"]);

  const paths = resolveYfPaths({ env: { YF_HOME: home } });
  ensureYfDirs(paths);
  return {
    base,
    repo,
    paths,
    config: defaultConfig(),
    projectConfig: loadProjectConfig(repo),
    redactor: new Redactor().register("sk-canary-secret-123"),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

export function planDraft(overrides: Partial<PlanDraft["tasks"][number]> = {}): PlanDraft {
  return {
    summary: "修复 add 函数并让测试通过",
    tasks: [
      {
        taskId: "T1",
        title: "修复 add 函数",
        goal: "让 tests/calc.test.js 通过：add 应返回两数之和",
        taskType: "bugfix",
        brief: "把 src/calc.js 中的 add 改为正确相加，不要修改测试。",
        files: ["src/calc.js"],
        allowedPaths: ["src/**"],
        verificationCommands: ["test"],
        workerKind: "native",
        ...overrides,
      },
    ],
  };
}

export function fixCalcToolCall(id = "w1"): ModelStreamEvent[] {
  return toolCallEvents(id, "edit_file", {
    path: "src/calc.js",
    oldString: "exports.add = (a, b) => a - b;",
    newString: "exports.add = (a, b) => a + b;",
  });
}

export const planSubmitCall = (draft: PlanDraft, id = "d_plan"): ModelStreamEvent[] =>
  toolCallEvents(id, "plan_submit", draft);
export const dispatchCall = (taskId = "T1", feedback?: string, id = "d_dispatch"): ModelStreamEvent[] =>
  toolCallEvents(id, "task_dispatch", { taskId, ...(feedback !== undefined ? { feedback } : {}) });

export interface ConvoyHarnessLogs {
  planInputs: PlanApprovalInput[];
  resultInputs: ResultDecisionInput[];
  contracts: TaskContract[];
}

export interface RunHarnessOptions {
  driverScript: ModelStreamEvent[][];
  workerScript: ModelStreamEvent[][];
  planDecisions?: Array<{ approved: boolean; reason?: string }>;
  resultDecisions?: ResultDecision[];
  approver?: Approver;
  workerOverride?: "native" | "codex" | "claude" | "pi";
  extraWorkerRunners?: Partial<Record<"native" | "codex" | "claude" | "pi", WorkerRunner>>;
  codexCommand?: string;
  codexTimeoutSec?: number;
  claudeCommand?: string;
  claudeTimeoutSec?: number;
  piCommand?: string;
  piTimeoutSec?: number;
  retry?: YfConfig["retry"];
  budget?: { maxMinutes?: number };
  testAuthorRunner?: TestAuthorRunner;
  signal?: AbortSignal;
  goal?: string;
}

export interface ConvoyHarnessResult {
  result: ConvoyResult;
  driverGateway: ScriptedGateway;
  workerGateway: ScriptedGateway;
  logs: ConvoyHarnessLogs;
}

export async function runConvoyHarness(fixture: ConvoyRepoFixture, options: RunHarnessOptions): Promise<ConvoyHarnessResult> {
  const driverGateway = new ScriptedGateway(options.driverScript);
  const workerGateway = new ScriptedGateway(options.workerScript);
  const planDecisions = [...(options.planDecisions ?? [{ approved: true }])];
  const resultDecisions = [...(options.resultDecisions ?? [{ action: "abandon" }])];
  const logs: ConvoyHarnessLogs = { planInputs: [], resultInputs: [], contracts: [] };
  const callbacks: ConvoyCallbacks = {
    confirmPlan: async (input) => {
      logs.planInputs.push(input);
      logs.contracts.push(input.contract);
      return planDecisions.shift() ?? { approved: false, reason: "no more scripted plan decisions" };
    },
    decideResult: async (input) => {
      logs.resultInputs.push(input);
      return resultDecisions.shift() ?? { action: "save" };
    },
    askUser: async () => "（测试用户回答）",
  };
  const runOptions: RunConvoyOptions = {
    repoRoot: fixture.repo,
    goal: options.goal ?? "修复 add 函数，让测试通过",
    paths: fixture.paths,
    config: {
      ...fixture.config,
      limits: {
        ...fixture.config.limits,
        ...(options.codexTimeoutSec !== undefined ? { codexTimeoutSec: options.codexTimeoutSec } : {}),
        ...(options.claudeTimeoutSec !== undefined ? { claudeTimeoutSec: options.claudeTimeoutSec } : {}),
        ...(options.piTimeoutSec !== undefined ? { piTimeoutSec: options.piTimeoutSec } : {}),
      },
      ...(options.retry ? { retry: options.retry } : {}),
    },
    projectConfig: fixture.projectConfig,
    driverModel: "fake-driver",
    workerModel: "fake-worker",
    ...(options.workerOverride ? { workerOverride: options.workerOverride } : {}),
    gatewayFor: (role) => (role === "driver" ? driverGateway : workerGateway),
    ...(options.approver ? { approver: options.approver } : {}),
    redactor: fixture.redactor,
    callbacks,
    ...(options.codexCommand ? { codexCommand: options.codexCommand } : {}),
    ...(options.claudeCommand ? { claudeCommand: options.claudeCommand } : {}),
    ...(options.piCommand ? { piCommand: options.piCommand } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.extraWorkerRunners ? { extraWorkerRunners: options.extraWorkerRunners } : {}),
    ...(options.budget ? { budget: options.budget } : {}),
    ...(options.testAuthorRunner ? { testAuthorRunner: options.testAuthorRunner } : {}),
  };
  const result = await runConvoy(runOptions);
  return { result, driverGateway, workerGateway, logs };
}

export const fakeWorkerRunner = (outcome: WorkerOutcome): WorkerRunner => ({
  kind: "codex",
  run: async () => outcome,
});

const fakeCodexScript = fileURLToPath(new URL("../../../fixtures/codex/fake-codex.mjs", import.meta.url));
const fakeClaudeScript = fileURLToPath(new URL("../../../fixtures/claude/fake-claude.mjs", import.meta.url));
const fakePiScript = fileURLToPath(new URL("../../../fixtures/pi/fake-pi.mjs", import.meta.url));

/** Writes a fake `codex` wrapper (.cmd on Windows, executable shell script on POSIX) into `dir`. */
export function createFakeCodexCommand(dir: string): string {
  mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    const wrapper = path.join(dir, "fake-codex.cmd");
    writeFileSync(wrapper, `@echo off\r\nnode "${fakeCodexScript}" %*\r\n`, "utf8");
    return wrapper;
  }
  const wrapper = path.join(dir, "fake-codex");
  writeFileSync(wrapper, `#!/bin/sh\nexec node "${fakeCodexScript}" "$@"\n`, "utf8");
  chmodSync(wrapper, 0o755);
  return wrapper;
}

/** Writes a fake `claude` wrapper (.cmd on Windows, executable shell script on POSIX) into `dir`. */
export function createFakeClaudeCommand(dir: string): string {
  mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    const wrapper = path.join(dir, "fake-claude.cmd");
    writeFileSync(wrapper, `@echo off\r\nnode "${fakeClaudeScript}" %*\r\n`, "utf8");
    return wrapper;
  }
  const wrapper = path.join(dir, "fake-claude");
  writeFileSync(wrapper, `#!/bin/sh\nexec node "${fakeClaudeScript}" "$@"\n`, "utf8");
  chmodSync(wrapper, 0o755);
  return wrapper;
}

/** Writes a fake `pi` wrapper (.cmd on Windows, executable shell script on POSIX) into `dir`. */
export function createFakePiCommand(dir: string): string {
  mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    const wrapper = path.join(dir, "fake-pi.cmd");
    writeFileSync(wrapper, `@echo off\r\nnode "${fakePiScript}" %*\r\n`, "utf8");
    return wrapper;
  }
  const wrapper = path.join(dir, "fake-pi");
  writeFileSync(wrapper, `#!/bin/sh\nexec node "${fakePiScript}" "$@"\n`, "utf8");
  chmodSync(wrapper, 0o755);
  return wrapper;
}
