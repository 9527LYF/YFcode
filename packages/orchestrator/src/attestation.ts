import { spawnSync } from "node:child_process";
import { sha256Digest, type EvidenceBundle, type TaskContract } from "@yfcode/contracts";
import { loadProjectConfig, RuntimeError, type Ledger } from "@yfcode/core";
import { z } from "zod";

const attestationCommandSchema = z.object({
  name: z.string().min(1),
  argv: z.array(z.string().min(1)).min(1),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().nonnegative(),
  baseline: z.object({ exitCode: z.number().int().nullable(), matched: z.boolean() }).optional(),
});

export const deliveryAttestationSchema = z.object({
  version: z.literal(1),
  bundleId: z.string().min(1),
  bundleDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  repo: z.object({
    root: z.string().min(1),
    remote: z.string().optional(),
    baseCommit: z.string().min(1),
    headCommit: z.string().min(1),
    branch: z.string().min(1),
  }),
  provenance: z.object({
    yfVersion: z.string().min(1),
    driver: z.object({ model: z.string().min(1).optional() }),
    workers: z.array(z.object({ kind: z.string().min(1), version: z.string().optional() })),
    policyDigest: z.string().min(1),
    contractDigest: z.string().min(1),
  }),
  verification: z.object({
    level: z.enum(["L0", "L1", "L2"]),
    independenceTier: z.enum(["deterministic", "T0", "T1"]),
    commands: z.array(attestationCommandSchema),
    repro: z
      .object({
        argv: z.array(z.string()),
        passed: z.boolean(),
        exitCode: z.number().int().nullable(),
        baseline: z.object({ exitCode: z.number().int().nullable(), matched: z.boolean(), attempts: z.number().int() }),
      })
      .optional(),
    gate: z
      .object({
        gateId: z.string().min(1),
        independenceTier: z.enum(["T0", "T1"]),
        baselineRed: z.boolean(),
        referenceGreen: z.boolean(),
        specs: z.array(
          z.object({
            id: z.string().min(1),
            visibility: z.enum(["public", "hidden"]),
            passed: z.boolean(),
            exitCode: z.number().int().nullable(),
            durationMs: z.number().nonnegative(),
          }),
        ),
      })
      .optional(),
    totalDurationMs: z.number().nonnegative(),
    envFingerprint: z.string().min(1),
  }),
  scope: z.object({
    allowedPaths: z.array(z.string()),
    changedFiles: z.array(z.string()),
    outsideScope: z.array(z.string()),
    protectedViolations: z.array(z.string()),
  }),
  risks: z.array(z.object({ type: z.string(), detail: z.string() })),
  stats: z.object({
    tokensIn: z.number().int().nonnegative().optional(),
    tokensOut: z.number().int().nonnegative().optional(),
    durationMs: z.number().nonnegative(),
  }),
  issuedAt: z.string().min(1),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});
export type DeliveryAttestation = z.infer<typeof deliveryAttestationSchema>;

function gitRemote(repoRoot: string): string | undefined {
  const result = spawnSync("git", ["remote", "get-url", "origin"], { cwd: repoRoot, encoding: "utf8", windowsHide: true });
  const value = result.stdout?.trim();
  return result.status === 0 && value ? value : undefined;
}

function findContract(ledger: Ledger, runId: string, taskId: string): TaskContract | undefined {
  for (const task of ledger.listTasksByRun(runId)) {
    if (!task.contractJson) continue;
    try {
      const contract = JSON.parse(task.contractJson) as TaskContract;
      if (contract.taskId === taskId) return contract;
    } catch {
      // ignore malformed projection
    }
  }
  return undefined;
}

export interface BuildAttestationInput {
  ledger: Ledger;
  attemptId: string;
  yfVersion: string;
  now?: string;
}

