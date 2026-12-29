import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "@yfcode/contracts";
import { artifactRefFor, ArtifactStore, parseArtifactRef, Redactor, RuntimeError } from "../src/index.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "yf-artifacts-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("artifact references", () => {
  it("round-trips a valid ref and rejects malformed ones", () => {
    const hex = "a".repeat(64);
    expect(parseArtifactRef(artifactRefFor(hex))).toBe(hex);
    expect(() => parseArtifactRef("https://example.com/x")).toThrow(RuntimeError);
    expect(() => parseArtifactRef(`artifact://sha256/${"A".repeat(64)}`)).toThrow(RuntimeError);
    expect(() => parseArtifactRef(`artifact://sha256/${"a".repeat(63)}`)).toThrow(RuntimeError);
  });
});

describe("ArtifactStore", () => {
  it("redacts secrets in string payloads before hashing and stores them content-addressed", () => {
    const dir = tempDir();
    const redactor = new Redactor().register("sk-canary-secret-123");
    const store = new ArtifactStore(dir, redactor);
    const info = store.put("token=sk-canary-secret-123\n");
    const expected = Buffer.from("token=[REDACTED]\n", "utf8");

    expect(info.sha256).toBe(sha256Hex(expected));
    expect(info.ref).toBe(`artifact://sha256/${info.sha256}`);
    expect(info.size).toBe(expected.byteLength);
    expect(store.has(info.ref)).toBe(true);
    expect(store.get(info.ref).equals(expected)).toBe(true);
    expect(store.readText(info.ref)).not.toContain("sk-canary-secret-123");
    expect(store.readText(info.ref)).toContain("[REDACTED]");
  });

  it("deduplicates identical content", () => {
    const store = new ArtifactStore(tempDir(), new Redactor());
    const first = store.put("same");
    const second = store.put("same");
    expect(second).toEqual(first);
  });

  it("stores binary payloads as-is", () => {
    const redactor = new Redactor().register("sk-canary-secret-123");
    const store = new ArtifactStore(tempDir(), redactor);
    const bytes = Buffer.from([0, 1, 2, 255]);
    const info = store.put(bytes);
    expect(info.sha256).toBe(sha256Hex(bytes));
    expect(store.get(info.ref).equals(bytes)).toBe(true);
  });

  it("throws a readable error for missing or malformed refs", () => {
    const store = new ArtifactStore(tempDir(), new Redactor());
    const missing = artifactRefFor("f".repeat(64));
    expect(store.has(missing)).toBe(false);
    expect(() => store.get(missing)).toThrow(/找不到 artifact/);
    expect(() => store.get("nope")).toThrow(RuntimeError);
  });
});
