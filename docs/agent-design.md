# YFcode 设计总览：能自己写代码的原生 Agent，也能当车队驾驶员

> 本文是定位与架构总览（v4，2026-12-29）。**实施细节、协议、范围与路线一律以 [v4-plan.md](v4-plan.md) 为准**；逐日任务见 [skeleton-tasks.md](skeleton-tasks.md)。历史版本与源码考据归档在 `docs/reference/`。

## 1. 一句话定位

**YFcode 是一个本地优先、模型无关的原生编码 Agent + Agent 车队工作台：一个引擎、两个座位（Driver / Worker）；驾驶员只读并负责规划、派单、验收，且可以被任意模型"换脑"接管；Worker 在隔离 worktree 干活；交付必须带着可复核的证据回来。**

关键词：**角色纯粹、可换脑续驾、证据门禁、异构 Worker**。

## 2. 用户要的两件事，v4 怎么回答

| 用户诉求 | v4 的答案 |
|---|---|
| 自带的 Agent，可以接其他大模型、可以编码 | **Native Runtime 是主角**：自研薄 AgentLoop + `ModelGateway`（先 OpenAI 兼容，默认 OpenCode Go 的 `deepseek-v4.1-flash`）。`yf solo` 直接在当前仓库以 Worker 座位编码；`yf run` 以 Driver 座位规划，必要时同模型另开 Worker 座位下场。 |
| 像 T3 Code / Orca 一样用其他 Agent 共同完成任务 | **Convoy 模式**：Driver 冻结 `TaskContract` 后派给外部 Worker（骨架先接 Codex，`codex exec --json`）或原生 Worker，各自在独立 worktree 执行；Driver 读证据验收，用户在终端决定合并/打回。 |
| 像 Alma 一样"自己的 Agent 只当总规划，干活交给其他 Agent" | 保留 Alma 最有价值的属性并做得更硬：**Driver 座位在代码层面没有写文件/执行命令的工具**，不是靠提示词自律（Alma 只有自家聊天窗口内做到代码强制，跨 Agent 靠 hook 且 fail-open）。"弹性"体现在**模式切换**：驾驶员可以派别人，也可以让同一引擎换个 Worker 座位自己干，但不会以 Driver 身份改你的文件。 |
| 自己的创新与特色 | **可换脑续驾 + 驾驶员不碰代码**：目标、计划、合同、证据引用、未决问题构成持久、模型无关的"飞行状态（FlightState）"，任意已配置的模型都能在同一趟任务上接手继续驾驶；配合证据门禁，做到"计划不随模型走，交付带证据"。 |

## 3. 两种模式、一个引擎

- **Solo**：`yf solo` —— 原生 Worker 在当前仓库就地编码，逐工具审批（仓库内读写顺手、shell 命令逐条确认、危险动作永远确认），结束给 diff。体验对标 Claude Code / Codex。
- **Convoy**：`yf run` —— Driver 只读看仓库 → `plan_submit` 出计划与合同草案 → 用户确认冻结合同 → `task_dispatch` 派给 Worker（worktree 隔离）→ 验证器 L0 跑冻结命令 + 范围检查 → `EvidenceBundle` 与 ResultCard → 用户合并/打回/放弃。
- 两个座位、一个引擎：同一套 AgentLoop、工具执行管线、审批、事件与会话落盘；区别只在于注册给模型的工具集和执行器的写入范围。

## 4. 总体架构（骨架）

```text
CLI (yf init / solo / run / resume / runs)
        │
Orchestrator：Run/FlightState · Plan/TaskContract · Dispatch · Verifier v0 · Integrator
        │
┌───────┴────────┐
│ Engine         │  AgentLoop + ModelGateway + ToolPolicy
│  driver 座位    │  只读仓库工具 + 编排工具（无任何写/执行工具）
│  worker 座位    │  读写文件 + bash
└───────┬────────┘
        │  外部 Worker：Codex Adapter（codex exec --json，worktree）
Core：SQLite 事件+投影 · JSONL 会话 · Artifact（内容寻址）
```

