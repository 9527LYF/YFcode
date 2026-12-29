import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runShellCommand, scrubEnv } from "../src/index.js";
import { makeTempDir } from "./helpers.js";

const isWindows = process.platform === "win32";
const tempDirs: Array<{ cleanup: () => void }> = [];
function tempDir(): string {
  const temp = makeTempDir("yf-shell-");
  tempDirs.push(temp);
  return temp.dir;
}
afterEach(() => {
  for (const temp of tempDirs.splice(0)) temp.cleanup();
});

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("scrubEnv", () => {
  it("drops credential-like variables while keeping ordinary ones", () => {
    const scrubbed = scrubEnv({
      PATH: "/usr/bin",
      HOME: "/home/x",
      OPENCODE_API_KEY: "sk-secret",
      GITHUB_TOKEN: "ghp_secret",
      MY_PASSWORD: "hunter2",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      NODE_ENV: "test",
    });
    expect(scrubbed).toEqual({ PATH: "/usr/bin", HOME: "/home/x", NODE_ENV: "test" });
  });
});

describe("runShellCommand", () => {
  it("runs a command, captures stdout/stderr and exit code", async () => {
    const cwd = tempDir();
    const ok = await runShellCommand({
      command: isWindows ? 'Write-Output "hello"; [Console]::Error.WriteLine("oops")' : 'echo hello; echo oops >&2',
      cwd,
      timeoutMs: 15_000,
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.timedOut).toBe(false);
    expect(ok.aborted).toBe(false);
    expect(ok.stdout).toContain("hello");
    expect(ok.stderr).toContain("oops");

    const failed = await runShellCommand({
      command: isWindows ? "exit 3" : "exit 3",
      cwd,
      timeoutMs: 15_000,
    });
    expect(failed.exitCode).toBe(3);
  });

  it("does not leak secrets into the child environment", async () => {
    const previous = process.env.YF_CANARY_API_KEY;
    process.env.YF_CANARY_API_KEY = "sk-canary-secret-123";
    try {
      const result = await runShellCommand({
        command: isWindows
          ? 'if ($env:YF_CANARY_API_KEY) { Write-Output "leaked" } else { Write-Output "clean" }'
          : 'if [ -n "$YF_CANARY_API_KEY" ]; then echo leaked; else echo clean; fi',
        cwd: tempDir(),
        timeoutMs: 15_000,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("clean");
    } finally {
      if (previous === undefined) delete process.env.YF_CANARY_API_KEY;
      else process.env.YF_CANARY_API_KEY = previous;
    }
  });

  it.runIf(isWindows)("kills the whole process tree on timeout (Windows)", async () => {
    const cwd = tempDir();
    const pidFile = path.join(cwd, "child.pid");
    const escaped = pidFile.replace(/'/g, "''");
    const script = `
$p = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile","-Command","Start-Sleep -Seconds 45" -PassThru -WindowStyle Hidden
[IO.File]::WriteAllText('${escaped}', [string]$p.Id)
Start-Sleep -Seconds 45
`.trim();
    const result = await runShellCommand({ command: script, cwd, timeoutMs: 3000 });
    expect(result.timedOut).toBe(true);
    expect(existsSync(pidFile)).toBe(true);
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
    // Give the OS a moment to reap the killed tree.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(isProcessAlive(childPid)).toBe(false);
  });

  it.runIf(!isWindows)("kills the whole process tree on timeout (POSIX)", async () => {
    const cwd = tempDir();
    const pidFile = path.join(cwd, "child.pid");
    const result = await runShellCommand({
      command: `sleep 45 & echo $! > '${pidFile}'; sleep 45`,
      cwd,
      timeoutMs: 1500,
    });
    expect(result.timedOut).toBe(true);
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(isProcessAlive(childPid)).toBe(false);
  });

  it("aborts a running command when the signal fires", async () => {
    const cwd = tempDir();
    const controller = new AbortController();
    const command = isWindows ? "Start-Sleep -Seconds 30" : "sleep 30";
    const promise = runShellCommand({ command, cwd, timeoutMs: 20_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    const result = await promise;
    expect(result.aborted).toBe(true);
    expect(result.timedOut).toBe(false);
  });

  it("returns immediately when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runShellCommand({
      command: isWindows ? "Write-Output never" : "echo never",
      cwd: tempDir(),
      timeoutMs: 1000,
      signal: controller.signal,
    });
    expect(result.aborted).toBe(true);
    expect(result.stdout).toBe("");
  });
});
