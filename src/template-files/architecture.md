# 项目技术架构与编码统一规范 (ARCHITECTURE.md)

## 1. 锁定技术栈（按项目替换）

- **核心框架**：Nuxt 3 / Vue 3 / TypeScript（严格模式）/ Zod / Tailwind CSS
- **包管理器**：pnpm（`DSH_SWARM_PM` 可改为其他兼容 `run` 的命令）

## 2. 三角色协作与资源边界

- **PM Agent**：只维护 PRD 与需求澄清，不直接改代码、任务文件或 Worktree。
- **LEAD_DEV / Architect**：核心状态机、关键后端服务、主链路页面；默认低槽位以保护 16GB 内存。
- **SUPPORT_DEV**：独立 UI 组件、列表页、边缘接口与单元测试；可在 Mac-02 双槽位并行。
- **跨角色兜底**：仅活跃任务租约过期后允许跨角色接管；正常的角色亲和由调度器保证。

## 3. 工程防错铁律

1. **契约单一真相源**：前后端共享入参、响应、状态枚举及真实 Mock Fixtures 统一定义在 `src/types/contracts/`；Worker 不得私自修改。
2. **统一接口响应体**：所有 API 统一返回 `{ code: number, message: string, data: T | null }`。
3. **文件命名与体积**：新文件统一小写短横线（kebab-case），单文件不超过 300 行；优先复用 `.ai-sync/REPO_MAP.md` 已有模块。
4. **禁止绕过类型**：`@ts-ignore`、`@ts-nocheck`、`as any` 均被门禁审计拦截；确需变更契约时走需求澄清消息流程。
5. **验收测试冻结**：`tests/acceptance/` 由 Architect 维护，Worker 只读。测试不得为了让实现通过而被改写。
6. **同文件互斥**：任何两个活跃任务的 `locked_paths` 不得重叠；`dsh-swarm validate` 会拒绝入池。`depends_on` 不能豁免该检查。
7. **需求不猜测**：PRD 歧义或契约缺字段时停止实现，写 `.ai-sync/messages/<req_id>-clarify.json` 交给 PM，而不是自行发挥。

## 4. 门禁顺序

```text
单文件实时自检 → 实时越界监听 → 路径/防作弊审计 → typecheck → build → test → rebase main → push → PR
```

`typecheck`、`build`、`test` 必须存在于根 `package.json` 的 scripts 中，并在本机唯一编译锁内串行执行，避免 16GB 机器被并行构建打爆内存。

## 5. 合并与状态

- 低风险（LOW）任务自动创建 PR 并请求 auto-merge；数据库、鉴权、支付、CI 等 HIGH 风险任务停在 PR 等待人工审批。
- 任意在线节点根据 GitHub PR、提交祖先或 marker 自动回收 `DONE`，并解锁依赖任务。
- 高风险判断只是自动化辅助，最终仍以人类审阅为准。
