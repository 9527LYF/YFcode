# ADR-0004：S1 范围、增量顺序与关键设计取舍

- 状态：Accepted（2026-12-30，用户确认）
- 相关：[s1-plan.md](../s1-plan.md)、[v4-plan.md](../v4-plan.md) §19、[devlog.md](../devlog.md) M6 S1 候选

## 背景

骨架（M0–M6）完成了单任务 Convoy 闭环与换脑续驾。M6 复盘列出 8 条按真实痛点排序的 S1 候选；用户确认以"收件箱丢 3 个独立任务、设预算离开、回来收 BatchReport"为 S1 终点，并要求先规划、每个增量独立提交。

## 决策

1. **S1 终点**：批量无人值守场景（BatchReport、needs_you 不阻塞、预算不超、证据可查）；其余候选（L1/L2、能力卡路由、Web、Claude Code、Codex app-server）留给 S2–S4。
2. **四个增量顺序**：S1.1 日常体验地基（setup 缓存 + diff 审查）→ S1.2 权限信封与持久白名单 → S1.3 收件箱与批量车队 → S1.4 失败自动重试/回退 + 计程与预算计时。
3. **Setup 缓存**：以 worktree 依赖声明内容（lockfile/manifest）+ setup argv + 平台/Node 版本为键；快照全部顶层 `node_modules` 目录（含 workspace 包内）；恢复用"复制文件 + 保留相对链接"保证各 worktree 的 workspace 链接指向自身源码；恢复失败回退执行 setup。不做磁盘配额/清理命令。
4. **Diff 审查**：`yf diff <attemptId>` + ResultCard 决策菜单 `[v]` 查看；不把全量 diff 写进卡片文本/提示词。
5. **权限信封**：放入冻结 `TaskContract.permissions`，PlanCard 展示，用户确认即一次批准；只能放宽可枚举的保护路径/网络声明/命令类，不能放宽危险命令、push、仓库外写入、密钥边界。持久白名单是项目级 `.yf/policy.yaml`，由显式 `yf policy allow/revoke` 管理；骨架的 `[s]` 语义保持会话内存不变。
6. **批处理自治**：`BatchRunner` 用 `unattended` 模式驱动 `ConvoySession`；批次启动参数构成权限天花板（默认包含项目 `project.yaml` 命名命令类，保护路径与网络需显式开启）；计划/审批在 ceiling 内自动批准并记 `by:"policy"`，越界即条目 `needs_you` 且立即中止该条目、不影响其余条目。已验证条目自动合并到批次集成分支 `yf/integration/<batchShort>`，最后跑一次全量 `test` 入报告。
7. **自动重试**：仅针对基础设施类 `error` 证据自动重试一次，Codex 失败/超时优先回退 Native；测试失败（rejected）不自动重试。
8. **预算与计程**：预算按 `activeMs = wallMs - humanWaitMs`；`humanWaitMs` 统计计划/结果决策、`ask_user`、审批等待；Driver 与 Worker tokens 分别累计并持久化到 FlightState/报告；订阅制美元计费仍为 `unknown`。

## 后果

- 协议向后兼容：`TaskContract.permissions`、`FlightState.usage`、`RetryConfig` 均为可选/有默认；Ledger schema v2 通过 `user_version` 增量迁移。
- 新增 CLI：`yf diff`、`yf policy`、`yf todo`、`yf inbox`；现有 `yf run/resume/solo/runs/show` 行为兼容。
- 已知取舍：setup 缓存只覆盖 `node_modules` 类依赖，不处理 Python/Go 等虚拟环境（可后续扩展）；批处理 `needs_you` 条目保留 worktree 与账本供人工处理，不自动回滚；`--max-cost-usd` 在费用 unknown 时只提示不强制。
