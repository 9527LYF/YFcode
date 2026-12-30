# YFcode S1 开发规划：车队基本功（让"离开电脑也能干活"成立）

> 状态：Completed（2026-12-30；S1.1–S1.4 均已实现、测试、真实 smoke 并独立提交推送，详见 [devlog.md](devlog.md)）  
> 前置：骨架 M0–M6 完成（`d7ab6db`）。本文是 S1 的范围、设计与验收基线；与 v4-plan 冲突处以本文为准，S2+ 内容仍见 [v4-plan.md](v4-plan.md) §19 与归档 v3。

## 1. S1 终点（唯一最终验收场景）

在收件箱投入 3 个独立任务，设总预算后离开；车队按策略（默认串行，`pathsHint` 全部存在且两两不重叠时才允许并发 2）自动规划、派单、验证、合并到批次集成分支；回来收到 `BatchReport`：`merged / blocked(+原因) / needs_you(+原因) / failed`，`needs_you` 条目不阻塞其余条目，总预算不超，全程有账本与证据可查。**不把 devlog 的 8 条候选都当 S1**；L1 红灯、能力卡路由、Web 驾驶舱、Claude Code 适配器、Codex app-server 留给 S2–S4。

## 2. 增量与提交纪律

每个增量：先落设计（本文/ADR）→ 实现 → 单测/集成测试 → 真实验收（native 为主，涉及外部 Worker 时加 Codex）→ `docs/devlog.md` 记录 → 独立提交并推送。

| 增量 | 内容 | 主要交付 |
|---|---|---|
| **S1.1 日常体验地基** | setup 缓存/依赖复用；diff 逐行审查 | `@yfcode/workspace` SetupCache；`yf diff <attemptId>`；ResultCard 决策提示支持 `v` 查看逐行 diff |
| **S1.2 权限信封与审批** | TaskContract 预授权信封；PlanCard 展示；持久化项目审批白名单 | `permissions` 契约字段；ToolPolicy 预授权命令 + 受保护路径放行；`.yf/policy.yaml`；`yf policy list/allow/revoke` |
| **S1.3 任务收件箱与批量车队** | Inbox/Batch 数据与命令、BatchRunner、BatchReport、预算、单层依赖、`needs_you` 跳过、合并前全量测试 | Ledger schema v2（inbox_items/batches）；`yf todo add/list/remove`；`yf inbox start/list/show`；`packages/orchestrator/src/batch.ts` |
| **S1.4 失败处理与成本可见** | 基础设施失败自动重试一次 + Codex→Native 回退；Driver/Worker token 与耗时计程表；人工等待排除预算 | `config.retry`；ConvoySession 自动重试/回退；`ConvoyResult.usage/timing`；FlightState 计程；BatchReport totals |

## 3. 设计要点

### 3.1 S1.1 Setup 缓存与 Diff 审查

- 缓存键 `computeSetupCacheKey(worktreePath, setupArgv)`：`v1 + platform + arch + node 版本 + setup argv + worktree 内 lockfile/workspace 清单（pnpm-lock.yaml、package*.json、pnpm-workspace.yaml 等）内容哈希`；键只随依赖声明变化，不随任务/提交变化。
- 缓存位置 `~/.yf/setup-cache/<repoHash>/<key>/`：`tree/<relative node_modules paths>` + `meta.json`。首次 setup 成功后在 attempt worktree 发现所有顶层 `node_modules`（根 + workspace 包内）并快照；后续同键 attempt 直接把快照目录克隆回新 worktree（复制文件、保留相对 symlink/junction，绝对内部链接按 worktree 根重映射），**不执行 setup 命令**。
- 事件：`worker.event` 增加 `source: "executed" | "cache"`、`cacheKey`、`cacheSaved`、`restoredDirs`、`durationMs`；缓存恢复失败自动回退执行 setup 并记录 `cacheRestoreError`。缓存未清理由后续 `yf cache` 负责，S1 只保证正确性与命中。
- Diff 审查：`yf diff <attemptId>` 从 EvidenceBundle.diffRef 读取 patch 全文输出；`yf run/resume` 的 ResultCard 决策提示新增 `[v]查看 diff`（可反复查看后仍选 m/r/d/s）；ResultCard 末行提示 `查看逐行 diff：yf diff <attemptId>`。不内嵌大 diff 到卡片文本。

