#!/usr/bin/env node
import { startWorkbenchServer } from "./workbench-server.js";

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const port = Number(argValue(args, "--port") ?? "0");
  const host = argValue(args, "--host") ?? "127.0.0.1";
  const cwd = argValue(args, "--cwd") ?? process.cwd();
  const token = argValue(args, "--token");
  const handle = await startWorkbenchServer({
    port: Number.isFinite(port) ? port : 0,
    host,
    initialCwd: cwd,
    ...(token ? { token } : {}),
  });
  process.stdout.write(
    `YF_WORKBENCH_READY ${JSON.stringify({ url: handle.url, token: handle.token, port: handle.port, cwd })}\n`,
  );
  const shutdown = async (): Promise<void> => {
    await handle.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((error: unknown) => {
  process.stderr.write(`workbench server 启动失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exit(1);
});
