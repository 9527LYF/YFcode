import { afterEach, describe, expect, it } from "vitest";
import { Ledger, RuntimeError } from "@yfcode/core";
import {
  buildDeliveryAttestation,
  renderAttestationMarkdown,
  verifyDeliveryAttestation,
} from "../src/index.js";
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
function repo(): ConvoyRepoFixture {
  const fixture = makeConvoyRepo();
  fixtures.push(fixture);
  return fixture;
}
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

describe("S2.4 Delivery Attestation", () => {
  it("builds a deterministic, verifiable Markdown+JSON attestation from an L1 verified evidence bundle", async () => {
    const fixture = repo();
    const reproScript = [
      "const { add } = require('../src/calc.js');",
      "if (add(2, 3) !== 5) { console.error('REPRO_FAIL'); process.exit(1); }",
      "console.log('REPRO_OK');",
      "",
    ].join("\n");
    const draft = planDraft({
      verificationLevel: "l1",
      acceptanceClauses: ["修复 src/calc.js 的 add 为两数相加"],
      repro: {
        argv: ["node", "scripts/repro.js"],
        files: [{ path: "scripts/repro.js", content: reproScript }],
      },
    });
    const { result } = await runConvoyHarness(fixture, {
      driverScript: [planSubmitCall(draft), dispatchCall(), textEvents("完成。")],
      workerScript: [fixCalcToolCall(), textEvents("已修复。")],
      resultDecisions: [{ action: "merge" }],
    });
    expect(result.evidence?.verdict).toBe("verified");
    const ledger = new Ledger(fixture.paths.dbFile);
    try {
      const attestation = buildDeliveryAttestation({
        ledger,
        attemptId: result.attempts[0]!.id,
        yfVersion: "0.0.1",
      });
      expect(attestation.version).toBe(1);
      expect(attestation.bundleDigest).toBe(result.evidence!.digest);
      expect(attestation.verification.level).toBe("L1");
      expect(attestation.verification.independenceTier).toBe("deterministic");
      expect(attestation.verification.commands).toHaveLength(1);
      expect(attestation.verification.commands[0]).toMatchObject({ name: "test", exitCode: 0 });
      expect(attestation.verification.repro).toMatchObject({ passed: true });
      expect(attestation.verification.repro?.baseline.matched).toBe(true);
      expect(attestation.scope.changedFiles).toEqual(["src/calc.js"]);
      expect(attestation.scope.outsideScope).toEqual([]);
      expect(attestation.provenance.yfVersion).toBe("0.0.1");
      expect(attestation.risks).toEqual([]);
      expect(() => verifyDeliveryAttestation(attestation)).not.toThrow();
      expect(verifyDeliveryAttestation(JSON.parse(JSON.stringify(attestation))).digest).toBe(attestation.digest);

      const markdown = renderAttestationMarkdown(attestation);
      expect(markdown).toContain("## YFcode Verified Delivery");
      expect(markdown).toContain("Verification: L1");
      expect(markdown).toContain("L1 repro");
      expect(markdown).toContain("Reproduce");
      expect(markdown).toContain(attestation.digest);

      const tampered = JSON.parse(JSON.stringify(attestation)) as typeof attestation;
      tampered.stats.tokensIn = (tampered.stats.tokensIn ?? 0) + 1;
      expect(() => verifyDeliveryAttestation(tampered)).toThrow(RuntimeError);
      expect(() => verifyDeliveryAttestation(tampered)).toThrow(/digest/);
      expect(() => verifyDeliveryAttestation({ ...attestation, digest: "sha256:" + "0".repeat(64) })).toThrow(/digest/);
      expect(() => verifyDeliveryAttestation({ version: 99 })).toThrow(/校验失败/);
    } finally {
      ledger.close();
    }
  });
});