### 3.2 S1.2 权限信封与持久白名单

- `TaskContract.permissions`（可选，旧合同缺省视为最严格）：
  ```ts
  permissions?: {
    allowProtectedPaths: string[]        // 允许修改的受保护路径（从 mustNotEdit 中精确移除同名项）
    network: "off" | "allowlist" | "on" // 本任务需要网络；off 为默认
    networkAllowlist?: string[]
    allowedCommands: string[]            // 预授权命令类（commandCacheKey 形式，如 "pnpm test"）
  }
  ```
- `PlanTaskDraft.permissions` 可选；Driver 在 `plan_submit` 中提议；冻结时合并出有效合同：`mustNotEdit = (draft.mustNotEdit + project.protectedPaths) 去掉 permissions.allowProtectedPaths 中的精确项`。PlanCard 必须显示预授权信封（受保护路径、网络、免审批命令）；用户确认合同 = 一次批准信封。
- 生效：Worker ToolPolicy 使用 `preAuthorizedCommands = 持久白名单 ∪ 合同 permissions.allowedCommands`；普通非危险命令命中则自动允许（记录原因），危险命令黑盒（`rm -rf`、`git push`、`curl|sh` 等）**永不**被预授权放行；受保护路径写入由更新的 mustNotEdit 放行，范围检查同样按更新后的 mustNotEdit 判定。硬边界（push main、仓库外写入、密钥外泄、危险命令）不因信封放开。
- 持久化项目白名单 `.yf/policy.yaml`：`version: 1; approvals: { commands: string[] }`；`yf policy list` / `yf policy allow <class...>` / `yf policy revoke <class...>`。Skeleton 阶段的 `[s]` 仍是会话内存；进入新会话时加载项目白名单初始化 ToolPolicy。
- 批次天花板（S1.3）：`BatchRunner` 以 `--allow-protected`（glob）、`--allow-network`、`--allow-commands` + 项目 `.yf/project.yaml` 命名命令的 commandCacheKey 组成 ceiling；unattended 计划只有在权限 ⊆ ceiling 时才由 `policy` 自动批准，否则条目 `needs_you`；Worker 审批请求若在 ceiling 内自动允许，否则中止条目 `needs_you`。

### 3.3 S1.3 任务收件箱与批量车队

- Ledger schema v2 新增 `inbox_items`、`batches` 表与对应读写方法；InboxItemState：`queued | working | merged | needs_you | blocked | failed | cancelled`；Batch：`id, itemIds, budgetMinutes, maxCostUsd?, concurrency, ceiling, status(created|running|settled|cancelled), reportJson, timestamps`。
- CLI：
  - `yf todo add "<goal>" [--type <t>] [--paths a,b] [--depends-on id...]`、`yf todo list`、`yf todo remove <id>`
  - `yf inbox start [--budget-minutes N] [--max-cost-usd X] [--concurrency 1|2] [--allow-protected globs] [--allow-network] [--allow-commands classes] [--worker native|codex]`
  - `yf inbox list`、`yf inbox show <batchId>`
- BatchRunner（unattended）：
  - 取出全部 `queued` 条目按创建顺序做单层依赖拓扑排序；`concurrency=2` 仅当所有条目都有非空 `pathsHint` 且两两不重叠，否则降级为 1 并在报告记录；
  - 每个条目调用一次 `runConvoy({unattended:true, unattendedPolicy: ceiling, budget:{maxMinutes: min(单项上限, 批次剩余)}})`：计划在 ceiling 内自动批准（`decisions.by="policy"`），否则条目 `needs_you`；`ask_user`/审批越界立即中止并记 `needs_you`（不等待、不阻塞后续条目）；
  - `verified` → 合并 attempt 分支到批次集成分支 `yf/integration/<batchShort>`（GitWorkspace.mergeAttemptIntoIntegration，传入 batch.id）→ 条目 `merged`；冲突 → `blocked(merge_conflict)`；`needs_review` → `needs_you`；`rejected` → `blocked(verification_failed)`；`error`/异常 → `failed`；依赖失败/阻塞/needs_you → 依赖者 `blocked(dependency_blocked)`；
  - 批次总预算（墙钟减去人工等待）耗尽：停止派发新条目，未开始条目保持 `queued` 并在报告标 `budget_exhausted`，不超支；`--max-cost-usd` 因订阅制费用 unknown 只记录提示；
  - 全部结算后，若集成分支有合并：在集成分支 worktree 执行项目 `test` 全量命令一次（`fullTestPolicy`），结果写入报告（失败标 `integration_test_failed`，不自动回滚）；
  - 生成 `BatchReport` 存入 `batches.report_json` 并在终端打印；`yf inbox show` 可回看。

