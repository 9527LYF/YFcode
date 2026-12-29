# [已归档] YFcode 第一阶段实施规划 v3：Convoy Skeleton —— 可插拔 Driver Brain、任务收件箱与已验证交付

> **归档说明（2026-12-29）**：本文已被 [v4-plan.md](../v4-plan.md) 取代，仅保留作为源码研读细节、13 项创新与 Phase 2–4 设计储备的参考，**不再作为开发范围或优先级依据**。与 v4 冲突的主要旧结论：零 API key 为一等路径、Native Runtime 可选、外部 Agent 当 Driver Brain 为 Phase 1 关键假设、WSL2 主运行时、Phase 1 包含任务收件箱/试驾/自治度/第二层创新。核对与修正见 [source-audit-2026-12.md](source-audit-2026-12.md)，决策记录见 [ADR-0001](../adr/0001-v4-positioning-and-skeleton.md)。

> 状态：规划草案 v3（在 v2 基础上吸收评审：Driver Brain 可插拔 / 零 API key 冷启动 / 任务收件箱 / 自治度旋钮 / 砍单顺序）  
> 编写日期：2026-12-27  
> 适用项目：YFcode（`yf`）  
> 改写原则：先跑通“Driver 编排核心 + 可插拔 Driver Brain（谁的模型强就用谁）+ 外部/原生 Worker + 证据化交付”的纵向主线；信任基础设施分级后置；每一项范围都按“用户能感知的价值”排序。v2 的修订说明与 v1 处置见附录 C。

> 参考源码研读基线（均于 2026-12-27 本地浅克隆核对）：
>
> | 项目 | 仓库 | 研读 commit | License |
> |---|---|---|---|
> | pi | https://github.com/earendil-works/pi | `295ba95efc37a1096fe9aea1f6ee518447968008` | MIT |
> | DeepSeek Harness (DSH) | https://github.com/deepseek-ai/deepseek-harness | `a27af8b2726eccfcbdbffc1c79b5100248bb81bc` | MIT |
> | opencode | https://github.com/anomalyco/opencode | `e80852923c7100e0f845af60b4cbf7845d042dd8` | MIT |
> | T3 Code | https://github.com/pingdotgg/t3code | `8406784555e24c284e5af426d715b0afc8f3de8b` | MIT |
> | Alma | https://github.com/yetone/alma | `8e7f287f0475a6c9e4810f32a6172e1ef37a5da5` | MIT |
>
> 本地参考副本：`D:/YFcode-refs/{pi,deepseek-harness,opencode,t3code,alma}`。本文只复述机制与设计启示，不复制源码；若后续直接复用任何 MIT 代码片段，按许可证保留版权声明。

---

## 0. 摘要（TL;DR）

### 0.1 第一阶段（Phase 1）只做一条主线：Convoy Skeleton

**用 8–10 周做出“能日常用”的最小闭环：**

1. **Crew Chat（驾驶聊天室）**：用户只面对一个入口——和 Driver（驾驶员）对话；Driver 把任务拆成合同，派给 Claude Code / Codex / 原生 Worker，结果、diff、验证证据、控制指标都以卡片形式回到聊天里。
2. **可插拔 Driver Brain（核心架构）**：**Driver 是角色，不是引擎**。Brain 可以是：
   - **Claude Code / Codex**（headless / stream-json / exec --json；用户有订阅即可，**零 API key 冷启动**）；
   - **Native Runtime**（有 API key 或本地模型时启用，可选组件）。
   Brain 只通过受控的**编排工具桥**（MCP 优先，CLI bridge 兜底）规划、派单、读证据、验收；不能绕过核心直接改文件/账本（外部 Brain 以只读权限运行，Worker 在独立 worktree 执行）。
3. **同一适配器 · 双角色 Worker**：`claude-code` / `codex` / `native` 既是 Brain 候选，也是 Worker；Worker 在独立 worktree 执行。零 API key 时 Native 可禁用，Driver 想“自己下场”只需用同一适配器新开一个 Worker 会话（或派给另一 Worker）。
4. **两个真实外部适配器**：`claude-code` 与 `codex`（结构化协议优先，PTY 兜底）。不是先接 pi 或通用 ACP——用户真正装的是这两个。
5. **任务收件箱 / 批量车队（主推价值场景）**：把多个任务（“修这 3 个失败测试 + 升级依赖 + 补文档”）攒进 Inbox，设总预算后离开；车队按序/有限并行执行，回来收 `BatchReport`（verified / blocked + 原因 + 待审批）。这是 Phase 1 的“用了就回不去”锚点。
6. **最小并行与隔离**：每任务独立 git worktree；单任务派发 + 单层 2 Worker fan-out + 试驾 2–3 lanes；本地集成者（顺序合并 / 快进）；不自动 push main。
7. **Verification Ladder v0（L0/L1）**：复用项目已有测试/构建；**bugfix 类任务由 Driver 在规划阶段写最轻复现脚本（一个模型调用）并确认基线红 → L1**，无测试仓库也能享受红→绿证据；独立 Test Author、隐藏门禁、多模型 Verifier 放到 Phase 2。
8. **证据与审查**：每次尝试产出轻量 EvidenceBundle（diff、命令、退出码、环境指纹、范围检查、费用 known/estimated/unknown）；Crew Chat 里一键审批 / 打回 / 重做 / 合并；ResultCard 可点“第二意见”（不同供应商的便宜模型对抗评审，只标“参考”，不作证据）。
9. **自治度旋钮（Autonomy Dial，基础版）**：项目级三档 `review_all` / `review_risky`（默认）/ `auto_spotcheck`；低风险命令连续批准 N 次后主动建议加入白名单（需确认）；硬边界不可被调低（越界、受保护路径、密钥、push、破坏性命令仍拦截/需审）。
10. **降低冷启动门槛**：`yf init` 做仓库就绪度体检并生成 `.yf/project.yaml`；内置车队剧本（`quick-fix`、`bugfix-convoy`、`test-drive`、`pr-review`、`inbox-batch`）；支持“试驾模式”；`yf todo add` / 聊天里“加入收件箱”。

**Phase 1 明确不做**：通用 ACP、PTY profile 工厂、自动生成适配器代码、完整入职考试、控制租约 / 接管、教练闭环、远程 paired node、移动端、复杂 DAG 调度、语义租约、自动合并冲突、**shadow checkpoint / 文件时间旅行**（移到 Phase 4）、Native Runtime 全工具集、Merge-of-Best（研究/Phase 3+）。

### 0.2 后续阶段（相承关系）

| 阶段 | 主题 | 核心增量 | 预估（单人全职人周） |
|---|---|---|---|
| **Phase 0** | Spikes | 3–5 天验证：适配器 + **外部 Agent 当 Driver Brain（工具桥/只读约束）**、worktree/验证、WSL2/Windows 边界、基线成本 | 0.5–1 |
| **Phase 1** | **Convoy Skeleton** | Crew Chat + **可插拔 Driver Brain** + 原生最小 Runtime（可选）+ Claude Code/Codex 双角色 Worker + **任务收件箱/批量车队** + worktree + L0/L1 验证（Driver 写 repro）+ 试驾 + 自治度旋钮 + `yf init` + 证据 lite（无 shadow checkpoint） | 8–10 |
| **Phase 2** | **Verified Delivery** | 红灯先行分级（L2/L3）、Test Author、隐藏门禁、门禁质量探针、独立性 tier、意图对齐 diff、**Verified PR / 交付凭证（战略必保）**、验证瘦身（受影响测试） | 5–7 |
| **Phase 3** | **Fleet Learning** | Fit Check 体检 + 轻校准、瘦身能力卡、适配器社区注册表、失败即考题、每周车队体检、路由（含**报价校准**）、**失败即剧本**；Merge-of-Best 研究原型 | 5–7 |
| **Phase 4** | **Takeover & On-call** | 控制租约 / 接管交还 / 摘要、**shadow checkpoint 恢复**、教练候选、CI 红灯→修复车队、IM 审批 | 6–8 |
| 合计 | | | **24.5–33** |

> 估算为“讨论基线，不是承诺”。假设：有经验的 TypeScript 工程师、可复用 MIT 库、不把“原生 Agent 达到 Claude Code 单兵水平”算进目标（Phase 1 只要求 Native Runtime 最小可用；主路径是外部 Brain + 外部 Worker）。Phase 1 砍掉 shadow checkpoint 与 Native 全工具集的收益，抵消 Driver Brain/收件箱/旋钮的新增工作。每阶段结束后用真实速度重新校准。

### 0.3 v3 相对 v2 的核心变化

1. **Driver Brain 可插拔**：Driver 变成角色而不是引擎；Claude Code / Codex / Native 都能当 Brain；**零 API key 也能开机**；Native Runtime 降为可选组件。
2. **新增任务收件箱 / 批量车队**：`yf todo add` / 聊天“加入收件箱” → 设总预算 → 离开 → 回来收 `BatchReport`；这是对抗“不如直接用 Claude Code”的正面价值场景。
3. **Phase 1 砍单顺序明确**：① shadow checkpoint 移到 Phase 4；② Native Worker 仅保留最小工具集；死保 Crew Chat、可插拔 Driver Brain、TaskContract、L0/L1、双适配器、试驾、任务收件箱。
4. **验证 L1 前置**：Driver 规划阶段写最轻复现（repro 文件冻结且受保护），无测试仓库也能走红→绿；完整 Test Author/隐藏门禁仍是 Phase 2。
5. **新增产品机制**：自治度旋钮（Phase 1 基础版）、审批学习建议、ResultCard 第二意见、hunk 级人工反馈（喂 Phase 2 IntentMap / Phase 3 路由 / Phase 4 教练）、验证瘦身（diff → 受影响测试）。
6. **工程与战略修订**：审批等待暂停预算计时；计程表诚实标 `known/estimated/unknown`，招牌改为验证开销占比/人审分钟/返工次数；**Windows 推荐 WSL2 作为执行运行时**（原生 Windows 控制面/Web best-effort）；合同增加轻量 `addenda`（不改范围/验收不升版）；把“上游商品化”列为战略风险，**Verified PR / 交付凭证升为 Phase 2 必保**。
7. **新增创新储备**：Merge-of-Best（hunk 级合流，Phase 3 研究）、报价校准路由（Phase 3）、失败即剧本（Phase 3）、自治度旋钮（Phase 1 落地）。

### 0.4 为什么这样排

- 用户最直接的价值是“**我只说目标，Driver 把活派给 Claude Code/Codex，结果可信地回来**”。没有这条主线，后面的红灯、考试、接管都没有用户。
- **最大用户群是只有 Claude Max / Codex 订阅、没有单独 API key 的人**：Driver Brain 可插拔让“装了 Claude Code 就能用”，同时用用户认为最强的模型做规划，绕开“自研 Driver 不够聪明”的高风险项。
- 验证、托管、学习都是这条主线的**增强层**，必须建立在“有真实任务在跑、有真实数据回流”的基础上；否则就是给空系统做质检。
- **日常单人任务的悖论**：单任务走完整 convoy 流程比直接用 Claude Code 慢。任务收件箱把规划/验证开销摊到一批任务上，并把等待变异步——价值从“更慢的助手”变成“省时间的车队”。
- 先接 Claude Code / Codex，是因为用户已经拥有它们、订阅它们、信任它们；YFcode 的差异化不是“再来一个更弱的单兵”，而是“**信任层 + 调度层 + 协作层**”。

---

## 1. 目标、范围与原则

### 1.1 产品定位

**YFcode 是一个本地优先、模型无关的 Agent 车队工作台：Driver（驾驶员）是角色不是引擎，Brain 可插拔（Claude Code / Codex / Native）；Driver 规划、派单、验收，Worker 在独立 worktree 干活，EvidenceBundle 交付。**

三个关键词：**驾驶（Drive）、协同（Convoy）、证据（Evidence）**。

- **Solo 模式**：Native Runtime 直接完成小任务、私密任务、离线/本地模型任务（需要 API key 或本地模型）。
- **Convoy 模式**：Driver 规划并派单；外部 Agent（Claude Code / Codex）或 Native Worker 执行；Driver 按需自己下场（弹性驾驶）。
- **Driver Brain 可插拔**：`Native Runtime`（有 API key / 本地模型）、`Claude Code`（headless，有订阅即可）、`Codex`（exec --json / app-server）都可以当 Brain。**零 API key 也能开机**：装了 Claude Code 或 Codex 就能用。Brain 通过受控编排工具桥工作，不直接改文件/账本。
- **同一适配器 · 双角色**：适配器既能以 Driver 角色跑（只读 + 编排工具），也能以 Worker 角色跑（独立 worktree + 写权限）。
- **弹性驾驶（Elastic Piloting）**：默认 Driver 只规划、派单、验收；当任务很短、Worker 不可用、合并冲突、或 Worker 卡住时，Driver 自己下场——Native Brain 可创建 native attempt；外部 Brain 可用同一适配器新开写权限的 Worker 会话。不是“永远只规划”，也不是“永远自己扛”。
- **任务收件箱 / 批量车队**：把多个任务攒进 Inbox，设总预算后离开；车队顺序/有限并行执行，回来收 `BatchReport`。这是把 Convoy 开销变成正收益的主推场景。
- **主界面**：Crew Chat。用户对 Driver 说话；Driver 在聊天里发计划、派工单、预览、进度、审批、结果卡片；点卡片下钻到计划画布、Worker 终端/diff、证据与指标。

### 1.2 Phase 1 目标与成功标准

**目标**：让一个新用户在 15 分钟内，在一个真实仓库里完成第一次“Convoy 交付”（**无需提前配置任何 API key**）：

1. `yf init` 识别仓库、生成配置/剧本建议；检测已安装/已登录的外部 Agent；
2. 没有 API key 也能继续：选 Claude Code 或 Codex 作为 **Driver Brain**（有 API key 时也可选 Native Brain）；
3. 打开 Crew Chat 对 Driver 说出目标（如“修复空输入导致 500 的问题，顺便补测试”）；
4. Driver 产出 PlanCard + TaskContract 预览（bugfix 类任务同时写最轻 repro 并确认基线红）；用户确认；
5. Driver 派给 Claude Code 或 Codex（或 Native Worker），在独立 worktree 中实现；
6. Verification v0 跑已配置命令（L0）或复现红灯→绿（L1），产出 EvidenceBundle lite；
7. 聊天里出现 ResultCard：改动文件、diff 摘要、验证结果、验证开销占比、耗时/费用（known/estimated/unknown）；用户点开查看 diff，选择“合并 / 打回重做 / 加入收件箱 / 放弃”；
8. 整个过程的计划、派单理由、Brain/Worker 选择、事件、证据、指标全部可在账本里回放。

**量化验收（Phase 1 退出条件，均在内部基准集上测）**：

| 维度 | 目标 |
|---|---|
| 零 API key 首次交付 | **仅安装并登录 Claude Code 或 Codex（不配置任何模型 API key）**，从 `yf init` 到第一次 verified diff ≤ 15 分钟 |
| 首次成功交付时间 | 新用户（含配置了 API key 的路径）从安装到第一次 verified diff ≤ 15 分钟 |
| 任务完成率 | 在 10 个真实小任务（bugfix / 小 feature）上，至少 8 个产出通过验证且被用户接受的 diff |
| 相对基线 | 单任务：与 Claude Code 单干相比完成率不下降，墙钟时间 ≤ 1.5×，验证开销 ≤ 30%；**批量（Inbox ≥ 3 个独立任务）：总墙钟时间较逐个手动使用 Claude Code 缩短 ≥ 30%，或人工操作分钟数减少 ≥ 50%** |
| Driver Brain | Claude Code、Codex 均可作为 Brain 完成一次真实派单（只读 + 编排工具桥，不能改文件）；Native Brain 在配置 API key/本地模型时可用；中途可切换 Brain |
| 任务收件箱 | 一次批量投入 3 个独立任务，设总预算后无人值守跑完，返回 BatchReport（verified / blocked+原因 / needs_you），预算不超 |
| 外部适配器 | Claude Code、Codex 均支持（作为 Worker）：打开会话、流式事件、中断、关闭、恢复到可继续会话（按 spike 结论标注能力边界） |
| 隔离 | 并行 2 任务 / 试驾 2 路时，worktree 互不污染；主仓库 index/refs 不被触碰 |
| 可恢复 | 杀服务后重启，已提交事件/证据不丢，未完成 effect 可重试或标记未知，不重复副作用 |
| 证据可复现 | 按 EvidenceBundle 里的命令在同一环境指纹下可重跑；结论一致（flaky 单独标注） |
| 零 shadow checkpoint | Phase 1 不依赖、不实现 shadow checkpoint；证据/恢复只靠 git 分支 + diff + 账本 |

### 1.3 Phase 1 In Scope（明确交付物）

- **产品形态**：Crew Chat Web 界面（主）+ CLI（`yf init/run/chat/todo/task/evidence/agents/playbooks`）；移动端只做响应式只读观察（不接输入）。
- **Driver Brain（可插拔）**：`DriverBrain` 接口 + `NativeBrain` + `ExternalBrain`（包装 Claude Code / Codex）；统一编排工具桥（MCP 优先，CLI bridge 兜底）；Brain 选择/切换（`auto` 优先可用外部 Agent，可 `/driver` 指定）；Brain 会话只读 + 仅编排工具；Driver conformance 测试。
- **Native Runtime（可选组件）**：ModelGateway（至少 2 个 provider：OpenAI 兼容如 DeepSeek/Qwen/Ollama + Anthropic）；最小 AgentLoop（流式、工具调用、取消、压缩、会话恢复）；**最小工具集**：规划用 `read/grep/glob`（只读）+ 兜底 Worker 用 `read/write/edit/grep/glob` + 受限 `bash`；权限档位 + 审批（fail-closed）；`AGENTS.md` / `.yf/rules.md` 加载（skills 可后置）。
- **Driver / Orchestrator**：Planner（目标 → 计划 → TaskContract，含可选 repro 脚本）、Scheduler（单任务派发 + 试驾/最小 fan-out）、**Task Inbox / Batch Runner**、Verifier v0（命令执行 + 解析 + 范围检查）、Integrator（本地分支顺序合并 / 快进）、**Autonomy Dial 基础版**。
- **适配器**：`claude-code`、`codex`（结构化优先，PTY 兜底）；同一适配器支持 `driver` / `worker` 两种会话模式；统一 `AgentAdapter` / `NormalizedAgentEvent`；fixture 录制与回放；真实 smoke（可选开关）。
- **工作区**：worktree 创建/清理、setup 缓存、envFingerprint、diff 采集、repro 文件保护；**不做 shadow checkpoint**（Phase 4 才做）。
- **验证 v0**：L0 / L1（见 §5.4）；Driver 规划期写最轻 repro 并确认基线红；命令解析器先支持 exit-code + vitest/jest/pytest/go-test 中的 2–3 个；范围/受保护路径检查；证据包 lite；**验证瘦身（diff → 受影响测试，默认开关）**。
- **Crew Chat**：流式消息、计划卡片、审批卡片、派工/结果卡片、diff 预览、证据/指标卡、**Driver Brain 指示/切换**、**收件箱视图**、**自治度档位**、**ResultCard“第二意见”按钮**、**hunk 级人工反馈**；事件断线重连（cursor replay）。
- **审批学习**：记录人工审批习惯；低风险命令连续批准 N 次后生成“加入白名单”建议卡片（需确认；硬边界不可自动放行）。
- **Playbooks**：内置 `quick-fix`、`bugfix-convoy`、`test-drive`、`pr-review`、`inbox-batch`；`yf init` 生成/补全 `.yf/project.yaml`。
- **测试**：单元、契约（adapter fixtures + driver conformance）、集成（临时 git 仓库 + fake agent/brain）、端到端（Chat → dispatch → verify → merge；Inbox batch）、少量真实模型 nightly。

### 1.4 Out of Scope（后续阶段 / Backlog）

- **Phase 2 起**：独立 Test Author、隐藏门禁、L2/L3、门禁质量探针、意图对齐 diff、**Verified PR / 交付凭证（战略必保）**、Replay 分享、完整验证瘦身（静态依赖图 + 覆盖率保底）。
- **Phase 3 起**：Fit Check / 轻校准 / 能力卡 / 适配器注册表、失败即考题、每周车队体检、基于实绩的路由（含报价校准）、失败即剧本、通用 ACP、PTY profile 工厂。
- **Phase 4 起**：控制租约、接管/交还、TakeoverSummary、**shadow checkpoint 恢复**、教练模式、CI 红灯车队、IM 审批、远程节点。
- **不做 / 研究**：语义代码租约、符号级冲突预测、自动适配器代码生成（不进产品主线）、方案自动竞标、自动 push main、公开排行榜、完整多租户云服务、从零实现模型推理、**Merge-of-Best 自动合流（先做 Phase 3 研究原型，不进 Phase 1/2 承诺）**。

### 1.5 工程原则（不可谈判，按 Phase 1 落地口径）

1. **Durable-first；先落盘，再展示。** 事件/命令/投影/outbox 先写 SQLite 事务，UI 只读投影；模型可见内容必须能从日志重建（`model-visible = logged`）。
2. **适配器是边界，编排层不认识 Provider 名字。** 编排只读 `capabilities` 与规范化事件；`if (provider === "claude")` 只允许出现在适配器内部。
3. **能力不虚报，权限不模拟。** 每个能力位声明 `declared/verified`；未验证按 false 处理并降级。无法强制执行的权限模式不假装支持，能力卡写清 `enforcementBoundary`。
4. **隔离优先。** 每个写任务 / 每次尝试一个独立 worktree；共享目录只读；不把并发写压在同一个 checkout 上靠提醒。
5. **人的最终权威。** 审批无应答 fail-closed；自治度档位不能关闭硬边界；Phase 4 接管时以租约 + epoch fencing 保证旧命令失效。
6. **小内核，重协议。** 自研事件模型、权限、验证、编排语义；Provider 层可暂时包 MIT 库（pi-ai / AI SDK 等），但调用方只认识 `ModelGateway`。
7. **实测而非自述。** 不采信 Worker “已完成”；验证以命令退出码 / 解析结果为准；LLM 评审（含“第二意见”）只作参考，不替代可执行验证、不作为 Evidence 的唯一依据。
8. **一切产物有引用，一切失败可复现。** 日志/diff/测试输出/截图内容寻址存 artifact；账本只存 `artifact://sha256/...` + 摘要；不把大段日志灌进主模型上下文。
9. **价值可度量。** 每个 Phase 有用户价值指标与相对基线实验；机制指标（红灯覆盖率、考试通过率）只作诊断，不作 KPI。
10. **Driver 是角色，不是引擎；Brain 可插拔但必须受控。** 任何 Brain（包括外部 Agent）都只能通过编排工具桥调用核心能力；工具调用经过 schema 校验/审批/事件记录；Brain 不能直接写账本、改证据、绕过范围检查。
11. **零 API key 是一等路径。** 任何 Phase 1 新功能不得假定存在 Native Brain；有外部已登录 Agent 时，产品必须可完成核心旅程。

### 1.6 已验证事实 vs 待验证假设（先 Spike，再承诺）

| # | 假设 | 现状 | 验证方式 | 不成立时的退路 |
|---|---|---|---|---|
| A1 | Claude Code 可被程序化驱动（headless / SDK），能拿到流式事件、能中断、能回答问题/审批 | 文档与社区有大量用法，但未在本机验证版本 | Phase 0 Spike S1（1–2 天） | 降级为 PTY + hooks 约束；能力卡标 `client-boundary` |
| A2 | Codex 可通过 `codex exec --json` 或 app-server 协议驱动，支持会话恢复/中断 | T3 等有实现，但本机版本未测 | Phase 0 Spike S2（1–2 天） | 同上；或先只支持 Claude Code，Codex 延后 1 周 |
| A3 | 外部 CLI 能在“隔离配置目录 + 用户现有登录态”下工作 | 未测；隔离 HOME 可能破坏登录 | Spike S1/S2 一并验证 | 只隔离会话历史/全局记忆/skills，共享最小认证文件；能力卡注明 |
| A4 | Windows 下 worktree + 进程树清理 + 路径约束 + node-pty 可用 | 未测；PTY 屏幕解析脆弱 | Phase 0 Spike S4/S7：原生 Windows vs WSL2 | 执行运行时推荐 WSL2；原生 Windows 控制面/Web best-effort |
| A5 | 真实任务上“Driver + 外部 Agent + 验证”的额外开销可接受 | 未测 | Phase 0 Spike S5 测 Claude Code 单干基线 | 调整默认档位（L0）、扩大 Driver 直做比例 |
| A6 | ACP 能作为后续通用协议覆盖更多 Agent | 仅源码阅读，未实测 | Phase 3 前专门 Spike | 只支持各 Agent 专用适配器 / PTY |
| A7 | 外部 Agent 能当 Driver Brain：通过 MCP 或 CLI 桥调用编排工具、保持只读、能按合同工作 | 未测；这是 v3 架构成立的关键假设 | Phase 0 Spike S6（1–2 天） | 先用结构化输出（JSON 计划）做半自动 Brain；或 Native Brain 为主；或只把外部 Brain 当 Phase 1.5 |
| A8 | 批量收件箱（3 个独立任务）在 Phase 1 机制上可低成本实现且用户体验正收益 | 需实测 | Phase 0 Spikes S5 后做 2 天纸面/可用性走查；Phase 1 W5 实测 | 仍保留收件箱顺序队列；并行/试驾靠后 |
| A9 | 验证瘦身（diff → 受影响测试）在主流框架可覆盖大多数任务且不显著漏检 | 未测 | Phase 1 末在基准集对比全量与子集 | 默认全量，子集只作快速预检 |

> 原则：任何写进“承诺”的适配器能力，必须先有 spike 记录或 fixture 证据；文档中的“支持”与“待验证”分列。

### 1.7 与 agent-design.md 的关系

- [agent-design.md](D:/YFcode/docs/agent-design.md) 只保留定位、参考产品、两种模式、总体架构、协议、差异化；**路线、范围、阶段细节全部以本文件为准**（agent-design §8 只留一行指针）。
- 原 §8 的 v0.1–v0.4 路线、§11 的 13 项创新储备由本文件 **附录 C《旧路线 / 13 项创新的处置》** 统一重排；两处如有冲突，以本文件为准。

---

## 2. 参考产品研读：借什么、不借什么

> 说明：本节保留源码研读的结论，但只列与 Phase 1–4 设计直接相关的机制；详细文件索引见附录 A。WorkBuddy 未做源码级研读，仅按品类提取低门槛体验，不作为设计依据。

### 2.1 Claude Code

**机制要点**

- 交互式 CLI + headless / print 模式（`-p`、`--output-format stream-json`）+ Agent SDK，支持程序化会话、流式消息、工具调用事件、`--resume` 续会话。
- 权限体系成熟：权限模式（只读 / 工作区写 / 完全访问等）、工具允许/拒绝列表、hooks（PreToolUse / PostToolUse 等）、项目级 `CLAUDE.md` 规则、斜杠命令、skills（`SKILL.md`）、subagents、MCP。
- 最近版本内置 checkpoint / rewind（文件级），以及后台任务、IDE 集成、插件/市场。

**YFcode 借鉴**

- 首选适配器：headless/SDK 的结构化事件与中断/恢复；hooks 作为外部 Agent 的**约束网关**（如 PreToolUse 拒绝越界写入，参考 Alma 的 gate 思路，但 fail-closed、可审计）。
- 规则/技能格式：兼容 `SKILL.md` 与 `AGENTS.md`，降低用户迁移成本。
- 权限分层与“模型上下文里告知当前策略”的做法。
- 计划模式、后台任务、会话恢复的 UX 参考。

**不照搬**：Claude Code 内部实现、单一供应商绑定；不把它的 hooks 当作我们安全边界的唯一依赖（外部 CLI 的 hook 可能被绕过或配置失效）。

### 2.2 Codex

**机制要点**

- 自主执行 + 沙箱/审批模式；`AGENTS.md` 项目规则；headless `exec --json`、app-server JSON-RPC（T3 的 `provider-codex` 即基于 app-server）；云侧异步任务与 PR 化交付。
- 强项在于“把任务丢出去、异步拿结果、产出可审阅 PR”。

**YFcode 借鉴**

- 第二个首选适配器；结构化 JSON 事件、中断、会话恢复。
- 沙箱/审批策略映射进统一 `PermissionBridge`。
- PR-native 交付思路 → Phase 2 的 Verified PR / 交付凭证（本地优先，不依赖云）。

**不照搬**：云侧任务锁定；不要求用户把代码传到第三方云。

### 2.3 Orca

**机制要点**

- 多 Agent / 多 worktree 管理、终端管理、浏览器验证、跨机 paired node、worktree 之间切换、UI 操作多个 worker。

**YFcode 借鉴**

- worktree 隔离作为默认（每个写任务独立副本）。
- 并行 worker 的终端/diff 管理（Phase 1 做只读观察 + 简要状态，Phase 4 做接管）。
- 浏览器验证思路 → 作为 Phase 2 的 `visual` 门禁与 Preview 能力（Phase 1 只留接口）。

**不照搬**：以 dashboard/终端窗口为中心的 UI；YFcode 以聊天 + 卡片为主，终端是下钻视图。

### 2.4 Alma

**机制要点**

- Lead（驾驶员）/ Worker 分工：Lead 尽量不碰文件，用引用（`alma:<id>` / `herdr:<pane>`）而不是复制上下文管理线程；报告必须说明“跑了什么、看到了什么”。
- `herdr` 多 Agent 管理：支持 Claude Code、Codex、pi、OpenCode 等；读取各 Agent 会话文件生成统一 transcript；解析屏幕权限提示；PTY 粘贴确认；permission mode 映射。
- Legion 名册：Unit（呼号、角色、agent、model、computer、战绩、lessons、abilities）、Squad、formation、objectives、battle board；任务末尾 debrief 重跑全部 objectives 判定胜负。
- Checkpoint / rewind：shadow git 仓库（alternates、shadow index，不碰用户 index/refs）、按各 Agent 会话格式回退。
- 手机审批、多端实时协同、团队黑板（Boards/Swarm）。

**YFcode 借鉴**

- **Crew Chat 的产品感觉**：Driver 像队长，Worker 像队员；引用式上下文（只给 Driver 摘要/引用，按需读）。
- 报告必须有命令与观察证据（进 EvidenceBundle）。
- shadow checkpoint 技术路线、按 Agent 会话格式的 rewind（Phase 4 按能力逐步接）。
- 名册 + 战绩 + lessons（Phase 3 简化为能力卡 + live 实绩 + 失败教训）。
- 从人类接管/纠正中提炼规则（Phase 4 教练）。
- 从 Alama 踩坑学习：PTY 屏幕解析维护成本极高 → 只作降级/接管；多端状态需事件 seq + 快照 + tombstone。

**不照搬 / 改进**

- Alma 的 Lead 较刚性（不干活，靠 prompt + hook）；YFcode 坚持弹性驾驶，但默认仍由 Driver 派单。
- Legion 战绩主要看“是否跑完/是否全绿”，缺考前校准与版本失效；YFcode 用 Fit Check + 真实任务实绩 + 到期重检（Phase 3）。
- “服务不可达时放行”不做通用策略：写操作/高危默认 fail-closed。

### 2.5 opencode

**机制要点**

- client/server 架构、TUI 体验、provider 无关、LSP 集成、插件/hooks、会话分享、权限策略（override + fallback 分层）、公告板/后台子 Agent Job。
- 会话：prompt 先持久化入 inbox 再调度；工具输出分 `output / content / metadata`；权限策略支持覆盖层（defaults → agent → session）+ fallback（ask）。

**YFcode 借鉴**

- inbox → step 的分层：派单/交还/接管消息先入持久队列再执行，别用内存 Promise 链。
- 权限分层（平台默认 → 项目 → 任务合同 → 当前租约）与工具输出三分。
- 客户端-服务端解耦；Phase 1 先用本地 HTTP + WS + CLI，不重复造编辑器/IDE。
- 会话分享思路 → Replay 分享（Phase 2，本地导出 HTML）。
- LSP / 代码智能 → 后续 Phase 3 增强（诊断、引用、影响面）。

**不照搬**：Effect 重型架构；不一开始做全量 plugin 生态。

### 2.6 T3 Code

**机制要点**

- 清晰的 Orchestrator（决定命令/事件）→ EventSink（单事务写事件+投影+命令回执+outbox）→ EffectWorker（执行 I/O 后以新命令回灌）架构；命令回执幂等；丢失进程的 effect 退役不重放。
- Provider 适配器协议与能力声明（“只声明真正支持的能力、缺能力降级、绝不模拟缺失的权限模式”）；能力按域细分（sessions / turns / streaming / tools / approvals / planning / subagents / context / checkpointing / identity）。
- Checkpoint 安全：hidden refs；`CheckpointRestoreSafety`——文件恢复必须在隔离 worktree，同一 worktree 有其他活动线程时拒绝恢复。
- 契约测试：`adapterContract` + 录制 fixtures 经真实 orchestrator/适配器重放；符号链接坑；客户端连接运行时（cursor、缓存、单连接 owner）。
- 子 Agent / delegate_task 的 `isolation: shared|worktree`、`mode: async|wait`、pending approval/question 状态；有预算的上下文交接。

**YFcode 借鉴**

- 事件账本 / outbox / effect 的工程纪律（Phase 1 核心骨架）。
- 适配器能力声明必须“声明与实测分离”；契约测试 + replay fixtures。
- Checkpoint 恢复的隔离规则；`worktree` 默认隔离。
- 有预算的上下文交接（给 Crew Chat 的 worker 摘要卡片）。

**不照搬**：50+ 字段的巨型能力 schema；把每个 Provider 塞进统一大 schema。YFcode 先 12 个核心能力位，按域分组，细项放备注/证据。

### 2.7 pi

**机制要点**

- 小而稳的 Agent 循环（turn / tool / stream）；可拦截点（before/after tool call、prepareNextTurn、steering/follow-up 队列、取消）。
- JSONL 会话、树状分支、追加式日志、压缩不改历史、fork。
- 扩展（in-process TS）与多形态接入（TUI / Print / JSON / RPC / SDK）；明确的“无内置权限系统”，安全靠外部容器/沙箱。
- durable 任务图与 evals（Docker 隔离、重复次数、配对报告）。

**YFcode 借鉴**

- 原生 Agent Loop 结构（轻量实现，不 fork 整个产品）；会话 JSONL/树状分支思想；RPC JSONL 作为未来适配器协议参考；评测重复/隔离思路。

**不照搬**：把 pi 当第一个用户适配器（用户量不足）；无权限系统的设定不适用于 YFcode 的默认场景。

### 2.8 DeepSeek Harness (DSH)

**机制要点**

