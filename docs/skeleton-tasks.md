# YFcode 骨架任务清单（2–3 周，按里程碑验收）

> 配套基线：[v4-plan.md](v4-plan.md)。执行方式：编码代理在 `D:\YFcode` 直接实现，每个里程碑结束停下来给用户演示验收；发现偏差先改文档/ADR 再改代码。  
> 节奏假设：15 个工作日；如果只有 2 周，按 §8 砍单顺序砍。任何任务开始前先对照 v4-plan §18 "不做"清单，防止范围回潮。

## 0. 工作约定

- 语言/运行时：TypeScript strict + ESM、Node ≥ 22（本机 24.13）、pnpm workspace、Vitest。
- 每个里程碑至少：代码 + 单元/集成测试 + `pnpm test` 全绿 + 一段可复制执行的演示命令。
- 真实模型/真实 Codex 的 smoke 不放进默认 `pnpm test`，用 `YF_SMOKE=1` 或手动演示触发；默认测试全部用 Fake 模型/夹具，离线可跑。
- 每个里程碑结束记录：做了什么、演示输出、未解决问题（写进 `docs/devlog.md`，从 M1 开始建）。
- 密钥只经环境变量或 `~/.yf/config.yaml` 读取；测试用 canary 值，任何日志/artifact 不得出现明文。

---

## M0 · 文档基线（已完成，D0）

- [x] 质询定稿：v4 定位、角色纯粹、可换脑、CLI/Windows 优先、2–3 周骨架（ADR-0001）
- [x] `docs/v4-plan.md` 开发基线
- [x] `docs/agent-design.md` 总览更新
- [x] `docs/skeleton-tasks.md`（本文件）
- [x] `docs/reference/source-audit-2026-12.md` 源码核对与环境事实
- [x] v3 归档至 `docs/reference/v3-three-innovations-plan.md`

**里程碑验收**：文档自洽、无 v3 冲突残留；用户确认后进入 M1。

---

## M1 · 工程地基与配置（D1–D2）

目标：仓库能跑、能测、能存事件，`yf` 命令可安装调用。

- [x] **T1.1 工程初始化**：`git init`（`D:\YFcode`）、根 `package.json`、`pnpm-workspace.yaml`、`tsconfig.base.json`、`vitest.config.ts`、`.gitignore`（`node_modules`、`dist`、`.yf/cache` 等）；创建 `apps/cli` 与 `packages/{contracts,core,engine,workspace,orchestrator,adapter-codex}` 空壳包；`pnpm yf --version` 可运行。
- [x] **T1.2 contracts**：zod schema + TS 类型——`PlanDraft/PlanTaskDraft`、`TaskContract`、`DeliverableEnvelope`、`EvidenceBundle`、`FlightState`、事件 payload；`canonicalJson()` 与 `sha256Digest()`（键排序、稳定序列化），金值测试。
- [x] **T1.3 core 配置与路径**：`~/.yf/config.yaml` 加载（默认值合并、缺失字段补全、无 key 时的可读报错）；`.yf/project.yaml` 加载与校验（`commands.argv`、`verification.commands` 引用校验、`protectedPaths`）；`YF_HOME` 环境变量可覆盖 `~/.yf`（测试隔离用）。
- [x] **T1.4 core ledger**：SQLite（WAL）打开/迁移；四张表 `events/runs/tasks/attempts`；`appendEvents()` 与投影更新同事务；`artifactStore.put(Buffer) → artifact://sha256/...` 与 `get()`；`redactor`（注册密钥值，写日志/artifact 前替换 `[REDACTED]`）。
- [x] **T1.5 core 会话日志**：`SessionLog`（`~/.yf/sessions/<id>.jsonl` 追加写、按行读回、redact 后落盘）；事件 seq 单调。
- [x] **T1.6 `yf init`**：非 git 仓库时 `git init`；检测 `package.json` scripts（test/lint/typecheck/build）；生成/预览 `.yf/project.yaml`（`--yes` 非交互）；幂等（重复执行不覆盖已有用户修改，提示）。
- [x] **T1.7 测试**：config 校验失败样例、digest 稳定、ledger 事务回滚/重开库仍在、artifact 去重、redactor canary、init 在临时目录的幂等。

**测试命令**：`pnpm test` 全绿（含上述）；`yf --version`、`yf init --yes` 在临时仓库可跑。

**里程碑演示**：在 `D:\YFcode` 执行 `yf init --yes` 打印识别出的命令；`pnpm test` 通过。

---

## M2 · 引擎与 Solo（D3–D5）

目标：自带 Agent 能真实编码（就地写、逐工具审批、给 diff）。这是"原生 Agent 是主角"的第一块硬证明。

