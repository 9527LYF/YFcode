# 源码核对与环境事实（2026-12-29）

> 用途：记录对 v3 规划中"参考产品研读"结论的独立核对结果，以及本机环境实测事实，供 v4 及后续阶段回查。只读核对，未修改任何参考仓库（均位于 `D:\YFcode-refs`）。

## 1. 核对基线

| 项目 | 上游 remote | 本地 HEAD | License | 规模（核对时） |
|---|---|---|---|---|
| alma | https://github.com/yetone/alma.git | `8e7f287f0475a6c9e4810f32a6172e1ef37a5da5` | MIT | Node/Go 后端 + Go 客户端，SQLite + WebSocket |
| deepseek-harness | https://github.com/deepseek-ai/deepseek-harness.git | `a27af8b2726eccfcbdbffc1c79b5100248bb81bc` | MIT | sparse checkout，约 2.65 万索引文件，~150 万行（TS 为主） |
| opencode | https://github.com/anomalyco/opencode.git | `e80852923c7100e0f845af60b4cbf7845d042dd8` | MIT | v2.6.7，18 个 package，~139 万行（TS/TSX 约 88 万 + `cli-rs`/`ai-rs` Rust） |
| t3code | https://github.com/pingdotgg/t3code.git | `8406784555e24c284e5af426d715b0afc8f3de8b` | MIT | 14 packages + 2 apps，~192 万行 TS/TSX/JS |
| pi | https://github.com/earendil-works/pi.git | `295ba95efc37a1096fe9aea1f6ee518447968008` | MIT | sparse checkout，9,308 索引文件，~65 万行（TS 为主） |

---

## 2. 对 v3 说法的逐条判定与修正

### 2.1 Alma

| v3 说法 | 判定 | 源码证据与说明 |
|---|---|---|
| Lead/Worker 分工，Lead 用 `alma:` / `herdr:` 引用而非复制上下文，报告要写"跑了什么、看到了什么" | 部分成立 | `electron/lead/core.ts:43` 解析 `alma:`/`herdr:` 引用，`core.ts:511` `leadContext` 按引用委派；但 Lead 仍允许 Bash 只读过滤与 WebSearch/WebFetch（`electron/lead/gate.ts:42`）。"跑/看"要求（`core.ts:539`）只是提示词纪律，截断回复会被直接复制进报告，没有校验。 |
| `herdr` 支持 Claude Code / Codex / pi / OpenCode 等，读各自会话文件生成统一 transcript；解析屏幕权限提示、PTY 粘贴确认、permission mode 映射 | 部分成立 | `electron/herdr/launch.ts:24` 支持 10 种 Agent；`transcript.ts:130`、`index.ts:4432` 归一化但并非全部支持（`unsupported_agent`）；OpenCode 从 SQLite 读出再转换（`opencode-history.ts:5`）；`shared/lib/herdr/prompt.ts` 解析菜单，`index.ts:6193` 注入按键/文本而非自动粘贴；`permission-mode.ts:13` 做权限模式映射。 |
| Legion：Unit/Squad/formation/objectives/battle board；任务末尾 debrief 自动重跑全部 objectives 判胜负 | 部分成立 | `electron/legion/core.ts:49/99` 定义 Unit/Squad/formation/objectives；`legion.ts:781` 确实遍历 objectives，但 **debrief 需要显式触发**，`--end` 会跳过 objectives，且可能需要 `--signoff`（`core.ts:466`）。 |
| Shadow-git checkpoint（alternates + shadow index）并按各 Agent 会话格式 rewind | 部分成立 | `electron/herdr/checkpoints.ts:9`、`env()` 设置 shadow `GIT_DIR`/`GIT_INDEX_FILE`；`rewind.ts:1` 支持 Claude/Codex/pi/omp 的会话回退或驱动 agy，但 `index.ts:4616` 对不支持的 Agent 直接拒绝。 |
| 手机审批、多端实时协同、团队黑板（Boards/Swarm） | 部分成立 | 手机端审批存在（`electron/herdr/prompt.ts:2`、`index.ts:2163`）；团队聊天经 `/ws/team` + `TeamCore`（`electron/team/core.ts:5`）。但 "Goal Blackboard" 实际是 Bot Rooms（`server-go/internal/bots/goals.go:12`）；Boards 是看板，Swarm 是共享留言板，三个概念不能混称"黑板"。 |
| Lead 较刚性（不干活，靠 prompt + hook） | 部分成立 | Alma 自己的聊天 lead 模式是**代码强制**：`electron/lead/gate.ts:42` `leadToolGate` 剥离工具、`core.ts:330` `leadBashRefusal` 检查 Bash，只允许只读分析与 `alma` 命令；herdr 的 lead 只是提示词注记 + Agent hook（`electron/lead/hook.ts:2`）。 |
| "服务不可达时放行"作为通用策略 | **不成立** | 只有 herdr lead gate 的 hook 在 curl 失败时 exit 0（`electron/lead/hook.ts:141`、`docs/lead.md:230`）；其他 API 明确报错（如 `/api/herdr/answer` 离线返回 502，`electron/herdr/index.ts:6198`）。 |
| Legion 战绩只看"跑完/全绿"，无校准与版本失效 | 部分成立 | 获胜要求所有 objectives exit 0（`legion.ts:781`）并可能需 signoff；确未发现校准或过期机制；但战绩比 v3 描述的丰富：ops/wins/reworks/cost、history/lessons/abilities（`core.ts:43`）。 |

