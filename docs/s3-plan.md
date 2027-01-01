# YFcode S3 开发规划：先把 CLI 做成好用的 Agent Shell

> 状态：S3.1/S3.2/S3.3/S3.4/S3.5/S3.6 已完成；Desktop-first（见 ADR-0007）
> 前置：S2 完成（`6011f57`）。S3.1 先做 Agent 级 CLI；网页驾驶舱后移 S4。与 v4-plan §19 冲突处以本文为准。

## 1. 原则：CLI 是第一个前端，不是业务层

业务能力放进 **headless `AgentShellSession`**（会话状态、事件流、工具审批、模型切换、持久化、斜杠命令），终端、未来 TUI 和 Web 都只是它的适配器：

- CLI/TUI 订阅同一份事件（文本增量、工具状态、审批请求、turn 结束、会话变化），调用同一组动作（send、steer/followUp、interrupt、respondApproval、new/resume、setModel）。
- 后续 Web 端只需加 HTTP/SSE/WS 传输和页面组件，不重写 Agent 逻辑；终端 TUI 本身就是第一个 UI，先把交互和信息架构打磨好会直接复用。
- 保留既有 `yf init/solo/run/resume/runs/diff/policy/todo/inbox/attest` 兼容；`yf` / `yf chat` 新增为默认交互 Agent Shell。

## 2. 增量

### S3.1a · Agent Shell MVP

- `yf chat` / 无参数 `yf` 进入全屏交互式 TUI（Ink/React；Windows 原生终端优先；非 TTY 回退到脚本/fail-closed 行为）；`yf chat [goal...]` 可带初始目标。
- Ink UI：状态栏（仓库/分支/模型/模式/会话/token 累计/运行状态）；历史区（用户消息、流式助手回复、工具卡片、通知/错误）；固定输入框；审批面板；运行中状态与快捷键提示。
- 输入：多行编辑、历史（上下键，持久化到 `~/.yf/history`）、`@文件` 补全、斜杠命令补全、Tab/Esc 处理。
- 运行中交互：Enter 追加指令（`followUp`，保证在回合结束/下一步被处理）、Esc 或 Ctrl+C 中断当前回合（保留上下文）；空闲 Ctrl+C 清空输入，再按退出。
- 审批：弹性审批浮层显示命令/原因/危险标志，`a` 允许一次、`s` 会话允许（危险命令仍拒绝并提示）、`d` 拒绝；审批等待计入 humanWait 不阻塞 UI 刷新；审批策略复用 `ToolPolicy` + `.yf/policy.yaml`。
- 核心：`packages/orchestrator/src/agent-shell.ts`（headless `AgentShellSession`），事件订阅/动作 API，不依赖 Ink/readline；`AgentLoop` 增加 `initialMessages` 与 `setModel` 支持会话恢复和模型切换。
- 兼容：`yf solo` 保留现有行为（测试/脚本/一次性目标），`yf run` Convoy 不变。

### S3.1b · 会话持久化与命令生态

- Agent 会话持久化到 `~/.yf/agent-sessions/<sessionId>.json`（经 Redactor 脱敏）：messages、model、cwd、时间戳、累计 usage；`--continue` 恢复当前仓库最近会话、`--resume <id>` 恢复指定会话；`/new`、`/sessions`、`/resume [id|last]`。
- 斜杠命令：`/help`、`/new`、`/sessions`、`/resume`、`/model [id]`、`/status`、`/diff`、`/runs`、`/todo`、`/inbox`、`/attest <attempt>`、`/clear`、`/exit`；只读运维命令输出以通知/面板展示，不破坏会话。
- 模型切换：`/model <id>` 或启动 `--model`，下一回合生效并记录到会话状态；`/status` 显示当前模型、session、cwd、token 累计与运行状态。
- Convoy 内嵌入口：`/run <goal>` / `/convoy <goal>` 在终端内启动现有 Convoy 流程（PlanCard/ResultCard/审批/证据）；完整证据浏览面板与网页仍留后续。

### S3.2 · 本地工作台服务（Desktop 地基）

- 新增 `apps/server`：仅回环 + token 鉴权的 HTTP/SSE 服务，复用 `AgentShellSession` 与 Ledger/ArtifactStore/Attestation。
- API：`/api/health`、`/api/open`、`/api/sessions`、`/api/chat/*`（start/send/follow-up/interrupt/approval/model/slash/get）、`/api/events`（SSE）、`/api/runs` `/api/runs/:id` `/api/attempts/:id/attestation` `/api/todo` `/api/inbox`。

### S3.3 · Desktop MVP（Electron + React）

- `apps/desktop`：Electron 主进程启动本地服务并加载 React 渲染页面（默认 127.0.0.1 + 随机 token）。
- 工作台界面：顶部项目/连接状态；左侧会话列表与 Runs/Inbox 导航；中间 Agent 对话流（流式、工具卡片、审批卡片、插话/中断、多行输入）；右侧检查面板（模型/分支/tokens/会话/快捷命令/最新工具）；Runs 详情（证据/命令/范围检查/IntentMap/Attestation）与 Todo/Inbox 只读视图。
- 先交付开发运行版（`pnpm --filter @yfcode/desktop dev`），不做安装包/自动更新。

### S3.4 · Desktop 完整驾驶舱（已完成）