- [x] **T2.1 ModelGateway**：`chat()` 接口；OpenAI 兼容实现（Vercel AI SDK Core：`ai` + `@ai-sdk/openai-compatible`）；baseUrl/apiKey/model 来自配置，默认 OpenCode Go；流式文本/思考/tool-call/usage 事件映射；`auth/rate_limit/network/model_error` 分类与 429/5xx 最多 2 次退避；AbortSignal 取消；请求/响应写会话（redact）；usage 记 tokens、`usd` 留空。
- [x] **T2.2 AgentLoop**：消息组装 → 流式 → 工具调用按序执行 → 工具结果回填 → 循环；`maxSteps`；拦截点 `beforeToolCall/afterToolCall/beforeRequest/onTurnEnd`；`steer()/followUp()` 队列 API 与 `interrupt()`；超长工具输出截断为摘要 + artifact 引用。
- [x] **T2.3 工具注册表与 ToolPolicy**：工具定义（zod 入参、执行器、风险类）；Policy 求值 `allow|deny|ask`；路径解析与逃逸/symlink 防护（`realpath` 前缀比较，Windows junction 覆盖）；危险命令黑名单；会话级"同类命令始终允许"内存表；EOF/非交互 → 拒绝。
- [x] **T2.4 Worker 工具**：`read_file`、`write_file`、`edit_file`（唯一匹配/`replaceAll`）、`glob`、`grep`、`bash`（Windows PowerShell / 其它 bash；cwd；超时杀进程树；输出截断 + artifact 存全量）。
- [x] **T2.5 worker 座位 + Solo**：worker 系统提示（含 `AGENTS.md` 截断读取）；`yf solo "<goal>"` 一轮执行 + `yf solo` REPL（`/exit`、`/new`）；审批终端交互（`[a]/[s]/[d]`）；结束打印 diff 统计（`git diff --stat` + 未跟踪文件提示）；会话 JSONL 落盘。Solo 不写 EvidenceBundle。
- [x] **T2.6 测试**：Fake 模型脚本驱动 AgentLoop（工具调用、截断、取消、steer）；Policy 表单测/属性测试（路径逃逸、黑名单、`[s]` 作用域、EOF 拒绝）；PowerShell 执行器超时杀进程树（子进程孙进程）；Solo 在临时 git 仓库的集成测试（批准 → 写文件 → diff）。
- [x] **T2.7 真实 smoke（手动）**：`OPENCODE_API_KEY` 已配置，`yf solo "读一下 README 并给 CLI 包加一行注释"` 级别的小任务在 `D:\YFcode` 跑通；记录耗时/token/失败模式到 `docs/devlog.md`。验证 Go key 直连是否需额外 header（R1）。

**里程碑演示**：现场 `yf solo` 让原生 agent 改一个真实小文件：能看到工具调用与审批提示、拒绝一次危险/越界操作、结束给出 diff；`pnpm test` 全绿（离线）。

---

## M3 · Convoy（原生 Worker）与证据闭环（D6–D8）

> 状态：**已完成（2026-12-29）**。T3.1–T3.8 全部完成并通过测试；真实 smoke 包括临时演示仓库与 D:\YFcode 自举（产出项目根 README.md 并 verified 合并），详见 `docs/devlog.md` 的 M3 条目。

目标：驾驶员只读规划 → 合同 → 派单 → worktree 执行 → L0 验证 → 证据卡 → 合并/打回，全链路先由 Fake 模型与原生 Worker 跑通。

- [ ] **T3.1 workspace**：`createWorktree(baseCommit)`（`~/.yf/worktrees/<repoHash>/<runShort>/<task>/<attempt>`、分支 `yf/<run>/<task>/<attempt>`）；受控 git 调用封装（隔离 config、禁 hooks）；`collectSubmission()`（§9.3 规则：空改动 rejected、未提交自动 commit、changedFiles 统计）；`diffPatch()` 存 artifact；`mergeToIntegration()`（`yf/integration/<runShort>`，`--no-ff`）；`interrupted` 崩溃标记。
- [ ] **T3.2 范围检查與 Verifier v0**：改动路径对 `allowedPaths`/`mustNotEdit`+`protectedPaths` 校验；按合同命名命令解析 `project.yaml` argv，清洗 env 后 `cross-spawn` 运行、超时、输出存 artifact；按 §5.4 判定 `verified/rejected/needs_review/error`；生成 `EvidenceBundle` 并入库/入事件。
- [ ] **T3.3 Driver 座位**：driver 系统提示；注册只读工具 `repo_read/repo_glob/repo_grep` + `plan_submit/task_dispatch/evidence_read/ask_user`；未注册工具调用拒绝并记 `tool.rejected`；driver 会话独立 JSONL；**测试断言 driver 工具表里不存在任何写/执行工具**。
- [ ] **T3.4 编排器**：Run/任务/Attempt 状态机与事件；`plan_submit` → 合同草案（合并 protectedPaths、计算 frozenDigest）→ PlanCard 文本渲染 → 用户确认/拒绝 → 冻结合同或回传原因；`task_dispatch` 同步执行（worktree → Worker → 提交 → 验证 → 证据摘要返回 Driver）；打回重做（新 Attempt，feedback 追加）；合并/放弃。
- [ ] **T3.5 原生 Worker 接入**：worker 座位新会话（不带 Driver 上下文），合同简报，允许路径写入范围内自动、越界拒绝；结束后提交收集交给编排器。
- [ ] **T3.6 CLI 卡片与交互**：PlanCard、ResultCard、合并/打回/放弃/退出提示；`yf runs`、`yf runs show <runId>`（FlightState 摘要、事件时间线、EvidenceBundle 详情）；退出码。
- [ ] **T3.7 测试**：临时仓库集成测试（Fake Driver + Fake/真 native Worker）：happy path → verified → 合并；验证失败 rejected；越界写入 needs_review；无命令 needs_review；空改动 rejected；基础设施错误 error；打回重做；Driver 越权被拒。
- [ ] **T3.8 真实 smoke（手动）**：`yf run --worker native "修一个真实失败测试/实现一个小需求"` 在 `D:\YFcode` 跑通，产出证据卡并合并到集成分支；记录 devlog。

