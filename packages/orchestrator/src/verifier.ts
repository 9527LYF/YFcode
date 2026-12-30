import {
  newId,
  sealEvidenceBundle,
  type CommandResult,
  type DeliverableEnvelope,
  type EvidenceBundle,
  type EvidenceVerdict,
  type GateSpecVerification,
  type GateVerification,
  type ReproVerification,
  type VerificationVerdict,
} from "@yfcode/contracts";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ArtifactStore, ProjectConfig } from "@yfcode/core";
import { checkScope, runArgv, scrubEnv, type GitWorkspace } from "@yfcode/workspace";
import { checkOverlayIntegrity, evaluateGreenRun, executeRepro, writeOverlayFiles } from "./repro.js";
import { buildIntentMap } from "./intent-map.js";
import { planTestSelection } from "./test-selection.js";

export interface VerifyAttemptInput {
  runId: string;
  contract: import("@yfcode/contracts").TaskContract;
  attemptId: string;
  envelope: DeliverableEnvelope;
  projectConfig: ProjectConfig;
  workspace: GitWorkspace;
  artifacts: ArtifactStore;
  defaultCommandTimeoutSec: number;
  signal?: AbortSignal;
}

const TAIL_CHARS = 2000;

function tail(text: string, max = TAIL_CHARS): string {
  if (text.length <= max) return text;
  return `…[截断，仅保留末尾 ${max} 字符]\n${text.slice(-max)}`;
}

function commandLogText(
  argv: readonly string[],
  exitCode: number | null,
  timedOut: boolean,
  aborted: boolean,
  durationMs: number,
  stdout: string,
  stderr: string,
): string {
  return [
    `$ ${argv.join(" ")}`,
    `exitCode=${exitCode === null ? "null" : exitCode} timedOut=${timedOut} aborted=${aborted} durationMs=${durationMs}`,
    "--- stdout ---",
    stdout,
    "--- stderr ---",
    stderr,
    "",
  ].join("\n");
}

/**
 * Verifier v0 (L0): deterministic, local, no LLM judgement.
 *  - runs the frozen contract commands in the clean committed attempt worktree with a scrubbed env
 *  - performs the deterministic scope check
 *  - seals an EvidenceBundle with verdict verified / rejected / needs_review / error
 */
