# YFcode 开发规划 v4：Native-First Convoy（骨架基线）

> 状态：v4 开发基线（经多轮设计质询后确认，2026-12-29）  
> 适用项目：YFcode（命令 `yf`，工作目录 `D:\YFcode`）  
> 取代关系：本文取代 `docs/reference/v3-three-innovations-plan.md` 成为唯一开发基线；v3 仅作源码考据与创新储备归档，与本文冲突之处一律以本文为准。  
> 配套文档：[agent-design.md](agent-design.md)（定位与架构总览）、[skeleton-tasks.md](skeleton-tasks.md)（骨架逐日任务与验收清单）、[adr/0001-v4-positioning-and-skeleton.md](adr/0001-v4-positioning-and-skeleton.md)（决策记录）、[reference/source-audit-2026-12.md](reference/source-audit-2026-12.md)（源码核对与环境事实）。

---

## 0. 摘要

**YFcode 是一个本地优先、模型无关的原生编码 Agent + Agent 车队工作台。**

- **一个引擎，两个座位**：自研薄 AgentLoop 是唯一引擎。`Driver` 座位只读仓库 + 只拿编排工具，代码层面物理不能改文件；`Worker` 座位才有写权限（Solo 就地写、Convoy 在独立 worktree 写）。
- **驾驶员可换脑**：目标、计划、合同、证据引用、未决问题构成一份持久、模型无关的"飞行状态（FlightState）"。任意已配置的模型都能接手同一趟任务继续开；计划不随模型走。
- **外部 Agent 是一等 Worker**：骨架先接 Codex（`codex exec --json`），后续再加 Claude Code / ACP / PTY。
- **证据门禁是地基**：Worker 自述不是证据；只有独立执行的验证命令 + 范围检查产生的 `EvidenceBundle` 才能把结果标为 `verified`。

**第一个里程碑（2–3 周，由编码代理在 `D:\YFcode` 直接实现）**：CLI 优先、原生 Windows 优先的"可走通骨架"。收件箱、试驾、三档自治度、第二意见、验证瘦身、L1 隐藏门禁、MCP 工具桥、Web 界面、外部 Agent 当 Brain **一律不进骨架**（见 §19）。

### 0.1 骨架完成标准（四条硬标准，演示不了就不算完）

1. `yf solo "小改动"`：原生 agent 在当前仓库就地改文件、逐工具审批、给出 diff。
2. `yf run "修某个测试"`：原生 Driver（OpenCode Go 模型）只读看仓库 → 出 Plan + TaskContract → 用户确认 → 派给 **Codex Worker**（worktree）或 **原生 Worker**（同一引擎、另开写座位、worktree）→ 独立跑验证命令 + 范围检查 → 终端出证据结果卡 → 用户接受并合并或打回。
3. 换脑续驾：同一趟 run 用 `--model` 换一个模型继续驾驶，状态不丢（招牌能力的最小证明）。
4. Driver 会话尝试写文件/越权工具被代码拒绝，并留下事件记录。

---

## 1. 已定决策（不可静默推翻）

| # | 决策 | 结论 |
|---|---|---|
| D1 | 首发用户与场景 | 先服务独立开发者本人；王牌场景"说一句目标 → 车队干 → 带可复核证据回来"。团队、非开发者、企业不在 v1。 |
| D2 | 产品主角 | **Native Runtime 是主角和默认 Driver Brain**；Codex 是一等外部 Worker；外部 Agent 当 Brain、零 API key 路径是后续可选，不是骨架条件。 |
| D3 | 角色纯粹 | Driver 座位代码级只读（工具注册表里没有写/执行工具）；"驾驶员自己干" = 同模型另开 Worker 座位。 |
| D4 | 交互与平台 | CLI 优先，Web Crew Chat 后置；原生 Windows 优先（本机 `claude`、`codex` 原生安装，WSL 里没有 Ubuntu 发行版），WSL 可选。 |
| D5 | 引擎路线 | 自写薄 AgentLoop + 自家 ModelGateway；模型接入层用成熟 MIT 库（首选 Vercel AI SDK Core，备选 pi-ai）；不 fork pi/opencode/DSH。 |
| D6 | 模型接入 | 先做 OpenAI 兼容协议；默认 provider 为用户的 OpenCode Go 套餐：`baseUrl = https://opencode.ai/inference/go/openai/v1`、key 来自 `OPENCODE_API_KEY` 或 `~/.yf/config.yaml`、默认模型 id `deepseek-v4.1-flash`（DeepSeek V4.1 Flash 1214）；`models.driver` / `models.worker` 分角色可配。订阅制：记 token 用量、美元标 `unknown`，按 Go 套餐 rolling/weekly/monthly 额度理解。 |
| D7 | 第一个外部 Worker | Codex。骨架走非交互 `codex exec --json -s workspace-write -c 'approval_policy="never"' --cd <worktree> -m <models.codex> -`（默认模型 `opencode-go/deepseek-v4.1-flash` 即 DeepSeek V4.1 Flash；`models.codex: inherit` 则不传 `-m` 沿用 Codex 自身配置；prompt 经 stdin 传入；实测 0.180.0 的 `exec` 不接受 `-a`）；不接 app-server、运行中审批转发、steer。 |
| D8 | Driver 编排形态 | 进程内原生 tool-calling：编排工具直接注册进自家 AgentLoop，与 Worker 工具同一套审批/事件管线；MCP server / CLI 桥 / structured-output 降级移出骨架。 |
| D9 | 招牌创新 | **可换脑续驾 + 驾驶员不碰代码**；证据门禁是地基。 |
| D10 | Solo vs Convoy | Solo 在当前仓库就地写；Convoy 的 Worker 一律在独立 worktree 写。 |
| D11 | 事件内核 | SQLite 单文件同事务写事件 + 关键投影；会话/log JSONL；artifact 内容寻址文件。**不做** outbox lane、幂等回执表、崩溃重放；进程挂了进行中的 attempt 标 `interrupted`。 |
| D12 | 验证档位 | 骨架只做 L0：冻结的 test/lint 命令 + 范围检查；无命令只有人工确认，不显示 verified。L1/L2/L3、瘦身、隐藏门禁后置。 |
| D13 | 审批手感 | 见 §13：仓库内读写/白名单命令顺滑，危险动作永远确认；无三档自治度切换、无审批学习。 |
| D14 | 自举靶场 | `D:\YFcode` 自己：初始化 git + TS 工程 + 测试，骨架跑通后用它给自己的小需求派活。 |

---

## 2. 定位与参考产品·借什么

**一句话**：能自己下场写代码的原生 Agent，也能坐进驾驶座、把活派给别的 Agent，并且始终拿着方向盘、交付可复核的证据。

源码研读的结论按"对 v4 设计真正有用的部分"重新收敛如下（详细核对与修正见 [reference/source-audit-2026-12.md](reference/source-audit-2026-12.md)，原始索引见归档 v3 第 2 章与附录 A）：

