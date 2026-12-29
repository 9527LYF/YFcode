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
