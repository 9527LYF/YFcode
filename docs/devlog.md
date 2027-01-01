# YFcode 开发日志

## M1 · 工程地基与配置（2026-12-29）— 完成

**交付**

- `D:\YFcode` 初始化为 git 仓库（分支 `main`，远端 `origin = https://github.com/9527LYF/YFcode.git`，尚未 commit/push）。
- pnpm workspace + TypeScript strict + ESM + Vitest；应用 `apps/cli`，包 `packages/{contracts,core,engine,workspace,orchestrator,adapter-codex}`（后四个为 M2–M4 占位）。
- `@yfcode/contracts`：`canonicalJson` / `sha256Digest` / `freezeContract` / `sealEvidenceBundle`；`PlanDraft`、`TaskContract`、`DeliverableEnvelope`、`EvidenceBundle`、`FlightState`、最小事件类型集合的 zod schema。
- `@yfcode/core`：`YF_HOME` 路径解析；`~/.yf/config.yaml` 严格校验 + 默认值深合并 + `resolveApiKey` 可读报错；`.yf/project.yaml` 校验（命名命令引用、argv 可执行名校验、`.yf/**` 强制保护）；`Redactor`；内容寻址 `ArtifactStore`；`SessionLog` JSONL；`Ledger`（better-sqlite3 WAL、`events/runs/tasks/attempts`、同事务投影、`user_version` 迁移）。
- `yf` CLI：`--version`、`init [--yes]`（git 仓库确保、package.json 命令识别、配置预览/确认/非交互保护、幂等不覆盖已有配置、错误退出码 0/1/2）。

**演示输出（本机）**

```text
$ pnpm yf --version
0.0.1

$ pnpm yf init --yes
✓ git 仓库：已初始化 git 仓库（新仓库默认分支 main）
✓ 识别到的命令：test, typecheck
✓ 已写入 .yf\project.yaml（验证命令：test）
```

生成 `.yf/project.yaml`：commands `test`/`typecheck` → `pnpm <script>`，timeoutSec 300；verification `["test"]`；protectedPaths `.yf/**`、`pnpm-lock.yaml`。

**验证**

- `pnpm typecheck`：通过（TypeScript 5.9.3 strict，`noUncheckedIndexedAccess`、`verbatimModuleSyntax`）。
- `pnpm test`：9 个测试文件、65 个用例全部通过（contracts 11 / core 42 / cli 12）。
- 真实模型/Codex 未涉及（M1 不需要）。

**决定与偏差**

- SQLite 驱动选定 `better-sqlite3@13.2.0`，见 ADR-0002；pnpm 11 需 `allowBuilds` 放行原生构建脚本。
- `PlanDraft.tasks` 在骨架 schema 中固定为恰好 1 个任务，与 v4 §5.2 对齐。
- `.yf/project.yaml` 解析后总是补入 `.yf/**` 保护路径；`verification.commands` 引用的命令名必须已定义。

**交给 M2 的接口**

- `@yfcode/contracts` 的 schema / digest 工具可直接用于模型结构化输出校验与会话摘要。
- `@yfcode/core` 的 `Redactor` 应注册 `resolveApiKey()` 得到的 key，并注入 `SessionLog`、`ArtifactStore`、`Ledger` 事件写入路径。

## M2 · 引擎与 Solo（2026-12-29）— 完成（含真实模型 smoke）

**交付**

- `@yfcode/engine`：
  - `OpenAiCompatibleGateway`（Vercel AI SDK `ai@7.1.22` + `@ai-sdk/openai-compatible@3.0.112`）：流式 text / reasoning / tool-call / usage / finish 事件映射；系统消息经 AI SDK 的 `instructions` 传入；`auth / rate_limit / quota / network / model_error / protocol / aborted` 错误分类；未产生任何输出前对 429/5xx/网络错误最多 2 次指数退避；AbortSignal 取消；支持注入 `sleep` 便于测试。
  - `AgentLoop`：流式模型调用 → 工具按序执行 → 结果回填 → 循环；`maxSteps`；`steer()` / `followUp()` 队列；`interrupt()`；观察者回调；每个模型可见请求/响应与每次工具调用、审批、拒绝写入 `SessionLog`（redact）；超长工具结果截断并落 `ArtifactStore`。
  - `ToolPolicy`：read/write 限工作区根内且经 `realpath` 防 symlink/junction 逃逸；写操作拒绝 `.git` 内部；exec 普通命令 `ask`、危险命令（`rm -rf`、`git push`、`curl | sh`、`Remove-Item -Recurse -Force`、`git reset --hard` 等）永远 `ask` 且无缓存键；会话级"同类命令始终允许"仅存内存、不跨会话、不缓存带 shell 链或选项开关的命令。
  - Worker 工具：`read_file`（行号/offset/limit/二进制检测）、`write_file`、`edit_file`（唯一匹配或 `replaceAll`）、`glob`（忽略 node_modules/.git）、`grep`（正则 + glob + maxResults）、`bash`（Windows PowerShell / POSIX bash；默认 60s 超时；`taskkill /T /F` 或进程组杀整棵进程树；环境变量剔除密钥；输出尾部 + 全量 artifact）。
  - `buildWorkerSystemPrompt` / `readAgentsMd`：Worker 指令 + `AGENTS.md`（截断 8 KB）。
- CLI：`yf solo "<goal>"` 单轮就地编码；`yf solo` REPL（`/new`、`/exit`）；终端审批 `[a]允许一次 / [s]本会话始终允许同类 / [d]拒绝（默认）`，非交互无审批器一律拒绝；流式输出、工具活动行、结束打印 git diff 统计与未跟踪文件；会话 JSONL 落盘 `~/.yf/sessions/<id>.jsonl`；未配置 key 时退出码 2 并给出可读提示。

**验证**

- `pnpm typecheck` 通过。
- `pnpm test`：16 个测试文件、113 通过 / 1 跳过（POSIX-only 进程树用例在 Windows 跳过；Windows 版进程树超时用例通过）。M2 新增 49 个用例（48 通过 + 1 跳过）：policy（命令分类/路径逃逸/junction/会话允许/危险命令）、shell（scrub env/正常执行/超时杀进程树/abort）、tools（六个工具全部行为）、gateway（本地假 OpenAI SSE 服务：文本流+usage、tool-call 分片+工具结果回传、429 重试、401 auth、503 重试耗尽、预取消、`x-opencode-session` 头透传）、session-affinity、AgentLoop（文本、工具调用、未知工具/非法参数、fail-closed、deny/allow_session、maxSteps、followUp、steer、取消、错误、截断+artifact）、Solo（就地修改+diff+会话日志、审批/会话记忆、拒绝、非交互拒绝、缺 key、REPL `/new`、非 git 目录、CLI 退出码）。
- 手工：`pnpm yf solo --help` 正常；无 key 执行 `pnpm yf solo "打个招呼"` 输出可读错误并以退出码 2 结束。

**真实模型 smoke（2026-12-29，用户已在 `~/.yf/config.yaml` 填好 key）**

- 首次真实请求失败：OpenCode Go 返回 `HTTP 400 MissingSessionID: Request is missing x-opencode-session and cannot be routed efficiently`。核对本地 opencode 源码（`packages/core/src/session/model-request.ts`、`packages/core/src/generate.ts:207`）确认：Go 网关按会话亲和 id 路由，opencode 自己会在请求上附加 `x-opencode-session`（值形如 `ses_<12 hex><14 base62>`）、`x-opencode-session-id`、`x-session-affinity`、`X-Session-Id`。**R1 结论：不需要额外组织头，但必须有会话亲和头。**
- 修复：`packages/engine/src/session-affinity.ts` 按 opencode 的 `SessionID.create()` 格式生成会话 id；`AgentLoop` 每个会话固定一个 `sessionAffinity`（同一对话跨多步请求复用，利于缓存路由），`ChatRequest.sessionAffinity` 透传给网关；`OpenAiCompatibleGateway` 每次请求用当前 affinity 构造 provider 并附加上述四个头。离线测试断言了本地假服务收到的头。
- smoke 1（只读，`D:\YFcode`）：`yf solo "只读查看 .yf/project.yaml 和 package.json，告诉我…不要修改任何文件，不要运行 shell 命令。"` → 2 步（read_file×2），`completed`，准确列出自定义命令与 package scripts，tokens in=3546 out=554，未改文件。
- smoke 2（写，临时 git 仓库）：`yf solo "创建 note.txt，内容为 hello from yf solo，然后用 read_file 读回来确认…"` → 3 步（write_file、read_file、总结），`completed`，文件内容正确（18 字节），tokens in=4746 out=298。
- smoke 3（审批 fail-closed，临时仓库，非交互 PTY）：让模型运行 `node --version` → 输出 `[需要审批] node --version → 非交互环境无法确认，已拒绝` 与 `⊘ bash: 用户拒绝执行`，模型如实汇报被拒，2 步 tokens in=3049 out=81。交互式 `[a]/[s]/[d]` 的真实终端确认仍依赖用户在普通 PowerShell 窗口手动体验（单元测试覆盖 allow_once/allow_session/deny 三条分支）。
- 安全检查：用脚本比对 `~/.yf/config.yaml` 的 key 与 `~/.yf/sessions/*.jsonl`，确认会话日志中不含密钥。
- 观察：真实工具调用质量良好（DeepSeek V4.1 Flash 会按提示只读、先写后读验证、遵守禁止 shell 的约束）；当前 CLI 卡片未展示本轮 tokens（已记入会话 JSONL 的 `turn.completed.usage`，可在后续 ResultCard/计程表里显示）。

**决定与偏差**

- AI SDK 7 不接受在 `messages` 里放 system 角色，网关改为把所有 system 消息合并后经 `instructions` 选项传入，其余消息保持模型无关格式。
- `commandCacheKey` 对带 `-` 选项开头的命令（如 `node -e ...`、`pnpm -C ...`、`powershell -Command ...`）不生成缓存键，防止 `[s]` 把 `node -e` 之类的任意代码执行归为同一类而放的过宽；只对 `程序 + 普通子命令`（如 `pnpm test`、`git status`）记忆。
- Solo 不写 Ledger 的 run/task/attempt 投影，仅落 `SessionLog` JSONL 与 `ArtifactStore`（与 v4-plan §15 一致）。

## M3 · Convoy（原生 Worker）与证据闭环（2026-12-29）— 代码与离线验证完成

**交付**

- `@yfcode/workspace`：`GitWorkspace`（隔离空 git config + 空 hooks 路径；`createAttemptWorktree` 建 `~/.yf/worktrees/<repoHash>/<runShort>/<taskId>/<attemptId>` 与分支 `yf/<runShort>/<taskId>/<attemptId>`；`collectSubmission` 对未提交改动以 `YFcode <yfcode@local>` 身份系统提交、空改动返回 `emptyDiff`、commits/changedFiles 全部由 git 计算；`diffPatch`；`mergeAttemptIntoIntegration` 在独立 integration worktree 做 `--no-ff` 合并，冲突自动 `merge --abort` 并返回 conflict；主工作区/index/分支不触碰）；`checkScope`（picomatch，dot+Windows nocase）；`runArgv`（cross-spawn 直接 argv、无 shell、Windows `.cmd` 兼容、超时杀进程树、输出上限、`spawnError`）；`scrubEnv`。
- `@yfcode/engine`：`ToolPolicy` 支持 `allowedWriteGlobs` / `mustNotEditGlobs`（受保护路径优先报告）；新增只读 `createDriverReadTools()`（`repo_read` / `repo_glob` / `repo_grep`，无任何写/执行工具）；`ToolRisk` 增加 `orchestrate`。
- `@yfcode/orchestrator`：`ConvoySession` / `runConvoy`（Run/FlightState 持久化；`plan_submit` 校验验证命令、合并 protectedPaths、冻结 TaskContract、渲染 PlanCard、用户确认/拒绝；`task_dispatch` → worktree → 可选 `project.yaml.setup` → 原生 Worker → 提交收集 → `verifyAttempt` → EvidenceBundle → `result_ready` 待决策 → 证据摘要回灌 Driver；`evidence_read`、`ask_user`；结果决策 `merge` / `merge_override`（仅 needs_review，记 `decision.override`）/ `rework`（新 Attempt + feedback）/ `abandon` / `save`；合并冲突记 `merge.failed` 并保持 pending；`reconcileInterrupted()` 把崩溃残留的活跃 Run/Attempt 标 interrupted、保留 result_ready）；`NativeWorkerRunner`（独立新会话 + SessionLog，合同简报含 allowedPaths/mustNotEdit/验证命令名/feedback，带 glob 限制的 ToolPolicy）；`verifyAttempt` L0 判定（空改动/命令失败或超时→rejected；越界/受保护/无命令→needs_review；spawnError/Worker 未完成→error；全绿且范围干净→verified；命令输出与 diff 全量入 artifact，证据封存 digest）；`cards.ts`（`renderPlanCard` / `renderResultCard` / `renderRunList` / `renderRunShow`）。
- CLI：`yf run <goal...> [--worker] [--model]`（PlanCard 确认、Worker bash 交互审批 `[a]/[s]/[d]`、ResultCard 决策、needs_review 二次确认、rework 原因、非交互 fail-closed）；`yf runs`、`yf runs show <runId>`。
- 支撑改动：`.yf/project.yaml` 新增可选 `setup` 命令（`pnpm install --frozen-lockfile --prefer-offline`，每个新 worktree 执行一次，失败记 error evidence 不归咎 Worker）；contracts `EVENT_TYPES` 增加 `run.completed`/`merge.completed`/`merge.failed`；`TaskContract.worker.kind` 改为 concrete native|codex。

**验证**

- `pnpm typecheck` 通过；`pnpm test`：22 个测试文件、151 通过 / 1 跳过（152）。
- 真实模型 smoke（临时 Node 演示仓库 `yf-real-convoy`，`node --import tsx apps/cli/src/index.ts --cwd … run --worker native`，使用 `~/.yf/config.yaml` 的 OpenCode Go key）：真实 Driver（deepseek-v4.1-flash）只读调研 5 个文件 → `plan_submit` 输出 PlanCard（用户输入 y）→ `task_dispatch` → 原生 Worker 读文件、`edit_file` 修复 `add`（尝试 bash 自测时因 CLI 当时未装配交互审批器被拒，如实声明未执行测试）→ 验证器独立运行 `node tests/calc.test.js` exit 0 → ResultCard（tokens 13205 in / 666 out）→ 用户输入 m 合并到 `yf/integration/c93b`，主检出未动；`yf runs` / `yf runs show run_c93b15be7a61` 正常展示。额外修复：`yf run` 命令现在默认给 Worker 装配与 Solo 相同的交互审批器；Driver 提示词澄清合并只进集成分支、不改主工作区。

**已知边界**