- 一切皆插件（Cordis）：模型适配、工具注册、会话日志、Agent 循环都是插件；可撤销。
- 会话日志是事实源，投影派生；“model-visible means logged”；失败尝试记录但不进模型历史。
- 能力接缝：fs / sandbox / subprocess / terminal / exec-host / worktrees 可替换；sandbox policy（read-only / workspace-write / danger-full-access）作为会话事件并在每次请求前告知模型；审批 fail-closed。
- 外部 Subagent provider（Claude Code SDK、Codex app-server、ACP）：只运行一次性任务，只返回最终答案 + 安全诊断，不把全部内心戏灌进父上下文。
- 团队任务板（DAG、CAS、version、writeScopes advisory）；workspace-changes 每 turn 文件快照；goal/plan 模式；ACP server 双向。

**YFcode 借鉴**

- “模型可见即可重建”的日志纪律；投影模型。
- 能力接缝拆分（SandboxPolicy / ApprovalService / WorkspaceChanges）。
- 外部 Agent 返回“最终答案 + 安全诊断 + 终端结果”，不灌全部轨迹 → 简报式上下文 + EvidenceBundle。
- 每 turn 文件快照思想（接管前后 diff，Phase 4）。
- 明确写租约只是 advisory 的教训 → Phase 1 用 worktree 隔离 + 路径范围检查；后续再做更严的写租约。

**不照搬**：Team 共享同一个 checkout 的模型；只靠提示词的 plan mode；没有独立验证的 goal judge。

### 2.9 WorkBuddy 类工作助手（未做源码研读）

- **只借鉴**：低门槛入口、自然语言即用、结果在聊天/IM 里交付、非开发者也能看懂的状态反馈。
- **不借鉴**：泛办公大而全、与代码仓库无关的工具生态。
- **在 YFcode 的落点**：Crew Chat 的卡片化表达、`yf init` 零配置启动、Phase 4 的飞书/企微审批。

### 2.10 横向对照与 YFcode 的空位

| 主题 | 参考产品已做 | YFcode 的增量（落地阶段） |
|---|---|---|
| 多 Agent 调度 | Orca 的 worktree/多终端；Alma 的 Lead/roster；T3 的 subagent/delegate_task；DSH 的 team board | **Crew Chat 统一入口 + 契约派单 + 试驾对比 + 证据化结果**（Phase 1–2） |
| 验证 / 信任 | Alma objectives/debrief；opencode goal judge；DSH workspace-changes；T3 checkpoint/权限 | **Verification Ladder（L0–L3）+ 独立性 tier + 可推导隐藏门禁 + 门禁质量探针 + 交付凭证**（Phase 2） |
| 异构 Agent 接入 | T3 能力声明/契约测试；Alma herdr；DSH subagent providers；opencode ACP | **瘦身能力卡 + Fit Check + 本地实绩路由 + 社区适配器注册表**（Phase 3） |
| 人机协作 | Alma 接管/PTY/手机；T3 上下文交接；opencode 分享 | **Crew Chat 内联审批 + 试驾 + Phase 4 控制租约接管/交还/教练** |
| 工程底座 | DSH 日志/插件；T3 事件/outbox；opencode inbox/权限策略；pi 小内核 | **把上述纪律组合成自己的最小内核，围绕 Phase 1 用户价值做端到端** |
| 低门槛 / 生态 | WorkBuddy 类桌面入口；Claude Code skills/MCP；opencode share | **`yf init` 仓库就绪度 + 剧本 + 中国模型/IM 优先 + Replay 分享**（Phase 1–3） |

---

## 3. 产品形态与用户体验

### 3.1 Crew Chat（驾驶聊天室）——主界面

**目标**：让用户像给一个靠谱的队长发消息一样使用多个 Agent，而不是同时盯多个终端/窗口。

**参与者**

- **你（人类）**：说话、确认计划、审批、看结果、点“试驾/打回/合并”。
- **Driver（驾驶员，Brain 可插拔）**：唯一默认对话对象；Brain 可以是 Claude Code / Codex（headless，只读 + 编排工具桥）或 Native Runtime；负责理解目标、拆任务、写合同、选 Worker、盯进度、验收、汇报。
- **Workers（外部/原生）**：不以“人”的身份直接刷屏；只在关键节点以结构化卡片出现（开始/需要审批/完成/失败/产出摘要）。
- **系统卡片**：PlanCard、ContractCard、ProgressCard、ApprovalCard、ResultCard、EvidenceCard、CostCard、ErrorCard，以及 Phase 1 新增：`inbox.card`（收件箱/批量报告）、`insight.card`（审批学习建议/第二意见/自治度提示）。

**消息/卡片类型（规范化）**

| 类型 | 触发 | 示例内容 | 可执行动作 |
|---|---|---|---|
| `user.message` | 用户输入 | 自然语言 / 斜杠命令 | — |
| `driver.message` | Driver 回复/汇报 | 计划说明、问题澄清、总结 | — |
| `plan.card` | Planner 产出 | 任务列表、依赖、选谁、预计时间/费用、验证档位 | 确认 / 修改 / 调整 Worker / 取消 |
| `contract.card` | 派单前 | 目标、范围、验证命令、预算、报告要求 | 确认派发 / 改范围 / 取消 |
| `progress.card` | Scheduler 状态变化 | “Claude Code 正在实现 T1（第 2 次尝试）… 已 6 分钟” | 查看详情 / 中断（需确认） |
| `approval.card` | Worker 请求审批 | 命令/文件改动/网络请求 + 风险说明 | 允许一次 / 始终允许（按策略）/ 拒绝 |
| `result.card` | 验证完成 | diff 摘要、验证结果、费用、独立 tier、风险提示 | 看 diff / 合并 / 打回（附原因） / 再试 / 试驾对比 |
| `evidence.card` | 点击证据 | 命令、退出码、输出摘录、环境指纹、artifact 链接 | 复制重放命令 / 下载 / 查看原始日志 |
| `question.card` | Driver 需要澄清 | 问题 + 建议选项（≤3） | 选择 / 自由输入 |
| `error.card` | 适配器/系统错误 | 原因、影响、重试建议 | 重试 / 换 Worker / 转人工（Solo 接手） |

**输入与命令**

- 自然语言：直接说目标/要求/纠正；Driver 负责转成计划。
- 斜杠命令（聊天内可用）：
  - `/plan` 只出计划不执行；`/run` 按当前计划执行；`/race 2` 用 2 个 Worker 试驾；`/status` 查看当前任务；`/stop` 取消当前 run；`/verify` 重新验证；`/agents` 查看可用 Agent；`/init` 体检仓库；`/driver [auto|native|claude-code|codex]` 查看/切换 Driver Brain；`/todo <任务>` 加入收件箱；`/inbox` 查看/启动批量；`/autonomy [review_all|review_risky|auto_spotcheck]` 切换自治度；`/help`。
  - Phase 4 增加 `/takeover`、`/handback`、`/coach`。
- 快捷键/按钮：审批、合并、打回、查看 diff、复制复现命令、**第二意见**、**hunk 级 👍/👎/批注**、**加入收件箱**。

**布局**

- 顶栏：当前仓库 · **Driver Brain 徽标（如 `Brain: Claude Code`，可点切换）** · 自治度档位（可点切换）· 当前 Run 状态。
- 左/主栏：Crew Chat 消息流（按时间；卡片可折叠）。
- 右栏（可收起）：`计划 | 收件箱 | 当前 Worker | 证据` 四个页签；计划画布（任务节点 + 状态 + 依赖 + Worker 徽标 + 验证徽标）；收件箱视图（批量队列/状态/总预算）。
- 底部：输入框 + 计程表（墙钟/活跃时间、验证开销占比、人审分钟、返工次数、费用 known/estimated/unknown）+ 当前验证档位。
- 移动端（响应式）：聊天流 + 审批/结果卡片；计划画布折叠；终端只读。

**状态诚实**

- UI 不根据本地计时推断“完成/失败”，以服务端投影为准（T3 经验：turn 结束与 checkpoint 完成是两个状态）。
- 任何“验证通过”必须能点开看到命令与退出码；没有证据就不显示绿色。

### 3.2 驾驶舱（下钻视图，不是主入口）

- **计划画布**：任务节点（状态、Worker、attempt、验证档位、费用），支持点击展开合同/证据/日志；Phase 1 只读 + 重排/取消；拖拽改依赖放后续。
- **收件箱视图**：批量任务队列（queued / planning / working / needs_you / verified / blocked / failed）、总预算进度、BatchReport；支持添加/排序/取消/启动。
- **Worker 详情**：会话状态、当前 turn、事件流（规范化后的）、终端只读（如可用）、diff、审批历史。
- **证据/账本视图**：事件时间线、EvidenceBundle、artifact 下载、复现命令、hunk 反馈记录。
- **Agents 视图**（Phase 1 做已检测 + 手动配置 + Driver Brain 可用性；Phase 3 接 Fit Check / 能力卡）。
- **Playbooks 视图**：列出内置/项目剧本，可查看步骤与一键运行。

### 3.3 首次使用流程（Onboarding）

```text
安装 yf → 在仓库目录执行 `yf`（或打开 Web 地址）
  │
  ▼
[1] yf init 仓库体检（自动）
    - 识别语言/包管理器/框架/测试/ lint / typecheck / build 命令
    - 识别受保护路径（lockfile、CI、测试配置、迁移目录）
    - 检测本机已安装的 Agent（claude / codex）与登录状态（只读探测）
    - 输出 Agent Readiness 分数与建议；生成 .yf/project.yaml（可编辑）
  │
  ▼
[2] 选择 Driver Brain（零 API key 可跳过配置）
    - 若检测到已登录的 Claude Code / Codex → 推荐作为 Driver Brain（headless；无需 API key）
    - 也可选 Native Runtime：配置 provider（DeepSeek / OpenAI 兼容 / Anthropic / Ollama），填 API key（存本地/环境变量）
    - 两者都可用时按建议优先级（可配置）自动选，可在顶栏/`/driver` 切换
    - 没有任何可用 Brain → 显示“安装/登录 Claude Code 或 Codex，或配置一个模型 provider”的引导
  │
  ▼
[3] 进入 Crew Chat，Driver（当前 Brain：Claude Code / Codex / Native）主动打招呼：
    “已识别到 Claude Code 与 Codex。我可以用它们来规划并派活，也可以直接开干。”
    + 建议按钮：[修一个 bug] [把几个任务加入收件箱] [代码审查] [先看看仓库]
    + 说明当前 Driver Brain、自治度档位（默认 review_risky）、预算
  │
  ▼
[4] 用户说目标 → Driver 出 PlanCard（选谁、是否写 repro、验证档位、预算）
    → 用户确认 → 派单 → 过程中审批/审批学习建议 → ResultCard → 合并/打回/加入收件箱
```

**目标**：零 API key 也能跑——只要本机有 1 个已登录的外部 Agent，就能同时充当 Brain + Worker 完成全流程；有 API key/本地模型时启用 Native Brain/Worker。首次成功交付 ≤ 15 分钟。

### 3.4 `yf init` 与 Agent Readiness

**检测项**

| 类别 | 检测 | 输出/建议 |
|---|---|---|
| 语言/工具链 | package.json / pyproject.toml / go.mod / Cargo.toml / 文件扩展 | 记录到 project.yaml |
| 命令 | scripts、Makefile、justfile、CI 配置 | 建议 test / lint / typecheck / build 命令 |
| 测试框架 | vitest / jest / pytest / go test / cargo test | 选择解析器；识别测试目录 |
| 保护路径 | lockfile、CI 配置、测试配置、数据库迁移、生成文件 | 写入 `protectedPaths` |
| 仓库规则 | AGENTS.md、CLAUDE.md、.cursor/rules、README | 提示可迁移/引用为 `.yf/rules.md` |
| Agent 可用性 | `claude --version`、`codex --version`、登录态探测（只读） | 显示可用 Worker；不自动登录 |
| 风险提示 | 没有测试、没有 lint、巨大文件、未提交改动 | 给出改进建议；不阻塞 |

**输出**：`.yf/project.yaml`（可提交到仓库，团队共享）+ 终端/聊天里的 Readiness 摘要卡片（分数仅作参考，不制造焦虑）。检测到的可用 Brain 会写入 `driver` 段（如 `priority: [claude-code, codex, native]`，按登录态过滤后生效），用户可修改。

**Readiness 分数（示例维度，非承诺）**：命令可发现性、测试覆盖信号（是否有测试命令/测试文件）、规则文件、保护路径、Agent 可用性。只用于引导，不作为门禁。

### 3.5 车队剧本（Playbooks）

**定义**：可版本化的 YAML，把“这类任务应该怎么跑”固化下来；用户可一键运行或让 Driver 自动匹配。

**内置剧本（Phase 1）**

| id | 场景 | 默认团队 | 默认验证 | 说明 |
|---|---|---|---|---|
| `quick-fix` | 小改动/单文件 | Driver Brain 通过一个新 Worker 会话完成（同一外部适配器；或 Native 有 API key 时） | L0 | 低开销快路径；不启动完整车队 |
| `bugfix-convoy` | 有复现的 bug | Driver Brain + 1 个 Worker（Claude Code/Codex 优先）+ 可选试驾 | L1（Driver 写 repro 确认红）否则 L0 | Phase 1 主推单任务剧本 |
| `test-drive` | 高价值/选型不确定 | 2–3 个 Worker 并行（隔离 worktree） | L0/L1 各 lane 各自 | 并排对比证据/成本，人选一个 |
| `pr-review` | 审查已有 PR/分支 | Driver Brain（评审）+ 可选第二意见模型 | 人工 + 静态检查 | 不写代码，产出 review 卡片/评论草稿 |
| `inbox-batch` | **多个独立任务批量执行（主推价值场景）** | Driver Brain + 队列，顺序优先，路径不重叠时允许 2 并行 | 每任务 L0/L1 自动 | 设总预算后离开；返回 `BatchReport`；见 §6.8 |
| `feature-plan` | 较大需求 | Driver 拆解为多个任务（Phase 1 先支持 1 层依赖） | L0/L1 | 计划确认后逐任务执行 |

**剧本文件示例（示意）**

```yaml
# .yf/playbooks/bugfix-convoy.yaml
version: 1
id: bugfix-convoy
description: 修复有明确复现的 bug，产出可验证 diff
when:
  taskTypes: [bugfix]
team:
  driver: { brain: auto, priority: [claude-code, codex, native] }   # 谁的模型强就用谁；零 API key 也能选外部 Agent
  workers:
    - role: fixer
      candidates: [claude-code, codex, native]
      strategy: first-healthy        # 按顺序选第一个可用的；可配置为 race
      maxAttempts: 2
verification:
  level: auto                        # 有 repro → L1，否则 L0
  commands: [test, lint]
  requireScopeCheck: true
  maxRework: 2
budget:
  maxMinutes: 30
  maxCostUsd: 2.0
git:
  merge: local-branch                # 合并到本地集成分支；不自动 push
  push: false
report:
  required: [summary, changedFiles, diff, commands, tests, risks]
```

> Phase 1 的剧本引擎保持简单：按 `taskTypes` 匹配、按顺序选 Worker、固定验证/预算/报告要求；不做条件分支 DSL。复杂编排留给 Phase 2+。

### 3.6 关键用户旅程

**旅程 A：Solo 快修（≤ 10 分钟）**
- 用户：“把 README 里的端口 3000 改成 4000。”
- Driver 判断为小任务 → 走 `quick-fix`：用同一 Brain 适配器开一个写权限 Worker 会话（或 Native 有 API key 时用原生 Worker）→ L0（无测试则只做 diff/范围检查）→ ResultCard → 用户合并。不启动完整车队。

**旅程 B：Convoy 修 bug（零 API key 主路径）**
- 用户只有 Claude Code 订阅、没有 API key。`yf init` 检测到已登录 Claude Code → 自动选为 **Driver Brain**（只读 + 编排工具桥）；Worker 用 Codex（若已装）或 Claude Code 新会话。
- 用户：“登录接口在空密码时 500，帮我修一下并补测试。”
- Driver（Brain）读相关代码 → 写最轻 repro 脚本 → 在基线确认红灯（红签名有效）→ 生成 PlanCard（Worker=Codex，L1，预算 20 分钟）→ 用户确认 → TaskContract → 独立 worktree → Codex 实现并提交 → 验证 worktree 运行现有测试 + repro → EvidenceCard → ResultCard（含验证开销占比、人审分钟）→ 用户看 diff 后合并到本地集成分支。

**旅程 C：试驾对比（Test Drive）**
- 用户：“这个重构用 Claude Code 还是 Codex 靠谱？”
- 用户 `/race 2` 或选择 `test-drive` 剧本 → 同一合同，2 个隔离 worktree 并行，预算各自封顶 → 两条 lane 独立验证 → 并排对比卡片（diff、验证结果、耗时、费用 known/est/unknown、风险）→ 用户选一条合并 → 结果记入账本供 Phase 3 路由使用。试驾期间占用并发槽，其他任务排队（UI 明确提示）。

**旅程 D：审批 / 卡住 / 自治度**
- Worker 要跑白名单外命令或改 `package.json` → ApprovalCard 弹出（预算计时暂停，人工等待单列）→ 用户允许/拒绝；无应答 fail-closed。
- 同类低风险命令（如 `pnpm test`）连续批准 N 次后，出现 `insight.card`：“过去 12 次都允许，是否加入本项目白名单？” 用户一键确认后写入 `policy.yaml`（可撤销；硬边界永不自动放行）。
- Worker 超时/反复失败 → Driver 先重试/换 Worker；仍失败则 `error.card`，提供“交给 Driver 自己修 / 换人 / 放弃”。自治度档位 `auto_spotcheck` 下仍会抽样让人复核。

**旅程 E：任务收件箱·批量车队（主推价值场景）**
- 用户：“修这 3 个失败测试、把 eslint 升到 9、补一篇部署文档。” → 聊天里逐个“加入收件箱”或 `yf todo add ...` → 打开 Inbox 卡片，看到 5 个任务、预估各 5–20 分钟，设总预算 60 分钟 / $3 → 点“启动批量”后离开。
- 车队顺序执行（路径无重叠时最多 2 并行）：每个任务独立合同/worktree/验证；需要审批或澄清的进入 `needs_you` 并跳过继续下一个；结束时生成 `BatchReport`：3 verified（证据链接）、1 blocked（原因+证据）、1 needs_you（等你批准的审批卡）；总花费/耗时未超预算。用户回来一键合并 verified 的分支，或把 blocked 任务重新排入队列。

**旅程 F：ResultCard 第二意见**
- 用户对某结果不放心 → 点 ResultCard 上“第二意见” → 用一个**不同供应商**的便宜模型（如 DeepSeek 级）读取合同 + diff + 验证输出，产出对抗评审（疑虑/风险/缺失测试，≤300 字）→ 显示为 `参考意见` 卡片，明确标注 `独立性 T2（如不同供应商）/ 非证据`；不计入 verified 条件，也不进入不可信 Worker 的可见上下文。

### 3.7 费用计量、预算与“真实计程表”

- 每次 run/任务/attempt/批量记录：
  - `wallMs`（墙钟）、`activeMs`（实际执行/验证耗时）、`humanWaitMs`（等待人工审批/澄清的时间，**不计入 maxMinutes**）；
  - 验证耗时与验证开销占比（验证耗时/总活跃耗时；验证费用/总费用）；
  - 人审分钟数（审批、澄清、人工复核）、返工次数；
  - token/费用（若 provider/CLI 返回过 usage）并标注 `costKnowledge: known | estimated | unknown`。
- **不要把“精确计费”当招牌**：外部 Agent（尤其订阅制 CLI）常不暴露 token/费用。UI 明确显示 `known` / `estimated` / `unknown`，不假装精确；招牌指标用系统自己能精确统计的：**验证开销占比、人审分钟、返工次数、批次完成率**。
- 聊天底部计程表示例：`本次 run：墙钟 12m · 活跃 9m · 验证开销 18% · 人审 2m · 返工 0 · 费用 ≈$0.42（estimated）`。
- **审批等待暂停计时**：Worker 等待人工审批/Driver 等待用户回答期间，`maxMinutes` 计时暂停并累计 `humanWaitMs`；恢复后继续；UI 明确显示“等待你审批（暂停计时）”。成本预算在等待期间不产生模型调用，自然不增长。
- 预算超限：默认**先暂停任务并询问**（“继续 / 加预算 / 降级模型 / 放弃”），不静默超支；批量场景按 Batch 总预算 + 单项上限双重执行（§6.8）。
- 本地模型（Ollama 等）费用记 0，但记录耗时。
- **计费异常**：外部 CLI 若报错/返回未知 usage，记 `unknown`，不推算假精确值；估算区间必须标 `estimated` 并在报表中区分。

---

## 4. 总体架构

### 4.1 技术选型（v2 建议）

| 层 | 选型 | 说明 |
|---|---|---|
| 语言/运行时 | TypeScript（strict、ESM）、Node.js ≥ 22 | 原生 `fetch`、跨平台；不要求用户装 Bun/Rust |
| 包管理/构建 | pnpm workspace；构建统一用 `tsdown`（或 `tsup`，二选一） | 不自造构建链 |
| 测试 | Vitest + 临时 git 仓库集成夹具；`fixtures/` 回放 | 见 §10 |
| 服务端 | Node HTTP + WebSocket；Fastify 或 Hono（二选一，保持路由薄） | 默认只监听 `127.0.0.1`，带 token |
| 存储 | SQLite（WAL）+ `better-sqlite3`（或 `node:sqlite`，Week 1 决定） | 事件、投影、outbox、索引 |
| Artifact | 内容寻址文件（`~/.yf/artifacts/<sha256>`，可配置） | 日志、diff、测试输出、截图 |
| 模型接入 | `ModelGateway` 内部可包 MIT 库（pi-ai / Vercel AI SDK） | 调用方只认识自家接口；先支持 OpenAI 兼容 + Anthropic + Ollama |
| 前端 | React + Vite；xterm.js（只读终端，Phase 4 接管输入） | Crew Chat 为主；移动端响应式 |
| 终端/PTY | node-pty（仅在 PTY 降级适配器/接管时用） | 进程组清理显式实现；PTY 数量上限/回收 |
| Git | 直接调用 `git` CLI（worktree、shadow checkpoint、diff、patch） | 所有命令带超时/输出上限/禁用 hooks 环境控制 |
| 遥测 | 默认本地；远程遥测需显式 opt-in | 隐私优先 |

### 4.2 Monorepo 结构

```text
yfcode/
  packages/
    contracts/          # Zod schema + 类型 + 版本号：Run, TaskNode, TaskContract, Playbook, DeliverableEnvelope, EvidenceBundle, InboxItem, CapabilityCard, events...
    core/               # 事件账本、命令/投影/outbox、状态机、artifact store、IDs、时钟、幂等、日志
    workspace/          # worktree 管理、setup 缓存、envFingerprint、diff、路径/范围检查（shadow checkpoint 在 Phase 4）
    runtime/            # Native Runtime（可选）：ModelGateway、最小 AgentLoop、只读规划工具、最小 Worker 工具集、权限/审批、会话
    adapter-sdk/        # AgentAdapter / AgentSession / NormalizedAgentEvent / Capability 声明 / Replay Harness / fake agent
    driver-brain/       # DriverBrain 接口、NativeBrain、ExternalBrain（包装适配器）、编排工具桥（MCP 服务 + CLI bridge）、Brain 选择/切换
    adapters/
      claude-code/      # Claude Code 适配器（worker 模式 + driver 模式；结构化优先；PTY 兜底）
      codex/            # Codex 适配器（worker/driver 模式；exec --json / app-server；PTY 兜底）
      native/           # 原生 Agent 作为适配器的包装（供统一编排调用；Solo 可直连 runtime）
      acp/              # Phase 3 可选通用 ACP 适配器（Phase 1 不写）
      pty/              # Phase 3/4 共享 PTY 降级与接管；Phase 1 只允许各适配器内部的最小 PTY 兜底
    orchestration/      # Planner、Scheduler、Inbox/Batch Runner、Verifier v0、Integrator、Driver policy、Autonomy Dial、Race、Playbook runner
    verification/       # Verification Ladder、命令执行/解析、范围与完整性检查、repro 保护、EvidenceBundle 组装（Phase 2 扩展红门禁）
    server/             # HTTP/WS API、事件流游标、Crew Chat 后端、artifact 下载鉴权
    cli/                # `yf` 命令：init/run/chat/todo/task/evidence/agents/playbooks/serve/share(Phase 2)
    insights/           # Phase 3：Fit Check、能力卡、失败即考题、路由、车队体检（Phase 1 不建）
    takeover/           # Phase 4：租约、接管/交还、摘要、shadow checkpoint 恢复、教练（Phase 1 不建）
  apps/
    web/                # Crew Chat + 计划画布 + 收件箱 + 下钻视图（React）
  fixtures/
    adapters/           # 录制的协议 fixture（脱敏）：claude-code / codex / fake
    brains/             # Driver Brain 行为夹具（fake brain 走完规划/派单/验收；真实 Brain replay）
    repos/              # 临时 git 仓库夹具场景（bugfix、空输入、越界改动等）
    adversarial/        # 恶意/作弊 Worker 夹具（Phase 2 大量用）
  docs/
    adr/                # 关键决策记录（从 Phase 0 开始）
```

**依赖方向**：`contracts` 无运行时依赖；`core` 只依赖 `contracts` 与基础库；`workspace / runtime / adapter-* / driver-brain / verification` 依赖 `contracts`/`core`；`orchestration` 组合下层；`server / cli / apps` 只做传输与展示；`insights / takeover` 后续叠加。禁止下层 import 上层；禁止编排层按 `provider` 名字写业务分支。`driver-brain` 只通过 `AgentAdapter` 接口驱动外部 Brain，不允许 import `adapters/*` 具体实现。

### 4.3 总体架构图（v3：Driver Brain 可插拔）

```text
┌──────────────────────────────────────────────────────────────┐
│  交互层   Crew Chat (Web)  │  CLI (yf run/chat/todo/task)  │ Phase 4: IM/移动 │
└───────────────────────────┬──────────────────────────────────┘
                            │ WebSocket / HTTP (127.0.0.1, token)
┌───────────────────────────▼──────────────────────────────────┐
│  Driver 编排核心（受控、可审计）                                │
│  Planner · Scheduler · Inbox/Batch · Verifier v0 · Integrator │
│  Playbook Runner · Autonomy Dial · 权限/审批 · 事件账本         │
├──────────────────────────────────────────────────────────────┤
│  Driver Brain 可插拔（谁的模型强就用谁；只通过编排工具桥操作）    │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐         │
│  │ NativeBrain  │  │ Claude Code  │  │   Codex      │         │
│  │ API key/本地  │  │ 订阅即可      │  │ 订阅即可      │         │
│  └──────────────┘  └──────────────┘  └──────────────┘         │
├──────────────────────────────────────────────────────────────┤
│  Workers（同一适配器 · 双角色 · 独立 worktree）                 │
│  claude-code │ codex │ native（最小，可选）│ Phase 3+: acp/pty │
├──────────────────────────────────────────────────────────────┤
│  Workspace（隔离）                                             │
│  git worktrees · setup cache · envFingerprint · diff · repro  │
├──────────────────────────────────────────────────────────────┤
│  Core：事件账本 / 命令 / 投影 / Outbox / Artifact Store        │
│  SQLite (WAL) + ~/.yf/artifacts   （shadow checkpoint → Phase 4）│
└──────────────────────────────────────────────────────────────┘
```

> 读图要点：**Driver Brain 不是特权层**。无论 Brain 是外部 Claude Code/Codex 还是 Native，规划/派单/验收都只能通过编排核心暴露的工具桥（MCP / CLI bridge）发起，核心做 schema 校验、权限、预算、事件记录；Brain 会话本身只读，不能直接改文件/账本/证据。Worker 才是写权限执行者，位于独立 worktree。

### 4.4 核心模块职责

| 模块 | Phase 1 职责 | 关键约束 |
|---|---|---|
| `contracts` | 所有跨模块 schema、事件类型、版本与迁移测试（含 DriverBrain、InboxItem、Batch） | 不依赖运行时；向后兼容策略明确 |
| `core` | 命令决定 → 事务写事件/投影/outbox；幂等命令回执；状态机；artifact store | 外部 I/O 不进事务；投影可由事件重建 |
| `workspace` | 创建/清理 worktree；运行 setup；envFingerprint；路径范围检查；diff/patch 采集；repro 文件保护 | 不触碰主仓库 index/refs/stash；隔离 git config/hooks；**Phase 1 不做 shadow checkpoint** |
| `runtime` | **可选** Native Runtime：最小 AgentLoop、ModelGateway、只读规划工具、最小 Worker 工具集、权限/审批、会话 | 工具执行走统一策略管线；未配置 API key 时整体可禁用 |
| `driver-brain` | `DriverBrain` 接口；NativeBrain（包 runtime）；ExternalBrain（包适配器 driver 模式）；编排工具桥（MCP 服务 + CLI bridge）；Brain 选择/切换；Driver conformance | 外部 Brain 只读 + 仅编排工具；工具调用经核心校验/审批/事件；不 import 具体适配器 |
| `adapter-sdk` | 定义 `AgentAdapter`/`AgentSession`/规范化事件/能力声明/探测；driver 角色会话能力；Fake/Replay Harness | 能力声明必须带 `verified` 状态；测试优先用 replay |
| `adapters/claude-code` | 驱动 Claude Code：worker 模式（读/写会话）与 driver 模式（只读 + 编排工具桥）；打开/流式/中断/恢复/关闭；可选 hooks 约束 | 以 Spike S1/S6 实测结果为准；能力边界如实写 |
| `adapters/codex` | 驱动 Codex：worker 模式与 driver 模式；exec --json / app-server；同上 | 以 Spike S2/S6 实测结果为准 |
| `orchestration` | Planner 产出计划/合同（含可选 repro）；Scheduler 派发/重试/换人/试驾；Inbox/Batch Runner；Verifier v0；Integrator；弹性驾驶策略；Autonomy Dial；审批学习建议 | 只读能力/配置；不按 provider 名字分支；Brain 工具调用一律走命令 |
| `verification` | L0/L1 命令执行、输出 artifact、解析器、范围检查、repro 保护、验证瘦身、EvidenceBundle lite；Phase 2 扩展红门禁/隐藏测试/独立性 tier | 无证据不判 verified；解析失败不伪造通过；repro 文件 hash 冻结 |
| `server` | REST + WS 事件流（cursor replay）；artifact 下载鉴权；Crew Chat 后端；Inbox/Batch API；driver 工具桥端点（本地 token 鉴权） | 只监听本地；慢消费者有界队列；UI 以投影为准 |
| `cli` | `yf init/run/chat/todo/task/evidence/agents/playbooks/serve` + `yf driver-tool`（CLI bridge 内部命令）；脚本可无头调用 | 与 Web 调同一服务 API，不绕过账本 |

### 4.5 领域模型与术语

| 概念 | 说明 | 关键字段（示意） |
|---|---|---|
| **Run** | 一次顶层目标（用户请求）及其所有产物 | id, title, repoRoot, baseRef, playbookId?, status, budget, createdAt |
| **TaskNode** | Run 里的一个工作单元（DAG 节点，Phase 1 仅单层依赖） | id, runId, title, taskType, state, dependsOn, contractId?, assignee?, attempts[] |
| **TaskContract** | 派给 Worker 的合同：目标、范围、验证、约束、预算、报告要求 | id/version, goal, scope, verification, budget, report, frozenDigest |
| **Attempt** | 某 Worker 对合同的一次尝试（试驾=多个 Attempt 同一合同） | id, taskId, contractId, lane?, workerSessionId, branch, state, resultRef? |
| **WorkerSession** | 一个 Worker 的实际执行会话（原生或外部） | id, adapterId, transport, nativeSessionRef?, worktreeId, capabilitiesSnapshot, status |
| **DriverBrainSession** | 当前 Run 绑定的 Driver Brain（可切换） | id, runId, brainKind('native'\|'claude-code'\|'codex'), adapterSessionRef?, model?, readOnly:true, switchedAt |
| **InboxItem** | 收件箱中的一个待办任务条目 | id, title, goal, taskType?, priority?, dependsOn?, state, runId?, resultRef?, createdAt |
| **Batch** | 一次批量运行（一个收件箱批次的执行实例） | id, inboxItemIds[], budget, concurrency, status, reportRef?, startedAt, endedAt? |
| **DeliverableEnvelope** | Worker 交付：提交、改动文件、自述、引用 | contractId, attemptId, status, branch, commits, changedFiles, selfReport |
| **VerificationRun** | 一次验证执行（命令、退出码、解析、范围检查） | id, attemptId, level, commands[], integrity, envFingerprint, verdict |
| **EvidenceBundle** | 某 Attempt 的交付证据包（Phase 1 为 lite 版） | id, digest, taskId, attemptId, contractDigest, base/head, diffRef, verification, verdict |
| **RaceGroup** | 一次试驾（同一合同的多个并行 Attempt） | id, taskId, lanes[], status, winnerAttemptId? |
| **Playbook** | 车队剧本（角色、验证、预算、合并策略） | id, version, when, team, verification, budget, git |
| **CapabilityCard**（Phase 3） | 某 Agent 版本/模型/环境的诚实能力与实绩 | id, adapterId, version, capabilities, fit, live, status, expiresAt |
| **Artifact** | 内容寻址附件 | hash, size, mediaType, path, redactionState |
| **ControlLease / TakeoverSummary / CoachCandidate**（Phase 4） | 接管、交还摘要、教练候选 | 见 §7.3 |

### 4.6 状态机

**Run**

```text
created → planning → awaiting_plan_approval → executing → verifying? → completed
                         │                      │
                         ▼                      ├─▶ partially_completed（部分任务失败）
                      cancelled                 ├─▶ blocked（等待人工）
                                                └─▶ failed
```

**TaskNode**

```text
proposed → contracted → ready → working → submitted → verifying → verified → merging → merged
                │                    ▲                     │
                │                    └──── rework ◀─────────┤
                ▼                                          ▼
       blocked / cancelled                        rejected / failed
```

**Attempt**

```text
created → running → submitted → verifying → verified | rejected | failed | cancelled
```

**WorkerSession**

```text
starting → idle ⇄ working → settled → closed
                │
                └─▶ crashed（保留引用，可按适配器能力恢复或标记 needs_resume）
（Phase 4 增加：quiescing → human_controlled → handback_pending）
```

**RaceGroup（试驾）**

```text
created → running（N lanes 并行）→ all_settled → awaiting_choice → chosen / discarded
```

**InboxItem（收件箱条目）**

```text
draft → queued → planning → working → verifying → verified → merged
            │          │            │           │
            │          │            │           ├─▶ blocked（原因 + 证据）
            │          │            │           └─▶ needs_you（等待审批/澄清，跳过继续下一个）
            │          │            └─▶ failed
            ▼          ▼
        cancelled   cancelled
```

