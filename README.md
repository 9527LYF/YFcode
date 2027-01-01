# YFcode

**YFcode 是一个本地优先、模型无关的原生编码 Agent + Agent 车队工作台：一个引擎、两个座位（Driver / Worker）；驾驶员只读，负责规划、派单与验收，Worker 在隔离 worktree 里干活；交付必须带着可复核的证据回来。**（依据 `package.json` 的 description 与 [docs/agent-design.md §1](docs/agent-design.md)）

关键词：角色纯粹、可换脑续驾、证据门禁、异构 Worker。

## 两个座位、两种模式

| 座位 | 权限与职责 | 对应模式 |
|---|---|---|
| Driver（驾驶员） | 只读仓库 + 编排工具，**没有任何写文件/执行命令的工具**；出计划与任务合同、派单、读证据验收 | `yf run` |
| Worker | 读写仓库文件、执行命令（逐工具审批，危险动作必确认），按合同交付证据 | `yf solo`（Solo 模式即 Worker 座位）、`yf run` 的派单对象 |

- **Solo**：`yf solo` —— 原生 Worker 在当前仓库就地编码，逐工具审批，结束给出工作区 diff。
- **Convoy**：`yf run` —— Driver 只读规划并冻结任务合同，Worker 在隔离 worktree 执行，L0 验证（跑冻结命令 + 范围检查）后交付 `EvidenceBundle` 与证据卡，由用户决定合并/打回。

## 环境要求

- Node.js >= 22（见 `package.json` 的 `engines`）
- pnpm（`packageManager` 为 `pnpm@11.10.0`）
- git（`yf init` 会确保仓库存在，Convoy 的 worktree 依赖 git）

## 当前已实现的 CLI 命令

命令入口见 `apps/cli/src/index.ts`。开发期可用 `pnpm yf <command>` 直接运行源码（`scripts.yf` = `tsx apps/cli/src/index.ts`）。

全局选项：

- `--cwd <dir>`：在指定目录执行（默认当前目录）
- `-V, --version`：输出版本号

| 命令 | 作用 | 选项 |
|---|---|---|
| `yf` / `yf chat [goal...]` | **交互式 Agent Shell**（Ink TUI）：流式对话、工具卡片、审批面板、历史/补全、会话恢复与斜杠命令；带 goal 时先自动发送并保持交互 | `--continue` 恢复本仓库最近会话；`--resume <id\|last>`；`--model <id>` |
| `yf init` | 初始化仓库：确保 git 仓库并生成 `.yf/project.yaml` | `--yes` 跳过交互确认，直接写入配置 |
| `yf solo [goal...]` | Solo 模式：原生 Agent（Worker 座位）在当前仓库就地编码，逐工具审批 | `--model <id>` 覆盖模型；不带 `goal` 时进入交互式多轮 REPL（`/new` 新会话、`/exit` 退出） |
| `yf run <goal...>` | Convoy 模式：Driver 只读规划并冻结任务合同（可含预授权信封），Worker 在隔离 worktree 执行，验证后交付证据 | `--worker <kind>` 指定 Worker 类型（`native`、`codex`、`claude` 或 `pi`）；`--model <id>` 覆盖 Driver 模型 |
| `yf runs` | 列出本仓库的 Runs | — |
| `yf runs show <runId>` | 查看某个 Run 的状态、证据与事件时间线 | — |
| `yf resume <runId>` | 从持久化 FlightState 恢复未完成的 Run（处理待确认 PlanCard/ResultCard，并以中立简报启动全新 Driver 会话） | `--model <id>` 在轮次边界换脑继续驾驶（省略则沿用原模型） |
| `yf diff <attemptId>` | 输出某个 Attempt 证据中保存的逐行 diff 全文（ResultCard 决策时也可输入 `v` 查看） | — |
| `yf diff <attemptId> --intent` | 显示确定性 IntentMap（按验收条款分组的 hunk、未映射、越界/受保护/测试弱化/高风险风险） | `--intent` |
| `yf policy list` | 列出 `.yf/policy.yaml` 中持久化的项目级免审批命令类 | — |
| `yf policy allow <classes...>` | 把一个或多个非危险命令类加入 `.yf/policy.yaml`（如 `"npm test"`），新会话自动放行 | 命令类形如 `"pnpm test"` / `"pytest"`，1–2 个 token、不能带选项开关或 shell 链接 |
| `yf policy revoke <classes...>` | 从 `.yf/policy.yaml` 移除命令类 | 同上 |
| `yf todo add "<goal>"` | 向收件箱添加一个 queued 任务，供 `yf inbox start` 批量处理 | `--type <t>`（bugfix/feature/refactor/tests/docs/chore）；`--paths a,b`（pathsHint）；`--depends-on id...` |
| `yf todo list` | 列出收件箱条目与当前状态（queued/working/merged/needs_you/blocked/failed/cancelled）及原因 | — |
| `yf todo remove <id>` | 移除一个仍为 queued 的收件箱条目 | — |
| `yf inbox start` | 无人值守批量车队：按权限天花板自动规划/派单/验证/合并到批次集成分支，产出并打印 BatchReport | `--budget-minutes N`（默认 30）；`--max-cost-usd X`；`--concurrency 1\|2`（默认 1，仅 pathsHint 全部非空且两两不重叠才并行 2）；`--allow-protected globs`；`--allow-network`；`--allow-commands classes`；`--worker native\|codex\|claude\|pi`；`--model <id>` |
| `yf inbox list` | 列出本仓库的批量批次及汇总 | — |
| `yf inbox show <batchId>` | 回看某个批次的 BatchReport | — |
| `yf attest <attemptId>` | 生成 Delivery Attestation（默认 Markdown；`--json` 输出 JSON；`--out <file>` 同时写文件） | `--json`；`--out <file>` |
| `yf attest verify <file>` | 校验 Attestation schema 与 digest；篡改/非法失败 | — |