| 参考 | 真正借用的机制 | 落到 v4 的位置 |
|---|---|---|
| pi | 小而稳的 Agent 循环与可拦截点（before/after tool call、prepareNextTurn、steer/follow-up、abort）；树状 JSONL 会话、压缩只改投影不改历史 | §6 Engine/AgentLoop、会话落盘 |
| DeepSeek Harness | "模型可见即可从日志重建"；能力接缝拆分（SandboxPolicy / Approval / WorkspaceChanges）；外部 subagent 只回最终答案 + 安全诊断；审批 fail-closed | §6、§8、§14 |
| opencode | prompt 先落盘入 inbox 再调度；工具结果三分（output/content/metadata）；权限 override + fallback；`/goal` judge 只是同会话 LLM 提醒，不算独立验证 | §8 会话落盘、§11、§14 |
| T3 Code | Orchestrator 只决策、事务写事件+投影；能力"只声明真正支持的、绝不模拟缺失的权限模式"；checkpoint 恢复必须隔离 worktree；adapterContract + fixtures 经真实编排器重放 | §14（骨架只取最小集）、§9、§18 |
| Alma | Lead/Worker 角色分离靠**工具层强制**（`leadToolGate`/`leadBashRefusal` 只在 Alma chat 内硬约束；herdr 靠 hook+提示词且 fail-open）；报告要写"跑了什么、看到了什么"；shadow checkpoint 思路（后置） | §3 角色纯粹、§13 工具策略 |
| Claude Code / Codex | 成熟的 headless 结构化协议（`claude -p` stream-json / Codex `exec --json`、app-server）；权限模式与 hooks；sandbox；子 Agent/worktree 等原生能力 | §9 Codex Worker（后续 Claude Code） |

**不借的**：把 PTY 屏幕解析当主通道；把主 Agent 锁死为"只规划不干活"；让所有 worker 聊天记录回流主上下文；没有隔离地共享同一 checkout；把 LLM 自评当验证证据；把未验证假设写进承诺。

---

## 3. 核心概念

| 术语 | 含义 |
|---|---|
| **Engine（引擎）** | 自研薄 AgentLoop：消息、流式模型调用、工具调用、取消、steer/follow-up、会话落盘。 |
| **Seat（座位）** | 引擎运行时的角色配置，决定系统提示、可用工具集、写入范围与审批策略。骨架只有 `driver`、`worker` 两个座位。 |
| **Driver（驾驶员）** | `driver` 座位的模型会话：只读仓库、只拿编排工具，负责理解目标、出计划、派工、读证据、汇报、建议合并。 |
| **Worker** | `worker` 座位的执行者：原生 Worker（同一引擎）或外部 Worker（Codex）。 |
| **Solo** | 不走驾驶员，直接让原生 Worker 在当前仓库就地编码；逐工具审批；给 diff，不产出 EvidenceBundle。 |
| **Convoy** | Driver 规划并派单、Worker 在独立 worktree 执行、验证器独立验证、产出 EvidenceBundle、用户决定合并/打回。 |
| **Run** | 一次顶层目标及其全部产物；绑定一份 FlightState。 |
| **TaskContract** | 冻结的派工合同：目标、范围、验证命令、Worker、预算。Driver 只能引用已冻结合同派单。 |
| **Attempt** | 某 Worker 对合同的一次尝试（重做产生新 Attempt，共享合同）。 |
| **FlightState** | 模型无关的"飞行状态"：目标、阶段、计划/合同、尝试与证据引用、决策、未决问题、下一步。换脑续驾的唯一依据。 |
| **EvidenceBundle** | 一次 Attempt 的证据包：base/head、diff 引用、验证命令结果、范围检查、判定。Worker 自述不是证据。 |
| **Brain swap（换脑）** | 在 Driver 轮次边界把当前 Run 交给另一个已配置模型继续驾驶；旧会话归档，新会话只拿 FlightState 简报。 |

---

## 4. 总体架构

```text
┌──────────────────────────────────────────────────────────────┐
│  CLI（apps/cli）  yf init / solo / run / resume / runs       │
└───────────────────────────┬──────────────────────────────────┘
                            │ 进程内调用
┌───────────────────────────▼──────────────────────────────────┐
│  编排与交互（orchestrator）                                     │
│  RunState · FlightState · 审批交互 · PlanCard/ResultCard 渲染   │
│  Contract 冻结 · Dispatch · Verifier v0 · Integrator · Drive    │
├──────────────────────────────────────────────────────────────┤
│  Workspace            │  Engine（一个引擎，两个座位）            │
│  git init/worktree    │  AgentLoop + ModelGateway + ToolPolicy │
│  commit/diff/scope    │  ├─ driver 座位：只读 + 编排工具        │
│                       │  └─ worker 座位：读写 + shell           │
├───────────────────────┴──────────────────────────────────────┤
│  Codex Adapter（`codex exec --json`）→ 外部 Worker              │
├──────────────────────────────────────────────────────────────┤
│  Core：Ledger（SQLite WAL）· JSONL 会话 · Artifact Store       │
└──────────────────────────────────────────────────────────────┘
```

**骨架工程结构（pnpm workspace，TypeScript strict + ESM，Node ≥ 22；本机 24.13）**：

```text
D:\YFcode\
  package.json  pnpm-workspace.yaml  tsconfig.base.json  vitest.config.ts
  apps/
    cli/                 # yf 命令、REPL、审批/卡片终端渲染
  packages/
    contracts/           # zod schema + 类型 + frozenDigest/digest 规范化
    core/                # SQLite ledger、投影、artifact store、会话 JSONL、id/clock/redactor
    engine/              # ModelGateway、AgentLoop、工具注册表、ToolPolicy、seat 配置
    workspace/           # git 封装、worktree、提交收集、diff、范围检查
    orchestrator/        # Run/FlightState、Driver 工具、Contract、Dispatch、Verifier v0、Integrator
    adapter-codex/       # Codex Worker 适配器（exec --json + fixture replay）
  fixtures/              # 临时 git 仓库夹具、fake 模型脚本、录制 JSONL
  docs/
```

依赖方向：`contracts` 无内部依赖；`core` 只依赖 `contracts`；`engine/workspace/adapter-codex` 依赖 `contracts/core`；`orchestrator` 组合下层；`apps/cli` 只做交互与展示。编排层不按 provider 名字写业务分支。

---

## 5. 核心协议（TypeScript 示意，以 `packages/contracts` 的 Zod 实现为准）

### 5.1 TaskContract

```ts
export interface TaskContract {
  id: string                       // contract_<taskId>_v1
  runId: string
  taskId: string
  version: 1
  title: string
  goal: string                     // 业务目标，简洁、可验证
  taskType: 'bugfix' | 'feature' | 'refactor' | 'tests' | 'docs' | 'chore'
  baseCommit: string               // Run 创建时冻结的提交
  inputs: { brief: string; files?: string[] }   // 给 Worker 的最小必要上下文
  scope: {
    allowedPaths: string[]         // 相对仓库根的 glob（picomatch）
    mustNotEdit: string[]          // 合同自带 + project.yaml.protectedPaths
  }
  verification: { commands: string[] }          // 引用 .yf/project.yaml 的命名命令
  worker: { kind: 'native' | 'codex' | 'auto' }
  budget: { maxSteps?: number; maxMinutes?: number }
  createdAt: string
  frozenDigest: string             // 规范化 JSON（不含本字段）的 sha256
}
```

规则：合同冻结后不可改；要改目标/范围/验证命令必须产生新合同（新 `version` / 新 `contractId`）并留事件。`task_dispatch` 只接受已冻结合同。`verification.commands` 只接受 `project.yaml` 中已定义的命名命令，不接受任意 shell 字符串。