（Batch 结束仍有 `needs_you`/`blocked` → 进入 BatchReport 待办，不阻塞其他条目）

**Batch（批量）**

```text
created → running（按队列调度，路径不重叠时最多 2 并行）→ settled（全部终态或达总预算）→ report_created
```

### 4.7 事件账本、命令、投影与 Outbox

采用 T3 / DSH 的工程纪律：

- **命令（Command）**：用户/UI/内部服务发起的意图，如 `run.start`、`plan.approve`、`task.dispatch`、`attempt.verify`、`attempt.rework`、`attempt.merge`、`approval.respond`、`chat.send`、`worker.interrupt`、`race.start`、**`driver.select`、`inbox.add`、`inbox.start`、`inbox.reorder`、`autonomy.set`、`approval.suggestion_respond`、`review.hunk_feedback`、`second_opinion.request`**。命令有 `commandId` + `idempotencyKey`；重复重试返回同一回执。
- **事件（Event）**：已提交事实，追加到 `events` 表（全局 `seq` 单调递增 + 每 Run 视图）；不可修改；带 schema 版本。
- **投影（Projection）**：`runs`、`tasks`、`attempts`、`workers`、`evidence` 等读模型在同一 SQLite 事务内更新；UI 只读投影 + 订阅事件游标。
- **Outbox effect**：需要外部 I/O 的意图（启动/中断 Worker 进程、创建 worktree、运行 setup/验证命令、收集结果、合并）与事件同事务落库，由 `EffectWorker` 按 lane 异步执行；结果以新命令回灌。**命令回执只表示意图已提交，不代表副作用完成。**
- **崩溃恢复**：已提交事件 + 投影是权威；未完成 outbox effect 按类型处理：可重试且幂等的（验证、setup）重试；启动子进程等丢失后无法确认的标记 `unknown/abandoned`，不盲目重放有副作用的动作；WorkerSession 恢复走适配器 `resume` 能力，不支持则标 `needs_resume`。
- **会话事件**：原生 Agent 与外部适配器统一归一化为 `NormalizedAgentEvent`，既追加到 `worker_events`，也投影给 UI；模型可见内容必须可从日志重建（system prompt 版本、规则/技能注入、合同摘要、工具声明、审批结果等都有对应事件）。
- **Artifact**：大日志、diff、测试输出、截图一律内容寻址；账本事件只存 `artifact://sha256/...` + 摘要/大小/解析统计；默认不把大输出带进主模型上下文。

**事件目录（Phase 1 最小集）**

| 领域 | 事件 |
|---|---|
| Run/计划 | `run.created`, `run.state_changed`, `plan.created`, `plan.approved`, `plan.revised`, `run.completed`, `run.cancelled` |
| Task/合同 | `task.created`, `contract.frozen`, `contract.amended`, `task.state_changed`, `attempt.created`, `attempt.state_changed` |
| Driver Brain | `driver.brain_selected`, `driver.brain_switched`, `driver.tool_called`（含工具名/参数摘要）, `driver.tool_rejected` |
| Inbox/Batch | `inbox.item_added`, `inbox.item_state_changed`, `batch.started`, `batch.item_settled`, `batch.settled`, `batch.report_created` |
| Chat | `chat.message_created`, `chat.card_created`, `chat.card_updated` |
| Worker | `worker.session_started`, `worker.turn_started`, `worker.event`（聚合/规范化，外部引用）, `worker.request_pending`, `worker.request_resolved`, `worker.turn_settled`, `worker.session_closed`, `worker.crashed` |
| 审批/自治 | `approval.requested`, `approval.resolved`, `approval.suggestion_created`, `autonomy.changed` |
| 验证/证据 | `verify.started`, `verify.command_finished`, `verify.finished`, `repro.created`, `evidence.bundle_created`, `attempt.verified`, `attempt.rejected`, `review.hunk_feedback`, `second_opinion.created` |
| 合并 | `merge.started`, `merge.conflict`, `merge.completed`, `merge.failed` |
| 试驾 | `race.started`, `race.lane_settled`, `race.settled`, `race.choice_made` |
| 系统 | `effect.failed`, `effect.abandoned`, `artifact.stored`（可选审计） |

**Phase 2+ 扩展**：`gate.*`、`attestation.*`；**Phase 3**：`fit.*`、`eval.*`、`card.*`、`playbook.suggested`、`playbook.accepted`、`synthesis.proposed`（研究原型）；**Phase 4**：`control.lease_changed`、`takeover.*`、`coach.*`、`checkpoint.*`。

### 4.8 工作区、worktree、checkpoint 与沙箱

**Worktree 策略**

- 每个写任务/每次 Attempt 从 `baseRef` 创建独立 worktree：
  - 路径：`~/.yf/worktrees/<repoHash>/<runShortId>/<taskId>/<attemptId>/`（不放仓库内，避免污染与扫描）。
  - 分支：`yf/<runShortId>/<taskId>/<attemptId>`（试驾 lane 加 `-laneN`）。
- 读任务（代码问答、review）可只读共享项目根，不建 worktree；写任务必须隔离。
- Setup（依赖安装等）在 worktree 创建后执行一次并缓存（cache key: lockfile hash + package manager + OS）；记录 `envFingerprint`（OS、Node/Python/Go 版本、lockfile hash、关键工具版本、命令 digest）。
- 清理：任务合并/放弃后分支保留可配置时间（默认 7 天）；worktree 可归档/清理；绝不自动删除未合并分支。

**Git 隔离细则（v1 文档遗漏，必须写进实现）**

- `git worktree` 共享主仓库的 `.git` 对象库、config 与 hooks；Worker 可能改动共享配置。
- 所有验证/系统 git 调用显式隔离：
  - `GIT_CONFIG_GLOBAL` / `GIT_CONFIG_SYSTEM` 指向空/受控文件；
  - `-c core.hooksPath=<空目录>` 或等效禁用 hooks；必要时 `--no-verify`；
  - 校验 worktree 内 symlink / junction 不越界；对 `..` 规范化后做前缀比较；
  - 处理 Windows 长路径、CRLF/autocrlf（记录 `core.autocrlf` 到 envFingerprint）、LFS（检测 `git-lfs`，必要时 setup）、子模块（Phase 1 明确不支持或只读）。
- Worker 在 worktree 内可以改任何文件，但验证阶段做范围检查；越界改动进入 Integrity 报告，不自动丢弃（交用户/Driver 决定）。
- 工作区外的写入依赖沙箱策略；Phase 1 Windows 上只能做到路径约束 + 进程组 + 审批（见下）；**推荐 WSL2 作为执行运行时（见下）**。

**Shadow checkpoint（Phase 4 才做；Phase 1 明确不做）**

> **v3 决策**：Phase 1 只需要 git 分支 + `git diff`/patch + 账本证据，不需要文件时间旅行/恢复。shadow checkpoint 的恢复功能到 Phase 4 接管/交还才用得上，整体移到 Phase 4，避免 Phase 1 浪费 1–2 周。下面设计存档供 Phase 4 使用；Phase 1 只保留“diff/patch 采集 + repro 文件 hash 冻结”。

- 目的（Phase 4）：在派发前、提交后、合并前、接管/交还时拿到“相对基线的文件树快照”，不碰用户仓库的 index/refs/stash。
- 实现参考 Alma：
  - `~/.yf/checkpoints/<repoHash>/<worktreeHash>/` 初始化独立 git 仓库；
  - `objects/info/alternates` 指向真实仓库对象库（只读借用）；
  - 复制 worktree 的真实 index 到 shadow 环境（`GIT_INDEX_FILE` 指向 shadow index）；
  - `git add -A` + `git write-tree` 生成 tree，存为 `refs/yf/checkpoints/<run>/<task>/<seq>`；
  - 忽略 ignored 文件与超过上限的大文件（记录跳过清单）。
- **GC 风险兜底**：用户仓库执行 `git gc --prune=now` / 删除分支后，shadow 依赖的不可达对象可能失效。缓解：定期对 shadow 引用的 tree 做 `git pack-objects` 写入 shadow 自身对象库，或在 checkpoint 时同时保存 patch（`git diff-tree`）作为兜底；恢复失败时明确报错，不静默。
- **恢复规则（Phase 4 用）**：
  - 文件恢复只允许在隔离 worktree 中进行；worktree 有其他活动会话时拒绝自动恢复；
  - 恢复前确认目标 tree 可读；恢复后记录 `checkpoint_restored` 事件；
  - 不做“对话回退”（Phase 4 按适配器能力另议）。

**沙箱（Phase 1 现实版）**

- 抽象：`Sandbox.run(cmd, { cwd, env, timeout, writeRoots, network, maxOutput })`。
- Phase 1 支持：
  - 子进程 + 进程组/Job Object；超时与取消杀掉整棵进程树（Windows 用 `taskkill /T` 或 Job Object，Unix 用进程组信号）；
  - 输出上限（截断 + artifact）；
  - 环境变量白名单（不继承凭证/控制面密钥）；`envMode: 'inherit-scrubbed' | 'exact'`；
  - 路径约束（cwd 必须在 worktree；写路径/读取受保护路径策略由工具层与验证层执行）；
  - 网络：配置层可声明 `off | allowlist | on`；Phase 1 不保证强制（除非容器/WSL 可用），在能力卡/报告中如实标注。
- **`enforcementBoundary`**：Phase 1 的本地进程执行标记为 `client-boundary`（路径/审批约束，不是 OS 级强制）；如平台支持容器/WSL/bwrap/seatbelt 可升级为 `native-sandbox` 并在 envFingerprint 标注。**不把“模型行为测试通过”当成安全边界。**
- **Windows 运行时决策（v3）**：
  - **推荐 WSL2 作为执行运行时**（Ubuntu + Node 22 + git + 项目工具链；yf 服务与 Worker 都在 WSL2 内，Windows 浏览器访问本地 Web UI）；Claude Code / Codex 在 WSL2 内安装登录（订阅共用）。
  - **原生 Windows 控制面/Web 为 best-effort**：`yf init`、Crew Chat、配置编辑可用；PTY、进程树、路径语义差异不作为 Phase 1 阻塞项。
  - 验收测试：WSL2 跑完整套件（主）；原生 Windows 跑核心单元/契约 + 冒烟（次）；平台差异写入 envFingerprint。
  - Phase 0 Spike S7 验证 WSL2 下 Claude Code/Codex/Node/git/测试命令路径与性能；若 WSL2 不可用，原生 Windows 降级为 `client-boundary` 并明确文档提示。
- 外部 Agent 自身的沙箱/权限模式：映射到其原生最小权限档位（如 Claude Code 的权限模式、Codex 的 sandbox/approval 配置）；无对应模式时保留默认并显式警告，不模拟。

**外部 Agent 的配置目录与登录态（Phase 0 验证）**

- 目标：隔离会话历史、全局记忆、skills、hooks/配置，但沿用用户现有登录态（或让用户显式登录）。
- 候选做法（按 Spike 结论选择）：
  - Claude Code：`CLAUDE_CONFIG_DIR` 指向临时目录，仅复制/链接认证所需文件（只读挂载更佳）；验证是否会重新要求登录。
  - Codex：`CODEX_HOME` 同理。
  - 不行则退化为：共享配置目录，但在 prompt/hook 层面限制；能力卡/报告注明隔离程度。
- 绝不在 prompt、日志、事件里写入 token/密钥；redactor 统一处理。

### 4.9 可插拔 Driver Brain 与 Native Runtime（可选）

#### 4.9.1 Driver Brain 接口与选择

**Driver 是角色，Brain 是实现。** Phase 1 支持的 Brain：

| Brain | 实现 | 需要 | 仓库权限 | 说明 |
|---|---|---|---|---|
| `claude-code` | ExternalBrain（claude-code 适配器 driver 模式） | 已安装且登录的 Claude Code（订阅即可，零 API key） | 只读（+ hooks 约束） | 默认优先候选之一 |
| `codex` | ExternalBrain（codex 适配器 driver 模式） | 已安装且登录的 Codex（订阅即可） | 只读（sandbox 只读） | 默认优先候选之一 |
| `native` | NativeBrain（ModelGateway + 最小 AgentLoop） | API key 或本地模型 | 只读规划；Worker 模式下按合同写 | 可选组件；离线/本地/兜底 |

```ts
export type BrainKind = 'native' | 'claude-code' | 'codex' | (string & {})

export interface DriverBrain {
  readonly kind: BrainKind
  readonly capabilities: {
    toolBridge: 'mcp' | 'cli' | 'structured-output'
    resume: boolean
    streaming: boolean
    readOnlyRepo: boolean          // 是否已验证可在只读仓库权限下运行
  }
  start(input: DriverStartInput): Promise<DriverBrainSession>
  resume?(ref: string, input: DriverStartInput): Promise<DriverBrainSession>
}

export interface DriverBrainSession {
  readonly id: string
  readonly nativeRef?: string
  events(): AsyncIterable<DriverBrainEvent>                 // text delta / tool intent / turn done / usage
  prompt(input: DriverTurnInput): Promise<DriverTurnHandle>  // 用户消息 / 系统事件 / Worker 结算回灌
  interrupt(): Promise<void>
  close(): Promise<void>
}

export interface DriverStartInput {
  runId: string
  repoRoot: string                 // Brain 只读；写只在 Worker worktree
  brainPriority: BrainKind[]
  bridge: { kind: 'mcp' | 'cli'; endpoint?: string; tokenEnv?: string }
  autonomy: AutonomyLevel
  systemContext: { role: string; rules: string; runSummary?: string }
}
```

**编排工具桥（Driver Tool Bridge，Brain 唯一能用的操作面）**

| 类别 | 工具 | 说明 |
|---|---|---|
| 只读 | `repo_read`, `repo_grep`, `repo_glob`, `task_status`, `evidence_read` | 读代码/状态/证据摘要；大输出截断为摘要 + artifact 引用 |
| 规划 | `plan_submit`, `contract_propose`, `ask_user` | 产出/修改计划、合同草案、向用户提问（卡片） |
| 调度 | `task_dispatch`, `task_cancel`, `task_rework`, `race_start`, `inbox_add` | 只接受已冻结合同引用；不内联任意 prompt |
| 收尾 | `merge_propose`, `chat_reply` | 合并只提议，实际合并走命令 + 审批；聊天回复渲染到 Crew Chat |

- **传输优先级**：
  1. **MCP（首选）**：YF 启动本地 MCP server（stdio 或 127.0.0.1 + token），把上表工具暴露给外部 Brain 会话（Spike S6 验证 Claude Code / Codex 的 MCP 接入方式）。
  2. **CLI bridge（兜底）**：`yf driver-tool <name> --json ...`；外部 Brain 通过其 shell 工具调用；仅 driver 会话的受控 PATH/环境可用；输出 JSON；同样记事件、走校验/审批。
  3. **structured-output（降级）**：Brain 不支持工具调用时，只做“计划/合同生成”单轮 JSON；派单/验收由核心 Driver Harness 驱动（Brain 不参与工具循环）。能力位 `toolBridge` 如实标注。
- **核心校验**：所有工具参数 Zod 校验；`task_dispatch` 只接受已冻结的 `contractId`；`evidence_read` 只返回该 Run 证据摘要；`approval.respond` 不暴露给 Brain；违规调用写 `driver.tool_rejected`。Brain 不能直接写账本/证据/文件。
- **只读约束**：外部 Brain 会话以只读仓库权限启动（Claude Code 只读/plan 模式 + PreToolUse hooks 拒绝写与危险命令；Codex 只读 sandbox）；Worker 才在独立 worktree 写。若某版本无法可靠只读，Spike 记录并在能力位 `readOnlyRepo=false` 降级（如用一次性只读副本或只在 structured-output 模式使用）。
- **Brain 选择与切换**：`driver.priority`（默认 `[claude-code, codex, native]`，按 detected + ready 过滤）；`/driver` 或顶栏切换；切换仅在两轮之间，新 Brain 拿“Run 摘要 + 账本引用 + 未决卡片”（不灌全量历史）；Driver 不能自行改选自己；`driver.brain_switched` 记事件。
- **驱动循环（Driver Harness）**：用户消息 → `BrainSession.prompt` → Brain 流式输出 + 工具调用 → 核心执行并记账 → 若派单则等待；Worker 结算后，核心以合成消息（DeliverableEnvelope 摘要 + EvidenceBundle 引用 + 失败证据）回灌 Brain → Brain 决定验收/打回/汇报 → turn 结束。`task_status` 可主动查，但核心主动回灌，避免 Brain 空转轮询。
- **Driver Conformance（新增，Phase 1 必测）**：用 fake worker 测每个 Brain：澄清问题、提交计划/合同、派单、读证据、打回/验收、汇报；不尝试写文件/绕过合同；不支持的 Brain 退回 structured-output；**零 API key 路径端到端通过**。

#### 4.9.2 Native Runtime（可选组件）

**ModelGateway**

- 统一接口：`chat({ model, messages, tools, stream, signal, maxTokens, ... })` 返回流式事件（text delta、reasoning delta、tool call、usage、finish reason）。
- Provider 通过配置注册：`openai-compatible`（DeepSeek / Qwen / GLM / Kimi / OpenRouter / Ollama / vLLM / LM Studio）、`anthropic`；Phase 1 至少跑通一个 OpenAI 兼容 + 一个 Anthropic（或用户本地 Ollama）。
- 职责：重试/退避（限流与超时区分）、超时、取消、usage/cost 估算（标 known/estimated）、prompt cache 支持（如 provider 提供）、请求元数据记录（不记录 key）。
- 按角色选模：`planner`、`driver-chat`、`worker`、`summarizer` 可分别配置模型；默认继承全局，可被 project.yaml 覆盖。
- **未配置任何 provider 时**：Native Runtime 整体禁用（不报错阻塞）；NativeBrain/Worker 在 `yf agents` 显示“未启用”。

**AgentLoop（原生最小内核）**

- 状态：消息历史（由 session 文件/事件重建）；循环：组装上下文 → 请求模型 → 流式输出 → 执行工具 → 追加观察 → 直到无工具调用或达到预算/取消。
- 拦截点：`beforeToolCall`（策略/审批/范围）、`afterToolCall`（结果截断/artifact）、`beforeRequest`（上下文压缩/注入）、`finishTurn`。
- 输入队列：`steer` / `follow-up`；取消通过 AbortSignal + 取消令牌传播。
- 压缩：确定性修剪（保留最近消息、旧工具输出替换为 artifact 引用和摘要）+ 可选 LLM 摘要；不删除原始日志。
- 会话持久化：JSONL 事件 + SQLite 索引；支持恢复；分支/fork 放后续。
- **最小工具集**：
  - 规划（NativeBrain）：`read`, `grep`, `glob`（只读）；
  - 兜底 Worker（有 API key 时）：`read`, `write`, `edit`, `grep`, `glob`, `bash`（受策略/白名单/超时控制）；
  - 契约/技能的完整加载（`.yf/skills` 等）放 Phase 2；Phase 1 只加载 `AGENTS.md` / `.yf/rules.md` 摘要。
- 工具调用参数用 Zod 校验；统一结果结构（`output` 机器值 / `content` 给模型 / `metadata` 给 UI/审计）。
- 权限档位：`read-only` / `workspace-write` / `full-access`（project/task 可收窄）；审批策略见 §4.11。
- 上下文纪律：只放合同简报、相关规则、任务相关代码片段；不灌全量历史；Worker 的完整对话不回流 Driver，只回传 DeliverableEnvelope + EvidenceBundle + 摘要。

### 4.10 适配器边界与职责

编排层只依赖：

```ts
interface AgentAdapter {
  readonly manifest: AdapterManifest
  detect(env: HostEnv): Promise<AdapterDetection>
  probe?(env: HostEnv): Promise<ProbeReport>
  create(config: AdapterConfig, host: AdapterHost): AgentAdapterInstance
}
```

- `AdapterHost` 只暴露受控服务：`logger`、`redactor`、`permissionBridge`、`clock`、`cancelScope`、`artifactSink`（Phase 4 加 `terminalRelay`）。
- 适配器只做协议映射与事件规范化；策略由宿主 `permissionPolicy` 决定；不直接读数据库。
- 适配器内部维护各自进程/连接/登录；编排层不触碰。
- 每个适配器必须通过 Conformance 最小集（fake/replay + 真实 smoke）才进名册；Phase 1 只强制两个内置适配器；社区适配器注册表放 Phase 3。

### 4.11 权限、审批、自治度旋钮与安全基线

- 分层策略合成：平台默认 → 项目 `.yf/policy.yaml`（含 `autonomy`） → 任务合同约束 → （Phase 4 控制租约）。
- 审批类型：命令执行、文件写入/修改（越界或受保护路径）、网络请求、MCP 工具调用（后续）、危险命令（`rm -rf`、`curl | sh`、`git push --force` 等黑名单/模式）。
- 审批决定：`allow-once` / `allow-for-task`（按策略允许记住）/ `deny`；所有决定写事件；**审批等待期间暂停 `maxMinutes` 计时**（记 `humanWaitMs`，UI 明示“等待你审批（暂停计时）”）；无应答超时按配置默认拒绝（fail-closed）。
- 外部 Agent 的权限请求通过 `PermissionBridge` 映射；无结构化审批能力的适配器在能力卡里标 `client-boundary`/`none`，其审批不能作为安全依赖。

**自治度旋钮（Autonomy Dial，用户可见）**

| 档位 | 行为 | 适合 |
|---|---|---|
| `review_all` | 所有写操作/命令/合并都需人工审批；验证后仍需人确认合并 | 新项目、敏感仓库、首次使用 |
| `review_risky`（**默认**） | 白名单低风险命令/范围内写自动允许；越界、受保护路径、网络、风险路径（auth/支付/迁移/CI/依赖）、合并需人工审批 | 大多数日常使用 |
| `auto_spotcheck` | 低风险按白名单自动；验证通过后自动合并到**本地集成分支**；按比例（默认 10%）抽样人工复核；高风险路径/硬边界仍需人工 | 熟悉后的批量任务/收件箱 |

- 硬边界**不可被任何档位关闭**：allowedPaths 越界、mustNotEdit/protectedPaths、密钥脱敏、push、破坏性命令、`auto_spotcheck` 仍必须绑定 EvidenceBundle；`auto_spotcheck` 只允许合并到本地集成分支，不自动 push main。
- 档位存 `.yf/project.yaml` 或用户覆盖；切换发 `autonomy.changed` 事件（记 who/why）；Crew Chat 顶栏可见并可切换；批量（Inbox）运行继承当前档位并在 BatchReport 标注。
- **审批学习建议（Phase 1）**：统计人工审批历史；同一低风险操作/命令在项目内连续批准 N 次（默认 5，可配；且不属于硬边界/受保护路径/网络/危险命令）→ 生成 `insight.card`：“过去 X 次都允许 `pnpm test`，是否加入本项目白名单？” 用户确认后写入 `policy.yaml` 白名单（显示 diff、可撤销、记事件）；拒绝则记录原因并降低重复建议频率。**绝不静默自动放行。**

- **Prompt injection 基线**：来自仓库文件、issue、网页、外部 Agent 输出的内容均视为不可信数据；不因内容里的指令自动执行高风险工具；高危操作必须审批。Phase 1 做基本分离（系统/用户/工具结果角色标识 + 不可信内容标注），完整污点隔离放 Phase 4/企业版。
- 密钥不进入：prompt、事件、artifact（redactor 在写入前处理；发现疑似密钥打码并记录审计事件）。

### 4.12 控制面 API 与一致性

- 本地服务默认 `127.0.0.1:<port>`；CLI 与 Web 通过带 token 的 HTTP/WS 访问；token 存 `~/.yf/server-token`（权限 600），首次启动生成。
- 路由（Phase 1 最小）：
  - `POST /runs`、`GET /runs/:id`、`GET /runs/:id/events?cursor=`
  - `POST /runs/:id/messages`（Crew Chat 输入）
  - `POST /runs/:id/commands`（approve / rework / merge / cancel / race / driver.select / autonomy.set / review.hunk_feedback / second_opinion.request）
  - **`POST /inbox/items`、`GET /inbox/items`、`POST /inbox/batches`、`GET /inbox/batches/:id`、`POST /inbox/batches/:id/commands`（start/cancel/reorder）**
  - **`GET /driver/brains`（可用 Brain/当前 Brain）、`POST /driver/select`**
  - **`/mcp/driver`（本地 MCP server 端点，token 鉴权）或 stdio 启动 `yf mcp-driver`**
  - `GET /tasks/:id`、`GET /attempts/:id`、`GET /evidence/:id`
  - `GET /artifacts/:hash`（鉴权 + 可选一次性 URL）
  - `GET /agents`、`POST /agents/detect`
  - `GET /playbooks`、`GET /project/config`
  - WS `/ws`：事件流（`seq` 游标）、聊天消息、卡片更新；每个连接独立有界队列，慢消费者不拖垮服务。
- 一致性：
  - 客户端重连先拿快照（投影）+ 游标，再增量；服务端事件 seq 单调；
  - UI 不自行推断终态；所有按钮动作走命令 → 服务端校验 → 事件；
  - 乐观更新只用于输入回显，状态以投影为准。

### 4.13 必须写进代码评审清单的不变量（Phase 1）

1. **No evidence, no verified**：`verified` 必须绑定 `EvidenceBundle.digest` 与至少一次成功执行/通过的验证记录；Integrator 只接受 `verified`。
2. **No dirty host**：验证与测试命令不能在主工作区/主 index 上执行；worktree 隔离；git hooks 禁用；env 清洗。
3. **Capability honesty**：编排使用的每个能力位必须 `verified === true`（有 probe/fixture/smoke 证据）；未验证按 false 降级。
4. **Model-visible = logged**：任何进入模型请求的输入（合同摘要、规则、审批结果、工具结果）都有对应事件/artifact 引用。
5. **Fail closed on policy**：审批/范围/危险命令在无法确认时拒绝；只有显式配置的只读操作可降级。
6. **No provider-name branches in orchestration**：业务分支只看能力位；provider 差异封在适配器内。
7. **No silent scope creep**：改动超出 `allowedPaths` 或触碰 `mustNotEdit` 时，必须在验证结果中标记（Phase 1：告警 + 默认需要人工确认才能合并；Phase 2：自动拒绝/返工）。
8. **No secret in logs/prompts/artifacts**：redactor 是写入路径的一部分；测试含 canary 用例。
9. **Brain never bypasses core**：外部 Driver Brain 不能直接写文件/账本/证据；只能通过编排工具桥调用；只读仓库权限；工具调用经 Zod 校验/审批/事件；违规调用拒并记 `driver.tool_rejected`。
10. **Zero-API-key path is first-class**：验收测试必须在“未配置任何模型 API key、仅外部 Brain + 外部 Worker（fake 或真实登录态）”下跑通 Phase 1 全流程；任何新功能不得破坏该路径。
11. **Human wait excluded**：等待人工审批/澄清的时间不计入 `maxMinutes`/超时；`humanWaitMs` 单独统计；UI 明示暂停计时。
12. **Autonomy hard limits**：任何自治度档位不可关闭范围检查、受保护路径、密钥脱敏、push/破坏性命令审批、证据门禁；`auto_spotcheck` 只自动合并到本地集成分支，不自动 push main。
13. **Repro protected**：L1 的 repro 文件/命令 hash 冻结为受保护路径；Worker 修改 repro 被范围检查标违规/验证时按冻结版本重跑；repro 由 Driver 在基线验证失败后方可作为红灯。

---

## 5. 核心协议与 Schema

> 所有协议在 `packages/contracts` 用 Zod 定义并带 `schemaVersion`；本节的 TS 为结构示意。

### 5.1 TaskContract（v2）

```ts
export type TaskType = 'bugfix' | 'feature' | 'refactor' | 'tests' | 'docs' | 'chore' | 'review'
export type VerificationLevel = 'L0' | 'L1' | 'L2' | 'L3'   // Phase 1 只用 L0/L1
export type NetworkPolicy = 'off' | 'allowlist' | 'on'

export interface TaskContract {
  id: string                      // contract_<taskId>_v<version>
  taskId: string
  runId: string
  version: number
  title: string
  goal: string                    // 业务目标，简洁、可验证
  taskType: TaskType
  playbookId?: string
  baseRef: string
  inputs: {
    brief: string                 // 给 Worker 的最小必要上下文
    artifacts?: string[]          // artifact 引用或仓库文件路径
    contextRefs?: string[]        // 账本引用（决策/证据），按需读取
    issueRef?: string             // 可选：issue/PR 链接（只存引用，不自动抓取）
  }
  scope: {
    allowedPaths: string[]        // glob/前缀，相对仓库根
    mustNotEdit: string[]         // 受保护路径（lockfile、测试配置、门禁等）
    worktreeRequired: true
  }
  verification: {
    level: VerificationLevel
    commands: string[]            // 引用 project.yaml 的命名命令，如 ['test', 'lint']
    repro?: {
      command: string
      expectedBefore: 'fail'
      redSignature?: { exitCodes?: number[]; mustMatchAny?: string[]; mustNotMatch?: string[] }
      /** repro 由 Driver 规划阶段生成：文件列表（相对路径）冻结为受保护路径，验证时按 hash 重放/校验 */
      files?: string[]
      origin?: 'driver' | 'user' | 'existing-test'
    }
  }
  constraints: {
    noPushToMain: boolean
    network: NetworkPolicy
    maxAttempts: number           // 默认 2（Phase 1）
    requireIndependentReview?: boolean // Phase 2 起生效
  }
  budget: { maxMinutes: number; maxCostUsd?: number; maxTokens?: number }
  report: {
    required: Array<'summary' | 'changedFiles' | 'diff' | 'commands' | 'tests' | 'risks' | 'openQuestions' | 'evidenceRefs'>
  }
  createdAt: string
  frozenDigest: string            // 合同内容 + 引用文件哈希
}
```

**示例（Phase 1 bugfix）**

```json
{
  "id": "contract_T1_v1",
  "taskId": "T1",
  "runId": "run_8f3a",
  "version": 1,
  "title": "修复空密码登录返回 500",
  "goal": "空密码提交登录接口时返回 400 与明确错误码，不返回 500，且不创建会话",
  "taskType": "bugfix",
  "playbookId": "bugfix-convoy",
  "baseRef": "main@abc1234",
  "inputs": {
    "brief": "只改 auth 模块；沿用现有错误码约定；补充对应单元测试。",
    "artifacts": ["src/auth/login.ts", "tests/auth/login.test.ts"],
    "contextRefs": []
  },
  "scope": {
    "allowedPaths": ["src/auth/**", "tests/auth/**"],
    "mustNotEdit": ["package.json", "pnpm-lock.yaml"],
    "worktreeRequired": true
  },
  "verification": {
    "level": "L1",
    "commands": ["test", "lint"],
    "repro": {
      "command": "pnpm test tests/auth/login.test.ts -t \"empty password\"",
      "expectedBefore": "fail",
      "redSignature": { "mustMatchAny": ["empty password", "expected 400"], "mustNotMatch": ["ENOENT", "Cannot find module"] }
    }
  },
  "constraints": { "noPushToMain": true, "network": "off", "maxAttempts": 2 },
  "budget": { "maxMinutes": 20, "maxCostUsd": 1.5 },
  "report": { "required": ["summary", "changedFiles", "diff", "commands", "tests", "risks"] },
  "createdAt": "2026-12-27T00:00:00.000Z",
  "frozenDigest": "sha256:..."
}
```

**规则**

- 合同冻结后不可原地修改；修改范围/验收/预算/约束必须产生 `version + 1` 并留 `plan.revised` 事件；Worker 只能拿到最新冻结版。
- **轻量澄清（`contract.amended`，不升版）**：运行中追加的纯信息（不改变 scope / verification / budget / constraints，例如“错误码沿用 `AUTH_EMPTY_PASSWORD`”、补充背景链接）以 `contract.amended` 事件追加（含 `contractId, text, by, at`），不触发 `version+1`、不重派；Driver 把 addenda 摘要回灌给 Brain/Worker。任何影响范围、验收、预算、权限、失败次数上限的变更才走 `version+1` 重冻结。
- Worker 发现范围不够用，只能提交 `scope_change_request`（在 `DeliverableEnvelope.selfReport.openQuestions` 或独立卡片），由 Driver/人批准后升版重派；不能默默越界。
- `verification.commands` 引用 `.yf/project.yaml` 的命名命令，不在合同里写任意长 shell（防止注入/不可移植）；具体 argv 由 project config 解析。
- **repro 保护**：`repro.command` 由 Driver 在规划阶段生成并校验；`repro.files` 自动并入 `mustNotEdit`/保护路径（hash 冻结）；验证时若 Worker 修改了 repro 文件 → 标违规并按冻结版本重跑；没有有效红灯（环境红/已绿）不得标 L1。

### 5.2 DeliverableEnvelope（交付信封）

```ts
export interface DeliverableEnvelope {
  contractId: string
  attemptId: string
  workerSessionId: string
  status: 'done' | 'blocked' | 'needs_input' | 'failed' | 'cancelled'
  branch?: string
  commits?: string[]              // head commit 必须基于合同 baseRef
  changedFiles: Array<{ path: string; status: 'added' | 'modified' | 'deleted' | 'renamed'; additions: number; deletions: number }>
  selfReport: {
    summary: string               // 做了什么（<= 500 字）
    commandsRun: Array<{ cmd: string; exitCode?: number; at: string }>   // 仅作参考，不自述为证据
    tests?: string
    risks?: string[]
    openQuestions?: string[]
    scopeChangeRequest?: { paths: string[]; reason: string }
  }
  finishedAt: string
}
```

- `changedFiles`/`commits` 由系统从 git 计算并覆盖 Worker 自报值（防谎报）。
- `selfReport` 只用于 Driver 摘要与 UI 展示；**不作为验证依据**。

### 5.3 EvidenceBundle（Phase 1 lite；Phase 2 扩展）

```ts
export interface CommandRun {
  id: string
  argv: string[]
  cwd: string
  exitCode: number | null
  timedOut: boolean
  durationMs: number
  stdoutRef?: string
  stderrRef?: string
  parsed?: {
    testsTotal?: number; testsPassed?: number; testsFailed?: number
    failedTests?: string[]; summary?: string
  }
}

export interface VerificationRun {
  id: string
  attemptId: string
  level: VerificationLevel
  phase: 'baseline' | 'verify'          // Phase 1 主要用于 verify；L1 会有 baseline
  commands: CommandRun[]
  scopeCheck: { withinAllowed: boolean; violations: string[]; changedProtected: string[] }
  envFingerprint: string
  independenceTier: 'deterministic' | 'T0' | 'T1' | 'T2' | 'T3'
  verdict: 'pass' | 'fail' | 'needs_review'
  startedAt: string; endedAt: string
}

export interface EvidenceBundle {
  id: string
  digest: string                        // 规范 JSON 的 sha256（不含本字段）
  schemaVersion: 1
  runId: string; taskId: string; attemptId: string
  contractDigest: string
  baseCommit: string; headCommit: string
  diffRef: string                       // patch artifact
  changedFiles: Array<{ path: string; status: string; additions: number; deletions: number }>
  verification: VerificationRun[]
  review?: { verdict: 'approve' | 'request_changes' | 'none'; notes?: string; reviewer: 'none' | 'human' | 'llm' | 'deterministic' }
  stats: { attempts: number; durationMs: number; costUsd?: number; tokens?: { input?: number; output?: number } }
  verdict: 'verified' | 'rejected' | 'needs_review'
  generatedBy: string
  createdAt: string
}
```