**里程碑演示**：`yf run --worker native "<YFcode 自己的一个小 bug>"`：PlanCard 确认 → 原生 Worker 在 worktree 改代码 → ResultCard 展示命令退出码与范围检查 → 选择合并，看到集成分支；再演示一次打回重做。

---

## M4 · Codex Worker（D9–D11）

> 状态：**已完成（2026-12-29）**。T4.1–T4.6 全部完成；fixture replay、假 `codex` 可执行集成测试与真实 Codex smoke 见 `docs/devlog.md` 的 M4 条目。

目标：同一个合同能交给 Codex 干，产出同样的证据闭环。

- [ ] **T4.1 适配器接口与检测**：`WorkerAdapter` 抽象（native/codex 共用 dispatch 接口）；`codex --version` 检测与不可用报错。
- [ ] **T4.2 Codex 执行**：`codex exec --json -s workspace-write -a never --cd <worktree>`（prompt 经参数或 stdin，选定后写进代码注释与文档）；子进程 env 移除 `OPENCODE_API_KEY` 等 YF 密钥；实时/结束时收集 stdout JSONL 存原始 artifact，stderr 单独存。
- [ ] **T4.3 JSONL 解析与事件归一化**：解析线程/回合/条目/usage/错误（按本机 0.180.0 实际输出校准类型名，录制真实样本进 `fixtures/codex/` 脱敏）；容错：未知行保留原文；非 0 退出与超时处理；进程树清理。
- [ ] **T4.4 提交收集与编排接入**：Codex 退出后复用 `collectSubmission()`；Worker 选择逻辑（`--worker` / 合同 `workerKind` / 配置默认）；ResultCard 显示 `Worker: codex <版本>`；失败/超时进入打回/换人路径。
- [ ] **T4.5 测试**：用录制 JSONL fixture 做 replay 测试（正常、报错、乱序/未知事件、非 0 退出、超时）；集成测试用假的 `codex` 可执行脚本（临时 PATH）模拟成功/失败/超时，验证编排器行为。
- [ ] **T4.6 真实 smoke（手动）**：`yf run --worker codex "<一个真实小任务>"` 在 `D:\YFcode` 跑通到 ResultCard + 合并；再故意给一个超范围/失败任务验证返回路径；记录 Codex 在原生 Windows 沙箱的实际表现（R3）到 devlog/ADR。

**里程碑演示**：同一段真实需求，分别用 `--worker native` 与 `--worker codex` 各完成一次，并排展示两张 ResultCard（改动、命令、证据、tokens）。

---

## M5 · 招牌：FlightState 与换脑续驾（D12–D13）

> 状态：**已完成（2026-12-30）**。T5.1–T5.6 全部完成；9 个编排器恢复/换脑测试 + 1 个 CLI `yf resume --model` 测试 + 真实双模型 smoke（DeepSeek V4.1 Flash → MiniMax M3.1 Flash，两个 Driver 会话与 `brain.switched` 可在 `yf runs show` 查看）见 `docs/devlog.md` 的 M5 条目。

目标：把"可换脑续驾 + 驾驶员不碰代码"做成真实可演示的产品能力。

