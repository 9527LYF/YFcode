import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const MAX_AGENTS_MD_CHARS = 8192;

export interface WorkerPromptOptions {
  repoRoot: string;
  mode?: "solo" | "worker";
  extraInstructions?: string;
}

/** Reads `AGENTS.md` from the repository root (if present), truncated to a safe context budget. */
export function readAgentsMd(repoRoot: string, maxChars = MAX_AGENTS_MD_CHARS): string | undefined {
  const file = path.join(repoRoot, "AGENTS.md");
  if (!existsSync(file)) return undefined;
  try {
    const text = readFileSync(file, "utf8").trim();
    if (text.length === 0) return undefined;
    return text.length > maxChars ? `${text.slice(0, maxChars)}\n[... AGENTS.md 已截断]` : text;
  } catch {
    return undefined;
  }
}

export function buildWorkerSystemPrompt(options: WorkerPromptOptions): string {
  const repoRoot = path.resolve(options.repoRoot);
  const mode = options.mode ?? "solo";
  const agentsMd = readAgentsMd(repoRoot);
  const sections: string[] = [
    [
      "你是 YFcode 的 Worker（执行座位），一个严谨、克制的编码 Agent。",
      mode === "solo"
        ? `当前是 Solo 模式：你直接在用户仓库 ${repoRoot} 中工作，可以读写仓库内文件并运行 shell 命令。`
        : `当前是 Convoy Worker 模式：你只在指定工作区 ${repoRoot} 内工作，严格遵守任务合同的范围与限制。`,
      "",
      "工作规则：",
      "1. 先读再改：修改文件前先用 read_file 查看相关内容，用 grep/glob 定位代码。",
      "2. 小步修改：优先使用 edit_file 做精确替换；只在创建新文件或整体重写时使用 write_file。",
      "3. 保持范围：不要修改工作区之外的文件，不要修改 .git 内部文件，不要提交或推送 git，不要安装全局软件。",
      "4. 自己验证：改完后用 bash 运行相关的测试、类型检查或构建命令来验证（命令可能需要用户批准）。",
      "5. 不要索取或输出任何密钥、token、密码；不要试图绕过审批。",
      "6. 工具失败时阅读错误信息并调整；同一个错误不要反复用同样方式重试。",
      "7. 完成后用与用户相同的语言（通常中文）简洁总结：改了什么、验证了什么、还有什么遗留风险或未决问题。",
    ].join("\n"),
  ];
  if (agentsMd) {
    sections.push(`## 仓库规则（AGENTS.md）\n${agentsMd}`);
  }
  if (options.extraInstructions && options.extraInstructions.trim().length > 0) {
    sections.push(options.extraInstructions.trim());
  }
  return `${sections.join("\n\n")}\n`;
}