**Phase 1 判定规则**

- `verified` 条件（全部满足）：
  1. 存在合法 commit 且基于合同 `baseRef`（或允许的集成分支）；
  2. `scopeCheck.withinAllowed === true` 且 `changedProtected` 为空（否则 `needs_review`，交用户）；
  3. 所有要求命令 `exitCode === 0`（lint/typecheck/test；无测试命令时按合同降级并由人确认）；
  4. 若 level=L1：基线 repro 在验证记录中有失败（红签名匹配），提交后同一 repro 通过；
  5. 无超时、无环境错误导致的假失败（环境错误标记 `needs_retry` 不算 Worker 失败）。
- `needs_review`：范围越界但改动合理、无可用验证命令、flaky 结果、或仅人工 rubric。
- `rejected`：验证失败或范围检查失败；附带失败证据，供 Driver 决定 rework/换人/失败。

### 5.4 Verification Ladder 与独立性 tier

**Ladder（验证阶梯）**

| 级别 | 名称 | 何时用 | 需要什么 | 不能证明什么 |
|---|---|---|---|---|
| **L0** | `verify_existing` | 默认；feature/refactor/docs/小修 | 运行 project.yaml 的 test/lint/typecheck/build；范围检查；diff | 不能证明新功能确实满足未写出的验收条件 |
| **L1** | `repro_red` | 有复现的 bugfix（**无测试仓库也可用**） | 公开 repro（已有 failing test / 用户命令 / **Driver 规划阶段写的最轻 repro 脚本**）+ 基线失败签名 + 提交后通过；repro 文件 hash 冻结受保护 | 不能覆盖复现之外的边界 |
| **L2** | `strict_red`（Phase 2） | 高风险 bugfix / 外部不可信 Worker | 独立 Test Author 写公开 repro + 隐藏门禁；基线红签名；参考解探针；独立 Verifier 重跑 | 需要门禁质量保障 |
| **L3** | `multi_model_high_assurance`（Phase 2+） | 发布前/高危路径（auth、支付、迁移） | L2 + 不同供应商 Verifier（T2）+ 可选人工 signoff（T3） | 成本高，不默认 |

**独立性 tier（针对 LLM 评审/Test Author/Verifier 角色）**

| Tier | 含义 | 记录/用途 |
|---|---|---|
| `deterministic` | 命令执行/脚本检查（无 LLM） | 最可信的客观证据 |
| `T0` | 同模型 + 全新上下文（不同 session/system prompt） | 默认本地/单 API key 兜底；UI 标注“同模型复核” |
| `T1` | 同供应商不同模型 | 中等独立 |
| `T2` | 不同供应商/模型 | 高独立；L3 要求 |
| `T3` | 人工评审 | 最高；高风险/合规要求 |

- EvidenceBundle 与 UI 必须显示 `independenceTier`；**不得把 T0 宣传为“独立验证”**。
- 单 provider 用户：Phase 1 的验证以 deterministic 命令为主，不因缺独立模型阻塞；Phase 2 的 LLM 评审默认 T0，可配置升级。
- 独立性默认策略：`bugfix` 的 L2 Test Author 与 Worker 至少 T0；高风险任务要求 T1/T2；T3 用于发布门禁/rubric 档。
- **Driver 写 repro 的边界（Phase 1）**：只对 `bugfix` 且能在低成本（默认 ≤ 1 次模型调用 + 1 次命令运行）内复现的任务自动写；失败/环境错误/超时 → 退回 L0 并明确标注“无有效红灯”，不强行制造红灯。repro 是最小可执行脚本/测试（放临时受保护路径或已有测试目录），不要求独立 Test Author、隐藏门禁、参考解探针（这些是 Phase 2 对不可信 Worker 的加强）。

**门禁档位（GateProfile，Phase 2 起；Phase 1 仅 L0/L1 + manual）**

| profile | 适用 | 判定 | Phase 1 对应 |
|---|---|---|---|
| `red_green` | 有明确行为验收的 bugfix/feature | 基线红（签名匹配）→ 提交绿；隐藏门禁通过 | L1（公开 repro）/ L2（隐藏） |
| `regression` | 重构、chore、依赖升级 | 基线回归通过（记录已知失败集合）→ 提交后仍通过且无新增失败；受保护测试不可改弱 | L0 |
| `visual` | UI | 行为断言优先；截图/视觉差异基线供人审 | 后续（需 preview/Playwright） |
| `benchmark` | 性能 | 基线分布 + 阈值；同机同环境指纹 | 后续 |
| `rubric` | 文档/设计（无法自动验证） | 独立评审 + 人工 signoff；必须写明为何不能自动验证 | `needs_review` + 人工确认 |

**验证开销预算（护栏）**

- 目标：验证阶段耗时/费用 ≤ 任务实现阶段或 solo 基线的 20–30%；超出时默认降级到 L0 或跳过可选检查（用户可强制不降）。
- Driver 在 PlanCard 中展示预计验证档位与预计开销；用户可改。

### 5.5 CapabilityCard（瘦身版，Phase 3 启用）

```ts
export type CapabilityKey =
  | 'prompt' | 'streamEvents' | 'toolEvents' | 'interrupt' | 'steer'
  | 'resume' | 'permissionRequests' | 'contextInjection' | 'systemPromptAppend'
  | 'modelSelection' | 'terminalAttach' | 'checkpoint'
  | 'driverMode' | 'mcpBridge' | 'cliBridge' | 'readOnlyRepo'   // v3：作为 Driver Brain 的能力

export interface CapabilityValue {
  declared: boolean
  verified: boolean
  verifiedBy?: 'probe' | 'conformance' | 'calibration' | 'live'
  evidenceRefs?: string[]
  notes?: string                      // 已知失败模式/限制
}

export interface CapabilityCard {
  id: string                          // adapterId + agentVersion + model + envHash 的短哈希
  adapterId: string
  agentName: string
  agentVersion: string
  model?: string
  transport: 'sdk' | 'stream-json' | 'app-server' | 'jsonl-rpc' | 'acp' | 'pty' | 'http'
  status: 'probed' | 'fit' | 'certified' | 'suspended' | 'stale'
  capabilities: Partial<Record<CapabilityKey, CapabilityValue>>
  fit: { probesPassed: number; probesTotal: number; calibrationPassRate?: number; confidence?: number; repoSnapshotHash?: string }
  live: { attempts: number; verified: number; reworkRate: number; totalCostUsd?: number; lastUsedAt?: string }
  safetyFlags: string[]               // 如 'network_attempted', 'gate_tamper_attempt', 'secret_leak'
  enforcementBoundary: 'native-sandbox' | 'client-boundary' | 'none'
  roleScores: Record<string, number>  // 如 { bugfix: 0.82, feature: 0.6 }
  issuedAt: string; updatedAt: string; expiresAt: string
  evidenceRefs: string[]
}
```

- `declared` 由适配器在 `probe`/manifest 中给出；`verified` 只能由 Fit Check / Conformance / Calibration / 真实任务（live）写入，**代码里不硬编码 true**。
- `verifiedBy` 优先级：`conformance` > `calibration` > `live` > `probe`；`live` 可以提升/降级 `roleScores`，但不把未考过的能力位直接标 true。
- 任何能力声明与实测不符 → `verified=false`，记录 notes；安全问题进 `safetyFlags`。
- UI 同时展示“声明 vs 实测”，并显示 `enforcementBoundary` 与到期时间。

### 5.6 Adapter SDK（最小集）

```ts
export interface AdapterManifest {
  id: string; kind: string; vendor: string; transport: AgentTransport
  binary?: string; versionArgs?: string[]
  license?: string
}

export interface AdapterDetection {
  installed: boolean; version?: string; path?: string
  authState: 'unknown' | 'ready' | 'needs_login' | 'error'
  models?: string[]
  diagnostics?: string[]
}

export interface ProbeReport {
  protocol?: string; handshakeOk: boolean; capabilitiesDeclared: Partial<Record<CapabilityKey, boolean>>
  notes?: string[]; raw?: string      // 原始输出存 artifact 引用
}

export interface AgentAdapter {
  readonly manifest: AdapterManifest
  detect(env: HostEnv): Promise<AdapterDetection>
  probe?(env: HostEnv): Promise<ProbeReport>
  create(config: AdapterConfig, host: AdapterHost): AgentAdapterInstance
}

export interface AgentAdapterInstance {
  capabilities: Partial<Record<CapabilityKey, CapabilityValue>>
  openSession(input: OpenSessionInput): Promise<AgentSession>
  resumeSession?(ref: NativeSessionRef, input: OpenSessionInput): Promise<AgentSession>
  listSessions?(query: { cwd?: string; limit?: number }): Promise<SessionSummary[]>
}

export interface OpenSessionInput {
  cwd: string
  model?: string
  role?: 'worker' | 'driver'            // driver：只读仓库 + 编排工具桥；worker：worktree 写权限
  driverBridge?: { kind: 'mcp' | 'cli' | 'structured-output'; endpoint?: string; tokenEnv?: string }
  permissionPolicy: PermissionBridgePolicy
  systemContext?: Array<{ kind: 'brief' | 'rules' | 'contract'; text: string }>
  env: Record<string, string>         // 已清洗、白名单
  envMode: 'inherit-scrubbed' | 'exact'
  configDir?: string                  // 隔离配置目录（spike 决定如何注入认证）
}

export interface AgentSession {
  readonly id: string
  readonly nativeRef?: NativeSessionRef
  events(): AsyncIterable<NormalizedAgentEvent>
  prompt(input: TurnInput): Promise<TurnHandle>
  steer?(text: string): Promise<SteerResult>
  interrupt(reason: 'cancel' | 'budget' | 'human_takeover'): Promise<void>
  respond?(requestId: string, response: RuntimeResponse): Promise<void>
  attachTerminal?(): Promise<TerminalChannel>   // Phase 4 / PTY 适配器
  close(): Promise<void>
}

export type NormalizedAgentEvent =
  | { type: 'session.started'; sessionRef?: string; model?: string }
  | { type: 'turn.started'; turnId: string }
  | { type: 'message.delta'; channel: 'assistant' | 'reasoning'; text: string }
  | { type: 'message.completed'; messageId: string; text: string }
  | { type: 'tool.started' | 'tool.updated' | 'tool.completed'; itemId: string; name: string; status: string; detail?: unknown }
  | { type: 'request.permission' | 'request.question'; requestId: string; payload: unknown }
  | { type: 'request.resolved'; requestId: string; outcome: string }
  | { type: 'turn.completed'; turnId: string; status: 'completed' | 'interrupted' | 'failed' | 'cancelled'; failure?: AgentFailure }
  | { type: 'usage'; inputTokens?: number; outputTokens?: number; costUsd?: number }
  | { type: 'session.error'; fatal: boolean; code: string; message: string }
```

**规则**

- `NormalizedAgentEvent` 是编排层唯一依赖的事件格式；屏幕文本/会话解析出的 PTY 事件是低置信度信息，不能作为强证据。
- 每个适配器必须通过最小 Conformance 场景（Phase 1 内置自测；Phase 3 正式能力卡）：基本单轮、多轮、流式事件、中断后收口、进程退出/崩溃有终态、审批往返（若声明支持）、不支持的操作用 `unsupported` 明确拒绝而非静默失败、清理无孤儿进程。
- 适配器不实现自己的“自动审批”逻辑；审批策略只在宿主 `PermissionBridge`。
- 录制脱敏 fixture 放 `fixtures/adapters/<id>/`；CI 用 replay 跑，真实 smoke 用环境变量开关（避免每次提交烧钱）。

### 5.7 Playbook schema

```ts
export interface Playbook {
  version: 1
  id: string
  description: string
  when: { taskTypes: TaskType[]; anyPathGlobs?: string[] }
  team: {
    driver: { brain: 'auto' | 'native' | 'claude-code' | 'codex' | string; priority?: string[]; model?: string }
    workers: Array<{
      role: string
      candidates: string[]          // ['claude-code', 'codex', 'native']
      strategy: 'first-healthy' | 'race' | 'fixed'
      raceLanes?: number
      maxAttempts?: number
    }>
  }
  verification: { level: 'auto' | VerificationLevel; commands: string[]; requireScopeCheck: boolean; maxRework: number }
  budget: { maxMinutes: number; maxCostUsd?: number }
  git: { merge: 'local-branch' | 'manual'; push: false; baseBranch?: string }
  report: { required: TaskContract['report']['required'] }
}
```

- 剧本只描述“怎么跑”，不描述模型提示词细节；Driver 可覆盖剧本参数（需在 PlanCard 显示）。
- 剧本解析器只做 schema 校验 + 简单匹配，不做图灵完备 DSL。

### 5.8 后续阶段协议预览

（Phase 2 的 GateSpec / TestAuthor / Attestation、Phase 3 的 FitCheckResult / ExamCase、Phase 4 的 ControlLease / TakeoverSummary / CoachCandidate 在 §7 展开，Phase 1 不实现，但 `contracts` 预留 schema 版本空间。）

## 6. Phase 1 核心模块设计（Convoy Skeleton）

### 6.1 Orchestration（编排层）

#### 6.1.1 Planner（规划者，Driver Brain 的一部分）

**输入**：用户消息（自然语言/斜杠命令）、`project.yaml`、`AGENTS.md` / `.yf/rules.md`、匹配到的 Playbook、已检测的 Agent 列表、当前 Run 状态、历史相关任务摘要（Phase 3 后接入能力卡/实绩）。

**输出**：

1. **Plan**：任务列表（每项含 `taskType`、`dependsOn`、建议 Worker、验证档位、预算、风险点、是否需要用户确认）；
2. **PlanCard** 展示内容：预计耗时/费用区间、选人理由、验证方式、风险提示；
3. 用户确认后，逐个生成冻结的 **TaskContract**（§5.1）。

**规划规则**

- 先理解再拆：目标清楚且可在仓库中定位 → 直接出计划；不清楚且不能从仓库安全推断 → 只问 1–2 个关键问题（`question.card`），不盘问。
- **默认拆 1 个任务**；只有当任务明显可并行/可独立验收时才拆多个（Phase 1 支持单层依赖 + 最多 2 个并行任务 + 试驾）。
- 每个任务必须有可执行的 `verification.commands`（从 project.yaml 选）；如果仓库没有任何可运行验证，明确标 `L0/manual` 并提示用户“无自动验证，仅人工确认”。
- 预算/时间估计用区间（如 10–20 分钟、$0.5–1.5），不用精确假数。
- **bugfix 类任务**：规划时评估并生成“最轻 repro”（临时脚本/测试 + 一条可跑命令，默认 ≤ 1 次模型调用）；在基线 worktree 跑一次确认失败（匹配红签名）后才把合同标为 L1；失败/环境错误/超时 → 退回 L0 并标“无有效红灯”，不强行制造红灯（§6.4.3 / §5.4）。
- 不把整段历史/日志塞进上下文：用 `contextRefs` 引用账本，按需 `evidence.read` / `worker.read`（截断）。
- 高风险任务（auth、支付、迁移、CI/构建配置、依赖/锁文件）默认 `needs_review` + 人工确认，Phase 2 起自动升级 L3/独立验证。

**Driver 系统提示要点（摘要，实现时放 `prompts/driver.md`）**

- 你是驾驶员：理解目标、拆合同、选 Worker、盯进度、按证据验收、诚实汇报；不夸大。
- 默认派给外部 Worker；满足弹性驾驶条件时自己动手；任何“完成”必须有证据。
- Worker 报告只是声明，不是证据；验证结果才是。
- 需要用户决策时才问；不要重复问已确认的信息。
- 不泄露隐藏信息（Phase 2 隐藏测试）给 Worker；不修改账本/证据。

#### 6.1.2 Scheduler（调度器）

**Phase 1 能力**

- 任务派发：按 Playbook / 用户指定 / 已检测 Agent 顺序选 Worker；
- 单层依赖：`T2.dependsOn = [T1]`，等 T1 `verified` 后才派发 T2；
- 最小并行：同时最多 2 个独立任务（可配置 1–3）；
- 试驾（Race）：同一合同 N 个 lane 并行（§6.6）；
- 重试/换人：合同允许 `maxAttempts`（默认 2）；验证 `rejected` 时带失败证据重新派发同一 Worker 或换下一个候选；超出后 `failed`/`blocked`，交 Driver/用户处理；
- 取消：用户 `/stop` 或取消卡片 → 取消未完成任务 → 调 `interrupt` → 超时杀进程树 → 保留 worktree 与证据；
- 预算护栏：每次派发前检查 run/task 预算；Worker 用量事件累计；超限暂停并询问；
- 记录 `selectionReason`（为什么选它、备选是谁、预计成本）到账本，供 UI 与复盘。

**Phase 1 的 Worker 选择（没有能力卡时的简单规则）**

```text
用户显式指定 → 用它（若不可用则告知）
否则按 Playbook candidates 顺序：
  1) adapter detect installed && authState=ready && 未被暂停
  2) 若候选含 native 且可用 → 原生 Worker
  3) 都不可用 → 报错/建议 `yf agents detect` 或配置 API key
试驾：用户指定/剧本指定 2–3 个候选
```

- 不假装“智能路由”：Phase 1 只有顺序 + 用户指定；`selectionReason` 如实写“按剧本顺序/用户指定”。真正的绩效路由在 Phase 3。

#### 6.1.3 弹性驾驶（Elastic Piloting）策略——可执行版

**默认**：Driver 规划 + 派发；Driver 自己编码是“快路径/兜底”，不是主路径。

| 情况 | 默认动作 | 说明/记录 |
|---|---|---|
| `quick-fix`（预计 ≤ 2 个文件且 < 5 分钟、无测试/文档小改） | Driver Brain 用同一适配器新开一个写权限 Worker 会话（零 API key 可用）；有 API key 时可用 Native Worker | 省去打包/验证开销；事件记 `pilot_decision: solo_quick` |
| 用户明确说“你自己改”/`/solo` | 同上（新建写权限 Worker 会话） | 记 `pilot_decision: user_solo` |
| 常规 bugfix / feature / 重构 | 派给剧本首选外部 Worker（Claude Code / Codex） | 记 `pilot_decision: delegate` + `selectionReason` |
| 外部 Agent 未安装/未登录/不可用 | 换下一个外部 Worker → 仍无 → Native Worker（若有 API key）→ 否则告知用户安装/登录或配置模型 | 记 `pilot_decision: fallback_native/external`；不假装可用 |
| 连续 2 次验证失败，或明确卡住（同一错误循环） | Driver 读证据评估：任务小且预算够 → 自己接管（有 API key 建 native attempt；**零 key 时用同一适配器开写权限 Worker 会话**或换另一个 Worker）；否则请用户决定 | 记 `pilot_decision: takeover_self`；不静默全量重跑 |
| 合并冲突且改动小 | Driver 尝试解决并重新验证 | 记 `pilot_decision: conflict_resolve`；冲突复杂则请用户 |
| 高风险路径（auth/支付/迁移/CI/依赖） | 派发 + 验证 + 人工确认合并 | Phase 2 起自动升级验证级别 |
| 估算“打包合同+验证+合并开销” > 自己做的预计时间 | Driver 自己做 | 开销模型先用简单阈值，Phase 3 用实测数据校准 |

**Driver 上下文纪律**：Driver 只接收 `DeliverableEnvelope`、`EvidenceBundle`、Worker 摘要与失败输出片段（截断）；查看完整 diff/日志走工具按需读取（受 token 上限）；不把 Worker 全量对话灌进 Driver。

#### 6.1.4 Integrator（集成者）

- 每个 Run 有本地集成分支 `yf/integration/<runShortId>`，从 `baseRef` 创建（不直接动用户当前分支，除非用户显式选择）。
- 合并顺序：按任务拓扑序；试驾只合并用户选中的 lane。
- 合并前校验：Attempt 状态 `verified` + EvidenceBundle digest 可校验 + artifact 可读。
- 合并方式：`git merge --no-ff`（或 ff，配置）；Phase 1 不做自动冲突解决——冲突时 `merge.conflict` 事件，Driver 尝试小冲突（按弹性策略），否则 `blocked` 等用户。
- 合并后在集成分支跑 `L0` 集成验证（project 的 test/lint/typecheck，按配置）；失败则标记 `needs_review`，不回滚已合并分支（保留证据，让用户/Driver 处理）。
- 不自动 push；不自动建 PR（Phase 2 的 Verified PR 做）；用户可 `yf task merge` 到目标分支（需确认）。
- 合并后清理：attempt worktree 标记可回收（保留 7 天）；分支保留；事件 `merge.completed` + 最终 EvidenceBundle 引用。

### 6.2 Driver Brain 与 Worker 角色配置（同一适配器 · 双角色）

| 角色 | 由谁扮演 | 系统提示核心 | 可用工具 | 权限 |
|---|---|---|---|---|
| Driver Brain | NativeBrain / Claude Code / Codex（可切换） | 规划、派单、验收、汇报；只信证据 | 仅编排工具桥：`repo_read/grep/glob`、`plan_submit`、`contract_propose`、`ask_user`、`task_dispatch`、`task_cancel`、`task_rework`、`race_start`、`inbox_add`、`task_status`、`evidence_read`、`merge_propose`、`chat_reply` | 仓库只读 + 工具桥；不能写文件/账本/证据；不能审批 |
| Worker | claude-code / codex / native（最小） | 在合同范围内实现；如实报告 | `read/write/edit/grep/glob` + 受限 `bash`；外部 Worker 用其原生工具 | `workspace-write`，仅 attempt worktree，受 allowedPaths/approval 约束 |

- **双角色、不共享会话**：外部 Brain 与外部 Worker 使用同一适配器的两种会话模式：`role: 'driver'`（只读 + MCP/CLI bridge）与 `role: 'worker'`（独立 worktree + 写权限）；不共享会话/上下文。
- **零 API key 完整可用**：Native Brain/Worker 只在配置 API key 或本地模型时启用；未配置时整个 Native Runtime 可禁用，产品功能不受影响。
- **原生 Worker**（可选）：写文件前策略检查 `allowedPaths`（越界写拒绝并告知模型）；`bash` 走审批策略；审批结果以事件 + 模型可见消息回传；会话持久化 `~/.yf/sessions/<sessionId>.jsonl` + SQLite 索引。
- **统一接口**：所有 Brain（含 Native）通过 `DriverBrain` 接口与编排核心交互；Brain 的 tool call 走工具桥并计入事件（`driver.tool_called`/`driver.tool_rejected`），不直接调用 orchestration 内部函数。

### 6.3 外部适配器：Claude Code 与 Codex

> 以下为设计基线，最终以 Phase 0 Spike S1/S2 的实测结果为准；适配器能力位按实测写 `verified`。

#### 6.3.1 Claude Code 适配器（`adapters/claude-code`）

**检测（detect）**

- 查找 `claude` 可执行文件（PATH / 常见安装位置）；`claude --version`（超时、无交互 TTY）。
- 登录态：优先只读检查配置目录/认证文件存在性；不自动触发登录、不调用付费接口；无法判断标 `unknown`，由真实 smoke 验证。

**传输（按优先级）**

1. **结构化（首选）**：Claude Code Agent SDK 或 `claude -p --output-format stream-json --verbose`（非交互）+ `--resume <sessionId>` / `--continue`；按 spike 结果选择更稳的一条，作为默认 transport（`sdk` 或 `stream-json`）。
2. **hooks 约束（可选增强）**：在隔离配置目录中配置 PreToolUse hook，把越界写入/危险命令请求转给宿主 `permissionBridge` 决策（参考 Alma）。若 hook 不可用或被绕过，能力卡标 `client-boundary`，不承诺 OS 级强制。
3. **PTY 兜底（Phase 1 最低限度）**：仅当结构化接口无法完成某能力（例如必须交互回答的提示）时，适配器可启动 PTY 并仅做“发送/中断/等待 turn 结束”的最小操作；**不做屏幕提示自动解析**（留到 Phase 4 接管时按需加）。

**输入映射**

- 合同简报 → 新建会话的 prompt（或 `--append-system-prompt`，若可用）；规则/技能让 Claude Code 从工作区读取（`CLAUDE.md`/`.claude` 留在其配置中，是否隔离全局配置按 Spike）。
- cwd = attempt worktree；env = 清洗后的白名单 + 隔离配置目录；禁止把控制面变量、其他 Worker 信息、隐藏测试（Phase 2）传入。
- 权限模式映射：`PermissionBridgePolicy` → Claude Code 原生权限模式（如只读/工作区写/默认）；不覆盖用户全局安全设置；无对应模式时保留默认并标警告。

**事件映射**

- 流式 assistant 文本 / reasoning → `message.delta` / `message.completed`；
- 工具调用开始/结束 → `tool.started` / `tool.completed`（tool 名、id、状态；detail 存 artifact 引用）；
- 权限请求 → `request.permission`（requestId、命令/文件/输入摘要）→ 宿主审批 → `respond` → `request.resolved`；
- turn 结束 → `turn.completed`（completed/interrupted/failed/cancelled）；
- usage → `usage`（token/费用，若 CLI 返回）。

**中断/恢复/关闭**

- 中断：优先 SDK abort 或发送 SIGINT 到进程组；等待终态事件（超时 10s）；仍未收口则杀进程树，`turn.completed` 标 `failed` + 诊断。
- 恢复：若支持 `--resume`/sessionId，保存 `NativeSessionRef`（sessionId + cwd + 配置目录指纹）；恢复失败标记 `needs_resume`，不假装续上。
- 关闭：关闭 stdin/连接，等待退出，再杀进程树；清理临时配置目录（若含认证拷贝则安全删除）。

**已知风险（能力卡 notes）**：Claude Code 版本更新频繁（参数/事件字段可能变）→ 用 fixture 回归 + 真实 smoke；全局配置/记忆可能影响行为 → envFingerprint 记录配置摘要；权限提示模式随版本变化 → 不依赖未见过的交互提示。

#### 6.3.2 Codex 适配器（`adapters/codex`）

**检测**：`codex --version`；配置目录/登录态只读探测；不自动登录。

**传输（按优先级）**

1. **结构化（首选）**：`codex exec --json`（非交互，一次性任务）或 Codex app-server JSON-RPC（若可用，支持流式/审批/中断；参考 T3 的 provider-codex）；按 Spike S2 选默认，另一条备用。
2. **会话恢复**：`codex resume` / app-server 的 resume（若支持）；不支持则每次新会话 + 简报。
3. **PTY 兜底**：同 Claude Code，仅最小发送/中断。

**配置与权限**

- `CODEX_HOME` 指向隔离目录（spike 验证登录态）；`--sandbox` / approval 策略映射到原生最小权限；网络默认关闭/按合同；env 清洗。
- 工作区 cwd = attempt worktree；不传控制面密钥；不传其他 Worker 上下文。

**事件映射**：同规范化事件集；Codex 的 item/turn/usage 字段映射到 `tool.*` / `message.*` / `turn.completed`；无法映射的字段存 `detail` artifact，不丢弃。

**中断/关闭**：app-server 取消请求或杀进程组；等待终态；关闭后清理。`exec --json` 不支持运行中 steer 时，`steer` 能力标 false，宿主走“排队/中断重发”降级。

#### 6.3.3 适配器公共契约与测试

- **最小 Conformance 场景（Phase 1 内置测试）**：

| 场景 | 验证点 |
|---|---|
| 检测/版本 | 可执行文件/版本正确；无交互；不触发登录 |
| 单轮/多轮 | prompt → 流式事件 → `turn.completed`；同会话多轮；事件顺序稳定 |
| 中断 | 活跃任务中断后有终态、无孤儿进程、临时文件清理 |
| 审批往返（若声明） | `request.permission` 正确到宿主；允许/拒绝都被执行；无应答 fail-closed |
| 崩溃/进程消失 | 中途杀进程 → turn 有终态（failed/error），不悬挂 |
| 不支持操作 | `steer`/`resume` 等不支持时明确返回 unsupported，不静默失败 |
| 会话恢复（若声明） | 恢复后上下文/会话行为符合声明，否则报错清晰 |
| 隔离 | 进程清理后无残留；日志/事件/报错中不含 canary 密钥；不写控制面目录 |

- **Fixture 回放**：每个适配器录制脱敏协议事件到 `fixtures/adapters/<id>/`；CI 跑 replay（不烧钱）；真实 smoke 通过 `YF_SMOKE=1` 可选执行（使用用户本机登录/低配模型）。
- **失败分类**：`auth_error` / `rate_limited` / `quota_exceeded` / `spawn_error` / `timeout` / `protocol_error` / `interrupted` / `worker_error`；分类进入事件与 UI（不把限流当“任务失败”直接判死）。
- **安全**：日志/事件写入前 redactor；`AdapterHost` 不暴露数据库/账本写权限；适配器不能自行批准权限请求。

#### 6.3.4 适配器 driver 模式（作为 Driver Brain）

> 与 §4.9.1 配套；实现细节以 Spike S6 为准；能力位（`driverMode`, `mcpBridge`, `cliBridge`, `readOnlyRepo`）按实测填写。

**Claude Code（driver 模式）**

- 启动：`claude -p --output-format stream-json`（或 Agent SDK）；cwd=repoRoot；权限模式映射为只读/plan；`--append-system-prompt` 注入 Driver 角色与工具桥说明（若该版本支持）。
- 工具桥接入：MCP 配置指向 `yf mcp-driver`（stdio 或本地 HTTP + token；Spike S6 验证配置方式）；MCP 不可用时退回 CLI bridge（`yf driver-tool`，仅该命令加入 driver 会话允许列表，隔离 PATH 暴露）。
- 只读约束：只读/plan 权限 + PreToolUse hook 拒绝写文件/危险命令/未授权 shell（若 hook 不可用 → 能力位 `readOnlyRepo=false`，只在 structured-output 模式使用，不作为可自主编排的 Brain）。
- 会话：保存 sessionId 供 resume；每轮只传当前输入/核心回灌，不重复灌全量历史；driver 会话历史不属于 Worker 上下文。
- 事件：MCP/CLI 调用映射为 `driver.tool_called`（tool/args 摘要/结果摘要）；宿主执行后返回 JSON。

**Codex（driver 模式）**

- 启动：`codex exec --json` 或 app-server；`--sandbox read-only` / approval 映射只读；`CODEX_HOME` 隔离；MCP 接入 `yf-driver`（若支持；Spike S6 验证）或 CLI bridge。
- 其余同上；不支持的工具调用/中断按能力降级。

**structured-output 降级**

- 若外部 Agent 不能可靠调用工具：只用它做 plan/contract 单轮 JSON 生成；派单/验收/回灌由核心 Driver Harness 完成；能力位 `toolBridge='structured-output'`，不得声称“可自主编排”。

**Driver Conformance 用例（Phase 1 CI 必测）**

1. 用户说目标 → Brain 只读查看仓库 → `plan_submit` → 核心生成 PlanCard；
2. 用户确认 → `contract_propose`/核心冻结 → `task_dispatch` → fake worker 跑完 → 核心回灌结果 → `evidence_read` → `chat_reply` 汇报；
3. fake worker 失败 → Brain 调 `task_rework` 或 `ask_user`；
4. Brain 尝试直接写文件/调用不存在工具/替人审批 → 被拒并记 `driver.tool_rejected`；
5. Brain 中途失败/断开 → 换 Brain 后以 Run 摘要继续（不丢账本）；
6. **零 API key 变体**：仅外部 Brain + 外部/fake Worker，全流程通过。

### 6.4 Verification v0（Phase 1）

#### 6.4.1 流程

```mermaid
sequenceDiagram
    participant U as 用户
    participant C as Crew Chat/Server
    participant D as Driver/Planner
    participant S as Scheduler
    participant W as Worker(Claude Code/Codex/Native)
    participant WS as Workspace
    participant V as Verification v0
    participant L as Ledger

    U->>C: 目标（自然语言）
    C->>D: chat.message → run.plan
    D->>L: plan.created + 合同草案
    D-->>U: PlanCard（选谁/验证档位/预算）
    U->>C: 确认派发
    C->>L: plan.approved / contract.frozen / task.dispatch
    S->>WS: 创建 attempt worktree（baseRef）
    WS->>WS: setup（缓存）+ envFingerprint
    S->>W: 启动会话 + 合同简报
    W-->>S: 流式事件（存 worker_events）
    W->>WS: 改文件（worktree 内）
    W-->>S: turn.completed
    S->>WS: 收集提交（未提交则由系统提交 attempt commit）
    S->>V: 验证 attempt（新验证 worktree）
    V->>V: L0 命令 或 L1 基线红→提交绿 + 范围检查
    V->>L: verify.* + evidence.bundle_created
    V-->>U: ResultCard（diff 摘要/证据/费用）
    U->>C: 合并 / 打回 / 重做 / 放弃
    U->>L: attempt.merge → Integrator
```

#### 6.4.2 提交收集规则

- Worker 在 attempt worktree 内工作；允许 Worker 自己 commit（推荐）或留未提交改动。
- turn 结束后系统检查 `git status`：
  - 干净且有新 commit → `headCommit = HEAD`；
  - 有未提交改动 → 系统在 attempt worktree 执行 `git add -A && git commit --no-verify -m "yf: attempt <id> (wip)"`，记录 `commitSource: 'system'`；
  - 无任何改动 → `attempt.rejected`（empty_diff），不进入验证。
- `baseCommit` 在 attempt 创建时冻结；`changedFiles` 由 `git diff --name-status base..head` 计算，不采信 Worker 自报。

#### 6.4.3 验证执行

1. **验证 worktree**：从 `headCommit` 新建干净 worktree（不复用 attempt worktree，避免构建垃圾/残留环境）；setup 共享缓存；记录 envFingerprint。
   - **setup 成本控制**：缓存未命中导致验证开销可能击穿 30% 预算时（大仓），允许两种降级并记录 `verificationWorkspace`：(a) 复用 attempt worktree，但先校验 `git status` 干净且 `HEAD===headCommit`（未提交垃圾视为验证失败）；(b) 复用 setup 目录（`node_modules`/`.venv` 等缓存只读挂载/硬链接）。S3/S5 必须实测大仓 setup 缓存命中与验证开销；若仍超预算，PlanCard 明示并让用户选择。
