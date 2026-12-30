import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, SessionLog, Redactor, resolveYfPaths, savePolicyConfig } from "@yfcode/core";
import type { ChatRequest, ModelGateway, ModelStreamEvent } from "@yfcode/engine";
import { runSolo } from "../src/commands/solo.js";
import type { LinePrompter } from "../src/terminal.js";

const cliPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

type Scripted =
  | ModelStreamEvent[]
  | ((request: ChatRequest) => AsyncIterable<ModelStreamEvent>);

class FakeGateway implements ModelGateway {
  readonly provider = "fake";
  readonly requests: ChatRequest[] = [];
  readonly #script: Scripted[];
  constructor(script: Scripted[]) {
    this.#script = [...script];
  }
  async *stream(request: ChatRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    const next = this.#script.shift();
    if (next === undefined) throw new Error("FakeGateway: no more scripted responses");
    if (typeof next === "function") {
      yield* next(request);
      return;
    }
    for (const event of next) yield event;
  }
}

const text = (value: string): ModelStreamEvent[] => [
  { type: "text-delta", text: value },
  { type: "usage", inputTokens: 5, outputTokens: 2 },
  { type: "finish", reason: "stop" },
];
const call = (id: string, name: string, args: unknown): ModelStreamEvent[] => [
  { type: "tool-call", id, name, arguments: args },
  { type: "finish", reason: "tool-calls" },
];

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRepo(): { repo: string; home: string; env: NodeJS.ProcessEnv } {
  const repo = tempDir("yf-solo-repo-");
  const home = tempDir("yf-solo-home-");
  spawnSync("git", ["init", "-b", "main"], { cwd: repo, encoding: "utf8", windowsHide: true });
  spawnSync("git", ["config", "user.name", "tester"], { cwd: repo });
  spawnSync("git", ["config", "user.email", "tester@example.com"], { cwd: repo });
  writeFileSync(path.join(repo, "a.txt"), "hello\n", "utf8");
  spawnSync("git", ["add", "a.txt"], { cwd: repo });
  spawnSync("git", ["commit", "-m", "init"], { cwd: repo, windowsHide: true });
  return { repo, home, env: { YF_HOME: home, OPENCODE_API_KEY: "sk-canary-secret-123" } };
}

function outputCollector(): { text: string; write: (chunk: string) => void; errors: string[]; printError: (line: string) => void } {
  let text = "";
  const errors: string[] = [];
  return {
    get text() {
      return text;
    },
    write: (chunk: string) => {
      text += chunk;
    },
    errors,
    printError: (line: string) => {
      errors.push(line);
    },
  };
}