示例：

```bash
pnpm yf init --yes
pnpm yf                 # 进入交互式 Agent Shell
pnpm yf chat --continue
pnpm yf solo "修复 xxx 的失败测试"
pnpm yf solo
pnpm yf run "修某个测试" --worker native
pnpm yf runs
pnpm yf runs show <runId>
pnpm yf resume <runId> --model deepseek-v4.1-flash-fast
pnpm yf diff <attemptId>
pnpm yf policy allow "pnpm test"
pnpm yf policy list
pnpm yf todo add "修复某个测试" --type bugfix --paths "src/auth/**"
pnpm yf todo list
pnpm yf inbox start --budget-minutes 30 --worker native
pnpm yf inbox show <batchId>
```

### Agent Shell 快捷键与斜杠命令

- 输入：`Enter` 发送，`Ctrl+J` / `Shift+Enter` 换行，`Tab` 补全斜杠命令或 `@文件`，`↑/↓` 历史，`←/→` 光标；运行中 `Enter` 插话（followUp），`Esc` / `Ctrl+C` 中断当前回合，空闲 `Ctrl+C` 清空输入、连按两次退出。
- 斜杠命令：`/help`、`/new`、`/sessions`、`/resume <id|last>`、`/model [id]`、`/status`、`/diff`、`/runs [runId] [-v]`、`/todo`、`/inbox [batchId]`、`/attest <attemptId> [--json]`、`/run <goal>`（离开 Shell 启动 Convoy）、`/clear`、`/exit`。
- 会话保存在 `~/.yf/agent-sessions/<sessionId>.json`（脱敏）；历史输入在 `~/.yf/history`。非 TTY 下无目标进入会报清晰错误，带目标回退 `yf solo` 一次性执行。

> 说明：模型调用走 OpenAI 兼容的 `ModelGateway`，默认 provider 为 OpenCode Go（默认模型 `deepseek-v4.1-flash`）；需要设置环境变量 `OPENCODE_API_KEY`，或在 `~/.yf/config.yaml` 的 `provider.openai-compatible.apiKey` 中填写（见 `packages/core/src/config.ts`）。未实现的命令/特性不在本文档承诺范围内。

