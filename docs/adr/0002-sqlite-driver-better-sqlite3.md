# ADR-0002：骨架 SQLite 驱动选用 better-sqlite3

- 状态：Accepted（2026-12-29，M1 实测后）
- 相关：[v4-plan.md §14](../v4-plan.md)

## 背景

v4 规划把"`better-sqlite3` 还是 `node:sqlite`"留到 Week 1 实测决定。

## 实测

- `node:sqlite`（Node v24.13.0）的 `DatabaseSync` 可用，但加载时会向 stderr 打印 `ExperimentalWarning: SQLite is an experimental feature`，且 API 仍标实验性。
- `better-sqlite3@13.2.0` 在本机（Node 24.13.0 / Windows）安装成功并正常打开内存库与 WAL 文件库；pnpm 11 需要在 `pnpm-workspace.yaml` 的 `allowBuilds` 中放行 `better-sqlite3` 和 `esbuild` 的安装脚本（已写入仓库）。

## 决策

骨架使用 `better-sqlite3`（同步事务 API 与 v4 的 `withTransaction()` + `appendEvents()` 设计直接匹配），通过 `@yfcode/core` 的 `Ledger` 封装隔离；未来若需替换驱动只改 `packages/core/src/ledger.ts`。

## 后果

- 需要原生模块构建/下载，已通过 `pnpm-workspace.yaml` 的 `allowBuilds` 固化。
- `@types/better-sqlite3` 作为根 devDependency。
