import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureYfDirs, Ledger, resolveYfPaths, RuntimeError, UsageError, type YfPaths } from "@yfcode/core";
import {
  buildDeliveryAttestation,
  renderAttestationMarkdown,
  verifyDeliveryAttestation,
} from "@yfcode/orchestrator";
import { VERSION } from "../version.js";

export interface AttestOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  paths?: YfPaths;
  write?: (chunk: string) => void;
  json?: boolean;
  out?: string;
}

export function runAttestCreate(attemptId: string, options: AttestOptions): number {
  if (!attemptId || attemptId.trim().length === 0) throw new UsageError("请提供 attemptId，例如：yf attest attempt_xxx");
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveYfPaths({ env });
  ensureYfDirs(paths);
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const ledger = new Ledger(paths.dbFile);
  try {
    const attestation = buildDeliveryAttestation({ ledger, attemptId: attemptId.trim(), yfVersion: VERSION });
    const markdown = renderAttestationMarkdown(attestation);
    const jsonText = `${JSON.stringify(attestation, null, 2)}\n`;
    if (options.out) {
      const target = path.resolve(options.out);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, target.toLowerCase().endsWith(".md") ? markdown : jsonText, "utf8");
      write(`已写入 Attestation：${target}\n`);
    }
    write(options.json ? jsonText : markdown);
    return 0;
  } finally {
    ledger.close();
  }
}

export function runAttestVerify(file: string, options: AttestOptions = { cwd: process.cwd() }): number {
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path.resolve(file), "utf8")) as unknown;
  } catch (error) {
    throw new RuntimeError(`无法读取或解析 Attestation 文件 ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const attestation = verifyDeliveryAttestation(parsed);
  write(
    `✓ Attestation 校验通过：bundle=${attestation.bundleId} · digest=${attestation.digest} · task=${attestation.taskId}\n`,
  );
  return 0;
}