## 已知限制（S1 完成时）

- **单用户本地 CLI**：Web Crew Chat / 驾驶舱、试驾、自治度旋钮、L1/L2 红灯门禁、能力卡路由等属于后续阶段，尚未实现；任务收件箱与批量车队已由 `yf todo` / `yf inbox` 提供。
- **worktree setup 缓存仅覆盖 node_modules**：同一仓库依赖声明（lockfile/workspace 清单）与 setup argv 不变时，后续 Attempt 从 `~/.yf/setup-cache/<repoHash>/<key>/` 恢复根及 workspace 包内的 `node_modules` 并跳过 setup 命令；恢复失败自动回退执行 setup。不处理 Python/Go 等虚拟环境，S1 暂未提供 `yf cache` 自动清理/配额命令。
- **ResultCard 不内嵌完整 diff**：卡片展示改动统计、命令退出码、范围检查、tokens 与证据 ID；决策提示中输入 `v` 可查看逐行 patch 后继续 `m/r/d/s`，也可随时运行 `yf diff <attemptId>`。
- **Codex Worker 为一次性非交互执行**：默认模型由 `~/.yf/config.yaml` 的 `models.codex` 指定，缺省 `opencode-go/deepseek-v4.1-flash`（OpenCode Go 套餐里的 DeepSeek V4.1 Flash，通过 `codex exec -m` 传入；设成 `inherit` 则沿用 Codex 自身 `~/.codex/config.toml` 的模型；`yf run --model` 只覆盖 Driver 模型，不改 Worker 模型）。不支持运行中审批转发 / steer / app-server JSON-RPC；Codex 自带的 Windows `workspace-write` 沙箱允许工作区写文件与命令，但可能拦截本地回环网络与部分进程/临时目录清理，因此 Codex 在沙箱内自跑含回环测试的 `pnpm test` 可能失败——最终结论以沙箱外独立验证器的 EvidenceBundle 为准。
- **Claude Code Worker 为一次性非交互执行**：调用 `claude -p --output-format stream-json --verbose --dangerously-skip-permissions`（prompt 经 stdin 传入，避免 Windows `.cmd` 换行参数限制），把 `system/assistant/user/result` 事件归一化为工具卡片、摘要、usage（tokens）与失败状态。模型由 `models.claude` 控制，缺省 `inherit`（沿用本机 Claude Code 自己的配置/模型，不传 `--model`）；设成具体模型 id 时才追加 `--model <id>`；超时由 `limits.claudeTimeoutSec` 控制（默认 1200s）；`yf run --model` 同样只覆盖 Driver 模型。`--dangerously-skip-permissions` 用于让 Claude Code 能在隔离 attempt worktree 内无人值守地读写与运行命令，但它**不是 OS 级沙箱**，且本适配器不支持运行中审批转发 / steer；系统会在 Worker 结束后用独立验证器执行命令并做范围检查，越界改动判 `needs_review`。子进程环境会剥离 `OPENCODE_API_KEY` 等无关凭据以及宿主嵌套的 `CLAUDECODE`/`CLAUDE_CODE_ENTRYPOINT`/`CLAUDE_CODE_SSE_PORT` 运行时标记，但保留 Claude Code 自有的 `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`CLAUDE_CODE_OAUTH_TOKEN` 与 `CLAUDE_CONFIG_DIR`，因此只应在可信本机仓库中使用。
- **Pi Worker 为一次性非交互执行**：调用 `pi --mode json -p --no-session --no-approve [--model <id>]`（prompt 经 stdin 传入；`PiWorkerRunner` 嵌入选项 `approveProject: true` 可改用 `--approve` 信任项目级 `.pi` 配置/扩展），把 JSONL 的 `session`、`assistant` 文本增量、`message_end`（usage 按多轮累加）、`tool_execution_start/end`、`auto_retry_*`、`agent_settled` 归一化为工具卡片、摘要、tokens 与失败状态；`stopReason=error/aborted/length/deferred` 即使在 JSON 模式下退出码为 0 也会判为失败。模型由 `models.pi` 控制，缺省 `inherit`（沿用本机 Pi 自己的配置/默认模型，不传 `--model`；本机实测为 `opencode-go/kimi-k3.1-pro`）；设成具体模型 id 时才追加 `--model <id>`；超时由 `limits.piTimeoutSec` 控制（默认 1200s）。Pi 官方说明其**没有内置权限系统/沙箱**，本适配器默认 `--no-approve` 不加载信任受限的项目级 `.pi` 扩展，但仍继承用户权限并只依赖隔离 attempt worktree + 独立验证器 + 范围检查兜底，只应在可信本机仓库中使用；子进程会剥离无关凭据（如 `GH_TOKEN`/`NPM_TOKEN`），同时保留 Pi 文档列出的各 provider 凭据环境变量（如 `OPENCODE_API_KEY`、`ANTHROPIC_API_KEY`、`DEEPSEEK_API_KEY`）与 `PI_*` 配置变量。不支持运行中审批转发 / steer / RPC 交互会话（后续如需再基于 `pi --mode rpc` 扩展）。
- **审批白名单与会话/权限信封**：`[s]` 仍只对本会话同类命令生效；需要跨会话免审批时用 `yf policy allow` 写入项目级 `.yf/policy.yaml`（只接受非危险命令类），或在任务计划的 `permissions.allowedCommands` 中声明并随 PlanCard 一次批准。危险命令（递归删除、`git push`、下载即执行等）永远逐条询问、不会被任何白名单放行；复合命令、带选项开关的命令不会进入命令类白名单（对非危险复合命令输入 `[s]` 等价于本次允许一次）。任务 `permissions.allowProtectedPaths` 可精确移除 `mustNotEdit` 中的同名保护项（如 `package.json`），使该任务在范围内修改它且范围检查通过；未声明的受保护路径仍被判越界/需人工确认。
- **网络权限仅声明**：`permissions.network`（`off` / `allowlist` / `on`）会写入并展示在冻结合同中，但 S1 尚未实现网络隔离或代理强制执行。
- **批量车队（yf inbox）边界**：默认 ceiling 只包含 `.yf/project.yaml` 命名命令的命令类；要允许任务改受保护路径需显式 `--allow-protected`，要允许非 off 网络声明需 `--allow-network`，额外命令类用 `--allow-commands`。计划/Worker 审批越界会立即把该条目置为 `needs_you`（保留 run/attempt/worktree/证据，不阻塞其他条目）。并发 2 仅在全部 queued 条目 `pathsHint` 非空且两两不重叠时启用，否则自动降级 1 并写入报告原因。预算按 active 时间（wall − humanWait）判定，耗尽后未开始条目保持 queued 并在报告标 `budget_exhausted`；`--max-cost-usd` 因订阅制费用 unknown 仅提示不强制。集成 worktree 全量 `test` 失败会标 `integration_test_failed` 但不自动回滚已合并条目。
- **失败自动重试与计程**：`~/.yf/config.yaml` 的 `retry` 默认 `{ maxAutoRetries: 1, fallbackToNative: true }`；仅对证据 `verdict=error`（Worker 异常/超时/缺失 CLI/setup 失败/验证基础设施错误）自动重试，外部 Worker（Codex / Claude / Pi）失败时在 `fallbackToNative=true` 下优先回退 native runner（合同不改，attempt/evidence 如实记录 workerKind），`rejected`（代码/测试失败）不自动重试；第二次仍 error 正常交回 Driver/用户。Driver/Worker token 分别累计并写入 `FlightState.usage`、`ConvoyResult.usage`、`runs show` 摘要与 BatchReport；人工等待（计划/结果确认、ask_user、审批）计入 `humanWaitMs` 并从 `activeMs` 与预算中扣除；美元费用仍为 `unknown`（订阅制）。
- **订阅制费用**：OpenCode Go 套餐只记录 token 用量，美元费用标 `unknown`，不做精确计费；Driver 与 Worker 的 token 分别累计展示（ResultCard 显示当前 attempt 的 Worker tokens）。
- **S2 证据门禁边界**：L1 仅 bugfix，基线红/参考绿/flaky 降级规则如实记录；L2 需 `verificationLevel="l2"`，Test Author 默认同模型独立会话 T0（`models.testAuthor` 可换模型记 T1），hidden 门禁存 `~/.yf/gates/` 不进入 Worker；`project.yaml.riskPaths` 命中需人工 override；`yf attest` 不做远程 PR API/自动 push/签名；`verification.testSlimming` 默认关闭，仅 Vitest/Jest/Go，任何不确定回退全量且 on-merge 必须全量 `test` 通过才合并。
- **无 `git push` / 自动改主分支**：合并只进入本地集成分支 `yf/integration/<runShort>`，需手动 `git merge` 到目标分支。
- **依赖外部 CLI**：模型调用依赖 OpenCode Go 的 OpenAI 兼容端点；Codex Worker 依赖本机已安装并登录的 `codex` CLI（以及 Windows 沙箱可用）；Claude Worker 依赖本机已安装并登录/配置好的 `claude` CLI（或配置 `models.claude` 指定模型）；Pi Worker 依赖本机已安装并登录/配置好的 `pi` CLI（或配置 `models.pi` 指定模型）。`config.worker.default` 可设为 `native`、`codex`、`claude`、`pi` 或 `auto`（`auto` 跟随配置默认的具体 Worker，否则 `native`）。

## 开发与验证

```bash
pnpm install     # 安装依赖
pnpm test        # vitest run
pnpm typecheck   # tsc -p tsconfig.json --noEmit
```

## 桌面端 Workbench（Electron）

```bash
pnpm desktop     # = pnpm --filter @yfcode/desktop dev：构建渲染层并启动 Electron
```

- 主进程启动本地 `apps/server`（仅 `127.0.0.1` + 随机 token，HTTP/SSE），渲染进程通过 token 鉴权访问，不直接接触 Node/文件系统。
- S3.3 Desktop MVP 已包含：项目打开、Solo Agent 对话（流式/工具卡片/审批/插话/中断）、会话列表与恢复、模型切换、右侧状态/快捷命令/最近工具、Runs & Evidence（证据/diff/IntentMap/Attestation）、Inbox & BatchReport 只读视图。
- S3.4 桌面完整驾驶舱已包含：桌面内 **启动 Convoy**（PlanCard 批准/拒绝、ResultCard 合并/override/打回/放弃/保存、Worker 审批、ask_user、实时 Driver/Worker 活动、中断）；**Inbox 操作**（新增/移除 todo、配置预算/并发/权限天花板并启动批量车队、SSE 完成自动刷新）；顶栏 **项目设置**（模型配置 & `.yf/policy.yaml` 命令白名单管理）；Runs 详情/证据/Attestation 查看。
- Convoy 启动与 Inbox 批量的 Worker 下拉已支持 `native` / `codex` / `claude` / `pi`；项目设置显示 `models.claude` 与 `models.pi`。
- 需要本机 Node 24 + 仓库内 `tsx`（开发运行版，暂未做安装包/自动更新）。如果 Electron 首次下载因本机 CA/代理失败，可用 `NODE_OPTIONS=--use-system-ca` 重新运行 electron 的 `install.js`（详见 `docs/devlog.md` S3.3）。

`pnpm test` 与 `pnpm typecheck` 也登记在本仓库 `.yf/project.yaml` 的 `commands` 中，作为 Convoy 验证阶段可引用的命令名（`test`、`typecheck`）。

## 文档入口

文档地图见 [docs/README.md](docs/README.md)。要点：

- [docs/agent-design.md](docs/agent-design.md)：定位与架构总览（第一次了解项目从这里开始）
- [docs/v4-plan.md](docs/v4-plan.md)：**唯一开发基线**（决策、协议、工具、编排、验证、CLI、配置、测试与路线）
- [docs/skeleton-tasks.md](docs/skeleton-tasks.md)：骨架里程碑与逐日任务