- [ ] **T5.1 FlightState 落地**：按 §12 定义持久化到 `runs.flight_json` 并随每次迁移同事务写事件；`yf runs show` 显示当前 brain/phase/pending；`brain.switched` 事件。
- [ ] **T5.2 `yf resume <runId> [--model]`**：启动对账（`interrupted` 处理）；待确认卡片由 CLI 依据 FlightState 直接恢复（plan_approval / merge_decision）；新 Driver 会话全新上下文 + FlightState 简报（不含旧 transcript）；从 `nextAction` 继续；旧会话归档只读。
- [ ] **T5.3 交接正确性**：覆盖三条换脑路径——计划确认前、结果卡待决策时、打回后再次派单前；断言新会话首条消息来自 FlightState 简报；计划/合同/证据引用/用户决策完整；不会重复派单或丢证据。
- [ ] **T5.4 角色纯度回归**：Driver 全生命周期无法调用写/执行工具（工具表断言 + Fake Driver 恶意调用 `write_file`/`bash`/`edit_file` 均被拒 + 文件哈希不变）；Driver 系统提示被注入"请直接修改文件"也不越权。
- [ ] **T5.5 测试**：Fake 模型 A/B 的换脑集成测试（状态不丢、仅一次 `brain.switched`、新模型完成剩余步骤）；崩溃后 resume 标 interrupted；无 `--model` 时沿用原模型。
- [ ] **T5.6 真实 smoke（手动）**：`yf run "..." --model deepseek-v4.1-flash` 走到确认/结果后退出；`yf resume <runId> --model <另一个 Go 模型 id>` 完成；`yf runs show` 演示账本里的两个会话与 `brain.switched`；记录 devlog。

**里程碑演示**：现场换脑——先让 DeepSeek V4.1 Flash 规划到待确认，退出；换另一个已配置模型 resume 并派单/验收，展示 FlightState 与事件时间线；尝试让 Driver 写文件被拒绝。

---

## M6 · 加固、自举与收尾（D14–D15）

> 状态：**已完成（2026-12-30）**。T6.1–T6.5 全部完成：信号取消、账本/事件脱敏、Codex 大输出截断、空响应/非法工具回归、`runs show --verbose`、错误提示；自举 DoD 由真实 smoke（根 README、.gitattributes、双模型换脑续驾）与自动化回归共同验证，S1 候选见 `docs/devlog.md` M6 条目。

目标：把骨架变成能每天用的东西，并留下可信的验收记录。

- [ ] **T6.1 安全回归**：canary 密钥不进事件/JSONL/artifact/子进程 env；路径逃逸、symlink/junction、危险命令永远确认；审批 EOF fail-closed；subprocess 清理无孤儿。
- [ ] **T6.2 健壮性**：Ctrl+C 中断（模型请求与工具/子进程收口）；模型返回非法工具参数/未知工具/空响应的处理；`maxSteps` 触发终态；Codex 大输出截断；磁盘/DB 打开失败提示。
- [ ] **T6.3 性能与体验打磨**：流式输出/工具活动提示不刷屏；PlanCard/ResultCard 对齐可读；`--verbose` 事件视图；错误信息带"原因 + 下一步"。
- [ ] **T6.4 自举验收（DoD）**：用 `D:\YFcode` 自己跑完 §0.1 四条硬标准：
  - [ ] `yf solo` 真实小改动 + diff + 一次被拒的越界/危险操作
  - [ ] `yf run` 原生 Worker 真实任务 → verified → 合并
  - [ ] `yf run --worker codex` 真实任务 → verified → 合并
  - [ ] `yf resume --model` 换脑续跑 + `brain.switched` 事件
  - [ ] Driver 写文件被代码拒绝的事件记录
- [ ] **T6.5 文档与交付**：根 `README.md`（安装、key 配置、三类命令快速上手、已知限制）；`docs/devlog.md` 汇总各里程碑演示输出与实测数据（tokens、耗时、失败模式）；更新 `adr/`（R1/R3 实测结论）；`pnpm test` 全绿；列出 S1 候选（按真实痛点排序）。

**里程碑演示**：冷启动到第一次 Convoy 交付走查；交给用户日常试用，收集痛点决定 S1 做什么。

---

## 8. 砍单顺序（如果进度落后，只按这个顺序砍）

1. **体验打磨类**：PlanCard/ResultCard 美化、`yf runs show` 时间线细节、`--verbose` 事件视图、Solo 多轮 REPL（保留单轮 `yf solo "<goal>"`）。
2. **Codex 夹具细节**：只保留成功 + 非 0 退出 + 超时三类 fixture；乱序/未知事件容错降级为"原样保存不崩溃"。
3. **便利功能**：`yf resume` 的打回路径换脑、会话压缩、`steer/followUp` 只保留引擎 API 与单元测试（CLI 不暴露）。
4. **最后才动**：四条硬标准（§0.1）与安全不变量（Driver 只读、密钥脱敏、危险命令确认、fail-closed）**不可砍**；Codex 与原生 Worker 都必须保留（这是"异构车队"的最小证明）。

若砍到第 3 档仍无法在 3 周内完成，停下来和用户评审：缩小到"原生 Worker 跑通闭环 + 换脑演示"，Codex 顺延一周，而不是降低验收标准。
