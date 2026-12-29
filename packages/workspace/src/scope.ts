import picomatch from "picomatch";

export interface ScopeCheckResult {
  withinAllowed: boolean;
  violations: string[];
  touchedProtected: string[];
}

function normalize(pathValue: string): string {
  return pathValue.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Deterministic scope check: every changed path must fall inside `allowedPaths` and must not match
 * any protected pattern (contract mustNotEdit + project protectedPaths).
 */
export function checkScope(
  changedPaths: readonly string[],
  allowedPaths: readonly string[],
  protectedPatterns: readonly string[],
): ScopeCheckResult {
  const globOptions = { dot: true, nocase: process.platform === "win32" };
  const allowedMatchers = allowedPaths.map((pattern) => picomatch(pattern, globOptions));
  const protectedMatchers = protectedPatterns.map((pattern) => picomatch(pattern, globOptions));
  const violations = new Set<string>();
  const touchedProtected = new Set<string>();
  for (const rawPath of changedPaths) {
    const pathValue = normalize(rawPath);
    if (pathValue.split("/").includes("..") || !allowedMatchers.some((matcher) => matcher(pathValue))) {
      violations.add(pathValue);
    }
    if (protectedMatchers.some((matcher) => matcher(pathValue))) {
      touchedProtected.add(pathValue);
    }
  }
  return {
    withinAllowed: violations.size === 0,
    violations: [...violations].sort(),
    touchedProtected: [...touchedProtected].sort(),
  };
}