- 新 worktree 没有 `node_modules`；D:\YFcode 自举 smoke 依赖 `.yf/project.yaml` 的可选 `setup`（未做 setup 缓存）。自举 smoke 结果见后续补充。

**D:\YFcode 自举 smoke（2026-12-29，完成）**

- 在干净的 `48e9001` 上以交互式终端执行 `node --import tsx apps/cli/src/index.ts run --worker native "编写项目根目录 README.md：…只创建 README.md，不要修改其他文件。"`。
- 流程实测：真实 Driver（deepseek-v4.1-flash）只读调研仓库结构与 CLI 源码 → `plan_submit` 生成 PlanCard（范围 `README.md`，禁止 `.yf/**`、`pnpm-lock.yaml`，验证 `test` + `typecheck`）→ 用户 `y` 确认冻结 → `task_dispatch`：worktree 先执行 `setup`（`pnpm install --frozen-lockfile --prefer-offline`，成功，事件 `worker.event.kind=workspace_setup`）→ 原生 Worker 调研后 `write_file`/`edit_file` 创建 README.md，交互式审批逐条批准了 `git status`、`pnpm typecheck`、`pnpm test`、`git status; git diff --stat`（`[a]`）→ Worker 自测通过并总结 → 验证器在干净提交上独立运行 `pnpm test`（22 文件，151 passed / 1 skipped，29.4s）与 `pnpm typecheck`（2.1s）均 exit 0，范围检查通过 → `verified`，tokens in=226581 / out=4599 → ResultCard 用户输入 `m` 合并到 `yf/integration/3933`。
- 结果：`yf runs` 与 `yf runs show run_393384155d67` 完整展示 FlightState、合同、Attempt、证据与 25 条事件；随后将 `yf/integration/3933` 快进合并到 `main`（得到 `README.md`，提交 `1591b86`）。主工作区在合并前全程保持干净。真实运行也验证了 Worker 的 bash 交互审批在 `yf run` 中可用（修复后）。

**体验修正（用户反馈：对 `node tests/calc.test.js; echo ...` 输入 `s` 被直接拒绝）**

- 原因：`[s]` 的语义是按"命令类"写入本会话白名单；带 `;`/`&&`/`||`/`|`/反引号/`$(` 的复合命令无法安全归类（例如 `pnpm test; rm -rf …` 会借 `pnpm test` 的类放行任意后续命令），因此 `ToolPolicy` 故意不生成缓存键。旧实现对此直接拒绝，体验生硬。
- 修正：抽出共享 `apps/cli/src/approval.ts`（Solo 与 Convoy 共用）。对非危险、无可缓存键的命令输入 `[s]` 时，本次按"允许一次"执行并明确提示"本次仅允许执行这一次，不会加入本会话白名单"；危险命令输入 `[s]` 仍拒绝并提示改用 `[a]`。安全不变量不变（`policy.test.ts` 中复合命令永不被会话白名单覆盖的断言仍然成立）。

## M4 · Codex Worker（2026-12-29）— 实现与离线验证完成，真实 smoke 见下

**交付**

- `@yfcode/adapter-codex`：
  - `detectCodex`（`codex --version` 探测，缺失/超时给出可读错误）。
  - `CodexEventAccumulator`（`codex exec --json` JSONL 增量解析）：`thread.started`、`turn.started`、`item.started/updated/completed`（`agent_message`、`reasoning`、`command_execution`、`file_change`、`mcp_tool_call`、`web_search`、`error` 等）、`turn.completed`（usage 映射 input/cached/output/reasoning 并累计）、`turn.failed`/`error`；未知类型与无法解析的原始行保留在 `rawUnknownLines`，不抛异常；容忍乱序事件与多 turn 累计。
  - `CodexWorkerRunner`：`codex exec --json -s workspace-write -c 'approval_policy="never"' --cd <worktree> -`，**prompt 经 stdin 写入**（实测 0.180.0 `exec` 无 `-a`，且 Windows `.cmd` 不接受含换行的参数）；env 剔除密钥与宿主 `CODEX_*`（保留 `CODEX_HOME`）；读取 stdout JSONL 实时归一化并写独立 `SessionLog`（`codex.event`），raw stdout/stderr 各自入 artifact；超时杀进程树；非 0 退出、exit-0 但带 error/turn.failed、CLI 缺失都返回 failed outcome + 可读 error；成功返回 `workerVersion`、`tokens`、`sessionId`、`rawLogRef`。
- `@yfcode/contracts`：`DeliverableEnvelope.workerVersion?`、`EvidenceBundle.worker?{kind,version?}`（可选字段，向后兼容）。
- `@yfcode/workspace` / `verifier` / `cards`：提交收集透传 `workerVersion`；EvidenceBundle 记录 worker 来源；ResultCard 显示 `Worker: codex <版本>`。
- `@yfcode/orchestrator`：默认装配 `native` + `codex` 两个 runner（测试可覆盖或注入 `codexCommand`）；Worker 选择保持 `--worker` > 合同 `workerKind` > 配置默认；失败/超时进入 error evidence 与打回路径。
- CLI：`--worker codex` 可用；非法 worker 值给出可读错误与退出码 2；`--worker` 帮助文本更新。
- `fixtures/codex/`：`success-fix-calc.jsonl`、`unknown-and-malformed.jsonl`、`out-of-order.jsonl`、`error-event.jsonl`（按本机 0.180.0 实际事件形状脱敏录制/整理），以及测试用 `fake-codex.mjs`。

**验证**

- `pnpm typecheck` 通过；`pnpm test`：26 个测试文件、173 通过 / 1 跳过（174）。
- 新增 19 个用例：parser（成功 fixture、分块输入、未知/畸形行逐字保留、乱序、错误事件）、`codexChildEnv`、`detectCodex`、runner（fake CLI 成功/非零/stderr/exit-0 error/超时杀进程/缺失 CLI，断言参数与 stdin prompt、CODEX_* 与密钥剥离、artifact/SessionLog）、orchestrator Codex 集成（成功→verified→合并到集成分支、越界→needs_review、exit3→error、超时→error、缺失 CLI→error）、CLI（`--worker codex` 经真实适配器 + fake CLI 跑通并显示 `Worker: codex 0.180.0-fake`）。

**真实 Codex smoke（2026-12-29，D:\YFcode，完成）**

- 干净基线 `1bceed9` 上执行 `node --import tsx apps/cli/src/index.ts run --worker codex "在仓库根目录创建 .gitattributes 文件，统一文本文件换行：内容包含 * text=auto eol=lf，并确保常见二进制文件（如 *.png、*.jpg）标记为 binary。只创建该文件，不要修改其他文件。"`。
- 流程：真实 Driver 出 PlanCard（范围 `.gitattributes`，验证 `test` + `typecheck`）→ 用户 `y` → worktree 执行 `setup`（`pnpm install --frozen-lockfile --prefer-offline`）→ `CodexWorkerRunner` 检测到 `codex 0.180.0`，以 `codex exec --json -s workspace-write -c 'approval_policy="never"' --cd <worktree> -` + stdin prompt 运行 → Codex 在 worktree 内执行多条 PowerShell 检查、用 apply_patch 创建 48 行 `.gitattributes`、运行 `pnpm typecheck` 通过、运行 `pnpm test` 失败（见下）→ 退出码 0，归一化事件写入独立 SessionLog，raw stdout/stderr 入 artifact → 验证器在 Codex 沙箱外独立运行 `pnpm test` exit 0（72.2s，26 文件 173 通过 / 1 跳过）与 `pnpm typecheck` exit 0（5.7s），范围检查通过 → **verified**（Worker：`codex 0.180.0`；tokens 112154 in / 4134 out）→ ResultCard 用户 `m` 合并到 `yf/integration/2749`，随后快进合并到 `main`（`75b3c7a`，`.gitattributes` 入库）。
- **R3 结论（原生 Windows / Codex 0.180.0 实测）**：
  1. `codex exec` 没有 `-a/--ask-for-approval`；正确写法是 `-c 'approval_policy="never"'` + `-s workspace-write`。
  2. Windows `.cmd` shim 不接受含换行的命令行参数（`Arguments cannot contain line breaks when executed through cmd.exe`）；prompt 必须经 stdin（末尾 `-`）传入。
  3. 嵌套在另一个 Codex 运行时里执行时，宿主注入的 `CODEX_*` 环境变量会让子 Codex 误用宿主 app-runtime provisioning 并报 `app runtime provisioning service is unavailable`（文件写入、命令执行全部失败）；`codexChildEnv` 剥离除 `CODEX_HOME` 外的 `CODEX_*` 后恢复正常。
  4. Codex 自带的 Windows `workspace-write` 沙箱允许工作区内 `file_change` / `command_execution`，但拦截本地回环网络（`gateway.test.ts` 绑 `127.0.0.1` 报 `EACCES`）以及部分进程树/临时目录清理（`EPERM`），导致 Codex Worker 在沙箱内自跑 `pnpm test` 出现 9 个环境性失败；它如实汇报了失败。验证器在沙箱外独立重跑全部通过，说明"Worker 自述不是证据、证据门禁为准"的设计价值；后续 Codex 任务若依赖本地回环测试需知悉该沙箱限制。
  5. 观察：Codex 产出的 `.gitattributes` 内容完整且全部 LF；CLI 中 Codex 事件会显示为 `command_execution`/`file_change` 工具行（已截断过长命令，避免刷屏）。
- 失败/越界路径：由 fake codex 集成测试覆盖（越界改动 → needs_review；非 0 退出 → error；超时 → 杀进程树并 error；缺失 CLI → error；exit-0 带 error/turn.failed → failed）；未再消耗真实 Codex 额度跑失败任务。

## M5 · 招牌：FlightState 与换脑续驾（2026-12-30）— 完成

**交付**

- `@yfcode/contracts`：`FlightState` 增加 `driverSessions?`（历任 Driver 会话 id/模型/开始时间）；`pending.plan_approval` 持久化 `draft?` 与 `contract?` 以便恢复时直接重绘 PlanCard；`EVENT_TYPES` 增加 `driver.session_started`。
- `@yfcode/orchestrator`：
  - `ConvoySession` 重构为可按新 Run 或恢复 Run 两种入口运行：`run()` 启动全新 Driver 会话并记录 `driver.session_started`；`resume(runId, resumeModel?)` 从 `runs.flight_json` 用 `flightStateSchema` 校验重建 `taskState`/workspace，并按状态分流：
    - `pending=plan_approval`：直接重绘 PlanCard、回调确认/拒绝、走同一 `#applyPlanDecision`；之后启动新 Driver 会话执行/修订计划；
    - `pending=merge_decision`：直接重绘 ResultCard 并走同一决策逻辑；用户选合并/放弃/保存时**无需任何模型调用**即可完成，选打回时才创建新 Driver 会话带着打回原因继续派单；
    - `interrupted`/`ready`/`planning`：`reconcileInterrupted` 已把崩溃残留的活跃 Run/Attempt 标 interrupted、关联任务置 error 并写 nextAction；恢复时回到 `ready`/`planning` 并启动新 Driver 会话；
    - 终态 Run 拒绝恢复（UsageError）。
  - `--model` 换脑：`#switchBrainIfRequested` 在恢复边界更新 `flight.brain.model` 与 `runs.driver_model`，写恰好一次 `brain.switched` 事件（含 from/to/fromSessionId）及决策；模型不变不产生该事件。新 Driver 会话通过 `#createDriverSession` 新建独立 SessionLog（旧 JSONL 只读归档），`driverSessions` 记录两段会话。
  - `buildFlightBriefing`（`packages/orchestrator/src/briefing.ts`）：从 FlightState + 账本投影生成模型无关的中立简报（目标、阶段、当前模型、冻结合同、尝试/证据摘要、最近决策、未决问题、nextAction、本次恢复待处理事项），作为新 Driver 会话的首条用户消息；不加载旧 transcript。所有阶段补齐 `nextAction`。
  - 导出 `runConvoyResume(options)` 与 `resumeModel`；`renderRunShow` 显示 `Driver 会话: <id>(modelA) → <id>(modelB)`。
- CLI：新增 `yf resume <runId> [--model <id>]`（`apps/cli/src/commands/resume.ts`），复用 PlanCard/ResultCard/审批/观察者交互与退出码语义；`--model` 可传任意已配置给 `gatewayFor` 的模型 id。

**验证**

- `pnpm typecheck` 通过；`pnpm test`：27 个测试文件、183 通过 / 1 跳过（184）。
- 新增 10 个用例（`packages/orchestrator/test/resume.test.ts` 9 个 + `apps/cli/test/run.test.ts` 1 个）：
  1. 计划确认前换脑：种子 pending PlanCard + 旧会话文件，恢复时 CLI 直接重绘 PlanCard，确认后新 Driver B 会话只有 system + FlightState 简报（断言不含旧会话 `OLD_TRANSCRIPT_SHOULD_NOT_LEAK`），工具表仍只有 7 个只读/编排工具，恰好一次 `brain.switched`，旧会话文件字节不变，contract/attempt/evidence 完整且只派发一次；
  2. 计划被拒后换脑：新 Driver B 简报含拒绝原因，重新 plan_submit 修订范围并完成；`plan.proposed` 2 次、`contract.frozen` 1 次；
  3. 无 `--model` 恢复：新会话沿用原模型、不产生 `brain.switched`；
  4. 结果卡待决策 + `--model` 直接合并：零次模型调用，证据 id/digest 保持不变，`brain.switched` 记录且无多余 Driver 会话；
  5. 结果卡待决策 + `--model` 打回：新 Driver B 简报含被打回 attempt、证据 id、原因，带 feedback 重派为 attempt 2 并 verified 合并；证据 2 份、合同 1 份、旧证据不变；
  6. 崩溃恢复：活跃 Run/Attempt 被标 interrupted、任务置 error，恢复后新 Driver 简报含 interrupted 尝试，重新派发新 attempt 并完成；
  7. 终态 Run 拒绝恢复（UsageError）；
  8. Driver 角色纯度回归：注入式目标 + 恶意 `write_file`/`edit_file`/`bash`/`read_file` 全部被拒（4 条 `tool.rejected`），工具表无写/执行工具，主检出与 README 内容不变；
  9. `buildFlightBriefing` 内容单元测试；
  10. CLI `yf resume --model` 全流程：首跑保存 result_ready，恢复时 `r` 打回并填写原因，Driver B 以新模型运行并重派，`m` 合并；`yf runs show` 输出 `brain.switched`、`driver.session_started`、两段 Driver 会话与两个模型。
