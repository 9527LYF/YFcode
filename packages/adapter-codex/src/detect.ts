import { runArgv, scrubEnv } from "@yfcode/workspace";

export interface CodexDetection {
  installed: boolean;
  version?: string;
  rawVersion?: string;
  error?: string;
}

/** Runs `<command> --version` without a shell and extracts the Codex CLI version. */
export async function detectCodex(command = "codex", env: NodeJS.ProcessEnv = process.env): Promise<CodexDetection> {
  const result = await runArgv([command, "--version"], {
    cwd: process.cwd(),
    env: scrubEnv(env),
    timeoutMs: 10_000,
  });
  if (result.spawnError !== undefined) {
    return { installed: false, error: result.spawnError };
  }
  if (result.timedOut) {
    return { installed: false, error: "codex --version 超时" };
  }
  const output = `${result.stdout}\n${result.stderr}`.trim();
  if (result.exitCode !== 0) {
    return { installed: false, error: output.length > 0 ? output : `codex --version 退出码 ${result.exitCode ?? "null"}` };
  }
  const firstLine = output.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "";
  const match = /(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/.exec(firstLine);
  return {
    installed: true,
    version: match?.[1] ?? firstLine,
    rawVersion: firstLine,
  };
}
