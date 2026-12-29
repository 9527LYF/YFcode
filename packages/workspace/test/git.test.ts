import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeError, UsageError } from "@yfcode/core";
import { GitWorkspace } from "../src/index.js";

interface RepoFixture {
  base: string;
  repo: string;
  worktreesDir: string;
  guardDir: string;
  cleanup: () => void;
}

const fixtures: RepoFixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture.base, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-c", "user.name=tester", "-c", "user.email=tester@example.com", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function makeRepo(): RepoFixture {
  const base = mkdtempSync(path.join(tmpdir(), "yf-git-"));
  const repo = path.join(base, "repo");
  const worktreesDir = path.join(base, "worktrees");
  const guardDir = path.join(base, "guard");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  writeFileSync(path.join(repo, "README.md"), "# demo\n", "utf8");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, "src", "app.ts"), "export const value = 1;\n", "utf8");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "init"]);
  const fixture: RepoFixture = { base, repo, worktreesDir, guardDir, cleanup: () => rmSync(base, { recursive: true, force: true }) };
  fixtures.push(fixture);
  return fixture;
}

function workspaceFor(fixture: RepoFixture): GitWorkspace {
  return new GitWorkspace({ repoRoot: fixture.repo, worktreesDir: fixture.worktreesDir, guardDir: fixture.guardDir });
}

const RUN_ID = "run_aaaaaaaaaaaa";
const RUN_SHORT = "aaaa";

