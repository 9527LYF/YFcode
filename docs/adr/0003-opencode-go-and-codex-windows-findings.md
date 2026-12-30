# ADR-0003：OpenCode Go 会话亲和头与 Codex 0.180.0 在 Windows 上的实测结论

- 状态：Accepted（2026-12-30）
- 相关：[v4-plan.md](../v4-plan.md)、[devlog.md](../devlog.md) M2/M4 条目

## 背景

v4 规划把两项接入细节列为风险：R1（OpenCode Go 端点是否需要额外请求头）与 R3（Codex 0.180.0 在原生 Windows 上的 `workspace-write` 沙箱与 `codex exec --json` 行为）。M2 与 M4 的真实 smoke 得到了确定结论。

## 决策与实测结论

### R1 · OpenCode Go（`https://opencode.ai/inference/go/openai/v1`）

1. 不需要组织头（`x-opencode-org-id` 仅 usage 查询接口使用）；但**必须带会话亲和头 `x-opencode-session`**，否则返回 `HTTP 400 MissingSessionID: Request is missing x-opencode-session and cannot be routed efficiently`。
2. `AgentLoop` 为每个会话生成固定 `sessionAffinity`（格式沿用 opencode `SessionID.create()`：`ses_<12 hex><14 base62>`），同一对话跨步复用；`OpenAiCompatibleGateway` 每次请求附加 `x-opencode-session`、`x-opencode-session-id`、`x-session-affinity`、`X-Session-Id`。对其它 OpenAI 兼容服务这些头无害。
3. 默认模型 `deepseek-v4.1-flash` 工具调用稳定；真实 smoke 还验证了 `minimax-m3.1-flash` 可接手换脑续驾。

### R3 · Codex CLI 0.180.0 原生 Windows

1. `codex exec` **没有 `-a/--ask-for-approval`**；正确写法为 `codex exec --json -s workspace-write -c 'approval_policy="never"' --cd <worktree> -`。
2. Windows `.cmd` shim 拒绝含换行的命令行参数（`Arguments cannot contain line breaks when executed through cmd.exe`）；prompt 必须以 `-` 占位从 **stdin** 传入，同时规避命令行长限制。
3. 嵌套在另一个 Codex 运行时内执行时，宿主注入的 `CODEX_*` 环境变量会让子 Codex 误用宿主 app-runtime provisioning，报 `app runtime provisioning service is unavailable`，文件写入与命令执行全部失败；`codexChildEnv` 剥离密钥与除 `CODEX_HOME` 外的所有 `CODEX_*` 后恢复正常，同时保留 `CODEX_HOME` 以复用登录态。
4. 原生 Windows `workspace-write` 沙箱可用：Codex 能在 worktree 内执行 PowerShell 命令与 `apply_patch`/`file_change`；但会拦截本地回环网络（`gateway.test.ts` 绑定 `127.0.0.1` 报 `EACCES`）以及部分进程树/临时目录清理（`EPERM`）。因此 Codex Worker 在沙箱内自跑 `pnpm test` 可能出现环境性失败（M4 smoke 中 9 个失败），而验证器在沙箱外独立重跑全部通过——这正是"Worker 自述不是证据"的价值。
5. 结论：保留 Codex Worker 为受支持的一等 Worker，但能力卡/文档必须写明"无运行中审批/steer、沙箱内自测可能受回环与进程管理限制"；不改为 `danger-full-access`。

## 后果

- M2/M4 的 smoke 与自动化测试覆盖上述行为；后续修改网关或 Codex 适配器必须先过相关测试（`gateway.test.ts`、`session-affinity.test.ts`、`adapter-codex/test/*`、`convoy-codex.test.ts`）。
- 若未来 Codex 新版本支持 exec 级审批参数或 `.cmd` 换行参数，可重新评估参数形态，但 stdin prompt 仍推荐保留。
