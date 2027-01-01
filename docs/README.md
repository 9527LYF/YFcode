# YFcode 文档地图

> 当前基线：**v4（2026-12-29）**。v3 及更早内容已归档为参考，与 v4 冲突处一律以 v4 为准。

| 文档 | 读它来解决什么 | 状态 |
|---|---|---|
| [v4-plan.md](v4-plan.md) | **唯一开发基线**：已定决策、定位、协议（TaskContract / DeliverableEnvelope / EvidenceBundle / FlightState）、架构与包结构、ModelGateway、Engine 与两个座位、工具清单、编排流程、Codex/原生 Worker、worktree、L0 验证、换脑续驾、审批与安全、SQLite 最小内核、CLI、配置、测试、骨架范围、后续路线、风险 | 现行 |
| [s1-plan.md](s1-plan.md) | **S1 执行基线**：车队基本功（setup 缓存/diff、权限信封、收件箱批量车队、重试与计程）的范围、增量顺序与验收标准 | 现行 |
| [s2-plan.md](s2-plan.md) | **S2 执行基线**：证据门禁（L1/L2、IntentMap、Delivery Attestation、验证瘦身）的范围、增量顺序与验收标准 | 现行 |
| [s3-plan.md](s3-plan.md) | **S3 执行基线（CLI 优先）**：Agent Shell（headless session + Ink TUI）、会话恢复与命令生态；Web 后移 S4 | 现行 |
| [skeleton-tasks.md](skeleton-tasks.md) | 2–3 周骨架的里程碑/逐日任务、验收演示、砍单顺序 | 现行 |
| [agent-design.md](agent-design.md) | 给第一次了解项目的人：一句话定位、两个模式、架构图、借什么不借什么 | 现行 |
| [adr/0001-v4-positioning-and-skeleton.md](adr/0001-v4-positioning-and-skeleton.md) | 为什么 v3 被推翻、v4 九条决策、代价与待验证项 | 已接受 |
| [adr/0002-sqlite-driver-better-sqlite3.md](adr/0002-sqlite-driver-better-sqlite3.md) | 骨架 SQLite 驱动选用 better-sqlite3 的实测理由 | 已接受 |
| [adr/0003-opencode-go-and-codex-windows-findings.md](adr/0003-opencode-go-and-codex-windows-findings.md) | R1/R3 实测结论：OpenCode Go 会话亲和头、Codex 0.180.0 参数/stdin/环境/Windows 沙箱边界 | 已接受 |
| [adr/0004-s1-scope.md](adr/0004-s1-scope.md) | S1 范围、四个增量顺序与 setup 缓存/权限信封/批处理自治/预算计程的取舍 | 已接受 |
| [adr/0005-s2-scope.md](adr/0005-s2-scope.md) | S2 范围、五个增量顺序与 L1/L2/IntentMap/Attestation/瘦身的取舍 | 已接受 |
| [adr/0006-s3-cli-first-shell.md](adr/0006-s3-cli-first-shell.md) | S3 优先 CLI Agent Shell，headless session 作为 CLI/TUI/Web 共用核心 | 已接受 |
| [adr/0007-desktop-first-workbench.md](adr/0007-desktop-first-workbench.md) | Desktop-first：Electron + 本地工作台服务 + 复用 headless 核心 | 已接受 |
| [reference/source-audit-2026-12.md](reference/source-audit-2026-12.md) | 5 个开源项目逐条核对结果与修正、本机环境/CLI/OpenCode Go 实测事实 | 只读参考 |
| [reference/v3-three-innovations-plan.md](reference/v3-three-innovations-plan.md) | v3 原文归档：源码研读细节、13 项创新、Phase 2–4 详细设计储备 | 归档（不再作范围依据） |

## 阅读顺序

1. 只想了解产品是什么 → [agent-design.md](agent-design.md)
2. 要参与设计/评审/实现 → [v4-plan.md](v4-plan.md) → [skeleton-tasks.md](skeleton-tasks.md) → [ADR-0001](adr/0001-v4-positioning-and-skeleton.md)
3. 想查"为什么这么定"或某个开源项目的真实机制 → [source-audit-2026-12.md](reference/source-audit-2026-12.md) 与归档 v3

## 变更规则

- 改动 v4 的范围、不变量或已定决策：先在 `docs/adr/` 新增 ADR，再改正文。
- 骨架期间的实测结果（OpenCode Go 连通性、Codex on Windows、真实任务 tokens/耗时/失败模式）：记到 `docs/devlog.md`（M1 建立）；影响设计的结论回写 ADR/v4 正文。
- 归档文档只读，不修旧文；需要纠正就在 `reference/source-audit-2026-12.md` 追加新条目。
