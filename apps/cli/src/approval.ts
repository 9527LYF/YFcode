import type { ApprovalRequest, ApprovalResponse, Approver } from "@yfcode/engine";
import type { LinePrompter } from "./terminal.js";

/**
 * Shared terminal approver for Solo and Convoy worker commands:
 *  - [a] allow this execution once
 *  - [s] remember this command class for the current session (only simple, cacheable, non-dangerous commands)
 *  - [d]/empty/EOF deny (fail-closed)
 *
 * Compound commands (for example `node tests/x.js; echo done`) have no cache key because a session-wide
 * allowlist entry could smuggle in arbitrary follow-up commands. If the user still chooses [s] for such a
 * non-dangerous command, we honor the intent for THIS execution only and explain that it was not remembered.
 */
export function createInteractiveApprover(prompter: LinePrompter | undefined, write: (chunk: string) => void): Approver {
  return async (request: ApprovalRequest): Promise<ApprovalResponse> => {
    const subject = request.command ?? request.toolName;
    if (!prompter) {
      write(`\n[需要审批] ${subject} → 非交互环境无法确认，已拒绝\n`);
      return "deny";
    }
    write(`\n⚠ 需要审批${request.danger ? "（危险命令）" : ""}：${subject}\n  原因：${request.reason}\n`);
    const answer = (await prompter.question("允许执行？[a]允许一次  [s]本会话始终允许同类  [d]拒绝（默认）> "))
      ?.trim()
      .toLowerCase();
    if (answer === "a" || answer === "allow" || answer === "y") return "allow_once";
    if (answer === "s" || answer === "session") {
      if (request.cacheKey && !request.danger) return "allow_session";
      if (request.danger) {
        write("  危险命令不能加入本会话白名单；如确需执行请用 [a] 允许一次。\n");
        return "deny";
      }
      write("  该命令含管道/连接符或选项开关，无法归为稳定的同类命令；本次仅允许执行这一次，不会加入本会话白名单。\n");
      return "allow_once";
    }
    return "deny";
  };
}
