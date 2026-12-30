import { z } from "zod";
import { newId, reproRedSignatureSchema, type TaskContract } from "@yfcode/contracts";
import { RuntimeError, SessionLog, type ArtifactStore, type Redactor } from "@yfcode/core";
import {
  AgentLoop,
  createDriverReadTools,
  defineTool,
  ToolPolicy,
  type ModelGateway,
} from "@yfcode/engine";

const gateFileDraftSchema = z.object({ path: z.string().min(1), content: z.string() });

export const gateSpecDraftSchema = z.object({
  id: z.string().min(1),
  visibility: z.enum(["public", "hidden"]),
  argv: z.array(z.string().min(1)).min(1).describe("直接执行的验证命令 argv（不经过 shell）"),
  cwd: z.string().min(1).optional(),
  timeoutSec: z.number().int().positive().optional(),
  redSignature: reproRedSignatureSchema.optional(),
  contractClause: z.string().min(1).describe("来自合同验收条款的原文/编号"),
  derivation: z.string().min(1).describe("为什么这条门禁是在验证该条款（<=200 字）"),
  files: z.array(gateFileDraftSchema).optional().describe("门禁文件（相对路径 + 文本内容）"),
});

export const gateDraftSchema = z.object({
  specs: z
    .array(gateSpecDraftSchema)
    .min(2)
    .describe("至少一条 public 门禁 + 一条 hidden 隐藏门禁"),
  referenceFiles: z
    .array(gateFileDraftSchema)
    .min(1)
    .describe("私有参考解补丁文件（相对路径 + 完整文本内容），不得修改门禁文件/受保护路径"),
});

export type GateDraft = z.infer<typeof gateDraftSchema>;
export type GateSpecDraft = z.infer<typeof gateSpecDraftSchema>;

export interface TestAuthorInput {
  contract: TaskContract;
  repoRoot: string;
  taskId: string;
  runId: string;
  signal?: AbortSignal;
}

export interface TestAuthorRunner {
  run(input: TestAuthorInput): Promise<GateDraft & { authorSessionId?: string }>;
}

export interface LlmTestAuthorRunnerOptions {
  gateway: ModelGateway;
  model: string;
  artifacts: ArtifactStore;
  redactor: Redactor;
  sessionsDir: string;
  maxSteps?: number;
}

/** Independent read-only Test Author session; writes gate/reference drafts only through `gate_submit`. */
export class LlmTestAuthorRunner implements TestAuthorRunner {
  readonly #options: LlmTestAuthorRunnerOptions;

  constructor(options: LlmTestAuthorRunnerOptions) {
    this.#options = options;
  }

  async run(input: TestAuthorInput): Promise<GateDraft & { authorSessionId: string }> {
    const sessionId = newId("session");
    const log = SessionLog.forSession(this.#options.sessionsDir, sessionId, this.#options.redactor);
    log.append("session.started", {
      mode: "test_author",
      runId: input.runId,
      taskId: input.taskId,
      model: this.#options.model,
      independenceTier: "T0",
    });
    let submitted: GateDraft | undefined;
    const contract = input.contract;
    const clauses = contract.inputs.acceptanceClauses ?? [contract.goal, contract.title, contract.inputs.brief];
    const prompt = [
      `你是 YFcode 的独立 Test Author（测试作者座位），只读调研并产出验收门禁；不能修改业务代码。`,
      `合同 ${contract.id}（taskId=${contract.taskId}）：${contract.title}`,
      `目标：${contract.goal}`,
      `补充说明：${contract.inputs.brief}`,
      `允许 Worker 修改的路径：${contract.scope.allowedPaths.join(", ")}`,
      `受保护路径：${contract.scope.mustNotEdit.join(", ") || "（无）"}`,
      `验收条款：${clauses.map((clause, index) => `[C${index + 1}] ${clause}`).join("；")}`,
      "",
      "请先用 repo_read/repo_glob/repo_grep 调研仓库与现有测试，然后调用 gate_submit 提交：",
      "1) 至少一条 visibility=\"public\" 的公开复现门禁；",
      "2) 至少一条 visibility=\"hidden\" 的隐藏门禁（覆盖边界/组合，不能引入合同外的新需求）；",
      "3) 每条门禁必须给出 contractClause（对应上面条款）与 derivation（≤200 字）；",
      "4) referenceFiles：一个能让全部基线红门禁变绿的最小私有参考补丁（只改业务文件，绝不能修改门禁文件/受保护路径）；",
      "5) 门禁命令 argv 直接执行（如 [\"node\",\"scripts/gate.js\"]），不要依赖 shell 链接；基线应失败（非 0），应用参考补丁后应通过（exit 0）。",
      "6) 门禁文件应放在临时/测试目录（如 scripts/yf-gates/...），不要占用合同 allowedPaths 中 Worker 需要修改的业务文件。",
    ].join("\n");
    const loop = new AgentLoop({
      gateway: this.#options.gateway,
      model: this.#options.model,
      systemPrompt: "你是 YFcode 的独立 Test Author。你只读仓库，并通过 gate_submit 提交门禁与私有参考补丁草案。",
      tools: [
        ...createDriverReadTools(),
        defineTool({
          name: "gate_submit",
          description: "提交公开/隐藏门禁与私有参考补丁草案。",
          inputSchema: gateDraftSchema,
          risk: "orchestrate",
          execute: (args) => {
            submitted = args as GateDraft;
            return { content: "门禁草案已接收。" };
          },
        }),
      ],
      policy: new ToolPolicy({ workspaceRoot: input.repoRoot }),
      workingDir: input.repoRoot,
      workspaceRoot: input.repoRoot,
      sessionLog: log,
      artifacts: this.#options.artifacts,
      maxSteps: this.#options.maxSteps ?? 30,
    });
    const result = await loop.runTurn(prompt, input.signal ? { signal: input.signal } : {});
    log.append("session.closed", { status: result.status });
    if (result.status !== "completed" || !submitted) {
      throw new RuntimeError(
        `Test Author 未提交有效门禁（status=${result.status}${result.error ? `, error=${result.error}` : ""}）`,
      );
    }
    return { ...submitted, authorSessionId: sessionId };
  }
}