**对 v4 的直接意义**：Alma 的"规划者不碰代码"靠的是工具层强制而不是提示词；跨 Agent 强制是尽力而为且 fail-open。v4 把 Driver 只读做进自家引擎的注册表，正是取长补短。

### 2.2 DeepSeek Harness

| v3 说法 | 判定 | 源码证据与说明 |
|---|---|---|
| 一切皆插件（Cordis），模型适配、工具、会话日志、Agent 循环都是可卸载插件 | 成立 | `packages/core/agent-loop/src/index.ts`、`core/tools/src/index.ts`、`core/session-store/src/index.ts`、`llm/llm/src/index.ts`；`docs/architecture.md`。 |
| 会话日志是事实源、投影派生；model-visible means logged；失败尝试记录但不进模型历史 | 成立 | `core/session-store/src/index.ts:583` `deriveMessages()`；失败/中断流以 `assistant/attempt` 写入（`agent-loop/src/agent.ts:492/535/541/558`），只入日志不参与派生历史。 |
| fs/sandbox/subprocess/terminal/exec-host/worktrees 可替换；sandbox policy 三种模式入事件并在每次请求前告知模型；审批 fail-closed | 成立 | `docs/capability-seams.md`；`sandbox/sandbox-policy/src/session-mode.ts` 定义 read-only/workspace-write/danger-full-access 并追加 `sandbox/mode` 事件，`sandbox-policy/src/index.ts` 渲染进每次提示；`interaction/user-approval/src/index.ts` 缺失/异常 answerer 变 `unavailable`；`core/tools/src/pipeline.ts:552` 拒绝。 |
| 外部 subagent provider（Claude Code SDK、Codex app-server、ACP）只跑一次性任务，只回最终答案 + 安全诊断 | 基本成立 | `packages/subagent/subagent-{claude-code,codex,acp}/src/run.ts` 均为一次性运行；README 说明推理/工具流量/原始 stderr 不回流。注意：ACP 失败时保留部分 assistant 文本；Codex 可能返回 `partial_answer`。**不支持 follow-up/resume，也没有内部 transcript** —— 想长期控制外部 Agent 必须直接驱动 ACP/SDK。 |
| Team task board（DAG/CAS/version、writeScopes advisory）；workspace-changes 每 turn 快照；goal/plan；双向 ACP | 成立（有保留） | `team/agent-team/src/task-board.ts` 的 `expectedRevision` CAS、`task-graph.ts` 环检测；`writeScopes` 只是 advisory；`deliverables/workspace-changes/src/recorder.ts` 每顶层 turn 快照，但**摘要只在 Host 内存且不含 subagent 会话，Host 重启即丢**；`acp/acp/src/index.ts:171` 反向 `session/requestPermission`。 |
| Team 共享同一 checkout；plan mode 只靠提示；goal judge 没有独立验证 | 成立 | `team/agent-team/README.md`："Members share one checkout"，无 worktree/合并/文件锁；`plan/plan-mode/README.md`："Guidance, not enforcement"；`goal/tool-goal/README.md`："No independent evaluator"，模型自证完成。 |

