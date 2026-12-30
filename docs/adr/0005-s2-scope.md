# ADR-0005：S2 证据门禁范围、增量顺序与关键取舍

- 状态：Accepted（2026-12-30，用户确认 Q1–Q5）
- 相关：[s2-plan.md](../s2-plan.md)、[v4-plan.md](../v4-plan.md) §19、[devlog.md](../devlog.md) S1.4

## 背景

S1 让车队能无人值守批量交付，但 `verified` 仍只等于 L0（项目命令全绿 + 范围干净）。v4-plan §19 将 S2 定为"证据门禁"，包含 L1/L2、IntentMap、Verified PR/交付凭证、验证瘦身五块。用户确认按以下取舍推进。

## 决策

1. **S2 终点**：真实 bugfix 走通 L1 或 L2，产出确定性 IntentMap 与可本地校验的 Delivery Attestation；L3、visual/benchmark/rubric Gate、自动 push/建 PR、ed25519 签名不做；验证瘦身作为 S2.5 最后增量，默认关闭。
2. **L1**：仅 bugfix；Driver 通过 `plan_submit.repro` 提案 argv/文件/红签名；控制面在 detached baseline worktree 验证有效红灯（复跑防 flaky）并冻结文件 hash，路径并入 `mustNotEdit`；失败/已绿/环境红/flaky 不伪造红灯，降级 L0 并记录 `reproDegraded`。
3. **L2**：显式 `verificationLevel="l2"`（Driver 对高风险任务可提议，用户 PlanCard 确认）；Test Author 独立会话只读 + `gate_submit`，默认同模型新上下文（T0），`models.testAuthor` 可换模型记 T1；隐藏门禁文件仅存 `~/.yf/gates/`，合同存元数据/hash，验证时 overlay 并在失败回传中脱敏；参考解探针必须证明基线红+参考绿，否则 `unproven` 降级 L1/L0。
4. **IntentMap**：确定性 hunk 解析与条款映射为主，封入 Evidence；高风险路径（`project.yaml.riskPaths`）与越界/受保护/测试弱化/大改动进入 `scopeRisks`；高风险路径要求人工确认（不得 `verified`）。
5. **Delivery Attestation**：本地确定性 Markdown + JSON（内容寻址 digest + 环境指纹 + 可复现命令），CLI `yf attest <attemptId>` / `yf attest verify <file>`；不自动 push/建 PR、不调用远程 API、S2 不做签名。
6. **验证瘦身**：默认关闭；仅 Vitest/Jest/Go，任何不确定（测试/配置/lockfile 改动、变更过多、映射失败）回退全量；`on-merge` 时交互合并与 Batch 合并前必须跑全量 `test`，失败不合并；批次全部合并后仍跑集成全量 test。

## 后果

- 协议保持向后兼容：新增 `repro`/`verificationLevel`/`acceptanceClauses`/`gates`/`intentMap`/`testSelection` 等均为可选字段，旧合同/证据按 L0 处理。
- 新增配置：`~/.yf/config.yaml` 的 `models.testAuthor`；`.yf/project.yaml` 的 `verification.testSlimming` 与 `riskPaths`（可选）。
- 已知取舍：S2 的 L2 用控制面文件系统 gate store，不做远程/加密签名；验证瘦身不解析任意框架测试依赖图，保守回退全量；真实 smoke 覆盖 L1/IntentMap/Attestation 与 fake Test Author 的 L2 全链路，真实 L2 LLM 产出按额度可选运行。
