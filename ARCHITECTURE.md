# 项目技术架构与编码统一规范 (ARCHITECTURE.md)

## 1. 锁定技术栈

- **项目**：`dsh-swarm` 工具本身（Node.js CLI，纯 ESM）
- **运行时**：Node.js ≥ 20，`"type": "module"`
- **包管理器**：pnpm 12（`DSH_SWARM_PM=pnpm`）
- **测试**：Node 内置 `node --test`，无第三方测试框架
- **类型检查**：`pnpm run typecheck` 执行 `scripts/check-syntax.mjs`，递归运行 `node --check`
- **构建**：`pnpm run build` 是显式 no-op；本项目没有编译/打包步骤
- **状态协议**：`src/tasks.mjs`、`src/state-store.mjs`、`src/messages.mjs`、`src/project-control.mjs`
- **CLI 入口**：`bin/cli.mjs` → `src/cli.mjs`，全局安装命令为 `dsh-swarm`

## 2. 三角色协作与资源边界

- **PM Agent**：只维护 PRD、需求澄清与产品一致性；不直接改源码、任务文件或 Worktree。
- **LEAD_DEV / Architect**：核心调度、状态存储、协议与主链路；Mac-01 建议 `DSH_MAX_SLOTS=1`。
- **SUPPORT_DEV**：独立子命令、模板、测试与边缘能力；Mac-02 可使用双槽位。
- **跨角色兜底**：仅活跃任务租约过期后允许跨角色接管；正常抢单保持角色亲和。

## 3. 工程防错铁律

1. **协议单一真相源**：任务字段、状态迁移、fencing、消息格式和共享开关协议必须落在 `src/tasks.mjs` / `src/state-store.mjs` / `src/messages.mjs` / `src/project-control.mjs` 的既有实现中，不要在多个模块复制一份私有版本。
2. **不要手动伪造状态**：不要直接改 `.dsh-swarm/state` 或远端 `ai-state` 的任务快照来绕过 CLI；所有状态迁移通过 `StateStore` 的 CAS/fencing 路径完成。
3. **文件命名与体积**：新文件使用小写 kebab-case；模块保持聚焦，优先复用 `.ai-sync/REPO_MAP.md` 已有能力。
4. **测试先行**：新增行为必须带 `test/*.test.mjs` 覆盖；若要新增验收测试，放在 `tests/acceptance/` 并同步扩展根 `test` 脚本，确保协作者实际会运行它。
5. **禁止绕过检查**：不要用 `@ts-ignore`、`@ts-nocheck`、`as any` 或类似方式屏蔽检查；JS 项目仍应避免吞错、静默 catch 和伪造成功。
6. **同文件互斥**：活跃任务的 `locked_paths` 不得重叠；`dsh-swarm validate` 会拒绝入池，`depends_on` 不能豁免该检查。
7. **需求不猜测**：PRD 歧义或协议缺字段时停止实现，写 `.ai-sync/messages/<req_id>-clarify.json` 交给 PM，而不是自行发挥。
8. **模板是本项目的一部分**：`src/template-files/` 变更会影响所有被 `init` 的项目，修改时必须同步测试 `init` 输出和发布内容。
9. **项目可移植性**：本项目是工具；`dsh-swarm` 通过全局命令安装。不要把整个工具项目或 `.dsh-swarm/` 复制到其他业务仓库来“实现协同”；其他仓库应在自己的根目录执行 `dsh-swarm init`，并按需推送 `main` 与 `ai-state`。

## 4. 门禁顺序

```text
单文件实时自检 → 实时越界监听 → 路径/防作弊审计 → typecheck → build → test → rebase main → push → PR
```

门禁必须能在全新的任务 Worktree 中执行，不依赖主工作区未提交的文件。当前本项目的 `typecheck` 只检查语法，`build` 为 no-op；`test` 运行 `test/*.test.mjs`。

## 5. 合并与状态

- 低风险（LOW）任务自动创建 PR 并请求 auto-merge；数据库、鉴权、支付、CI 等 HIGH 风险任务停在 PR 等待人工审批。
- 任意在线节点根据 GitHub PR、提交祖先或 marker 自动回收 `DONE`，并解锁依赖任务。
- 本项目当前使用本地 bare remote 进行双机演练；正式协作需将 `origin` 替换为两台机器都能访问的远程地址。
