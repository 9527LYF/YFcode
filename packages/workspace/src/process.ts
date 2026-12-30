import { spawnSync, type ChildProcess } from "node:child_process";
import { spawn } from "cross-spawn";

export interface ArgvRunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  maxCaptureBytes?: number;
}

export interface ArgvRunResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** Set when the process could not be started at all (for example missing executable). */
  spawnError?: string;
}

const SECRET_ENV_NAME = /(?:^|_)(?:API_KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)(?:$|_)/i;

/** Copies the environment while dropping variables that look like credentials. */
export function scrubEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const output: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SECRET_ENV_NAME.test(key)) continue;
    output[key] = value;
  }
  return output;
}

export function killProcessTree(pid: number | undefined, child?: ChildProcess): void {
  if (pid === undefined || pid <= 0) {
    try {
      child?.kill("SIGKILL");
    } catch {
      // ignore
    }
    return;
  }
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } catch {
      // fall through
    }
    try {
      child?.kill();
    } catch {
      // ignore
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child?.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

/**
 * Runs an argv array directly (no shell), resolving Windows `.cmd` shims through cross-spawn.
 * Captures bounded stdout/stderr, enforces a timeout, kills the process tree and reports spawn errors
 * as a normal result with `spawnError` instead of rejecting.
 */
export function runArgv(argv: readonly string[], options: ArgvRunOptions): Promise<ArgvRunResult> {
  const maxCapture = options.maxCaptureBytes ?? 4 * 1024 * 1024;
  const startedAt = Date.now();

  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdout: "",
      stderr: "",
      truncated: false,
    });
  }
  if (argv.length === 0 || argv[0]!.length === 0) {
    return Promise.resolve({
      exitCode: null,
      timedOut: false,
      aborted: false,
      durationMs: 0,
      stdout: "",
      stderr: "",
      truncated: false,
      spawnError: "空的命令 argv",
    });
  }

  return new Promise<ArgvRunResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let truncated = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let killTimer: NodeJS.Timeout | undefined;

    let child: ChildProcess;
    try {
      child = spawn(argv[0]!, argv.slice(1), {
        cwd: options.cwd,
        env: options.env ?? scrubEnv(process.env),
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      }) as unknown as ChildProcess;
    } catch (error) {
      resolve({
        exitCode: null,
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - startedAt,
        stdout: "",
        stderr: "",
        truncated: false,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const capture = (chunks: Buffer[], chunk: Buffer, stream: "out" | "err"): void => {
      const current = stream === "out" ? stdoutBytes : stderrBytes;
      const room = maxCapture - current;
      if (room <= 0) {
        truncated = true;
        return;
      }
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room));
        truncated = true;
        if (stream === "out") stdoutBytes = maxCapture;
        else stderrBytes = maxCapture;
        return;
      }
      chunks.push(chunk);
      if (stream === "out") stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;
    };

    const finish = (result: { exitCode: number | null; spawnError?: string }): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode: result.exitCode,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        truncated,
        ...(result.spawnError !== undefined ? { spawnError: result.spawnError } : {}),
      });
    };

    const terminate = (): void => {
      killProcessTree(child.pid, child);
      killTimer = setTimeout(() => finish({ exitCode: null }), 1500);
      killTimer.unref?.();
    };
    const onAbort = (): void => {
      aborted = true;
      terminate();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, Math.max(1, options.timeoutMs));
    timeoutTimer.unref?.();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => capture(stdoutChunks, chunk, "out"));
    child.stderr?.on("data", (chunk: Buffer) => capture(stderrChunks, chunk, "err"));
    child.once("error", (error: NodeJS.ErrnoException) => {
      finish({ exitCode: null, spawnError: error.message });
    });
    child.once("close", (code: number | null) => finish({ exitCode: timedOut || aborted ? null : code }));
  });
}
