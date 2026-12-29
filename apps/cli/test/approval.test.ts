import { describe, expect, it } from "vitest";
import type { ApprovalRequest } from "@yfcode/engine";
import { createInteractiveApprover } from "../src/approval.js";
import type { LinePrompter } from "../src/terminal.js";

class FakePrompter implements LinePrompter {
  readonly prompts: string[] = [];
  constructor(private readonly answers: Array<string | null>) {}
  async question(prompt: string): Promise<string | null> {
    this.prompts.push(prompt);
    return this.answers.shift() ?? null;
  }
  close(): void {}
}

function request(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    toolName: "bash",
    command: "pnpm test",
    reason: "执行命令需要人工确认",
    danger: false,
    cacheKey: "pnpm test",
    ...overrides,
  };
}

describe("createInteractiveApprover", () => {
  it("[a] allows once, [s] remembers a cacheable simple command class", async () => {
    const out: string[] = [];
    const once = await createInteractiveApprover(new FakePrompter(["a"]), (chunk) => out.push(chunk))(request());
    expect(once).toBe("allow_once");
    const session = await createInteractiveApprover(new FakePrompter(["s"]), (chunk) => out.push(chunk))(request());
    expect(session).toBe("allow_session");
  });

  it("[s] on a non-dangerous compound command allows THIS execution only and explains why it is not remembered", async () => {
    const out: string[] = [];
    const prompter = new FakePrompter(["s"]);
    const approver = createInteractiveApprover(prompter, (chunk) => out.push(chunk));
    const response = await approver(
      request({
        command: 'node tests/calc.test.js; echo "exit=$LASTEXITCODE"',
        reason: "执行命令需要人工确认",
        danger: false,
        cacheKey: undefined,
      }),
    );
    expect(response).toBe("allow_once");
    const text = out.join("");
    expect(text).toContain("本次仅允许执行这一次");
    expect(text).toContain("不会加入本会话白名单");
    expect(text).toContain("管道/连接符");
  });

  it("never allows [s] for dangerous commands and tells the user to use [a]", async () => {
    const out: string[] = [];
    const response = await createInteractiveApprover(new FakePrompter(["s"]), (chunk) => out.push(chunk))(
      request({ command: "git push origin main", reason: "危险命令（git push）需要人工确认", danger: true, cacheKey: undefined }),
    );
    expect(response).toBe("deny");
    expect(out.join("")).toContain("危险命令不能加入本会话白名单");
  });

  it("denies on [d], empty input, EOF, or when no prompter is available (fail-closed)", async () => {
    for (const answer of ["d", "", null]) {
      const response = await createInteractiveApprover(new FakePrompter([answer]), () => {})(request());
      expect(response).toBe("deny");
    }
    const out: string[] = [];
    const response = await createInteractiveApprover(undefined, (chunk) => out.push(chunk))(request());
    expect(response).toBe("deny");
    expect(out.join("")).toContain("非交互环境无法确认，已拒绝");
  });
});