### 2.3 opencode

| v3 说法 | 判定 | 源码证据与说明 |
|---|---|---|
| client/server、TUI、provider 无关、插件/hooks、分层权限策略、后台子 Agent Job | 成立 | `packages/tui`（OpenTUI/Solid）、`packages/ai/src/providers` 约 30 家、`packages/plugin/src/effect/registration.ts` `Hooks`、`core/src/session/subagent-job.ts` 与 `job.ts` `backgroundJobs`。 |
| LSP 集成 | **不成立（该 commit）** | 只有配置 schema（`packages/schema/src/config/lsp.ts`）；运行时是 TODO：`packages/core/src/tool/plugin/edit.ts:280`、`write.ts:31`、`file-mutation.ts:191` 注释 "after LSP runtime exists"。 |
| 会话分享 | **基本不成立（该 commit）** | 只剩 `share` 配置字段与 v1 的 `share_url` 列，没有共享服务或命令。v3 把"会话分享"当作可借鉴长处不准确。 |
| 公告板 | **未找到** | "announcement board" 无对应实现；后台子 Agent Job 是真的。 |
| prompt 先持久化到 inbox 再调度；工具输出 output/content/metadata 三分；权限 override 分层 + fallback ask | 成立 | `core/src/session/session.ts:191-199` 与 `session/inbox.ts` `admit`；`schema/src/tool.ts:129` `Tool.Result`；`core/src/permission/policy.ts:74-105`、`session/context.ts:208`、`permission.ts:309`。 |
| 基于 Effect 的重型架构 | 成立（有保留） | catalog 中 Effect 4.1.0，17 个包依赖；但已有大量 Rust 重写（`packages/cli-rs`、`ai-rs`）。 |
| Goal judge（v3 §2.10 提到） | 成立，但性质要说清 | `core/src/plugin/goal.ts:155` 的 `GoalPlugin.judge` 渲染 `plugin/goal/judge.txt`，是**同会话**的 LLM stop-hook 在 idle 时重新提示同一会话，判定 done/continue/blocked/wait/paused —— 不是独立验证。 |
| ACP 支持 | 成立 | `opencode acp` 走 stdio（`cli-rs/crates/acp/src/lib.rs`、`packages/cli/src/acp/*`）。 |

### 2.4 T3 Code

| v3 说法 | 判定 | 源码证据与说明 |
|---|---|---|
| Orchestrator（只决策）→ EventSink（单事务写事件 + 投影 + 命令回执 + outbox）→ EffectWorker（执行 I/O 后以新命令回灌）；回执幂等 | 成立 | `EventSink.ts:1361/1456/1493/1505`；`CommandReceiptStore.ts` `insertIfAbsent`/`getByCommandId`；`EffectWorker.ts:345-462`。 |
| "丢失进程的 effect 退役不重放" | **需修正** | 仅 process-bound 类型（如 cancel）退役；`REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS` 会重新入队（`EffectOutbox.ts:154-180, 860-885`、`ProviderRuntimeRecoveryService.ts:1233`）。v4 骨架因此不照抄该机制。 |
| 能力"只声明真正支持的、缺能力降级、绝不模拟缺失的权限模式"；按域细分 | 成立；字段数需修正 | `docs/internals/03_providers.md:42-52`。"50+" 实际是 **74 个字段 / 12 组**（`contracts/src/orchestrationV2.ts:375-520`：sessions 5、threads 8、turns 13、streaming 5、tools 7、approvals 7、planning 5、subagents 6、context 8、checkpointing 5、identity 4、runtimePolicy 1）。v3 §2.6 写"12 个能力位"、§5.5 却列 16 个 key，内部不一致。 |
| Checkpoint 安全：hidden refs；`CheckpointRestoreSafety` 要求隔离 worktree，同 worktree 有活动线程时拒绝恢复 | 成立 | `vcs/VcsDriver.ts:15` `refs/t3/orchestration-v2/checkpoints`；`CheckpointRestoreSafety.ts` `isCheckpointRestoreIsolated`："File restore requires an isolated worktree…"，可证明已停止的子 agent / 空闲旁路聊天除外；被 `Orchestrator.ts` / `CheckpointRollbackService.ts` 调用。 |
| `adapterContract` + 录制 fixtures 经真实 orchestrator/适配器重放 | 成立 | `provider-testing/src/adapterContract.ts`、`testkit/ProviderReplayHarness.ts:227` `runOrchestratorV2ProviderReplayScenario`、`apps/server/replays/*.replay.test.ts`。 |
| `delegate_task` 的 `isolation: shared\|worktree`、`mode: async\|wait`、pending approval/question 状态；有预算的上下文交接 | 部分成立 | `contracts/src/orchestratorMcp.ts:197-227` 确认；问题/审批会结束等待，`DelegatedTaskQuestionReactor` 唤醒父会话。**但 `delegate_task` 没有"有预算的上下文交接"**：工具明说 "Start one child agent with only `task`. No parent history."（`mcp/toolkits/orchestrator/tools.ts:101`）；handoff 预算（`provider-core/src/server/handoffBudget.ts`、`ContextHandoffService.ts`）用于 provider 切换/fork。 |
| `provider-codex` 包基于 app-server | 机制成立，包名不成立 | Codex 集成确实是 app-server JSON-RPC over stdio（`provider/CodexProvider.ts:732` `${binaryPath} app-server`、`packages/effect-codex-app-server`）；但不存在 `provider-codex` 包，适配器是 `apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts`。 |

