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
| `yf init` | 初始化仓库：确保 git 仓库并生成 `.yf/project.yaml` | `--yes` 跳过交互确认，直接写入配置 |
| `yf solo [goal...]` | Solo 模式：原生 Agent（Worker 座位）在当前仓库就地编码，逐工具审批 | `--model <id>` 覆盖模型；不带 `goal` 时进入交互式多轮 REPL（`/new` 新会话、`/exit` 退出） |
| `yf run <goal...>` | Convoy 模式：Driver 只读规划并冻结任务合同（可含预授权信封），Worker 在隔离 worktree 执行，验证后交付证据 | `--worker <kind>` 指定 Worker 类型（`native` 或 `codex`）；`--model <id>` 覆盖 Driver 模型 |
| `yf runs` | 列出本仓库的 Runs | — |
| `yf runs show <runId>` | 查看某个 Run 的状态、证据与事件时间线 | — |
| `yf resume <runId>` | 从持久化 FlightState 恢复未完成的 Run（处理待确认 PlanCard/ResultCard，并以中立简报启动全新 Driver 会话） | `--model <id>` 在轮次边界换脑继续驾驶（省略则沿用原模型） |
| `yf diff <attemptId>` | 输出某个 Attempt 证据中保存的逐行 diff 全文（ResultCard 决策时也可输入 `v` 查看） | — |
| `yf policy list` | 列出 `.yf/policy.yaml` 中持久化的项目级免审批命令类 | — |
| `yf policy allow <classes...>` | 把一个或多个非危险命令类加入 `.yf/policy.yaml`（如 `"npm test"`），新会话自动放行 | 命令类形如 `"pnpm test"` / `"pytest"`，1–2 个 token、不能带选项开关或 shell 链接 |
| `yf policy revoke <classes...>` | 从 `.yf/policy.yaml` 移除命令类 | 同上 |

示例：

```bash
pnpm yf init --yes
pnpm yf solo "修复 xxx 的失败测试"
pnpm yf solo
pnpm yf run "修某个测试" --worker native
pnpm yf runs
pnpm yf runs show <runId>
pnpm yf resume <runId> --model deepseek-v4.1-flash-fast
pnpm yf diff <attemptId>
pnpm yf policy allow "pnpm test"
pnpm yf policy list
```

> 说明：模型调用走 OpenAI 兼容的 `ModelGateway`，默认 provider 为 OpenCode Go（默认模型 `deepseek-v4.1-flash`）；需要设置环境变量 `OPENCODE_API_KEY`，或在 `~/.yf/config.yaml` 的 `provider.openai-compatible.apiKey` 中填写（见 `packages/core/src/config.ts`）。未实现的命令/特性不在本文档承诺范围内。

## 已知限制（S1 阶段）

- **单用户本地 CLI**：Web Crew Chat / 驾驶舱、试驾、自治度旋钮、L1/L2 红灯门禁、能力卡路由等属于后续阶段，尚未实现。
- **worktree setup 缓存仅覆盖 node_modules**：同一仓库依赖声明（lockfile/workspace 清单）与 setup argv 不变时，后续 Attempt 从 `~/.yf/setup-cache/<repoHash>/<key>/` 恢复根及 workspace 包内的 `node_modules` 并跳过 setup 命令；恢复失败自动回退执行 setup。不处理 Python/Go 等虚拟环境，S1 暂未提供 `yf cache` 自动清理/配额命令。
- **ResultCard 不内嵌完整 diff**：卡片展示改动统计、命令退出码、范围检查、tokens 与证据 ID；决策提示中输入 `v` 可查看逐行 patch 后继续 `m/r/d/s`，也可随时运行 `yf diff <attemptId>`。
- **Codex Worker 为一次性非交互执行**：默认模型由 `~/.yf/config.yaml` 的 `models.codex` 指定，缺省 `opencode-go/deepseek-v4.1-flash`（OpenCode Go 套餐里的 DeepSeek V4.1 Flash，通过 `codex exec -m` 传入；设成 `inherit` 则沿用 Codex 自身 `~/.codex/config.toml` 的模型；`yf run --model` 只覆盖 Driver 模型，不改 Worker 模型）。不支持运行中审批转发 / steer / app-server JSON-RPC；Codex 自带的 Windows `workspace-write` 沙箱允许工作区写文件与命令，但可能拦截本地回环网络与部分进程/临时目录清理，因此 Codex 在沙箱内自跑含回环测试的 `pnpm test` 可能失败——最终结论以沙箱外独立验证器的 EvidenceBundle 为准。
- **审批白名单与会话/权限信封**：`[s]` 仍只对本会话同类命令生效；需要跨会话免审批时用 `yf policy allow` 写入项目级 `.yf/policy.yaml`（只接受非危险命令类），或在任务计划的 `permissions.allowedCommands` 中声明并随 PlanCard 一次批准。危险命令（递归删除、`git push`、下载即执行等）永远逐条询问、不会被任何白名单放行；复合命令、带选项开关的命令不会进入命令类白名单（对非危险复合命令输入 `[s]` 等价于本次允许一次）。任务 `permissions.allowProtectedPaths` 可精确移除 `mustNotEdit` 中的同名保护项（如 `package.json`），使该任务在范围内修改它且范围检查通过；未声明的受保护路径仍被判越界/需人工确认。
- **网络权限仅声明**：`permissions.network`（`off` / `allowlist` / `on`）会写入并展示在冻结合同中，但 S1 尚未实现网络隔离或代理强制执行。
- **订阅制费用**：OpenCode Go 套餐只记录 token 用量，美元费用标 `unknown`，不做精确计费；Driver 与原生 Worker 的 token 分别记录在各自会话/证据中。
- **无 `git push` / 自动改主分支**：合并只进入本地集成分支 `yf/integration/<runShort>`，需手动 `git merge` 到目标分支。
- **依赖外部 CLI**：模型调用依赖 OpenCode Go 的 OpenAI 兼容端点；Codex Worker 依赖本机已安装并登录的 `codex` CLI（以及 Windows 沙箱可用）。

## 开发与验证

```bash
pnpm install     # 安装依赖
pnpm test        # vitest run
pnpm typecheck   # tsc -p tsconfig.json --noEmit
```

`pnpm test` 与 `pnpm typecheck` 也登记在本仓库 `.yf/project.yaml` 的 `commands` 中，作为 Convoy 验证阶段可引用的命令名（`test`、`typecheck`）。

## 文档入口

文档地图见 [docs/README.md](docs/README.md)。要点：

- [docs/agent-design.md](docs/agent-design.md)：定位与架构总览（第一次了解项目从这里开始）
- [docs/v4-plan.md](docs/v4-plan.md)：**唯一开发基线**（决策、协议、工具、编排、验证、CLI、配置、测试与路线）
- [docs/skeleton-tasks.md](docs/skeleton-tasks.md)：骨架里程碑与逐日任务
