import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sha256Hex } from "@yfcode/contracts";
import { RuntimeError } from "./errors.js";
import type { Redactor } from "./redactor.js";

export const ARTIFACT_PREFIX = "artifact://sha256/";
const HEX64 = /^[0-9a-f]{64}$/;

export interface ArtifactInfo {
  ref: string;
  sha256: string;
  size: number;
}

/** Extracts the hex digest from an `artifact://sha256/<hex>` reference. */
export function parseArtifactRef(ref: string): string {
  if (!ref.startsWith(ARTIFACT_PREFIX)) {
    throw new RuntimeError(`非法的 artifact 引用（缺少 ${ARTIFACT_PREFIX} 前缀）: ${ref}`);
  }
  const hex = ref.slice(ARTIFACT_PREFIX.length);
  if (!HEX64.test(hex)) {
    throw new RuntimeError(`非法的 artifact 引用（摘要必须是 64 位小写十六进制）: ${ref}`);
  }
  return hex;
}

export function artifactRefFor(hex: string): string {
  if (!HEX64.test(hex)) throw new RuntimeError(`非法的 sha256 摘要: ${hex}`);
  return `${ARTIFACT_PREFIX}${hex}`;
}

/**
 * Content-addressed artifact store: `~/.yf/artifacts/<sha256>`.
 * String payloads are passed through the redactor before hashing; binary payloads are stored as-is.
 */
export class ArtifactStore {
  readonly artifactsDir: string;
  readonly #redactor: Redactor;

  constructor(artifactsDir: string, redactor: Redactor) {
    this.artifactsDir = path.resolve(artifactsDir);
    this.#redactor = redactor;
    mkdirSync(this.artifactsDir, { recursive: true });
  }

  put(content: string | Uint8Array): ArtifactInfo {
    const bytes =
      typeof content === "string"
        ? Buffer.from(this.#redactor.redact(content), "utf8")
        : Buffer.from(content);
    const hex = sha256Hex(bytes);
    const target = path.join(this.artifactsDir, hex);
    if (!existsSync(target)) {
      const temp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(temp, bytes);
      try {
        renameSync(temp, target);
      } catch (error) {
        // Another process may have stored the same content concurrently; content-addressed so it is safe.
        if (!existsSync(target)) throw error;
      }
    }
    return { ref: artifactRefFor(hex), sha256: hex, size: bytes.byteLength };
  }

  has(ref: string): boolean {
    const hex = parseArtifactRef(ref);
    return existsSync(path.join(this.artifactsDir, hex));
  }

  get(ref: string): Buffer {
    const hex = parseArtifactRef(ref);
    const file = path.join(this.artifactsDir, hex);
    try {
      return readFileSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new RuntimeError(`找不到 artifact: ${ref}`);
      }
      throw error;
    }
  }

  readText(ref: string): string {
    return this.get(ref).toString("utf8");
  }
}
