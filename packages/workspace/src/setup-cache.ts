import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { sha256Hex } from "@yfcode/contracts";

export const SETUP_CACHE_VERSION = 1;
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo", "coverage"]);
const KEY_FILES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "uv.lock",
  "poetry.lock",
  "Cargo.lock",
  "composer.lock",
  "Gemfile.lock",
  "pnpm-workspace.yaml",
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
]);

function toPosix(relativePath: string): string {
  return relativePath.split(path.sep).join("/");
}

/**
 * Deterministic cache key for a worktree's dependency state: platform, arch, Node version,
 * the setup argv, and the contents of lockfiles / workspace manifests in the worktree.
 */
export function computeSetupCacheKey(worktreePath: string, setupArgv: readonly string[]): string {
  const root = path.resolve(worktreePath);
  const files: string[] = [];
  const walk = (dir: string, relative: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relPath = relative.length > 0 ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), relPath);
      } else if (entry.isFile() && KEY_FILES.has(entry.name)) {
        files.push(relPath);
      }
    }
  };
  if (existsSync(root)) walk(root, "");
  files.sort();
  const material = [
    `v${SETUP_CACHE_VERSION}`,
    process.platform,
    process.arch,
    process.version,
    JSON.stringify(setupArgv),
    ...files.map((relative) => `${relative}:${sha256Hex(readFileSync(path.join(root, relative)))}`),
  ];
  return sha256Hex(material.join("\n")).slice(0, 32);
}

/** Lists top-level dependency directories (`node_modules` at repo root and in workspace packages), POSIX-relative. */
export function discoverDependencyDirs(worktreePath: string): string[] {
  const root = path.resolve(worktreePath);
  const dirs: string[] = [];
  const walk = (dir: string, relative: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (!entry.isDirectory()) continue;
      const relPath = relative.length > 0 ? `${relative}/${entry.name}` : entry.name;
      if (entry.name === "node_modules") {
        dirs.push(relPath);
        continue; // never descend into node_modules (its .pnpm entries are internal)
      }
      if (IGNORED_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), relPath);
    }
  };
  if (existsSync(root)) walk(root, "");
  return dirs.sort();
}

function isInside(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Recursively copies a dependency tree, preserving symlinks (including pnpm's relative `.pnpm` links and
 * workspace links) and remapping absolute symlink targets that lived inside `sourceBase` to `destBase`.
 */
export function cloneDependencyTree(sourceRoot: string, destRoot: string, sourceBase: string, destBase: string): void {
  const pendingSymlinks: Array<{ src: string; dest: string }> = [];
  const clone = (srcDir: string, destDir: string): void => {
    mkdirSync(destDir, { recursive: true });
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      const src = path.join(srcDir, entry.name);
      const dest = path.join(destDir, entry.name);
      const stat = lstatSync(src);
      if (stat.isSymbolicLink()) {
        // Directory/file targets are created first (two-pass) so Windows junctions can always
        // point at an existing target, even when readdir visits the link before its target.
        pendingSymlinks.push({ src, dest });
      } else if (stat.isDirectory()) {
        clone(src, dest);
      } else if (stat.isFile()) {
        copyFileSync(src, dest);
      }
    }
  };
  clone(path.resolve(sourceRoot), path.resolve(destRoot));
  for (const link of pendingSymlinks) {
    cloneSymlink(link.src, link.dest, sourceBase, destBase);
  }
}

function cloneSymlink(src: string, dest: string, sourceBase: string, destBase: string): void {
  const rawTarget = readlinkSync(src);
  const absoluteRaw = path.isAbsolute(rawTarget);
  const resolvedSourceTarget = absoluteRaw ? path.resolve(rawTarget) : path.resolve(path.dirname(src), rawTarget);
  let targetIsDir = true;
  try {
    targetIsDir = statSync(resolvedSourceTarget).isDirectory();
  } catch {
    // pnpm directory links usually target an existing directory; default to directory links.
    targetIsDir = true;
  }

  if (process.platform !== "win32") {
    let target = rawTarget;
    if (absoluteRaw && isInside(sourceBase, resolvedSourceTarget)) {
      target = path.join(destBase, path.relative(sourceBase, resolvedSourceTarget));
    }
    symlinkSync(target, dest, targetIsDir ? "dir" : "file");
    return;
  }

  // Windows: preserve relative links when possible (matches pnpm layout); otherwise use junctions with an absolute target.
  if (!absoluteRaw) {
    try {
      symlinkSync(rawTarget, dest, targetIsDir ? "dir" : "file");
      return;
    } catch {
      // Fall back to an absolute junction/file symlink below.
    }
  }
  let mappedTarget: string;
  if (absoluteRaw) {
    mappedTarget = isInside(sourceBase, resolvedSourceTarget)
      ? path.join(destBase, path.relative(sourceBase, resolvedSourceTarget))
      : resolvedSourceTarget;
  } else {
    mappedTarget = path.resolve(path.dirname(dest), rawTarget);
  }
  try {
    symlinkSync(mappedTarget, dest, targetIsDir ? "junction" : "file");
  } catch (error) {
    if (!targetIsDir && existsSync(resolvedSourceTarget)) {
      copyFileSync(resolvedSourceTarget, dest);
      return;
    }
    throw error;
  }
}