### 5.2 Driver 计划提交与冻结

```ts
export interface PlanTaskDraft {
  taskId: string                   // T1, T2...
  title: string
  goal: string
  taskType: TaskContract['taskType']
  brief: string
  files?: string[]
  allowedPaths: string[]
  mustNotEdit?: string[]
  verificationCommands: string[]   // 引用命名命令；骨架默认 ["test"]，可加 "lint"
  workerKind?: 'native' | 'codex' | 'auto'
}
export interface PlanDraft {
  summary: string
  tasks: PlanTaskDraft[]           // 骨架只支持恰好 1 个任务（多任务与依赖图留到 S1）
}
```

`plan_submit` 工具收到 `PlanDraft` 后：Zod 校验 → 合并 `protectedPaths` → 生成合同草案（`frozenDigest` 待用户确认）→ CLI 渲染 **PlanCard** 并等用户 `[y]确认 / [n]拒绝并附原因` → 确认后 `contract.frozen` 落库、返回合同摘要给 Driver；拒绝则把原因作为工具结果返回。**合同只在这一个入口冻结。**

### 5.3 DeliverableEnvelope

```ts
export interface DeliverableEnvelope {
  contractId: string
  attemptId: string
  status: 'done' | 'failed' | 'cancelled' | 'interrupted'
  workerKind: 'native' | 'codex'
  branch: string
  worktreePath: string
  baseCommit: string
  headCommit?: string
  commits: string[]
  changedFiles: Array<{ path: string; status: 'added' | 'modified' | 'deleted' | 'renamed'; additions: number; deletions: number }>
  summary: string                  // Worker 收尾自述：仅作参考，不作为证据
  sessionId?: string
  rawLogRef?: string               // Codex JSONL 原始输出等 artifact
  tokens?: { input?: number; output?: number }
  durationMs: number
  finishedAt: string
}
```

`changedFiles`/`commits`/`headCommit` 一律由系统从 git 计算并覆盖；Worker 自述不采信。

### 5.4 EvidenceBundle

```ts
export interface CommandResult {
  name: string                     // project.yaml 中的命令名
  argv: string[]
  exitCode: number | null
  timedOut: boolean
  durationMs: number
  logRef: string                   // artifact://sha256/...
  stdoutTail?: string              // 供卡片/Driver 摘要用（截断）
  stderrTail?: string
}
export interface EvidenceBundle {
  id: string
  digest: string                   // 规范化 JSON（不含本字段）的 sha256
  schemaVersion: 1
  runId: string; taskId: string; attemptId: string
  contractDigest: string
  baseCommit: string; headCommit: string; branch: string
  diffRef: string                  // patch artifact
  changedFiles: DeliverableEnvelope['changedFiles']
  verification: {
    workspace: 'attempt-worktree@headCommit'    // 骨架口径，见 §11
    commands: CommandResult[]
    scopeCheck: { withinAllowed: boolean; violations: string[]; touchedProtected: string[] }
    infraError?: string
    verdict: 'pass' | 'fail' | 'needs_review' | 'error'
    startedAt: string; endedAt: string
  }
  verdict: 'verified' | 'rejected' | 'needs_review' | 'error'
  cost: { tokensIn?: number; tokensOut?: number; usd?: number }   // 订阅制下 usd 通常为 undefined → unknown
  createdAt: string
}
```

**判定规则（骨架 L0）**：

| 条件 | verdict |
|---|---|
| 有合法提交、`scopeCheck.withinAllowed`、所有命令 `exitCode === 0` 且无超时 | `verified` |
| 有命令失败或超时、空改动、非法提交 | `rejected` |
| 范围越界、触碰受保护路径、无可用验证命令（仅人工确认） | `needs_review` |
| 环境/基础设施错误（spawn 失败、依赖缺失等，`infraError` 非空） | `error`（不算 Worker 失败，修复后可重跑验证） |

骨架**没有** L1 红灯、瘦身、隐藏门禁、多模型评审；“verified”只表示“合同里冻结的命令在提交上全绿且范围干净”，ResultCard 必须把跑了什么命令、退出码多少写出来。

---

## 6. ModelGateway

- 接口：`chat({ model, messages, tools, signal, maxTokens? }) → AsyncIterable<ModelEvent>`；事件含 `text-delta`、`reasoning-delta`、`tool-call`（id/name/input）、`usage`、`finish`。
- 首个实现：`openai-compatible`，内部用 Vercel AI SDK Core（`ai` + `@ai-sdk/openai-compatible`）。默认 `baseUrl = https://opencode.ai/inference/go/openai/v1`，`apiKey` 取 `OPENCODE_API_KEY` 或 `~/.yf/config.yaml` 的 provider 配置（环境变量优先）；两者都没有时，启动即给出明确指引并退出，不静默失败。
- 默认模型：`deepseek-v4.1-flash`（Driver 与原生 Worker 同用，可分别配置）。配置允许任意 OpenAI 兼容 `baseUrl` + 模型 id。
- 重试：仅对 429/5xx/网络中断做最多 2 次指数退避；取消（AbortSignal）不重试。错误归类：`auth` / `rate_limit` / `quota` / `network` / `model_error` / `protocol`。
- 计量：若返回 usage 则记 `tokensIn/tokensOut`；费用记 `usd: undefined`（unknown）。不推算假费用。
- 安全：key 绝不进日志/事件/artifact；请求与响应消息内容写入会话 JSONL 前过 redactor。
- **实测风险**：Go 套餐的 key 是否需要额外组织头、模型工具调用质量，在第一个真实 smoke 里验证（见 §20）。

---

## 7. Engine：AgentLoop 与两个座位

### 7.1 AgentLoop

- 循环：组装上下文 → 调 `ModelGateway` 流式产出 → 若有工具调用则按序执行工具、追加结果 → 继续 → 直到无工具调用、或达到 `maxSteps`/取消/模型报错。
- 拦截点：`beforeToolCall`（ToolPolicy 校验/审批/范围）、`afterToolCall`（截断/存 artifact/生成摘要）、`beforeRequest`（上下文修建）、`onTurnEnd`。
- 输入队列：`steer`（插队到当前步之间）与 `followUp`（本轮结束后排队）；`interrupt()` 通过 AbortSignal 取消当前模型请求与工具执行。骨架 CLI 不暴露运行中 steer，但引擎 API 与测试覆盖。
- 上下文修建：旧工具输出超出阈值时替换为"摘要 + artifact 引用"；原始记录不删。骨架不做 LLM 摘要。
- 会话落盘：`~/.yf/sessions/<sessionId>.jsonl`，每行一条事件（`session.started`、`turn.started`、`model.request`、`model.response`、`tool.called`、`tool.result`、`approval.*`、`turn.completed`、`session.closed`）。**模型可见内容必须能从 JSONL 重建。**
- 预算：`maxSteps`（driver 默认 40、worker 默认 80）、`maxMinutes`（可选）；超限终止本轮并标记原因。

### 7.2 座位定义（角色纯度的落点）