- **真实双模型 smoke（临时仓库 `yf-real-resume`，2026-12-30）**：
  1. `node --import tsx apps/cli/src/index.ts --cwd <temp> run --worker native --model deepseek-v4.1-flash "修复 src/calc.js 中的 add 函数，使 node tests/calc.test.js 通过。"`：真实 Driver（deepseek-v4.1-flash）规划 → 用户 `y` → 原生 Worker 修复 `a - b`→`a + b`；对复合命令 `node tests/calc.test.js; echo ...` 输入 `s` 实测新审批行为（提示无法记入白名单，本次允许一次）→ 验证器独立运行测试 exit 0 → ResultCard verified（evidence_75cd7e98dca1，tokens 8351/471）→ 用户输入 `s` 保存退出，Run `run_05c534527941` 停在 `result_ready`。
  2. `yf resume run_05c534527941 --model minimax-m3.1-flash`：CLI 从 FlightState 直接恢复待决策的 ResultCard（未调用旧模型）；用户输入 `r` 并填写原因"请给 src/calc.js 中的 add 函数补充一段简短的 JSDoc 注释说明参数与返回值，然后重新验证测试通过。" → 记录 `brain.switched: deepseek-v4.1-flash → minimax-m3.1-flash` 与 `decision.rework` → 全新 Driver B 会话（minimax-m3.1-flash）读取 FlightState 简报后调用 `evidence_read`/`repo_read`/`task_dispatch(feedback=…)` → 原生 Worker 添加 7 行 JSDoc 并保留加法实现 → 验证 `test` exit 0（199ms，范围检查通过）→ ResultCard verified（evidence_c005f0db4998，tokens 15168/686）→ 用户 `m` 合并到 `yf/integration/05c5`，Run 完成。
  3. `yf runs show run_05c534527941` 实测输出：`FlightState: phase=completed · brain=minimax-m3.1-flash`；`Driver 会话: session_db61232901d1 (deepseek-v4.1-flash) → session_76f6f3a55495 (minimax-m3.1-flash)`；决策含 `brain.switched`、两次 `task.dispatched`/`task.settled`、`decision.rework`、`decision.accepted`；事件时间线含 `brain.switched`、`driver.session_started`（resumed=false 与 resumed=true 各一次）、attempt 1（+1 −1）与 attempt 2（+7 −1）两份证据。
- 结论：招牌能力"可换脑续驾 + 驾驶员不碰代码"已由真实双模型跑通；账本可完整回放两个模型会话的交接。

## M6 · 加固、自举验收与收尾（2026-12-30）— 完成

**加固与体验修改**

- **取消/中断（SIGINT）**：`yf solo` 与 `yf run`/`yf resume` 接入 `SIGINT` → `AbortController`；取消信号贯穿 `ConvoySession` → Driver AgentLoop 模型请求/工具、Native Worker、Codex 子进程（杀进程树）、验证命令与 setup 子进程（`runArgv`），Run 标记 `cancelled` 并保留账本与工作树。新增测试：Codex runner abort → `cancelled`；orchestrator 信号在 Worker 中触发 → 工具收口、attempt 记 error evidence、Run cancelled；另有 AgentLoop/工具取消与 shell 进程树超时的既有测试。
- **密钥脱敏闭环**：`Ledger` 新增可选 `Redactor`（`new Ledger(dbFile, { redactor })`），事件 payload 与 runs/tasks/attempts 投影字段写入前脱敏；orchestrator 构造 Ledger 时始终传入。测试：完整 Convoy 运行（goal、Driver/Worker 输出均含 canary）后递归扫描 `~/.yf` 下 DB/WAL、artifacts、sessions 全文件均不含 canary，且事件与 run 行含 `[REDACTED]`；Ledger 单元测试直接查 SQLite 行确认。
- **Codex/工具大输出截断**：`CodexEventAccumulator` 对 `agent_message` 的会话日志副本截断到 4000 字符（完整输出保留在 raw artifact，`lastAgentMessage` 仍保留完整供最终 summary 取尾部 4000）；Adapter 观察者命令预览 160 字符；CLI 工具行命令/路径/模式截断 140 字符；Codex/adapter 原始 stdout/stderr 继续全量入 artifact。
- **健壮性**：Ledger 打开失败（路径是目录等）返回可读 `RuntimeError`（含路径）；`runArgv`/`runShellCommand` 超时或取消时 `exitCode` 规范为 `null`（不把 taskkill 退出码当命令退出码）；空模型响应（无文本、无工具调用）安全结束为 `completed/text=""` 并记 `model.response`，不崩溃不编造；非法工具参数/未知工具/危险命令/EOF fail-closed 回归保持通过。
- **体验**：新增 `yf runs show <runId> --verbose` 显示完整事件 payload；`ModelGateway` 对限流/5xx/4xx 错误补充"原因 + 下一步"提示；卡片配合命令截断避免刷屏。

**测试与验收**

- `pnpm typecheck` 通过；`pnpm test`：28 个测试文件、**191 通过 / 1 跳过**（192；跳过的只是 POSIX-only 进程树用例）。M6 新增 8 个回归用例（Ledger 脱敏、Ledger 不可打开、runArgv 超时、AgentLoop 空响应、Codex 大 agent_message 截断、Codex abort、orchestrator 信号取消、canary 全文件扫描）+ `runs show --verbose` 断言。
- **骨架 DoD（§0.1 四条硬标准）对照**：
  1. `yf solo` 真实小改动 + diff + 被拒越界/危险操作：M2 真实 smoke 在临时仓库创建 `note.txt` 并读回（diff 统计正确）；危险命令/越界/symlink/EOF 拒绝由 `policy.test.ts`、`approval.test.ts`、`solo.test.ts` 覆盖；真实运行中 `[s]` 复合命令降级为"本次允许一次"亦已验证。
  2. `yf run --worker native` 真实任务 → verified → 合并：M3 自举让真实 Driver（DeepSeek V4.1 Flash）+ Native Worker 创建根 `README.md`，验证 `pnpm test`+`pnpm typecheck` 全绿，合并入 main（`1591b86`）；M5 的 `yf-real-resume` 再次通过。
  3. `yf run --worker codex` 真实任务 → verified → 合并：M4 自举让 Codex 0.180.0 创建 `.gitattributes`，独立验证全绿并合并入 main（`75b3c7a`）。
  4. `yf resume --model` 换脑续跑 + `brain.switched`：M5 真实 smoke `deepseek-v4.1-flash` → `minimax-m3.1-flash` 打回重做并合并（`run_05c534527941`），`yf runs show` 展示两段 Driver 会话与 `brain.switched`。
  5. Driver 写文件被代码拒绝的记录：`convoy.test.ts` 与 `resume.test.ts` 角色纯度回归（恶意 `write_file`/`edit_file`/`bash`/`read_file` 全部 `tool.rejected`，主检出字节不变）及 Driver 只读工具表断言；真实运行中 Driver 也从未获得写/执行工具。

**S1 候选（按真实痛点排序，供下一轮决策）**

1. **worktree setup 缓存/依赖复用**：每个 attempt 都重新 `pnpm install`（M3/M4 自举与 M5 重做均重复安装），是当前车队最大的固定耗时；需要 setup 缓存的 key（lockfile hash + 工具链）、共享 store 硬链接/只读复用与失效策略。
2. **Diff 可见性与合并前审查**：`ResultCard` 目前只有改动统计与证据，M3/M4 真实 Driver 都指出无法逐行核对改动内容；应提供 `yf diff <attemptId>` / 卡片内 diff 摘要或可翻页审查、`evidence.diffRef` 直接打开。
3. **审批摩擦 + 任务收件箱（预授权权限信封）**：Solo/Worker 对复合命令与带选项命令几乎每次都要人工确认，Codex 非交互下没有审批桥；要兑现"离开-回来收 BatchReport"，需要合同级预授权信封（允许改 lockfile/联网/特定命令）+ Inbox 批量与 `needs_you` 跳过；这是 v4 S1 主线。
4. **失败自动处理与换人**：当前 Worker 失败/超时/越界只产生 error/needs_review 证据，靠人工打回或放弃；S1 增加可配置自动重试一次、按候选顺序换 Worker、回退 Native，并在 `runs show` 给出失败摘要与下一步建议。
5. **成本与上下文预算**：M3/M4 真实 Driver 单任务 tokens 可达 20 万+（只读调研多个文件），当前只记录不限制、ResultCard 只显示 Worker tokens；S1 加总预算/Driver token 计程表、上下文裁剪与超预算暂停。
6. **验证深度（L1/内容门禁）**：`.gitattributes` 这类任务现有测试全绿但不校验新增内容；S1/S2 引入 Driver 规划期最小 repro/内容断言（L1）与 IntentMap/Verified PR（S2 战略必保）。
7. **Codex Worker 增强**：接入 `codex app-server` 做运行中审批/steer/可中断，或至少对沙箱回环失败给出显式提示；保留 stdin prompt 与 `codexChildEnv` 清理。
8. **更多异构入口与界面**：Claude Code 适配器/ACP、外部 Brain（MCP/CLI 桥）、Web Crew Chat 驾驶舱、更多预授权工作区明细等，按用户反馈在 S2–S4 推进。

**已知限制**汇总见根 `README.md`「已知限制（骨架阶段）」；R1/R3 实测见 `docs/adr/0003-opencode-go-and-codex-windows-findings.md`。骨架阶段（M0–M6）至此完成，后续进入 S1，按上述真实痛点排序取用。

### 补充：Codex Worker 默认模型明确为 DeepSeek V4.1 Flash（2026-12-30）

- 背景：用户询问 `--worker codex` 实际调用什么模型，并要求默认调用 DeepSeek V4.1 Flash。此前 `config.models.codex` 默认值只是占位符 `"codex"`，orchestrator 构造 `CodexWorkerRunner` 时未传 `model`，因此 Codex 完全沿用自身 `~/.codex/config.toml`（本机为 `model_provider="opencode-console"`、`model="opencode-go/deepseek-v4.1-flash"`，恰好已经是 DeepSeek V4.1 Flash，但若用户改 Codex 配置就会漂移）。
- 实测模型 id：用真实 `codex exec -m deepseek-v4.1-flash`（只读）返回 `402 Payment Required: This model is from OpenCode API, which is billed from your balance, not your Go subscription… Switch to an OpenCode Go model`；改用 `-m opencode-go/deepseek-v4.1-flash` 成功返回 `OK` 并带 usage。结论：Codex 经 OpenCode Go 调用 DeepSeek V4.1 Flash 必须使用带 `opencode-go/` 前缀的模型 id。
- 修改：`defaultConfig().models.codex` 改为 `opencode-go/deepseek-v4.1-flash`；`ConvoySession` 把 `models.codex` 作为 `-m` 传给 Codex Worker；若 `models.codex: inherit`（或空串）则不传 `-m`，沿用 Codex 自身配置。`--model` 仍只覆盖 Driver 模型。测试更新：adapter runner 断言 `-m opencode-go/deepseek-v4.1-flash`、orchestrator Codex 集成与 CLI Codex 测试断言 fake codex 收到相同 `-m` 参数；文档同步更新 v4-plan §9.2/D7/§16 与 README 已知限制。

## S1.1 · 日常体验地基：setup 缓存与 diff 逐行审查（2026-12-30）— 完成

**交付**

- `@yfcode/workspace` 新增 `SetupCache`（`packages/workspace/src/setup-cache.ts`）：
  - `computeSetupCacheKey(worktreePath, setupArgv)`：`v1 + platform + arch + node 版本 + setup argv + worktree 内 lockfile/workspace 清单（pnpm-lock.yaml、package*.json、pnpm-workspace.yaml 等）内容哈希`；源码改动不影响键，依赖声明变化即失效。
  - `discoverDependencyDirs` 查找根与 workspace 包内所有顶层 `node_modules`（不深入其内部）；`SetupCache.save` 快照到 `~/.yf/setup-cache/<repoHash>/<key>/`（`tree/` + `meta.json`），先写临时目录再原子改名；Windows junction/POSIX symlink 采用两阶段复制（先复制目录与文件，再建链接），链接指向最终缓存路径而非临时目录。
  - `SetupCache.restore` 将快照克隆进新 worktree，绝对内部链接按新 worktree 根重映射（workspace 包链接仍指向新 worktree 自己的源码）；恢复失败返回 `restored:false` 与 `error`，清理本次已创建的部分目录后回退执行 setup。
  - `~/.yf/config.yaml` 所在目录新增 `setupCacheDir`（`YfPaths.setupCacheDir`）。
- `ConvoySession` setup 阶段接入缓存：命中时跳过 setup 命令并写 `worker.event(kind="workspace_setup", source="cache", cacheKey, restoredDirs, durationMs)`；未命中执行 setup，成功后保存快照并写 `source="executed", cacheKey, cacheSaved, ...`（恢复/保存失败也记录 `cacheRestoreError`/`cacheSaveError`，不阻断任务）。
- Diff 审查：
  - ResultCard 末行提示 `查看逐行 diff：yf diff <attemptId>`；
  - CLI 结果决策提示新增 `[v]查看 diff`，可在 `m/r/d/s` 决策前反复查看完整 patch（从 `EvidenceBundle.diffRef` 的 artifact 读取，不把全量 diff 塞进卡片/提示词）；
  - 新增 `yf diff <attemptId>`（`apps/cli/src/commands/diff.ts`），缺 attempt/证据/artifact 时给出明确错误。

**验证**

- `pnpm typecheck` 通过；`pnpm test`：29 个测试文件、**197 通过 / 1 跳过**（198）。
- 新增 6 个用例：`setup-cache.test.ts` 4 个（缓存键稳定性与失效、依赖目录发现、快照/恢复含 workspace 链接重映射、损坏缓存清理回退）；`convoy.test.ts` 1 个（rework 触发第二次 attempt 时 setup 不再执行、counter 只写一次、事件依次为 executed/cache 且 `restoredDirs=["node_modules"]`）；`run.test.ts` 1 个（ResultCard 输入 `v` 展示逐行 diff 后仍可 `m` 合并，`yf diff` 输出 patch、未知 attempt 报错）。
- **真实 smoke（隔离临时仓库 `yf-s1-smoke-1`，OpenCode Go `deepseek-v4.1-flash`，独立 `YF_HOME`）**：
  1. `yf run "修复 src/math.js 中的 add 函数…"`：真实 Driver 规划 → `y` → 原生 Worker 修复并由验证器跑 `test` 通过 → ResultCard verified（`attempt_fff1f727a950`），输入 `v` 实际显示 `src/math.js` 的 `-a - b` / `+a + b` 逐行 patch 后输入 `m` 合并到 `yf/integration/7273`；`yf diff attempt_fff1f727a950` 独立输出同一 patch。
  2. 同仓库第二个 Run（`run_608342a0ad40`）派发后账本事件 #41 为 `kind="workspace_setup", source="cache", restoredDirs=["node_modules"], durationMs=10`；外部 setup counter 仍为 `x`（首次执行 1 次后未再执行）。该 Run 因基线主分支仍保留故意失败的 `add` 测试、README 任务验证失败而被用户 Ctrl+C 取消；缓存命中结论已由事件与 counter 证实。