export function buildDeliveryAttestation(input: BuildAttestationInput): DeliveryAttestation {
  const attempt = input.ledger.getAttempt(input.attemptId);
  if (!attempt) throw new RuntimeError(`未找到 Attempt: ${input.attemptId}`);
  const run = input.ledger.getRun(attempt.runId);
  if (!run) throw new RuntimeError(`未找到 Run: ${attempt.runId}`);
  if (!attempt.evidenceJson) throw new RuntimeError(`Attempt ${attempt.id} 还没有证据，无法生成 Attestation。`);
  let evidence: EvidenceBundle;
  try {
    evidence = JSON.parse(attempt.evidenceJson) as EvidenceBundle;
  } catch (error) {
    throw new RuntimeError(`Attempt ${attempt.id} 的 evidenceJson 无法解析: ${(error as Error).message}`);
  }
  const contract = findContract(input.ledger, run.id, attempt.taskId);
  if (!contract) throw new RuntimeError(`未找到 Attempt ${attempt.id} 对应的冻结合同。`);
  let projectConfig;
  try {
    projectConfig = loadProjectConfig(run.repoRoot);
  } catch {
    projectConfig = { protectedPaths: contract.scope.mustNotEdit, riskPaths: [] };
  }
  const envFingerprint = sha256Digest({
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    baseCommit: evidence.baseCommit,
    headCommit: evidence.headCommit,
  });
  const verification = evidence.verification;
  const level = verification.level ?? "L0";
  const gate = verification.gate;
  const independenceTier: DeliveryAttestation["verification"]["independenceTier"] = gate
    ? gate.independenceTier
    : "deterministic";
  const risks: DeliveryAttestation["risks"] = [
    ...(evidence.intentMap?.scopeRisks.map((risk) => ({ type: risk.type, detail: risk.detail })) ?? []),
    ...(verification.integrityViolations ?? []).map((item) => ({ type: "integrity_violation", detail: item })),
    ...(verification.infraError ? [{ type: "infra_error", detail: verification.infraError }] : []),
  ];
  const body = {
    version: 1 as const,
    bundleId: evidence.id,
    bundleDigest: evidence.digest,
    runId: run.id,
    taskId: contract.taskId,
    repo: {
      root: run.repoRoot,
      ...(gitRemote(run.repoRoot) ? { remote: gitRemote(run.repoRoot) } : {}),
      baseCommit: evidence.baseCommit,
      headCommit: evidence.headCommit,
      branch: evidence.branch,
    },
    provenance: {
      yfVersion: input.yfVersion,
      driver: { ...(run.driverModel ? { model: run.driverModel } : {}) },
      workers: [{ kind: evidence.worker?.kind ?? attempt.workerKind, ...(evidence.worker?.version ? { version: evidence.worker.version } : {}) }],
      policyDigest: sha256Digest({
        protectedPaths: projectConfig.protectedPaths,
        riskPaths: projectConfig.riskPaths ?? [],
      }),
      contractDigest: contract.frozenDigest,
    },
    verification: {
      level,
      independenceTier,
      commands: verification.commands.map((command) => ({
        name: command.name,
        argv: [...command.argv],
        exitCode: command.exitCode,
        durationMs: command.durationMs,
      })),
      ...(verification.repro
        ? {
            repro: {
              argv: [...verification.repro.argv],
              passed: verification.repro.passed,
              exitCode: verification.repro.exitCode,
              baseline: {
                exitCode: verification.repro.baseline.exitCode,
                matched: verification.repro.baseline.matched,
                attempts: verification.repro.baseline.attempts,
              },
            },
          }
        : {}),
      ...(gate
        ? {
            gate: {
              gateId: gate.gateId,
              independenceTier: gate.independenceTier,
              baselineRed: gate.baselineRed,
              referenceGreen: gate.referenceGreen,
              specs: gate.specs.map((spec) => ({
                id: spec.id,
                visibility: spec.visibility,
                passed: spec.passed,
                exitCode: spec.exitCode,
                durationMs: spec.durationMs,
              })),
            },
          }
        : {}),
      totalDurationMs:
        verification.commands.reduce((sum, command) => sum + command.durationMs, 0) +
        (verification.repro?.durationMs ?? 0) +
        (gate?.specs.reduce((sum, spec) => sum + spec.durationMs, 0) ?? 0),
      envFingerprint,
    },
    scope: {
      allowedPaths: [...contract.scope.allowedPaths],
      changedFiles: evidence.changedFiles.map((file) => file.path),
      outsideScope: [...verification.scopeCheck.violations],
      protectedViolations: [...verification.scopeCheck.touchedProtected],
    },
    risks,
    stats: {
      ...(evidence.cost.tokensIn !== undefined ? { tokensIn: evidence.cost.tokensIn } : {}),
      ...(evidence.cost.tokensOut !== undefined ? { tokensOut: evidence.cost.tokensOut } : {}),
      durationMs: Math.max(0, Date.parse(evidence.createdAt) - Date.parse(run.createdAt)),
    },
    issuedAt: input.now ?? evidence.createdAt,
  };
  return { ...body, digest: sha256Digest(body) };
}