| | `driver` 座位 | `worker` 座位（原生） |
|---|---|---|
| 系统提示 | 你是驾驶员：理解目标、出计划、签合同、派单、读证据、如实汇报 | 你在合同范围内实现并自测；只信命令结果 |
| 注册工具 | `repo_read` `repo_glob` `repo_grep` `plan_submit` `task_dispatch` `evidence_read` `ask_user` | `read_file` `write_file` `edit_file` `glob` `grep` `bash` |
| 写入能力 | **无**：注册表里没有写/编辑/shell 工具；模型若吐出未注册工具名，引擎直接拒绝并记 `tool.rejected` | 受限：路径检查 + 审批策略 |
| 工作目录 | 用户仓库根本身（只读） | Solo：仓库根；Convoy：attempt worktree |
| 会话持久化 | `~/.yf/sessions/<driverSessionId>.jsonl` | `~/.yf/sessions/<workerSessionId>.jsonl` |

**强制点**：座位只决定把哪些工具 schema 交给模型、以及执行器里有没有对应实现。Driver 会话里不存在任何写文件或执行 shell 的代码路径，不依赖提示词自律。两个座位不共享会话与上下文。

### 7.3 工具清单

**Driver（只读 + 编排）**

| 工具 | 输入（zod） | 行为 |
|---|---|---|
| `repo_read` | `{ path, startLine?, endLine? }` | 读仓库内文本文件；路径必须留在 repoRoot 内；超长截断并给行号。 |
| `repo_glob` | `{ pattern, maxResults? }` | 按 glob 列文件（忽略 `.git`、`node_modules`、`.yf` 之外可配）。 |
| `repo_grep` | `{ pattern, glob?, maxResults? }` | 文本/正则搜索，返回 `file:line: text`。 |
| `plan_submit` | `PlanDraft` | 生成合同草案 → 渲染 PlanCard → 等待用户确认/拒绝 → 冻结合同或返回拒绝原因。 |
| `task_dispatch` | `{ taskId, feedback? }` | 只接受已冻结且未完成/允许重做的任务；同步执行到 Attempt + 验证完成，返回结果摘要（verdict、改了哪些文件、命令通过情况）。 |
| `evidence_read` | `{ attemptId }` | 返回该 Attempt 的 EvidenceBundle 摘要 + diff 统计 + 失败命令尾部输出（截断）。 |
| `ask_user` | `{ question, options? }` | 向用户提问并等待回答（终端卡片）。 |

**Worker（原生，读写 + shell）**

| 工具 | 输入 | 行为 |
|---|---|---|
| `read_file` | `{ path, offset?, limit? }` | 读工作区内文件（带行号）。 |
| `write_file` | `{ path, content }` | 新建/覆盖；只能写写入范围内路径。 |
| `edit_file` | `{ path, oldString, newString, replaceAll? }` | 精确字符串替换；`oldString` 必须唯一匹配（除非 `replaceAll`）。 |
| `glob` / `grep` | 同上 | 工作区内查找。 |
| `bash` | `{ command, timeoutSec? }` | 平台 shell：Windows 用 `powershell.exe -NoProfile -NonInteractive -Command`，其它平台 `/bin/bash -lc`；cwd 为工作目录；输出截断；超时杀进程树。 |

**Worker 系统提示要点**：把合同（目标、allowedPaths、mustNotEdit、验证命令名）与 `AGENTS.md`（存在则取前 8 KB）作为上下文；要求只在允许范围内改、改完自己跑相关命令、最后用简短文字总结改了什么与遗留风险。Worker 的收尾文字就是 `DeliverableEnvelope.summary`（仅参考）。

---

## 8. 编排流程与状态

### 8.1 `yf run` 主流程

```text
用户: yf run "修空输入导致 /login 500 的问题"
  │
  ├─ 创建 Run：baseCommit = 当前 HEAD；FlightState.phase = planning
  ├─ 启动 Driver 会话（driver 座位，模型 = config.models.driver 或 --model）
  │    └─ Driver 只读看代码 → 调 plan_submit(PlanDraft)
  ├─ CLI 渲染 PlanCard → 用户确认 → contract.frozen（phase = ready）
  ├─ Driver 调 task_dispatch(taskId)
  │    ├─ Orchestrator 创建 worktree + 分支（baseCommit）
  │    ├─ Worker 选择：CLI --worker > 合同 worker.kind（冻结时写入，来自 --worker 或 config.worker.default）> 配置默认；auto = native 优先、不可用回退 codex
  │    ├─ phase = working → 运行 Worker → 收集提交（§9.3）→ DeliverableEnvelope（phase = verifying）
  │    ├─ Verifier v0 跑冻结命令 + 范围检查 → EvidenceBundle（phase = result_ready）
  │    └─ 把结果摘要返回给 Driver 工具结果
  ├─ Driver 输出汇报（引用证据）
  ├─ CLI 渲染 ResultCard：改动文件、diff 统计、每条命令 + 退出码、范围检查、verdict、tokens
  └─ 用户决策：
       [m] 合并   → Integrator 把 attempt 分支 --no-ff 合入 yf/integration/<runShortId> → completed
       [r] 打回   → 输入原因；Driver 带着证据+原因进入下一轮，可再次 task_dispatch（新 Attempt）
       [d] 放弃   → cancelled
       [s] 换脑续跑 → 退出后 `yf resume <runId> --model <other>`（见 §12）
```

只有 `verdict === 'verified'` 的 Attempt 才允许 `[m] 合并`；`needs_review` 时 CLI 只能"人工确认合并"（二次确认并记 `decision.override` 事件），`rejected`/`error` 只能重做、换人或放弃。

### 8.2 运行状态（最小集）

```text
Run.status:      planning → awaiting_plan_approval → ready → working → verifying → result_ready
                          → merging → completed
                 result_ready 打回 → working（Driver 新回合，可再 task_dispatch）
                 任意活动态可 → failed | cancelled | interrupted
Task.status:     proposed → contracted → working → verifying → verified | rejected | needs_review | error → merged
Attempt.status:  created → running → submitted → verifying → verified | rejected | needs_review | error | interrupted
```

每次迁移写 `state.changed` 事件并更新投影。

### 8.3 用户决策与打回

- 合并：`git merge --no-ff yf/<run>/<task>/<attempt>` 到 `yf/integration/<runShort>`（该分支在首次合并时从 `baseCommit` 创建）；不自动 push；不改用户当前分支；CLI 打印集成分支名与合并命令。
- 打回：`decision.rework` 事件（含用户原因）；Driver 新回合收到"证据摘要 + 用户原因"；再次 `task_dispatch` 时 `feedback` 追加进 Worker 的合同简报，生成新 Attempt；旧 worktree/分支/证据保留。
- `error`（验证基础设施错误）：CLI 提供"重试验证"（对同一 headCommit 重跑），不算 Worker 失败、不消耗重做次数。

---

## 9. Worker 运行方式

### 9.1 原生 Worker

- 同一 Engine 的 `worker` 座位；新会话（独立 sessionId/JSONL），不继承 Driver 上下文；上下文只有：worker 系统提示 + `AGENTS.md` + 合同简报（目标、范围、验证命令、`feedback`）+ 起始可用说明（cwd）。
- 直接在自己的 worktree 目录（Convoy）或仓库根（Solo）读写；工具调用逐条过 ToolPolicy。
- 结束条件：模型无工具调用、`maxSteps`、取消、异常。结束后按 §9.3 收集提交。

### 9.2 Codex Worker（骨架唯一外部 Worker）