describe("yf solo", () => {
  it("edits a file in place, streams a final answer, prints a diff summary and persists the session log", async () => {
    const { repo, home, env } = makeRepo();
    const gateway = new FakeGateway([
      call("c1", "read_file", { path: "a.txt" }),
      call("c2", "edit_file", { path: "a.txt", oldString: "hello", newString: "hello world" }),
      text("已把 a.txt 改成 hello world。"),
    ]);
    const out = outputCollector();
    const result = await runSolo({ cwd: repo, goal: "把 a.txt 里的 hello 改成 hello world", env, gateway, write: out.write, printError: out.printError });

    expect(result.exitCode).toBe(0);
    expect(result.turns).toHaveLength(1);
    expect(result.turns[0]).toMatchObject({ status: "completed", steps: 3, usage: { inputTokens: 5, outputTokens: 2 } });
    expect(readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("hello world\n");
    expect(out.text).toContain("YFcode Solo · 模型 deepseek-v4.1-flash");
    expect(out.text).toContain("⚙ read_file a.txt");
    expect(out.text).toContain("⚙ edit_file a.txt");
    expect(out.text).toContain("已把 a.txt 改成 hello world。");
    expect(out.text).toContain("改动统计");
    expect(out.text).toContain("a.txt");
    expect(gateway.requests).toHaveLength(3);
    expect(gateway.requests[0]?.model).toBe("deepseek-v4.1-flash");
    expect(gateway.requests[0]?.messages[0]?.role).toBe("system");
    expect(gateway.requests[0]?.tools.map((tool) => tool.name)).toContain("bash");

    const paths = resolveYfPaths({ env });
    const sessionFiles = readdirSync(paths.sessionsDir);
    expect(sessionFiles).toEqual([`${result.sessionId}.jsonl`]);
    const log = new SessionLog(path.join(paths.sessionsDir, `${result.sessionId}.jsonl`), result.sessionId!, new Redactor().register("sk-canary-secret-123"));
    const entries = log.readAll();
    expect(entries[0]?.type).toBe("session.started");
    expect(entries.some((entry) => entry.type === "tool.called")).toBe(true);
    expect(entries.at(-1)?.type).toBe("turn.completed");
    expect(readFileSync(path.join(paths.sessionsDir, `${result.sessionId}.jsonl`), "utf8")).not.toContain("sk-canary-secret-123");
    expect(existsSync(path.join(home, "artifacts"))).toBe(true);
  });

  it("asks the approver before running shell commands and reuses allow_session for the same command class", async () => {
    const { repo, env } = makeRepo();
    writeFileSync(path.join(repo, "touch.js"), "require('fs').writeFileSync('made.txt', String(Date.now()));\n");
    const asked: Array<{ command?: string; cacheKey?: string; danger: boolean }> = [];
    const gateway = new FakeGateway([
      call("c1", "bash", { command: "node touch.js" }),
      call("c2", "bash", { command: "node touch.js" }),
      text("完成。"),
    ]);
    const out = outputCollector();
    const result = await runSolo({
      cwd: repo,
      goal: "运行脚本两次",
      env,
      gateway,
      write: out.write,
      printError: out.printError,
      approver: async (request) => {
        asked.push({ ...(request.command ? { command: request.command } : {}), ...(request.cacheKey ? { cacheKey: request.cacheKey } : {}), danger: request.danger });
        return "allow_session";
      },
    });
    expect(result.exitCode).toBe(0);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toEqual({ command: "node touch.js", cacheKey: "node touch.js", danger: false });
    expect(existsSync(path.join(repo, "made.txt"))).toBe(true);
    expect(out.text).toContain("✓ bash");
  });

  it("respects a denied command and lets the model continue", async () => {
    const { repo, env } = makeRepo();
    writeFileSync(path.join(repo, "touch.js"), "require('fs').writeFileSync('never.txt', 'x');\n");
    const gateway = new FakeGateway([call("c1", "bash", { command: "node touch.js" }), text("命令被拒绝，我改为不执行。")]);
    const out = outputCollector();
    const result = await runSolo({
      cwd: repo,
      goal: "运行脚本",
      env,
      gateway,
      write: out.write,
      printError: out.printError,
      approver: async () => "deny",
    });
    expect(result.turns[0]?.status).toBe("completed");
    expect(existsSync(path.join(repo, "never.txt"))).toBe(false);
    expect(out.text).toContain("⊘ bash");
  });

  it("fails closed for shell commands when no approver and no TTY are available", async () => {
    const { repo, env } = makeRepo();
    writeFileSync(path.join(repo, "touch.js"), "require('fs').writeFileSync('never2.txt', 'x');\n");
    const gateway = new FakeGateway([call("c1", "bash", { command: "node touch.js" }), text("好的。")]);
    const out = outputCollector();
    const result = await runSolo({ cwd: repo, goal: "运行脚本", env, gateway, write: out.write, printError: out.printError, isTTY: false });
    expect(result.exitCode).toBe(0);
    expect(existsSync(path.join(repo, "never2.txt"))).toBe(false);
    expect(out.text).toContain("非交互环境无法确认，已拒绝");
  });

  it("throws a readable ConfigError when no API key is configured", async () => {
    const { repo } = makeRepo();
    const home = tempDir("yf-solo-nokey-");
    await expect(runSolo({ cwd: repo, goal: "你好", env: { YF_HOME: home }, isTTY: false })).rejects.toBeInstanceOf(
      ConfigError,
    );
  });

  it("supports a multi-turn REPL with /new and /exit", async () => {
    const { repo, home, env } = makeRepo();
    const lines = ["第一轮", "/new", "第二轮", "/exit"];
    const prompts: string[] = [];
    const prompter: LinePrompter = {
      question: async (prompt: string) => {
        prompts.push(prompt);
        return lines.shift() ?? null;
      },
      close: () => {},
    };
    const gateway = new FakeGateway([text("回答一"), text("回答二")]);
    const out = outputCollector();
    const result = await runSolo({
      cwd: repo,
      env,
      gateway,
      prompter,
      approver: async () => "deny",
      write: out.write,
      printError: out.printError,
    });
    expect(result.exitCode).toBe(0);
    expect(result.turns.map((turn) => turn.text)).toEqual(["回答一", "回答二"]);
    expect(out.text).toContain("回答一");
    expect(out.text).toContain("已开始新会话");
    expect(prompts.filter((prompt) => prompt.includes("你>"))).toHaveLength(4);
    expect(readdirSync(path.join(home, "sessions"))).toHaveLength(2);
  });

  it("notes when the working directory is not a git repository", async () => {
    const repo = tempDir("yf-solo-nogit-");
    const home = tempDir("yf-solo-nogit-home-");
    writeFileSync(path.join(repo, "a.txt"), "hello\n");
    const gateway = new FakeGateway([text("不需要修改。")]);
    const out = outputCollector();
    const result = await runSolo({
      cwd: repo,
      goal: "看看",
      env: { YF_HOME: home, OPENCODE_API_KEY: "sk-canary-secret-123" },
      gateway,
      write: out.write,
      printError: out.printError,
    });
    expect(result.exitCode).toBe(0);
    expect(out.text).toContain("未生成 diff 统计");
  });

  it("loads .yf/policy.yaml in a new solo session and auto-allows whitelisted command classes", async () => {
    const { repo, env } = makeRepo();
    mkdirSync(path.join(repo, "scripts"), { recursive: true });
    writeFileSync(path.join(repo, "scripts", "noop.js"), "console.log('noop');\n", "utf8");
    savePolicyConfig(repo, { version: 1, approvals: { commands: ["node scripts/noop.js"] } });
    const gateway = new FakeGateway([
      call("c1", "bash", { command: "node scripts/noop.js" }),
      text("命令已执行。"),
    ]);
    let approvals = 0;
    const out = outputCollector();
    const result = await runSolo({
      cwd: repo,
      goal: "运行白名单命令",
      env,
      gateway,
      approver: async () => {
        approvals += 1;
        return "deny";
      },
      write: out.write,
      printError: out.printError,
    });
    expect(result.exitCode).toBe(0);
    expect(approvals).toBe(0);
    expect(out.text).toContain("命令已执行");
  });

  it("prints a readable missing-key error and exits with code 2 via the CLI", () => {
    const { repo } = makeRepo();
    const home = tempDir("yf-solo-cli-nokey-");
    const env: NodeJS.ProcessEnv = { ...process.env, YF_HOME: home };
    delete env.OPENCODE_API_KEY;
    const result = spawnSync(process.execPath, ["--import", "tsx", cliPath, "--cwd", repo, "solo", "你好"], {
      cwd: repoRoot,
      encoding: "utf8",
      env,
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("错误：");
    expect(result.stderr).toContain("OPENCODE_API_KEY");
  });
});