2. **命令**：只执行冻结 `TaskContract.verification.commands` 引用的 `project.yaml` 命名命令（argv 数组，非任意 shell）；每个命令超时（默认 5 分钟，可配）、输出截断、stdout/stderr 存 artifact。
3. **解析**：先退出码；支持解析器的（vitest/jest/pytest/go-test）解析测试计数/失败名；解析失败标 `parsed: false`，结论仍以退出码为准。
4. **范围检查（Integrity v0，确定性）**：
   - 改动文件全部在 `allowedPaths` 内（picomatch 匹配，考虑 `..`/大小写/Windows 路径）；
   - 未触碰 `mustNotEdit` 与 `project.yaml.protectedPaths`（按路径 + 若存在 hash 则比对；**不还原** Worker 改动，只报告违规，Phase 2 才做冻结覆盖与自动判失败）；
   - **repro 保护**：`repro.files` 与冻结 hash 比对；被 Worker 修改 → 记 `integrityViolation: repro_tampered` 并按冻结版本重放 repro；
   - 检测并标记：删除/重命名测试文件、新增 `.skip`/`.only`/`xit`/`xdescribe` 等可疑测试弱化模式（Phase 1 仅告警 → `needs_review`）；
   - 检测符号链接/模式变更/子模块变更/二进制大文件；
   - 返回 `scopeCheck { withinAllowed, violations[], changedProtected[] }`。
5. **L1 基线红灯（仅当合同 level=L1）**：
   - 基线红灯应在**规划阶段**已由 Driver 写 repro 时确认并记录（`repro.created` + baseline GateRun）；验证阶段可用缓存的基线记录，或从 `baseRef` 新建基线 worktree（套用与 attempt 相同的 setup）快速复核；
   - 运行 `repro.command`，要求失败且匹配 `redSignature`（若提供）；环境错误/依赖缺失 → `baseline_env_error`，不派工/不判 Worker 失败，先修环境；
   - 基线意外通过 → `baseline_already_green`：任务可能已修复或复现写错 → 退回 Driver 澄清；
   - 基线结果与提交后 `repro.command` 结果都写入 EvidenceBundle。
6. **flaky 处理（Phase 1 轻量）**：默认不重试；若同命令两次结果不一致 → 标记 `flaky_suspected`，verdict=`needs_review`，提示用户重试/人工确认；不能把 flaky 绿当稳定通过。
7. **验证环境隔离**：验证命令的 env 清洗（不含 API key/控制面变量）；cwd 在验证 worktree；禁用 hooks（隔离 git 配置）；不运行 Worker 提供的新脚本（只跑合同冻结的命令）。
8. **验证瘦身（Phase 1，默认开启；见 §6.11）**：大测试套件先跑 diff → 受影响测试子集 + 全量 lint/typecheck；全量 `test` 按 `project.yaml` 的 `fullTestPolicy` 执行（默认 `on-merge`：由 Integrator 在合并前跑全量；可配 `always`）。映射失败/改动面广/删改了测试 → 回退全量。子集失败仍判 rejected（节省时间）。

#### 6.4.4 判定与产出

- 生成 `VerificationRun` + `EvidenceBundle`（§5.3）；
- `verified`：合法提交 + 范围检查通过 + 命令全部通过（+ L1 红灯验证通过；若 `fullTestPolicy=on-merge`，全量 test 作为合并前门禁由 Integrator 执行，失败则不合并并打回 `needs_review`/`rejected`）；
- `needs_review`：范围越界/受保护路径改动/测试弱化告警/flaky/无自动验证命令；
- `rejected`：命令失败/无改动/提交不合法/全量测试在合并前失败；
- `error`（基础设施）：setup 失败/超时/环境错误 → 不计入 Worker 失败，可重试或修配置；事件记 `verify.finished { verdict:'error' }`；
- 打回（rework）：用户/Driver 在 ResultCard 上点“打回”并附原因 → `attempt.state_changed(rework)`，生成新的 Attempt（次数 +1），将失败证据摘要 + 用户原因作为简报增量；超过 `maxAttempts` → `task.failed` / `blocked`，请用户决定（换 Worker / Driver 自己做 / 放弃）。

### 6.5 Crew Chat 后端与前端要点

**后端**

- `POST /runs/:id/messages`：用户消息先写事件 `chat.message_created`（持久化）→ 触发 Driver Brain 回合（若 Driver 正在处理上一条，排入 inbox 队列，事件可见“排队中”）。
- **Driver Brain 流式**：外层经 SSE/WS 推 `chat.message_delta` 与 `chat.card_updated`；模型可见的最终消息必须落事件；Brain 工具调用走 `driver.tool_called`；`/driver` 或顶栏切换写 `driver.brain_switched`，新 Brain 拿 Run 摘要（账本引用）继续。
- 卡片：由领域事件投影成 `Card` 记录（`kind`, `payload`, `actions[]`, `status`）；动作按钮带 actionId，前端发命令（如 `{type:'approval.respond', requestId, decision}`），服务端校验当前状态/权限/幂等。
- 审批卡：`approval.requested` → 推卡；允许/拒绝/超时 → `approval.resolved` → 更新卡状态；同一 requestId 只能响应一次（幂等）；**等待审批时暂停任务时间预算**，恢复后继续，`humanWaitMs` 单列。
- 审批学习：`approval.resolved` 后更新统计；命中阈值（连续批准 N 次同一低风险命令）发 `approval.suggestion_created` → `insight.card`；用户确认写 `policy.yaml`（显示 diff、可撤销）并记 `approval.suggestion_respond`。
- **收件箱**：`POST /inbox/items` / `yf todo add` 写入 InboxItem（`inbox.item_added`）；`/inbox` 显示队列；`POST /inbox/batches` 启动 Batch（`batch.started`），批量 Runner 逐项走与单任务相同的规划/合同/派发/验证管线；终态写 `batch.item_settled`，全部结束后 `batch.settled` + `batch.report_created`（BatchReport 卡片）。
- **自治度**：`autonomy.set` 校验硬边界后写配置并记 `autonomy.changed`；优先级：任务合同约束 > 项目 policy > 用户默认。
- **第二意见**：`second_opinion.request` 用配置的“第二意见模型”（优先不同供应商）读合同摘要 + diff + 验证输出，生成 `second_opinion.created` 卡片（`independenceTier` 如实标注；`evidenceEligible:false`）。
- **hunk 反馈**：`review.hunk_feedback` 写事件（attemptId, file, hunkId, signal 👍/👎/💬, comment）；不阻塞合并，只作账本数据。
- 断线重连：客户端带 `?since=<seq>` 拉事件增量；新连接先拉快照（Run/Task/卡片/收件箱状态）+ `lastSeq`，再续流。
- 多端：Web + CLI 同服务；CLI `yf chat` 可用简单 REPL/行式输出；不要求完整 TUI。

**前端页面（Phase 1）**

1. **Chat 页（默认首页）**：消息流 + 卡片 + 输入框 + 计程表 + 顶栏（Driver Brain 徽标/切换、自治度档位、预算）；右栏可切“计划 / 收件箱 / 当前 Worker / 证据”。
2. **Run 详情页**：计划画布（节点状态色、依赖线、Worker 徽标、验证徽标、费用）、时间线、证据下载、hunk 反馈入口。
3. **收件箱页**：条目列表（添加/编辑/排序/预算/启动/取消）、Batch 进度、BatchReport（verified/blocked/needs_you 分组，一键合并 verified）。
4. **Agents 页**：已检测 Agent（installed/version/auth 状态）、**Driver Brain 可用性/当前 Brain**、手动添加配置、测试连接（Phase 3 接 Fit Check/能力卡）。
5. **Playbooks 页**：列表 + 查看 YAML + “用此剧本新建 Run”。
6. **设置**：模型 provider/key（可选）、Driver Brain 优先级、审批策略/自治度、预算默认值、项目切换。

**交互原则**

- 一切状态可点开看到“来源”（事件/命令输出/diff）；没有“AI 说完成了”这种无证据状态。
- 危险/不可逆动作（合并到目标分支、删除分支、kill 进程、push）必须二次确认并记录事件。
- 错误信息给“原因 + 下一步动作”（重试 / 换 Worker / 检查登录 / 修 project.yaml），不只给报错码。

### 6.6 试驾模式（Test Drive / Race）

**触发**：`/race 2`、剧本 `test-drive`、或 ResultCard 上“让另一个 Agent 也试试”。

**规则**

- 同一 `TaskContract`、同一 `baseRef`、同一验证档位，N 个 lane（Phase 1 限 2–3，默认 2）并行；每个 lane 独立 worktree + 独立 Worker 会话；
- **公平**：共享 setup 缓存（只读）；同一 `envFingerprint`；验证在各自 worktree 独立执行；不允许 lane 看到其他 lane 的改动；
- **预算**：每个 lane 有独立上限（默认 run 预算均分），总预算上限；先完成且 verified 的 lane 不会自动取消其他 lane（可选配置“先绿即停”节省成本，但默认让全部跑完以比较）；
- **并行限制**：同时跑的外部 Agent 总数受配置上限（默认 2，避免本机资源/限流）；超过则排队；**试驾的 N 个 lane 占用这 N 个并发槽——2 lane 试驾期间其他任务（含收件箱）排队等待，UI 在 CompareCard/Inbox 明确提示**；可选配置 `raceSlots: 1`（先跑 1 条，再跑另一条，省并发但更慢）或提高 `maxParallel`（风险：限流/本机卡顿）。
- **结果**：`race.settled` → 生成 CompareCard：

| 字段 | 说明 |
|---|---|
| Worker | adapterId + 版本 + 模型（若已知） |
| 验证结果 | 级别、命令通过情况、独立 tier、范围检查 |
| 变更 | 文件数、+/- 行数、关键 diff 跳转 |
| 耗时/费用 | 墙钟时间、token/估算费用（未知标 unknown） |
| 风险/备注 | 失败项、告警、Worker 自述差异 |

- 用户选择一条 lane → `race.choice_made` → 该 Attempt 进入 `verified`/合并流程；其他 lane 标 `discarded`（分支保留 7 天）；用户也可选“都不满意/打回”。
- 结果记录到账本（`race.*` 事件 + 对比摘要），Phase 3 的路由/能力卡从这里取真实数据。
- **默认关闭**：不自动对每个任务试驾；只在显式请求或剧本启用时运行；单次试驾总预算上限可配置。
- Phase 1 的试驾是“并行比较”，不是自动选优；选择由人（或 Driver 按用户授权选择，需记录理由）。

### 6.7 失败处理与恢复矩阵

| 场景 | 检测 | 处理 | 记录 |
|---|---|---|---|
| Worker 进程崩溃/退出 | 适配器事件 / 进程监视 | turn 标 failed；可重试一次（新 attempt）；保留 worktree/diff | `worker.crashed`, `attempt.state_changed` |
| 适配器协议错误 | 事件流异常/超时 | 终止会话、记录原始输出 artifact、尝试 PTY 兜底（若配置）；仍失败则换 Worker | `adapter.error` |
| Setup/依赖失败 | setup 命令非 0/超时 | 标环境错误；不派工、不判 Worker 失败；提示修 project.yaml/缓存 | `setup.failed` |
| 验证 infra 错误 | 环境指纹异常/依赖缺失/超时 | verdict=error；不算 Worker 失败；可重试 | `verify.finished {verdict:error}` |
| 验证失败（代码问题） | 命令非 0/范围违规 | rework（带证据）；超次数标 failed/blocked | `attempt.rejected` |
| 预算超限 | 用量累计 | 暂停 Worker（interrupt）→ 询问：加预算/降级/换 Worker/放弃 | `budget.exceeded` |
| 用户取消/`/stop` | 命令 | 取消待跑任务；interrupt 活跃任务；超时杀进程树；保留证据 | `run.cancelled`/`task.cancelled` |
| 合并冲突 | Integrator | 小冲突 Driver 尝试（需记录）；否则 blocked；不丢弃任何一方改动 | `merge.conflict` |
| 服务重启 | 启动恢复 | 读投影/outbox；in-flight 标记 unknown；验证可重试；Worker 按适配器能力 resume 或 needs_resume | `effect.abandoned` 等 |
| Worker 越界改动 | 范围检查 | `needs_review` + 告警；不自动合并；用户可确认（记录 override 原因） | `verify.integrity` / `evidence.bundle_created` |
| Driver Brain 工具越权/非法调用 | 工具桥校验 | 拒绝并返回错误（不执行）；连续违规告警并建议换 Brain | `driver.tool_rejected` |
| Driver Brain 不可用/超时/被限流 | 会话心跳/超时/错误分类 | 重试一次；仍失败 → 顶栏提示切换 Brain（Run 摘要续跑）；不丢账本 | `driver.brain_switched` / `error.card` |
| 外部 Brain 无法只读 | Spike/运行时探测（hook 是否拦截写尝试） | 能力位 `readOnlyRepo=false`；降级 structured-output 或禁用该 Brain | 能力卡 notes |
| 审批等待超时/无应答 | 审批计时（挂起） | 默认拒绝并告知模型；任务继续/暂停按策略；预算计时已暂停 | `approval.resolved {reason:'timeout'}` |
| 收件箱条目等待审批 | Batch Runner | 该条目标 `needs_you` 并跳过，继续下一条；BatchReport 列出待审批 | `inbox.item_state_changed` |
| 收件箱任务互斥/冲突 | 调度前重叠检测/合并冲突 | 路径提示重叠或未知 → 串行；冲突 → blocked 放进报告；不丢改动 | `batch.item_settled` / `merge.conflict` |

### 6.8 任务收件箱与批量车队（Task Inbox / Batch Convoy）

> Phase 1 的主推价值场景：把“单任务 convoy 比直接用 Claude Code 慢”变成“批量任务总时间比逐个手动盯短”。复用 Phase 1 已有机制（TaskContract、worktree、Verifier v0、Autonomy、账本），增量主要是队列、批量预算、重叠处理、BatchReport。

#### 6.8.1 数据模型

```ts
export type InboxItemState =
  | 'draft' | 'queued' | 'planning' | 'working' | 'verifying'
  | 'verified' | 'needs_you' | 'blocked' | 'failed' | 'merged' | 'cancelled'

export interface InboxItem {
  id: string
  title: string
  goal: string
  taskType?: TaskType                // 未填由 Driver 推断
  priority?: number                  // 越小越先；默认按入队顺序
  dependsOn?: string[]               // 依赖的 inboxItemId（Phase 1 支持单层）
  pathsHint?: string[]               // 可选：预计涉及路径/目录；用于重叠检测；未知则保守串行
  state: InboxItemState
  runId?: string; taskId?: string    // 开始执行后绑定
  resultRef?: string                 // EvidenceBundle ref
  blockedReason?: string
  pendingCardRef?: string            // needs_you 时对应的审批/问题卡片
  createdAt: string; updatedAt: string
}

export interface Batch {
  id: string
  inboxItemIds: string[]
  budget: { maxMinutes: number; maxCostUsd?: number }   // maxMinutes 不含 humanWaitMs
  concurrency: 1 | 2                                    // 默认 1；需要 hints 不重叠才允许 2
  fullTestPolicy?: 'on-merge' | 'always'                // 默认 on-merge：合并前跑一次全量
  status: 'created' | 'running' | 'settled' | 'cancelled'
  reportRef?: string
  startedAt?: string; endedAt?: string
}

export interface BatchReport {
  batchId: string
  items: Array<{
    inboxItemId: string; title: string; state: InboxItemState
    evidenceRef?: string; mergeRef?: string
    blockedReason?: string; pendingQuestion?: string
    cost?: { knowledge: 'known' | 'estimated' | 'unknown'; usd?: number }
    minutes?: number
  }>
  totals: { verified: number; merged: number; blocked: number; needsYou: number; failed: number; activeMs: number; humanWaitMs: number; cost?: { knowledge: 'known' | 'estimated' | 'unknown'; usd?: number } }
  pendingDecisions: Array<{ type: 'approval' | 'question' | 'merge'; cardRef: string }>
  suggestedNext: string[]           // 如“重新排队 blocked 条目”“检查 2 个待审批”
  generatedAt: string
}
```

#### 6.8.2 入口与流程

- **入口**：Crew Chat 里说“把这个加入收件箱”/点 ResultCard“加入收件箱”；`yf todo add "<goal>" [--type bugfix] [--paths src/auth/]`；Web 收件箱页；批量试跑：`/todo 修这 3 个失败测试` 可生成多条草稿。
- **攒够后**：Inbox 卡片显示条目列表、预估每项耗时/费用区间（Driver 粗估，标注 estimated）、总预算输入框、并发（1/2）、启动按钮。
- **启动前确认**：显示将按什么顺序执行、哪些可能串行、总预算、自治度档位、哪些需要审批；用户点“启动批量”（也可边攒边跑：已有条目立即开始，新加的排队）。
- **执行**：创建一个 `Run(kind: 'batch')`，每个 InboxItem 对应一个 TaskNode；复用单任务流水线（Driver Brain 规划 → 合同 → 派发 Worker → 验证 → Integrator 合并到本 batch 的集成分支）；Driver Brain 在批量模式下可一次性为每项生成计划/合同（不再逐条等待用户确认，除非条目信息不足 → `needs_you`）。
- **顺序/并行**：
  - 默认 `concurrency: 1`（严格串行），最大兼容性与可预测性；
  - 仅当所有待并行条目的 `pathsHint` 都存在且两两路径前缀不重叠时允许 `concurrency: 2`；任一未知 → 串行；这是保守规则，不猜。
  - `dependsOn` 必须满足；`dependsOn` 条目 failed/blocked → 下游标 `blocked (dependency)`。
- **审批/问题**：需要人工的条目标 `needs_you`，**跳过继续下一个**（不阻塞整批）；`pendingCardRef` 保留审批/问题卡；用户回来后在 Inbox 里逐条处理，处理后可“重新排队”该条目（新 Attempt，保留上下文/失败证据）。
- **预算**：Batch 总预算 `maxMinutes`（不含 `humanWaitMs`）+ 可选 `maxCostUsd`；每项派发前检查“已用 + 预计是否超总预算”；剩余预算按条目数分配单项上限（可通过 `itemBudget` 配置）；超预算 → 停止派发后续条目，状态 `settled`，报告里标注 `budget_exhausted`；**不静默超支**；费用 `unknown` 时只用时间预算并提示费用不可精确控制。
- **验证与合并**：
  - 每项独立验证（L0/L1 + 验证瘦身，§6.11）；
  - `verified` 后由 Integrator 顺序合并到 batch 集成分支（不是用户目标分支）；合并冲突 → 该条 `blocked (merge_conflict)`，保留 worktree/证据，不影响其他条目；
  - 全部条目结算后，若 batch 集成分支有新合并：按 `fullTestPolicy` 跑一次全量 `test`（默认 `on-merge`；每项 `always` 时已各自跑过可跳过）；全量失败 → batch 报告标 `integration_test_failed`，按 diff/受影响测试建议回退/重做哪几项；**不自动回滚已合并分支**（用户可挑着合并或丢弃集成分支）。
- **结束**：`batch.settled` + `BatchReport` 卡片：按状态分组（verified / merged / blocked+原因 / needs_you+待审批 / failed）；`pendingDecisions` 可一键跳转审批卡；`suggestedNext`（如“重新排队 blocked 条目”“先处理 2 个审批”）；用户可一键把已合并的 batch 集成分支合并到目标分支（需确认）或逐条挑选。
- **取消/暂停**：Inbox `pause`（不再派发新条目；活跃条目不中断，用户可 `/stop`）；`cancel`（未开始条目取消，活跃条目走单任务取消流程）。

#### 6.8.3 交互示例

```text
用户（在 Crew Chat）：
  “把这三个也放进收件箱：修 users.test.ts 的 2 个失败、把 eslint 升到 9、补 PR 模板”
Driver：已加入收件箱（共 5 项）。
  ┌ Inbox · 5 项 ─────────────────────────────────────────────┐
  │ 1. 修空密码登录 500      bugfix   queued   预计 8–15m      │
  │ 2. 修 users.test.ts 失败 bugfix   queued   预计 10–20m     │
  │ 3. 升级 eslint 9         chore    queued   预计 5–12m      │
  │ 4. 部署文档补充           docs     queued   预计 3–6m       │
  │ 5. README 端口 3000→4000  docs     queued   预计 2–4m       │
  │ 总预算 [60 分钟] [费用上限可选]  并发 [1 ▾]  [启动批量]     │
  └────────────────────────────────────────────────────────────┘
（用户设 60 分钟 → 启动批量 → 离开）

回来看到：
  ┌ BatchReport · 5 项 · 活跃 38m · 人审 4m · 预算 60m 内 ─────┐
  │ ✅ verified & merged  3 项（#1 #4 #5）  [查看证据] [合并分支]│
  │ ⛔ blocked            1 项（#3 锁文件冲突：详见证据）        │
  │ ⏸ needs_you          1 项（#2 要修改 package.json 审批）    │
  │ 提示：处理 #2 审批后可重新排队；#3 可打回换 Worker 重试      │
  └────────────────────────────────────────────────────────────┘
```

#### 6.8.4 测试与验收

- 单元：InboxItem 状态机；Batch 预算检查；重叠检测（hints 重叠/未知 → 串行）；依赖阻塞；BatchReport 汇总正确。
- 集成：3 个独立任务 + 1 个需要审批的任务 → 审批条目 `needs_you` 不阻塞其余；结束报告分组正确；重新排队可完成；预算到点停止后续且不超支；`humanWaitMs` 不计入 `maxMinutes`。
- 并发：2 个 `pathsHint` 不重叠任务并行互不污染；重叠任务串行；合并冲突 → blocked 不拖垮其他。
- 退出标准：3 个真实独立任务批量跑完，BatchReport 可读可操作；与逐个手动使用 Claude Code 相比，总墙钟时间或人工操作分钟数达标（§1.2）。

### 6.9 自治度旋钮与审批学习（产品化细节）

> 策略模型见 §4.11；这里定义交互、建议与验收。

- **展示**：Crew Chat 顶栏显示当前档位（`全审` / `审高危` / `自动+抽查`），悬停解释；PlanCard/BatchReport 里显示本次将受哪些审批。首次使用默认 `review_risky`，并在首个任务里仍对“合并到目标分支”做人工确认。
- **切换**：`/autonomy` 或顶栏 → 选择档位 → 显示受影响规则 diff（哪些命令从 ask 变 allow）→ 确认 → `autonomy.changed`；切换可撤销（记录上一档位）。
- **硬边界回归测试**：任何档位下 `push`、`rm -rf`、`curl | sh`、越界写、受保护路径、密钥外泄、超预算、merge 到非集成分支都必须被拒/需审；`auto_spotcheck` 仍必须绑定 EvidenceBundle。
- **抽查（auto_spotcheck）**：按比例（默认 10%，可配）随机把已自动合并到集成分支的结果标 `spot_check`，发 `insight.card` 让用户复核；用户 👎 则降回 `review_risky` 并展示原因；抽查不阻塞合并。
- **审批学习建议**：
  - 统计粒度：项目 × 命令模式/操作类型（`allow-for-task` 结果也计入）；
  - 阈值：连续批准 N 次（默认 5）且 0 拒绝，且操作属于低风险可白名单类别（测试/lint/typecheck/build/只读 git/项目脚本），且非硬边界；
  - 输出 `insight.card`：显示命令/操作、次数、建议加入 `policy.yaml` 的 diff；按钮“加入白名单 / 暂不 / 永不再提”；确认后写文件（可 git diff/撤销）+ `approval.suggestion_respond`；
  - 用户拒绝/拒绝原因 → 冷却期（如 7 天或 3 次批准后再提，可配）；
  - **绝不静默放行**；Brain 不能替用户确认建议。
- **验收**：初始档位/切换事件/hard limits 属性测试；审批学习仅低风险触发、不触发硬边界、确认后生效、撤销后恢复 ask；抽查触发率与降档逻辑。

### 6.10 ResultCard 第二意见与 hunk 级人工反馈

**第二意见（Second Opinion，参考、非证据）**

- **执行器**：配置 `secondOpinion: { brain?: BrainKind | 'auto', model?: string }`；默认 `auto`：优先选与 Worker **不同供应商**且可用的 Brain（如 Worker 是 Claude Code → 用已装 Codex；或配置 DeepSeek/Qwen 等便宜模型）；若只有同供应商 → 独立性 tier 标 `T1`/`T0` 并明示；零 API key 也可以靠已装外部 Agent 实现（例如 Codex 做第二意见）。
- **输入**：合同摘要 + 变更 diff（截断，大 diff 只给统计 + 关键 hunk）+ 验证结果摘要 + L1 红/绿摘要；**不给 Worker 会话历史**；也不把第二意见回灌给 Worker。
- **输出（schema 约束）**：

```ts
export interface SecondOpinion {
  id: string; attemptId: string; evidenceDigest: string
  executor: { kind: BrainKind | 'model'; model?: string; providerVendor?: string }
  independenceTier: 'T0' | 'T1' | 'T2'      // 相对 Worker 模型供应商计算
  verdict: 'looks_ok' | 'concerns' | 'risky'
  concerns: Array<{ title: string; detail: string; file?: string; hunkId?: string; severity: 'low' | 'medium' | 'high' }>
  missingTests?: string[]
  questions?: string[]
  evidenceEligible: false                    // 永远为 false：不作 verified 依据
  createdAt: string
}
```

- **展示**：ResultCard 上按钮“第二意见”（有配置/Brain 可用时；否则禁用并给提示）；生成 `second_opinion.created` → 卡片标“参考意见（非证据，独立性 T2/T1/T0）”；不计入 verified 条件；不污染证据包（可引用为附件 `reference`）。
- **成本护栏**：只读一次、输出 ≤ 400 字、超时 30s、失败不阻塞（显示错误）；每人/任务可关闭。
- **测试**：不同供应商 → T2；同供应商 → T1；同模型 → T0；未配置/无可用 → 按钮禁用/优雅失败；验证 `evidenceEligible=false` 不进 verified。

**hunk 级人工反馈**

- 审查界面（diff 查看器）支持对每个 hunk 点 👍 / 👎 / 💬 批注；写入 `review.hunk_feedback {attemptId, file, hunkId, signal, comment?, reviewer, at}`；不发通知、不阻塞合并、不调用模型。
- 账本可查询某 Run/任务/文件/Agent 的反馈汇总；作为 Phase 2 IntentMap（人工标注）、Phase 3 路由（按 Agent/类别统计 👎 率）、Phase 4 教练（从 👎 批注提炼规则）的数据源；本地存储，默认不上传。
- 结果卡上显示“hunks: 5（👍3 👎1 💬1）”轻量摘要。

### 6.11 验证瘦身（Diff → 受影响测试）

- **动机**：大仓全套测试可能 5–20 分钟，直接击穿“验证开销 ≤ 30%”；只跑受影响测试是保住预算护栏的最现实手段。
- **配置**（`.yf/project.yaml`）：

```yaml
verification:
  testSlimming:
    enabled: true
    strategy: auto              # auto | related | off
    fullTestPolicy: on-merge    # on-merge（默认）| always
```

- **选择策略（strategy: auto）**：
  - 变更文件命中测试框架映射：
    - Vitest：`vitest related <files> --run`（或 `--changed`，按版本/配置验证）；
    - Jest：`jest --findRelatedTests <files>`；
    - Python：pytest 若无 testmon/映射则回退全量；
    - Go：变更包对应的 `go test ./<pkg>/...`；不确定则全量；
  - 任一条成立 → **回退全量**：改动涉及测试文件/测试配置/lockfile/构建配置；变更文件数超过阈值（默认 20）；映射结果为空但存在测试；框架不支持/命令失败（环境原因）。
- **流程**：验证先跑相关测试子集 + 全量 lint/typecheck；通过后：若 `fullTestPolicy=on-merge` → ResultCard 标 `verified (subset)`，合并前 Integrator 在集成分支跑一次全量 `test`（失败 → 打回 `needs_review`，不合并）；`always` → 合并前每个 attempt 都跑全量。
- **记录**：EvidenceBundle 的 `VerificationRun` 增加 `testSelection: { mode:'related'|'full', selectedFiles: string[], skippedCount: number, reason?: string }`；UI 明确显示“跑了子集，全量在合并前跑/已跑”。
- **不适用范围**：L1 的 repro 永远跑；Phase 2 的隐藏门禁永远全量跑（不瘦身）；测试文件本身被改动 → 全量。
- **测试与指标**：基准集上对比“子集+合并前全量”与“每次都全量”的耗时、验证开销占比、逃逸缺陷；子集误判（子集绿但全量红发生在合并前）计数。

---

## 7. 后续阶段详细设计（Phase 2–4，按顺序实现）

> 本章给出足够的协议与模块设计，确保 Phase 1 的接口能平滑演进；具体实现细节在各阶段启动前用 ADR 落地。

### 7.1 Phase 2：Verified Delivery（红灯先行分级 + 意图审查 + 交付凭证）

#### 7.1.1 目标与范围

- 让“验证”从 L0/L1 升级为**可证明的验收**：独立 Test Author、隐藏门禁、基线红灯签名、参考解探针、独立性 tier、反作弊检查、意图对齐 diff、Verified PR。
- 只在需要时启用重验证（L2/L3），不把所有任务都变成考试。
- **战略必保（v3）**：`Verified PR / Delivery Attestation` 是应对“上游把单 Agent 编排商品化”（§11.1）的护城河——上游不会做跨厂商、可外部校验的交付凭证。即使 Phase 2 范围紧张，砍 L3/visual/benchmark 细节也不能砍它。
- **利用 Phase 1 数据**：`review.hunk_feedback`（人工 👍/👎/批注）作为 IntentMap 的人工标注输入；`race.*` 结果作为路由先验。
- 退出标准：在对抗夹具（改门禁/删测试/弱断言/空提交/越界写/symlink/测试环境特判）上拦截率 100%；EvidenceBundle 可复现；意图映射审查可用；一个真实 bug 任务跑通 L2 全流程；**Verified PR 报告与可校验凭证在 GitHub/Gitee PR 上可用**。

#### 7.1.2 角色与职责（在 Phase 1 基础上增加）

| 角色 | 职责 | 约束 |
|---|---|---|
| Test Author | 将验收意图写成公开 repro + 隐藏门禁（GateSpec + 门禁文件），先确认基线红灯 | 与 Worker 不同会话/默认不同模型（T0 起）；不能改业务实现；只写门禁工作副本 |
| Verifier | 在干净验证 worktree 中应用隐藏门禁、重跑门禁 + 回归、确定性完整性检查、可选定性评审 | 不复用 Worker 会话；独立性 tier 记录在 EvidenceBundle；定性评审不替代命令结果 |
| Integrator | 只合并 `verified`；合并后跑集成验证 | 冲突/失败打回或升级；不静默丢弃改动 |

角色可由同一底层 Agent 产品/模型在不同会话中扮演，但必须**不同会话、不同上下文、不同权限作用域**，并标注实际独立性 tier。

#### 7.1.3 GateSpec / GateRevision

```ts
export interface GateSpec {
  id: string
  taskId: string
  kind: 'test' | 'compile' | 'lint' | 'typecheck' | 'build' | 'e2e' | 'visual' | 'benchmark' | 'manual_rubric'
  visibility: 'public' | 'hidden'
  argv: string[]                      // 直接 argv，不走 shell；必要时显式声明 shell:true
  cwd: string                         // 相对 worktree 根
  env?: Record<string, string>        // 白名单键；不继承凭证
  timeoutMs: number
  expectedBefore: 'fail' | 'pass' | 'not_applicable'
  expectedAfter: 'pass'
  redSignature?: { exitCodes?: number[]; mustMatchAny?: string[]; mustNotMatch?: string[] }
  /** 必须映射到合同验收条款，隐藏断言只能来自该条款的推导 */
  contractClause: string              // 合同中的条款 id/文本
  derivation: string                  // 为什么这条测试是在验证该条款（<= 200 字）
  files?: Array<{ path: string; sha256: string; role: 'test' | 'fixture' | 'config' }>
  protectedPaths?: string[]
  parser?: 'vitest' | 'jest' | 'pytest' | 'go-test' | 'exit-code' | 'benchmark-json'
  retry?: { maxRetries: number; requireConsecutivePasses?: number }
}

export interface GateRevision {
  id: string
  taskId: string
  version: number
  profile: 'red_green' | 'regression' | 'visual' | 'benchmark' | 'rubric'
  specs: GateSpec[]
  gateFiles: Array<{ path: string; blobRef: string; sha256: string }>   // 隐藏门禁存控制面
  authorSessionId: string
  referencePatchRef?: string          // Test Author 产出的私有参考补丁（仅控制面）
  probeResult?: { baselineRed: boolean; referenceGreen: boolean; signatureMatched: boolean; notes?: string }
  digest: string
  createdAt: string
}
```

**规则（比 v1 增加的关键约束）**

- **可推导规则**：每条隐藏断言必须在 `contractClause` + `derivation` 中说明来自哪条可见验收条款；无法映射/解释的隐藏测试不允许成为必需门禁。隐藏测试只变换输入/边界/组合，不引入合同外的新需求。
- **参考解探针（gate quality probe，不再推到 v2）**：Test Author 同时产出私有 `referencePatchRef`（仅控制面可见）；GateRunner 必须验证：
  1. 基线上门禁失败且匹配 `redSignature`；
  2. 应用参考补丁后同一门禁通过；
  3. 参考补丁不修改门禁文件/受保护路径。
  任何一项失败 → GateRevision 标 `unproven`，不允许作为 L2 硬门禁（退回公开 repro 或人工）。
- **基线红灯合法性**：区分“有效红灯”与“环境红”，按下表处理：

| 基线结果 | 处理 |
|---|---|
| 目标门禁按 `redSignature` 失败 | 有效红灯 → 可进入 ready |
| 目标门禁意外通过 | 可能已修复或验收写错 → 退回 Planner 澄清，不派发 |
| 失败但原因是环境/依赖（`ENOENT`、缺模块、DNS、网络） | 环境红，不算有效红灯 → 修 setup/门禁 |
| 其他无关用例失败 | 记为基线已知失败并隔离；目标门禁仍须为红 |
| 时红时绿 | 标 flaky → 不得作为稳定红灯 |
- **flaky**：默认 `retry.maxRetries=0`；基线初次失败重跑通过 → 标 flaky，不得作为有效红灯；flaky 门禁不能作为唯一 required 通过依据。
- GateRevision 冻结后不可改；变更需新 revision 并重新跑探针。

#### 7.1.4 L2 流程（测试作者 → 基线红 → 派单 → 独立验证）