- 已知边界：仅覆盖 `node_modules` 类依赖目录（不处理 Python/Go 等虚拟环境）；无自动清理/配额命令（留给后续 `yf cache`）；缓存元数据版本不匹配时自动回退执行 setup。

## S1.2 · 权限信封与持久审批白名单（2026-12-30）— 完成

**交付**

- `@yfcode/contracts`：`taskPermissionsSchema`（`allowProtectedPaths`、`network: off|allowlist|on`、`networkAllowlist?`、`allowedCommands`）；`PlanTaskDraft.permissions?` 与冻结 `TaskContract.permissions?`（旧合同/未声明时省略，保持最严格默认与协议兼容）。
- 合同冻结（`ConvoySession.#handlePlanSubmit`）：
  - 校验并规范化 `permissions.allowedCommands`（复用 `commandCacheKey` 的命令类形态，拒绝选项开关/shell 链接等）；无效时 `plan_submit` 返回可读错误让 Driver 修正；
  - `mustNotEdit = (draft.mustNotEdit ∪ project.protectedPaths) − permissions.allowProtectedPaths`（精确同名移除）；`permissions` 随合同冻结进入 `frozenDigest`，写入账本与 FlightState；
  - 范围检查与 Worker ToolPolicy 都使用生效后的 `mustNotEdit`，因此信封内受保护路径可正常通过；未声明的受保护路径仍 `needs_review`/拒绝。
- PlanCard 始终显示 `预授权信封` 行（无信封时明确显示"最严格默认"）；Worker 合同简报（Native 与 Codex prompt）同步说明信封。
- `@yfcode/engine`：`ToolPolicy` 新增 `preAuthorizedCommands`——普通非危险命令类命中即 `allow`（记录原因），危险黑名单（递归删除、`git push`、下载即执行等）始终先询问、永不因预授权/白名单放行；复合命令因无 `cacheKey` 仍逐条询问。
- `@yfcode/core` 新增 `.yf/policy.yaml`（`version: 1; approvals: { commands: [] }`）：`loadPolicyConfig`/`savePolicyConfig`/`parsePolicyConfig`/`normalizePolicyCommandClass`/`policyConfigPath`；缺省文件返回空白名单，非法 YAML/字段/命令类抛 `ConfigError`/`UsageError`。
- 新会话加载：`NativeWorkerRunner` 接收 `projectApprovalCommands`（`ConvoySession` 启动时从 repo 根的 `.yf/policy.yaml` 读取）并与合同 `permissions.allowedCommands` 合并进 Worker `ToolPolicy`；`yf solo` 每次 `createSession`（含 REPL `/new`）重新加载 `.yf/policy.yaml` 初始化 `ToolPolicy`。原 `[s]` 会话内存语义不变。
- CLI 新增 `yf policy list | allow <classes...> | revoke <classes...>`（`apps/cli/src/commands/policy.ts`），写入带说明注释的 `.yf/policy.yaml` 并校验；`README`/`v4-plan` 命令表同步。

**验证**

- `pnpm typecheck` 通过；`pnpm test`：31 个测试文件、**208 通过 / 1 跳过**（209）。
- 新增 11 个用例：`policy-config.test.ts` 4 个（缺省/规范化/非法输入/保存回读）；`policy.test.ts`（engine）1 个（预授权普通命令放行、复合命令仍问、危险命令仍问）；`apps/cli/test/policy.test.ts` 2 个（list/allow/revoke 写文件与非法输入）；`convoy.test.ts` 3 个（信封冻结+PlanCard+允许受保护 `package.json` 与预授权命令且零审批→verified；无信封改 `package.json`→needs_review 且 touchedProtected 含 `package.json`；`.yf/policy.yaml` 新 Convoy 会话零审批放行）；`solo.test.ts` 1 个（`.yf/policy.yaml` 新 Solo 会话零审批放行白名单命令）。
- **真实 smoke（隔离临时仓库 `yf-s1-smoke-2`，`deepseek-v4.1-flash`，独立 `YF_HOME`）**：
  1. `yf policy allow "npm test"` 实际写入 `.yf/policy.yaml` 并 `yf policy list` 显示 `- npm test`。
  2. `yf run --worker native "修复 src/math.js…；同时在 package.json 的 scripts 中新增 check 脚本…；请在计划权限信封中允许修改 package.json，并预授权 npm test 命令"`：真实 Driver 的 PlanCard 显示 `预授权信封：允许修改受保护路径=package.json；网络=off；免审批命令=node, npm, npm test`；用户 `y` 后 Worker 同时修改 `src/math.js` 与受保护 `package.json`，独立验证 `test` exit 0，范围为 allowedPaths 内且 **touchedProtected 为空** → verified（`attempt_2151ca8a740a`、`evidence_98798a834a61`）→ 用户 `m` 合并（`run_bbf26cd61714`）。
  3. 同一仓库新开 `yf solo "只执行 npm test 这一条命令并汇报结果；不要修改任何文件…"`：在存在 `.yf/policy.yaml` 的新 Solo 会话中，真实 Worker 调用 `npm test` 时**没有出现审批提示**，直接执行并汇报 exit 1（基线故意失败）及原因；证明持久白名单对新会话生效。说明：真实 Convoy Worker 自发使用 `npm test; echo …` 等复合命令时仍会触发逐条审批（`commandCacheKey` 对复合命令为空，符合设计）。
- 已知边界：`permissions.network` 目前随合同声明与展示，S1 尚未实现网络隔离/代理强制；权限信封只能精确移除 `mustNotEdit` 中的同名保护项并预授权非危险命令类，不能绕过危险命令黑盒、仓库外写入或 git 内部保护。

## S1.3 · 任务收件箱与批量车队（2026-12-30）— 完成

**交付**

- `@yfcode/contracts`：新增 `inboxItemStateSchema`（`queued|working|merged|needs_you|blocked|failed|cancelled`）、`batchStatusSchema`、`batchCeilingSchema`；`newId` 增加 `inbox_`/`batch_` 前缀；`EVENT_TYPES` 增加 `inbox.item_added/removed`、`batch.started/item_started/item_settled/settled/report_created`、`budget.exceeded`、`policy.auto_approved`、`decision.auto_retry`；`flightDecisionSchema.by` 增加 `policy`；`taskPermissionsSchema` 各字段补充 `.describe()`，明确 `allowedCommands` 可填命令类或项目命令名。
- `@yfcode/core` Ledger schema **v2**（`user_version=2` 增量迁移，v1 账本原数据保留）：
  - 新表 `inbox_items`（goal/task_type/paths_hint_json/depends_on_json/state/reason/run_id/batch_id/result_ref/时间戳）与 `batches`（repo_root/item_ids_json/budget_minutes/max_cost_usd/concurrency/ceiling_json/status/report_json/时间戳）；
  - 新方法 `addInboxItem/upsertInboxItem/getInboxItem/listInboxItems/removeInboxItem`、`createBatch/upsertBatch/getBatch/listBatches`；写入经过 `Redactor`；`listInboxItems` 按创建顺序（`created_at,rowid`）。
- 无人值守 `ConvoySession`（S1.2 权限信封之上）：
  - `RunConvoyOptions.unattended = { policy: ceiling }`；计划批准前检查 `permissions` 与生效 `mustNotEdit` 是否全部落在 ceiling 内（受保护路径按 `--allow-protected` glob 覆盖，网络非 off 需要 `--allow-network`，`allowedCommands` 必须在批次命令天花板内），命中则由 `by:"policy"` 自动批准并写 `policy.auto_approved` 事件，越界则 `policy.denied` 并中止本条目为 `needs_you`（不阻塞其他条目）；
  - `permissions.allowedCommands` 支持项目命令名（如 `test`）在冻结时换算成 `commandCacheKey` 命令类（`normalizeContractAllowedCommands`），修复真实 Driver 把 `test` 当命令类导致误判越界的问题；
  - 无人值守 Worker 预授权合并项目 `.yf/policy.yaml`、合同 `permissions.allowedCommands` 与批次 ceiling 命令；approver 对 ceiling 内非危险命令自动允许，对任何 ceiling 外/危险命令中止条目为 `needs_you`；Worker system prompt 附加无人值守约束（只用文件工具与预授权简单命令，避免复合命令/选项开关）；
  - `ask_user` 在无人值守下不等待，直接中止条目为 `needs_you`；验证 verified 后停在 `result_ready` 交回 BatchRunner 合并到批次集成分支，非 verified（needs_review/rejected/error）由 BatchRunner 映射为 needs_you/blocked/failed；`ConvoyResult.needsYouReason` 透传中止原因。
- `@yfcode/orchestrator` 新增 `batch.ts`（`runBatch`、`evaluateBatchConcurrency`、`pathsHintsOverlap`）与 `inbox-cards.ts`（`renderTodoList`、`renderBatchList`、`renderBatchReport`）：
  - 取出全部 `queued` 条目按创建顺序做依赖拓扑调度（依赖失败/阻塞/needs_you → 依赖者 `blocked(dependency_blocked)`；环/无法满足同样安全阻塞）；
  - `concurrency=2` 保守校验：所有条目 `pathsHint` 非空且两两不重叠才并行，否则降级 1 并把原因写入报告（glob 按静态前缀保守比较）；
  - 每个条目一次 `runConvoy(unattended)`；`verified` → `GitWorkspace.mergeAttemptIntoIntegration({ runId: batch.id })` 合并到 `yf/integration/<batchShort>`（冲突 `blocked(merge_conflict)`，失败 `merge_failed`）；`needs_review`→`needs_you`；`rejected`→`blocked(verification_failed)`；`error`/异常→`failed`；成功状态/原因/runId/resultRef 写回 inbox_items；
  - 批次预算：active 墙钟（S1.3 无人值守 humanWait=0）耗尽后停止派发，未开始条目在账本保持 `queued`、报告标 `budget_exhausted`；active 条目预算到期用子 `AbortController` 中止并标 `blocked(budget_exhausted)`；`--max-cost-usd` 因订阅制费用 unknown 仅记提示；
  - 全部结算后若有合并，在批次集成分支 worktree 执行项目 `test` 全量命令一次，日志入 artifact，结果/`integrationTestStatus` 入报告；失败标 `integration_test_failed` 且不自动回滚；
  - `BatchReport`（version 1）持久化到 `batches.report_json`，记录 per-item state/reason/run/attempt/evidence/verdict/tokens/activeMs/humanWaitMs/merge、天花板、并发、预算、集成测试、totals、flags/notes；事件 `batch.started`、`batch.item_started`、`batch.item_settled`、`batch.settled`、`batch.report_created`。
- CLI：
  - `yf todo add "<goal>" [--type <t>] [--paths a,b] [--depends-on id...]`（校验类型与依赖存在）、`yf todo list`（显示状态/原因/`-` 占位）、`yf todo remove <id>`（仅 queued）；
  - `yf inbox start [--budget-minutes N] [--max-cost-usd X] [--concurrency 1|2] [--allow-protected globs] [--allow-network] [--allow-commands classes] [--worker native|codex] [--model <id>]`：构造 ceiling（项目 `.yf/project.yaml` 命名命令的 commandCacheKey 默认加入 `allowedCommands`，再并 `--allow-commands`），打印 BatchReport、分支与 `yf inbox show` 提示；SIGINT 中止当前条目并保留账本/工作树；
  - `yf inbox list`（本仓库批次，带 merged/needs_you/blocked/failed/queued 汇总）、`yf inbox show <batchId>`（回看持久化报告）。

**验证**

- `pnpm typecheck` 通过；`pnpm test`：33 个测试文件、**217 通过 / 1 跳过**（218）。
- 新增 9 个用例：`ledger.test.ts` 2 个（v1→v2 原地迁移保留原 Run 并建新表；inbox/batch CRUD、过滤、排序、脱敏与 v1 测试期望更新）；`batch.test.ts` 4 个（真实 ConvoySession 3 条目批量：2 merged + 1 needs_you 不阻塞、合并进 `yf/integration/<short>`、集成测试 passed、主检出未动、事件与账本状态正确；依赖失败传播 blocked(dependency_blocked) 且不调用依赖者 runConvoy；预算耗尽后未开始条目保持 queued + flag + maxCost 提示；并发降级与 pathsHint 重叠判断）；`inbox.test.ts` 2 个（todo add/list/remove 与校验；`inbox start` CLI 层完整批量 + `inbox list/show` + `todo list` 显示 merged/needs_you 与原因）；`convoy.test.ts` 1 个（allowedCommands 项目命令名/命令类规范化）。
- **真实 smoke（隔离临时仓库 `yf-s1-smoke-3`，`deepseek-v4.1-flash`，独立 `YF_HOME`）**：
  1. 第一次批量（`batch_9dcdc480a26a`）暴露两个真实问题：Driver 在目标里看到“不要运行任何命令”时提交了空 `verificationCommands`（no commands → needs_review），以及 Driver 把项目命令名 `test` 写进 `permissions.allowedCommands` 被当作非法命令类。修复：给 permissions schema 加字段描述，并在冻结时把项目命令名换算成命令类；在 smoke 目标里明确“验证命令请使用 test、Worker 不要自行运行命令”。
  2. 第二次批量（`batch_c00bb9d3974f`，`yf inbox start --budget-minutes 10 --worker native`，收件箱 3 个 queued 独立任务，ceiling 默认：`allowProtectedPaths=[]`、`allowNetwork=false`、`allowedCommands=[node tests/basic.test.js]`）：流程无人工交互跑完 81.5s，结果 **merged=2, needs_you=1**：README 追加任务 verified → 合并 `yf/integration/c00b`（`attempt_be6759bde2d3`/`evidence_b1cf8ad2147d`，提交 `ee3821…`）；创建 `src/notes.js` 任务 verified（`attempt_35bb9c50bf06`/`evidence_63faf4c03e01`，映射后的 `allowedCommands` 在 ceiling 内）→ 合并（提交 `53fa00…`）；修改受保护 `package.json` 的任务自动规划申请 `allowProtectedPaths=["package.json"]`，因 ceiling 未开启 `--allow-protected` 被 `policy.denied` 立即中止为 `needs_you`（`run_3c90ff691d32`，原因含“受保护路径 package.json 未被批次 --allow-protected 覆盖”），未阻塞后续条目且未修改主检出。集成 worktree 全量 `test`（`node tests/basic.test.js`）exit 0（311ms），报告 `集成测试: passed`、`active 81.5s`、`humanWait 0.0s`、tokens 合计 16999 in / 2373 out、费用 unknown；主工作区 README/src 未变。
  3. `yf inbox show batch_c00bb9d3974f` 回看报告成功；`yf todo list` 显示两条 `merged` 与一条 `needs_you` 及原因。
