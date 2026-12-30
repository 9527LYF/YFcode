import path from "node:path";
import { ensureYfDirs, Ledger, resolveYfPaths, RuntimeError, type YfPaths } from "@yfcode/core";
import { loadRunShow, reconcileInterrupted, renderRunList, renderRunShow } from "@yfcode/orchestrator";

export interface RunsOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  paths?: YfPaths;
  write?: (chunk: string) => void;
  verbose?: boolean;
}

function samePath(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** `yf runs`: lists runs belonging to the current repository after reconciling interrupted ones. */
export function runRunsList(options: RunsOptions): number {
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  ensureYfDirs(paths);
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const ledger = new Ledger(paths.dbFile);
  try {
    reconcileInterrupted(ledger);
    const runs = ledger.listRuns().filter((run) => samePath(run.repoRoot, options.cwd));
    write(`${renderRunList(runs)}\n`);
    return 0;
  } finally {
    ledger.close();
  }
}

/** `yf runs show <runId>`: flight state summary, attempts/evidence details, and the event timeline. */
export function runRunsShow(runId: string, options: RunsOptions): number {
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  ensureYfDirs(paths);
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const ledger = new Ledger(paths.dbFile);
  try {
    reconcileInterrupted(ledger);
    const input = loadRunShow(ledger, runId);
    if (!input) {
      throw new RuntimeError(`未找到 Run: ${runId}`, { hint: "用 yf runs 查看已有 Run。" });
    }
    write(`${renderRunShow(input, { verbose: options.verbose === true })}\n`);
    return 0;
  } finally {
    ledger.close();
  }
}
