import { spawn, spawnSync, type ChildProcess } from "node:child_process";

export interface ShellRunOptions {
  command: string;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Per-stream in-memory capture limit (bytes). Output beyond this is dropped with a marker. */
  maxCaptureBytes?: number;
}

export interface ShellRunResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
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

/** Kills a process and all of its descendants. Best effort; never throws. */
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
      // fall through to child.kill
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
 * Runs a shell command through PowerShell (Windows) or bash (POSIX).
 * Resolves on process exit; rejects only when the process cannot be spawned.
 */
export function runShellCommand(options: ShellRunOptions): Promise<ShellRunResult> {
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

  const env = options.env ?? scrubEnv(process.env);
  const isWindows = process.platform === "win32";
  const executable = isWindows ? "powershell.exe" : "/bin/bash";
  const args = isWindows
    ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", options.command]
    : ["-lc", options.command];

  return new Promise<ShellRunResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(executable, args, {
        cwd: options.cwd,
        env,
        windowsHide: true,
        detached: !isWindows,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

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

    child.stdout?.on("data", (chunk: Buffer) => capture(stdoutChunks, chunk, "out"));
    child.stderr?.on("data", (chunk: Buffer) => capture(stderrChunks, chunk, "err"));

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        truncated,
      });
    };

    const terminate = (): void => {
      killProcessTree(child.pid, child);
      // If the process (or a grandchild holding a pipe) does not exit promptly, settle anyway.
      killTimer = setTimeout(() => finish(null), 1500);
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

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.once("close", (code) => finish(timedOut || aborted ? null : code));
  });
}
