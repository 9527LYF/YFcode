import { ArtifactStore, ensureYfDirs, Ledger, Redactor, resolveYfPaths, RuntimeError, type YfPaths } from "@yfcode/core";
import type { EvidenceBundle } from "@yfcode/contracts";
import { renderIntentMap } from "@yfcode/orchestrator";

export interface DiffOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  paths?: YfPaths;
  write?: (chunk: string) => void;
  intent?: boolean;
}

/** `yf diff <attemptId>`: prints the complete patch stored in the attempt's EvidenceBundle. */
export function runDiff(attemptId: string, options: DiffOptions): number {
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  ensureYfDirs(paths);
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const ledger = new Ledger(paths.dbFile);
  try {
    const attempt = ledger.getAttempt(attemptId.trim());
    if (!attempt) {
      throw new RuntimeError(`未找到 Attempt: ${attemptId}`, { hint: "先用 yf runs show <runId> 查看 attemptId。" });
    }
    if (!attempt.evidenceJson) {
      throw new RuntimeError(`Attempt ${attempt.id} 还没有证据与 diff。`);
    }
    let evidence: EvidenceBundle;
    try {
      evidence = JSON.parse(attempt.evidenceJson) as EvidenceBundle;
    } catch (error) {
      throw new RuntimeError(`Attempt ${attempt.id} 的 evidenceJson 无法解析: ${(error as Error).message}`);
    }
    if (typeof evidence.diffRef !== "string" || evidence.diffRef.length === 0) {
      throw new RuntimeError(`Attempt ${attempt.id} 的证据中没有 diffRef。`);
    }
    if (options.intent) {
      if (!evidence.intentMap) {
        throw new RuntimeError(`Attempt ${attempt.id} 的证据中没有 IntentMap。`);
      }
      write(`${renderIntentMap(evidence.intentMap)}\n`);
      return 0;
    }
    const patch = new ArtifactStore(paths.artifactsDir, new Redactor()).readText(evidence.diffRef);
    write(patch.endsWith("\n") ? patch : `${patch}\n`);
    return 0;
  } finally {
    ledger.close();
  }
}
