import { afterEach, describe, expect, it } from "vitest";
import type { ModelStreamEvent } from "@yfcode/engine";
import {
  renderIntentMap,
  parsePatchHunks,
} from "../src/index.js";
import {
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

describe("S2.3 IntentMap", () => {
  it("maps diff hunks to acceptance clauses, renders grouped hunks, and appears on ResultCard", async () => {
    const fixture = repo();
    const draft = planDraft({
      acceptanceClauses: ["修改 src/calc.js 的 add 为两数相加，使测试通过", "不要修改测试文件"],
    });
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(draft), dispatchCall(), textEvents("完成。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      resultDecisions: [{ action: "merge" }],
    });
    expect(result.evidence?.verdict).toBe("verified");
    const map = result.evidence?.intentMap;
    expect(map).toBeDefined();
    expect(map!.clauses).toHaveLength(2);
    expect(map!.clauses[0]).toMatchObject({ id: "C1", status: "satisfied" });
    expect(map!.clauses[0]!.hunks[0]).toMatchObject({ file: "src/calc.js" });
    expect(map!.clauses[1]!.status).toBe("not_addressed");
    expect(map!.unmappedHunks).toEqual([]);
    expect(map!.scopeRisks).toEqual([]);
    expect(map!.generatedBy).toBe("deterministic");
    expect(logs.resultInputs[0]!.cardText).toContain("意图映射: clauses 1/2 · unmapped 0");
    expect(logs.resultInputs[0]!.cardText).toContain("查看意图映射：yf diff");
    const rendered = renderIntentMap(map!);
    expect(rendered).toContain("[C1] satisfied");
    expect(rendered).toContain("src/calc.js#0");
    expect(rendered).toContain("未映射 hunks（0）");
    expect(rendered).toContain("范围/完整性风险（0）");
  });

  it("flags high-risk paths in IntentMap and prevents verified until human override", async () => {
    const fixture = repo();
    fixture.projectConfig = { ...fixture.projectConfig, riskPaths: ["src/calc.js"] };
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(planDraft()), dispatchCall(), textEvents("高风险路径需人工确认。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("needs_review");
    expect(logs.resultInputs[0]!.verdict).toBe("needs_review");
    expect(result.evidence?.intentMap?.scopeRisks).toContainEqual({
      type: "high_risk_path",
      detail: "src/calc.js",
    });
    expect(logs.resultInputs[0]!.cardText).toContain("risks high_risk_path");
  });

  it("flags test weakening (.skip) in changed tests via integrityViolations and IntentMap scopeRisks", async () => {
    const fixture = repo();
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
      {
        id: "w2",
        name: "write_file",
        arguments: { path: "tests/skip.test.js", content: "test.skip('weakened', () => {});\n" },
      },
    ]);
    const { result, logs } = await runConvoyHarness(fixture, {
      driverScript: [
        planSubmitCall(planDraft({ allowedPaths: ["src/**", "tests/**"] })),
        dispatchCall(),
        textEvents("测试被弱化。"),
      ],
      workerScript: [workerStep, textEvents("完成。")],
      resultDecisions: [{ action: "abandon" }],
    });
    expect(result.evidence?.verdict).toBe("needs_review");
    expect(result.evidence?.verification.integrityViolations).toContain("test_weakened:tests/skip.test.js");
    expect(result.evidence?.intentMap?.scopeRisks).toContainEqual({
      type: "test_weakened",
      detail: "tests/skip.test.js",
    });
    expect(logs.resultInputs[0]!.verdict).toBe("needs_review");
  });

  it("parses multiple files/hunks deterministically", () => {
    const patch = [
      "diff --git a/src/calc.js b/src/calc.js",
      "@@ -1 +1 @@",
      "-exports.add = (a, b) => a - b;",
      "+exports.add = (a, b) => a + b;",
      "diff --git a/README.md b/README.md",
      "@@ -1 +1,2 @@",
      " # demo",
      "+extra",
      "",
    ].join("\n");
    const hunks = parsePatchHunks(patch);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]).toMatchObject({ file: "src/calc.js", hunkId: "src/calc.js#0", added: 1, deleted: 1 });
    expect(hunks[1]).toMatchObject({ file: "README.md", hunkId: "README.md#0" });
  });
});