export function verifyDeliveryAttestation(input: unknown): DeliveryAttestation {
  const parsed = deliveryAttestationSchema.safeParse(input);
  if (!parsed.success) {
    throw new RuntimeError(`Attestation 校验失败: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  }
  const { digest, ...body } = parsed.data;
  if (sha256Digest(body) !== digest) {
    throw new RuntimeError("Attestation digest 不匹配（文件可能已被篡改）。");
  }
  return parsed.data;
}

export function renderAttestationMarkdown(attestation: DeliveryAttestation): string {
  const lines: string[] = [
    "## YFcode Verified Delivery",
    "",
    `- Run: ${attestation.runId} · Task: ${attestation.taskId}`,
    `- Bundle: ${attestation.bundleId} · ${attestation.bundleDigest}`,
    `- Worker: ${attestation.provenance.workers.map((worker) => `${worker.kind}${worker.version ? ` ${worker.version}` : ""}`).join(", ")} · Driver: ${attestation.provenance.driver.model ?? "-"}`,
    `- Base: ${attestation.repo.baseCommit} → Head: ${attestation.repo.headCommit} (${attestation.repo.branch})`,
    `- Verification: ${attestation.verification.level} · independence: ${attestation.verification.independenceTier} · ${attestation.verification.commands.length} project command(s)`,
    `- Scope: ${attestation.scope.changedFiles.length} file(s), allowedPaths=[${attestation.scope.allowedPaths.join(", ")}]; outside=${attestation.scope.outsideScope.length}, protected=${attestation.scope.protectedViolations.length}`,
    `- Token usage: ${attestation.stats.tokensIn ?? "?"} in / ${attestation.stats.tokensOut ?? "?"} out · USD unknown（订阅制）`,
    `- Env fingerprint: ${attestation.verification.envFingerprint}`,
    "",
    "| Gate / Command | Argv | Result | Evidence |",
    "|---|---|---|---|",
  ];
  for (const command of attestation.verification.commands) {
    lines.push(
      `| ${command.name} | \`${command.argv.join(" ")}\` | ${command.exitCode === 0 ? "pass" : `exit ${command.exitCode ?? "null"}`} | ${command.durationMs}ms |`,
    );
  }
  if (attestation.verification.repro) {
    const repro = attestation.verification.repro;
    lines.push(
      `| L1 repro | \`${repro.argv.join(" ")}\` | ${repro.passed ? "pass" : "fail"} (baseline exit ${repro.baseline.exitCode ?? "null"}, matched=${repro.baseline.matched}) | — |`,
    );
  }
  if (attestation.verification.gate) {
    for (const spec of attestation.verification.gate.specs) {
      lines.push(
        `| ${spec.visibility} gate ${spec.id} | — | ${spec.passed ? "pass" : `fail (exit ${spec.exitCode ?? "null"})`} | ${spec.durationMs}ms |`,
      );
    }
  }
  lines.push(
    "",
    `**Not verified / risks**：${attestation.risks.length === 0 ? "无额外记录（详见证据 bundle）" : attestation.risks.map((risk) => `${risk.type}: ${risk.detail}`).join("；")}`,
    `**Reproduce**：checkout ${attestation.repo.headCommit} 后运行上表命令；凭证校验：\`yf attest verify <file>\`。`,
    "",
    `Attestation digest: ${attestation.digest}`,
    `Issued at: ${attestation.issuedAt}`,
    "",
  );
  return lines.join("\n");
}
