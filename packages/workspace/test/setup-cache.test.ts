import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeSetupCacheKey, discoverDependencyDirs, SetupCache } from "../src/index.js";

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "yf-cache-"));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

describe("SetupCache", () => {
  it("computes a deterministic key from platform, setup argv, lockfiles and workspace manifests only", () => {
    const worktree = tempDir();
    write(path.join(worktree, "package.json"), '{"name":"root"}\n');
    write(path.join(worktree, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    write(path.join(worktree, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    write(path.join(worktree, "packages", "a", "package.json"), '{"name":"a"}\n');
    write(path.join(worktree, "src", "index.ts"), "export const a = 1;\n");

    const key = computeSetupCacheKey(worktree, ["pnpm", "install"]);
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(computeSetupCacheKey(worktree, ["pnpm", "install"])).toBe(key);
    expect(computeSetupCacheKey(worktree, ["pnpm", "install", "--frozen-lockfile"])).not.toBe(key);

    // Source-only changes do not invalidate install results.
    write(path.join(worktree, "src", "index.ts"), "export const a = 2;\n");
    expect(computeSetupCacheKey(worktree, ["pnpm", "install"])).toBe(key);

    // Lockfile and nested workspace manifest changes do.
    write(path.join(worktree, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters: {}\n");
    const lockKey = computeSetupCacheKey(worktree, ["pnpm", "install"]);
    expect(lockKey).not.toBe(key);
    write(path.join(worktree, "packages", "a", "package.json"), '{"name":"a","dependencies":{"x":"1"}}\n');
    expect(computeSetupCacheKey(worktree, ["pnpm", "install"])).not.toBe(lockKey);
  });

  it("discovers root and workspace-package node_modules directories without descending into them", () => {
    const worktree = tempDir();
    write(path.join(worktree, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    write(path.join(worktree, "node_modules", "dep", "node_modules", "nested", "index.js"), "");
    write(path.join(worktree, "packages", "a", "node_modules", "dep", "index.js"), "");
    write(path.join(worktree, "packages", "b", "src", "index.js"), "");
    expect(discoverDependencyDirs(worktree)).toEqual(["node_modules", "packages/a/node_modules"]);
  });

  it("saves dependency trees and restores them into a fresh worktree, remapping links to the new root", () => {
    const source = tempDir();
    const dest = tempDir();
    const cache = new SetupCache(path.join(tempDir(), "cache"));
    const repoHash = "deadbeef";
    const key = "abc123";

    write(path.join(source, "packages", "ws", "index.js"), "module.exports = 'workspace';\n");
    write(path.join(source, "node_modules", ".pnpm", "dep@1", "node_modules", "dep", "index.js"), "module.exports = 7;\n");

    // A Windows junction (or POSIX absolute symlink) models pnpm/workspace links whose target is
    // outside the node_modules tree; restoring must retarget them at the new worktree root.
    const linkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(path.join(source, "packages", "ws"), path.join(source, "node_modules", "ws"), linkType);
    symlinkSync(
      path.join(source, "node_modules", ".pnpm", "dep@1", "node_modules", "dep"),
      path.join(source, "node_modules", "dep"),
      linkType,
    );

    const saved = cache.save(repoHash, key, source, ["pnpm", "install"]);
    expect(saved.saved).toBe(true);
    expect(saved.dirs).toEqual(["node_modules"]);
    expect(cache.has(repoHash, key)).toBe(true);

    write(path.join(dest, "packages", "ws", "index.js"), "module.exports = 'new workspace';\n");
    const restored = cache.restore(repoHash, key, dest);
    expect(restored.restored).toBe(true);
    expect(restored.dirs).toEqual(["node_modules"]);
    expect(readFileSync(path.join(dest, "node_modules", ".pnpm", "dep@1", "node_modules", "dep", "index.js"), "utf8")).toContain("7");
    expect(readFileSync(path.join(dest, "node_modules", "dep", "index.js"), "utf8")).toContain("7");
    expect(lstatSync(path.join(dest, "node_modules", "ws")).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(dest, "node_modules", "ws", "index.js"), "utf8")).toContain("new workspace");
  });

  it("returns a structured miss on missing or corrupt cache entries without leaving partial directories", () => {
    const source = tempDir();
    const dest = tempDir();
    const cache = new SetupCache(path.join(tempDir(), "cache"));
    write(path.join(source, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    const key = "corrupt";
    expect(cache.restore("repohash", key, dest).restored).toBe(false);
    expect(cache.save("repohash", key, source, ["pnpm", "install"]).saved).toBe(true);

    const entry = cache.entryDir("repohash", key);
    const meta = JSON.parse(readFileSync(path.join(entry, "meta.json"), "utf8")) as { dirs: string[] };
    meta.dirs.push("packages/a/node_modules");
    writeFileSync(path.join(entry, "meta.json"), JSON.stringify(meta), "utf8");

    const failed = cache.restore("repohash", key, dest);
    expect(failed.restored).toBe(false);
    expect(failed.error).toContain("packages/a/node_modules");
    expect(existsSync(path.join(dest, "node_modules"))).toBe(false);
  });
});
