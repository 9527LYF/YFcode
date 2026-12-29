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