### 2.5 pi

| v3 说法 | 判定 | 源码证据与说明 |
|---|---|---|
| 小而稳的 Agent 循环（turn/tool/stream）；可拦截点（before/after tool call、prepareNextTurn、steering/follow-up 队列、取消） | 成立 | `packages/agent/src/agent-loop.ts` `runLoop()`；`agent.ts` 暴露 `steer()`、`followUp()`、`abort()`。 |
| JSONL 会话、树状分支、追加式日志、压缩不改历史、fork | 基本成立 | `coding-agent/src/core/session-manager.ts`：JSONL `id`/`parentId` 树、`_persist()` 追加、压缩追加记录而 `buildContextEntries()` 只投影更小上下文、支持 fork；**但旧版 v1→v3 迁移用 `openSync(...,"w")` 重写文件**，不是跨迁移严格 append-only。 |
| 扩展（in-process TS）+ TUI/Print/JSON/RPC/SDK；明确"无内置权限系统"，安全靠外部容器/沙箱 | 实质成立 | `docs/extensions.md`、`docs/cli-integration.md`；`docs/security.md` 原话是 Pi "does not ask for approval before every tool call" 且 "intentionally does not have a sandbox"，`SECURITY.md` 建议外部隔离；精确短语 "no built-in permission system" 未找到，可选扩展 `tool_call` 可做权限门。 |
| durable 任务图与 evals（Docker 隔离、重复次数、配对报告） | 成立，但注意范围 | `packages/durable`（`@earendil-works/pi-durable`，标 Experimental）含持久调度与 `src/harness/task-graph.ts`；`packages/evals` 含 `src/docker.ts`、`src/plan.ts` `createTaskPlan`、`src/report.ts`。Docker/重复配对主要适用于 `*.docs.eval.ts`；host/audit 评测是普通套件。durable 是独立实验包，不是普通 CLI 循环。 |

---

## 3. 本机环境实测（2026-12-29）

**操作系统/工具链**

