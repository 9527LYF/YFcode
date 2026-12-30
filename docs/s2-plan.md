# YFcode S2 开发规划：证据门禁（让 verified 更像证明）

> 状态：Approved（2026-12-30，用户确认 Q1–Q5）  
> 前置：S1 完成（`ec64f12`）。本文是 S2 的范围、设计与验收基线；与 v4-plan 冲突处以本文为准，L3/visual/benchmark/自动 push/远程 PR API 明确不在 S2。

## 1. S2 终点

一个真实 bugfix 任务走通 **L1（基线红灯→提交绿）** 或 **L2（独立 Test Author + 隐藏门禁 + 参考解探针）**，证据包含确定性 IntentMap，并可生成/校验本地可复现的 **Delivery Attestation**；既有 L0 行为兼容。验证瘦身作为最后可选增量，默认关闭。

## 2. 增量与提交纪律

每个增量：设计 → 实现 → 自动化测试 → 真实验收（涉及模型时用真实 OpenCode Go；外部/模拟部分如实标注）→ devlog → 独立提交并推送。

| 增量 | 内容 | 主要交付 |
|---|---|---|
| **S2.1 L1 红灯先行** | Driver 规划期提案最小 repro；控制面基线 worktree 确认红签名（复跑防 flaky）；合同冻结 repro 文件 hash 并保护；验证跑红→绿 | `PlanTaskDraft.repro` / `TaskContract.verification.level` + `repro`；baseline worktree；Evidence `verification.repro`；`no_valid_red` 安全降级 L0 |
| **S2.2 L2 严格门禁** | 独立 Test Author 会话产出公开 repro + 隐藏门禁 + 私有参考补丁；控制面基线红/参考解绿探针；隐藏门禁仅存控制面并只在验证时 overlay；反作弊/完整性检查；L2 显式请求或高风险提议后用户确认 | `GateSpec/GateRevision`；`~/.yf/gates/<repoHash>/<taskId>/<gateId>/`；`TestAuthorRunner`；`config.models.testAuthor`；`independenceTier`；`integrityViolations` |
| **S2.3 意图映射 Diff** | 确定性 hunk 解析 + 合同验收条款映射；未映射/越界/受保护/测试弱化/大改动/高风险路径高亮；高风险路径需要人工确认 | `IntentMap` schema；`yf diff <attemptId> --intent`；ResultCard 摘要；`project.yaml.riskPaths` |
| **S2.4 Delivery Attestation** | 本地确定性 Markdown + JSON 凭证（bundle/contract digest、base/head、命令/红绿/门禁、环境指纹、可复现命令）；`yf attest <attemptId>` 与 `yf attest verify <file>`；不做远程 PR API 与签名 | `attestation.ts`；CLI；`docs/s2-plan.md`/README/devlog 更新 |
| **S2.5 验证瘦身（可选最后增量）** | `.yf/project.yaml` 的 `verification.testSlimming`；Vitest/Jest/Go 受影响测试子集 + 全量回退；`on-merge` 交互合并与 Batch 合并前全量 `test` 门禁；默认关闭 | `planTestSelection`；`Evidence.verification.testSelection`；merge gate |

## 3. 设计要点

### 3.1 L1 与 repro

- `PlanTaskDraft` 新增可选 `verificationLevel: "auto"|"l0"|"l1"|"l2"`（默认 auto）与 `repro: { argv, cwd?, timeoutSec?, files?: [{path, content}], redSignature?: { exitCodes?, mustMatchAny?, mustNotMatch? } }`；`TaskContract.verification` 增加可选 `level`、`repro`（含文件 sha256 与 baseline 结果）与 `reproDegraded`。
- 仅 `taskType="bugfix"` 且显式/auto 提议 repro 时尝试 L1。`#handlePlanSubmit` 在冻结前创建 detached baseline worktree（基于 `baseCommit`），写 repro 文件 overlay，执行 setup（如有）与 repro：
  - 有效红灯：退出码非 0/匹配 `redSignature` 且非环境错误；复跑一次仍红，避免 flaky；
  - 否则（已绿、环境错误、超时、flaky、spawn 失败）**不伪造红灯**：合同降级 L0，记录 `verification.reproDegraded.reason`（`no_valid_red`/`flaky`/`environment_error` 等），PlanCard 明确展示。
