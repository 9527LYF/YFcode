import {
  newId,
  sealEvidenceBundle,
  type CommandResult,
  type DeliverableEnvelope,
  type EvidenceBundle,
  type EvidenceVerdict,
  type ReproVerification,
  type VerificationVerdict,
} from "@yfcode/contracts";
import type { ArtifactStore, ProjectConfig } from "@yfcode/core";
import { checkScope, runArgv, scrubEnv, type GitWorkspace } from "@yfcode/workspace";
import { checkOverlayIntegrity, evaluateGreenRun, executeRepro } from "./repro.js";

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

  const commands: CommandResult[] = [];
  let infraError: string | undefined;
  let reproVerification: ReproVerification | undefined;
  let reproFailed = false;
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
      const result = await runArgv(command.argv, {
        cwd: envelope.worktreePath,
        env: scrubEnv(process.env),
        timeoutMs,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const logRef = input.artifacts.put(
        commandLogText(command.argv, result.exitCode, result.timedOut, result.aborted, result.durationMs, result.stdout, result.stderr),
      ).ref;
      const commandResult: CommandResult = {
        name,
        argv: [...command.argv],
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        logRef,
        ...(result.stdout.length > 0 ? { stdoutTail: tail(result.stdout) } : {}),
        ...(result.stderr.length > 0 ? { stderrTail: tail(result.stderr) } : {}),
      };
      commands.push(commandResult);
      if (result.spawnError !== undefined) {
        infraError = `无法启动验证命令 ${name}（${command.argv.join(" ")}）: ${result.spawnError}`;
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
  }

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
  } else if (
    !scopeCheck.withinAllowed ||
    scopeCheck.touchedProtected.length > 0 ||
    integrityViolations.length > 0
  ) {
    verificationVerdict = "needs_review";
    verdict = "needs_review";
  } else if (commands.length === 0 && !reproVerification?.passed) {
    // No executable verification configured for this contract: never claim "verified".
    verificationVerdict = "needs_review";
    verdict = "needs_review";
  } else {
    verificationVerdict = "pass";
    verdict = "verified";
  }

  const endedAt = new Date().toISOString();
  const tokens = envelope.tokens;
  const cost: EvidenceBundle["cost"] = {
    ...(tokens?.input !== undefined ? { tokensIn: tokens.input } : {}),
    ...(tokens?.output !== undefined ? { tokensOut: tokens.output } : {}),
  };

  return sealEvidenceBundle({
    id: newId("evidence"),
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
      ...(integrityViolations.length > 0 ? { integrityViolations: [...new Set(integrityViolations)].sort() } : {}),
      startedAt,
      endedAt,
    },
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