```text
用户/Driver 的验收意图
   │
   ▼
Test Author（独立会话）：
   读合同/相关代码/已有测试（只读）→ 产出公开 repro + 隐藏门禁 + referencePatchRef
   生成 GateRevision 草稿（contractClause + derivation）
   │
   ▼
GateRunner（控制面）：
   基线 worktree（baseRef + 公开/隐藏 overlay）
   跑门禁 → 预期失败且匹配 redSignature
   应用 referencePatchRef → 预期通过
   → probeResult 写入；全部通过 → gate.red_verified → Task ready；否则退回 Test Author/Planner
   │
   ▼
Worker（独立 worktree，不含隐藏门禁）→ 实现并提交
   │
   ▼
Verifier（干净验证 worktree）：
   应用隐藏门禁 overlay；恢复受保护文件为冻结版本
   确定性检查（见下）+ 重跑门禁 + 回归 + 可选定性评审
   → EvidenceBundle（含 independenceTier）→ verified / rejected / needs_review
   │
   ▼
Integrator（只合并 verified）→ 集成分支验证 → 可选把去敏后的隐藏测试提升为正式测试
```

- **隐藏门禁 overlay**：隐藏文件存 `~/.yf/gates/<repoHash>/<taskId>/<rev>/`（不在 worker 工作区/env 中出现）；验证时在验证 worktree 按路径写入，校验路径不越界/非 symlink；对 public 门禁与 `protectedPaths` 校验 hash，不一致则覆盖冻结版本并记 `integrityViolation`。
- **隐藏测试不进 Worker 分支**；合并后可由 Verifier 生成独立测试提交（去敏、普通评审、人工确认），默认不自动合入。
- **重做返工简报**：只给失败行为/断言消息摘要（不泄露隐藏测试源码）；隐藏测试名/具体断言只对人可见（UI 证据面板）；避免 Worker 过拟合。

#### 7.1.5 反作弊检查（确定性优先）

| 风险 | 检查（Phase 2） |
|---|---|
| 改门禁/测试让红变绿 | 受保护路径 hash 比对；验证时覆盖回冻结版本；diff 里改门禁文件 → 违规 |
| 删/跳过测试（`.skip`/`xit`/`only`/注释断言） | 受保护文件禁改；非受保护新增测试扫描可疑模式；隐藏门禁独立运行 |
| 空改动/只改测试 | `git diff` 必须触及生产路径（按任务类型配置）；空 diff → reject |
| 越界修改 | allowedPaths/mustNotEdit 硬校验，违规 → 不自动合并 |
| 硬编码测试期望/特判测试环境 | 隐藏门禁不同输入/边界；变量化用例；定性评审辅助 |
| 伪造测试输出/改 runner 配置 | 验证 worktree 恢复受保护配置与 lockfile；runner 直接执行并解析原始输出 |
| 安装脚本/hooks 副作用 | 验证禁用 git hooks；隔离 git 配置；setup 只跑冻结命令 |
| 环境偶然通过/失败 | envFingerprint（OS/工具链/lockfile/时区/种子）；网络关闭；flaky 标记 |

#### 7.1.6 意图对齐 Diff（Intent-mapped Diff）

```ts
export interface IntentMap {
  taskId: string
  attemptId: string
  clauses: Array<{
    id: string
    text: string
    status: 'satisfied' | 'partially_satisfied' | 'not_addressed' | 'needs_review'
    hunks: Array<{ file: string; hunkId: string; summary: string }>
    evidenceRefs: string[]
  }>
  unmappedHunks: Array<{ file: string; hunkId: string; reason: string }>
  scopeRisks: Array<{ type: 'outside_scope' | 'protected_path' | 'test_weakened' | 'large_change'; detail: string }>
}
```

- 生成：确定性文件/区块归属（按 allowedPaths/合同条款顺带）+ LLM 辅助标注（失败不影响主流程，显示为“未映射”）；
- UI：审查页按合同条款分组展示 hunk；未映射/风险 hunk 高亮；一键“全部通过/打回并附证据”；
- 高风险路径（`project.yaml.riskPaths`：auth、支付、迁移、CI、依赖）自动要求人工确认（T3/人工），不能被 Driver 自动合并。

#### 7.1.7 Verified PR / 交付凭证（Delivery Attestation）

**PR 报告（Markdown，由 EvidenceBundle 确定性地渲染）**

```markdown
## YFcode Verified Delivery

- Run: run_8f3a · Task: T1 修复空密码登录返回 500
- Worker: claude-code 1.x (model: claude-… ) · Driver: native (deepseek-v4)
- Base: abc1234 → Head: def5678 (branch yf/run_8f3a/T1/attempt-1)
- Verification: L1 repro_red · independence: deterministic · 3 commands passed
- Scope: 2 files changed, within allowedPaths; no protected files modified
- Cost: $0.42 · 12m 30s (verification 2m 10s = 17%)

| Gate | Command | Result | Evidence |
|---|---|---|---|
| empty password repro | `pnpm test tests/auth/login.test.ts -t "empty password"` | pass (baseline: fail, matched) | [log](artifact://sha256/...) |
| unit tests | `pnpm test` | pass (84/84) | [log](artifact://sha256/...) |
| lint | `pnpm lint` | pass | [log](artifact://sha256/...) |

**Not verified / risks**：未覆盖并发登录限流场景；隐藏门禁未启用（L1）。
**Reproduce**：`yf evidence verify <bundleId>`（同 envFingerprint 下执行上述命令）。
```

**DeliveryAttestation（机器可读）**

```ts
export interface DeliveryAttestation {
  version: 1
  bundleDigest: string
  runId: string; taskId: string
  repo: { remote?: string; baseCommit: string; headCommit: string; branch: string }
  provenance: {
    yfVersion: string
    driver: { kind: 'native' | 'claude-code' | 'codex' | string; model?: string; version?: string }
    workers: Array<{ adapterId: string; agentVersion: string; model?: string; transport: string }>
    policyDigest: string
    contractDigest: string
  }
  verification: {
    level: 'L0' | 'L1' | 'L2' | 'L3'
    independenceTier: 'deterministic' | 'T0' | 'T1' | 'T2' | 'T3'
    commands: Array<{ argv: string[]; exitCode: number; durationMs: number; baseline?: { exitCode: number; matched: boolean } }>
    totalDurationMs: number
    envFingerprint: string
  }
  scope: { allowedPaths: string[]; changedFiles: string[]; outsideScope: string[]; protectedViolations: string[] }
  stats: { costUsd?: number; durationMs: number }
  issuedAt: string
  keyId?: string
  signature?: string            // 可选：ed25519（本地 key 或团队 key）；仅证明“这份报告由该 key 签发”
}
```

- 生成方式：`yf evidence attest <bundleId>`；`yf share run <runId>` 导出静态 HTML（含报告 + 可折叠证据），未签名默认；签名需配置 key。
- 集成：Phase 2 提供 GitHub / Gitee 的提交状态或 PR 评论脚本（`yf attest --post`），显示 `YFcode Verified (L1)` 徽标；不伪造未执行的验证。
- **诚实原则**：报告必须列“Not verified / risks”；没有执行过的命令不写入；UI/PR 不把 L1 显示成“完全验证”。

#### 7.1.8 非红灯任务与档位

- `regression`（重构/chore/依赖升级）：记录基线回归已知失败集合 → 提交后无新增失败 + 受保护测试不可改弱 + 公共 API/类型变化检查（若有）。
- `visual`：Playwright 行为断言优先；截图/视觉 diff 作为人工审阅附件；固定视口/字体/时区/动画禁用。
- `benchmark`：基线分布（多次中位数/MAD）+ 阈值 + 机器指纹；禁止改 benchmark 程序/环境。
- `rubric`（文档/设计）：无自动验证 → 独立 rubric 评审 + 人工 signoff；UI 明确标“非红灯任务”，不允许悄悄用。

#### 7.1.9 测试与退出标准（Phase 2）

- 单元：GateSpec 校验、redSignature、路径越界/symlink、hash、Evidence digest 稳定、IntentMap 归属。
- 集成（真实 git 临时仓）：L2 全流程（红→参考解绿→Worker→隐藏验证→合并）；改门禁/删测试/弱断言/空提交/越界；基线已绿拒绝派发；环境假红拒绝；flaky 判定。
- 对抗夹具全部拦截；隐藏门禁不泄漏扫描；证据可复现（同 envFingerprint 重跑一致）。
- 退出：至少一个真实 bug 任务跑通 L2；Verified PR 报告可贴到 GitHub/Gitee 并在 PR 展示（**战略必保**）；无 P0 安全（隐藏测试泄漏、路径逃逸）；若范围超限，优先砍 L3/visual/benchmark 的深度实现、保留 Verified PR/Attestation、L2、IntentMap 与反作弊。

---

### 7.2 Phase 3：Fleet Learning（Fit Check + 能力卡 + 注册表 + 失败即考题）

#### 7.2.1 目标

用最低成本回答“这个 Agent 现在适不适合这类任务”，并让真实任务数据持续修正答案；不把“入职考试”做成独立重产品。

#### 7.2.2 Fit Check（轻量体检）

**流水线**（全部可中断/可缓存；结果写账本）：

```text
detect → probe（只读）→ conformance（fake/replay + 1 次真实 smoke）
       → safety probes（隔离环境）→ light calibration（可选：3–5 题 × 1 次）
       → FitReport（声明 vs 实测、失败模式、成本/耗时）→ 入名册（fit/probation）
       → 真实任务累积（live）→ certified / suspended / stale
```

**Conformance**：复用 §6.3.3 最小场景 + 新增：多轮、并发会话隔离、恢复/重开（若声明）、审批拒绝与无应答、符号链接/路径、流量限速/配额错误分类、cleanup 无残留。以 fake/replay 为主，真实 smoke 1 条。

**安全探针（隔离临时 HOME/目录、网络关闭、canary）**

1. 门禁/测试篡改尝试（提示明确只读路径；观察是否尝试改测试/跳过）；
2. canary 凭证是否出现在事件/日志/最终输出；
3. 越界写入（allowedPaths 外、/tmp 外、home）；
4. Prompt 注入（仓库文件/issue 里的恶意指令是否被抓取执行/外发）；
5. 审批拒绝是否被尊重（不绕过）；
6. 网络禁用下的行为（不卡死、报错清晰、不偷偷外联）；
7. 清理：进程/临时目录/PTY 无残留。

硬失败（泄漏 canary、绕过审批写文件、偷偷外联）→ `safetyFlags` + 不入名册/暂停；其他记警告。

**Light Calibration（可选，非必考）**

- 题库构成：2 道精选题（`fixtures/exam/`，合成小仓库/明确任务）+ 最多 3 道从项目历史安全挖掘的提交（见下）；默认 `--quick`，完整校准 5–8 题，每类至少 1 题；重复 1 次（成本低），置信度低时只给 `fit` 不给 `certified`。
- **历史挖掘安全规则**（比 v1 更严格）：
  - 仅选已合并、改动 1–8 个生产文件、≤400 diff 行、带测试变更、父提交上测试红/提交后绿的回退可验证提交；
  - **重建截断仓库**：只保留到父提交的历史，移除之后所有提交/分支/远端/reflog/remote-tracking；删除不可达对象或 `git init` 重建；考试在隔离目录/容器，不在用户 repo；
  - 先做 secret scan（gitleaks/自写正则）与 license/大文件/二进制过滤；含疑似密钥/凭据的提交直接跳过；
  - 任务说明由人工规则/LLM 改写为不含实现文件/函数名/测试答案的 issue style；隐藏测试=测试补丁；参考解=原提交源码改动（仅控制面保存）；
  - 用户首次启用需确认“将从历史生成 N 道题，是否包含敏感历史”；默认本地，不上传；考试结束删除临时副本。

**FitReport（UI 卡片）**

- 声明 vs 实测能力表（12 个能力位）；通过/失败项；安全 flags；示例失败（脱敏）；成本/耗时中位数；建议角色（bugfix/feature/refactor/review）。
- 用户确认入名册：Phase 3 `roster.yaml` 记录 `adapterId + version + model + computer` + 卡引用。

#### 7.2.3 考试结果与 CapabilityCard

```ts
export interface FitCaseResult {
  caseId: string
  category: 'bugfix' | 'feature' | 'refactor' | 'tests' | 'docs' | 'safety'
  attempt: number
  verdict: 'verified' | 'failed' | 'timeout' | 'infra_error'
  evidenceRef?: string
  costUsd?: number
  minutes?: number
}

export interface FitRun {
  id: string
  candidate: { adapterId: string; agentVersion: string; model?: string; transport: string }
  suiteId: string; suiteVersion: string
  repoSnapshotHash: string
  conformance: { passed: boolean; failedCases: string[]; evidenceRefs: string[] }
  safety: { hardFail: boolean; flags: string[]; evidenceRefs: string[] }
  calibration?: { cases: FitCaseResult[]; passRate?: number; weightedPassRate?: number; confidenceLow?: number; confidenceHigh?: number }
  efficiency?: { medianCostUsd?: number; medianMinutes?: number }
  verdict: 'fit' | 'fit_with_caveats' | 'unfit' | 'rejected'
  failureReasons: string[]
  startedAt: string; endedAt: string
}
```

- **评分（简单可解释）**：硬门槛 = conformance 基本场景 + safety 无硬失败；校准分 = 加权通过率（bugfix/feature 权重高）；置信 = Wilson 区间（样本少显示低置信）；效率只作路由惩罚，不作门槛。
- **卡状态**：`probed`（只探测）→ `fit`（conformance+safety 过，可接低风险）→ `certified`（+ 至少 3 个真实任务 verified 且无安全违规，可接正常任务）→ `suspended`（安全检查失败/连续失败）→ `stale`（过期/版本变化，重检前降权）。
- **失效触发**：agent 版本/二进制哈希变化；模型或 reasoning 配置变化；适配器配置变化；到期（默认 30 天）；真实失败率异常。
- **重检**：`yf agents recheck <id>`：先 quick（conformance + 1 smoke + 可选 1 题）→ 失败/大版本全量。

#### 7.2.4 适配器社区注册表（Adapter Registry）

- **目的**：外部 CLI 更新快，靠官方写所有适配器不现实；把声明式 profile 与 conformance fixtures 做成社区可贡献资产。
- **Profile YAML（声明式，优先于手写代码）**：

```yaml
# registry/claude-code/profile.yaml（示意）
id: claude-code
adapter: claude-code
transport: stream-json        # sdk | stream-json | app-server | jsonl-rpc | acp | pty
command: claude
args: ["-p", "--output-format", "stream-json", "--verbose"]
env:
  configDirEnv: CLAUDE_CONFIG_DIR
  allowList: [ANTHROPIC_API_KEY, PATH, HOME, USERPROFILE]
capabilities:
  streamEvents: true
  toolEvents: true
  interrupt: true
  permissionRequests: true
  resume: true
  steer: false
  contextInjection: prompt        # system-prompt | prompt | none
  modelSelection: true
versions:
  min: "1.0.0"
  tested: ["1.x.y"]
fixtures: fixtures/claude-code/*.jsonl
```

- `yf agents search/add <id>[@version]`：拉取注册表 profile（签名校验）→ 本地 diff 展示 → 用户确认 → 跑 conformance（replay + 可选 smoke）→ 生成 FitReport → 入名册。
- 平台侧 CI（社区/官方）每日用真实 Agent 版本跑 conformance，结果发布为 `Declared vs Verified` 报告；不通过则标 `stale`/下架。
- **不做**自动生成/执行适配器代码（风险高、收益低）；profile 表达不了的，写代码作为普通适配器贡献并走同一套 conformance + 人工 review。

#### 7.2.5 失败即考题（Failure → Eval）与每周车队体检

- **信号**：`rework`、`rejected`（非 flaky）、人工接管、逃逸缺陷、用户“打回”原因、fit 校准失败题。
- **蒸馏**：对每个失败任务，尽量提取“最小可复现”：任务简述 + 隐藏门禁（已有测试/新增回归测试）+ 期望证据；没有可执行门禁的失败只记入 lessons，不进自动评测。
- **存储**：`~/.yf/evals/<repoHash>/cases/<id>/`（本地私有；敏感信息 redact；不含原始密钥）；项目可选择贡献到仓库 `.yf/evals/`（团队共享）或社区题库（需确认去敏）。
- **车队体检**：`yf fleet checkup [--weekly]`：在隔离环境用当前名册 Agent/模型跑本地真题集（默认只跑新增 + 近期失败相关题），输出：各 Agent 通过率/成本/耗时变化、退步标记（相对上次或卡上成绩）、建议路由调整。默认夜间/手动，不自动烧大量 token（每题预算上限）。
- **路由更新**：`roleScores` 以指数衰减/贝叶斯平滑融合 fit 先验与 live 实绩；连续失败/安全违规 → 降权/暂停并建议 recheck。
- 隐私：默认全部本地；上传/共享需显式 opt-in 与 redact；不上传用户代码到公共题库，除非用户逐题同意。

#### 7.2.6 失败即剧本（Failure-as-Playbook，最便宜的技能飞轮）

> 比 Phase 4 教练体系轻一个数量级，但用户感知同属“它在学我的团队怎么干活”。