### 3.4 S1.4 失败自动处理与成本可见

- `config.retry = { maxAutoRetries: 1, fallbackToNative: true }`（`~/.yf/config.yaml` 可覆盖）。`#handleTaskDispatch` 在证据 verdict=`error`（Worker 非正常结束/超时/setup 失败/验证基础设施错误）且该任务未用过自动重试时：保留旧 attempt 的 error EvidenceBundle，记录 `decision.auto_retry` 事件（`by:"policy"`），若合同 Worker 是 `codex` 且 fallbackToNative 则为下一次 attempt 换用 `native` runner（合同不改），否则重试同 Worker 一次；第二次仍 error 则照常交回 Driver/用户。验证 `rejected`（代码/测试失败）不自动重试，避免烧预算。
- 计程：`ConvoySession` 累计 Driver tokens（每轮 `TurnResult.usage`，写入 `FlightState.usage.driverInputTokens/driverOutputTokens` 持久化）、Worker tokens（各 attempt outcome tokens），`ConvoyResult.usage = {driver, worker, total}`；`ConvoyResult.timing = {wallMs, humanWaitMs, activeMs}`：`humanWaitMs` 统计 `confirmPlan`/`decideResult`/`askUser`/审批器等待时间，预算 `maxMinutes` 按 `activeMs = wallMs - humanWaitMs` 判定；超预算中止当前 run 并返回 `budgetExceeded:true`。
- CLI `yf run/resume` 完成摘要与 `yf runs show` 显示 Driver/Worker/合计 tokens；BatchReport 每项与总计显示 activeMs/humanWaitMs/tokens/费用 `unknown（订阅制）`。

## 4. 验收标准（S1 DoD）

1. 自动化：`pnpm typecheck`、`pnpm test` 全绿（含 S1.1–S1.4 新增用例）。
2. S1.1：同一仓库连续两个 attempt，第二次 setup 命中缓存（`worker.event.source="cache"`）且不再执行 setup 命令；依赖声明变化使缓存键变化；`yf diff <attemptId>` 输出逐行 patch；ResultCard 输入 `v` 可查看 diff 后继续决策。
3. S1.2：PlanCard 显示信封；合同允许的受保护路径（如 `pnpm-lock.yaml`）写入通过范围检查，未授权仍 needs_review/拒绝；预授权普通命令免审批、危险命令仍必问；`yf policy allow "pnpm test"` 写入 `.yf/policy.yaml`，新会话自动放行；越界计划在批处理中变 needs_you。
4. S1.3：真实收件箱 3 任务批量跑通并产出 BatchReport（至少含 merged 与一个 needs_you 被跳过不阻塞）；预算耗尽停止后续且不超支；依赖阻塞正确传播；合并前全量测试结果入报告；`needs_you`、`-` 等状态在 `yf todo list` / `yf inbox show` 可见。
5. S1.4：Codex（fake）失败/超时自动回退 Native 一次并最终 verified；第二次失败不无限重试；Driver/Worker tokens 与 active/humanWait 计时展示正确，等待审批时间不计入预算。
6. 文档：`docs/devlog.md` 记录每个增量；`docs/adr/0004-s1-scope.md`、本文件、`README.md` 命令/已知限制更新；每步独立提交推送。

## 5. 明确不做（S1）

L1/L2 红灯门禁与隐藏测试、意图对齐 diff、Verified PR、能力卡/Fit Check/路由、失败即考题、外部 Brain/MCP 桥、Claude Code 适配器、Codex app-server 审批/steer、Web Crew Chat、shadow checkpoint/接管/教练、IM/CI/远程节点、自动合并冲突、setup 缓存自动清理命令。