- 已知边界：S1.3 的 active 计时为批次墙钟（S1.4 加入 Driver/Worker tokens 计程与 humanWait 扣除）；未开始条目预算耗尽保持 queued，需下次 `yf inbox start` 继续；`needs_you` 条目保留 run/attempt/worktree/证据供人工处理，不自动回滚已合并条目。

## S1.4 · 失败自动处理与成本/耗时可见（2026-12-30）— 完成（S1 收官）

**交付**

- `@yfcode/core` 配置：`retry: { maxAutoRetries: 1, fallbackToNative: true }` 加入严格 schema 与 `defaultConfig()`（`~/.yf/config.yaml` 可覆盖；`maxAutoRetries: 0` 可关闭自动重试）。
- `@yfcode/contracts` FlightState 增加可选 `usage`（`driverInputTokens/driverOutputTokens/workerInputTokens/workerOutputTokens`）与 `timing`（`wallMs/humanWaitMs/activeMs`），旧 FlightState 仍可解析。
- `@yfcode/orchestrator` ConvoySession：
  - `#handleTaskDispatch` 改为按 attempt 循环：仅当证据 `verdict="error"`（Worker 非正常完成/超时/缺失 CLI/setup 失败/验证基础设施错误）且未超过 `config.retry.maxAutoRetries` 时自动重试；保留旧 attempt 的 error EvidenceBundle 与 `evidence.created`/`verify.finished` 事件；记录 `decision.auto_retry`（`by:"policy"`，payload 含 failedAttemptId/failedEvidenceId/failedVerdict/nextWorker/retryIndex/maxAutoRetries/reason）；若合同 Worker 是 `codex` 且 `fallbackToNative=true`，下一次 attempt 用 native runner（合同不改，attempt/evidence workerKind 如实为 native）；否则同 Worker 重试；第二次仍 error 正常交回 Driver/用户；`rejected` 永不自动重试；`#autoRetriesUsed` 按 task 记账，后续再次 dispatch 也不会超过总次数。
  - 计程：Driver 每轮 `runTurn.usage` 累加，Worker 每次 attempt 的 Evidence cost tokens 累加（含失败 attempt）；`ConvoyResult.usage = { driver, worker, total }`、`ConvoyResult.timing = { wallMs, humanWaitMs, activeMs }`、`budgetExceeded?`；`FlightState.usage/timing` 随每次 commit 持久化。
  - 人工等待：`confirmPlan`、`decideResult`、`askUser` 与交互审批器 approver 全部经 `#measureHumanWait` 计时；unattended 自动策略不计人工等待。
  - 预算：`RunConvoyOptions.budget.maxMinutes` 按 `activeMs = wallMs - humanWaitMs` 判定（每轮 Driver turn 前后检查）；超预算时以 `budget_exceeded` 结束当前 run、返回 `budgetExceeded:true` 与 exitCode 1，人工等待不计入预算。
  - BatchRunner 将每个条目的 `remainingMs` 作为 `budget.maxMinutes` 传入 ConvoySession，并把 `result.budgetExceeded` 映射为 `blocked(budget_exhausted)`；报告 per-item 与 totals 使用 `ConvoyResult.usage.total`（Driver+Worker 合计 tokens）和 `timing`（activeMs/humanWaitMs），批次 budget/totals 的 activeMs = wall − humanWaitMs；`--max-cost-usd` 仍只记录提示。
- 展示：
  - `yf run` / `yf resume` 完成摘要新增两行：`用量：Driver … · Worker … · 合计 … · 费用 unknown（订阅制）` 与 `计时：wall …s · humanWait …s · active …s`；
  - `yf runs show` 从 FlightState 显示 `用量:` 与 `计时:`；ResultCard 仍显示本 attempt 的 Worker tokens；
  - BatchReport 每项与合计显示 active/humanWait/tokens/费用 unknown（S1.3 的 Worker-only tokens 升级为 Driver+Worker 合计）。

**验证**

- `pnpm typecheck` 通过；`pnpm test`：34 个测试文件、**222 通过 / 1 跳过**（223）。
- 新增 5 个 `retry-timing.test.ts` 用例 + 既有测试增补断言：
  1. fake Codex `exit3` → 自动回退 native（`maxAutoRetries:1, fallbackToNative:true`）→ 最终 verified；合同仍 `worker.kind=codex`，attempts 为 `[codex/error, native/verified]`，旧 error EvidenceBundle 保留且 infraError 含“Codex 退出码 3”，事件恰有 1 条 `decision.auto_retry`（`nextWorker:"native"`）与 2 条 `evidence.created`，FlightState decision `by:"policy"`；
  2. native 连续 error：自动重试一次后停止，共 2 个 attempt 均 error，`decision.auto_retry` 恰 1 条，不无限重试；
  3. `rejected` 不自动重试：用户手动 rework 才产生第 2 个 attempt，无 `decision.auto_retry`；
  4. tokens/timing 精确累计：Driver 34 in/14 out、Worker 22 in/9 out、合计 56 in/23 out；`ConvoyResult.usage/timing`、FlightState.usage/timing、`renderRunShow` 的“用量:/计时:”一致；
  5. 人工等待排除预算与 active 超预算：confirmPlan 等待 1500ms、budget 1200ms active 仍 completed（wall > 1200、humanWait≥1400、active<1200）；250ms 慢流式响应在 120ms active 预算下 `budgetExceeded:true`、status=failed、exitCode=1；
  6. 既有失败类 Codex/Convoy 用例显式 `maxAutoRetries:0` 保持单 attempt 语义；CLI `run.test` 增加摘要/`runs show` 的用量与计时断言；`batch.test` 增加每项/合计 tokens 与 humanWait 断言；`config.test` 增加 retry 默认/覆盖/非法值断言。
- **真实 smoke（隔离临时仓库 `yf-s1-smoke-4`，`deepseek-v4.1-flash`，独立 `YF_HOME`）**：
  1. PATH 前置 fake `codex.cmd`（`FAKE_CODEX_MODE=exit3`）运行 `yf run --worker codex "修复 src/calc.js 中的 add 函数…"`：真实 Driver 规划（Worker：codex）→ 用户 `y` → Codex 子进程 exit3 → attempt `attempt_47ef766c68d4` error evidence `evidence_1e67d28e6cbe`（保留）→ `decision.auto_retry`（`[policy]`，`nextWorker: native`）→ native attempt `attempt_120281ac67b6` 由真实 Worker 修复 `a - b`→`a + b`，验证 `test` exit 0 → verified（`evidence_3ff0e04dae33`）→ 用户 `m` 合并到 `yf/integration/7b96`，Run `run_7b9652697aaf` 完成。
  2. 完成摘要实测输出：`用量：Driver 29371 in / 1363 out · Worker 11098 in / 525 out · 合计 40469 in / 1888 out · 费用 unknown（订阅制）`；`计时：wall 141.4s · humanWait 103.2s · active 38.2s`（交互等待计入 humanWait 并从 active 中扣除）。
  3. `yf runs show run_7b9652697aaf` 实测显示 `[policy] decision.auto_retry: attempt_47ef766c68d4 error → native（第 1 次自动重试）`、两个 attempt（codex/error + native/verified）、`用量: Driver 29371 in / 1363 out · Worker 11098 in / 525 out · 合计 40469 in / 1888 out`、`计时: wall 141.4s · humanWait 103.2s · active 38.2s`。
- **S1 收官对照**：S1.1 setup 缓存/diff 审查、S1.2 权限信封/持久白名单、S1.3 收件箱/批量 BatchReport、S1.4 自动重试回退/计程预算均已实现并有自动化 + 真实 smoke；`docs/s1-plan.md` §4 六条 DoD 全部满足。S2 候选（L1/L2 证据门禁、意图映射 diff、Verified PR、验证瘦身等）仍按 v4-plan §19 留待后续，不在 S1 范围。

## S2.1 · L1 红灯先行（repro 基线红→提交绿）（2026-12-30）— 完成

**交付**

- `@yfcode/contracts`：`verificationLevelSchema`（L0/L1/L2）；`reproDraftSchema`/`reproRedSignatureSchema` 进入 `PlanTaskDraft`（`verificationLevel?`、`repro?`、`acceptanceClauses?`）；`TaskContract.inputs.acceptanceClauses?` 与 `TaskContract.verification` 增加 `level?`、`repro?`（冻结文件 `sha256` + `baseline` 结果）、`reproDegraded?`；`EvidenceBundle.verification` 增加 `level?`、`repro?`、`integrityViolations?`；事件 `repro.baseline`/`repro.degraded`；ID 前缀 `gate`。
- `@yfcode/workspace`：`GitWorkspace.createDetachedWorktree` / `removeWorktree`，在 `~/.yf/worktrees/<repoHash>/<runShort>/verification/` 创建 detached 基线/probe 工作树，不创建分支、不污染主仓库。
- `@yfcode/orchestrator` 新增 `repro.ts`：
  - `freezeReproFiles`（安全相对路径 + sha256）、`writeOverlayFiles`/`checkOverlayIntegrity`（overlay 写回/恢复、hash 校验、拒绝符号链接/越界路径）；
  - `evaluateRedRun`（非 0/匹配 `redSignature.exitCodes`/`mustMatchAny`/`mustNotMatch`，识别缺模块/DNS/网络等环境错误为 `environment_error`）、`evaluateGreenRun`、`executeRepro`（argv 直接执行、scrubEnv、超时/取消、artifact 日志与尾部输出）。
- `ConvoySession.#handlePlanSubmit`：
  - bugfix 且 `verificationLevel != l0` 且提供 `repro` 时，在冻结前创建 detached baseline worktree、执行可选 setup（优先 setup cache）、运行 repro；首次有效红灯后再复跑一次防 flaky；两次均有效红才冻结为 `verification.level="L1"` 并写入 `repro.baseline`（attempts=2）；基线已绿/环境错误/flaky/非 bugfix/请求 L1 但无 repro 一律不伪造红灯，合同降级 L0 并记录 `reproDegraded` 与 `repro.degraded` 事件；
  - repro 文件路径强制加入合同 `mustNotEdit`（不可被权限信封放行）；`acceptanceClauses` 随合同冻结；PlanCard 显示 `验证档位：L1（repro … 基线红 exit …）` 或 `L0（repro 降级：reason …）`；Worker/Codex 合同简报包含公开 repro 命令与文件内容（截断 2000 字符）并明确不可修改。
- `verifier.ts` L1：验证 attempt 前检查 repro 文件完整性（hash 不一致/被提交改动 → `repro_tampered:*`），overlay 冻结 repro 运行并恢复原状；证据记录 `level`、`repro`（argv/passed/exitCode/duration/logRef/baseline）与 `integrityViolations`；L1 判定要求项目命令全绿（若配置）且 repro 绿、范围干净、无完整性违规；repro 启动失败/超时/取消归 `error`，退出非 0 归 `rejected`，完整性违规归 `needs_review`；L1 无项目命令但 repro 绿可 `verified`；旧合同无 level 保持 L0。

**验证**

- `pnpm typecheck` 通过；`l1.test.ts` 4 个用例通过：① 有效 repro（基线红 exit 1，复跑两次确认，`redSignature.mustMatchAny` 命中）→ 合同 L1、`mustNotEdit` 含 repro 文件、PlanCard 显示 L1、验证 repro 通过 → verified；② 基线已绿 → 降级 L0 `no_valid_red`（attempts=1），不进入 L1，仍按 L0 验证；③ 首次红复跑绿 → 降级 L0 `flaky`（attempts=2）并写 `repro.degraded`；④ Worker 用 shell 篡改受保护 repro 文件 → `repro_tampered:scripts/repro.js` + `touchedProtected`，即使冻结 repro 重跑通过也判 `needs_review` 不 `verified`。
- 真实 smoke 与 IntentMap/Attestation 合并记录在 S2.4 收官。

## S2.2 · L2 独立 Test Author、隐藏门禁与参考解探针（2026-12-30）— 完成

**交付**

- `@yfcode/core`：`YfPaths.gatesDir`（`~/.yf/gates`）；配置 `models.testAuthor`（默认 `deepseek-v4.1-flash`）。
- `@yfcode/contracts`：`gateFileMetaSchema`/`gateSpecSchema`/`gateProbeResultSchema`/`gateRevisionSchema`/`gateDegradedSchema`/`gateVerificationSchema`；`TaskContract.verification` 增加 `gates?`（L2 冻结门禁版本、`gateDir`、公开/隐藏文件元数据、参考文件元数据、`independenceTier`、`probeResult`、`digest`）与 `gateDegraded?`；Evidence 增加 `gate?`；事件 `gate.probed`。
- `@yfcode/orchestrator` 新增 `test-author.ts`：`TestAuthorRunner` 接口与 `LlmTestAuthorRunner`（独立 AgentLoop 会话，只读工具 + `gate_submit`，无业务写权限；`gateDraftSchema` 要求至少 1 条 public + 1 条 hidden 门禁与私有 `referenceFiles`，每条门禁带 `contractClause`/`derivation`/`argv`/`redSignature?`/文件）；测试/嵌入可注入 `testAuthorRunner`（RunConvoyOptions/RunBatchOptions）。
- `ConvoySession.#handlePlanSubmit` 的 L2 路径（`verificationLevel="l2"`）：
  - 调 Test Author 产出 `GateDraft`；校验至少一条 hidden 门禁、存在参考补丁、路径安全、参考补丁不触碰门禁文件/受保护路径/`.git`；
  - 冻结门禁文件到 `~/.yf/gates/<repoHash>/<taskId>/<gateId>/files/...`（hidden 文件内容不进入合同，仅元数据/hash；public 可带内容），参考补丁存 `.../reference/...`；
  - GateRunner 在 detached baseline worktree 执行 setup + overlay 全部门禁，逐条确认基线红（`redSignature` 匹配）；再 overlay 参考补丁，逐条确认全绿；任一失败标 `unproven` 并降级（有 repro 则回退 L1，否则 L0 并写 `gateDegraded`）；探针通过则冻结 L2 合同并写 `gate.probed` 事件；
  - 门禁文件路径强制并入合同 `mustNotEdit`；`independenceTier`：`models.testAuthor === workerModel` 记 `T0`，否则 `T1`（不宣传为独立供应商验证）；PlanCard 显示 L2 gate id、公开/隐藏数量、探针通过、独立性 tier；Worker/Codex 合同简报只包含 public 门禁命令/内容与 hidden 数量，不泄露 hidden 源码或参考补丁。
