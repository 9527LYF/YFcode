import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Ledger } from "@yfcode/core";
import type { WorkerRunner } from "../src/index.js";
import {
  dispatchCall,
  makeConvoyRepo,
  planDraft,
  planSubmitCall,
  runConvoyHarness,
  textEvents,
  type ConvoyRepoFixture,
} from "./helpers.js";

const fixtures: ConvoyRepoFixture[] = [];
function repo(): ConvoyRepoFixture {
  const fixture = makeConvoyRepo();
  fixtures.push(fixture);
  return fixture;
}
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function walkFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

describe("M6 hardening regressions", () => {
  it("security: canary in goal and model messages is redacted from ledger/artifacts/session logs", async () => {
    const fixture = repo();
    const canary = "sk-canary-secret-123";
    const { result } = await runConvoyHarness(fixture, {
      goal: `修复 add 函数（调试密钥 ${canary} 不应被记录）`,
      driverScript: [
        planSubmitCall(planDraft()),
        dispatchCall(),
        textEvents(`已修复，回显 Bearer ${canary} 结束。`),
      ],
      workerScript: [
        [
          {
            type: "tool-call",
            id: "w1",
            name: "edit_file",
            arguments: {
              path: "src/calc.js",
              oldString: "exports.add = (a, b) => a - b;",
              newString: "exports.add = (a, b) => a + b;",
            },
          },
          { type: "usage", inputTokens: 10, outputTokens: 5 },
          { type: "finish", reason: "tool-calls" },
        ],
        [{ type: "text-delta", text: `已修复。Worker 日志回显 ${canary}` }, { type: "finish", reason: "stop" }],
      ],
      resultDecisions: [{ action: "merge" }],
    });
    expect(result.evidence?.verdict).toBe("verified");
    const files = walkFiles(fixture.paths.home);
    expect(files.length).toBeGreaterThan(3);
    for (const file of files) {
      const content = readFileSync(file).toString("latin1");
      expect(content.includes(canary), `canary leaked into ${file}`).toBe(false);
    }
    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const events = ledger.listEvents({ runId: result.runId });
      expect(JSON.stringify(events)).not.toContain(canary);
      expect(JSON.stringify(events)).toContain("[REDACTED]");
      expect(ledger.getRun(result.runId)?.goal).toContain("[REDACTED]");
    } finally {
      ledger.close();
    }
  });

  it("cancellation: aborting the signal during a worker run cancels the driver turn, records cancellation and stops the run", async () => {
    const fixture = repo();
    const controller = new AbortController();
    let runnerCalls = 0;
    const slowRunner: WorkerRunner = {
      kind: "native",
      async run(input) {
        runnerCalls += 1;
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted) resolve();
          else input.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { status: "cancelled", summary: "worker cancelled by signal", durationMs: 1, error: "cancelled by signal" };
      },
    };
    const pending = runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("不应到达这里")],
      workerScript: [],
      extraWorkerRunners: { native: slowRunner },
      resultDecisions: [{ action: "abandon" }],
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 150);
    const { result } = await pending;
    expect(runnerCalls).toBe(1);
    expect(result.exitCode).toBe(1);
    expect(result.status).toBe("cancelled");
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]?.status).toBe("error");
    expect(result.evidence?.verdict).toBe("error");
    expect(result.evidence?.verification.infraError).toContain("cancelled");
    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const events = ledger.listEvents({ runId: result.runId });
      expect(events.some((event) => event.type === "state.changed" && event.payload.to === "cancelled")).toBe(true);
    } finally {
      ledger.close();
    }
  });
});