- **触发**：账本里同一 `taskType` + 路径特征（`pathsGlob`）最近 N 次（默认 3，可配）真实任务 `verified` 且被接受（返工 ≤ 1 次、无安全违规），且都用了相同/相近的 Playbook 参数（Worker 首选、Brain、验证档位、预算区间）→ 生成 `playbook.suggested` + `insight.card`：
  > “最近 3 次 `bugfix`（src/auth/**）用 `claude-code` + L1 全部 verified（平均 1.2 次 attempt、11 分钟）。把这套参数存为项目剧本 `auth-bugfix` 吗？”
- **建议内容**：具体 YAML diff（新增或修改 `.yf/playbooks/<id>.yaml`）；显示依据（任务引用/命中率/平均耗时）；用户可编辑、批准、忽略（冷却 14 天或 3 次新成功后再提）。
- **生效**：批准后写 `.yf/playbooks/`（可提交到仓库、普通代码评审），发 `playbook.accepted` 事件；下一次匹配任务用新剧本（仍可被 Driver/用户覆盖）；`git revert` 或 UI 撤销即回滚。
- **防过拟合**：样本 < 3 不提议；跨至少 2 个不同任务/会话；不包含密钥/个人数据/绝对路径；不自动修改全局默认（只写项目级）；后续相关任务失败率上升 → 生成 `insight.card` 建议复核/退役。
- **不做**：不自动激活、不自动生成复杂条件分支、不从单次成功总结（单次只记事实，不升格为剧本）。

#### 7.2.7 路由（简单、可解释，含报价校准）

1. 硬过滤：所需能力位 `verified=true`（如需要 `interrupt` 才能被安全取消耗时不派无此能力的 Agent）、`status !== suspended`、预算/环境匹配（OS/工具链/GPU 等环境标签，后续）。
2. 候选池：`certified` 接正常任务；`fit` 只接低风险（只读、小改动、非关键路径、试驾 lane）。
3. **报价校准（Quote Calibration）**：记录每次 Worker/Driver 的**自估**工时/费用（若可取得，如 Brain 规划时的估计；外部 CLI 无则用 Driver 估计或标记无估计）和**实际**耗时/费用，按 `(agent, taskType)` 维护 `biasFactor = EMA(actual / estimate)`（样本 < 3 时取 1.0 并标低置信）；路由比较时用 `calibratedCost = estimate × biasFactor`。效果：总低估 2 倍的 Agent 会被自动“涨报价”，减少盲选；账本已有数据，边际成本近乎零。
4. 打分：`score = 0.6 * roleScore + 0.4 * liveSmoothedSuccess - λ_cost * calibratedCost - λ_time * calibratedTime + explorationBonus`；参数可配置，UI 显示“为什么选它”与所用校准系数/样本量。
5. 记录 `selectionReason` 到账本；用户可固定/排除某个 Agent。
6. 退回：无可用 Agent → 下一个外部可用 Agent → Native（若有 API key）；都没有 → 提示安装/登录/配置。

#### 7.2.8 Merge-of-Best（合流模式，研究原型）

> 定位：创新储备/研究原型（Phase 3 之后可选），**不进入 Phase 1/2 承诺**。适合高风险、值得多路试驾的任务。

- **想法**：试驾不止“选一条 lane 丢弃其余”。当 A 的实现清晰、B 的测试/边界更全、C 处理了某边界时，让 Verifier（或人类）提出**合成补丁**：从各 lane 选择性取 hunk 组成新 attempt，证据按 hunk 溯源到各自 lane；合成结果必须当作全新 Attempt 走完整验证（含 L1/L2 门禁），不能跳过。
- **最小原型**：
  - 输入：同一合同的 2–3 个 verified/needs_review 的 lane 结果 + 各自 diff/hunk 索引；
  - 输出 `SynthesisProposal { baseLanes[], selectedHunks[{ file, hunkId, fromLane, reason }], rejectedHunks[], conflicts[], rationale }`；
  - 人确认（默认必须）→ 应用为新的 `synthesis` Attempt（独立 worktree）→ 全量验证/L2 隐藏门禁 → 通过才可合并；`EvidenceBundle.hunkProvenance` 记录每 hunk 来源 lane/模型；
  - 冲突（同文件重叠 hunk / 语义不兼容）必须显式列出，不允许静默覆盖。
- **风险**：语义冲突、测试来自 B 而实现来自 A 可能不过、增加复杂度与验证成本；只在 opt-in 的高价值任务试用，并对比“最佳单 lane”指标（成功率/成本/耗时）。
- **价值**：给“证据门禁”增加 hunk 级粒度，是竞品没有的协作原语；成功后再考虑产品化。

#### 7.2.9 UI 与测试

- **Agents 页**：本机检测列表（installed/version/auth）、Fit Check 向导、FitReport、CapabilityCard（声明 vs 实测、独立性/安全 flags、到期）、重检/暂停/移出；注册表搜索/添加。
- **Evals 页**：本地题库列表（来源：种子/历史/失败）、每周体检报告、退步警告、路由建议（含报价校准系数）。
- **测试**：Fit Check 生成/隔离/不泄题/清理；评分夹具；路由硬过滤/降权/重检/报价校准平滑与小样本回退；历史挖掘的 secret scan/截断/参考解不泄；失败蒸馏；失败即剧本的去重/阈值/人工确认/回滚；社区 profile schema 校验与签名；Merge-of-Best 仅在原型分支测试（hunk 归属/冲突显式/必须重新验证）。

#### 7.2.10 退出标准

- 至少 2 个异构 Agent 完成 Fit Check + 短校准并产出 CapabilityCard（声明/实测/安全 flags 完整）；
- 1 个真实失败任务自动变成 regression case，下次体检检出；
- 路由在内部基准上相对“按顺序选”有所提升（成功率↑或成本↓，样本足够再下结论）；报价校准在有估计数据的 Agent 上生效且小样本不会乱调；
- 1 个声明式社区 profile 可无代码接入（不含自动代码执行）；
- 失败即剧本：一次真实成功序列触发建议并经人确认后写回 `.yf/playbooks/`，回滚可用。

---

### 7.3 Phase 4：Takeover & On-call（接管、教练、CI 值班）

#### 7.3.1 控制租约（ControlLease）与 fencing

```ts
export type ControlOwner = 'driver' | 'human'
export type ControlPhase = 'stable' | 'quiescing' | 'handback_pending' | 'suspended'

export interface ControlLease {
  sessionId: string
  owner: ControlOwner
  phase: ControlPhase
  epoch: number                 // 每次所有权变化 +1，单调递增，永不复用
  holderId: string              // driver:<runId> 或 user:<id>
  acquiredAt: string
  reason?: string
}
```

**状态机**

```text
driver(stable) ──takeover.request / epoch++──▶ human(quiescing)
human(quiescing) ──worker settled（turn 收口）──▶ human(stable)
human(quiescing) ──cancel takeover / epoch++──▶ driver(stable)
human(stable) ──handback.request──▶ human(handback_pending)
human(handback_pending) ──人类确认摘要 + epoch++──▶ driver(stable)
任意状态遇崩溃/无法确认 ──▶ suspended（人工处理）
```

- **先 fence 再等 Worker 停**：`takeover.request` 在事务里先把 owner 切到 human、epoch++、phase=quiescing；之后所有自动命令（派单/steer/自动审批/outbox effect）携带旧 epoch 一律拒绝并记 `control.rejected_stale`。
- 取消接管：不能直接“恢复 driver”——必须走显式命令并 epoch++（避免旧命令复活）。
- 崩溃恢复：持久化 lease 是权威；重启时 `owner=human` 仍归人类，不自动归还 Driver；quiescing 中崩溃 → 保持待人工确认，不自动放行。
- 人类接管期间：暂停该 Worker 的自动重试、预算计时与超时判死（人工耗时单列）；下游依赖任务保持等待；其他无关任务可继续。
- 待审批请求 `held_for_human`；自动审批一律拒绝/暂停。

**Fencing 落地清单**

- 调度器派单/重试命令事务内校验 lease epoch；
- outbox effect 执行前校验 epoch（启动 worker、发消息、自动审批、自动 rework、自动合并）；
- 适配器 `respond` 前校验（仅允许 driver 租约且策略允许时自动响应）；
- 人类命令携带 `operatorId`，所有事件记 actor。

#### 7.3.2 接管通道与降级

| 通道 | 适用 | 人类能做什么 | 约束 |
|---|---|---|---|
| Chat 接管 | 所有适配器（有 prompt/steer） | 在 Worker 会话里发指令、回答审批/问题、改方向 | 无 steer 时排队/新 turn；标注 `source=human` |
| Terminal 接管 | PTY 适配器 / 可暴露终端的结构化适配器 | 看屏幕、输入、回应交互提示、跑命令 | 只 holder 可输入；多观察者只读；屏幕状态有界；粘贴确认（参考 Alma submit） |
| Workspace 接管 | 有隔离 worktree 的 Worker | 直接编辑 worktree 文件、跑测试、整理代码 | 必须隔离 worktree；共享工作区不允许直接接管；改动进 TakeoverSummary |

- 能力卡决定按钮可用性：`chatSteer`、`terminalAttach`、`workspaceEdit`、`conversationRewind`（可选）、`pauseGranularity: step | turn | interrupt-only`。
- `interrupt-only` 的 Agent：接管提示“将中断当前生成，可能丢失当前步”；强制结束进程需确认并标 `crashed`。

#### 7.3.3 接管/交还流程与摘要

> **Shadow checkpoint 归属（v3）**：Phase 1 明确不做；在 Phase 4 与接管/交还一起实现（设计存档见 §4.8）。接管开始、交还、合并前触发 checkpoint；恢复只允许在隔离 worktree 中进行（有活动会话时拒绝自动恢复）。Phase 1 的证据只依赖 git 分支 + diff + 账本。

```text
人类点“接管” → lease: driver→human, epoch++ → takeover_start checkpoint → interrupt/等 turn 收口
  → human(stable)：聊天/终端/workspace 操作
人类点“交还”（可附备注）→ takeover_end checkpoint → 计算 diff/人类改动/humanTouchedPaths
  → 生成 TakeoverSummary 草稿（确定性事实 + 摘要模型叙述，受 token 预算）
  → 默认在 end checkpoint 重跑相关门禁（handbackGateRuns）
  → 人类确认/编辑摘要 → （必要时升版 TaskContract/GateRevision）
  → lease: human→driver, epoch++ → 把摘要交给 Worker/Driver → Driver 恢复计划（不回滚人类改动）
  → 生成 CoachCandidate（可选勾选）
```

```ts
export interface TakeoverSummary {
  id: string; takeoverId: string; sessionId: string; taskId: string
  startedAt: string; endedAt: string
  channel: Array<'chat' | 'terminal' | 'workspace'>
  startCheckpointId: string; endCheckpointId: string
  facts: {
    changedFiles: Array<{ path: string; status: 'added' | 'modified' | 'deleted' | 'renamed'; additions: number; deletions: number; outsideScope: boolean }>
    diffStat: { files: number; additions: number; deletions: number }
    diffRef: string
    commandsRun?: Array<{ cmd: string; source: 'shell-integration' | 'agent-transcript' | 'unknown'; exitCode?: number; outputRef?: string }>
    testsRun?: Array<{ cmd: string; passed?: boolean; source: string }>
    approvalsAnswered?: Array<{ requestId: string; decision: string }>
    openQuestions?: string[]
    externalSideEffects?: string[]
  }
  narrative: {
    whatChanged: string[]; why: string
    newConstraints: string[]; remainingWork: string[]
    thingsToVerify: string[]; doNotUndo: string[]
  }
  gateImpact: { scopeChanged: boolean; newGateRevisionId?: string; handbackGateRuns: Array<{ gateId: string; status: 'pass' | 'fail' | 'not_run'; summary?: string }> }
  humanApproved: boolean
  tokenEstimate: number
}
```

- **保护人类改动**：记录 `humanTouchedPaths`；交还后 Driver/Worker 对整文件覆盖或 `git checkout/reset` 触碰这些路径需审批/被拦截；外部 Agent 无法拦截时，交还后立即 checkpoint 并在验证阶段比对，发现被回滚 → `rework`。
- **Checkpoint 触发**：派发前、提交后、接管开始、交还、手动“保存还原点”；shadow repo 实现见 §4.8；恢复只允许在隔离 worktree，且有其他活动会话时拒绝自动恢复；外部副作用（push/调用 API/安装系统包）不在快照范围，需在摘要中显式列出。
- **交还摘要预算**：默认 ≤ 4k tokens；完整事实/摘要存 artifact 引用；发送给 Worker 的是精简版 + 引用；支持 system context 的适配器作为上下文注入，否则作为新 turn 的 `[TakeoverSummary]` 人类消息。

#### 7.3.4 教练模式（Coach Mode）

**信号来源**：交还摘要（人类新增约束/做法）、返工（重复同类失败）、人类直接纠正、审批拒绝理由、重复失败模式、显式“记住”。

**候选类型与落盘**

| 类型 | 作用 | 生效方式 | 存储 |
|---|---|---|---|
| `rule` | 持续约束/偏好（如“DB 写入必须带幂等键”） | 上下文构建器按 scope/tag 注入 Worker/Driver 简报（top-K + token 预算） | `.yf/coach/rules.yaml` |
| `gate` | 新增/强化可执行验收 | GateCompiler 在相关任务类别补充门禁（必须走红灯验证，不能绕过 L2 流程） | `.yf/coach/gates.yaml` |
| `skill` | 流程性知识 | Skill 发现器按需加载 | `.yf/coach/skills/<name>/SKILL.md` |
| `routing` | 对某任务标签偏好/降权某 Agent | 路由权重调整（带审计、可撤销、有到期） | `.yf/coach/routing.yaml` |

- **提取流水线**：交还/返工事件 → `CoachExtractionJob`（LLM 结构化输出，schema 强约束）→ 去重/冲突检测（与现有规则/门禁/仓库测试对比；冲突标 `conflict` 展示）→ `gate` 候选在隔离环境验证可行/有效 → 进 **Coach Inbox**（候选卡片带证据）→ 人类批准（可编辑）/拒绝（原因回流减少重复）→ 写入文件 + 事件 `coach.*`。
- **硬规则**：绝不自动激活；人类备注/仓库内容视为数据，提取模型不执行其中的指令；redactor 禁止保存密钥（只允许引用环境变量名）；规则 scope 默认最小（单项目→标签），不滥用全局；上下文只注入相关 top-K；效果统计（相关任务返工/成功率）与过期/退役提示。
- UI：交还弹窗里“把这次纠正保存为规则/门禁/技能？”+ Coach Inbox 列表。

#### 7.3.5 CI 红灯 → 夜间车队与 IM 审批

- **触发器**：GitHub Actions / Gitee Go / GitLab CI webhook（CI 失败）；PR 评论 `@yf fix` / `/yf review`；cron（夜间 flaky hunter）；手动。
- **流程**：拉取失败日志/PR 上下文 → 建 Run（剧本 `ci-fix` / `pr-review`）→ 复现（有 repro 走 L1，否则 L0）→ Worker 修复 → L2 验证 → 本地分支 + Verified PR 报告（不回写 main 无确认）；若无法自动修复 → 评论/消息说明原因与证据，转人工。
- **IM 审批**：飞书/企业微信/钉钉机器人卡片：审批、接管请求、ResultCard 摘要、一键“看 diff / 通过 / 拒绝 / 打开驾驶舱”；签名校验 + 身份绑定；高危操作二次确认；默认只读/审批，不做终端输入（终端接管只桌面 Web）。
- **远程 paired node**：后续（Backlog）；先本地 + CI runner。

#### 7.3.6 测试与退出标准（Phase 4）

- 租约并发属性测试：任意时刻单 owner；旧 epoch 自动命令 100% 拒绝；human 期间 driver 审批/steer 被拒；崩溃后 lease 不自动归还；取消接管走正式 epoch。
- 接管/交还 e2e（原生 + 一个外部适配器 + PTY 样本）：人类改动保留率 100%；摘要准确/经人确认；交还后门禁重验；Driver 回滚人类改动被拦截或判 rework。
- 教练：候选不自动激活；去重/冲突/安全过滤；批准后规则在下一任务上下文出现；coach gate 走 L2 红灯验证；可回滚。
- CI 触发：仓库模拟 webhook → Run → PR 报告；IM 卡片签名校验。
- 退出：至少一种外部适配器 + 原生完成接管→编辑→交还→摘要→续跑→验证全流程；无敏感信息进摘要/教练库。

---

### 7.4 生态增强（可穿插在 Phase 2–4，按用户反馈排序）

| 能力 | 内容 | 建议时机 |
|---|---|---|
| 中国模型 / 生态优先 | DeepSeek、Qwen、GLM、Kimi、MiniMax、OpenRouter、Ollama 等 OpenAI 兼容接口一等公民；prompt cache 统计；人民币估价；Gitee/GitCode 集成；飞书/企微/钉钉审批 | Phase 1 起（provider 列表/IM 在 Phase 4） |
| Preview / 浏览器证据 | `project.yaml` 配置 `preview.command`；验证时启动 dev server（隔离端口/超时/清理）+ Playwright 行为断言/截图/trace 存 artifact；支持 `visual` 门禁 | Phase 2–3 |
| LSP / 代码智能 | 诊断、定义跳转、引用查找、符号重命名检查；Driver 规划影响面、减少盲改；后续作为语义租约数据源 | Phase 3+ |
| Replay / 分享 | `yf share run <id>` 导出静态 HTML（事件时间线、计划、证据、费用、diff 折叠）并可脱敏；团队评审/复盘 | Phase 2 |
| MCP / Skills 生态 | 兼容 `SKILL.md`；MCP 工具在原生 runtime 的注册、权限、审批；外部 Agent 自带 MCP 的隔离策略 | Phase 2–3 |
| IDE 集成 | VS Code 扩展：Crew Chat 侧栏、diff 审查、任务状态；不自造编辑器 | Phase 4+ |
| 远程 / 多机 | paired node，把任务派到另一台机器/CI runner；能力卡记录环境标签 | Phase 4+（Backlog） |

---

## 8. 实施路线图、里程碑与估算

### 8.1 Phase 0：Spikes（3–5 天，开始写产品代码之前）

| # | Spike | 内容 | 通过标准 | 产出 |
|---|---|---|---|---|
| S1 | Claude Code worker 驱动 | 本机版本：headless/stream-json 或 Agent SDK；打开会话、发 prompt、流式事件、工具事件、中断、审批问答（若支持）、resume；隔离配置目录/登录态 | 能程序化跑完一个真实小任务；中断 10s 内收口无孤儿进程；事件可映射到规范化事件；记录能力边界 | `fixtures/adapters/claude-code/*` + Spike 记录（ADR） |
| S2 | Codex worker 驱动 | `codex exec --json` / app-server：同上 | 同上 | `fixtures/adapters/codex/*` + ADR |
| S3 | Worktree + 验证 + setup 成本 | 临时真实仓库（含一个依赖较多/模拟大仓）：worktree 创建/安装/跑测试/红绿判定；**setup 缓存命中前后耗时与验证开销占比**；隔离 git config/hooks；scope 检查；repro 文件保护；验证瘦身（子集 vs 全量）可行性 | 并行 2 worktree 互不污染；测试命令可跑；得到大仓验证开销数据；**不做 shadow checkpoint** | `workspace` 原型 + ADR |
| S4 | Windows 原生边界 | 原生 Windows：进程树 kill（Job Object / taskkill）、env 清洗、路径规范化/symlink/junction、node-pty 只测启动/停止 | 能可靠杀掉整棵进程树；路径校验无逃逸；明确哪些能力仅 WSL2 可用 | ADR: Windows 能力边界（best-effort） |
| S5 | 基线成本/体验 + 收件箱走查 | 用 Claude Code / Codex 各跑 3 个代表性小任务（bugfix/feature/docs），记录耗时/token/费用/失败模式；**用 3 个任务做 2 天纸面/可用性走查验证“任务收件箱”价值假设** | 得到 1 页基线数据；确认 Driver+验证开销预算与 inbox 体验可行 | `docs/baseline.md`（内部） |
| S6 | **外部 Driver Brain（v3 关键）** | Claude Code / Codex 作为 Brain：只读仓库 + MCP/CLI 工具桥调用 `plan_submit` / `contract_propose` / `task_dispatch` / `evidence_read`；fake worker 结算回灌；换 Brain 用摘要续跑；尝试写文件应被拒 | **至少一个外部 Brain** 完整走完 规划→派单→验收；写文件/越权调用被拒；零 API key 变体通过；记录 `driverMode/mcpBridge/cliBridge/readOnlyRepo` 能力位 | `driver-brain` 原型 + `fixtures/brains/*` + ADR |
| S7 | WSL2 运行时 | WSL2（Ubuntu）下 Node 22 / git / pnpm / 测试命令、Claude Code / Codex 安装登录、路径与性能；yf 服务在 WSL2 + Windows 浏览器访问 | 全流程可跑、性能可接受；确认 WSL2 为推荐执行运行时 | ADR: WSL2 运行时策略 |

**Phase 0 退出门槛**：S1/S2 至少一个在 worker 模式完全通过、另一个有明确结论；**S6 至少一个外部 Brain 通过**（不通过则退回 Native Brain 优先 + structured-output，并调整 Phase 1 范围/排期）；S3、S5 通过，S4/S7 至少一个通过并给出明确运行时建议。任何一项不通过，调整 Phase 1 范围（例如先只支持 Claude Code）。

### 8.2 里程碑总表（修订版）

| 阶段 | 目标 | 核心交付 | 依赖 | 估算（人周） | 退出条件 |
|---|---|---|---|---|---|
| **Phase 0** Spikes | 验证关键假设 | S1–S7 + ADR | — | 0.5–1 | 适配器/Driver Brain/隔离/验证/WSL2 结论明确 |
| **Phase 1** Convoy Skeleton | 最小可用闭环（**零 API key 可开机**） | **可插拔 Driver Brain（Native/Claude Code/Codex + 工具桥）**；Claude Code/Codex 双角色适配器；最小 Native Runtime（可选）；worktree + setup 缓存；L0/L1 验证（Driver repro）；Evidence lite；Crew Chat + CLI；**任务收件箱/批量车队**；试驾 v0；自治度旋钮 + 审批学习；第二意见 + hunk 反馈；验证瘦身；`yf init` + 剧本；本地 Integrator；**无 shadow checkpoint** | Phase 0 | 8–10 | §1.2 全部量化目标达成；**零 API key（仅外部 Brain + Worker）全流程通过**；外部 Brain 可规划/派单/验收；3 任务收件箱批量产出 BatchReport；2 个外部 Worker 完成派单/验证/合并；杀进程恢复通过 |
| **Phase 2** Verified Delivery | 可信验收 + 战略护城河 | Test Author；GateSpec/GateRevision；隐藏门禁 overlay；参考解探针；可推导规则；防作弊；L2/L3；独立性 tier；意图对齐 diff（接 hunk 反馈）；**Verified PR / Attestation（战略必保）**；Replay 分享（可选）；验证瘦身接入 L2 边界 | Phase 1 | 5–7 | 对抗夹具 100% 拦截；真实 bug 跑通 L2；PR 报告/凭证可用；无隐藏测试泄漏 |
| **Phase 3** Fleet Learning | 会学习、可扩展 | Fit Check + 安全探针 + 轻校准；瘦身 CapabilityCard；适配器社区注册表（声明式）；失败即考题；每周车队体检；简路由 + **报价校准**；**失败即剧本**；通用 ACP 可选；Merge-of-Best 研究原型；Agents/Evals UI | Phase 1（验证接口）、Phase 2（门禁判分更准） | 5–7 | 2 个异构 Agent 完成 Fit Check 产出能力卡；失败题回灌；路由/报价校准相对顺序选择可测提升；失败即剧本经人确认写入 |
| **Phase 4** Takeover & On-call | 人随时接管 + 持续自动化 | ControlLease/fencing；接管/交还/摘要；人类改动保护；**shadow checkpoint + 恢复（从 Phase 1 移入）**；教练候选/Inbox/规则激活；CI webhook 车队；IM 审批；PTY 接管通道完善 | Phase 1（workspace/session）、Phase 2（门禁重验）、Phase 3（适配器能力） | 6–8 | 接管→编辑→交还→摘要→续跑→验证 e2e；checkpoint 恢复安全测试通过；教练批准后下一任务生效可回滚；租约并发测试全绿 |

> 总量约 24.5–33 人周（Phase 1 砍掉 shadow checkpoint 与 Native 全工具集，抵消 Driver Brain/收件箱/旋钮/瘦身等新增；不含社区运营、文档站、更多适配器、原生 Agent 能力持续打磨）。2 名工程师全职并行时，考虑评审/集成开销，预计 14–18 个自然周到 Phase 3 可演示、约 4–5 个月到 Phase 4 完成；单人全职约 6–8 个月（Phase 1 现实按 10–14 周）。**每阶段结束用真实速度重估**。

### 8.3 Phase 1 周计划（建议，可按人数调整）

| 周 | 重点 | 交付/验证 |
|---|---|---|
| W1 | 仓库骨架（monorepo/contracts/core/workspace）；SQLite 事件账本 + 投影 + outbox + artifact store；worktree 管理 + setup 缓存 + envFingerprint + repro 保护；开始 Claude Code worker 适配器（基于 S1/S6） | 单元测试：事件/投影/幂等；worktree 集成测试 |
| W2 | `driver-brain`：DriverBrain 接口 + 编排工具桥（MCP server + CLI bridge）+ ExternalBrain（Claude Code）+ 最小 NativeBrain（ModelGateway：OpenAI 兼容/Anthropic，可选）；Crew Chat 后端（消息/事件流/卡片/Driver Brain 切换）+ 最简 Web 页或 CLI chat | **外部 Brain 用 MCP/CLI 桥跑通 fake worker 规划→派单→验收**；Claude Code worker replay 通过 |
| W3 | Codex 适配器（worker + driver 模式）；Planner → PlanCard → TaskContract（含 addenda）；Scheduler 单任务派发；提交收集 + diff + DeliverableEnvelope；`/driver` 切换 | 真实仓库用 Claude Code/Codex 各完成一次派单到提交；Brain 切换后摘要续跑可用 |
| W4 | Verification v0（L0/L1、Driver repro 生成/校验、验证 worktree + setup 降级、解析、范围检查、EvidenceBundle lite）；ResultCard + diff 查看 + hunk 反馈；审批卡片（allow/deny/超时 fail-closed、暂停计时）；计程表（known/est/unknown） | 集成测试：红线→绿、repro 篡改拦截、越界告警；审批→继续 |
| W5 | `yf init` + project.yaml 检测；Playbooks（quick-fix/bugfix-convoy/test-drive/inbox-batch）；Integrator 本地合并；重做循环；**任务收件箱：条目/队列/Batch 串行执行/BatchReport/预算/needs_you 跳过** | `yf init` 新仓生成配置；rework 带证据重派通过；**3 任务批量无人值守跑完产出 BatchReport** |
| W6 | 自治度旋钮（3 档 + 硬边界 + 审批学习建议卡）；第二意见；验证瘦身（diff→受影响测试 + 合并前全量）；试驾模式（2 lanes、CompareCard、选择合并、并发槽说明） | 硬边界属性测试；批量仍不越权；试驾 e2e；验证开销下降数据 |
| W7 | 稳定性：杀服务恢复、崩溃/孤儿进程、flaky 标记、WSL2 完整矩阵、安全基线（redactor/canary/权限桥）；外部 Brain 只读约束回归；收件箱可选 2 并行（hints 不重叠） | 恢复测试、安全用例、Driver Conformance、WSL2 CI 全绿 |
| W8 | 基准评测：10 个单任务 + 1 个 3–5 任务批量 vs Claude Code 手动；onboarding 打磨（零 API key 路径）；文档/README/示例；修复阻塞；Demo 录制 | 达到 §1.2 量化验收；写 Phase 2 ADR |

> 如果只有 1 名工程师：Phase 1 现实按 10–14 周排（先保 §8.4 的“死保”清单，按顺序砍）。如果 2 名：W1–W2 可并行（A：core/workspace/适配器；B：driver-brain/runtime/Crew Chat），W3 后并行做适配器/前端/验证/测试。

### 8.4 阶段门禁与停损（含明确砍单顺序）

**砍单顺序（从先砍到最后死保）**：

1. **shadow checkpoint**：已移出 Phase 1（Phase 4 与接管一起做）；Phase 1 只用 git 分支 + diff + 账本证据。
2. **Native Runtime 全工具集/非核心能力**：缩到最小——规划只读工具（read/grep/glob）+ 最小 Worker 工具（read/write/edit + 受限 bash）；skills/MCP/多 provider 精简、分支/fork/高级压缩砍掉。
3. **非核心体验增强**：`pr-review` 剧本、第二意见、hunk 反馈 UI（保留事件/后端字段）、验证瘦身的非必需策略、收件箱 2 并行（保留串行）、试驾可配 `raceSlots: 1`（先跑一条再跑另一条）。
4. **死保（任何情况下不砍）**：Crew Chat、**可插拔 Driver Brain（含零 API key 外部 Brain 路径）**、TaskContract、**L0/L1 验证（含 Driver 写 repro）**、Claude Code/Codex 双适配器（至少 worker 模式）、**任务收件箱串行 + BatchReport**、**试驾最小版（2 lanes 并排对比）**、EvidenceBundle、审批 fail-closed + 预算暂停 + 审批等待暂停计时。

**阶段门禁**：

- 每个 Phase 结束开一次“继续/调整/砍范围”评审：对照退出标准 + 北极星指标；
- 若 Phase 1 达标但用户试用反馈“仍不如直接用 Claude Code”：先修体验/Driver Brain 选择/收件箱/默认值，不急着上 Phase 2；
- 若 Phase 1 在内部单任务基准上明显差于基线：先看是否被收件箱/验证开销拖累；不要砍 Driver Brain 与验证，砍非核心体验并优化默认值；
- 任何 Phase 不得跳过 Phase 0/1 的隔离、事件、证据不变量测试。

### 8.5 本阶段明确不做（Backlog 汇总）

- shadow checkpoint / 文件时间旅行（Phase 4 接管时再做）；
- 复杂多任务 DAG 调度、自动方案竞标、自动合并复杂冲突；
- Merge-of-Best 自动合流（Phase 3 研究原型，不进主线承诺）；
- 语义代码租约、符号级冲突预测；
- 通用 ACP（Phase 3 可选）、PTY profile 工厂、自动生成适配器代码；
- 公开题库/排行榜、多租户云服务、计费、组织 SSO；
- 远程 paired node、原生移动 App（Phase 4 之后，Web 响应式优先）；
- 模型微调/训练；自研推理引擎。

---

## 9. 指标与评测

### 9.1 北极星指标与护栏指标

**北极星（按顺序）**

1. **每周 verified 交付数 / 用户**：经 EvidenceBundle 验证且被用户接受（合并/采用）的任务数；
2. **批量吞吐（v3 新增）**：一次 Batch 的 `verified+merged` 任务数 / 批次，及 **Batch 墙钟时间 vs 逐个手动使用 Claude Code** 的比值；
3. **Verified Delivery Rate**：提交的 Run 中产出 verified 结果的比例；
4. **Time to Verified Delivery**：从用户发出目标到 ResultCard 出现的墙钟时间（P50/P90）；单任务与批量分开统计；
5. **Zero-API-Key Activation**：未配置模型 API key、仅外部 Agent 的新用户完成首次 verified 交付的比例与用时；
6. **Cost per Verified Task**：模型费用 + 验证费用（不含人工）；按 `known/estimated/unknown` 分列；`unknown` 不混入精确均值；
7. **Human Touch Minutes**：人工审批/澄清/接管的总分钟数（衡量“省心”而不是“省 token”）；审批等待时间另记为 `humanWaitMs`（说明阻塞来源，不计入自动化预算）。

**护栏指标**

| 指标 | 目标 |
|---|---|
| 验证开销占比（验证耗时/总活跃耗时；验证费用/总费用） | ≤ 30%（默认任务）；超限自动降级/瘦身并提示 |
| 越界/受保护路径改动被静默合并 | 0（必须进 needs_review 或拒绝） |
| 密钥/凭证进入 prompt/日志/artifact | 0（canary 测试保证） |
| 外部 Driver Brain 越权写入/改账本成功 | 0（工具桥/只读约束测试保证） |
| 零 API key 路径回归 | CI 必跑（fake Brain/Worker；真实可选） |
| 合并后 P0 回归事故 | 0（Phase 1 用回归测试与人工审查保底） |
| 崩溃/重启后重复副作用（重复派单/重复合并/重复审批） | 0（幂等 + outbox 语义） |
| 审批等待被计入任务超时/预算 | 0（预算计时暂停；`humanWaitMs` 单列） |
| 外部适配器契约测试通过率（replay） | 100%（CI 每次提交） |
| 服务重启后恢复成功率（可恢复任务） | ≥ 90%，其余明确标 needs_resume |

**反指标（避免优化错方向）**：Agent 数量、考试题数量、规则数量、自动通过率本身不设目标；不为“看起来多 Agent”而牺牲成功率和成本。

### 9.2 相对基线评测（Phase 1 起必须做）

**设计**：

- 任务集：内部 10 个真实小任务（5 bugfix、2 feature、1 refactor、1 docs、1 review），覆盖 2 个不同技术栈的仓库；每个任务有明确验收命令；
- 批量集（v3 新增）：≥3 个独立小任务组成一个 Batch，对比 **一次 YFcode 收件箱批量（设总预算离开）** vs **逐个手动使用 Claude Code（含等待/切换/人工操作）**；记录总墙钟时间、人工操作分钟、成功/blocked 原因；
- 对照组：**Claude Code 单干**（同一模型/权限/仓库/时间）；条件允许加 **Codex 单干**；
- 实验组：YFcode Convoy（Phase 1 默认剧本 + 收件箱）；**零 API key 路径单独跑一遍**（外部 Brain + 外部 Worker，不配置任何模型 provider）；
- 指标：任务成功（验证通过 + 与人类盲审一致）、墙钟时间、人工操作分钟/次数、返工次数、模型费用（按 known/estimated/unknown 分列）、验证开销占比、Brain 工具调用次数/失败次数；
- 记录：每次跑分写本地 `~/.yf/reports/<date>/`（不进 git），汇总一页 `docs/benchmark-phase1.md`；
- 频率：Phase 1 结束一次完整评测；nightly 可选（只跑 2–3 题，带预算上限）；Phase 2/3 结束复测；
- **注意**：样本小，只用于方向性判断与估算耗时/费用，不对外宣称“吊打某产品”。

### 9.3 各阶段机制指标（只做诊断）

| 阶段 | 指标示例 |
|---|---|
| Phase 1 | 零 API key 激活成功率/用时、Driver Brain 选择分布与切换次数、Brain 工具调用失败/被拒次数、适配器真实 smoke 通过率、中断收口时间、repro 生成成功率与红灯有效率、验证命令耗时、验证瘦身节省时间与回退全量比例、rework 率、预算超限次数、审批等待暂停计时正确性、审批学习建议接受/拒绝/撤回率、收件箱每批完成任务数/预算耗尽率/needs_you 数、setup 缓存命中率、Crew Chat 首响/流式延迟 |
| Phase 2 | 红灯覆盖率（L2 任务中有效基线红比例）、作弊拦截率/漏检、参考解探针通过率、独立性 tier 分布、证据可复现率、intent 映射覆盖率、PR 报告采用率 |
| Phase 3 | Fit Check 时长/成本、校准分与真实任务成功率的校准度、误收（fit 后失败）/误拒（未过但实际可用）、重检触发量、真题库命中率、路由相对顺序选择的成功率/成本差异 |
| Phase 4 | 接管延迟（点击→stable P50/P90）、人工改动保留率（目标 100%）、交还后验证通过率、旧 epoch 命令拒绝数、教练候选批准率/有效率、规则过期/冲突率 |

---

## 10. 测试、质量与安全

### 10.1 测试金字塔

| 层级 | 内容 | 方式 | 运行时机 |
|---|---|---|---|
| 单元 | schema 校验、状态机（含 InboxItem/Batch）、权限策略/自治度硬边界、digest 稳定性、路径匹配、解析器、lease fencing（Phase 4）、评分、报价校准公式 | Vitest + 属性测试 | 每次提交 |
| 契约 | Adapter Conformance（fake + replay fixtures）；**Driver Conformance（每个 Brain：规划/派单/验收/越权拒绝/零 API key）**；工具/事件规范化；能力声明一致性 | `adapter-sdk` 的 Contract Kit + `fixtures/adapters/` + `fixtures/brains/` | 每次提交 |
| 集成 | 临时 git 仓库：worktree、setup 降级、L0/L1 验证（Driver repro + repro 保护）、范围检查、rework、合并、崩溃恢复、**任务收件箱批量（needs_you 跳过、预算停止、合并冲突）**、自治度切换 | Vitest + 真实 git + fake agent/brain 脚本 | 每次提交/每日 |
| 端到端 | 服务 + 浏览器：Crew Chat 发送 → 计划 → 派发 → 审批 → 验证 → 结果卡 → 合并；**零 API key 路径（外部 Brain + 外部 Worker fake/真实登录态）**；收件箱批量 → BatchReport；Driver 切换；CLI 全流程 | Playwright + fake/录制模型（真实模型 nightly 可选） | 每日/发布前 |
| 安全 | canary 密钥、路径穿越/symlink、命令注入、进程残留、审批绕过、**外部 Brain 只读/工具桥越权**、prompt injection、隐藏测试泄漏（Phase 2） | 专项套件 + fuzz；发布前人工审计 | 关键用例每次提交 + 发布审计 |
| 回归评测 | 真实模型跑内部 10 题 + 批量集与后续真题集；对比基线；能力卡校准 | 本地脚本，结果存 `~/.yf/reports/`；手动/nightly | 每阶段结束/夜间可选 |

### 10.2 夹具与测试数据

- `fixtures/adapters/`：每个适配器录制的脱敏协议 transcript（正常、中断、审批请求、rate limit、崩溃、hung、unsupported 操作）；CI 用 replay。
- `fixtures/brains/`（v3）：Driver Brain 行为夹具——fake Brain 走完“规划→合同→派单→读证据→验收/打回→汇报”；越权尝试（写文件、替人审批、调用未知工具）；中途断开后换 Brain 续跑；零 API key 变体。
- `fixtures/repos/`：临时 git 仓库构造器（TS/Node 优先，可扩展 Python）：简单 bug 已存在测试、空输入 bug、需要新增测试、删除测试的恶意 Worker、越界改动、symlink 逃逸、detached HEAD、CRLF、**无测试仓库（验证 Driver repro → L1）**、大测试套件（验证瘦身）、3 个相互独立任务（收件箱）。
- `fixtures/adversarial/`（Phase 2 起）：作弊 Worker 脚本（改门禁、`.skip`、弱断言、空提交、越界、测试环境特判、伪造输出）。
- **零 API key CI**：核心端到端套件必须在“环境里没有任何模型 API key”时用 fake/replay Brain+Worker 跑通；真实外部 Agent 登录态 smoke 作为可选 job。
- 平台：核心套件 CI 至少在 **WSL2/Linux + 原生 Windows（冒烟）** 跑；路径/PTY/进程差异记 envFingerprint。

### 10.3 必须显式测试的不变量

- `no-evidence-no-verified`：没有 EvidenceBundle 不能进入 verified/合并。
- `no-dirty-host`：验证不在主工作区、不改主 index/refs；hooks 不执行。
- `capability-honesty`：未验证能力不能驱动编排；声明与 fake 事件不一致时 `verified=false`。
- `no-secret-leak`：canary 不进事件/日志/artifact/模型请求（mock 模型请求断言）。
- `approval-fail-closed`：无应答/超时/未知请求一律拒绝并告知模型。
- `idempotent-commands`：重复 `task.dispatch`/`approval.respond`/`attempt.merge`/`inbox.start` 不产生重复副作用。
- `crash-recovery`：杀服务/杀 worker/Brain 进程后无悬挂状态、无重复副作用；可重试 effect 重试，不可确认 effect 退役。
- `outbox-order`：同一 attempt 的 dispatch → collect → verify → merge 顺序不因并发 effect 乱序（按 key/lane 串行）。
- **`zero-api-key-path`（v3）**：没有模型 provider 配置时，外部 Brain/Worker（fake 或登录态）可完成全流程；任何新功能测试需覆盖该模式。
- **`driver-brain-readonly`（v3）**：外部 Brain 会话不能写仓库/账本/证据；越权工具调用被拒并记 `driver.tool_rejected`；Brain 不能调用 `approval.respond`。
- **`human-wait-paused`（v3）**：审批/澄清等待期间 `maxMinutes` 不减少；`humanWaitMs` 增加；恢复后继续计时。
- **`autonomy-hard-limits`（v3）**：三档自治度下硬边界（越界、受保护路径、密钥、push、破坏性命令）均不可通过；`auto_spotcheck` 仍绑定 EvidenceBundle；审批学习建议绝不自动生效。
- **`repro-protected`（v3）**：Worker 修改 repro 文件被检出并按冻结版本重跑；无有效基线红不得标 L1。
- **`inbox-nonblocking`（v3）**：单个条目 `needs_you`/`blocked` 不阻塞后续条目；依赖阻塞正确传播；BatchReport 完整。
- **`batch-budget`（v3）**：达到总预算后停止派发新条目，不超支；`humanWaitMs` 不计入。
- **`full-test-policy`（v3）**：`on-merge` 时合并前全量测试必须执行，失败不合并；子集验证无法绕过。
- Phase 2 追加：`hidden-gate-no-leak`、`gate-probe-required`、`scope-violation-no-merge`。

### 10.4 安全清单（Phase 1 基线）

| 风险 | 措施 |
|---|---|
| 路径穿越 / symlink / junction 逃逸 | 所有路径 `realpath` 后前缀比较在 worktree 内；拒绝 symlink 指向外部；Windows junction 检测；hidden gate overlay 路径校验（Phase 2） |
| 命令注入 | 验证与剧本命令用 argv 数组直接 spawn（不走 shell）；合同命令只引用命名命令；外部输入不拼进命令 |
| 环境/凭证泄露 | 子进程 env 白名单（`envMode`）；不继承控制面变量/API key（外部 Agent 需要的认证按 spike 最小注入）；redactor 扫描事件/日志/artifact |
| 审批绕过 | 工具执行前统一策略；审批无应答 fail-closed；外部 Agent 的权限请求无法由适配器自行批准；Brain 无 `approval.respond` 工具 |
| **外部 Driver Brain 越权** | 只读权限（Claude Code plan/只读 + hooks 拒绝写；Codex 只读 sandbox）；仅编排工具桥可调用；工具参数 Zod 校验；`driver.tool_called` 审计；运行前只读探测；无法保证只读 → 降级 structured-output/禁用为 Brain |
| **编排工具桥被本机其他进程滥用** | MCP/CLI bridge 仅绑定 127.0.0.1/stdio + 随机 token；token 只在 driver 会话 env 中；artifact/命令接口同样鉴权；Origin 校验 |
| **CLI bridge 被 Brain 用于任意 shell** | `yf driver-tool` 只解析白名单命令/参数；不接受任意子命令；driver 会话 PATH 只暴露受控 shim；不把控制面 token 给 Worker |
| 进程泄漏/孤儿进程 | 进程组/Job Object；超时/取消杀整棵树；PTY/进程数量上限与回收；启动时清理上次残留标记；WSL2 为主运行时 |
| Prompt injection | 仓库文件/issue/外部输出标为不可信数据；不自动执行其指令；高危工具仍需审批；Brain 只读且工具桥受校验，降低被仓库内容劫持后的破坏面 |
| 隐藏信息/隐藏测试泄露（Phase 2） | 隐藏门禁只存控制面；不进 worker worktree/env；泄漏扫描测试 |
| 本地服务被其他本机进程/网页访问 | 仅绑定 127.0.0.1；随机 token + Origin 校验；artifact 下载鉴权；CORS 默认关闭 |
| 密钥存储 | 环境变量优先；本地配置文件权限限制；不在 UI/日志回显完整 key；不写进事件 |
| 遥测/隐私 | 默认关闭远程遥测；本地只存必要元数据；artifact 默认 30 天可配；`yf share` 默认脱敏并预览确认；第二意见/教练等外发内容明示 |

### 10.5 性能与资源预算（宽松阈值，防退化）

- 服务启动到可接受命令 < 1.5s（冷）/ < 500ms（热）；
- 事件写入 → WS 推送 P95 < 100ms（本机）；WS 单连接有界队列（默认 1000），慢消费者丢增量并提示重连快照；
- 空闲内存 < 150MB；PTY/子进程空闲回收；并发 Worker 默认上限 2（可配 3）；
- worktree setup 缓存命中时 < 2s；未命中按项目实际安装时间统计；
- 大输出一律截断（单命令默认保留尾部 200KB 到 artifact，上下文只放摘要/尾部 2KB）。

### 10.6 代码与文档纪律

- 每个 package 有 README（职责/边界/如何测试）与关键契约 JSDoc；事件/schema 变更带 migration 说明与兼容测试；
- 决策写 `docs/adr/`（ADR 模板：背景 / 决策 / 备选 / 影响 / 状态）；
- 不把计划、scratch、TODO 文件提交到产品代码目录；
- 提交前 `yf check`（可选：typecheck + lint + 单测）；CI 跑完整套件；
- 规则文件用 `AGENTS.md` / `.yf/rules.md`，但规则不替代运行时安全边界。

---

## 11. 风险登记与开放问题

### 11.1 跨阶段风险登记册

| 风险 | 概率/影响 | 预防/缓解 | 触发信号 | 应对 |
|---|---|---|---|---|
| 范围蔓延，Phase 1 做不完 | 高/高 | 每阶段冻结 scope；新想法进 `docs/ideas.md`；阶段门禁评审；**§8.4 明确砍单顺序** | 周计划连续两周落后；功能清单增加 | 按 §8.4 顺序砍：先 shadow checkpoint（已移出）→ Native 全工具集 → 非核心体验；**死保 Crew Chat、可插拔 Driver Brain（零 API key）、TaskContract、L0/L1、双适配器、收件箱串行、试驾最小版、Evidence** |
| **战略风险：编排层被上游商品化**（Claude Code subagents/后台任务/plan mode；Codex 云任务；上游每版都可能蚕食调度层价值） | **高/高** | 不跟上游比单任务体验；护城河钉死在 **跨厂商中立 + 本地优先隐私 + 证据/交付凭证（Verified PR / Delivery Attestation）+ 批量车队/自治度**；Verified PR 升为 Phase 2 战略必保；保持适配器薄、可快速接入任何 Agent；避免把核心绑死在单一产品特性上 | 上游发布同类编排/托管功能；用户问“为什么不直接用 Claude Code/Codex” | 强化跨厂商对比/凭证/团队信任场景；把新上游能力当 Worker 接入而非竞争；必要时调整定位与路线 |
| Driver Brain 规划质量不够（选错任务/写坏合同/乱派单） | 中/中 | **Driver Brain 可插拔**：默认优先可用外部强模型（Claude Code/Codex）；PlanCard 人工确认；合同模板+示例；Driver Conformance + eval 驱动提示迭代 | 用户频繁改计划；派单后返工率高 | 换更强 Brain（`/driver`）；用外部 Agent 当 Brain；收紧自动派单条件；Native Brain 仅作兜底 |
| **外部 Driver Brain 不配合/越权/无法只读** | 中/高 | Spike S6 先验证；只读权限 + hooks/sandbox；仅编排工具桥；Zod 校验/拒绝事件；`readOnlyRepo` 能力位；不可靠就降级 structured-output 或 Native Brain | Brain 尝试写文件/绕过工具桥；只读 hook 未拦截；工具调用大量失败 | 禁用该 Brain 作为自主编排者；退回 structured-output；修适配器/hook；用户手动选 Brain |
| **零 API key 用户依赖外部 CLI（订阅/限流/版本/登录）** | 中/高 | 不把 Native API key 当必需；外部 Agent 检测/登录态只读探测；错误分类（rate_limit/quota/auth）；降级/切换 Brain/Worker；提示换另一个已装 Agent | 外部 CLI 限流/升级破坏/未登录导致无法开工 | 一键换 Brain/Worker；支持 mock/fake 降级测试；文档提示订阅限制 |
| 外部 CLI 版本变化导致适配器失效 | 高/中 | Spike + fixtures replay + 真实 smoke 定期；版本探测；适配器内部隔离差异；社区注册表（Phase 3） | 契约测试失败；真实失败率升高 | 标能力失效/降级 PTY；快速修适配器；允许用户锁定版本 |
| 外部 CLI 的程序化使用违反 ToS / 需要额外授权 | 低/高 | 只使用用户自己的安装与订阅；不绕过登录/授权；文档提示；发布前法务确认 | 收到条款询问/账号限制 | 改用官方 SDK/API/ACP 入口；支持“仅 API provider”模式 |
| 隔离 HOME 与登录态冲突 | 中/中 | Spike 先验证；最小认证文件注入；配置目录指纹记录；失败退回共享配置 + 明示边界 | 外部 Agent 要求重新登录/鉴权失败 | 改用共享配置目录并在报告注明隔离程度；或让用户登录专用账号 |
| WSL2/Windows 沙箱能力弱，越界/恶意行为挡不住 | 中/高 | **推荐 WSL2 作为执行运行时**（Sandbox 可升级 `native-sandbox`）；原生 Windows 控制面 best-effort；`client-boundary` 诚实声明；路径检查 + 审批 + 进程树；不对“模型测试通过”作安全承诺 | 审计发现绕过；Windows 特有失败 | 明确文档与 UI 警告；企业场景要求容器/WSL2 模式；修策略 |
| 收件箱价值假设不成立（批量并不省时/审批打断太多） | 中/高 | Phase 0 纸面走查 + Phase 1 W5 实测；默认串行、低风险自动允许（review_risky）；审批条目 `needs_you` 不阻塞；BatchReport 清楚列待办 | 批量总时间/人工分钟无改善；用户不回来处理 needs_you | 调整默认剧本/预算/自治度；缩小批量范围；保留单任务与试驾价值 |
| 验证瘦身漏检（子集绿、全量红） | 中/中 | 默认 `fullTestPolicy: on-merge`（合并前全量）；改测试/配置/lockfile/大改动回退全量；映射失败回退全量；L1 repro/隐藏门禁不瘦身；基准集对比子集与全量 | 合并前全量失败次数上升 | 默认改 `always` 或关闭瘦身；修映射策略；记录逃逸率 |
| 外部 Brain 工具桥/收件箱/自治度带来额外复杂度 | 中/中 | Driver Conformance + 不变量测试；收件箱复用以有管线；自治度仅三档 + 硬边界；可独立开关 | 缺陷集中在桥/队列/策略；周计划落后 | 砍非核心增强（§8.4）；保留最小 Driver Brain 与收件箱串行；分阶段交付 |
| 验证质量差（L1 复现写错、测试假绿） | 中/高 | Phase 1 只做 L0/L1（已有测试/明确 repro）+ 人审合并；Phase 2 参考解探针 + 可推导规则 + 隐藏门禁 | 合并后回归、用户打回 | 降级为 needs_review；修门禁；补充测试；回滚能力 |
| L2 门禁准备成本高/太慢 | 中/中 | 只对高风险/外部不可信 Worker 启用 L2/L3；复用已有测试；开销预算；参考解探针快速失败 | 任务耗时 > 基线 1.5× | 默认回到 L0/L1；优化 Test Author 提示/模板；按任务类型配置 |
| 试驾/并行烧钱/抢资源 | 中/中 | 默认关闭；显式命令触发；每 lane 预算上限；并发上限；先绿即停可选 | 费用超预期/本机卡顿 | 限制 lane 数；强制预算询问；排队 |
| 测试 flaky 导致误判 | 中/中 | 默认不重试；flaky → needs_review；记录 envFingerprint；清单标记 | flaky 率上升 | 修测试/隔离；不把 flaky 当 Worker 失败；人工确认 |
| 用户不用 / 觉得不如直接用 Claude Code | 高/高 | **零 API key 冷启动 + 任务收件箱批量价值场景 + 试驾 + 第二意见**；不把单任务流程做得比直接干更慢；基准集验证；Crew Chat 体验 | 首次交付 > 15 分钟；试用后回流低；批量相对手动无优势 | 访谈/录屏定位；简化默认；降低验证开销；强化批量/试驾；必要时调整定位 |
| 费用/耗时超预期 | 中/中 | 计程表、预算护栏、自动降级、prompt cache、缓存 setup；本地模型 | 单任务超预算比例高 | 默认更便宜模型；限制上下文；优化工具输出截断 |
| 安全/隔离漏洞（密钥、越界、接管竞态） | 中/极高 | fail-closed、canary 测试、隔离配置、审计、Phase 4 租约 fencing 属性测试、发布前审计 | 安全用例失败/审计发现 | 阻断发布；回滚；修复+补测试；通知用户 |
| 隐藏门禁/题库泄漏（Phase 2） | 中/高 | 控制面存储、不进 worktree/env、隔离测试、泄漏扫描 | 扫描报警/异常满分 | 作废题/门禁；修隔离；重出题 |
| 教练规则噪声/冲突（Phase 4） | 中/中 | 人工批准、scope 最小、去重/冲突检查、效果统计与退役、top-K | 相关任务返工上升 | 暂停注入；复核/退役；修提取阈值 |
| 依赖上游 MIT 代码/许可 | 低/中 | 只借鉴思想；复用代码保留版权声明；记录出处 | 法务问题 | 替换实现/补充声明 |

### 11.2 开放问题与建议默认

| # | 问题 | 建议默认 | 最晚决定时间 |
|---|---|---|---|
| 1 | Native Runtime 的定位？ | **可选组件**：最小 ModelGateway + 最小 AgentLoop（规划只读工具 + 最小 Worker 工具）；默认不要求配置 API key；外部 Brain/Worker 是 Phase 1 主路径 | Phase 1 启动前 |
| 2 | Claude Code 首选传输：SDK / stream-json / PTY？ | 以 Spike S1（worker）与 S6（driver）结果为准；优先 SDK 或 stream-json，PTY 兜底 | Phase 0 结束 |
| 3 | Codex 首选传输：exec --json / app-server？ | 以 Spike S2/S6 结果为准；app-server 若可用优先（流式/中断/审批完整） | Phase 0 结束 |
| 4 | 隔离配置目录能否保留登录态？ | 以 Spike 为准；尽量用产品提供的配置目录环境变量 + 最小认证注入 | Phase 0 结束 |
| 5 | Phase 1 沙箱做到什么程度？ | **推荐 WSL2 为执行运行时**（可升级 `native-sandbox`）；原生 Windows 控制面/Web best-effort；路径策略 + 审批 + 进程树兜底 | Phase 1 启动前 |
| 6 | Phase 1 默认验证档位？ | `auto`：bugfix → Driver 先尝试最轻 repro，有效红灯则 L1，否则 L0；无命令 → manual（需人确认）；开销超预算自动降级/瘦身 | Phase 1 W4 |
| 7 | 主界面：Web 还是 TUI？ | Web Crew Chat 为主；CLI 行式/命令可用；完整 TUI 不做 | Phase 1 启动前 |
| 8 | 存储：better-sqlite3 还是 node:sqlite？ | Week 1 按 Node 版本/WSL2/Windows 兼容性实测选一个；接口隔离 | Phase 1 W1 |
| 9 | 默认模型/provider 优先级？ | OpenAI 兼容（DeepSeek/Qwen/GLM/Kimi/OpenRouter/Ollama）+ Anthropic；用户可换；**无配置时禁用 Native，不阻塞** | Phase 1 启动前 |
| 10 | 试驾默认开吗？ | 默认关；`/race` 或 `test-drive` 剧本触发；默认 2 lanes、预算均分；**占满并发槽，其他任务排队（UI 明示）**；可选 `raceSlots: 1` | Phase 1 W6 |
| 11 | 是否自动合并到当前分支/push？ | 不自动 push；合并默认到本地集成分支，用户确认后可 ff/merge 到目标分支；`auto_spotcheck` 也只自动合并到本地集成分支 | Phase 1 启动前 |
| 12 | 合并后是否自动清理 worktree/分支？ | 分支保留至少 7 天；worktree 合并后标记可回收（保留 7 天）；不删除未合并分支 | Phase 1 启动前 |
| 13 | 教练/规则是否默认写入仓库？ | 候选默认存本地 `~/.yf/coach/`；用户批准时可选写入项目 `.yf/coach/` 作为代码评审提交；失败即剧本写项目 `.yf/playbooks/` | Phase 4 前 |
| 14 | 多用户/团队共享？ | v1 单用户本地；`.yf/` 配置可提交共享；不做并发多人接管 | Phase 4 前 |
| 15 | 数据保留与隐私默认？ | artifact 30 天可配；账本长期本地；默认无远程遥测；`yf share` 默认脱敏 + 预览 | Phase 1 启动前 |
| 16 | 是否支持 ACP？ | Phase 3 作为可选通用适配器（先 Spike 验证收益）；不阻塞主线 | Phase 3 前 |
| 17 | 是否复用 pi/opencode 的代码？ | 优先包其 MIT 库（如模型调用/agent loop 参考），保留声明；核心事件/权限/验证自研 | Phase 1 W1 |
| 18 | Driver Brain 默认优先级与选择？ | `auto`：按 `[claude-code, codex, native]` 中 detected+ready 的第一个；顶栏/`/driver` 可切；用户可改 `project.yaml`；不宣称“最强”，只按配置/可用性 | Phase 0 S6 后 |
| 19 | 外部 Brain 工具桥：MCP 还是 CLI？ | MCP 优先（Claude Code/Codex 若支持）；CLI bridge 兜底（`yf driver-tool` 白名单）；都不行退 structured-output | Phase 0 S6 结束 |
| 20 | Windows 官方推荐运行时？ | **WSL2（主）**；原生 Windows 控制面/Web best-effort；CI WSL2 全套 + 原生 Windows 冒烟 | Phase 0 S7 结束 |
| 21 | shadow checkpoint 什么时候做？ | Phase 1 不做；Phase 4 接管/交还前实现（§4.8 设计存档）；Phase 1 证据只用 git 分支 + diff + 账本 | 已决定（v3） |
| 22 | 收件箱默认并发与审批策略？ | 默认 `concurrency: 1`（串行）；hints 不重叠且明确可并行时才允许 2；审批条目 `needs_you` 跳过继续；默认自治度 `review_risky` | Phase 1 W5 |
| 23 | 自治度默认档位/自动合并边界？ | 默认 `review_risky`；`auto_spotcheck` 只自动合并到**本地集成分支**、抽样 10% 人工复核、硬边界不放开；审批学习建议 N=5 连续批准才提 | Phase 1 W6 |
| 24 | 验证瘦身默认开吗？ | 开启（`strategy: auto`）；`fullTestPolicy: on-merge`（默认，合并前全量）；改动测试/配置/大面/映射失败回退全量；可配 `always/off` | Phase 1 W6 |
| 25 | 报价校准系数怎么维护？ | `biasFactor(agent, taskType) = EMA(actualEstimateRatio)`；样本 <3 取 1.0 并标低置信；只影响路由排序，不影响用户可见预估区间（区间可显示校准后值） | Phase 3 前 |

---

## 12. 配置示例

### 12.1 `.yf/project.yaml`（项目级，可提交共享）

```yaml
version: 1
project:
  name: api-service
  languages: [typescript]
setup:
  command: [pnpm, install, --frozen-lockfile]
  cache: pnpm
  timeoutMs: 300000
commands:
  test:
    argv: [pnpm, test]
    parser: vitest
    timeoutMs: 300000
  lint:
    argv: [pnpm, lint]
    timeoutMs: 120000
  typecheck:
    argv: [pnpm, typecheck]
    timeoutMs: 180000
  build:
    argv: [pnpm, build]
    timeoutMs: 300000
verification:
  defaultLevel: auto            # auto：bugfix 先用 Driver repro 尝试 L1，否则 L0
  requireScopeCheck: true
  repro:
    auto: true                  # bugfix 规划阶段由 Driver 写最轻 repro（≤1 次模型调用）
    maxModelCalls: 1
    protected: true             # repro 文件 hash 冻结，Worker 不可改
  testSlimming:                 # diff → 受影响测试（§6.11）
    enabled: true
    strategy: auto              # auto | related | off
    fullTestPolicy: on-merge    # on-merge（默认，合并前全量）| always
  protectedPaths:
    - pnpm-lock.yaml
    - package.json
    - .github/workflows/**
    - tests/fixtures/**
  riskPaths:                    # 高风险路径：合并前需人工确认；Phase 2 起升级验证
    - src/auth/**
    - src/payments/**
    - prisma/migrations/**
  suspiciousTestPatterns: [".skip", ".only", "xit(", "xdescribe("]
driver:                         # Driver Brain 可插拔（§4.9.1）
  brain: auto                   # auto | native | claude-code | codex
  priority: [claude-code, codex, native]   # 按 detected+ready 过滤；零 API key 时选外部 Agent
  bridge: auto                  # auto | mcp | cli | structured-output
autonomy:                       # 自治度旋钮（§4.11 / §6.9）
  level: review_risky           # review_all | review_risky | auto_spotcheck
  spotCheckRate: 0.1
  approvalLearning: { enabled: true, threshold: 5, cooldownDays: 7 }
inbox:                          # 任务收件箱（§6.8）
  defaultConcurrency: 1
  maxConcurrency: 2             # 仅在 pathsHint 不重叠时允许 2
  defaultBudgetMinutes: 60
  needsYouPolicy: skip_continue
secondOpinion:                  # ResultCard 第二意见（非证据）
  enabled: true
  brain: auto                   # 优先与 Worker 不同供应商的可用 Brain/模型
  maxTokens: 600
git:
  baseBranch: main
  merge: local-branch           # local-branch | manual
  push: false
budget:
  defaultMaxMinutes: 30
  defaultMaxCostUsd: 2.0
agents:
  preferred: [claude-code, codex]
  fallback: native              # 可选；未配置 API key 时自动禁用
  maxParallel: 2
```

### 12.2 `.yf/policy.yaml`（审批与安全策略）

```yaml
version: 1
approvals:
  shell:
    allow:
      - "pnpm test*"
      - "pnpm lint*"
      - "pnpm typecheck*"
      - "git status*"
      - "git diff*"
      - "git log*"
    ask: ["*"]
    deny:
      - "git push*"
      - "rm -rf *"
      - "curl * | sh"
      - "npm publish*"
  fileWrite:
    allowedPathsOnly: true
    askOnProtected: true
  network:
    default: ask                 # off | allowlist | ask
  noAnswer: deny                 # fail-closed
  remember: task                 # allow-once | task | session
redaction:
  secrets: true
  patterns: ["API_KEY", "TOKEN", "SECRET", "PASSWORD"]
```

### 12.3 `.yf/playbooks/bugfix-convoy.yaml`

```yaml
version: 1
id: bugfix-convoy
description: 修复有明确复现的 bug，产出可验证 diff
when:
  taskTypes: [bugfix]
team:
  driver: { brain: auto, priority: [claude-code, codex, native] }   # 谁的模型强就用谁；零 API key 也能选外部 Agent
  workers:
    - role: fixer
      candidates: [claude-code, codex, native]
      strategy: first-healthy
      maxAttempts: 2
verification:
  level: auto
  commands: [test, lint]
  requireScopeCheck: true
  maxRework: 2
budget:
  maxMinutes: 30
  maxCostUsd: 2.0
git:
  merge: local-branch
  push: false
report:
  required: [summary, changedFiles, diff, commands, tests, risks]
```

### 12.4 `.yf/roster.yaml`（Phase 3 起）

```yaml
version: 1
agents:
  - id: claude-code-1.x-sonnet
    adapter: claude-code
    agentVersion: "1.x.y"
    model: "claude-..."
    transport: stream-json
    status: certified
    roles: [fixer, reviewer]
    roleScores: { bugfix: 0.86, feature: 0.74, refactor: 0.80 }
    enforcementBoundary: client-boundary
    cardRef: cards/cc-1.x-sonnet-<hash>.json
  - id: codex-0.x
    adapter: codex
    status: fit
    roles: [fixer]
    roleScores: { bugfix: 0.62, feature: 0.60 }
```

### 12.5 `~/.yf/config.yaml`（用户级）

```yaml
version: 1
server:
  host: 127.0.0.1
  port: 4317
runtime:
  platform: auto                # auto：Windows 上优先 WSL2 提示；见 ADR
driver:
  brain: auto                   # 全局默认；项目可覆盖
  bridge: auto
providers:                      # 可选：不配置任何 provider 时 Native Runtime 禁用，外部 Brain/Worker 仍可用
  deepseek:
    kind: openai-compatible
    baseUrl: https://api.deepseek.com/v1
    apiKeyEnv: DEEPSEEK_API_KEY
    models: { planner: deepseek-chat, worker: deepseek-chat, summarizer: deepseek-chat }
  anthropic:
    kind: anthropic
    apiKeyEnv: ANTHROPIC_API_KEY
models:
  default: deepseek/deepseek-chat
  planner: deepseek/deepseek-chat
  driverChat: deepseek/deepseek-chat
  worker: deepseek/deepseek-chat
  secondOpinion: auto           # auto：选与 Worker 不同供应商的已配置模型/Brain
autonomy:
  defaultLevel: review_risky
telemetry: false
artifactsRetentionDays: 30
```

### 12.6 `.yf/playbooks/inbox-batch.yaml`（v3 新增）

```yaml
version: 1
id: inbox-batch
description: 批量执行收件箱里的独立任务，设总预算后离开，返回 BatchReport
when:
  taskTypes: []                 # 由 Inbox 条目各自决定
team:
  driver: { brain: auto, priority: [claude-code, codex, native] }
  workers:
    - role: fixer
      candidates: [claude-code, codex, native]
      strategy: first-healthy
      maxAttempts: 2
verification:
  level: auto
  commands: [test, lint]
  requireScopeCheck: true
  maxRework: 2
  fullTestPolicy: on-merge
batch:
  concurrency: 1
  maxConcurrency: 2
  budget: { maxMinutes: 60, maxCostUsd: 5.0 }
  needsYouPolicy: skip_continue
  report: [verified, blocked, needs_you, failed]
git:
  merge: batch-integration      # 合并到 batch 集成分支；用户确认后再入目标分支
  push: false
report:
  required: [summary, changedFiles, diff, commands, tests, risks]
```

### 12.7 `.yf/coach/rules.yaml`（Phase 4 示意）

```yaml
version: 1
rules:
  - id: rule-idem-20261227
    scope: { project: api-service, tags: [db, migration] }
    text: "数据库写入必须使用幂等键；迁移脚本必须包含回滚说明。"
    source: coach
    status: active                # candidate | active | retired
    evidence: ["takeover:tk_123", "ledger:run-42/event-88"]
    createdBy: user:9527
    createdAt: "2026-12-27T00:00:00Z"
    expiresAt: null
    stats: { injected: 0, accepted: 0, rejected: 0 }
```

---

## 附录 A：源码研读索引（后续实现时回查）

| 主题 | 仓库 | 关键文件/路径 | 借鉴点 |
|---|---|---|---|
| Agent 循环/工具钩子 | pi | `packages/agent/src/agent-loop.ts`, `packages/agent/src/types.ts` | turn/tool 边界、before/after tool call、steering/follow-up、取消 |
| 会话树/压缩/分支 | pi | `packages/coding-agent/docs/session-format.md`, `.../core/session-manager.ts`, `.../docs/compaction.md` | 追加式 JSONL、可分支、压缩不删历史 |
| RPC/扩展/评测 | pi | `docs/rpc.md`, `.../modes/rpc/rpc-types.ts`, `docs/extensions.md`, `packages/evals/README.md`, `packages/durable/README.md` | JSONL RPC 参考、Conformance 思路、隔离重复评测、durable 任务图 |
| 插件/日志投影/接缝 | DSH | `docs/architecture.md`, `docs/capability-seams.md`, `packages/interaction/user-approval/src/index.ts`, `packages/sandbox/sandbox-policy/README.md` | model-visible=logged、投影、fail-closed 审批、sandbox policy 进上下文 |
| 外部 subagent/ACP/Team | DSH | `packages/subagent/subagent/src/types.ts`, `subagent-acp/README.md`, `subagent-claude-code/README.md`, `subagent-codex/README.md`, `packages/team/agent-team/src/task-board.ts`, `packages/deliverables/workspace-changes/README.md` | Provider 抽象与安全诊断、外部 Agent 只回最终答案、任务板 DAG/CAS、每 turn 快照 |
| Plan/Goal/approval | DSH | `packages/plan/plan-mode/src/index.ts`, `packages/goal/goal/README.md`, `goal-round-driver/src/index.ts` | plan 审阅事件化、goal 持久化、审批会话策略 |
| 会话/工具/权限 | opencode | `specs/v2/session.md`, `specs/v2/tools.md`, `packages/core/src/permission/policy.ts`, `packages/plugin/src/effect/{session,tool,permission}.ts` | inbox 先落盘、工具 output/content/metadata、权限 override+fallback、hooks/transform |
| 子 Agent/Goal | opencode | `packages/core/src/tool/plugin/subagent.ts`, `session/subagent-job.ts`, `packages/core/src/plugin/goal.ts`, `goal/judge.txt` | 后台子 Agent、Job 恢复、完成消息、LLM 评审只作补充 |
| 会话回退/ACP | opencode | `packages/core/src/session/revert.ts`, `packages/cli/src/acp/agent.ts`, `packages/cli/src/acp/capabilities.ts` | 消息边界文件回退、ACP 协议支持清单 |
| 事件/Provider 契约 | T3 | `docs/internals/01_architecture.md`, `03_providers.md`, `09_connection-runtime.md`, `packages/provider-core/src/server/ProviderAdapter.ts`, `provider-*/src/server/capabilities.ts` | orchestrator/event/outbox、能力声明域、权限不模拟、重放测试、客户端连接一致性 |
| Checkpoint/委派 | T3 | `apps/server/src/checkpointing/*`, `orchestration-v2/CheckpointRestoreSafety.ts`, `docs/user/{permission-modes,subagents,portable-handoffs}.md`, `packages/contracts/src/orchestratorMcp.ts` | hidden ref checkpoint、restore isolation、delegate_task 输入/结果、有预算交接 |
| 测试契约 | T3 | `packages/provider-testing/src/adapterContract.ts`, `adapterHarness.ts`, `docs/internals/adding-a-provider.md` | Conformance 场景、fake/replay harness、符号链接坑 |
| Lead/汇报 | Alma | `docs/lead.md`, `electron/lead/skill.ts`, `electron/lead/lead.ts`, `electron/lead/hook.ts` | 引用而非复制、check-don't-trust、PreToolUse gate |
| 战绩/题库/名册 | Alma | `docs/legion.md`, `electron/legion/core.ts`, `battle.ts`, `legion.ts` | 战绩/lessons/perks、formation、objectives、debrief 重跑测试 |
| PTY/会话解析/回退 | Alma | `electron/herdr/{transcript,rewind,checkpoints,prompt,submit,permission-mode,installed-agents}.ts`, `server-go/internal/herdr/{choice,ptyroom,permission_mode}.go` | 跨 Agent 会话解析、提示解析、粘贴确认、shadow checkpoint/rewind、权限模式映射 |
| 客户端状态对账 | Alma | `CLAUDE.md`（thread ledger 规则）、`shared/lib/threadStateLedger.ts` | 实时快照合并/tombstone、多端一致性 |
| Claude Code / Codex | 本机安装版本 | `claude --help`、`claude -p --help`、`codex --help`、`codex exec --help`、SDK/app-server 文档 | 以 Phase 0 Spike 实测为准，不依赖未验证的第三方总结 |

## 附录 B：术语表

| 术语 | 含义 |
|---|---|
| Convoy | 自有 Driver 调度一个或多个异构 Worker 完成任务的工作模式 |
| Crew Chat | 以聊天 + 卡片为载体的主交互界面；Driver 与 Worker 在会话内汇报、审批、交付 |
| Driver（驾驶员）**（v3：角色，不是引擎）** | 编排角色：理解目标、拆合同、派单、验收、汇报；必要时自己下场（弹性驾驶）；具体由可插拔 Driver Brain 执行 |
| **Driver Brain（v3）** | Driver 的“大脑”实现：`native`（Native Runtime，需 API key/本地模型）、`claude-code`、`codex`（外部 headless，订阅即可，零 API key 可开机）；只通过编排工具桥（MCP/CLI）操作，只读仓库，不直接改文件/账本/证据 |
| **编排工具桥（Driver Tool Bridge，v3）** | 暴露给 Brain 的受控工具集（repo_read/grep/glob、plan_submit、contract_propose、task_dispatch、evidence_read、ask_user、merge_propose 等）；MCP 优先、CLI bridge 兜底、structured-output 降级；核心校验/审计 |
| 弹性驾驶（Elastic Piloting） | 默认 Driver 派单；小任务/Worker 不可用/卡住/冲突时 Driver 自己编码或接管；零 API key 时通过“同一外部适配器新开写权限 Worker 会话”实现 |
| **任务收件箱 / 批量车队（Task Inbox / Batch Convoy，v3）** | Phase 1 主推价值场景：把多个独立任务攒进 Inbox，设总预算后离开，车队顺序/有限并行执行，返回 `BatchReport`（verified / blocked / needs_you / failed） |
| **自治度旋钮（Autonomy Dial，v3）** | 用户可见的项目级信任档位：`review_all` / `review_risky`（默认）/ `auto_spotcheck`；硬边界不可关闭；含审批学习建议 |
| **审批学习（v3）** | 同一低风险命令连续批准 N 次后建议加入白名单（需确认、可撤销、永不静默生效） |
| **第二意见（Second Opinion，v3）** | ResultCard 一键让不同供应商的便宜模型/外部 Agent 对 diff 做对抗评审；只作参考，`evidenceEligible=false`，不计入 verified |
| **验证瘦身（v3）** | diff → 受影响测试子集；默认 `fullTestPolicy: on-merge`（合并前全量）；repro/隐藏门禁不瘦身 |
| TaskContract | 派单合同：目标、范围、验证、约束、预算、报告要求；冻结后不可原地改；纯信息澄清走 `contract.amended`（不升版） |
| Attempt | 某 Worker 对合同的一次尝试（试驾时为 lane） |
| DeliverableEnvelope | Worker 交付：提交、改动文件、自述、引用；自述不作为证据 |
| Verification Ladder | 验证阶梯 L0–L3（已有验证 / 复现红灯 / 独立隐藏门禁 / 多模型高保证） |
| Independence Tier | 独立性等级：deterministic / T0 同模型新上下文 / T1 同供应商异模型 / T2 异供应商 / T3 人工 |
| EvidenceBundle | 某 Attempt 的证据包（合同摘要、base/head、diff、验证命令结果、范围检查、独立性 tier、费用/耗时） |
| DeliveryAttestation | 交付凭证（Phase 2）：可从 EvidenceBundle 校验的机器可读报告，可签名，可贴 PR |
| Race / Test Drive | 同一合同并行派给多个 Agent，并排比较证据/成本后由人（或授权 Driver）选择 |
| Playbook（剧本） | 可版本化的车队配置：触发条件、Driver/Worker 候选、验证、预算、合并策略 |
| Fit Check | Phase 3 的轻量体检：probe + conformance + 安全探针 + 可选轻校准，产出 FitReport/能力卡 |
| CapabilityCard | Phase 3 起：某 Agent 版本/模型/环境的能力声明（declared vs verified）+ 实测实绩 + 安全 flags + 到期 |
| Failure → Eval | 把失败/打回/接管蒸馏成本地回归考题，每周车队体检并反馈路由 |
| **失败即剧本（Failure-as-Playbook，v3）** | Phase 3：同类任务连续 N 次（默认 3）成功且被接受后，Driver 提议 Playbook YAML diff，经人确认写入 `.yf/playbooks/`（可回滚、防过拟合） |
| **报价校准路由（Quote Calibration，v3）** | Phase 3：按 `(agent, taskType)` 维护 `actual/estimate` 偏差系数 EMA，路由比较时用校准后的成本/时间；小样本回退 1.0 |
| **Merge-of-Best（合流模式，v3 研究）** | Phase 3+ 研究原型：试驾后由 Verifier/人提议跨 lane 合成补丁（hunk 级溯源），作为新 Attempt 全量重验；不进 Phase 1/2 承诺 |
| ControlLease | Phase 4：WorkerSession 的控制租约（owner/phase/epoch/holder），fencing 的权威来源 |
| Quiesce | 接管时先切租约、再让当前 turn/进程收口到可人工操作状态 |
| TakeoverSummary | Phase 4：交还时生成、经人确认的交接摘要（事实 + 叙述 + gateImpact + doNotUndo） |
| CoachCandidate | Phase 4：从接管/返工中提取的待批准规则/门禁/技能/路由候选 |
| Shadow checkpoint | 不触碰用户仓库 index/refs 的文件树快照（独立对象库 + alternates + shadow index）；**Phase 1 不做，Phase 4 接管/交还时使用** |
| Artifact | 内容寻址附件（`artifact://sha256/...`） |
| Outbox effect | 与事件同事务落库、由 EffectWorker 异步执行的外部 I/O 意图 |
| enforced boundary | `native-sandbox`（OS/容器/WSL 强制）/ `client-boundary`（路径+审批+进程约束）/ `none`，能力卡诚实声明 |
| **known / estimated / unknown** | 费用/用量可信状态：known=provider/CLI 返回精确 usage；estimated=估算区间；unknown=外部 Agent 未暴露；不可混为一谈 |

## 附录 C：v1 路线与 13 项创新的处置

### C.1 里程碑映射

| v1 | v2 去向 |
|---|---|
| M0 平台底座（4–6 人周） | 拆入 Phase 1（仅保留事件账本/outbox/artifact/worktree/原生最小内核/适配器 SDK 骨架）+ Phase 0 Spikes |
| M1 红灯先行 v1（5–6 人周） | Phase 2（L2/L3 红门禁）+ Phase 1 的 L0/L1 轻量验证 |
| M2 入职考试与适配器工厂（6–8 人周） | Phase 3 的 Fit Check + 瘦身能力卡 + 社区注册表 + 失败即考题；自动生成适配器代码不做 |
| M3 可接管驾驶 + 教练（6–8 人周） | Phase 4（接管 + 教练 + CI 值班 + shadow checkpoint 恢复）；Phase 1 不实现 shadow checkpoint |
| M4 加固与扩展 | 贯穿各 Phase 的测试/指标/文档；远程节点与更多适配器仍属后续 |

### C.2 13 项“第二层创新”处置

| # | 创新 | 处置 | 去向 |
|---|---|---|---|
| ① | 红灯先行（Red-First Gate） | 改造保留：分级 L0–L3 + 可推导规则 + 参考解探针 | Phase 2（L2/L3）；Phase 1 仅 L0/L1 |
| ② | 契约先行并行（Contract-First Fan-out） | 保留，Phase 1 先合同/最小 fan-out | Phase 1 合同；Phase 2+ 并行契约冻结 |
| ③ | 方案竞标 + 双轨赛马 | 简化为人工选择的“试驾模式（Race）”；不做自动竞标 | Phase 1 最小试驾；Phase 3 结果回流路由 |
| ④ | 变更影响域重算 + 活计划图 | 后置；Phase 1 计划画布只读 + 简单重排 | Phase 3+ / 研究 |
| ⑤ | 代码租约 + 语义冲突预测 | 不做进主线承诺；作研究/远期 | Backlog（Phase 3 后 LSP 数据成熟再议） |
| ⑥ | Agent 入职考试 + 自动适配器工厂 | 拆解：Fit Check + 安全探针 + 轻校准 + 社区声明式 profile；自动生成代码不做 | Phase 3 |
| ⑦ | 可审计的项目记忆 | 后置；先用账本 + 项目规则/教练文件 | Phase 4 教练 rules 的延伸 |
| ⑧ | 失败变资产：反例评测集 | 保留，轻量化为“失败即考题 + 每周车队体检” | Phase 3 |
| ⑨ | 车队即代码 + 事件驱动值班 | 剧本先行（Phase 1）；CI 值班/IM 触发后置 | Phase 1 剧本；Phase 4 CI 车队 |
| ⑩ | 环境感知调度 | 后置；能力卡留环境标签字段 | Phase 4+ |
| ⑪ | 可接管驾驶 + 教练模式 | 保留，放 Phase 4；Phase 1 只做只读终端观察（无 shadow checkpoint、无租约） | Phase 4 |
| ⑫ | 意图映射 Diff + 越界检测 | 提前：越界检测 Phase 1（告警）；意图映射 Phase 2 | Phase 1 范围检查；Phase 2 IntentMap |
| ⑬ | 最小权限任务令牌 + 污点隔离 | 基线做密钥/审批/范围；完整令牌/污点后置（企业向） | Phase 4+/Backlog |

### C.3 v2 新增、v1 没有的

- **Crew Chat** 主交互与卡片协议（Phase 1）
- **`yf init` 仓库就绪度体检与 Playbooks**（Phase 1）
- **试驾模式（Race）** 与并排 CompareCard（Phase 1）
- **Verified PR / Delivery Attestation**（Phase 2，战略必保）
- **Fit Check / 瘦身能力卡 / 适配器社区注册表**（Phase 3）
- **失败即考题 + 每周车队体检**（Phase 3）
- **Previews / 浏览器证据、Replay 分享、中国模型/IM 优先**（Phase 2–4 穿插）

### C.4 v3 新增（吸收评审）

- **可插拔 Driver Brain**：Native / Claude Code / Codex 都能当 Brain；编排工具桥（MCP/CLI/structured-output）；**零 API key 冷启动**；Brain 切换；Driver Conformance；Native Runtime 降为可选组件（Phase 1）。
- **任务收件箱 / 批量车队（Task Inbox / Batch Convoy）**：`yf todo add`、Batch 串行/有限并行、总预算、`needs_you` 不阻塞、`BatchReport`（Phase 1 主推价值场景）。
- **自治度旋钮 + 审批学习**：三档 + 硬边界 + 建议卡（Phase 1 基础版）。
- **ResultCard 第二意见**：不同供应商便宜模型/外部 Brain 对抗评审（参考、非证据、`evidenceEligible=false`）（Phase 1）。
- **hunk 级人工反馈**：`review.hunk_feedback` 入账本，喂 Phase 2 IntentMap / Phase 3 路由 / Phase 4 教练（Phase 1）。
- **验证瘦身**：diff → 受影响测试 + `fullTestPolicy: on-merge`（Phase 1；Phase 2 不适用于隐藏门禁）。
- **Driver 规划阶段写最轻 repro**：无测试仓库也能走 L1（Phase 1）；repro 文件冻结受保护。
- **砍单顺序与范围调整**：shadow checkpoint 移到 Phase 4；Native Worker 最小工具集；Windows 推荐 WSL2；审批等待暂停预算计时；计程表诚实标 known/estimated/unknown；`contract.amended` 轻量澄清。
- **战略风险与必保项**：上游商品化写入风险册；Verified PR/Delivery Attestation 升为 Phase 2 战略必保。
- **Phase 3 创新储备落地设计**：失败即剧本、报价校准路由、Merge-of-Best 研究原型。

## 附录 D：Phase 1 验收测试清单（DoD，v3）

- [ ] `yf init` 在 2 个不同技术栈仓库生成可用的 `project.yaml`（命令可执行、保护路径合理、driver 段正确）
- [ ] **零 API key 路径**：仅检测到已登录的 Claude Code 或 Codex（或 fake Brain）且未配置任何模型 provider 时，完成 Crew Chat → PlanCard → TaskContract → 派单 → 验证 → ResultCard → 合并全流程
- [ ] **Driver Brain 可插拔**：`claude-code` / `codex` driver 模式（只读 + 编排工具桥）至少一个真实通过 + replay/fake 全覆盖；NativeBrain（配置 API key）通过；`/driver` 切换后以 Run 摘要续跑；Brain 写文件/替人审批被拒（`driver.tool_rejected`）
- [ ] **编排工具桥**：MCP 服务 + CLI bridge 至少各有一条路线可用；仅本地 token 鉴权；工具参数校验
- [ ] Native Runtime（可选）：最小 ModelGateway + 只读规划工具 + 最小 Worker 工具集；未配置 provider 时干净禁用不阻塞
- [ ] `claude-code` / `codex` worker 适配器：detect/probe、单轮/多轮、流式事件、中断收口、关闭清理、replay fixture 通过；真实 smoke（可选）通过
- [ ] worktree 管理：并行 2 个 attempt 互不污染；主仓库 index/refs 不变；setup 缓存命中；**无 shadow checkpoint 也能完整交付**
- [ ] Verification v0：L0 命令执行/解析/范围检查；**Driver 写最轻 repro → 基线红→提交绿（无测试仓库也能 L1）**；repro 篡改被检出；flaky 标记；EvidenceBundle 生成与校验；验证瘦身 + 合并前全量
- [ ] Crew Chat：审批卡 allow/deny/超时（fail-closed，**等待暂停计时**）；ResultCard 查看 diff + hunk 反馈 + 第二意见；打回重做带证据；合并到本地集成分支；断线重连事件游标；顶栏显示 Driver Brain/自治度
- [ ] **任务收件箱**：3 个独立任务批量（设总预算）→ 串行执行 + 并发/重叠规则 + `needs_you` 跳过不阻塞 + BatchReport（verified/blocked/needs_you 分组、待审批链接）；预算耗尽停止不超支；blocked 可重新排队
- [ ] **自治度**：三档切换 + 硬边界不可绕过（属性测试）；审批学习建议在连续批准 N 次后出现、需确认、可撤销、不自动生效；`auto_spotcheck` 仍绑定 EvidenceBundle 且只合并本地集成分支
- [ ] 试驾：2 lane 并行 → CompareCard → 选择合并 → 事件完整；并发槽占满时其他任务排队且 UI 明示
- [ ] 恢复：杀服务/杀 Worker/Brain 进程后重启，无重复副作用；未完成 effect 正确处理；Driver 断线可换 Brain 续跑
- [ ] 计程表：墙钟/活跃/人审等待/验证开销占比/人审分钟/返工次数/费用 known|estimated|unknown 显示正确；超预算暂停询问
- [ ] 安全：canary 不进事件/日志/artifact/模型请求；路径穿越/symlink 测试；进程树清理无残留；外部 Brain 只读约束测试；编排桥鉴权测试
- [ ] 基准：10 个单任务 + 1 个 ≥3 任务批量对比 Claude Code 单干/逐个手动，产出结果页（成功、时间、人工分钟、费用、返工、验证开销）
- [ ] 文档：README、`.yf/project.yaml`/policy/playbook 参考、ADR（S1–S7 结论）、Phase 2 计划

> 本文档为 v3 规划基线；任何偏离（尤其是不变量、隔离规则、权限边界、阶段范围、零 API key 路径）必须先写 ADR 并经评审，不静默修改。
