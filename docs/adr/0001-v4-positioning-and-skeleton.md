# ADR-0001：v4 定位与骨架范围（Native-First、角色纯粹、可换脑、CLI 优先）

- 状态：Accepted（2026-12-29）
- 取代：v3（`docs/reference/v3-three-innovations-plan.md`）中关于"零 API key 一等路径 / Native Runtime 可选 / 外部 Agent 当 Driver Brain 为 Phase 1 关键假设 / WSL2 主运行时"的部分
- 相关：[v4-plan.md](../v4-plan.md)、[skeleton-tasks.md](../skeleton-tasks.md)

## 背景

v3 规划在工程纪律上很强，但经过设计质询与源码核对，暴露出四个根本问题：

1. **战略漂移**：用户的第一需求是"自带的 Agent 能接任意模型、能编码、也能当驾驶员"，而 v3 把 Native Runtime 降为"可选组件/最小工具集/未配置 API key 即禁用"，把"零 API key + 让 Claude Code/Codex 当 Driver Brain"设成 Phase 1 的生死条件（假设 A7）。
2. **对 Alma 的误读与创新不足**：Alma 的"Lead 只规划"只在 Alma 自己的聊天窗口内由代码强制（`leadToolGate` / `leadBashRefusal`），在 herdr 里管其他 Agent 靠提示词 + PreToolUse hook，且服务不可达时 fail-open；v3 反而用"弹性驾驶"丢掉了"规划者物理上碰不到文件"的可信属性。其余创新多是已有功能的组合。
3. **范围超载与自相矛盾**：Phase 1 实际是五个产品（事件溯源内核、原生 runtime、双角色双适配器、Web 驾驶舱、验证 + 收件箱）。A8 收件箱、A9 验证瘦身在文档里写明"未测"，却分别进入死保清单和默认开启。旗舰场景"升级 eslint 9"在文档自己的 `review_risky` + lockfile 受保护 + 串行默认下必然 blocked/needs_you。
4. **事实与环境偏差**：opencode 的 LSP 在该 commit 只是配置 schema（运行时 TODO）、会话分享已退化；T3 的恢复重放、`delegate_task` 能力、`provider-codex` 包名、能力字段数与文档有出入；本机两个 CLI 都原生装在 Windows，WSL 里只有 docker-desktop、没有 Ubuntu。

## 决策

1. **Native-First**：自研薄 AgentLoop + `ModelGateway` 是主角和默认 Driver Brain；Claude Code/Codex 先当 Worker；外部 Brain 与零 API key 路径后置为可选。
2. **角色纯粹**：一个引擎，两个座位。Driver 座位的工具注册表里没有任何写文件/执行命令工具；"驾驶员自己干" = 同模型另开 Worker 座位。Solo 就地写，Convoy 一律 worktree。
3. **招牌：可换脑续驾 + 驾驶员不碰代码**：用持久、模型无关的 `FlightState` 承载目标、计划、合同、证据引用、决策与未决问题；任意已配置模型可在轮次边界接手；`yf resume <runId> --model <id>` 是骨架必演项。
4. **CLI 优先、原生 Windows 优先**；Web 驾驶舱后置，WSL 可选。
5. **模型接入**：OpenAI 兼容协议；默认 OpenCode Go（`https://opencode.ai/inference/go/openai/v1`，`OPENCODE_API_KEY`，模型 `deepseek-v4.1-flash`）；`models.driver` / `models.worker` 分角色；订阅制美元记 unknown。
6. **第一个外部 Worker：Codex**，骨架走 `codex exec --json -s workspace-write -a never --cd <worktree>`，不接 app-server/审批转发/steer。
7. **Driver 编排进程内完成**：编排工具直接注册进 AgentLoop；MCP/CLI 桥不进骨架。
8. **骨架 2–3 周**：只做 Solo + 单任务 Convoy（原生/Codex Worker）+ L0 验证 + EvidenceBundle + FlightState 换脑 + 最小 SQLite 账本 + 审批。事件内核不做 outbox lane/幂等回执/崩溃重放；验证不做 L1/L2/瘦身/隐藏门禁；不碰收件箱、试驾、自治度、第二意见、Web 等（完整清单见 v4-plan §18）。
9. **自举**：`D:\YFcode` 初始化为 git + TS 工程，骨架跑通后先给自己派活。

## 后果

- 正面：范围从 5 个产品收敛为 1 条可演示的纵向主线；"自带 Agent 能编码"与"当驾驶员"两个需求由同一引擎满足；"规划者不碰代码"从提示词变为代码不变量；可换脑是五个参考项目都没有的原语；Windows 原生零迁移成本。
- 代价/放弃：暂时放弃零 API key 冷启动与外部 Brain；订阅制费用无法精确计费（只记 token）；骨架阶段 Codex 不支持运行中审批/steer；Solo 就地写不在 worktree，依赖 git diff 与审批兜底；验证只在 attempt worktree 的干净提交上跑（二期再上干净验证 worktree + 缓存）。
- 被推翻的 v3 假设：A7 外部 Brain 不再是关键路径；A8/A9 不进骨架而是 S1/S2 候选。
- 保留的储备：v3 的 13 项创新、Phase 2–4 详细设计仍作为 S1–S5 的候选池，放在归档文档中，取用前先写新 ADR。

## 待验证（骨架期间用实测回填）

| 编号 | 未知 | 验证点 |
|---|---|---|
| R1 | OpenCode Go 的 `OPENCODE_API_KEY` 调 `/inference/go/openai/v1` 是否需额外组织头/额度是否够 Driver+Worker | M2 首个真实请求 smoke |
| R2 | `deepseek-v4.1-flash` 的 Driver 工具循环稳定性 | M3 真实 run |
| R3 | Codex 0.180.0 原生 Windows 下 `workspace-write` + `exec --json` 的真实行为 | M4 真实 smoke |
| R4 | Windows 下 worktree 与测试命令耗时 | M3 workspace 集成测试 |
| R5 | Go 订阅 rolling/weekly/monthly 额度消耗 | devlog 记录 tokens |