- 原生 Windows（PowerShell）。`node v24.13.0`、`pnpm 11.10.0`、`git 2.53.0.windows.1`。
- 已安装 `claude` 2.1.358（`%APPDATA%\npm\claude.ps1`）与 `codex` 0.180.0（`%APPDATA%\npm\codex.ps1`），均为原生 Windows 安装。
- `wsl --list --verbose` 只有 `docker-desktop`（Stopped，WSL2），**没有 Ubuntu 发行版**。因此 v4 以原生 Windows 优先，WSL 可选。
- 环境变量中没有任何模型 API key（仅见 Codex 运行时自身的 `CODEX_*` 变量）；未安装 `ollama`、`bun`；有 `python`、`uv`。
- `D:\YFcode` 核对时只有 `docs\`，尚未 `git init`。

**Codex 0.180.0 `--help` 要点（供 Worker 适配器设计与后续阶段参考）**

- `codex exec` 非交互：`--json`（stdout JSONL）、`-s/--sandbox read-only|workspace-write|danger-full-access`、`-a/--ask-for-approval on-request|never`、`-C/--cd <DIR>`、`--skip-git-repo-check`、`--ephemeral`、`--output-schema`、`-o/--output-last-message`、`--ignore-user-config`、`--worktree`、`--subagents/--no-subagents`、`--approve-for-me`。
- 子命令：`codex exec resume`、`codex exec fork`、`codex exec review`；顶层 `codex app-server` 标注 **[experimental]**；还有 `queue`（向已有会话排队消息）、`fork`、`resume`、`mcp`。
- 根命令 `-s` 取值同上，说明沙箱模式在原生 Windows 可用（实际行为待 R3 实测）。

**Claude Code 2.1.358 `--help` 要点（后续适配器参考，骨架不接）**

- `-p/--print`，`--output-format text|json|stream-json`，`--input-format text|stream-json`（可常驻多轮输入），`--include-partial-messages`、`--verbose`。
- 工具与权限：`--tools`（`""` 为无工具，也可列 `Bash,Edit,Read`）、`--allowedTools`、`--disallowedTools`、`--permission-mode acceptEdits|auto|bypassPermissions|manual|dontAsk|plan`（**没有字面意义的 read-only**）、`--permission-prompts host|none`、`--append-system-prompt`、`--system-prompt`、`--settings`、`--setting-sources`、`--strict-mcp-config`、`--mcp-config`。
- 其他：`--session-id`、`--resume`、`--continue`、`--fork-session`、`--json-schema`、`--max-budget-usd`、`--effort`、`--model`、`--agents`、`--bg/--background`（后台 agent，配 `claude agents/attach/logs/stop`）、`-w/--worktree`、`--bare`（**禁用 OAuth/keychain 读取，只认 API key**，做登录态隔离时要注意）、`--safe-mode`（禁用 CLAUDE.md/skills/hooks/MCP 等定制）。
- 上游已自带 subagents、后台 agent、worktree、云会话，商品化风险比 v3 描述更高。

**OpenCode Go 套餐（从本地 opencode 源码/模型快照核对）**

- provider id `opencode-go`，名称 "OpenCode Go"，文档 `https://opencode.ai/v2/docs/console/go/`，环境变量 `OPENCODE_API_KEY`；快照里模型成本/上下文可见。
- 默认选定模型：id **`deepseek-v4.1-flash`**（显示名 DeepSeek V4.1 Flash 1214，OpenAI 兼容 chat-completions，上下文 1,000,000，tools 支持）；同族还有 `deepseek-v4.1-flash-fast`（DeepSeek V4.1 Flash 1214 Fast）等。快照中该模型 chat-completions 的 base URL 为 **`https://opencode.ai/inference/go/openai/v1`**。
- 额度：源码 `packages/core/src/usage-limits.ts` 的 `readGo()` 调 `GET <origin>/zen/go/v1/usage`，按 `rolling / weekly / monthly` 三段计量（带 `x-opencode-org-id` 和 Console 凭据/Key）。
- 本机现状：`~/.config/opencode/opencode.jsonc` 为空配置（只有 `$schema`）；`~/.local/share/opencode/auth.json` 仅有 `github-copilot`；`account.json` 活跃账号为 `github-copilot` —— **本机 opencode 并未保存 Go 的凭据**，YFcode 需要你稍后通过 `OPENCODE_API_KEY` 或 `~/.yf/config.yaml` 提供 key。这不影响文档定稿，M2 首个真实 smoke 验证是否还需要额外组织头（R1）。

---

## 4. v4 如何吸收这些核对结果

- 不把"会话分享 / LSP / 公告板"列进可借鉴清单；不抄 DSH 的共享 checkout 与内存快照；不把 opencode 的同会话 goal judge 当验证。
- 不照抄 T3 的复杂恢复分类，骨架只取"事务写事件+投影"的最小纪律；Codex 适配器测试借鉴 `adapterContract + fixtures replay`。
- 借鉴 pi 的循环拦截点与 JSONL 会话；借鉴 DSH 的 logged-visible 与 fail-closed 审批；借鉴 Alma 的"工具层强制角色"并升级为自家 Driver 座位物理只读。
- 外部 Worker 先接 Codex（`exec --json`），Claude Code 留到后续（其 `--input-format stream-json`、`--tools` 白名单、`--json-schema` 值得利用；但不可用 `--bare` 后还指望沿用订阅登录）。