**骨架不做**：Web 界面、MCP/CLI 工具桥、外部 Agent 当 Brain、任务收件箱、试驾、自治度旋钮、第二意见、验证瘦身、L1/L2 红灯门禁、Codex app-server、Claude Code 适配器、PTY、shadow checkpoint、接管/教练、远程/CI/IM。完整清单见 [v4-plan.md §18](v4-plan.md)。

## 5. 从参考产品借什么、不借什么

| 产品 | 借用的核心机制 | 落点 |
|---|---|---|
| pi | 小而稳的循环与拦截点（before/after tool call、steer/follow-up、cancel）；树状 JSONL 会话；压缩只改投影 | Engine / 会话 |
| DeepSeek Harness | 模型可见即可从日志重建；能力接缝；外部 subagent 只回最终答案；审批 fail-closed | 会话/工具管线 |
| opencode | prompt 先落盘再调度；工具结果 output/content/metadata 三分；权限 override+fallback；后台 sub-agent job | 会话、工具策略（后台 job 后续） |
| T3 Code | Orchestrator 只决策、事务写事件+投影；能力声明诚实、不模拟权限；adapterContract + fixtures 重放 | 事件内核（骨架最小集）、Codex 适配器测试 |
| Alma | 工具层强制角色（而不是提示词）；报告写"跑了什么、看到了什么"；名册/战绩/checkpoint（后置） | Driver 只读、证据文化 |
| Codex / Claude Code | headless 结构化协议、sandbox/approval、AGENTS.md、skills、hooks；也意味着上游随时会蚕食通用编排 → 护城河放在跨厂商中立 + 可换脑飞行状态 + 证据交付 | Codex Worker、后续适配器 |
| WorkBuddy 类 | 低门槛、结果在对话里以卡片交付（未做源码研读，仅体验参考） | CLI 卡片表达 |

不借：PTY 屏幕解析当主通道；把主 Agent 锁死为"永远不碰代码"；把所有 worker 聊天灌回主上下文；无隔离共享 checkout；LLM 自评当验证；未经实测就承诺能力。

## 6. 骨架完成标准

1. `yf solo "小改动"`：原生 agent 就地改文件、逐工具审批、给出 diff。
2. `yf run "修某个测试"`：原生 Driver 只读看仓库 → Plan + TaskContract → 确认 → 派给 Codex Worker 或原生 Worker（worktree）→ 跑验证命令 + 范围检查 → 证据结果卡 → 合并或打回。
3. 换脑：`yf resume <runId> --model <另一模型>` 继续驾驶，状态不丢，账本有 `brain.switched`。
4. Driver 试写文件被代码拒绝并留事件。

## 7. 骨架之后（储备，不预先承诺）

预授权权限信封 + 任务收件箱/批量 → 红灯先行 L1/L2 与隐藏门禁 + 交付凭证 → 试驾、可分支决定账本、能力卡与路由、失败即考题/剧本、Claude Code/ACP、Codex app-server、外部 Brain → Web 驾驶舱 → 接管/教练/shadow checkpoint/IM/CI。详见 [v4-plan.md §19](v4-plan.md)；旧版 13 项创新的设计存档见 `docs/reference/v3-three-innovations-plan.md`。

## 8. 文档地图

| 文档 | 作用 |
|---|---|
| [v4-plan.md](v4-plan.md) | **唯一开发基线**：决策、协议、架构、工具、审批、验证、CLI、配置、测试、路线 |
| [skeleton-tasks.md](skeleton-tasks.md) | 2–3 周骨架逐日任务、验收与砍单顺序 |
| [adr/0001-v4-positioning-and-skeleton.md](adr/0001-v4-positioning-and-skeleton.md) | v4 定位与骨架决策记录 |
| [reference/source-audit-2026-12.md](reference/source-audit-2026-12.md) | 5 个开源项目源码核对结论、修正与修正后的环境事实 |
| [reference/v3-three-innovations-plan.md](reference/v3-three-innovations-plan.md) | v3 归档：源码研读细节、13 项创新与 Phase 2–4 设计储备（与 v4 冲突处无效） |