- **检测**：`codex --version`；不可用则 `task_dispatch` 报明确错误并回到 Driver/用户。
- **启动**：`codex exec --json -s workspace-write -c 'approval_policy="never"' --cd <worktree> -m <models.codex> -`，prompt 写入 stdin（实测 0.180.0 的 `exec` 子命令没有 `-a`；且 Windows `.cmd` shim 不接受含换行的命令行参数）。`models.codex` 默认 `opencode-go/deepseek-v4.1-flash`（OpenCode Go 的 DeepSeek V4.1 Flash；注意必须用带 `opencode-go/` 前缀的 Codex 模型 id，裸 `deepseek-v4.1-flash` 会被当作 OpenCode API 余额计费模型并可能 402）；设为 `inherit` 时不传 `-m`，沿用 `~/.codex/config.toml` 的模型。子进程环境剔除密钥（`OPENCODE_API_KEY` 等），并剔除宿主注入的 `CODEX_*` 运行时变量、仅保留 `CODEX_HOME`，避免嵌套在另一个 Codex 会话中时误用宿主的 provisioning 管道。
- **提示**：合同简报（goal、brief、allowedPaths、mustNotEdit、可用的验证命令名对应的 argv 文本、feedback）+ "只在该 worktree 内改动，完成后用一段话总结"。
- **输出**：stdout JSONL 原始内容存 artifact（`rawLogRef`）；按行解析事件并归一化为 `worker.event` 摘要（线程/回合开始结束、工具/命令/文件变更的 item、usage、错误）；解析不了的行保留原始文本，不致命。stderr 存 artifact。
- **收尾**：进程退出码 + 最后 assistant 消息（若有）作为 `summary`；非 0 退出 → Attempt `failed`（保留日志与 diff 供排查）；超时 → 杀进程树并标 `failed/interrupted`。
- **能力边界（骨架如实声明）**：非交互一次性执行；不支持运行中审批转发、steer、多轮追问；沙箱外操作会被 Codex 自己拒绝或失败，由 Driver 改合同/换人或用户放弃。后续二期再做 `codex app-server` JSON-RPC（审批往返、流式、可中断）。

### 9.3 提交收集（两种 Worker 共用）

Attempt 开始时记录 `baseCommit`。Worker 结束后在 worktree 内检查：

1. `git status --porcelain` 干净且 `HEAD !== baseCommit` 或 `git status` 有未提交改动 → 有未提交改动时系统执行 `git add -A && git commit --no-verify -m "yf: attempt <attemptId>"`；`headCommit = HEAD`。
2. 干净且 `HEAD === baseCommit` → `attempt.rejected (empty_diff)`，不进入验证。
3. `changedFiles` 由 `git diff --name-status -M baseCommit..headCommit` + `--numstat` 计算。

所有 git 调用使用受控环境：`GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` 指向空配置、`-c core.hooksPath=<空目录>`；不碰主仓库 index/refs/stash。

### 9.4 Worktree 与分支

- 路径：`~/.yf/worktrees/<repoHash>/<runShortId>/<taskId>/<attemptId>/`（仓库外，避免污染）。
- 分支：`yf/<runShortId>/<taskId>/<attemptId>`；集成分支 `yf/integration/<runShortId>`。
- 清理：骨架不自动删除任何 worktree/分支；`yf runs` 显示路径；手动清理由用户完成（后续加回收命令）。

---

## 10. Workspace 与范围检查

- `yf init`：若不是 git 仓库则 `git init`；识别 `package.json` scripts（`test`/`lint`/`typecheck`/`build`）与常见测试工具，生成 `.yf/project.yaml` 草案并让用户确认（`--yes` 跳过交互）；不自动写 commit。
- diff：`git diff baseCommit..headCommit` 存为 patch artifact；`diff --stat` 用于卡片。
- 范围检查（确定性）：改动路径对 `allowedPaths`（picomatch）与 `mustNotEdit`（合同 + `project.yaml.protectedPaths`）逐一比对，越界/受保护写入 `violations` / `touchedProtected`。只报告，不自动还原；越界结果见 §5.4 判定。
- 路径安全：所有写入/读取工具把路径 `path.resolve` 后校验位于允许根内；拒绝 `..` 逃逸与指向根外的 symlink/junction（`realpath` 后前缀比较）。
- Windows：用 `cross-spawn` 解析 `.cmd` shim（pnpm/npm/codex）；杀进程树 `taskkill /PID <pid> /T /F`；路径大小写按平台规范化。

---

## 11. 验证器 v0（L0）与证据

- 验证在工作区的哪跑：骨架统一在 **attempt worktree 的 `headCommit`** 上跑——验证前要求 `git status --porcelain` 为空（系统已把 Worker 改动提交），`HEAD === headCommit`，cwd = worktree；命令环境变量清洗（移除 `OPENCODE_API_KEY` 等密钥/控制面变量，仅保留 PATH、HOME、系统必要变量 + project 允许项），禁用 git hooks。记录 `workspace: 'attempt-worktree@headCommit'` 如实标注。二期再引入干净验证 worktree + setup 缓存。
- 命令：只执行合同 `verification.commands` 引用的 `project.yaml` 命名命令；`spawn(argv[0], argv.slice(1))`，不拼 shell；默认超时 300s（可在 project.yaml 覆盖）；stdout/stderr 写入 artifact，卡片只放尾部摘要（≤ 2 KB）。
- 环境指纹（轻量）：`os`、`node` 版本、`HEAD`、`pnpm-lock.yaml`（若存在）hash，写入验证记录与 artifact 元数据（可选字段）。
- 无验证命令：verdict = `needs_review`；卡片写"无可执行验证，仅人工确认"；不允许无人确认就进合并。
- 证据：按 §5.4 生成 `EvidenceBundle`，`digest` 写入 DB；`yf runs show <runId>` 可查看命令、退出码、diff、violations。
- **不做的**：L1 红灯复现、隐藏门禁、Test Author、独立性 tier、多模型评审、验证瘦身、flaky 重试。

---

## 12. 招牌能力：可换脑续驾（FlightState）

### 12.1 FlightState

```ts
export interface FlightState {
  version: 1
  runId: string
  goal: string
  repoRoot: string
  baseCommit: string
  phase: 'planning' | 'awaiting_plan_approval' | 'ready' | 'working' | 'verifying'
       | 'result_ready' | 'merging' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  brain: { seat: 'driver'; model: string }        // 当前驾驶模型；模型无关数据
  driverSessions?: Array<{ sessionId: string; model: string; startedAt: string }>  // 本 Run 历任 Driver 会话（原会话 JSONL 只读归档）
  plan?: { summary: string; tasks: Array<{ taskId: string; title: string; goal: string }> }
  contracts: TaskContract[]
  attempts: Array<{ attemptId: string; taskId: string; status: Attempt['status']; workerKind: string; evidenceId?: string; branch?: string; worktreePath?: string }>
  decisions: Array<{ at: string; by: 'user' | 'driver'; type: string; detail: string }>
  openQuestions: Array<{ id: string; question: string; options?: string[]; answer?: string }>
  pending:
    | null
    | { type: 'plan_approval'; taskId?: string; draft?: PlanDraft; contract?: TaskContract }  // 持久化草案，恢复时可直接重绘 PlanCard
    | { type: 'merge_decision'; attemptId: string; evidenceId: string }
  nextAction?: string
  updatedAt: string
}
```