export interface SetupCacheMeta {
  version: number;
  key: string;
  createdAt: string;
  setupArgv: string[];
  dirs: string[];
}

export interface SetupCacheRestoreResult {
  restored: boolean;
  dirs: string[];
  durationMs: number;
  error?: string;
}

export interface SetupCacheSaveResult {
  saved: boolean;
  dirs: string[];
}

/**
 * Local dependency setup cache under `~/.yf/setup-cache/<repoHash>/<key>/`:
 * after a successful setup command, the worktree's dependency directories (node_modules trees) are snapshotted;
 * later attempts with the same key restore those directories instantly instead of re-running setup.
 */
export class SetupCache {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
  }

  entryDir(repoHash: string, key: string): string {
    return path.join(this.rootDir, repoHash, key);
  }

  has(repoHash: string, key: string): boolean {
    return existsSync(path.join(this.entryDir(repoHash, key), "meta.json"));
  }

  save(repoHash: string, key: string, worktreePath: string, setupArgv: readonly string[]): SetupCacheSaveResult {
    const root = path.resolve(worktreePath);
    const dirs = discoverDependencyDirs(root);
    if (dirs.length === 0) return { saved: false, dirs: [] };
    const entryDir = this.entryDir(repoHash, key);
    if (this.has(repoHash, key)) return { saved: true, dirs };
    mkdirSync(path.dirname(entryDir), { recursive: true });
    const tmp = `${entryDir}.tmp-${process.pid}-${Date.now()}`;
    rmSync(tmp, { recursive: true, force: true });
    try {
      const treeDir = path.join(tmp, "tree");
      // Symlinks created in the snapshot must point at the final cache location (entryDir), not
      // at the temporary staging directory that is renamed into place below.
      const finalTreeDir = path.join(entryDir, "tree");
      mkdirSync(treeDir, { recursive: true });
      for (const dir of dirs) {
        const source = path.join(root, dir);
        const dest = path.join(treeDir, dir);
        mkdirSync(path.dirname(dest), { recursive: true });
        cloneDependencyTree(source, dest, root, finalTreeDir);
      }
      const meta: SetupCacheMeta = {
        version: SETUP_CACHE_VERSION,
        key,
        createdAt: new Date().toISOString(),
        setupArgv: [...setupArgv],
        dirs,
      };
      writeFileSync(path.join(tmp, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
      try {
        renameSync(tmp, entryDir);
      } catch (error) {
        if (this.has(repoHash, key)) {
          rmSync(tmp, { recursive: true, force: true });
          return { saved: true, dirs };
        }
        throw error;
      }
      return { saved: true, dirs };
    } catch (error) {
      rmSync(tmp, { recursive: true, force: true });
      throw error;
    }
  }

  restore(repoHash: string, key: string, worktreePath: string): SetupCacheRestoreResult {
    const started = Date.now();
    const entryDir = this.entryDir(repoHash, key);
    const metaFile = path.join(entryDir, "meta.json");
    if (!existsSync(metaFile)) return { restored: false, dirs: [], durationMs: Date.now() - started };
    const root = path.resolve(worktreePath);
    const restored: string[] = [];
    const createdDirs: string[] = [];
    try {
      const meta = JSON.parse(readFileSync(metaFile, "utf8")) as SetupCacheMeta;
      if (meta.version !== SETUP_CACHE_VERSION || !Array.isArray(meta.dirs)) {
        return { restored: false, dirs: [], durationMs: Date.now() - started, error: "setup cache meta version mismatch" };
      }
      const treeDir = path.join(entryDir, "tree");
      for (const dir of meta.dirs) {
        const source = path.join(treeDir, dir);
        if (!existsSync(source)) throw new Error(`cache entry is missing ${dir}`);
        const dest = path.join(root, dir);
        if (existsSync(dest)) throw new Error(`worktree already has ${dir}`);
        mkdirSync(path.dirname(dest), { recursive: true });
        createdDirs.push(dir);
        cloneDependencyTree(source, dest, treeDir, root);
        restored.push(dir);
      }
      return { restored: true, dirs: restored, durationMs: Date.now() - started };
    } catch (error) {
      // Best-effort cleanup: a failure while cloning inside the current directory can leave
      // a partial tree not yet listed in `restored`. Only remove directories created from cache.
      for (const dir of createdDirs) rmSync(path.join(root, dir), { recursive: true, force: true });
      return {
        restored: false,
        dirs: [],
        durationMs: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

/** Converts a relative path to POSIX form (exported for cache metadata/tests). */
export function toPosixPath(relativePath: string): string {
  return toPosix(relativePath);
}