- 桌面内 Convoy 全交互（PlanCard/ResultCard/Worker 审批/ask_user/活动流/中断）；Inbox todo add/remove 与 batch start；项目设置与 `.yf/policy.yaml` 白名单管理；Runs/Evidence/IntentMap/Attestation 浏览。

### S3.5 · Claude Code 外部 Worker 适配器（已完成）

- 新增 `@yfcode/adapter-claude`：`detectClaude` 版本探测；`ClaudeWorkerRunner` 以 `claude -p --output-format stream-json --verbose`（prompt 经 stdin）一次性运行，权限策略 `--dangerously-skip-permissions`（可用选项关闭）在隔离 attempt worktree 内执行；`ClaudeEventAccumulator` 归一化 `system.init`、`assistant`（text/tool_use）、`user`（tool_result）、`result`（usage/cost/is_error/subtype），未知/畸形行原样保留不抛错。
- `workerKind` 扩展为 `native | codex | claude | auto`；Convoy、CLI（`yf run --worker claude`、`yf resume`、`yf inbox start --worker claude`）、桌面/本地服务（Convoy 启动与 Inbox 批量 Worker 下拉）全部接入；`worker.default` 可设为 `claude`；`auto` 跟随配置默认的具体 Worker。
- 配置：`models.claude`（默认 `inherit` → 用 Claude Code 自身配置/模型；设具体模型才传 `--model`）、`limits.claudeTimeoutSec`（默认 1200）。
- 可靠性：环境剥离无关凭据（如 `OPENCODE_API_KEY`）与宿主嵌套 Claude 运行时标记，保留 Claude 自有认证/配置环境变量；stderr 摘要进入错误信息；超时/取消杀进程树；自动重试 `fallbackToNative=true` 时同样覆盖外部 Claude Worker（合同仍为 `claude`，attempt/evidence 如实记录）。
- 测试：`packages/adapter-claude/test/{parser,runner}.test.ts` + `packages/orchestrator/test/convoy-claude.test.ts` + CLI fake claude 用例；并用真实本机 `claude 2.1.358` 在临时仓库跑通 `yf run --worker claude`（verified → 合并集成分支）。

### S3.6 · Pi 外部 Worker 适配器与四 Worker 统一接入（已完成）

- 新增 `@yfcode/adapter-pi`：`detectPi` 版本探测（实测 `1.12.0`）；`PiWorkerRunner` 以 `pi --mode json -p --no-session --no-approve [--approve] [--model <id>]`（prompt 经 stdin）一次性运行，解析 JSONL `session`、`assistant` 文本增量、`message_end`（多轮 usage 累加、`stopReason=error/aborted/length/deferred` 失败判定）、`tool_execution_start/end`、`auto_retry_*`、`agent_settled`，未知/畸形行原样保留不抛错；原始日志入 artifact、脱敏事件入 SessionLog。
- `workerKind` 扩展为 `native | codex | claude | pi | auto`；Convoy、CLI（`yf run --worker pi`、`yf resume`、`yf inbox start --worker pi`）、本地服务与 Desktop（Convoy 弹窗/Inbox 批量 Worker 下拉、项目设置显示 `models.pi`）全部接入；`worker.default` 可设为 `pi`；`auto` 跟随配置默认具体 Worker；自动重试 `fallbackToNative=true` 时统一覆盖所有非 native 外部 Worker（Codex / Claude / Pi）。
- 配置：`models.pi`（默认 `inherit` → 用 Pi 自身配置/默认模型；设具体模型才传 `--model`）、`limits.piTimeoutSec`（默认 1200）。
- 环境：`piChildEnv` 剥离无关凭据（如 `GH_TOKEN`/`NPM_TOKEN`），保留 Pi 文档列出的 provider 凭据环境变量与 `PI_*` 配置变量；默认 `--no-approve`（嵌入选项 `approveProject: true` 可切 `--approve`）；超时/取消杀进程树。
- Codex Worker 既有一等接入（`--worker codex`、`models.codex`、`limits.codexTimeoutSec`、回退 native）保持并随本里程碑全量回归；Codex app-server 的实时审批/steer 仍留后续。
- 测试：`packages/adapter-pi/test/{parser,runner}.test.ts` + `packages/orchestrator/test/convoy-pi.test.ts` + CLI fake pi 用例；并用真实本机 `pi 1.12.0` 在临时仓库跑通 `yf run --worker pi`（verified → 合并集成分支）。

### S3.7+（后续）

- Codex app-server（审批往返、中断、steer）；
- 试驾 2-lane、任意决策点 fork、能力卡/Fit Check/本地失败剧本；
- S4 Web 驾驶舱：在同一 headless session/event 协议上做浏览器前端、`yf ui` 本地页面、证据/IntentMap/Attestation/Inbox 面板。

## 3. 验收

- `pnpm typecheck`、`pnpm test` 全绿；新增 headless session 测试（事件、审批、followUp、interrupt、模型切换、持久化/恢复、slash 命令）与 Ink 组件测试；
- 真实终端 smoke：在 Windows Terminal/PowerShell 启动 `yf chat`，流式回复、工具卡片、审批面板、运行中插话、中断、`/diff`、`/model`、退出/恢复会话均可用；
- 非 TTY 行为与既有 `yf solo`/`yf run` 回归不变。

## 4. 明确不做（S3.1）

网页/Web 驾驶舱、远程连接、用户体系、多 Agent 并行聊天、完整鼠标支持、复杂语法高亮编辑器、Codex app-server 交互（S3.2）。
