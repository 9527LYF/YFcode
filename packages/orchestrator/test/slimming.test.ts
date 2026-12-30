import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectConfig } from "@yfcode/core";
import { Ledger } from "@yfcode/core";
import { planTestSelection } from "../src/index.js";
import {
  dispatchCall,
  fixCalcToolCall,
  makeConvoyRepo,
  planDraft,
  planSubmitCall,
  runConvoyHarness,
  textEvents,
  type ConvoyRepoFixture,
} from "./helpers.js";

const fixtures: ConvoyRepoFixture[] = [];
const temps: string[] = [];
const savedPath = process.env.PATH;
const savedLog = process.env.FAKE_VITEST_LOG;
afterEach(() => {
  process.env.PATH = savedPath;
  if (savedLog === undefined) delete process.env.FAKE_VITEST_LOG;
  else process.env.FAKE_VITEST_LOG = savedLog;
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(overrides: Partial<NonNullable<ProjectConfig["verification"]["testSlimming"]>> = {}): ProjectConfig {
  return {
    version: 1,
    name: "demo",
    commands: { test: { argv: ["vitest"] } },
    verification: {
      commands: ["test"],
      testSlimming: { enabled: true, strategy: "auto", fullTestPolicy: "on-merge", ...overrides },
    },
    protectedPaths: [".yf/**"],
    riskPaths: [],
  };
}

describe("S2.5 test slimming + merge full-test gate", () => {
  it("plans Vitest/Jest/Go related commands and falls back to full for unsafe or unsupported changes", () => {
    const worktree = mkdtempSync(path.join(tmpdir(), "yf-slim-"));
    temps.push(worktree);
    writeFileSync(path.join(worktree, "package.json"), JSON.stringify({ devDependencies: { vitest: "^5.0.0" } }));
    const base = { changedFiles: ["src/a.ts"], projectConfig: project(), worktreePath: worktree };
    expect(planTestSelection({ ...base, commandName: "test", commandArgv: ["vitest"] })).toMatchObject({
      mode: "related",
      argv: ["vitest", "related", "src/a.ts", "--run"],
    });
    expect(planTestSelection({ ...base, commandName: "test", commandArgv: ["pnpm", "test"] }).argv).toEqual([
      "pnpm",
      "exec",
      "vitest",
      "related",
      "src/a.ts",
      "--run",
    ]);
    expect(planTestSelection({ ...base, commandName: "test", commandArgv: ["mocha"] })).toMatchObject({
      mode: "full",
      reason: expect.stringContaining("unsupported"),
    });
    writeFileSync(path.join(worktree, "package.json"), JSON.stringify({ devDependencies: { jest: "^30.0.0" } }));
    expect(planTestSelection({ ...base, commandName: "test", commandArgv: ["jest"] }).argv).toEqual([
      "jest",
      "--findRelatedTests",
      "src/a.ts",
    ]);
    expect(
      planTestSelection({
        ...base,
        changedFiles: ["pkg/a.go"],
        commandName: "test",
        commandArgv: ["go", "test", "./..."],
      }).argv,
    ).toEqual(["go", "test", "./pkg/..."]);
    // All fallback conditions.
    expect(
      planTestSelection({ ...base, commandName: "test", commandArgv: ["vitest"], projectConfig: project({ enabled: false }) }).mode,
    ).toBe("full");
    expect(
      planTestSelection({ ...base, commandName: "test", commandArgv: ["vitest"], projectConfig: project({ fullTestPolicy: "always" }) }).mode,
    ).toBe("full");
    expect(planTestSelection({ ...base, changedFiles: ["src/a.test.ts"], commandName: "test", commandArgv: ["vitest"] }).mode).toBe("full");
    expect(planTestSelection({ ...base, changedFiles: ["pnpm-lock.yaml"], commandName: "test", commandArgv: ["vitest"] }).mode).toBe("full");
    expect(
      planTestSelection({
        ...base,
        changedFiles: Array.from({ length: 21 }, (_, index) => `src/f${index}.ts`),
        commandName: "test",
        commandArgv: ["vitest"],
      }).mode,
    ).toBe("full");
    expect(planTestSelection({ ...base, changedFiles: [], commandName: "test", commandArgv: ["vitest"] }).mode).toBe("full");
  });

  it("records related testSelection in evidence and blocks interactive merge when the on-merge full test fails", async () => {
    const fixture = makeConvoyRepo();
    fixtures.push(fixture);
    const binDir = path.join(fixture.base, "bin");
    mkdirSync(binDir, { recursive: true });
    const script = path.join(binDir, "fake-vitest.mjs");
    const logFile = path.join(fixture.base, "vitest-calls.log");
    writeFileSync(
      script,
      [
        "import { appendFileSync } from 'node:fs';",
        `appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
        "if (process.argv.length <= 2) process.exit(1);",
        "console.log('fake vitest ok');",
        "",
      ].join("\n"),
      "utf8",
    );
    if (process.platform === "win32") {
      writeFileSync(path.join(binDir, "vitest.cmd"), `@echo off\r\nnode "${script}" %*\r\n`, "utf8");
    } else {
      const wrapper = path.join(binDir, "vitest");
      writeFileSync(wrapper, `#!/bin/sh\nexec node "${script}" "$@"\n`, "utf8");
      chmodSync(wrapper, 0o755);
    }
    process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;
    process.env.FAKE_VITEST_LOG = logFile;
    fixture.projectConfig = {
      ...fixture.projectConfig,
      commands: { ...fixture.projectConfig.commands, test: { argv: ["vitest"], timeoutSec: 30 } },
      verification: {
        commands: ["test"],
        testSlimming: { enabled: true, strategy: "auto", fullTestPolicy: "on-merge" },
      },
    };
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("执行了子集验证。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      resultDecisions: [{ action: "merge" }],
    });
    expect(logs.resultInputs[0]!.verdict).toBe("verified");
    expect(result.evidence?.verification.testSelection).toMatchObject({ mode: "related", selectedFiles: ["src/calc.js"] });
    expect(logs.resultInputs[0]!.evidence.verification.commands[0]!.argv).toEqual([
      "vitest",
      "related",
      "src/calc.js",
      "--run",
    ]);
    expect(result.exitCode).toBe(1);
    const calls = readFileSync(logFile, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line) as string[]);
    expect(calls[0]).toEqual(["related", "src/calc.js", "--run"]);
    expect(calls[1]).toEqual([]);
    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const events = ledger.listEvents({ runId: result.runId });
      const failed = events.filter((event) => event.type === "merge.failed");
      expect(failed).toHaveLength(1);
      expect(failed[0]!.payload).toMatchObject({ reason: "full_test_failed" });
      expect(events.some((event) => event.type === "merge.completed")).toBe(false);
    } finally {
      ledger.close();
    }
  });
});
