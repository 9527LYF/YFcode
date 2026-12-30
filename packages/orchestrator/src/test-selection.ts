import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ProjectConfig } from "@yfcode/core";

export interface TestSelection {
  mode: "related" | "full";
  argv?: string[];
  selectedFiles: string[];
  skippedCount: number;
  reason?: string;
}

const TEST_OR_CONFIG = /(^|\/)(tests?|__tests__|spec)(\/|$)|\.(test|spec)\.[^.]+$|^(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lock|bun\.lockb|(vitest|vite|jest)\.config\.[^/]+|tsconfig[^/]*\.json)$/i;

function full(selectedFiles: string[], reason: string): TestSelection {
  return { mode: "full", selectedFiles, skippedCount: 0, reason };
}

function packageHasDependency(worktreePath: string, name: string): boolean {
  const file = path.join(worktreePath, "package.json");
  if (!existsSync(file)) return false;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
    return Boolean(parsed.dependencies?.[name] ?? parsed.devDependencies?.[name]);
  } catch {
    return false;
  }
}

export function planTestSelection(input: {
  commandName: string;
  commandArgv: readonly string[];
  changedFiles: readonly string[];
  projectConfig: ProjectConfig;
  worktreePath: string;
}): TestSelection {
  const config = input.projectConfig.verification.testSlimming;
  const files = input.changedFiles.map((file) => file.replace(/\\/g, "/"));
  if (!config || !config.enabled || config.strategy === "off") {
    return full(files, "testSlimming disabled");
  }
  if (config.fullTestPolicy === "always") return full(files, "fullTestPolicy=always");
  if (files.length === 0) return full(files, "empty change set");
  if (files.length > 20) return full(files, `too many changed files (${files.length} > 20)`);
  if (config.strategy === "related" && input.commandName !== "test") {
    return full(files, "related strategy only applies to test command");
  }
  if (input.commandName !== "test" && !/^vitest$|^jest$|\bvitest\b|\bjest\b|^go$/i.test(input.commandArgv.join(" "))) {
    return full(files, "command is not a supported test runner");
  }
  for (const file of files) {
    const base = path.posix.basename(file);
    if (TEST_OR_CONFIG.test(file) || TEST_OR_CONFIG.test(base) || file.startsWith("scripts/yf-gates/")) {
      return full(files, `test/config/lockfile changed: ${file}`);
    }
  }
  const base = path.basename(input.commandArgv[0] ?? "").toLowerCase().replace(/\.(cmd|exe)$/i, "");
  const joined = input.commandArgv.join(" ").toLowerCase();
  const hasVitest = base === "vitest" || joined.includes("vitest") || ((base === "pnpm" || base === "npm") && packageHasDependency(input.worktreePath, "vitest"));
  const hasJest = base === "jest" || joined.includes("jest") || ((base === "pnpm" || base === "npm") && packageHasDependency(input.worktreePath, "jest"));
  if (hasVitest) {
    if (base === "vitest") return { mode: "related", argv: ["vitest", "related", ...files, "--run"], selectedFiles: files, skippedCount: 0 };
    if (base === "pnpm") return { mode: "related", argv: ["pnpm", "exec", "vitest", "related", ...files, "--run"], selectedFiles: files, skippedCount: 0 };
    return { mode: "related", argv: ["npx", "vitest", "related", ...files, "--run"], selectedFiles: files, skippedCount: 0 };
  }
  if (hasJest) {
    if (base === "jest") return { mode: "related", argv: ["jest", "--findRelatedTests", ...files], selectedFiles: files, skippedCount: 0 };
    if (base === "pnpm") return { mode: "related", argv: ["pnpm", "exec", "jest", "--findRelatedTests", ...files], selectedFiles: files, skippedCount: 0 };
    return { mode: "related", argv: ["npx", "jest", "--findRelatedTests", ...files], selectedFiles: files, skippedCount: 0 };
  }
  if (base === "go" && input.commandArgv[1] === "test") {
    const goFiles = files.filter((file) => file.endsWith(".go"));
    if (goFiles.length === 0) return full(files, "go test slimming requires .go changes");
    const dirs = [...new Set(goFiles.map((file) => path.posix.dirname(file)))];
    return {
      mode: "related",
      argv: ["go", "test", ...dirs.map((dir) => (dir === "." ? "." : `./${dir}/...`))],
      selectedFiles: files,
      skippedCount: 0,
    };
  }
  return full(files, "unsupported test framework");
}