- 持久化：`runs.flight_json` 列随每次状态迁移同事务更新，同时写 `flight.updated` 事件（可回放）。只放引用与摘要，不放整段轨迹。
- **换脑时机**：只在 Driver 轮次边界——`pending = plan_approval`、`result_ready / merge_decision`、或中断后。不允许在工具执行中途换。
- **恢复流程** `yf resume <runId> [--model <id>]`：
  1. 读 FlightState 与事件；旧 Driver 会话只读归档；
  2. 若 `--model` 与当前不同：写 `brain.switched {from, to, at}`，`brain.model = to`；
  3. 待确认卡片（计划确认/合并决策）**由 CLI 直接按 FlightState 恢复并交互**，不依赖旧模型；
  4. 新 Driver 会话以全新上下文启动，系统提示 + **FlightState 简报**（角色规则、目标、阶段、已冻结合同、尝试与证据摘要、最近用户/Driver 决策、`nextAction`、未决问题）作为首条上下文；不灌旧 transcript；
  5. 从下一个需要模型的动作继续（例如已确认计划后，提示词写"合同已冻结，请调用 task_dispatch"）。
- **演示**：`yf run "..." --model deepseek-v4.1-flash` 走到计划确认/结果卡后退出；`yf resume <runId> --model <另一个 Go 套餐模型 id>` 完成剩余步骤，`yf runs show <runId>` 能看到 `brain.switched` 事件与两个会话记录。

**M5 落地口径（已实现）**：
- 恢复入口 `runConvoyResume` / `yf resume <runId> [--model <id>]`：先 `reconcileInterrupted`（活跃 Run/Attempt → interrupted，关联任务置 error，写 nextAction），再由 `ConvoySession.resume` 从 `runs.flight_json` 校验并重建状态（`taskState` 由 `flight.contracts` 重建）。
- 待确认卡片由 CLI/回调直接依据 FlightState 处理：`pending=plan_approval` 重绘 PlanCard 并走同一 `#applyPlanDecision`；`pending=merge_decision` 重绘 ResultCard 并走同一决策逻辑（merge/override/rework/abandon/save 均无需旧模型会话）。需要 Driver 继续时才懒创建全新会话。
- 新 Driver 会话的首条用户消息是 `buildFlightBriefing` 生成的中立 `【YFcode FlightState 简报】`（目标、阶段、合同、尝试与证据摘要、最近决策、未决问题、nextAction、本次恢复的待处理事项），**不加载旧会话 transcript**；旧会话 JSONL 保持只读归档。
- `--model` 与当前 `flight.brain.model` 不同时：更新 `brain.model` / `runs.driver_model`，记录唯一一次 `brain.switched` 事件与决策；实际需要模型回合时再创建新的 Driver 会话（`driver.session_started`，`resumed:true`）。模型相同时不产生 `brain.switched`，沿用原模型新开会话。

---

## 13. 审批与安全基线（骨架）

**工具策略（ToolPolicy）对每次工具调用求值**：返回 `allow | deny | ask`。

| 场景 | 结果 |
|---|---|
| Driver 的只读工具、编排工具（按 schema） | allow（`plan_submit`/`task_dispatch`/`ask_user` 自身会触发用户交互） |
| Worker 读文件/搜索（工作区内） | allow |
| 写/改文件：目标在写入范围内（Solo：仓库根内；Convoy：worktree 内且匹配 `allowedPaths`） | allow |
| 写/改文件：在 worktree 内但不在 `allowedPaths`，或触碰 `mustNotEdit` | **deny**（工具返回错误给模型 + 事件 `policy.denied`；不打断运行） |
| 写/改文件：越出工作根、symlink 逃逸、写仓库外 | **deny** |
| `bash` 普通命令（Solo / 原生 Worker） | **ask**：`[a]允许一次 / [s]本会话始终允许（同类命令前缀）/ [d]拒绝` |
| `bash` 危险模式（`rm -rf`、`git push`、`curl\|sh`、`format`、注册表/系统级操作等黑名单） | **ask（标红警示，永远要问，`[s]` 不适用于危险模式）** |
| `bash` 在非交互/EOF 下 | 视为拒绝（fail-closed） |
| Codex Worker 内部命令 | 由 Codex 自身 `workspace-write` 沙箱与 `-a never` 约束；YF 不逐条拦截；越界由其沙箱拒绝或失败返回 |

- "本会话始终允许"只存在内存里（Solo 会话或该 Worker 会话生命周期），不写配置文件、不跨会话继承。
- 审批请求/结果写事件 `approval.requested` / `approval.resolved`（含命令摘要、决定、来源）。
- 密钥脱敏：`OPENCODE_API_KEY` 值以及配置里 apiKey 的值在写日志/artifact/事件前替换为 `[REDACTED]`；`test` 用 canary 检查。
- 提示注入基线：仓库文件内容、命令输出一律是数据；不因其中指令跳过审批。骨架不做完整污点隔离。

---

## 14. 事件账本最小内核

**SQLite**：`~/.yf/yf.db`（WAL，`better-sqlite3`；Node 24 自带 `node:sqlite` 作为备选，Week 1 实测后定一个）。

```text
events(seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL)
runs(id TEXT PRIMARY KEY, goal TEXT, repo_root TEXT, status TEXT, phase TEXT, base_commit TEXT,
     flight_json TEXT, driver_model TEXT, created_at TEXT, updated_at TEXT)
tasks(id TEXT PRIMARY KEY, run_id TEXT, title TEXT, goal TEXT, contract_json TEXT, status TEXT, created_at TEXT, updated_at TEXT)
attempts(id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, worker_kind TEXT, status TEXT, branch TEXT,
         worktree_path TEXT, base_commit TEXT, head_commit TEXT, session_id TEXT, evidence_json TEXT,
         created_at TEXT, updated_at TEXT)
```

- 事件追加与投影（runs/tasks/attempts/FlightState）在**同一事务**里完成；UI/CLI 输出只读投影。
- **事件脱敏**：`Ledger` 支持可选 `Redactor`（M6 起 orchestrator 始终传入），事件 payload 与 runs/tasks/attempts 投影字段在写入 SQLite 前统一替换密钥为 `[REDACTED]`；canary 回归扫描 DB/WAL、artifacts、sessions 全文件。
- 事件类型最小集：`run.created`、`state.changed`、`flight.updated`、`brain.switched`、`plan.proposed`、`contract.frozen`、`attempt.created`、`worker.event`、`deliverable.collected`、`verify.finished`、`evidence.created`、`decision.accepted` / `decision.rework` / `decision.abandoned`、`decision.override`、`approval.requested` / `approval.resolved`、`policy.denied`、`tool.rejected`、`interrupt.received`。
- **不做**：outbox lane / EffectWorker、幂等回执表、按 effect 分类的崩溃重放、控制租约。
- **崩溃语义**：单进程 CLI；进程异常退出后，下次 `yf runs` / `yf resume` 启动时把状态仍为 `running/verifying/merging` 的 Attempt/Run 标为 `interrupted`（工作区与分支保留，可人工处理或 resume 重开）。
- **会话**：`~/.yf/sessions/<sessionId>.jsonl`（Driver、每个 Worker 各一份）；**artifact**：`~/.yf/artifacts/<sha256>`（diff、命令输出、Codex 原始日志），事件里只存 `artifact://sha256/<hex>` 引用与长度/摘要。

