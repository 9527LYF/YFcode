# ADR-0007：Desktop-first 工作台（Electron + 本地服务 + 复用 headless 核心）

- 状态：Accepted（2026-12-30，用户确认）
- 相关：[s3-plan.md](../s3-plan.md)、[adr/0006-s3-cli-first-shell.md](0006-s3-cli-first-shell.md)

## 背景

S3.1 已完成 Agent 级 CLI（headless `AgentShellSession` + Ink TUI）。用户明确目标是 Alma 式的桌面 Agent 工作台，并确认桌面端作为主产品，CLI 保留为开发/自动化/兜底入口，Web 浏览器界面后置。本机 Node 24 / pnpm 可用，Rust/cargo 未安装。

## 决策

1. **Desktop-first**：以 Electron + React 桌面端为主产品；CLI/TUI 与未来 Web 都是同一 headless 核心的适配器；不把 Agent 逻辑写进渲染进程。
2. **技术栈**：Electron 主进程托管本地工作台服务（HTTP + SSE），渲染进程用 React + Vite；理由：Windows 原生优先、沿用 React/TS、无需 Rust 工具链；代价是安装包/内存较大。
3. **本地服务协议**：`apps/server` 提供仅监听 `127.0.0.1`、带随机 token 的 REST + SSE 协议：项目管理、Agent 会话（流式事件、审批、followUp/中断、模型切换、会话列表/恢复/持久化）、Runs 详情 + Evidence/IntentMap/Attestation、Todo/Inbox 读取；CLI/桌面都复用 `AgentShellSession`。
4. **MVP 顺序**：
   - S3.2 本地工作台服务层（本 ADR 先行）；
   - S3.3 Desktop MVP：项目打开、Solo 对话（流式/工具卡片/审批/插话/中断）、会话列表与恢复、模型切换、检查面板（状态/diff 提示/最新工具/证据提示）、Runs/Inbox 只读驾驶舱视图、调用 Attestation 生成/查看；
   - S3.4 补 Convoy Plan/Result 完整交互、Inbox 操作与设置；
   - Codex app-server / Claude Code / 试驾 / fork / 能力卡 / 失败剧本排在桌面 MVP 之后。
5. **安全边界**：桌面渲染进程不直接访问 Node/文件系统；所有能力经本地 token 鉴权的 HTTP/SSE；默认仅回环监听；不自动 push/外网暴露；产品级打包/自动更新/签名留后续。

## 后果

- 新增 `apps/server`（本地工作台服务）与 `apps/desktop`（Electron + Vite React）；根 `pnpm typecheck` 覆盖两者（桌面独立 tsconfig）。
- CLI S3.1 的会话文件、`.yf/policy.yaml`、账本、ArtifactStore、Attestation 直接复用，不另起数据格式。
- 已知限制：S3.3 是开发运行版（需仓库内 Node/tsx 启动本地服务），未做安装包/自动更新；Convoy 运行中交互与完整驾驶舱在 S3.4。