- `verifier.ts` L2：
  - 完整性检查：attempt worktree 中门禁文件 hash 与冻结版本不一致或被 `changedFiles` 改动 → `gate_tampered:*`；测试文件 diff 含 `.skip/.only/xit/xdescribe` → `test_weakened:*`；bugfix/feature 仅改测试无生产路径 → `tests_only_change`；
  - 验证时从控制面 `gateDir/files` overlay 冻结门禁文件（覆盖被篡改版本，结束后恢复），逐条执行门禁；hidden 门禁证据不保留 stdout/stderr 尾部（仅 logRef/exit/duration），public 保留；门禁失败 → `rejected`，完整性违规 → `needs_review`，不判 `verified`；Evidence 记录 `gate`（gateId/tier/probe/spec 结果）；
  - Driver 结算摘要显示门禁通过数与完整性违规，不泄露隐藏源码；L2 无项目命令但全部门禁通过可 `verified`。

**验证**

- `pnpm typecheck` 通过；`l2.test.ts` 4 个用例通过：① 注入 Test Author（public+hidden+参考解）→ 基线红/参考绿探针通过 → L2 verified；hidden 文件仅存在 gatesDir、合同 hidden spec 无 content、Worker system prompt 含 public 门禁但不含 hidden 源码标记、Evidence gate 2/2 通过且 hidden 无输出尾部；② public 门禁与项目 test 都通过但 hidden 边界失败 → rejected，hidden 结果无 stdout/stderr 尾部；③ 参考补丁无效 → `gateDegraded=unproven` 降级 L0 并记录 `gate.probed success=false`；④ Worker 用 shell 篡改 hidden 门禁文件 → 验证时恢复冻结版本并记录 `gate_tampered:scripts/yf-gates/hidden.js` + `touchedProtected`，即使门禁实际通过仍 `needs_review` 不 `verified`。
- 真实 smoke 与 IntentMap/Attestation 合并记录在 S2.4 收官（L2 真实 LLM Test Author 产出按额度可选；核心确定性 GateRunner/Verifier 已由上述集成测试覆盖）。

## S2.3 · IntentMap 意图映射 Diff（2026-12-30）— 完成

**交付**

- `@yfcode/contracts`：`intentHunkSchema`/`intentClauseSchema`/`intentScopeRiskSchema`/`intentMapSchema`；`EvidenceBundle.intentMap?`（封入 digest）。`@yfcode/core` 项目配置增加 `riskPaths?: string[]`（`ProjectConfig.riskPaths` 默认 `[]`）。
- `@yfcode/orchestrator` 新增 `intent-map.ts`：`parsePatchHunks` 确定性解析 `diff --git`/`@@` unified diff；`buildIntentMap` 以关键词/路径匹配把 hunk 归属到合同验收条款（`acceptanceClauses` 或 goal/title/brief 默认条款），产出 `clauses[{id,text,status,hunks,evidenceRefs}]`、`unmappedHunks`、`scopeRisks`（`outside_scope`/`protected_path`/`test_weakened`/`large_change` >20 文件或 >300 行/`high_risk_path` 匹配 `riskPaths`）、`generatedBy:"deterministic"`；`renderIntentMap` 按条款分组输出。
- Verifier：所有正常验证证据均封入 IntentMap；`high_risk_path`、越界/受保护、完整性违规与测试弱化令 verdict 不得 `verified`（needs_review）；ResultCard 显示 `意图映射: clauses satisfied/total · unmapped N · risks …` 与 `yf diff <attemptId> --intent` 提示；Driver 结算摘要保留风险信息。
- CLI：`yf diff <attemptId> --intent` 从 Evidence 读取并渲染 IntentMap（缺失时明确报错）。

**验证**

- `pnpm typecheck` 通过；`intent.test.ts` 4 个用例通过：① 两条验收条款：calc hunk 映射 C1=satisfied、C2=not_addressed，unmapped=0，ResultCard/renderIntentMap 均显示分组与 hunk；② `riskPaths=["src/calc.js"]` → IntentMap `high_risk_path`，verdict=needs_review；③ Worker 在 tests 新增 `.skip` 测试 → `integrityViolations: test_weakened:tests/skip.test.js` 与 IntentMap scopeRisks，needs_review；④ 多文件 patch hunk 解析确定性（file/hunkId/added/deleted）。
- `apps/cli/test/run.test.ts` 增加 `runDiff(..., {intent:true})` 断言输出 IntentMap/[C1] satisfied/src/calc.js#0。

## S2.4 · Delivery Attestation（本地可校验交付凭证）（2026-12-30）— 完成

**交付**

- `@yfcode/orchestrator` 新增 `attestation.ts`：
  - `DeliveryAttestation` v1（zod schema）：`bundleId/bundleDigest`、run/task、repo（root/remote?/base/head/branch）、provenance（yfVersion、driver model、workers、policyDigest、contractDigest）、verification（level、independenceTier、commands 含 exit/duration、repro/gate 摘要、totalDurationMs、envFingerprint）、scope（allowedPaths/changedFiles/outsideScope/protectedViolations）、risks（IntentMap scopeRisks + integrityViolations + infraError）、stats（tokens/duration）、issuedAt、`digest=sha256Digest(body)`；
  - `buildDeliveryAttestation({ledger, attemptId, yfVersion})` 从账本/证据/合同/项目配置确定性构建；`verifyDeliveryAttestation` 校验 schema + digest（任一字段篡改/非法结构失败）；`renderAttestationMarkdown` 确定性输出 Verified Delivery 报告（范围/验证表/L1 repro/L2 gates/Not verified risks/Reproduce/Attestation digest）。
- CLI：`yf attest <attemptId> [--json] [--out <file>]`（默认 Markdown；`--out` 按扩展名写 JSON/Markdown）；`yf attest verify <file>`（校验通过输出 `✓ Attestation 校验通过…`，篡改/非法抛可读错误退出非 0）；不自动 push/建 PR、不调用远程 API、未做签名。
- IntentMap 风险与完整性违规一并进入 Attestation `risks`，验证档位/独立性 tier 如实记录。

**验证**

- `pnpm typecheck` 通过；`attestation.test.ts` 通过：L1 verified 任务生成的 Attestation 具有 bundleDigest=evidence.digest、level L1、deterministic tier、test exit 0、repro passed/baseline matched、changedFiles `src/calc.js`、空 risks；`verifyDeliveryAttestation` 通过 JSON 往返；Markdown 含 Verified Delivery/Verification L1/L1 repro/Reproduce/digest；篡改 tokens、替换 digest、非 v1 对象均校验失败。
- `apps/cli/test/run.test.ts` 增加 `runAttestCreate` 写 JSON `--out` + 打印 Markdown + `runAttestVerify` 通过断言。

## S2.5 · 验证瘦身与合并前全量门禁（2026-12-30）— 完成（S2 收官）

**交付**

- 项目配置 `verification.testSlimming: { enabled, strategy: "auto"|"related"|"off", fullTestPolicy: "on-merge"|"always" }`（可选；未配置默认关闭）。
- 新增 `test-selection.ts`（`planTestSelection`）：默认关闭；`fullTestPolicy=always`、空改动、>20 文件、测试/测试配置/lockfile/构建配置改动、框架不支持、子集为空均回退 full；支持 Vitest（`vitest related <files> --run` / `pnpm exec vitest ...`）、Jest（`--findRelatedTests`）、Go（`.go` 目录 `go test ./dir/...`）。
- Verifier 在 `test` 命令启用瘦身时按 planner 返回 related argv 执行，Evidence 记录 `testSelection {mode, selectedFiles, skippedCount, reason?}`。
- 合并前全量门禁：交互式 `ConvoySession` 在 related + `on-merge` 时合并前于 attempt worktree 跑全量项目 `test`，失败写 `merge.failed` payload `reason:"full_test_failed"` 且不合并、exit 1；`BatchRunner` 同样条件下失败标 `blocked(full_test_failed)` 不合并，全部合并后仍跑批次集成全量 test。

**验证**

- `slimming.test.ts` 2 个用例：planner 覆盖 Vitest/Jest/Go 与 disabled/always/测试文件/lockfile/>20 文件/空改动/未知框架回退；真实 ConvoySession + fake `vitest`：verifier 记录 `testSelection.mode="related"` 并执行 related 子集，合并前全量 `vitest` 失败 → `merge.failed(full_test_failed)`、无 `merge.completed`、exit 1。
- `pnpm typecheck` 通过；全量 `pnpm test`：39 个测试文件，唯一失败为新增 CLI 断言写死 `[C1] satisfied`（实际默认条款映射到 `[C3] satisfied`），已修正并定向复测通过 → **237 通过 / 1 跳过（238）**。
- **真实 Attestation smoke**：对 S1.4 真实运行 `run_7b9652697aaf`（attempt `attempt_120281ac67b6`）执行 `yf attest ... --out attest.json` 生成 Markdown+JSON 成功（L0/deterministic/native Worker/bundleDigest 匹配）；`yf attest verify attest.json` 实测 `✓ Attestation 校验通过`。

## S2 收官

S2.1–S2.5 已按 ADR-0005 全部实现并独立提交推送：L1 baseline repro、L2 Test Author/hidden gate/参考解探针/反作弊、IntentMap、Delivery Attestation、验证瘦身与合并前全量门禁；L0 旧行为兼容。L3/visual/benchmark/自动 push/建 PR/签名不在 S2。

## S3.1 · CLI Agent Shell：Ink TUI、headless session、会话恢复与斜杠命令（2026-12-30）— 完成

**交付**

- `@yfcode/orchestrator` 新增 headless `agent-shell.ts`（**CLI/TUI/未来 Web 共用核心**，不依赖 Ink/readline）：
  - `AgentShellSession`：`subscribe` 事件流（state/user_message/assistant_delta/assistant_message/tool_started/tool_finished/tool_denied/approval_requested/approval_resolved/turn_started/turn_finished/notice/transcript_reset）、`send`、`followUp`、`steer`、`interrupt`、`respondApproval`、`newSession`、`resumeSession`、`setModel`、`save`、`getTranscript`、`handleSlash`；
  - 审批桥：`ToolPolicy` ask → 发 `approval_requested` 事件 → UI `respondApproval` 决定并写审计事件；支持 `allow_once`/`allow_session`/`deny`，中断/取消时自动拒绝待审批；复用 `.yf/policy.yaml`；
  - 会话持久化：`~/.yf/agent-sessions/<sessionId>.json`（version 1，messages/model/cwd/title/usage/turns，经 Redactor 脱敏）；`listAgentSessions/readAgentSession/saveAgentSession/transcriptFromMessages`；
  - 本地命令：`/help` `/new` `/clear` `/sessions` `/resume <id|last>` `/model [id]` `/status` `/diff` `/exit`；`workingTreeSummary` 与 git 分支读取。
- `@yfcode/engine`：`AgentLoopOptions.initialMessages`（恢复完整 transcript）与 `AgentLoop.setModel()`（回合间切换模型）；`@yfcode/core` `YfPaths.agentSessionsDir`。
- `@yfcode/cli` 新增 Ink/React TUI（`apps/cli/src/tui/AgentShellApp.tsx` + `utils.ts`）：
  - 状态栏（YFcode/运行状态/仓库/分支/模型/session/tokens）、历史区（user/assistant/tool cards/notices）、实时流式回复与工具 spinner、审批面板（[a]/[s]/[d]，危险命令/复合命令安全语义与 CLI 审批一致）、固定输入框与 footer 提示；
  - 输入：多行（Ctrl+J / Shift+Enter）、光标左右/Home-End、删除、↑↓ 历史（持久化 `~/.yf/history`）、Tab 补全斜杠命令与 `@文件`（忽略 .git/node_modules 等）；
  - 运行中 Enter 走 followUp 插话（同一回合继续处理），Esc/Ctrl+C 中断当前回合并拒绝待审批；空闲 Ctrl+C 清空输入，再按退出；`/new` `/resume` 清屏重建历史；
  - 适配器命令：`/runs [runId] [-v]`、`/todo`、`/inbox [batchId]`、`/attest <attemptId> [--json]` 复用既有 CLI 实现；`/run <goal>` / `/convoy <goal>` 离开 Ink Shell 后启动现有 Convoy 流程并在结束后返回。
- CLI 入口：`yf` 无参数或 `yf chat [goal...]` 进入 Agent Shell；`--continue` 恢复本仓库最近会话、`--resume <id|last>` 恢复指定会话、`--model <id>` 覆盖模型；非 TTY 无目标 fail-closed（清晰错误），带目标回退 `yf solo` 一次性执行；既有 `yf solo`/`yf run`/`resume`/`runs`/`diff`/`policy`/`todo`/`inbox`/`attest` 全部保留兼容。
- 依赖：CLI 新增 `ink`/`react`，开发依赖 `ink-testing-library`/`@types/react`；`tsconfig` 支持 TSX。

**验证**

- `pnpm typecheck` 通过；`pnpm test`：41 个测试文件、**247 通过 / 1 跳过**（248）。
- `packages/orchestrator/test/agent-shell.test.ts` 5 个用例：流式事件/工具/usage/持久化；审批放行与中断拒绝；运行中 followUp 在同一回合继续；慢流式中断后 session 可复用；恢复 transcript/模型切换/slash 命令/new/resume/exit。
- `apps/cli/test/tui.test.ts` 5 个用例：斜杠/`@文件`补全、审批键安全映射与参数摘要；Ink 组件渲染并发送消息收到流式回复、`/help`；审批面板显示并 `[a]` 后回合继续；非 TTY 无目标报 UsageError。
- **真实 Windows 终端 smoke（`yf-s3-smoke-1`，OpenCode Go DeepSeek V4.1 Flash）**：`yf chat` 启动 Ink TUI → 输入中文消息 → 真实流式回复 `CLI_OK`，状态栏显示模型/session/`1540/5 tok` → `/exit` 正常退出；生成 `session_da548ece1fa4.json`（3 messages/1 turn/1540 in/5 out）；`yf chat --continue` 恢复显示历史消息、模型、session、tokens，且 `/exit` 正常退出。
- **体验修复（用户反馈：输入“你好”却触发 git status/Get-ChildItem 并多次审批）**：AgentShell 新增 `isSmallTalk`（问候/寒暄/感谢/自我介绍）并在该回合以 `disableTools: true` 调用 AgentLoop（请求 `tools: []`，即使模型幻觉工具调用也直接拒绝且不触发审批）；Worker/AgentShell 系统提示新增规则：问候类消息直接文字回复不调用工具，只读查看优先 `read_file/glob/grep` 而非 bash，确实需要 shell 时避免分号/`&&`/管道拼接以减少复合命令审批。新增测试：`isSmallTalk` 正反例 + 问候回合 `gateway.requests[0].tools == []` 且无 approval/tool_started 事件；`pnpm test` 相关 11 用例通过。

## S3.2 · 本地工作台服务（Desktop 地基）（2026-12-30）— 完成

**交付**