export async function verifyAttempt(input: VerifyAttemptInput): Promise<EvidenceBundle> {
  const startedAt = new Date().toISOString();
  const { contract, envelope } = input;
  const baseCommit = envelope.baseCommit;
  const headCommit = envelope.headCommit ?? envelope.baseCommit;
  const patch = envelope.headCommit ? input.workspace.diffPatch(baseCommit, headCommit) : "";
  const diffRef = input.artifacts.put(patch).ref;
  const scopeCheck = checkScope(
    envelope.changedFiles.map((file) => file.path),
    contract.scope.allowedPaths,
    contract.scope.mustNotEdit,
  );
  const reproSpec = contract.verification.repro;
  const gates = contract.verification.gates;
  const integrityViolations: string[] = [];
  if (reproSpec) {
    for (const violation of checkOverlayIntegrity(envelope.worktreePath, reproSpec.files)) {
      integrityViolations.push(violation.startsWith("overlay_tampered:") ? `repro_tampered:${violation.slice("overlay_tampered:".length)}` : violation);
    }
    for (const file of envelope.changedFiles) {
      if (reproSpec.files.some((reproFile) => reproFile.path === file.path)) {
        integrityViolations.push(`repro_tampered:${file.path}`);
      }
    }
  }
  if (gates) {
    for (const violation of checkOverlayIntegrity(envelope.worktreePath, gates.files)) {
      integrityViolations.push(
        violation.startsWith("overlay_tampered:")
          ? `gate_tampered:${violation.slice("overlay_tampered:".length)}`
          : `gate_tampered:${violation}`,
      );
    }
    for (const file of envelope.changedFiles) {
      if (gates.files.some((gateFile) => gateFile.path === file.path)) {
        integrityViolations.push(`gate_tampered:${file.path}`);
      }
    }
  }
  const isTestPath = (filePath: string): boolean =>
    /(^|\/)(tests?|__tests__|spec)(\/|$)/i.test(filePath) || /\.(test|spec)\.[^.]+$/i.test(filePath);
  const isProductionPath = (filePath: string): boolean =>
    !isTestPath(filePath) && !filePath.replace(/\\/g, "/").startsWith(".yf/") && !filePath.replace(/\\/g, "/").startsWith("scripts/yf-gates/");
  for (const file of envelope.changedFiles) {
    if (isTestPath(file.path) && /(?:\.skip\s*\(|\.only\s*\(|\bxit\s*\(|\bxdescribe\s*\()/i.test(patch)) {
      integrityViolations.push(`test_weakened:${file.path}`);
    }
  }
  if (
    (contract.taskType === "bugfix" || contract.taskType === "feature") &&
    envelope.changedFiles.length > 0 &&
    !envelope.changedFiles.some((file) => isProductionPath(file.path))
  ) {
    integrityViolations.push("tests_only_change");
  }

  const commands: CommandResult[] = [];
  let testSelection:
    | { mode: "related" | "full"; selectedFiles: string[]; skippedCount: number; reason?: string }
    | undefined;
  let infraError: string | undefined;
  let reproVerification: ReproVerification | undefined;
  let gateVerification: GateVerification | undefined;
  let reproFailed = false;
  let gateFailed = false;
  const emptyDiff = envelope.changedFiles.length === 0 || headCommit === baseCommit;

  if (envelope.status !== "done") {
    infraError = `Worker 未正常完成（${envelope.status}）：${envelope.summary}`;
  } else if (!emptyDiff) {
    for (const name of contract.verification.commands) {
      const command = input.projectConfig.commands[name];
      if (!command) {
        infraError = `验证命令未在 .yf/project.yaml 中定义: ${name}`;
        break;
      }
      const timeoutMs = (command.timeoutSec ?? input.defaultCommandTimeoutSec) * 1000;
      let argv = [...command.argv];
      if (name === "test" && input.projectConfig.verification.testSlimming?.enabled) {
        const plan = planTestSelection({
          commandName: name,
          commandArgv: command.argv,
          changedFiles: envelope.changedFiles.map((file) => file.path),
          projectConfig: input.projectConfig,
          worktreePath: envelope.worktreePath,
        });
        testSelection = {
          mode: plan.mode,
          selectedFiles: plan.selectedFiles,
          skippedCount: plan.skippedCount,
          ...(plan.reason ? { reason: plan.reason } : {}),
        };
        if (plan.mode === "related" && plan.argv) argv = plan.argv;
      }
      const result = await runArgv(argv, {
        cwd: envelope.worktreePath,
        env: scrubEnv(process.env),
        timeoutMs,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const logRef = input.artifacts.put(
        commandLogText(argv, result.exitCode, result.timedOut, result.aborted, result.durationMs, result.stdout, result.stderr),
      ).ref;
      const commandResult: CommandResult = {
        name,
        argv,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        logRef,
        ...(result.stdout.length > 0 ? { stdoutTail: tail(result.stdout) } : {}),
        ...(result.stderr.length > 0 ? { stderrTail: tail(result.stderr) } : {}),
      };
      commands.push(commandResult);
      if (result.spawnError !== undefined) {
        infraError = `无法启动验证命令 ${name}（${argv.join(" ")}）: ${result.spawnError}`;
        break;
      }
      if (input.signal?.aborted) {
        infraError = "验证被取消（收到中断信号）";
        break;
      }
    }
    if (infraError === undefined && reproSpec) {
      const executed = await executeRepro({
        worktreePath: envelope.worktreePath,
        argv: reproSpec.argv,
        ...(reproSpec.cwd ? { cwd: reproSpec.cwd } : {}),
        ...(reproSpec.timeoutSec ? { timeoutSec: reproSpec.timeoutSec } : {}),
        files: reproSpec.files,
        artifacts: input.artifacts,
        defaultTimeoutMs: input.defaultCommandTimeoutSec * 1000,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const green = evaluateGreenRun(executed.run);
      reproVerification = {
        argv: [...reproSpec.argv],
        passed: green.ok,
        exitCode: executed.run.exitCode,
        timedOut: executed.run.timedOut,
        durationMs: executed.run.durationMs,
        logRef: executed.logRef,
        ...(executed.stdoutTail !== undefined ? { stdoutTail: executed.stdoutTail } : {}),
        ...(executed.stderrTail !== undefined ? { stderrTail: executed.stderrTail } : {}),
        baseline: reproSpec.baseline,
      };
      if (executed.run.spawnError !== undefined) {
        infraError = `无法启动 repro（${reproSpec.argv.join(" ")}）: ${executed.run.spawnError}`;
      } else if (executed.run.timedOut) {
        infraError = `repro 执行超时（${reproSpec.argv.join(" ")}）`;
      } else if (executed.run.aborted) {
        infraError = "repro 执行被取消（收到中断信号）";
      } else if (!green.ok) {
        reproFailed = true;
      }
    }
    if (infraError === undefined && gates) {
      const overlayFiles = gates.files.map((file) => ({
        path: file.path,
        content: readFileSync(path.join(gates.gateDir, "files", file.path), "utf8"),
      }));
      const specs: GateSpecVerification[] = [];
      let restoreGate: (() => void) | undefined;
      try {
        restoreGate = writeOverlayFiles(envelope.worktreePath, overlayFiles);
        for (const spec of gates.specs) {
          const cwd = path.resolve(envelope.worktreePath, spec.cwd ?? ".");
          const root = path.resolve(envelope.worktreePath);
          if (cwd !== root && !cwd.startsWith(`${root}${path.sep}`)) {
            infraError = `门禁 ${spec.id} cwd 越界`;
            break;
          }
          const run = await runArgv(spec.argv, {
            cwd,
            env: scrubEnv(process.env),
            timeoutMs: (spec.timeoutSec ?? input.defaultCommandTimeoutSec) * 1000,
            ...(input.signal ? { signal: input.signal } : {}),
          });
          const logRef = input.artifacts.put(commandLogText(spec.argv, run.exitCode, run.timedOut, run.aborted, run.durationMs, run.stdout, run.stderr)).ref;
          const green = evaluateGreenRun(run);
          const resultSpec: GateSpecVerification = {
            id: spec.id,
            visibility: spec.visibility,
            argv: [...spec.argv],
            passed: green.ok,
            exitCode: run.exitCode,
            timedOut: run.timedOut,
            durationMs: run.durationMs,
            logRef,
            ...(spec.visibility === "public" && run.stdout.length > 0 ? { stdoutTail: tail(run.stdout) } : {}),
            ...(spec.visibility === "public" && run.stderr.length > 0 ? { stderrTail: tail(run.stderr) } : {}),
          };
          specs.push(resultSpec);
          if (run.spawnError !== undefined) {
            infraError = `无法启动门禁 ${spec.id}（${spec.argv.join(" ")}）: ${run.spawnError}`;
            break;
          }
          if (input.signal?.aborted) {
            infraError = "门禁验证被取消（收到中断信号）";
            break;
          }
          if (!green.ok) gateFailed = true;
        }
      } catch (error) {
        infraError = `门禁 overlay 失败: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        restoreGate?.();
      }
      if (specs.length > 0 || infraError === undefined) {
        gateVerification = {
          gateId: gates.id,
          independenceTier: gates.independenceTier,
          baselineRed: gates.probeResult.baselineRed,
          referenceGreen: gates.probeResult.referenceGreen,
          specs,
        };
      }
    }
  }

  const endedAt = new Date().toISOString();
  const evidenceId = newId("evidence");
  const intentMap = buildIntentMap({
    contract,
    attemptId: input.attemptId,
    evidenceId,
    patch,
    changedFiles: envelope.changedFiles,
    scopeCheck,
    projectConfig: input.projectConfig,
    integrityViolations,
    createdAt: endedAt,
  });
  const highRisk = intentMap.scopeRisks.some((risk) => risk.type === "high_risk_path");
  let verificationVerdict: VerificationVerdict;
  let verdict: EvidenceVerdict;
  if (infraError !== undefined) {
    verificationVerdict = "error";
    verdict = "error";
  } else if (emptyDiff) {
    verificationVerdict = "fail";
    verdict = "rejected";
  } else if (commands.some((command) => command.timedOut || command.exitCode !== 0)) {
    verificationVerdict = "fail";
    verdict = "rejected";
  } else if (reproFailed) {
    verificationVerdict = "fail";
    verdict = "rejected";
  } else if (gateFailed) {
    verificationVerdict = "fail";
    verdict = "rejected";
  } else if (
    !scopeCheck.withinAllowed ||
    scopeCheck.touchedProtected.length > 0 ||
    integrityViolations.length > 0 ||
    highRisk
  ) {
    verificationVerdict = "needs_review";
    verdict = "needs_review";
  } else if (commands.length === 0 && !reproVerification?.passed && !gateVerification?.specs.every((spec) => spec.passed)) {
    // No executable verification configured for this contract: never claim "verified".
    verificationVerdict = "needs_review";
    verdict = "needs_review";
  } else {
    verificationVerdict = "pass";
    verdict = "verified";
  }

  const tokens = envelope.tokens;
  const cost: EvidenceBundle["cost"] = {
    ...(tokens?.input !== undefined ? { tokensIn: tokens.input } : {}),
    ...(tokens?.output !== undefined ? { tokensOut: tokens.output } : {}),
  };

  return sealEvidenceBundle({
    id: evidenceId,
    schemaVersion: 1,
    runId: input.runId,
    taskId: contract.taskId,
    attemptId: input.attemptId,
    contractDigest: contract.frozenDigest,
    baseCommit,
    headCommit,
    branch: envelope.branch,
    diffRef,
    changedFiles: envelope.changedFiles,
    worker: {
      kind: envelope.workerKind,
      ...(envelope.workerVersion !== undefined ? { version: envelope.workerVersion } : {}),
    },
    verification: {
      workspace: "attempt-worktree@headCommit",
      commands,
      scopeCheck,
      ...(infraError !== undefined ? { infraError } : {}),
      verdict: verificationVerdict,
      ...(contract.verification.level !== undefined ? { level: contract.verification.level } : {}),
      ...(reproVerification ? { repro: reproVerification } : {}),
      ...(gateVerification ? { gate: gateVerification } : {}),
      ...(integrityViolations.length > 0 ? { integrityViolations: [...new Set(integrityViolations)].sort() } : {}),
      ...(testSelection ? { testSelection } : {}),
      startedAt,
      endedAt,
    },
    intentMap,
    verdict,
    cost,
    createdAt: endedAt,
  });
}

/** Builds an error evidence bundle when the worker failed before producing a deliverable. */
export function buildWorkerFailureEvidence(input: {
  runId: string;
  contract: import("@yfcode/contracts").TaskContract;
  attemptId: string;
  branch: string;
  baseCommit: string;
  headCommit?: string;
  diffRef: string;
  changedFiles: DeliverableEnvelope["changedFiles"];
  message: string;
  tokens?: DeliverableEnvelope["tokens"];
  workerVersion?: string;
  workerKind?: import("@yfcode/contracts").ConcreteWorkerKind;
  now?: string;
}): EvidenceBundle {
  const at = input.now ?? new Date().toISOString();
  return sealEvidenceBundle({
    id: newId("evidence"),
    schemaVersion: 1,
    runId: input.runId,
    taskId: input.contract.taskId,
    attemptId: input.attemptId,
    contractDigest: input.contract.frozenDigest,
    baseCommit: input.baseCommit,
    headCommit: input.headCommit ?? input.baseCommit,
    branch: input.branch,
    diffRef: input.diffRef,
    changedFiles: input.changedFiles,
    worker: {
      kind: input.workerKind ?? input.contract.worker.kind,
      ...(input.workerVersion !== undefined ? { version: input.workerVersion } : {}),
    },
    verification: {
      workspace: "attempt-worktree@headCommit",
      commands: [],
      scopeCheck: { withinAllowed: true, violations: [], touchedProtected: [] },
      infraError: input.message,
      verdict: "error",
      startedAt: at,
      endedAt: at,
    },
    verdict: "error",
    cost: {
      ...(input.tokens?.input !== undefined ? { tokensIn: input.tokens.input } : {}),
      ...(input.tokens?.output !== undefined ? { tokensOut: input.tokens.output } : {}),
    },
    createdAt: at,
  });
}