describe("GitWorkspace", () => {
  it("refuses non-repository directories and repositories without commits", () => {
    const base = mkdtempSync(path.join(tmpdir(), "yf-git-norepo-"));
    fixtures.push({ base, repo: base, worktreesDir: path.join(base, "wt"), guardDir: path.join(base, "g"), cleanup: () => rmSync(base, { recursive: true, force: true }) });
    expect(() => workspaceFor({ base, repo: base, worktreesDir: path.join(base, "wt"), guardDir: path.join(base, "g"), cleanup: () => {} })).toThrow(UsageError);

    const empty = mkdtempSync(path.join(tmpdir(), "yf-git-empty-"));
    const cleanup = () => rmSync(empty, { recursive: true, force: true });
    fixtures.push({ base: empty, repo: empty, worktreesDir: path.join(empty, "wt"), guardDir: path.join(empty, "g"), cleanup });
    git(empty, ["init", "-b", "main"]);
    const workspace = new GitWorkspace({ repoRoot: empty, worktreesDir: path.join(empty, "wt"), guardDir: path.join(empty, "g") });
    expect(() => workspace.getBaseCommit()).toThrow(RuntimeError);
  });

  it("refuses to run from a subdirectory of a repository", () => {
    const fixture = makeRepo();
    const sub = path.join(fixture.repo, "src");
    expect(() => new GitWorkspace({ repoRoot: sub, worktreesDir: fixture.worktreesDir, guardDir: fixture.guardDir })).toThrow(
      /仓库根目录/,
    );
  });

  it("creates an isolated attempt worktree and branch without touching the main checkout", () => {
    const fixture = makeRepo();
    const workspace = workspaceFor(fixture);
    const base = workspace.getBaseCommit();
    const mainHeadBefore = git(fixture.repo, ["rev-parse", "HEAD"]).stdout.trim();
    const wt = workspace.createAttemptWorktree({ baseCommit: base, runId: RUN_ID, taskId: "T1", attemptId: "attempt_1" });
    expect(wt.branch).toBe(`yf/${RUN_SHORT}/T1/attempt_1`);
    expect(wt.worktreePath).toContain(path.join(wt.repoHash, RUN_SHORT, "T1", "attempt_1"));
    expect(existsSync(path.join(wt.worktreePath, "README.md"))).toBe(true);
    expect(readFileSync(path.join(wt.worktreePath, "src", "app.ts"), "utf8")).toContain("value = 1");
    expect(git(fixture.repo, ["rev-parse", "HEAD"]).stdout.trim()).toBe(mainHeadBefore);
    expect(git(fixture.repo, ["branch", "--show-current"]).stdout.trim()).toBe("main");
    expect(git(fixture.repo, ["status", "--porcelain"]).stdout.trim()).toBe("");
  });

  it("collects uncommitted worker changes into a system commit with accurate diff stats", () => {
    const fixture = makeRepo();
    const workspace = workspaceFor(fixture);
    const base = workspace.getBaseCommit();
    const wt = workspace.createAttemptWorktree({ baseCommit: base, runId: RUN_ID, taskId: "T1", attemptId: "attempt_1" });
    writeFileSync(path.join(wt.worktreePath, "src", "app.ts"), "export const value = 2;\nexport const extra = true;\n", "utf8");
    writeFileSync(path.join(wt.worktreePath, "notes.txt"), "hello\nworld\n", "utf8");
    rmSync(path.join(wt.worktreePath, "README.md"));

    const collected = workspace.collectSubmission({
      contractId: "contract_T1_v1",
      attemptId: "attempt_1",
      workerKind: "native",
      baseCommit: base,
      branch: wt.branch,
      worktreePath: wt.worktreePath,
      summary: "改了 app.ts，新增 notes.txt，删除 README",
      durationMs: 123,
      tokens: { input: 10, output: 5 },
    });
    expect(collected.emptyDiff).toBe(false);
    const envelope = collected.envelope;
    expect(envelope.status).toBe("done");
    expect(envelope.baseCommit).toBe(base);
    expect(envelope.headCommit).not.toBe(base);
    expect(envelope.commits).toEqual([envelope.headCommit]);
    expect(envelope.summary).toContain("notes.txt");
    expect(envelope.tokens).toEqual({ input: 10, output: 5 });
    expect(git(wt.worktreePath, ["status", "--porcelain"]).stdout.trim()).toBe("");
    expect(git(wt.worktreePath, ["log", "-1", "--format=%s"]).stdout.trim()).toBe("yf: attempt attempt_1");
    // The user's checkout is still untouched.
    expect(readFileSync(path.join(fixture.repo, "src", "app.ts"), "utf8")).toBe("export const value = 1;\n");
    expect(existsSync(path.join(fixture.repo, "notes.txt"))).toBe(false);
    expect(existsSync(path.join(fixture.repo, "README.md"))).toBe(true);

    const byPath = new Map(envelope.changedFiles.map((file) => [file.path, file]));
    expect(byPath.get("src/app.ts")).toEqual({ path: "src/app.ts", status: "modified", additions: 2, deletions: 1 });
    expect(byPath.get("notes.txt")).toEqual({ path: "notes.txt", status: "added", additions: 2, deletions: 0 });
    expect(byPath.get("README.md")).toEqual({ path: "README.md", status: "deleted", additions: 0, deletions: 1 });

    const patch = workspace.diffPatch(base, envelope.headCommit!);
    expect(patch).toContain("+export const extra = true;");
    expect(patch).toContain("+hello");
  });

  it("keeps commits made by the worker itself and reports emptyDiff when nothing changed", () => {
    const fixture = makeRepo();
    const workspace = workspaceFor(fixture);
    const base = workspace.getBaseCommit();
    const wt = workspace.createAttemptWorktree({ baseCommit: base, runId: RUN_ID, taskId: "T1", attemptId: "attempt_1" });

    const empty = workspace.collectSubmission({
      contractId: "contract_T1_v1",
      attemptId: "attempt_1",
      workerKind: "native",
      baseCommit: base,
      branch: wt.branch,
      worktreePath: wt.worktreePath,
      summary: "nothing done",
      durationMs: 1,
    });
    expect(empty.emptyDiff).toBe(true);
    expect(empty.envelope.changedFiles).toEqual([]);
    expect(empty.envelope.commits).toEqual([]);

    writeFileSync(path.join(wt.worktreePath, "src", "app.ts"), "export const value = 3;\n", "utf8");
    git(wt.worktreePath, ["add", "-A"]);
    git(wt.worktreePath, ["commit", "-m", "worker commit"]);
    const workerCommit = git(wt.worktreePath, ["rev-parse", "HEAD"]).stdout.trim();
    const collected = workspace.collectSubmission({
      contractId: "contract_T1_v1",
      attemptId: "attempt_1",
      workerKind: "native",
      baseCommit: base,
      branch: wt.branch,
      worktreePath: wt.worktreePath,
      summary: "worker committed",
      durationMs: 1,
    });
    expect(collected.emptyDiff).toBe(false);
    expect(collected.envelope.headCommit).toBe(workerCommit);
    expect(collected.envelope.commits).toEqual([workerCommit]);
    expect(git(wt.worktreePath, ["log", "-1", "--format=%s"]).stdout.trim()).toBe("worker commit");
  });

  it("merges verified attempts into an isolated integration branch and reports conflicts without touching main", () => {
    const fixture = makeRepo();
    const workspace = workspaceFor(fixture);
    const base = workspace.getBaseCommit();
    const mainHead = git(fixture.repo, ["rev-parse", "HEAD"]).stdout.trim();

    const wt1 = workspace.createAttemptWorktree({ baseCommit: base, runId: RUN_ID, taskId: "T1", attemptId: "attempt_1" });
    writeFileSync(path.join(wt1.worktreePath, "src", "app.ts"), "export const value = 10;\n", "utf8");
    workspace.collectSubmission({
      contractId: "c1",
      attemptId: "attempt_1",
      workerKind: "native",
      baseCommit: base,
      branch: wt1.branch,
      worktreePath: wt1.worktreePath,
      summary: "first",
      durationMs: 1,
    });
    const firstMerge = workspace.mergeAttemptIntoIntegration({ runId: RUN_ID, baseCommit: base, branch: wt1.branch, attemptId: "attempt_1" });
    expect(firstMerge.ok).toBe(true);
    expect(firstMerge.conflict).toBe(false);
    expect(firstMerge.integrationBranch).toBe(`yf/integration/${RUN_SHORT}`);
    expect(firstMerge.mergeCommit).toBeTruthy();
    expect(readFileSync(path.join(firstMerge.integrationWorktreePath, "src", "app.ts"), "utf8")).toContain("value = 10");
    expect(git(firstMerge.integrationWorktreePath, ["log", "-1", "--format=%s"]).stdout.trim()).toBe("yf: merge attempt_1");
    // main checkout untouched
    expect(git(fixture.repo, ["rev-parse", "HEAD"]).stdout.trim()).toBe(mainHead);
    expect(readFileSync(path.join(fixture.repo, "src", "app.ts"), "utf8")).toContain("value = 1");

    // Second attempt from the same base modifies the same line -> conflict detected and aborted cleanly.
    const wt2 = workspace.createAttemptWorktree({ baseCommit: base, runId: RUN_ID, taskId: "T1", attemptId: "attempt_2" });
    writeFileSync(path.join(wt2.worktreePath, "src", "app.ts"), "export const value = 20;\n", "utf8");
    workspace.collectSubmission({
      contractId: "c2",
      attemptId: "attempt_2",
      workerKind: "native",
      baseCommit: base,
      branch: wt2.branch,
      worktreePath: wt2.worktreePath,
      summary: "second",
      durationMs: 1,
    });
    const conflict = workspace.mergeAttemptIntoIntegration({ runId: RUN_ID, baseCommit: base, branch: wt2.branch, attemptId: "attempt_2" });
    expect(conflict.ok).toBe(false);
    expect(conflict.conflict).toBe(true);
    expect(git(firstMerge.integrationWorktreePath, ["status", "--porcelain"]).stdout.trim()).toBe("");
    expect(readFileSync(path.join(firstMerge.integrationWorktreePath, "src", "app.ts"), "utf8")).toContain("value = 10");
  });
});