- `apps/server`（`@yfcode/server`）新增 `startWorkbenchServer` 与 CLI 入口（打印 `YF_WORKBENCH_READY {url,token,port,cwd}`）：
  - 本地 HTTP + SSE，仅默认回环监听；除 `/api/health` 外所有接口要求 `?token=` 或 `x-yf-token`；CORS 允许本地桌面渲染进程；
  - 项目/会话：`POST /api/open`（目录/配置/模型/分支）、`GET /api/sessions?cwd=`、`POST /api/chat/start`（新会话/按 id 恢复/`continue`/模型覆盖，复用 `AgentShellSession` + agent-sessions 持久化）；
  - 对话动作：`POST /api/chat/:id/send|follow-up|interrupt|approval|model|slash`、`GET /api/chat/:id`；sessions map 内存持有 active session 并订阅事件广播 SSE；`GET /api/events` 推送 `{scope:"session",sessionId,event}`；
  - 驾驶舱只读数据：`GET /api/runs?cwd=`、`GET /api/runs/:runId`（run/flight/tasks/attempts + evidence + diff patch + Attestation JSON/Markdown）、`GET /api/attempts/:attemptId/attestation`、`GET /api/todo`、`GET /api/inbox?cwd=`；
  - 统一 JSON 错误、请求体大小限制、SSE 心跳、关闭时保存会话。
- 复用既有 `AgentShellSession`/Ledger/ArtifactStore/Attestation，不新增数据格式；`pnpm install` 更新 workspace lock（新增 apps/server）。

**验证**

- `pnpm typecheck` 通过；`apps/server/test/workbench-server.test.ts` 通过：auth 401/health、open、会话列表、SSE 实时事件（真实 ScriptedGateway 文本 + 审批往返通过 POST approval 完成）、smalltalk 无工具/审批事件、slash `/model` 切换、会话持久化列表、Runs 详情（evidence verified + diff patch + Attestation Markdown）、todo/inbox 读取。

## S3.3 · Desktop MVP（Electron + React 工作台）（2026-12-30）— 完成

**交付**

- 新增 `apps/desktop`（Electron + Vite + React + TypeScript）：
  - `electron/main.cjs`：启动本地 `apps/server`（`node --import tsx`，`127.0.0.1:0` 随机端口随机 token），解析 `YF_WORKBENCH_READY` 后加载构建后的渲染页面并传入 `api/token/project`；默认项目取 `YF_DESKTOP_PROJECT`/`INIT_CWD`/当前目录；关闭窗口/退出时杀掉服务子进程；`YF_DESKTOP_SMOKE=1` 可自动加载并输出页面文本后退出；安全选项 `contextIsolation: true, nodeIntegration: false, sandbox: true`；无原生菜单。
  - 渲染层：`src/renderer/App.tsx`（工作台 UI）、`api.ts`（HTTP/SSE 客户端）、`state.ts`（纯 UI 事件 reducer/审批快捷键，供测试）、`styles.css`（深色桌面样式）。
  - UI 结构：
    - 顶栏：YFcode 品牌、项目 pill（点击切换项目）、git 分支、模型下拉切换、刷新、本地服务连接指示；
    - 左侧边栏：新对话、对话/Runs & 证据/收件箱导航、当前仓库会话列表（标题/模型/时间，点击恢复）；
    - 对话工作台：项目/会话标题、流式助手消息、用户气泡、工具调用卡片（名称/参数摘要/状态/耗时/错误预览）、notice 卡片、运行中 spinner；输入框多行（Enter 发送/Shift+Enter 换行），运行中 Enter 走 follow-up 插话、停止按钮中断；
    - 审批卡片：显示命令/原因/危险标记/命令类，允许一次 / 本会话允许（危险/复合命令禁用）/ 拒绝；支持 a/s/d 键盘快捷键（焦点不在输入框时）；与 CLI 相同安全语义；
    - 右侧检查面板：运行状态/回合/Tokens/Session/模型、快捷命令（/status /diff /help，Runs/证据与收件箱跳转）、最近工具、项目路径/worker/验证命令；
    - Runs & Evidence 页面：Run 列表 + 详情，展示 Attempt 的 verdict/worker/level、改动/范围/Tokens/证据 ID、验证命令 exit/duration、L1 repro、L2 门禁与 independence tier、IntentMap（条款/hunk/未映射/scopeRisks）、逐行 diff 折叠、Delivery Attestation Markdown 折叠、FlightState/事件时间线折叠；
    - Inbox & Batch 页面：收件箱任务列表（state/reason/paths/depends）与批次列表 + BatchReport 详情（预算/并发/totals、逐项状态/原因/tokens/activeMs、集成测试、notes）。
  - 快捷斜杠：`/new` `/clear` `/runs` `/todo` `/inbox` `/resume <id|last>` `/attest <attemptId>` `/model` `/status` `/diff` `/help`；桌面端对 `/new` `/runs` 等直接切换会话/视图，避免 CLI-only 语义。
- 根脚本 `pnpm desktop`（`pnpm --filter @yfcode/desktop dev`）；`pnpm typecheck` 现同时检查根 TS 与 `apps/desktop/tsconfig.json`（DOM/JSX 独立配置）。
- 安装说明：`pnpm install` 允许 electron build（`pnpm-workspace.yaml` `allowBuilds.electron: true`）；本机首次下载 Electron 二进制因代理证书失败，使用 `NODE_OPTIONS=--use-system-ca node node_modules/.pnpm/electron@39.8.10/node_modules/electron/install.js` 完成下载（后续可写入安装文档/换镜像）。

**验证**

- `pnpm typecheck` 通过（根 + desktop）；`apps/desktop/test/state.test.ts` 2 个用例通过（transcript 恢复、流式增量、工具开始/结束、审批事件、notice、危险/复合命令快捷键安全）；`apps/server` 测试通过；`pnpm --filter @yfcode/desktop build` 成功（Vite 产出 renderer 约 263KB JS / 25KB CSS）。
- **Electron 真实启动 smoke**：`YF_DESKTOP_SMOKE=1` 启动 Electron 主进程 → 自动拉起本地工作台服务 → 加载 `dist/renderer/index.html` → 恢复 `yf-s3-smoke-1` 历史会话与消息；页面文本包含 YFcode/Agent Workbench/会话列表/对话流/运行状态/快捷命令/项目/最近工具，15 个按钮，`hasBrand=true`，自动退出成功。

## S3.4 · Desktop 完整驾驶舱：Convoy 交互、Inbox 操作与设置（2026-12-30）— 完成

**交付**

- `@yfcode/orchestrator`：`RunConvoyOptions.runId?`（外部前端预生成 runId 关联 SSE 事件）；`RunBatchOptions.onBatchCreated?`（批次一创建即回调，供 HTTP 返回 batchId）。
- `apps/server` 本地服务扩展：
  - **Convoy 交互**：`POST /api/convoy/start`（cwd/goal/worker/model → 202 + runId 立即返回；后台运行 `runConvoy`，callbacks 把 PlanCard/ResultCard/ask_user/Worker 审批作为 interaction 通过 SSE `scope:"convoy"` 推送；observerFor 转发 driver/worker 文本与工具活动事件）；`GET /api/convoy/active?cwd=`、`GET /api/convoy/:runId`、`POST /api/convoy/:runId/interact`（校验 interactionId/kind 与 payload，过期 409）、`POST /api/convoy/:runId/interrupt`（先按默认值结束待决交互再 abort）；SSE 事件包含 `interaction_requested` / `interaction_resolved` / `activity` / `finished` / `failed` / `state`；完成/失败刷新 Runs；
  - **Inbox 操作**：`POST /api/todo/add`（goal/taskType/pathsHint/dependsOn 校验 + `inbox.item_added`）、`POST /api/todo/remove`（仅 queued + 事件）、`POST /api/inbox/start`（预算/并发/maxCostUsd/allowProtected/allowNetwork/allowCommands/worker/model，构造 ceiling 调 `runBatch`，`onBatchCreated` 返回 batchId，完成后 SSE `scope:"inbox"` `batch_finished/batch_failed`）；
  - **设置/策略**：`GET /api/policy?cwd=`、`POST /api/policy/allow|revoke`（复用 `.yf/policy.yaml` 与命令类规范化）。
- `apps/desktop` 渲染层 S3.4：
  - 侧栏新增 **Convoy 车队** 导航（运行中指示点）；Convoy 视图支持空态引导、启动弹窗（目标/Worker/Driver 模型）、实时 Driver/Worker 活动流与工具卡片、中断按钮；
  - 交互卡片：**PlanCard**（任务/Worker/验证档位/允许路径/禁止修改/权限信封/L1 repro/L2 门禁/验证命令/brief；批准并派发 / 拒绝并附原因）、**ResultCard**（复用 EvidenceView 展示 verdict/改动/命令/范围/IntentMap/diff/Attestation；verified→合并；needs_review→二次确认人工 override；打回并填写反馈；放弃；保存退出）、`ask_user` 问答、Worker 审批卡片（复用 `ApprovalCard`）；完成后跳转 Run 详情；
  - **Inbox 操作**：收件箱新增任务表单（goal/type/pathsHint/dependsOn）、移除 queued 条目、批量启动表单（预算/并发/Worker/allow-protected/allow-network/allow-commands），SSE `batch_finished` 自动刷新报告并 toast 提示；
  - **项目设置弹窗**（顶栏齿轮）：展示项目路径/分支/四类模型配置；管理 `.yf/policy.yaml` 命令白名单（allow/revoke）；危险命令提示。
  - Runs 页面增加“启动 Convoy”入口；SSE 客户端改为多 scope 分发（session/convoy/inbox）；启动 Convoy 后额外 `GET /api/convoy/:runId` 补齐启动瞬间可能错过的 pending 状态。

**验证**

- `pnpm typecheck`（根 + desktop）通过。
- `pnpm test`：43 个测试文件、**254 通过 / 1 跳过（255）**。
  - `apps/server/test/workbench-server.test.ts` 3 个用例：原聊天/SSE/审批/Runs/Attestation；**Convoy 交互 SSE 全链路**（PlanCard 批准 → Worker bash 审批 allow_once → ResultCard verified merge → finished → Run detail completed/verified；过期 interaction 返回 409）；**Inbox/策略 API**（todo add/list/remove、policy allow/revoke、启动 batch → SSE batch_finished → BatchReport merged=1 → todo 状态变 merged）。
  - `apps/desktop/test/state.test.ts` 3 个用例：Chat reducer/审批快捷键 + Convoy activity 合并、工具状态、Plan interaction、finished 状态。
- Vite 构建成功（renderer JS 约 287KB / CSS 29KB）。
- **Electron 启动 smoke**：加载新界面成功，页面文本包含 `Convoy 车队` 导航、会话、对话、运行状态/快捷命令/项目面板，17 个按钮，`hasBrand=true`，正常自动退出。

## S3.5 · Claude Code 外部 Worker 适配器（2026-12-30）— 完成

**交付**

- 新增 `@yfcode/adapter-claude`：
  - `detect.ts`：`detectClaude` 执行 `claude --version` 解析版本（实测 `2.1.358 (Claude Code)` → `2.1.358`），缺失/超时/非 0 退出返回可读错误。
  - `parser.ts`：`ClaudeEventAccumulator` 增量解析 `claude -p --output-format stream-json --verbose` JSONL：`system.init`（session/model）、`assistant`（text/tool_use，忽略 thinking）、`user`（tool_result，支持字符串或 text block 数组）、`result`（subtype/is_error/usage/cache tokens/total_cost_usd）；未知事件与畸形行原样保留在 `rawUnknownLines` 并计数，永不抛错；任意分片与末行无换行均正确处理。
  - `runner.ts`：`ClaudeWorkerRunner` 以 `claude -p --output-format stream-json --verbose [--model <id>] [--dangerously-skip-permissions]` 一次性运行，prompt 经 stdin 传入（避开 Windows `.cmd` 多行参数限制），cwd 为隔离 attempt worktree。`buildClaudePrompt` 注入冻结合同、allowedPaths、mustNotEdit、权限信封、L1 repro / L2 门禁、brief 与打回 feedback。归一化事件写入独立 SessionLog（`claude.event`，脱敏），原始 stdout/stderr/prompt 入 ArtifactStore（`rawLogRef`），工具事件桥接 `AgentObserver`。`claudeChildEnv` 剥离 `OPENCODE_API_KEY` 等无关凭据及宿主 `CLAUDECODE`/`CLAUDE_CODE_ENTRYPOINT`/`CLAUDE_CODE_SSE_PORT`/`CLAUDE_CODE_AGENT`/`CLAUDE_CODE_PARENT_SESSION_ID` 运行时标记，保留 Claude 自有 `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`/`CLAUDE_CODE_OAUTH_TOKEN`/`CLAUDE_CONFIG_DIR`。stderr 摘要并入非 0 退出错误；超时/取消杀进程树（POSIX 进程组、Windows `taskkill /T /F`）；`--model` 仅在 `models.claude` 非 `inherit` 时传入；`skipPermissions` 可关闭（默认开启）。
- 合同/配置：`concreteWorkerKindSchema` 与 `workerKindSchema` 增加 `claude`；`models.claude` 默认 `"inherit"`（沿用 Claude Code 自身配置/模型）；`limits.claudeTimeoutSec` 默认 1200；`worker.default` 可设为 `claude`；`#resolveWorkerKind` 中 `auto` 跟随配置默认具体 Worker（`codex`/`claude`，否则 `native`）；自动重试 `fallbackToNative=true` 时外部 `claude` Worker 失败同样优先回退 `native`（合同不改）。
- 编排/入口：`ConvoySession`/`runConvoyResume`/`runBatch` 默认装配 `native/codex/claude` 三个 runner（测试可通过 `claudeCommand` 注入）；CLI `yf run --worker claude`、`yf resume`、`yf inbox start --worker claude`、Agent Shell `/model` 状态、Driver 提示词（`workerKind` 可 native/codex/claude）全部更新；`apps/server` Convoy/Inbox worker 校验接受 `claude`；Desktop Convoy 启动弹窗、Inbox 批量表单 Worker 下拉新增 `claude`，项目设置显示 `models.claude`。
- 测试 double：`fixtures/claude/fake-claude.mjs` 支持 `FAKE_CLAUDE_MODE=success|out-of-range|no-change|exit1|error-result|timeout`，通过 `FAKE_CLAUDE_LOG` 记录 args/prompt/cwd、是否泄漏 `OPENCODE_API_KEY` 与 Claude 运行时标记。

**验证**