- repro 文件路径并入合同 `mustNotEdit`（Worker 无法修改）；Worker 合同简报包含公开 repro 命令与文件内容（受长度限制）；验证阶段把冻结 repro overlay 到 attempt worktree，校验 hash/恢复冻结内容并记录完整性违规，运行同一 repro 要求通过，结果写入 `Evidence.verification.repro`。
- L1 判定：项目验证命令全绿（若配置）且 repro 绿、范围干净、无完整性违规 → `verified`；否则按 L0 规则 `rejected`/`needs_review`/`error`。旧合同无 `level` 视为 L0。

### 3.2 L2 Test Author / 隐藏门禁 / 参考解探针

- `config.models.testAuthor`（默认 `deepseek-v4.1-flash`）；Test Author 用独立 AgentLoop 会话（独立 system prompt、只读工具 + `gate_submit`，无写业务文件能力），产出 `GateDraft`：`specs[]`（`visibility: public|hidden`、`argv`、`cwd?`、`timeoutSec?`、`expectedBefore:"fail"`、`expectedAfter:"pass"`、`redSignature?`、`contractClause`、`derivation`、`files:[{path,content}]`）与 `referenceFiles:[{path,content}]`（私有参考补丁文件）。`independenceTier`：与 Worker 同模型记 `T0`，不同模型记 `T1`（不宣传为独立供应商验证）。
- 控制面 GateRunner：把公开+隐藏文件写到 `~/.yf/gates/<repoHash>/<taskId>/<gateId>/`（隐藏文件不进 Worker worktree/env；合同仅存路径/hash/元数据）；在 detached baseline worktree overlay 全部门禁 → 要求匹配红签名；再 overlay 参考解文件（不得触碰门禁/受保护路径）→ 同一门禁全绿；任一失败 → 标 `unproven`，L2 降级 L1（有有效 repro）或 L0 并记录原因。
- 验证：attempt worktree 在验证前 overlay 冻结的公开+隐藏门禁文件，hash 校验/恢复；运行全部门禁 + 项目命令；隐藏门禁失败只回传脱敏摘要（门禁 id/exit/尾部错误，不泄露源码），完整输出仅控制面/证据可见。
- 反作弊/完整性：`integrityViolations` 记录 `gate_tampered`/`repro_tampered`/`test_weakened`/`tests_only_change`/`empty_change`；门禁/受保护路径改动即使 scope 漏网也会恢复冻结版本并阻止 `verified`；测试文件新增 `.skip/.only/xit/xdescribe` 扫描；`bugfix/feature` 仅改测试而无生产路径 → 不得 `verified`。
- L2 触发：`verificationLevel="l2"` 显式请求（Driver 可对高风险 bugfix 在 PlanCard 中提议，用户确认即批准）；未请求时保持 L0/L1。

### 3.3 IntentMap

- `PlanTaskDraft.acceptanceClauses?: string[]`，冻结到 `TaskContract.inputs.acceptanceClauses?`；未提供时默认 `[goal, title, brief]`。
- 确定性解析 patch hunk（`diff --git` + `@@`），按关键词/路径归属到验收条款；产出 `IntentMap { clauses[{id,text,status,hunks,evidenceRefs}], unmappedHunks, scopeRisks, generatedBy:"deterministic", createdAt }`，封入 EvidenceBundle（`intentMap?`）。
- `scopeRisks` 覆盖 `outside_scope`、`protected_path`、`test_weakened`、`large_change`（>20 文件或 >300 改动行）、`high_risk_path`（匹配 `project.yaml.riskPaths`）；`high_risk_path` 令 verdict 不得 `verified`（needs_review，需人工 override）。
- CLI `yf diff <attemptId> --intent` 按条款分组显示 hunk、未映射与风险；ResultCard 显示 `意图映射: clauses x/y · unmapped N · risks ...`。

### 3.4 Delivery Attestation

