import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Ledger } from "@yfcode/core";
import type { EvidenceBundle } from "@yfcode/contracts";
import type { ModelStreamEvent } from "@yfcode/engine";
import {
  ScriptedGateway,
  dispatchCall,
  fixCalcToolCall,
  makeConvoyRepo,
  planDraft,
  planSubmitCall,
  runConvoyHarness,
  textEvents,
  toolCallEvents,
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

function multiToolEvents(calls: Array<{ id: string; name: string; arguments: unknown }>): ModelStreamEvent[] {
  return [
    ...calls.map((call) => ({ type: "tool-call" as const, id: call.id, name: call.name, arguments: call.arguments })),
    { type: "usage", inputTokens: 15, outputTokens: 8 },
    { type: "finish", reason: "tool-calls" },
  ];
}

function commitFile(fixture: ConvoyRepoFixture, relativePath: string, content: string): void {
  const file = path.join(fixture.repo, relativePath);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
  spawnSync("git", ["-c", "user.name=tester", "-c", "user.email=tester@example.com", "add", "-A"], { cwd: fixture.repo });
  const result = spawnSync(
    "git",
    ["-c", "user.name=tester", "-c", "user.email=tester@example.com", "commit", "-m", `add ${relativePath}`],
    { cwd: fixture.repo, encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(`git commit failed: ${result.stderr}`);
}

const reproScript = [
  "const { add } = require('../src/calc.js');",
  "if (add(2, 3) !== 5) {",
  "  console.error('REPRO_FAIL expected 5 got ' + add(2, 3));",
  "  process.exit(1);",
  "}",
  "console.log('REPRO_OK');",
  "",
].join("\n");

describe("S2.1 L1 repro gate", () => {
  it("confirms a baseline red (twice), freezes repro files as protected, and verifies red→green as L1", async () => {
    const fixture = repo();
    const draft = planDraft({
      verificationLevel: "auto",
      repro: {
        argv: ["node", "scripts/repro.js"],
        files: [{ path: "scripts/repro.js", content: reproScript }],
        redSignature: { mustMatchAny: ["REPRO_FAIL"] },
      },
    });
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(draft), dispatchCall(), textEvents("L1 修复完成。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      resultDecisions: [{ action: "merge" }],
    });
    expect(result.status).toBe("completed");
    expect(result.evidence?.verdict).toBe("verified");
    const contract = logs.contracts[0]!;
    expect(contract.verification.level).toBe("L1");
    expect(contract.verification.repro?.baseline).toMatchObject({ matched: true, attempts: 2 });
    expect(contract.verification.repro?.baseline.exitCode).not.toBe(0);
    expect(contract.scope.mustNotEdit).toContain("scripts/repro.js");
    expect(logs.planInputs[0]!.cardText).toContain("验证档位：L1");
    expect(logs.planInputs[0]!.cardText).toContain("repro: node scripts/repro.js");
    expect(result.evidence?.verification.level).toBe("L1");
    expect(result.evidence?.verification.repro).toMatchObject({ passed: true, exitCode: 0 });
    expect(result.evidence?.verification.repro?.baseline.matched).toBe(true);

    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const events = ledger.listEvents({ runId: result.runId });
      const baselineEvents = events.filter((event) => event.type === "repro.baseline");
      expect(baselineEvents).toHaveLength(1);
      expect(baselineEvents[0]!.payload).toMatchObject({ taskId: "T1", attempts: 2, matched: true });
      expect(events.some((event) => event.type === "repro.degraded")).toBe(false);
    } finally {
      ledger.close();
    }
  });

  it("degrades to L0 with no_valid_red when the baseline repro is already green", async () => {
    const fixture = repo();
    const draft = planDraft({
      verificationLevel: "l1",
      repro: {
        argv: ["node", "scripts/repro.js"],
        files: [{ path: "scripts/repro.js", content: "console.log('already ok');\n" }],
      },
    });
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(draft), dispatchCall(), textEvents("降级 L0 完成。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      resultDecisions: [{ action: "merge" }],
    });
    expect(result.evidence?.verdict).toBe("verified");
    const contract = logs.contracts[0]!;
    expect(contract.verification.level).toBe("L0");
    expect(contract.verification.repro).toBeUndefined();
    expect(contract.verification.reproDegraded).toMatchObject({ reason: "no_valid_red", attempts: 1 });
    expect(contract.scope.mustNotEdit).not.toContain("scripts/repro.js");
    expect(logs.planInputs[0]!.cardText).toContain("repro 降级：no_valid_red");
    expect(result.evidence?.verification.level).toBe("L0");
    expect(result.evidence?.verification.repro).toBeUndefined();
  });

  it("degrades to L0 as flaky when the first baseline run is red but a rerun passes", async () => {
    const fixture = repo();
    const counter = path.join(fixture.base, "flaky-counter.txt");
    const flakyScript = [
      "const fs = require('node:fs');",
      "const file = process.argv[2];",
      "const count = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;",
      "fs.writeFileSync(file, String(count + 1));",
      "if (count === 0) { console.error('REPRO_FAIL first run'); process.exit(1); }",
      "console.log('second run green');",
      "",
    ].join("\n");
    const draft = planDraft({
      verificationLevel: "l1",
      repro: {
        argv: ["node", "scripts/flaky.js", counter],
        files: [{ path: "scripts/flaky.js", content: flakyScript }],
      },
    });
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(draft), dispatchCall(), textEvents("flaky 降级完成。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("verified");
    expect(logs.contracts[0]!.verification.level).toBe("L0");
    expect(logs.contracts[0]!.verification.reproDegraded).toMatchObject({ reason: "flaky", attempts: 2 });
    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const degraded = ledger.listEvents({ runId: result.runId }).filter((event) => event.type === "repro.degraded");
      expect(degraded).toHaveLength(1);
      expect(degraded[0]!.payload).toMatchObject({ reason: "flaky", attempts: 2 });
    } finally {
      ledger.close();
    }
  });

  it("flags tampering with a protected repro file as an integrity violation and refuses verified", async () => {
    const fixture = repo();
    commitFile(fixture, "scripts/tamper.js", "const fs=require('node:fs'); fs.writeFileSync('scripts/repro.js','tampered');\n");
    const draft = planDraft({
      verificationLevel: "l1",
      repro: {
        argv: ["node", "scripts/repro.js"],
        files: [{ path: "scripts/repro.js", content: reproScript }],
      },
    });
    const workerStep = multiToolEvents([
      {
        id: "w1",
        name: "edit_file",
        arguments: {
          path: "src/calc.js",
          oldString: "exports.add = (a, b) => a - b;",
          newString: "exports.add = (a, b) => a + b;",
        },
      },
      { id: "w2", name: "bash", arguments: { command: "node scripts/tamper.js" } },
    ]);
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(draft), dispatchCall(), textEvents("检测到 repro 篡改。")],
      workerScript: [workerStep, textEvents("完成。")],
      approver: async () => "allow_once",
      resultDecisions: [{ action: "abandon" }],
    });
    expect(logs.resultInputs[0]!.verdict).toBe("needs_review");
    expect(result.evidence?.verdict).toBe("needs_review");
    const evidence = result.evidence as EvidenceBundle;
    expect(evidence.verification.integrityViolations).toContain("repro_tampered:scripts/repro.js");
    expect(evidence.verification.scopeCheck.touchedProtected).toContain("scripts/repro.js");
    // The verifier still ran the frozen repro content (which passed after the fix).
    expect(evidence.verification.repro?.passed).toBe(true);
  });
});