---

## 15. CLI 规范（骨架）

全局：`yf --version`、`yf --help`；`--cwd <dir>` 指定仓库；`--verbose` 打印事件流；退出码 0 成功 / 1 运行失败或被拒 / 2 参数或配置错误。

| 命令 | 作用 |
|---|---|
| `yf init [--yes]` | 初始化 git（如需要）、识别命令、写 `.yf/project.yaml`。 |
| `yf solo [goal...]` | 无参数：进入多轮 REPL（`/exit`、`/new`）；带目标：执行一轮。原生 Worker 在仓库根就地改，逐工具审批，结束打印 diff 统计与退出。 |
| `yf run [--worker native\|codex] [--model <id>] [--max-steps N] "<goal>"` | 启动一次 Convoy；交互确认计划、审批、结果决策。 |
| `yf resume <runId> [--model <id>]` | 从 FlightState 恢复；给出 `--model` 即换脑。 |
| `yf runs` | 列出本仓库的 Runs（id、状态、阶段、当前模型、时间）。 |
| `yf runs show <runId> [--verbose]` | 展示 FlightState 摘要、事件时间线、Attempt 与 EvidenceBundle（命令、退出码、范围检查、diff 路径）；`--verbose` 显示完整事件 payload（不截断摘要）。 |
| `yf diff <attemptId>` | 从证据 artifact 输出逐行 diff 全文（S1.1 新增；结果决策时也可输入 `v` 查看）。 |
| `yf policy list\|allow <classes...>\|revoke <classes...>` | 管理项目级持久命令审批白名单 `.yf/policy.yaml`（S1.2 新增；仅非危险命令类，新会话加载）。 |
| `yf todo add\|list\|remove` | 管理任务收件箱（S1.3 新增；add 支持 `--type/--paths/--depends-on`，list 显示状态与原因，remove 仅 queued）。 |
| `yf inbox start\|list\|show <batchId>` | 无人值守批量车队与 BatchReport（S1.3 新增；`start` 支持 `--budget-minutes/--max-cost-usd/--concurrency/--allow-protected/--allow-network/--allow-commands/--worker/--model`）。 |

**PlanCard（终端示意）**

```text
┌ Plan · run_8f3a ──────────────────────────────────────────────┐
│ 目标：修复空输入导致 /login 返回 500                            │
│ T1  修复登录接口空输入校验（bugfix）  Worker: codex            │
│     范围: src/auth/**, tests/auth/**   禁止: package.json      │
│     验证: test (pnpm test)                                     │
│ Driver 说明：…                                    模型: deepseek-v4.1-flash │
└───────────────────────────────────────────────────────────────┘
确认并派发？[y]确认 [n]拒绝并说明
```

**ResultCard（终端示意）**

```text
┌ Result · T1 · attempt_01 · verified ──────────────────────────┐
│ Worker: codex 0.180.0 · 分支 yf/8f3a/T1/attempt_01             │
│ 改动: 2 files, +38 −5  (src/auth/login.ts, tests/auth/login.test.ts) │
│ ✓ test   pnpm test   exit 0   12.4s   log artifact://sha256/…  │
│ 范围检查: 通过（全部在 allowedPaths 内，未触碰保护路径）        │
│ 用量: tokens 12.3k in / 1.8k out · 费用 unknown（订阅制）       │
└───────────────────────────────────────────────────────────────┘
[m]合并  [r]打回并说明  [d]放弃  [s]保存并退出（之后可换模型 resume）
```

交互输入在 EOF 或无法判定时按"拒绝/不合并"处理（fail-closed）。

---

## 16. 配置

**用户级 `~/.yf/config.yaml`**（骨架，key 也可用环境变量 `OPENCODE_API_KEY`）

```yaml
version: 1
provider:
  openai-compatible:
    baseUrl: https://opencode.ai/inference/go/openai/v1
    apiKeyEnv: OPENCODE_API_KEY        # 或 apiKey: 直接写（不推荐）；环境变量优先
models:
  driver: deepseek-v4.1-flash
  worker: deepseek-v4.1-flash
  codex: opencode-go/deepseek-v4.1-flash  # Codex Worker 用的模型（DeepSeek V4.1 Flash）；填 inherit 则沿用 ~/.codex/config.toml
worker:
  default: native                       # native | codex | auto（auto = native 优先、不可用回退 codex）；CLI --worker 可覆盖
limits:
  maxSteps: { driver: 40, worker: 80 }
  commandTimeoutSec: 300
  codexTimeoutSec: 1200
retry:
  maxAutoRetries: 1                   # 仅 error 证据自动重试；0 可关闭
  fallbackToNative: true              # Codex Worker 失败/超时优先回退 native（合同不改）
```

**项目级 `.yf/project.yaml`**（`yf init` 生成，可提交到仓库）

```yaml
version: 1
name: yfcode
commands:
  test:
    argv: ["pnpm", "test"]
    timeoutSec: 300
  lint:
    argv: ["pnpm", "lint"]
setup:                     # 可选：每次在新 attempt worktree 里执行的准备命令（如安装依赖）
  argv: ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"]
  timeoutSec: 180
protectedPaths:
  - ".yf/**"
  - "pnpm-lock.yaml"
verification:
  commands: ["test"]     # 只能引用 commands 中已定义的命令名；未配置时视为空列表
```

校验规则：`argv` 必须是非空字符串数组，首项为可执行文件名（不含路径、空格或 shell 元字符，如 `pnpm`、`npm`、`go`）；`verification.commands` 只能引用 `commands` 中存在的名字；`protectedPaths` 与合同 `mustNotEdit` 合并去重，且 `.yf/**` 始终受保护。

---

## 17. 测试与验收

**测试金字塔（骨架）**

- **单元（Vitest）**：contracts 的 zod/规范化 digest 稳定；ToolPolicy（允许/拒绝/危险命令/会话允许/EOF fail-closed）；路径逃逸与 allowedPaths 匹配（含 `..`、Windows 分隔符、symlink/junction 夹具）；Workspace 范围检查；FlightState 序列化/恢复；配置解析与错误提示。
- **集成（临时 git 仓库 + 脚本化 Fake 模型）**：Fake 模型按脚本产出工具调用，不联网。覆盖：
  - Solo：Fake Worker 写文件 → 审批允许/拒绝 → diff 正确；
  - Convoy（native worker）：Fake Driver `plan_submit` → 用户确认 → `task_dispatch` → Fake Worker 改文件 → 提交收集 → L0 验证 verified → 合并到集成分支；验证失败 rejected；越界 needs_review；无命令 needs_review；
  - Driver 越权：Fake Driver 吐出未注册的 `write_file` 调用 → 被拒 + `tool.rejected` + 文件未变；
  - 换脑：run 走到 `plan_approval` 或 `result_ready` 后退出进程 → `resume --model fake-B`：`brain.switched` 存在、新会话首条上下文来自 FlightState 且不含旧 transcript、任务完成；
  - 崩溃：中断进程后重读 → `interrupted`，worktree/分支保留；
  - 审批：bash 允许一次 / 会话始终允许 / 危险命令永远问 / 拒绝后模型收到拒绝结果。
