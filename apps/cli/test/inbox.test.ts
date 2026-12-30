import { afterEach, describe, expect, it } from "vitest";
import { UsageError } from "@yfcode/core";
import { runInboxList, runInboxShow, runInboxStart } from "../src/commands/inbox.js";
import { runTodoAdd, runTodoList, runTodoRemove } from "../src/commands/todo.js";
import {
  ScriptedGateway,
  dispatchCall,
  fixCalcToolCall,
  makeConvoyRepo,
  planDraft,
  planSubmitCall,
  textEvents,
  type ConvoyRepoFixture,
} from "../../../packages/orchestrator/test/helpers.js";

const fixtures: ConvoyRepoFixture[] = [];
function repo(): ConvoyRepoFixture {
  const fixture = makeConvoyRepo();
  fixtures.push(fixture);
  return fixture;
}
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function collector(): { text: string; write: (chunk: string) => void } {
  let text = "";
  return {
    get text() {
      return text;
    },
    write: (chunk: string) => {
      text += chunk;
    },
  };
}

function envFor(fixture: ConvoyRepoFixture): NodeJS.ProcessEnv {
  return { YF_HOME: fixture.paths.home, OPENCODE_API_KEY: "sk-canary-secret-123" };
}

describe("yf todo / yf inbox (CLI layer)", () => {
  it("adds, lists and removes queued todo items", () => {
    const fixture = repo();
    const out = collector();
    expect(
      runTodoAdd("修复登录测试", {
        cwd: fixture.repo,
        env: envFor(fixture),
        paths: fixture.paths,
        pathHints: "src/auth/**, tests/auth/**",
        write: out.write,
      }),
    ).toBe(0);
    const first = out.text.match(/已加入收件箱：(inbox_[0-9a-f]+)/)?.[1];
    expect(first).toMatch(/^inbox_/);

    const out2 = collector();
    expect(
      runTodoAdd("补充文档", {
        cwd: fixture.repo,
        env: envFor(fixture),
        paths: fixture.paths,
        type: "docs",
        dependsOn: [first!],
        write: out2.write,
      }),
    ).toBe(0);
    const second = out2.text.match(/已加入收件箱：(inbox_[0-9a-f]+)/)?.[1];
    expect(second).toMatch(/^inbox_/);
    expect(() =>
      runTodoAdd("坏类型", { cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, type: "nope", write: () => {} }),
    ).toThrow(UsageError);
    expect(() =>
      runTodoAdd("坏依赖", {
        cwd: fixture.repo,
        env: envFor(fixture),
        paths: fixture.paths,
        dependsOn: ["inbox_doesnotexist"],
        write: () => {},
      }),
    ).toThrow(UsageError);

    const list = collector();
    expect(runTodoList({ cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: list.write })).toBe(0);
    expect(list.text).toContain(first!);
    expect(list.text).toContain("queued");
    expect(list.text).toContain("docs");
    expect(list.text).toContain(first!);
    expect(list.text).toMatch(/queued\s+-\s+/);

    const remove = collector();
    expect(runTodoRemove(second!, { cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: remove.write })).toBe(0);
    expect(remove.text).toContain(second!);
    const listAfter = collector();
    runTodoList({ cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: listAfter.write });
    expect(listAfter.text).not.toContain(second!);
  });

  it("starts an unattended batch, prints BatchReport, merges verified items, skips over-ceiling needs_you items, and supports inbox list/show + todo list states", async () => {
    const fixture = repo();
    const addA = collector();
    runTodoAdd("修复 add 函数，让测试通过", {
      cwd: fixture.repo,
      env: envFor(fixture),
      paths: fixture.paths,
      pathHints: "src/**",
      write: addA.write,
    });
    const addB = collector();
    runTodoAdd("修改受保护的 package.json", {
      cwd: fixture.repo,
      env: envFor(fixture),
      paths: fixture.paths,
      pathHints: "package.json",
      write: addB.write,
    });

    const draftA = planDraft({ taskId: "TA", allowedPaths: ["src/**"] });
    const draftB = planDraft({
      taskId: "TB",
      allowedPaths: ["src/**", "package.json"],
      permissions: { allowProtectedPaths: ["package.json"], network: "off", allowedCommands: [] },
    });
    const driver = new ScriptedGateway([
      planSubmitCall(draftA, "da_plan"),
      dispatchCall("TA", undefined, "da_dispatch"),
      textEvents("A 完成。"),
      planSubmitCall(draftB, "db_plan"),
    ]);
    const worker = new ScriptedGateway([fixCalcToolCall("wa"), textEvents("A 完成。")]);
    const out = collector();
    const result = await runInboxStart({
      cwd: fixture.repo,
      env: envFor(fixture),
      paths: fixture.paths,
      gatewayFor: (role) => (role === "driver" ? driver : worker),
      observerFor: () => undefined,
      write: out.write,
      budgetMinutes: 10,
      maxCostUsd: 2,
      concurrency: 1,
      allowNetwork: false,
    });
    expect(result.exitCode).toBe(0);
    expect(out.text).toContain(`Batch ${result.batchId}`);
    expect(out.text).toContain("merged=1 needs_you=1 blocked=0 failed=0 queued=0");
    expect(out.text).toContain("集成测试: passed");
    expect(out.text).toContain("受保护路径 package.json");
    expect(out.text).toContain("订阅制费用 unknown");
    expect(result.report.items.map((item) => item.state)).toEqual(["merged", "needs_you"]);

    const list = collector();
    expect(runInboxList({ cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: list.write })).toBe(0);
    expect(list.text).toContain(result.batchId);
    expect(list.text).toContain("settled");
    expect(list.text).toContain("merged=1 needs_you=1");

    const show = collector();
    expect(runInboxShow(result.batchId, { cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: show.write })).toBe(0);
    expect(show.text).toContain("Batch");
    expect(show.text).toContain("needs_you");
    expect(show.text).toContain("merged");

    const todo = collector();
    runTodoList({ cwd: fixture.repo, env: envFor(fixture), paths: fixture.paths, write: todo.write });
    expect(todo.text).toContain("merged");
    expect(todo.text).toContain("needs_you");
    expect(todo.text).toContain("受保护路径 package.json");
  });
});
