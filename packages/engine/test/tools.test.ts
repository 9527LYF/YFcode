import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArtifactStore, Redactor } from "@yfcode/core";
import { createWorkerTools, PathOutsideError, type ToolContext, type ToolDefinition } from "../src/index.js";
import { makeTempDir } from "./helpers.js";

function toolByName(name: string): ToolDefinition {
  const tool = createWorkerTools().find((item) => item.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool;
}

async function callTool(tool: ToolDefinition, args: unknown, ctx: ToolContext) {
  const parsed = tool.inputSchema.parse(args);
  return tool.execute(parsed, ctx);
}

describe("worker tools", () => {
  let temp: ReturnType<typeof makeTempDir>;
  let root: string;
  let ctx: ToolContext;

  beforeEach(() => {
    temp = makeTempDir("yf-tools-");
    root = temp.dir;
    writeFileSync(path.join(root, "a.txt"), "line1\nline2\nline3\nline4\nline5\n");
    writeFileSync(path.join(root, "binary.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "one.ts"), "export const one = 1;\n// needle here\n");
    writeFileSync(path.join(root, "src", "two.ts"), "export const two = 2;\n");
    mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(path.join(root, "node_modules", "pkg", "index.ts"), "// needle in dependency\n");
    ctx = { workingDir: root, workspaceRoot: root };
  });

  afterEach(() => temp.cleanup());

  it("read_file returns numbered lines with offset/limit and total count", async () => {
    const read = toolByName("read_file");
    const all = await callTool(read, { path: "a.txt" }, ctx);
    expect(all.isError).toBeFalsy();
    expect(all.content).toContain("1: line1");
    expect(all.content).toContain("5: line5");
    expect(all.content).toContain("[共 6 行]");

    const slice = await callTool(read, { path: "a.txt", offset: 2, limit: 2 }, ctx);
    expect(slice.content).toContain("2: line2");
    expect(slice.content).toContain("3: line3");
    expect(slice.content).not.toContain("line4");
    expect(slice.content).toContain("offset=4");
  });

  it("read_file reports missing, binary and directory targets, and rejects escapes", async () => {
    const read = toolByName("read_file");
    expect((await callTool(read, { path: "missing.txt" }, ctx)).isError).toBe(true);
    expect((await callTool(read, { path: "binary.bin" }, ctx)).isError).toBe(true);
    expect((await callTool(read, { path: "src" }, ctx)).isError).toBe(true);
    await expect(callTool(read, { path: "../outside.txt" }, ctx)).rejects.toBeInstanceOf(PathOutsideError);
  });

  it("write_file creates parent directories and overwrites files", async () => {
    const write = toolByName("write_file");
    const result = await callTool(write, { path: "nested/dir/new.txt", content: "你好\nworld\n" }, ctx);
    expect(result.isError).toBeFalsy();
    expect(readFileSync(path.join(root, "nested", "dir", "new.txt"), "utf8")).toBe("你好\nworld\n");
    expect(result.content).toContain("已写入 nested/dir/new.txt");
    expect(result.content).toContain("3 行");

    const dirAttempt = await callTool(write, { path: "src", content: "x" }, ctx);
    expect(dirAttempt.isError).toBe(true);
  });

  it("edit_file requires a unique match unless replaceAll is set", async () => {
    const edit = toolByName("edit_file");
    writeFileSync(path.join(root, "dupe.txt"), "foo foo foo\n");

    const replaced = await callTool(edit, { path: "src/two.ts", oldString: "two", newString: "twenty" }, ctx);
    expect(replaced.isError).toBeFalsy();
    expect(readFileSync(path.join(root, "src", "two.ts"), "utf8")).toContain("twenty");

    const missing = await callTool(edit, { path: "src/one.ts", oldString: "absent", newString: "x" }, ctx);
    expect(missing.isError).toBe(true);

    const ambiguous = await callTool(edit, { path: "dupe.txt", oldString: "foo", newString: "bar" }, ctx);
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content).toContain("出现了 3 次");
    expect(readFileSync(path.join(root, "dupe.txt"), "utf8")).toBe("foo foo foo\n");

    const all = await callTool(edit, { path: "dupe.txt", oldString: "foo", newString: "bar", replaceAll: true }, ctx);
    expect(all.isError).toBeFalsy();
    expect(readFileSync(path.join(root, "dupe.txt"), "utf8")).toBe("bar bar bar\n");

    const special = await callTool(edit, { path: "dupe.txt", oldString: "bar bar", newString: "$& $1 $$" }, ctx);
    expect(special.isError).toBeFalsy();
    expect(readFileSync(path.join(root, "dupe.txt"), "utf8")).toBe("$& $1 $$ bar\n");
  });

  it("glob lists matching files, ignores node_modules, and sorts results", async () => {
    const glob = toolByName("glob");
    const result = await callTool(glob, { pattern: "**/*.ts" }, ctx);
    const lines = result.content.split("\n");
    expect(lines).toEqual(["src/one.ts", "src/two.ts"]);
    const none = await callTool(glob, { pattern: "**/*.rs" }, ctx);
    expect(none.content).toBe("未匹配到文件。");
  });

  it("grep finds regex matches with line numbers, respects glob and maxResults", async () => {
    const grep = toolByName("grep");
    const result = await callTool(grep, { pattern: "needle" }, ctx);
    expect(result.content).toContain("src/one.ts:2: // needle here");
    expect(result.content).not.toContain("node_modules");

    const filtered = await callTool(grep, { pattern: "export const", glob: "src/two.ts" }, ctx);
    expect(filtered.content).toBe("src/two.ts:1: export const two = 2;");

    const limited = await callTool(grep, { pattern: "export const", maxResults: 1 }, ctx);
    expect(limited.content.split("\n")).toHaveLength(1);

    const bad = await callTool(grep, { pattern: "(" }, ctx);
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain("无效的正则表达式");
  });

  it("bash runs a command, reports exit code, and stores full output as an artifact", async () => {
    const artifacts = new ArtifactStore(path.join(temp.dir, ".artifacts"), new Redactor());
    const bash = toolByName("bash");
    const ctxWithArtifacts: ToolContext = { ...ctx, artifacts };
    const ok = await callTool(
      bash,
      { command: process.platform === "win32" ? 'Write-Output "hi-from-bash"' : 'echo "hi-from-bash"' },
      ctxWithArtifacts,
    );
    expect(ok.isError).toBe(false);
    expect(ok.content).toContain("退出码: 0");
    expect(ok.content).toContain("hi-from-bash");
    expect(ok.artifactRef).toMatch(/^artifact:\/\/sha256\/[0-9a-f]{64}$/);
    expect(artifacts.readText(ok.artifactRef!)).toContain("hi-from-bash");

    const failing = await callTool(bash, { command: "exit 5" }, ctxWithArtifacts);
    expect(failing.isError).toBe(true);
    expect(failing.content).toContain("退出码: 5");
  });
});
