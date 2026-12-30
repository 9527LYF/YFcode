import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Ledger } from "@yfcode/core";
import type { ModelStreamEvent } from "@yfcode/engine";
import type { TestAuthorRunner } from "../src/index.js";
import {
  ScriptedGateway,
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
function repo(): ConvoyRepoFixture {
  const fixture = makeConvoyRepo();
  fixture.config = {
    ...fixture.config,
    models: { ...fixture.config.models, testAuthor: "fake-worker" },
  };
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

const publicGate = [
  "const { add } = require('../../src/calc.js');",
  "if (add(2, 3) !== 5) { console.error('PUBLIC_FAIL'); process.exit(1); }",
  "console.log('PUBLIC_OK');",
  "",
].join("\n");

function makeAuthor(hiddenScript: string, referenceCalc: string): TestAuthorRunner {
  return {
    run: async () => ({
      authorSessionId: "session_fake_author",
      specs: [
        {
          id: "public_repro",
          visibility: "public",
          argv: ["node", "scripts/yf-gates/public.js"],
          redSignature: { mustMatchAny: ["PUBLIC_FAIL"] },
          contractClause: "add 返回两数之和",
          derivation: "公开复现 add(2,3) === 5",
          files: [{ path: "scripts/yf-gates/public.js", content: publicGate }],
        },
        {
          id: "hidden_edges",
          visibility: "hidden",
          argv: ["node", "scripts/yf-gates/hidden.js"],
          redSignature: { mustMatchAny: ["HIDDEN_FAIL"] },
          contractClause: "add 返回两数之和",
          derivation: "隐藏边界：add(10,0) 与 add(-2,2)",
          files: [{ path: "scripts/yf-gates/hidden.js", content: hiddenScript }],
        },
      ],
      referenceFiles: [{ path: "src/calc.js", content: referenceCalc }],
    }),
  };
}

const hiddenPass = [
  "// HIDDEN_SECRET_SOURCE",
  "const { add } = require('../../src/calc.js');",
  "if (add(10, 0) !== 10 || add(-2, 2) !== 0) { console.error('HIDDEN_FAIL'); process.exit(1); }",
  "console.log('HIDDEN_OK');",
  "",
].join("\n");

describe("S2.2 L2 hidden gates and Test Author probes", () => {
  it("probes baseline red + reference green, stores hidden gates only in the control plane, and verifies L2 without leaking hidden source to Worker", async () => {
    const fixture = repo();
    const author = makeAuthor(hiddenPass, "exports.add = (a, b) => a + b;\n");
    const { result, workerGateway, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft({ verificationLevel: "l2" })), dispatchCall(), textEvents("L2 完成。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      testAuthorRunner: author,
      resultDecisions: [{ action: "merge" }],
    });
    expect(result.status).toBe("completed");
    expect(result.evidence?.verdict).toBe("verified");
    const contract = logs.contracts[0]!;
    expect(contract.verification.level).toBe("L2");
    const gates = contract.verification.gates!;
    expect(gates.probeResult).toEqual({ baselineRed: true, referenceGreen: true, signatureMatched: true });
    expect(gates.independenceTier).toBe("T0");
    expect(gates.specs.map((spec) => spec.visibility)).toEqual(["public", "hidden"]);
    expect(gates.specs[1]!.files[0]!.content).toBeUndefined();
    expect(contract.scope.mustNotEdit).toEqual(expect.arrayContaining(["scripts/yf-gates/public.js", "scripts/yf-gates/hidden.js"]));
    expect(logs.planInputs[0]!.cardText).toContain("验证档位：L2");
    expect(logs.planInputs[0]!.cardText).toContain("独立性 T0");
    expect(existsSync(path.join(gates.gateDir, "files", "scripts", "yf-gates", "hidden.js"))).toBe(true);
    expect(readFileSync(path.join(gates.gateDir, "files", "scripts", "yf-gates", "hidden.js"), "utf8")).toContain(
      "HIDDEN_SECRET_SOURCE",
    );
    // Hidden gate source never appears in the Worker system prompt; public repro does.
    const firstMessage = workerGateway.requests[0]!.messages[0]!;
    const workerSystem = firstMessage.role === "system" ? firstMessage.content : "";
    expect(workerSystem).toContain("公开门禁 public_repro");
    expect(workerSystem).not.toContain("HIDDEN_SECRET_SOURCE");
    expect(workerSystem).toContain("隐藏门禁 1 条不可见");
    expect(result.evidence?.verification.level).toBe("L2");
    expect(result.evidence?.verification.gate?.specs).toHaveLength(2);
    expect(result.evidence?.verification.gate?.specs.every((spec) => spec.passed)).toBe(true);
    expect(result.evidence?.verification.gate?.specs.find((spec) => spec.visibility === "hidden")?.stdoutTail).toBeUndefined();

    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const probed = ledger.listEvents({ runId: result.runId }).filter((event) => event.type === "gate.probed");
      expect(probed).toHaveLength(1);
      expect(probed[0]!.payload).toMatchObject({ success: true, hiddenCount: 1, baselineRed: true, referenceGreen: true });
    } finally {
      ledger.close();
    }
  });

  it("rejects an L2 attempt when a hidden gate fails while the public gate and project test pass", async () => {
    const fixture = repo();
    const hiddenEdges = [
      "// HIDDEN_SECRET_SOURCE",
      "const { add } = require('../../src/calc.js');",
      "if (add('2', '3') !== 5) { console.error('HIDDEN_FAIL string coercion'); process.exit(1); }",
      "console.log('HIDDEN_OK');",
      "",
    ].join("\n");
    const author = makeAuthor(hiddenEdges, "exports.add = (a, b) => Number(a) + Number(b);\n");
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft({ verificationLevel: "l2" })), dispatchCall(), textEvents("隐藏门禁失败。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      testAuthorRunner: author,
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("rejected");
    expect(logs.resultInputs[0]!.verdict).toBe("rejected");
    expect(result.evidence?.verification.commands.every((command) => command.exitCode === 0)).toBe(true);
    const specs = result.evidence?.verification.gate?.specs ?? [];
    expect(specs.find((spec) => spec.id === "public_repro")?.passed).toBe(true);
    const hidden = specs.find((spec) => spec.id === "hidden_edges");
    expect(hidden?.passed).toBe(false);
    expect(hidden?.stdoutTail).toBeUndefined();
    expect(hidden?.stderrTail).toBeUndefined();
    expect(hidden?.logRef).toBeTruthy();
  });

  it("degrades to L0 with gateDegraded=unproven when the reference probe cannot make baseline gates green", async () => {
    const fixture = repo();
    // Reference patch is identical to the buggy base, so the reference-green probe fails.
    const author = makeAuthor(hiddenPass, "exports.add = (a, b) => a - b;\n");
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft({ verificationLevel: "l2" })), dispatchCall(), textEvents("门禁降级 L0。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      testAuthorRunner: author,
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("verified");
    const contract = logs.contracts[0]!;
    expect(contract.verification.level).toBe("L0");
    expect(contract.verification.gates).toBeUndefined();
    expect(contract.verification.gateDegraded).toMatchObject({ reason: "unproven" });
    expect(logs.planInputs[0]!.cardText).toContain("L2 门禁降级：unproven");
    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const probed = ledger.listEvents({ runId: result.runId }).filter((event) => event.type === "gate.probed");
      expect(probed[0]!.payload).toMatchObject({ success: false, reason: "unproven" });
    } finally {
      ledger.close();
    }
  });

  it("overwrites tampered gate files with frozen versions, records gate_tampered, and refuses verified", async () => {
    const fixture = repo();
    commitFile(
      fixture,
      "scripts/tamper-gate.js",
      "const fs=require('node:fs'); fs.mkdirSync('scripts/yf-gates',{recursive:true}); fs.writeFileSync('scripts/yf-gates/hidden.js','process.exit(0);\\n');\n",
    );
    const author = makeAuthor(hiddenPass, "exports.add = (a, b) => a + b;\n");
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
      { id: "w2", name: "bash", arguments: { command: "node scripts/tamper-gate.js" } },
    ]);
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft({ verificationLevel: "l2" })), dispatchCall(), textEvents("门禁被篡改。")],
      workerScript: [workerStep, textEvents("完成。")],
      testAuthorRunner: author,
      approver: async () => "allow_once",
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("needs_review");
    expect(logs.resultInputs[0]!.verdict).toBe("needs_review");
    expect(result.evidence?.verification.integrityViolations).toContain("gate_tampered:scripts/yf-gates/hidden.js");
    expect(result.evidence?.verification.scopeCheck.touchedProtected).toContain("scripts/yf-gates/hidden.js");
    // Frozen hidden gate was restored for verification, so it actually passed; integrity still blocks verified.
    expect(result.evidence?.verification.gate?.specs.every((spec) => spec.passed)).toBe(true);
  });
});
