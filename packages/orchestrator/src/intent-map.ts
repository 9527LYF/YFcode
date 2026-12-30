import type {
  ChangedFile,
  IntentClause,
  IntentHunk,
  IntentMap,
  IntentScopeRisk,
  ScopeCheck,
  TaskContract,
} from "@yfcode/contracts";
import type { ProjectConfig } from "@yfcode/core";
import { checkScope } from "@yfcode/workspace";

export interface PatchHunk extends IntentHunk {
  added: number;
  deleted: number;
  text: string;
}

/** Deterministic parser for unified `git diff` patches. */
export function parsePatchHunks(patch: string): PatchHunk[] {
  const hunks: PatchHunk[] = [];
  let currentFile = "";
  let fileIndex = 0;
  let hunkStart: string | null = null;
  let buffer: string[] = [];
  let added = 0;
  let deleted = 0;
  const flush = (): void => {
    if (!currentFile || hunkStart === null) return;
    const text = buffer.join("\n");
    const firstChanged = buffer.find((line) => line.startsWith("+") || line.startsWith("-")) ?? hunkStart;
    hunks.push({
      file: currentFile,
      hunkId: `${currentFile}#${fileIndex}`,
      summary: `${hunkStart} ${firstChanged.slice(0, 120)}`.trim(),
      added,
      deleted,
      text,
    });
    fileIndex += 1;
    hunkStart = null;
    buffer = [];
    added = 0;
    deleted = 0;
  };
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      flush();
      fileIndex = 0;
      const match = line.match(/ b\/(.+)$/);
      currentFile = match?.[1] ?? "";
      continue;
    }
    if (line.startsWith("@@")) {
      flush();
      hunkStart = line;
      continue;
    }
    if (hunkStart !== null) {
      buffer.push(line);
      if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
      if (line.startsWith("-") && !line.startsWith("---")) deleted += 1;
    }
  }
  flush();
  return hunks;
}

function terms(text: string): Set<string> {
  const output = new Set<string>();
  for (const word of text.toLowerCase().match(/[a-z0-9_./-]{3,}/g) ?? []) output.add(word);
  const cjk = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjk) {
    for (let index = 0; index < run.length - 1; index++) output.add(run.slice(index, index + 2));
  }
  return output;
}

export interface BuildIntentMapInput {
  contract: TaskContract;
  attemptId: string;
  evidenceId: string;
  patch: string;
  changedFiles: readonly ChangedFile[];
  scopeCheck: ScopeCheck;
  projectConfig: ProjectConfig;
  integrityViolations?: readonly string[];
  createdAt: string;
}

export function buildIntentMap(input: BuildIntentMapInput): IntentMap {
  const clauseTexts =
    input.contract.inputs.acceptanceClauses && input.contract.inputs.acceptanceClauses.length > 0
      ? input.contract.inputs.acceptanceClauses
      : [input.contract.goal, input.contract.title, input.contract.inputs.brief].filter((text) => text.trim().length > 0);
  const clauses: IntentClause[] = clauseTexts.map((text, index) => ({
    id: `C${index + 1}`,
    text,
    status: "not_addressed",
    hunks: [],
    evidenceRefs: [input.evidenceId],
  }));
  const clauseTerms = clauses.map((clause) => terms(clause.text));
  const hunks = parsePatchHunks(input.patch);
  const unmappedHunks: IntentMap["unmappedHunks"] = [];
  for (const hunk of hunks) {
    const hunkTerms = terms(`${hunk.file} ${hunk.summary}`);
    let bestIndex = -1;
    let bestScore = 0;
    for (let index = 0; index < clauseTerms.length; index++) {
      let score = 0;
      for (const term of hunkTerms) {
        if (clauseTerms[index]!.has(term)) score += 1;
      }
      // Path mentions in clause text are a strong deterministic signal.
      if (clauseTerms[index]!.has(hunk.file.toLowerCase())) score += 5;
      if (score > bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    }
    if (bestIndex >= 0 && bestScore > 0) {
      clauses[bestIndex]!.hunks.push({ file: hunk.file, hunkId: hunk.hunkId, summary: hunk.summary });
    } else {
      unmappedHunks.push({ file: hunk.file, hunkId: hunk.hunkId, reason: "未找到与验收条款匹配的关键词/路径" });
    }
  }
  for (const clause of clauses) {
    clause.status = clause.hunks.length > 0 ? "satisfied" : "not_addressed";
  }
  const scopeRisks: IntentScopeRisk[] = [];
  for (const violation of input.scopeCheck.violations) {
    scopeRisks.push({ type: "outside_scope", detail: violation });
  }
  for (const protectedPath of input.scopeCheck.touchedProtected) {
    scopeRisks.push({ type: "protected_path", detail: protectedPath });
  }
  for (const violation of input.integrityViolations ?? []) {
    if (violation.startsWith("test_weakened:")) {
      scopeRisks.push({ type: "test_weakened", detail: violation.slice("test_weakened:".length) });
    }
  }
  const totalLines = input.changedFiles.reduce((sum, file) => sum + file.additions + file.deletions, 0);
  if (input.changedFiles.length > 20 || totalLines > 300) {
    scopeRisks.push({
      type: "large_change",
      detail: `${input.changedFiles.length} 个文件、${totalLines} 行改动`,
    });
  }
  if (input.projectConfig.riskPaths.length > 0) {
    for (const file of input.changedFiles) {
      if (checkScope([file.path], input.projectConfig.riskPaths, []).withinAllowed) {
        scopeRisks.push({ type: "high_risk_path", detail: file.path });
      }
    }
  }
  return {
    taskId: input.contract.taskId,
    attemptId: input.attemptId,
    clauses,
    unmappedHunks,
    scopeRisks,
    generatedBy: "deterministic",
    createdAt: input.createdAt,
  };
}

export function renderIntentMap(map: IntentMap): string {
  const lines: string[] = [
    `── IntentMap · ${map.taskId} · ${map.attemptId}（${map.generatedBy}）────────────────`,
  ];
  for (const clause of map.clauses) {
    lines.push(`[${clause.id}] ${clause.status} — ${clause.text}`);
    if (clause.hunks.length === 0) lines.push("  （未映射到任何 hunk）");
    for (const hunk of clause.hunks) lines.push(`  ${hunk.hunkId} · ${hunk.summary}`);
  }
  lines.push(`未映射 hunks（${map.unmappedHunks.length}）:`);
  if (map.unmappedHunks.length === 0) lines.push("  （无）");
  for (const hunk of map.unmappedHunks) lines.push(`  ${hunk.hunkId} · ${hunk.reason}`);
  lines.push(`范围/完整性风险（${map.scopeRisks.length}）:`);
  if (map.scopeRisks.length === 0) lines.push("  （无）");
  for (const risk of map.scopeRisks) lines.push(`  ${risk.type}: ${risk.detail}`);
  return lines.join("\n");
}
