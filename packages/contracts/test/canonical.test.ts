import { describe, expect, it } from "vitest";
import {
  CanonicalJsonError,
  canonicalJson,
  freezeContract,
  newId,
  planDraftSchema,
  sealEvidenceBundle,
  sha256Digest,
  shortId,
  verifyContractDigest,
  verifyEvidenceDigest,
  type EvidenceBundle,
  type TaskContract,
} from "../src/index.js";

describe("canonicalJson", () => {
  it("sorts object keys recursively and keeps array order", () => {
    const value = { b: 1, a: [2, { d: 4, c: 3 }], empty: {} };
    expect(canonicalJson(value)).toBe('{"a":[2,{"c":3,"d":4}],"b":1,"empty":{}}');
  });

  it("omits undefined object properties but rejects undefined array elements", () => {
    expect(canonicalJson({ a: 1, b: undefined, c: null })).toBe('{"a":1,"c":null}');
    expect(() => canonicalJson({ a: [1, undefined] })).toThrow(CanonicalJsonError);
    expect(() => canonicalJson(undefined)).toThrow(CanonicalJsonError);
  });

  it("rejects values that are not deterministic JSON", () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(/non-finite/);
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow(/non-finite/);
    expect(() => canonicalJson({ a: 1n })).toThrow(/bigint/);
    expect(() => canonicalJson({ a: () => 1 })).toThrow(/function/);
    expect(() => canonicalJson({ a: new Date("2026-01-01T00:00:00.000Z") })).toThrow(/plain objects/);
  });

  it("rejects circular references", () => {
    const value: Record<string, unknown> = { name: "loop" };
    value.self = value;
    expect(() => canonicalJson(value)).toThrow(/circular/);
  });

  it("normalizes negative zero and escapes strings like JSON.stringify", () => {
    expect(canonicalJson({ a: -0 })).toBe('{"a":0}');
    expect(canonicalJson({ s: 'he said "hi"\n' })).toBe('{"s":"he said \\"hi\\"\\n"}');
  });
});

describe("sha256Digest", () => {
  it("matches a known golden vector", () => {
    expect(sha256Digest({ b: 1, a: [2, { d: 4, c: 3 }] })).toBe(
      "sha256:5b3540cb0ae78a5a1b25199f5e2e6dc3b1b4b360ef6f9146d50650546744adf4",
    );
  });

  it("is independent of object key insertion order", () => {
    expect(sha256Digest({ a: 1, b: { c: 2, d: 3 } })).toBe(sha256Digest({ b: { d: 3, c: 2 }, a: 1 }));
  });
});

describe("ids", () => {
  it("creates prefixed ids and a 4-char short id", () => {
    const id = newId("run");
    expect(id).toMatch(/^run_[0-9a-f]{12}$/);
    expect(shortId(id)).toHaveLength(4);
    expect(shortId(id)).toBe(id.slice(4, 8));
  });
});

describe("schemas and digests", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const now = "2026-12-29T10:00:00.000Z";

  it("accepts a single-task PlanDraft and rejects multi-task or empty-scope drafts", () => {
    const task = {
      taskId: "T1",
      title: "修复登录",
      goal: "空密码返回 400",
      taskType: "bugfix",
      brief: "只改 auth 模块",
      allowedPaths: ["src/auth/**"],
      verificationCommands: ["test"],
    };
    expect(planDraftSchema.parse({ summary: "一个任务", tasks: [task] }).tasks).toHaveLength(1);
    expect(() => planDraftSchema.parse({ summary: "x", tasks: [task, { ...task, taskId: "T2" }] })).toThrow();
    expect(() => planDraftSchema.parse({ summary: "x", tasks: [{ ...task, allowedPaths: [] }] })).toThrow();
  });

  it("freezes a TaskContract and detects tampering", () => {
    const draft: Omit<TaskContract, "frozenDigest"> = {
      id: "contract_T1_v1",
      runId: "run_8f3a1c02d4e6",
      taskId: "T1",
      version: 1,
      title: "修复登录",
      goal: "空密码返回 400",
      taskType: "bugfix",
      baseCommit: "a".repeat(40),
      inputs: { brief: "只改 auth 模块" },
      scope: { allowedPaths: ["src/auth/**"], mustNotEdit: ["pnpm-lock.yaml"] },
      verification: { commands: ["test"] },
      worker: { kind: "native" },
      budget: { maxSteps: 40 },
      createdAt: now,
    };
    const frozen = freezeContract(draft);
    expect(frozen.frozenDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(verifyContractDigest(frozen)).toBe(true);
    expect(verifyContractDigest({ ...frozen, goal: "被改了" })).toBe(false);
  });

  it("seals an EvidenceBundle and detects tampering", () => {
    const draft: Omit<EvidenceBundle, "digest"> = {
      id: "evidence_1",
      schemaVersion: 1,
      runId: "run_1",
      taskId: "T1",
      attemptId: "attempt_1",
      contractDigest: digest,
      baseCommit: "a".repeat(40),
      headCommit: "b".repeat(40),
      branch: "yf/8f3a/T1/attempt_1",
      diffRef: `artifact://sha256/${"c".repeat(64)}`,
      changedFiles: [{ path: "src/a.ts", status: "modified", additions: 2, deletions: 1 }],
      verification: {
        workspace: "attempt-worktree@headCommit",
        commands: [
          {
            name: "test",
            argv: ["pnpm", "test"],
            exitCode: 0,
            timedOut: false,
            durationMs: 1200,
            logRef: `artifact://sha256/${"d".repeat(64)}`,
          },
        ],
        scopeCheck: { withinAllowed: true, violations: [], touchedProtected: [] },
        verdict: "pass",
        startedAt: now,
        endedAt: now,
      },
      verdict: "verified",
      cost: {},
      createdAt: now,
    };
    const sealed = sealEvidenceBundle(draft);
    expect(verifyEvidenceDigest(sealed)).toBe(true);
    expect(verifyEvidenceDigest({ ...sealed, verdict: "rejected" })).toBe(false);
  });
});