- `pnpm typecheck`（根 + desktop）通过。
- `pnpm test`：46 个测试文件、**279 通过 / 1 跳过（280）**。
  - `packages/adapter-claude/test/parser.test.ts`（4）：完整成功流归一化 + usage/cost；任意分片/无尾换行；畸形/未知事件不抛错（含各类 tool_use input 与 tool_result 文本块聚合）；错误 result/api_error_status/usage 回退。
  - `packages/adapter-claude/test/runner.test.ts`（11）：`claudeChildEnv` 凭据/运行时标记处理；`detectClaude`；fake claude 成功链路（事件、observer、summary、tokens 100/20、args/cwd/prompt、环境清理、SessionLog/artifact）；具体模型传 `--model` 与 `skipPermissions:false`；越界改动仍 done（交由验证器判范围）；exit1 stderr 错误详情；exit-0 + error result 判 failed 且保留 tokens 10/2；超时杀进程树；CLI 缺失可读报错；运行中 abort→cancelled；预取消短路。
  - `packages/orchestrator/test/convoy-claude.test.ts`（8）：fake claude 经真实 Convoy 编排 executed→独立验证 test exit 0→verified→merge 集成分支（主检出未动、Worker `claude 2.1.358`、tokens 100/20、SessionLog 脱敏）；`worker.default=claude` 时 `workerKind=auto` 解析为 claude；越界→needs_review；exit1→error；error result→error（tokens 10/2）；`limits.claudeTimeoutSec=1` 超时→error；缺失 CLI→error；exit1 后按 `retry` 自动回退 native 重试并 verified（合同仍 claude，attempt 记录 claude/error + native/verified）。
  - `apps/cli/test/run.test.ts` 新增 `--worker claude` fake claude 全流程（ResultCard 显示 `Worker: claude 2.1.358`、VERIFIED、`✓ test`、合并完成、主检出未动）；`packages/core/test/config.test.ts` 新增 `worker.default: claude`、`models.claude` 与 `claudeTimeoutSec` 配置解析用例。
- **真实 Claude Code smoke（本机 `claude 2.1.358`，`models.claude=inherit` 沿用本机 Claude 配置；临时仓库 + 临时 YF_HOME，不触碰 D:\YFcode）**：
  - 运行 `yf run --worker claude "修复 src/calc.js 的 add 函数（当前是减法），让 tests/calc.test.js 通过；只修改 src/calc.js。"`，真实 Driver `deepseek-v4.1-flash` 只读调研后 PlanCard 显示 **Worker：claude** 与 L1 repro（基线红 exit 1）→ 用户 `y` 确认。
  - Claude Code 实际执行并流式回传 `Read`、`Edit`、`Bash`×2 工具事件 → 总结说明仅修改 `src/calc.js:1`（`a - b` → `a + b`）、测试输出 `calc tests passed` → 独立验证器 `test` exit 0（182ms）→ **VERIFIED**（`attempt_5b795455fc42`，`evidence_2fde2753b4fc`）；ResultCard 显示 `Worker: claude 2.1.358`，Worker tokens 12730 in / 487 out，Driver 23283 in / 1312 out，wall 72.5s / humanWait 33.4s / active 39.1s。
  - 用户 `m` 合并到集成分支 `yf/integration/9c99`（Run `run_9c99f09ee8ca` 完成）；核对临时仓库主检出 `src/calc.js` 仍为 `a - b`（未被触碰）、`git status --short` 干净，集成分支 `src/calc.js` 为 `a + b`。

**决定与边界**

- `models.claude` 默认 `inherit`：Claude Code 的认证/模型路由方式与 Codex 不同（本机 Claude 配置为自有 provider/model，例如 `opencode-go/glm-5.3`），强行默认传 `models.worker` 的 DeepSeek id 可能不被 Claude Code 识别；需要指定模型时设 `models.claude: <model-id>` 即可传 `--model`。
- Claude Code Worker 是一次性 headless 适配器：`--dangerously-skip-permissions` 不提供 OS 级隔离，依赖 attempt worktree 隔离 + 独立验证器 + 范围检查（越界判 needs_review）兜底；不支持运行中审批转发/steer/交互式 `claude` resume，只应在可信本机仓库使用。Codex app-server 的审批往返/中断/steer 留待后续。
- Claude 自身 session id 保留在 `claude.event` 与 `session.closed.claudeSessionId` 中；YF 的 `outcome.sessionId` 仍使用本地 `session_*` 以保持 SessionLog 文件命名与 Codex 适配器一致。

## S3.6 · Pi 外部 Worker 适配器与四 Worker 统一接入（2026-12-30）— 完成

**交付**

- 新增 `@yfcode/adapter-pi`（依据本机 `pi 1.12.0` 实测输出与 `D:\YFcode-refs\pi\packages\coding-agent\docs\{cli-integration,json,message-types}.md` 协议编写）：
  - `detect.ts`：`detectPi` 执行 `pi --version` 解析版本（实测输出 `1.12.0`），缺失/超时/非 0 退出给出可读错误。
  - `parser.ts`：`PiEventAccumulator` 增量解析 `pi --mode json -p` 严格 JSONL：`session` 头（session id/cwd）、`agent_start`/`turn_start`、`message_update.assistantMessageEvent.text_delta`（`thinking_*`/`toolcall_*` 等流内事件不暴露）、`message_end`（assistant 文本、model/provider、usage 逐轮累加 input/output/cacheRead/cacheWrite/costUsd、stopReason `pending/stop/length/toolUse/error/aborted/deferred`、errorMessage）、`tool_execution_start/end`（按 toolCallId 关联，提取 command/path/pattern 等参数摘要与 result.content 文本，isError/durationMs）、`auto_retry_start/end`（自动重试后的成功清除暂态错误，最终失败记错）、`compaction_*`/`extension_error`、`agent_end`/`agent_settled`（aborted 判失败）；未知/畸形行原样保留并计数、永不抛错；任意分片与末行无换行正确处理。
  - 关键协议点：Pi JSON 模式在 assistant 失败/中止时**可能仍以退出码 0 结束**（实测文档：错误响应出现在事件流中，进程不因模型错误非 0 退出），因此 runner 以事件终态（stopReason/errorMessage/auto_retry_end/agent_settled/文本截断）判失败，而不是只看退出码；多轮 assistant（如先 toolUse 后 stop）usage 累加为 Worker 总 tokens；prompt 经 stdin 传入（实测 `'...' | pi --mode json -p --no-session` 正常），避免 Windows 参数/换行限制。
  - `runner.ts`：`PiWorkerRunner` 调用 `pi --mode json -p --no-session --no-approve [--approve] [--model <id>]`（默认 `--no-approve` 不加载信任受限的项目级 `.pi` 配置/扩展；嵌入选项 `approveProject: true` 可改 `--approve`），cwd 为隔离 attempt worktree。事件桥接 `AgentObserver`（text_delta → onTextDelta；tool start/end → onToolStarted/onToolFinished）、归一化事件写独立 SessionLog（`pi.event`，脱敏）、raw stdout/stderr/prompt 入 ArtifactStore；`piChildEnv` 用 `scrubEnv` 剥离无关凭据（如 `GH_TOKEN`/`NPM_TOKEN`），同时保留 Pi 文档列出的 provider 凭据环境变量（含 `OPENCODE_API_KEY`/`ANTHROPIC_API_KEY`/`DEEPSEEK_API_KEY`/`OPENAI_API_KEY` 等）与 `PI_*` 配置变量；stderr 摘要并入非 0 退出错误；超时/取消杀进程树（POSIX 进程组、Windows `taskkill /T /F`）；`buildPiPrompt` 注入冻结合同、allowedPaths、mustNotEdit、权限信封、L1 repro / L2 门禁、brief 与 feedback。
- 合同/配置：`concreteWorkerKindSchema` 与 `workerKindSchema` 增加 `pi`；`models.pi` 默认 `"inherit"`（沿用 Pi 自身配置/默认模型；本机实测默认 `opencode-go/kimi-k3.1-pro`）；`limits.piTimeoutSec` 默认 1200；`worker.default` 可设为 `pi`；`#resolveWorkerKind` 中 `auto` 跟随配置默认具体 Worker（`codex`/`claude`/`pi`，否则 `native`）；`fallbackToNative=true` 时统一对所有非 native 外部 Worker（Codex/Claude/Pi）生效。
- 编排/入口：`ConvoySession`/`runConvoyResume`/`runBatch` 默认装配 `native/codex/claude/pi` 四个 runner（测试可通过 `piCommand` 注入）；CLI `yf run --worker pi`、`yf resume`、`yf inbox start --worker pi`、Agent Shell `/model` 状态、Driver 提示词（`workerKind` 可 native/codex/claude/pi）全部更新；`apps/server` Convoy/Inbox worker 校验接受 `pi`；Desktop Convoy 启动弹窗、Inbox 批量表单 Worker 下拉新增 `pi`，项目设置显示 `models.pi`。
- **Codex 接入状态**：Codex Worker 早在 M4 已作为一等外部 Worker 接入（`codex exec --json`，`--worker codex`、`models.codex` 默认 DeepSeek V4.1 Flash、`limits.codexTimeoutSec`、CLI/Convoy/Inbox/Desktop 全入口、失败回退 native）；本轮保持其代码路径并纳入全部回归（adapter-codex / convoy-codex / CLI fake codex / retry 测试均通过）。Codex app-server 的实时审批往返/中断/steer 仍未实现，属于后续 S3.7+。
- 测试 double：`fixtures/pi/fake-pi.mjs` 支持 `FAKE_PI_MODE=success|out-of-range|no-change|exit1|error-result|aborted|length|timeout`，通过 `FAKE_PI_LOG` 记录 args/prompt/cwd、是否保留 `OPENCODE_API_KEY`、是否泄漏 `GH_TOKEN`/`NPM_TOKEN`。

**验证**

- `pnpm typecheck`（根 + desktop）通过。
- `pnpm test`：49 个测试文件、**307 通过 / 1 跳过（308）**。
  - `packages/adapter-pi/test/parser.test.ts`（5）：成功流归一化（忽略 thinking/toolcall 流增量、两轮 assistant usage 累加为 100 in / 20 out / cacheRead 5 / cacheWrite 1 / cost 0.0123、工具 start/end、agent_settled）；任意分片/无尾换行；畸形/未知行保留 + 文档内 no-op 事件忽略 + 各类 tool args/result 提取；error/aborted/length/deferred 失败判定；自动重试成功后清除暂态错误、最终重试失败保留致命错误。
  - `packages/adapter-pi/test/runner.test.ts`（13）：`piChildEnv`（保留 Pi provider key、剥离无关凭据）；`detectPi`；fake pi 成功链路（args `--mode json -p --no-session --no-approve`、stdin prompt、cwd、环境、observer 文本增量/工具、summary、tokens 100/20、SessionLog 脱敏与 artifact）；具体模型 `--model` + `approveProject:true` 传 `--approve`；越界改动仍 done；exit-0 + error 消息判 failed 且保留 tokens 10/2；aborted 消息失败（tokens 5/1）；length 截断失败（tokens 20/5）；exit1 stderr 错误详情；超时杀进程树；CLI 缺失可读报错；运行中 abort→cancelled；预取消短路。
  - `packages/orchestrator/test/convoy-pi.test.ts`（8）：fake pi 经真实 Convoy 编排 executed→独立验证 test exit 0→verified→merge 集成分支（主检出未动、Worker `pi 1.12.0`、tokens 100/20、环境保留 OpenCode key 且无 GH_TOKEN 泄漏、SessionLog 脱敏）；`worker.default=pi` 时 `workerKind=auto` 解析为 pi；越界→needs_review；exit1→error；error-result→error（tokens 10/2）；`limits.piTimeoutSec=1` 超时→error；缺失 CLI→error；exit1 后按 `retry` 自动回退 native 重试并 verified（合同仍 pi，attempt 记录 pi/error + native/verified）。
  - `apps/cli/test/run.test.ts` 新增 `--worker pi` fake pi 全流程（ResultCard 显示 `Worker: pi 1.12.0`、VERIFIED、`✓ test`、合并完成、主检出未动）；`packages/core/test/config.test.ts` 新增 `worker.default: pi`、`models.pi` 与 `piTimeoutSec` 配置解析用例。
- **真实 Pi smoke（本机 `pi 1.12.0`，`models.pi=inherit` 沿用本机 Pi 配置，实测默认模型 `opencode-go/kimi-k3.1-pro`；临时仓库 + 临时 YF_HOME，不触碰 D:\YFcode）**：
  - 运行 `yf run --worker pi "修复 src/calc.js 的 add 函数（当前是减法），让 tests/calc.test.js 通过；只修改 src/calc.js。"`，真实 Driver `deepseek-v4.1-flash` 只读调研（一次 plan_submit 参数被模型输出成字符串后自行纠正）→ PlanCard 显示 **Worker：pi** 与 L1 repro（基线红 exit 1，重跑 2 次确认）→ 用户 `y` 确认。
  - Pi 以 JSON 模式在 attempt worktree 实际执行并流式回传 `read`×2、`edit`、`bash` 工具事件 → 总结仅修改 `src/calc.js:1`（`a - b` → `a + b`）、运行 `node tests/calc.test.js` 输出 `calc tests passed` → 独立验证器 `test` exit 0（98ms）→ **VERIFIED**（`attempt_d504eacb6d6c`，`evidence_22c0906f3b66`）；ResultCard 显示 `Worker: pi 1.12.0`，Worker tokens 6414 in / 535 out，Driver 33333 in / 2082 out，wall 80.6s / humanWait 39.9s / active 40.6s。
  - 用户 `m` 合并到集成分支 `yf/integration/15eb`（Run `run_15eb4e7f9e25` 完成）；核对临时仓库主检出 `src/calc.js` 仍为 `a - b`（未触碰）、`git status --short` 干净，集成分支 `src/calc.js` 为 `a + b`。
- **真实 Pi 协议探针（校准用）**：`pi --mode json -p --no-session --no-tools` 与 `--tools read` 实测：首行 `session` 头；assistant `message_update` 仅 delta（`thinking_delta`/`text_delta`），终态 `message_end` 为权威消息含 usage；工具事件为 `tool_execution_start/end`（`toolCallId`、`toolName`、`args`、`result.content`、`isError`、`durationMs`）；`turn_end`/`agent_end`/`agent_settled` 顺序与文档一致；stdin prompt 可用。

**决定与边界**

- `models.pi` 默认 `inherit`：Pi 的 provider/模型/认证来自其自身 `~/.pi/agent` 配置与 provider 环境变量，默认不强行指定模型；需要时在 `~/.yf/config.yaml` 设 `models.pi: opencode-go/deepseek-v4.1-flash`（或任意 Pi 支持的 `provider/model[:thinking]`）。
- Pi Worker 使用一次性 JSON 模式（`-p --mode json --no-session`），不保留 Pi 自身会话（YF 的 SessionLog/Evidence 已完整记录），不支持运行中审批转发/steer/extension UI 对话框；`pi --mode rpc` 的双向控制留作后续增强。Pi 无内置权限系统/沙箱，默认 `--no-approve` 避免自动加载项目级 `.pi` 扩展，仍只应在可信本机仓库使用。
- Pi 自身 session id 保留在 `pi.event`/`session.closed.piSessionId` 中；YF `outcome.sessionId` 仍为本地 `session_*`，与 Codex/Claude 适配器保持一致。