- `DeliveryAttestation` version 1：bundle/contract digest、bundleId/runId/taskId、repo（root/remote?/base/head/branch）、provenance（yfVersion、driver、workers、policyDigest、contractDigest）、verification（level、independenceTier、commands 含 exit/duration/baseline?、repro/gate 摘要、totalDurationMs、envFingerprint）、scope（allowedPaths/changedFiles/outsideScope/protectedViolations）、stats（tokens/duration）、issuedAt、`digest = sha256(canonical body)`。
- 确定性 Markdown 渲染（标题/范围/验证表/未验证风险/Reproduce 命令）；JSON 与 Markdown 均本地生成，不自动 push/建 PR、不调用远程 API、不做 ed25519 签名（留 S3）。
- CLI：`yf attest <attemptId> [--json] [--out <file>]`；`yf attest verify <file>` 校验 schema + digest + bundleDigest 格式，成功退出 0，篡改/非法退出非 0。

### 3.5 验证瘦身

- `.yf/project.yaml` 可选 `verification.testSlimming: { enabled, strategy: "auto"|"related"|"off", fullTestPolicy: "on-merge"|"always" }`，默认 `{enabled:false, strategy:"auto", fullTestPolicy:"on-merge"}`。
- `planTestSelection`：仅 `enabled && strategy !== "off"` 且 `fullTestPolicy !== "always"`；改动为空、>20 文件、命中测试/测试配置/lockfile/构建配置、框架不支持或子集为空 → 回退 full；支持 Vitest（`vitest related <files> --run`，`pnpm test` 且 package.json 检测到 vitest 时用 `pnpm exec vitest related ...`）、Jest（`--findRelatedTests`）、Go（按 `.go` 改动目录 `go test ./dir/...`）。
- Evidence `verification.testSelection` 记录 `{mode:"related"|"full", selectedFiles, skippedCount, reason?}`；`on-merge` 且 attempt 用了 related 子集时，交互式合并前在 attempt worktree 跑全量项目 `test`，失败不合并并记 `merge.failed`（`full_test_failed`）；BatchRunner 合并前同样跑全量 `test`，失败条目标 `blocked(full_test_failed)`，全部合并后仍跑批次集成全量 test。

## 4. 验收标准（S2 DoD）

1. `pnpm typecheck`、`pnpm test` 全绿；L0 既有用例兼容（旧合同无 level/repro/gates/testSlimming 均按原行为）。
2. S2.1：bugfix repro 基线红→提交绿 → verified，Evidence 含 baseline/repro 结果；基线已绿/环境错误/flaky 降级 L0 并记录原因；Worker 修改 repro 被保护/完整性检查拦截；无 repro 仍 L0。
3. S2.2：fake/真实 Test Author 产出公开+隐藏门禁与参考解；基线红+参考绿探针通过才 L2；unproven 降级；隐藏门禁在 Worker 不可见、只在验证 overlay；篡改门禁/弱化测试/只改测试被 `integrityViolations` 拦截；T0/T1 如实记录。
4. S2.3：IntentMap 按条款分组 hunk、未映射/越界/受保护/测试弱化/大改动/高风险路径可见；`yf diff --intent` 输出；高风险路径不能直接 verified。
5. S2.4：`yf attest <attemptId>` 生成 Markdown/JSON，`yf attest verify` 校验通过；篡改任一字段校验失败；真实 smoke 至少生成并校验一次凭证。
6. S2.5：planner 单测覆盖 Vitest/Jest/Go 与全部回退条件；verifier 子集路径可运行并记录 `testSelection`；on-merge 全量门禁失败时交互合并与 Batch 合并均被阻止。
7. 文档：`docs/devlog.md` 逐增量记录；`README.md` 命令/配置/已知限制更新；每增量独立提交推送。

## 5. 明确不做（S2）

L3 多模型评审/不同供应商 Verifier、visual/benchmark/rubric Gate、GitHub/Gitee API/自动建 PR/自动 push、ed25519 签名、UI 驾驶舱、远程执行/CI、多 Agent 能力卡路由、失败即考题。
