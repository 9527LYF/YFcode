import { describe, expect, it } from "vitest";
import { runArgv, scrubEnv } from "../src/index.js";

const isWindows = process.platform === "win32";

describe("runArgv", () => {
  it("runs an argv array directly without a shell and captures output/exit code", async () => {
    const ok = await runArgv([process.execPath, "-e", "console.log('hello-argv')"], {
      cwd: process.cwd(),
      timeoutMs: 15_000,
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.timedOut).toBe(false);
    expect(ok.spawnError).toBeUndefined();
    expect(ok.stdout).toContain("hello-argv");

    const failed = await runArgv([process.execPath, "-e", "process.exit(7)"], {
      cwd: process.cwd(),
      timeoutMs: 15_000,
    });
    expect(failed.exitCode).toBe(7);
  });

  it("does not interpret shell metacharacters", async () => {
    const result = await runArgv([process.execPath, "-e", "console.log(process.argv[1])", "a; echo INJECTED"], {
      cwd: process.cwd(),
      timeoutMs: 15_000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("a; echo INJECTED");
  });

  it("reports a missing executable as spawnError instead of rejecting", async () => {
    const result = await runArgv(["yf-definitely-not-a-real-executable-xyz", "--version"], {
      cwd: process.cwd(),
      timeoutMs: 5000,
    });
    expect(result.exitCode).toBeNull();
    expect(result.spawnError).toBeTruthy();
  });

  it("enforces a timeout on long-running argv processes and reports timedOut", async () => {
    const started = Date.now();
    const result = await runArgv([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      cwd: process.cwd(),
      timeoutMs: 300,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(result.spawnError).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it.runIf(isWindows)("resolves Windows .cmd shims such as pnpm", async () => {
    const result = await runArgv(["pnpm", "--version"], { cwd: process.cwd(), timeoutMs: 20_000 });
    expect(result.spawnError).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+/);
  });

  it("scrubs credential-like environment variables", () => {
    expect(scrubEnv({ PATH: "x", OPENCODE_API_KEY: "secret", MY_TOKEN: "t", OK: "1" })).toEqual({ PATH: "x", OK: "1" });
  });
});