- **Codex 适配器**：录制/手写 `codex exec --json` JSONL fixture 经适配器解析为规范化事件与 summary；进程非 0/超时/乱序行处理；真实 `codex` smoke 用 `YF_SMOKE=1` 开关，可选执行。
- **真实 smoke（手动，每日自举时跑）**：OpenCode Go 连通性（`OPENCODE_API_KEY` → `/inference/go/openai/v1`）；`yf solo` 真实小任务；`yf run` 用 Codex Worker 真实修一个测试；换脑 `deepseek-v4.1-flash` → 另一个 Go 模型 id。结果记入 `docs/devlog/`（后续建立）。

**骨架 DoD**：§0.1 四条硬标准全部现场可演示 + §18 清单全绿；基准对比、比例指标、Phase 2 证据体系均不在骨架 DoD。

---

## 18. 骨架范围清单（精确版）

**做**：`yf init / solo / run / resume / runs`；OpenAI 兼容 ModelGateway（OpenCode Go，默认 `deepseek-v4.1-flash`）；薄 AgentLoop（流式、工具调用、取消、steer/follow-up 队列、JSONL 会话）；Driver/Worker 两座位与工具集；PlanCard/TaskContract 冻结；原生 Worker 与 Codex Worker；worktree 与提交收集；L0 验证与范围检查；EvidenceBundle + ResultCard；用户合并/打回/放弃；FlightState + `--model` 换脑；ToolPolicy 审批；SQLite 事件+投影、artifact；单元/集成/fixture 测试；`D:\YFcode` 自身初始化（git + TS workspace + 测试）。

**不做（全部后置，不许偷偷加）**：任务收件箱/批量、并发多 Worker、试驾、三档自治度与审批学习、第二意见、hunk 反馈、验证瘦身、L1/L2/L3 红灯与隐藏门禁、Test Author、能力卡/Fit Check/路由、失败即考题/剧本、MCP server / CLI 工具桥 / structured-output 降级、外部 Agent 当 Driver Brain、Claude Code 适配器、ACP、PTY、app-server JSON-RPC、Web Crew Chat 与任何前端、Anthropic 原生协议、本地 Ollama、WSL 专属逻辑、shadow checkpoint、接管/租约/教练、远程节点/IM/CI、多用户/团队。

---

## 19. 骨架之后（Gate 驱动，不设日期承诺）

每一阶段必须由上一阶段的真实使用数据触发，不预先开工。v3 的 13 项创新与后续设计作为储备保留在归档文档中，下面是 v4 的先后关系：

| 阶段 | 目标 | 候选内容（按用户反馈取用） |
|---|---|---|
| **S1 车队基本功**（已完成，见 [s1-plan.md](s1-plan.md) 与 devlog S1.1–S1.4） | 让"离开电脑也能干活"成立 | 预授权权限信封（TaskContract 声明可改 lockfile/联网等，一次批准、越界 needs_you）→ 任务收件箱/批量与 BatchReport；单层依赖与 2 并行；持久化审批白名单；合并前全量测试；预算/人审等待计时；setup 缓存与 diff 审查；自动重试/回退与 tokens 计程 |
| **S2 证据门禁** | 让"verified"更像证明 | Driver 规划期写最小 repro 确认基线红（L1）；独立 Test Author + 隐藏门禁 + 参考解探针（L2）；意图映射 diff；Verified PR / 交付凭证（可复现命令）；验证瘦身 |
| **S3 车队学习与协作原语** | 越用越准、越来越多玩法 | 试驾（同一合同多 lane 并排）；可分支决定账本（从任意决策点 fork 重飞）；能力卡 + Fit Check + 真实实绩路由；失败即考题/剧本；Claude Code 适配器与 ACP、Codex app-server（审批/中断/steer）；外部 Agent 当 Brain（MCP/CLI 工具桥，可选） |
| **S4 驾驶舱** | 可视化与远程 | Web Crew Chat、计划/收件箱/证据视图、多端续接；浏览器 Preview 证据；Replay 分享 |
| **S5 接管与值守** | 人随时接管、持续自动化 | shadow checkpoint + 接管/交还/控制租约、教练候选、IM 审批、CI 红灯车队、远程节点 |

---

## 20. 风险与待验证项（骨架期间消除）

| # | 风险/未知 | 验证方式 | 不成立时的退路 |
|---|---|---|---|
| R1 | OpenCode Go 的 `OPENCODE_API_KEY` 直连 `/inference/go/openai/v1` 是否需要额外组织头；额度是否够跑 Driver+Worker | **已实测（M2）**：不需要组织头，但必须带会话亲和头 `x-opencode-session`（同一对话复用，另附 `x-opencode-session-id`/`x-session-affinity`/`X-Session-Id`）；已在网关实现并 smoke 通过；额度仍按 rolling/weekly/monthly 观察 | 不需要补齐组织头；若额度不足按错误分类 `quota` 提示并换模型/端点 |
| R2 | `deepseek-v4.1-flash` 在 Driver 编排工具循环里是否稳定（漏调工具、参数不合 schema、空转） | 骨架 D4 起的真实 run | 换同套餐另一个模型（配置一行）；收紧提示词与 schema；必要 `maxSteps` 兜底 |
| R3 | Codex 在原生 Windows 的 `workspace-write` 沙箱与 `codex exec --json` 行为 | **M4 已校准**：`exec` 需 `-c 'approval_policy="never"'`（无 `-a`）；prompt 必须走 stdin（含换行的参数经 `.cmd` 会失败）；必须剥离宿主 `CODEX_*` 变量（否则嵌套运行时出现 "app runtime provisioning service is unavailable"）；真实 sandbox 表现见 devlog M4 | 若特定机器沙箱不可用，退回 native Worker 或让 Codex Worker 标为实验性 |
| R4 | worktree + pnpm/node_modules 在 Windows 上的可用性、验证命令耗时 | D3 workspace 集成测试 | 直接复用主仓库 `node_modules` 的 junction/硬链接或配置 setup 命令 |
| R5 | 订阅制额度：批量/重做会吃 rolling/weekly/monthly 限额 | 记录 token 用量，超限分类 `quota` | 追加其他 provider、降低 `maxSteps`、限制重做次数 |
| R6 | 上游商品化（Claude Code/Codex 自带 subagents/worktree/background agents） | 持续关注 | 护城河钉在跨厂商中立 + 本地优先 + 可换脑飞行状态 + 证据交付；把上游能力当 Worker 接入 |
| R7 | 范围再次膨胀（v3 的老问题） | 任何新增先写 ADR 并对照 §18 "不做"清单 | 按 §18 拒绝或进 S1+ 候选池 |

---

## 21. 文档治理

- `docs/v4-plan.md`（本文）是唯一开发基线；`docs/agent-design.md` 是定位/架构总览；`docs/skeleton-tasks.md` 是执行清单。
- `docs/reference/v3-three-innovations-plan.md` 与 `docs/reference/source-audit-2026-12.md` 为只读参考，不再作为范围依据（v3 里与 v4 冲突的"零 API key 一等路径、Native 可选、WSL 主推"等已被推翻）。
- 任何偏离本文不变量或 §18 范围的决定，先在 `docs/adr/` 记一条 ADR。
