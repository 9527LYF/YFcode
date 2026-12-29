import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { PathOutsideError } from "./errors.js";

export interface ResolvedPath {
  root: string;
  realRoot: string;
  absolutePath: string;
  /** POSIX-style path relative to the workspace root ("" for the root itself). */
  relativePath: string;
}

/**
 * Resolves `target` relative to `root` and guarantees that both the lexical path and the
 * real path (after following symlinks / junctions / 8.3 names) stay inside the workspace root.
 */
export function resolveInsideRoot(root: string, target: string): ResolvedPath {
  const absoluteRoot = path.resolve(root);
  const realRoot = realpathSync(absoluteRoot);
  const absolutePath = path.resolve(absoluteRoot, target);
  const rel = path.relative(absoluteRoot, absolutePath);
  if (rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))) {
    throw new PathOutsideError(`路径越出工作区: ${target}`);
  }

  // Follow the deepest existing ancestor to catch symlinks/junctions pointing outside the root.
  let probe = absolutePath;
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = realpathSync(probe);
  const relReal = path.relative(realRoot, realProbe);
  if (relReal !== "" && (relReal.startsWith("..") || path.isAbsolute(relReal))) {
    throw new PathOutsideError(`路径经由链接指向工作区外: ${target}`);
  }

  return {
    root: absoluteRoot,
    realRoot,
    absolutePath,
    relativePath: rel === "" ? "" : rel.split(path.sep).join("/"),
  };
}

export function isInsideRoot(root: string, target: string): boolean {
  try {
    resolveInsideRoot(root, target);
    return true;
  } catch (error) {
    if (error instanceof PathOutsideError) return false;
    throw error;
  }
}

/** True when a root-relative POSIX path points at git internals (`.git`, `.git/config`, ...). */
export function isGitMetadataPath(relativePath: string): boolean {
  return relativePath === ".git" || relativePath.startsWith(".git/");
}
