# ADR-0006：S3 先做 Agent 级 CLI，headless session 作为所有前端的核心

- 状态：Accepted（2026-12-30，用户确认）
- 相关：[s3-plan.md](../s3-plan.md)、[v4-plan.md](../v4-plan.md) §19、[devlog.md](../devlog.md)

## 决策

1. **优先级调整**：S3.1 先做 CLI Agent Shell（Ink/React 全屏 TUI + 会话持久化/命令生态），网页 `yf ui` 后移 S4。现有 `yf solo`/`yf run`/`resume`/`runs`/`diff`/`policy`/`todo`/`inbox`/`attest` 全部保留。
2. **核心复用**：业务逻辑放在 `packages/orchestrator` 的 headless `AgentShellSession`（事件订阅 + 动作 API + 持久化），CLI/TUI 与未来 Web 只做适配器；Web 端不通过 shell 调用 CLI。
3. **交互约定**：`yf` / `yf chat` 进入交互 Shell；审批浮层复用 ToolPolicy/.yf/policy；运行中 Enter 走 followUp 插话，Esc/Ctrl+C 中断当前回合；非 TTY fail-closed 或一次性 `yf solo` 兼容。
4. **依赖取舍**：CLI 新增 `ink` + `react`（测试用 `ink-testing-library`），Windows 原生终端为首要验收环境；不引入 Web 框架直到 S4。
5. **后续衔接**：Codex app-server/Claude Code、试驾/fork、能力卡/失败剧本按 S3.2+ 推进；Web 驾驶舱在 S4 复用同一事件/动作协议。
