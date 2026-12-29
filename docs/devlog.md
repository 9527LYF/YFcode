# YFcode 开发日志

## M1 · 工程地基与配置（2026-12-29）— 完成

**交付**

- `D:\YFcode` 初始化为 git 仓库（分支 `main`，远端 `origin = https://github.com/9527LYF/YFcode.git`，尚未 commit/push）。
- pnpm workspace + TypeScript strict + ESM + Vitest；应用 `apps/cli`，包 `packages/{contracts,core,engine,workspace,orchestrator,adapter-codex}`（后四个为 M2–M4 占位）。
- `@yfcode/contracts`：`canonicalJson` / `sha256Digest` / `freezeContract` / `sealEvidenceBundle`；`PlanDraft`、`TaskContract`、`DeliverableEnvelope`、`EvidenceBundle`、`FlightState`、最小事件类型集合的 zod schema。
- `@yfcode/core`：`YF_HOME` 路径解析；`~/.yf/config.yaml` 严格校验 + 默认值深合并 + `resolveApiKey` 可读报错；`.yf/project.yaml` 校验（命名命令引用、argv 可执行名校验、`.yf/**` 强制保护）；`Redactor`；内容寻址 `ArtifactStore`；`SessionLog` JSONL；`Ledger`（better-sqlite3 WAL、`events/runs/tasks/attempts`、同事务投影、`user_version` 迁移）。
- `yf` CLI：`--version`、`init [--yes]`（git 仓库确保、package.json 命令识别、配置预览/确认/非交互保护、幂等不覆盖已有配置、错误退出码 0/1/2）。

**演示输出（本机）**

```text
$ pnpm yf --version
0.0.1

$ pnpm yf init --yes
✓ git 仓库：已初始化 git 仓库（新仓库默认分支 main）
✓ 识别到的命令：test, typecheck
✓ 已写入 .yf\project.yaml（验证命令：test）
```

生成 `.yf/project.yaml`：commands `test`/`typecheck` → `pnpm <script>`，timeoutSec 300；verification `["test"]`；protectedPaths `.yf/**`、`pnpm-lock.yaml`。

**验证**

- `pnpm typecheck`：通过（TypeScript 5.9.3 strict，`noUncheckedIndexedAccess`、`verbatimModuleSyntax`）。
- `pnpm test`：9 个测试文件、65 个用例全部通过（contracts 11 / core 42 / cli 12）。
- 真实模型/Codex 未涉及（M1 不需要）。

**决定与偏差**

- SQLite 驱动选定 `better-sqlite3@13.2.0`，见 ADR-0002；pnpm 11 需 `allowBuilds` 放行原生构建脚本。
- `PlanDraft.tasks` 在骨架 schema 中固定为恰好 1 个任务，与 v4 §5.2 对齐。
- `.yf/project.yaml` 解析后总是补入 `.yf/**` 保护路径；`verification.commands` 引用的命令名必须已定义。

**交给 M2 的接口**

- `@yfcode/contracts` 的 schema / digest 工具可直接用于模型结构化输出校验与会话摘要。
- `@yfcode/core` 的 `Redactor` 应注册 `resolveApiKey()` 得到的 key，并注入 `SessionLog`、`ArtifactStore`、`Ledger` 事件写入路径。
