> 后续：v2.2.0 增加了本地项目级 `enable/disable`；v2.3.0 改为 `ai-state:.ai-sync/config.json` 的项目级共享开关；v2.4.0 增加 `join` 一键接入与仓库根本地启动器；v2.5.0 增加读取 dsh web 当前模型与凭据的 Worker 包装器；v2.6.0 增加 init/join 自动下载项目本地 gh，v2.6.1 扩展到 start；v2.6.2 修复 dsh 原子写临时目录被 live guard 误判；v2.6.3 修复自举门禁测试的构建锁死锁；v2.6.4 允许 Writer 的根级 `_tmp_` 暂存并加强 Worker 提示；v2.6.5 预创建 locked_paths 父目录；v2.6.6 Worker 失败时在 last_error 附带 stderr 末尾；v2.7.0 支持业务仓库内嵌 `djSwarm/` 独立工具仓库并自动排除；v2.7.1 live guard 容忍 worktree 同名临时文件；v2.7.2 live guard 容忍根级 `.tmp*` 临时文件；v2.7.3 live guard 容忍目标绑定的 pnpm 临时锁文件；详见 README。

# dsh-swarm v2.1.0（三角色双机）PRD 分析与实现决策

## 1. 结论

这版 PRD 相对 v1.0.0 的核心增量是**三角色分工与角色亲和性路由**：

- **PM Agent**：在 `dsh web` 独立窗口运行，负责需求扩写、PRD 归档和澄清答疑。
- **LEAD_DEV**：Mac-01，角色绑定、低槽位，负责核心主干与主链路。
- **SUPPORT_DEV**：Mac-02，负责周边组件、列表页、边缘接口与测试。
- 角色只影响**正常抢占**；租约过期的任务允许任意在线节点接管，保证单机也能跑通。
- 新增 `dsh-swarm validate` 入池前路径冲突校验与 `fs.watch` 过程实时越界强杀。

总体方向成立，但 v2.1.0 附带的全量 CLI 源码仍然是在 v1.0.0 演示实现上叠加几段逻辑，**直接照抄无法安全落地**。本实现延续 v1.0.0 已经修正的状态 Worktree、CAS、fencing、审计等内核，再增加三角色、validate、实时守卫和澄清链路。

## 2. 新增能力与实现映射

| v2.1.0 能力 | 本实现 |
| --- | --- |
| PM / LEAD_DEV / SUPPORT_DEV 三角色 | `DSH_NODE_ROLE` 配置；任务 `role` 字段；`AGENTS.md` 与 `docs/templates/PM_AGENT_PROMPT.md` |
| 角色亲和路由 | 默认只抢角色匹配（或未指定角色）的任务；`ALL` 可抢任何角色 |
| 租约过期跨角色兜底 | `CLAIMED / IN_PROGRESS / VERIFYING` 租约过期后，任何在线节点可接管，`claim_token` 递增做 fencing |
| `priority` 升序 | 节点筛选按角色后，按 `priority` 升序抢单；`status` 同样排序 |
| `dsh-swarm validate` | 读取最新 `ai-state`，支持 `--pending <worktree>` 合并尚未推送的任务；glob 感知的路径交集检测；默认严格拒绝。daemon 每轮也会兜底检查任务池冲突并暂停抢单 |
| `fs.watch` 实时越界强杀 | 独立 `src/live-guard.mjs`；触碰未授权文件、`tests/acceptance/`、非本任务消息文件时立即中止 Worker（优先强杀），Worktree 随后整体丢弃 |
| 双向澄清（PM ↔ 开发集群） | Worker 写 `.ai-sync/messages/<req_id>-clarify.json`（也兼容任务级文件名）；daemon 发布到 `ai-state`、任务转 `BLOCKED`；PM 修订 `main` 上的 PRD；`status` 列出待处理消息 |
| 五重防交叉与防作弊 | validate、live guard、提交前静态审计、本机串行构建锁、HIGH 风险人工审批 + DONE 自动回收 |
| `CANCELLED` 状态 | 新增终态 `CANCELLED`；validate 与依赖调度正确忽略 |
| 角色/优先级校验 | 非法角色、非法优先级直接拒绝该任务文件，避免永远无人认领的僵尸任务 |

## 3. 关键实现决策

### 3.1 状态与并发

继续使用 v1.0.0 的 `.dsh-swarm/state` detached Worktree 作为 `ai-state` 的本地只读/提交镜像：

- 不在用户主工作区 `checkout ai-state` / `reset --hard`。
- 每次状态写都是 **fetch → 读取最新状态 → 校验 → 写单个任务 → commit → 非强制 push**。
- push 被拒时回到 fetch 重新判断任务是否仍可抢；不 force push。
- 所有 node 的状态写带 `owner + claim_token` fence，旧节点不能覆盖新状态。

### 3.2 角色亲和与兜底

- 任务 `role` 可选 `LEAD_DEV`、`SUPPORT_DEV`、`ALL` 或省略（省略等价于任意角色）。
- 节点 `DSH_NODE_ROLE` 可选 `LEAD_DEV`、`SUPPORT_DEV`、`ALL`，默认 `ALL`。
- 正常抢占要求 `nodeRole === 'ALL'` 或任务未指定角色或角色相同。
- 只有**活跃状态且租约过期**的任务允许跨角色接管；普通 `TODO` 任务不会因为角色不匹配而被抢走。
- 接管时记录 `failover: true` 与 `failover_from`，方便看板排查。
- `priority` 默认 2，必须为 1–99 的整数；同一节点先抢优先级数字更小的任务。

### 3.3 validate

`validate` 必须看到**最新任务池**，而不是本地 `main` 上可能不存在的 `.ai-sync/tasks`：

1. 读取最新 `ai-state` 的远程状态。
2. 可选 `--pending <dir>`：从指定 worktree/目录的 `.ai-sync/tasks/` 读取尚未推送的任务，按 `req_id/id` 覆盖/合并。
3. 校验每个任务的结构、角色、优先级、`locked_paths`。
   - 当 `--pending` 是真实 Git worktree（由 Architect 基于 `origin/ai-state` 创建）时，只读相对当前 `ai-state` merge-base 新增/修改的任务文件，避免把 worktree 里的旧快照当成远程状态覆盖；普通临时目录则读取其中全部任务文件。
4. 对所有非 `DONE` / `CANCELLED` 任务两两比较 `locked_paths`，发现交集即失败并返回退出码 1。

路径交集算法不是简单字符串前缀：

- 精确路径、目录前缀、`*`、`**`、`?` 都以段为单位分析。
- `src/feature/**` 与 `src/feature/a.ts` 冲突；
- `src/foo` 与 `src/foobar` 不冲突；
- `src/*.ts` 与 `src/server/a.ts` 不冲突；
- `src/**/*.ts` 与 `src/server/a.ts` 冲突。

`depends_on` **不会豁免路径重叠**。PRD 文本同时写了“重叠直接拒绝”和“可用 depends_on 串行”，两者矛盾；本实现选择前者（更安全），重叠任务必须拆分路径。若确实需要串行复用同一文件，应在任务设计上明确拆分，而不是依赖调度顺序。

### 3.4 实时越界守卫

v2.1.0 的 `fs.watch` 思路保留，但做了必要收口：

- 在 Worker 启动前对任务 Worktree 递归监听。
- 规则优先级：本任务澄清消息文件/其祖先目录 → 受保护路径（`tests/acceptance/`、`.ai-sync/`、`.git/`、`.dsh-swarm/`）直接违规 → `locked_paths` 白名单 → 忽略生成物 → 其他未授权路径。受保护路径优先于宽泛白名单，即使任务错误地声称锁定 `tests/acceptance/**` 也会被实时拦截。
- 白名单内写入不杀；允许本任务的澄清消息；`tests/acceptance/`、其他 `.ai-sync/` 文件一律违规。
- 忽略 `.git/`、`node_modules/`、`dist/`、`.nuxt/`、`.output/`、`coverage/` 等生成物，避免类型检查/测试产物触发误杀；这些目录即使被写入，最终也过不了差异审计，且通常被 gitignore。
- 目录事件只有在“可能是白名单/澄清消息的祖先目录”时才放行，避免 `mkdir src/feature` 被误判。
- 违规时调用 `AbortController.abort(new LiveGuardError(...))`；子进程优先 `SIGKILL`，不等待优雅退出。任务 Worktree 在失败路径整体删除，等价于回滚。
- 实时违规按**更严厉的策略**处理：直接 `BLOCKED`（`blocked_reason: LIVE_GUARD_VIOLATION`），不自动重试三次，以免反复越界烧 Token。这是相对原 PRD“统一 3 次熔断”的主动收紧。
- 若平台不支持递归 watch 或监听失败，记录警告并继续依赖最终静态审计；实时监听不能把它当成安全边界。

### 3.5 澄清消息

- 主路径：`.ai-sync/messages/<req_id>-clarify.json`（符合 v2.1.0 PRD）。
- 为避免同一需求多个并行任务同时澄清时互相覆盖，也接受任务级路径：
  - `.ai-sync/messages/<req_id>-<task_id>-clarify.json`
  - `.ai-sync/messages/<req_id>-<task_id>.json`（v1 兼容）
- Worker 只能写本任务的这些路径；live guard 会放行，其他 `.ai-sync/` 路径仍强杀。
- daemon 在任务结束后优先检查澄清消息；即使 Worker 退出码非 0，只要消息有效也按“请求澄清”处理，而不是当成普通失败重试。
- 消息发布到 `ai-state/.ai-sync/messages/`，任务转 `BLOCKED`（`blocked_reason: CLARIFICATION_REQUESTED`），任务分支不合并。
- `status` 显示待处理的澄清消息；PM 通过 `status --json` 或读取 `ai-state` 查看。PM 修订 `main` 上的 PRD 后，由 Architect 重置任务状态并解除阻塞。

### 3.6 PM 角色边界

`dsh-swarm` 是开发任务调度器，不负责托管 PM 对话。PM 是 `dsh web` 的 Agent 预设（见 `docs/templates/PM_AGENT_PROMPT.md`），工具负责：

- 提供 PRD 模板与 `REPO_MAP.md`；
- 让澄清消息从开发节点回到 `ai-state`；
- 在 `status` 中列出待处理澄清；
- 让 Architect 在 PM 修订 PRD 后重新投递任务。

工具**不会自动修订 PRD**，也不会自动判断 PM 是否处理了消息。

## 4. v2.1.0 参考源码的阻断性问题

以下问题在 v1.0.0 分析中已经列出但 v2.1.0 没有修复，或属于 v2.1.0 新增逻辑：

1. **`validate` 读取错误位置**：它在主工作区读 `.ai-sync/tasks`，但任务在 `ai-state` 分支。未 checkout 时根本看不到任务池，可能误报“无冲突”；本实现读取最新远程状态，并支持 `--pending` 校验待入池任务。
2. **`status` / `start` 仍直接切主工作区分支**：`syncState()` 会 `checkout ai-state` 后 `reset --hard`，破坏用户未提交改动，也会在 daemon 运行时与其他命令抢占索引。本实现继续使用独立状态 Worktree。
3. **`updateState()` 文件名错配**：任务文件名是 `<req_id>-<task_id>.json`，更新时却读 `<task_id>.json`，心跳/状态回写失败。本实现用状态快照的完整文件名读写。
4. **fencing 不完整**：`updateState` 只校验 `owner`，不校验 `claim_token`；节点重启、同名节点或接管后旧进程可覆盖新状态。本实现所有状态写与提交前校验都要求 `owner + token`。
5. **`tryClaim` 无 CAS 重试**：并发 push 被拒后直接 `reset --hard` 返回，不重新读取；两个节点可能在一个“未成功”后把任务留在 CLAIMED。本实现使用乐观并发重试，每次重新检查是否仍可抢。
6. **角色兜底漏掉 `VERIFYING`**：PRD 的 `isExpired` 只覆盖 `CLAIMED`/`IN_PROGRESS`，任务卡在 `VERIFYING` 时永远无法被其他节点接管。本实现把 `VERIFYING` 纳入可接管活跃状态。
7. **`fs.watch` 与澄清消息自相矛盾**：Prompt 要求写 `.ai-sync/messages/<req-id>-clarify.json`，但 watcher 只允许 `locked_paths`，Worker 一写就会被 SIGKILL。本实现把本任务消息路径加入实时白名单。
8. **`.git` 被当作允许路径**：`isPathAllowed` 直接对 `.git` 返回 `true`，而 watcher 也跳过 `.git`；Worker 可能改 `.git/hooks` 或 config 而不被差异审计发现。本实现将 `.git/` 显式列为禁止路径，且不把它当成白名单。
9. **`isPathAllowed` 与 `checkPathConflicts` 的简单前缀/截断判断**：`src/foo` 会误匹配 `src/foobar`；`src/*.ts` 等 glob 又无法正确判断交集。本实现改用段级 glob 交集算法。
10. **`fs.watch` 平台与事件健壮性**：递归 watch 在部分平台不可用；`filename` 可能是 `Buffer`/`null`；构建产物/临时文件会误触发；未处理 watcher 错误。本实现处理编码、目录、忽略列表、监听失败降级，并把强杀原因写入任务。
11. **`validate` 的冲突算法只做前缀**：`normalize` 简单去掉尾部 `*`，对 `src/feature/*.ts`、`src/**`、`?` 等不正确；还会把 `src/foo` 与 `src/foobar` 误判为重叠。本实现逐段匹配 glob。
12. **`validate` 不校验任务结构**：无 role/priority/路径合法性检查，JSON 解析错误直接整体失败；一个坏任务可能让校验收敛不到真正冲突。本实现报告非法任务并使校验失败。
13. **`<req>-clarify.json` 单文件竞争**：同一需求多个任务同时澄清会覆盖。本实现保持该主路径兼容 PRD，同时接受任务级文件名，并在文档中说明优先使用哪种。
14. **澄清消息缺少 schema 和任务关联**：PRD 只说“写入澄清请求”，没有规定字段；本实现在模板中固定 `type/req_id/task_id/summary/questions/blocking_reason/evidence`，daemon 会校验 JSON 并补充来源任务。
15. **PM 环节不是自动闭环**：PRD 要求 PM 自动读取并修订 PRD，但 CLI 没有 PM 进程；`status` 只扫消息文件，不负责唤醒 PM。本实现提供 PM 预设提示词、状态看板和消息发布链路，PM 调度仍由 dsh 会话/人工触发。
16. **`gh pr merge "${branchName}"` 以分支名而非 PR URL 操作**：多 PR/同名分支场景有歧义。本实现使用 gh 返回的 PR URL，并在挂起后由幂等对账创建/补发自动合并请求。
17. **`dsh run --cwd` 不是当前 dsh 的有效命令**：当前 dsh 0.3.x 使用 `dsh headless <prompt>`，cwd 由启动进程决定。本实现沿用 v1 的 Worker 适配与 `DSH_SWARM_AGENT_CMD` 可替换机制。
18. **`CANCELLED` 被引用但未定义**：PRD 的 validate 过滤 `CANCELLED`，status 图标/任务校验却没有该状态。本实现把 `CANCELLED` 加入任务状态与看板。
19. **`doctor` 无脑删除活跃编译锁**：会破坏正在构建的任务。本实现按 PID/主机检测失效锁，默认拒绝清理活跃 daemon 的 Worktree。
20. **角色未校验**：错误角色配置（大小写、拼写）会让任务永远没有节点认领，且没有提示。本实现启动即校验 `DSH_NODE_ROLE`，任务文件非法角色直接报错。
21. **角色亲和优先级未排序**：参考代码在 `start` 中排序但 `tryClaim` 直接抢；`validate/status` 未统一排序。本实现统一以 `priority` 升序，角色筛选在 claim 内二次确认。
22. **`status` 看板信息不足**：无 role、priority、失败类型、澄清消息计数；本实现补齐并支持 `--json`。
23. **参考代码 `fs.watch` 以 `filename.replace(/\/g, ...)` 存在明显字符串转义损坏**（PRD 全量复制后产生），无法作为可运行实现。本实现代码与测试独立构建，不照抄该片段。

## 5. 仍需人工/平台保证

1. **Worktree 不是安全沙箱**：实时 watch 与差异审计都是“防误操作 + 提高作弊成本”，不是内核级隔离。恶意 Worker 仍可在被杀前读取/短暂修改非授权文件，或通过生成物/网络绕过。高敏感仓库应把 Worker 放进容器/低权限账户。
2. **`REPO_MAP.md` 语义更新需要 Architect**：工具只做任务调度、状态回收与 Worktree 清理，不自动生成符号地图。
3. **自动合并与合并队列**：低风险任务依赖平台 auto-merge；建议启用 GitHub Merge Queue / Require branches up to date。工具推送前 rebase，但无法原子锁定平台分支保护配置。
4. **角色兜底依赖租约**：15 分钟租约过期后任何在线节点可接管，单机也能跑通；这也意味着网络长时间不可用时任务会被接管。时钟需大致同步。
5. **PM Agent 的外部配置**：`dsh web` 中的 PM 预设、模型、对话窗口与人力资源仍由用户配置；工具不会替 PM 做商业决策或自动唤醒 PM。
6. **澄清消息并发**：默认 `<req>-clarify.json` 是单文件；同一需求多任务同时澄清时，建议使用任务级文件名或由 Architect 串行化。工具会覆盖/发布最后写入者；需要保留多条时使用任务级文件名。
7. **`depends_on` 不能替代路径拆分**：validate 严格拒绝活跃任务间路径重叠。
8. **`dsh headless` 需要凭据/额度**：请先确认 `dsh headless "只输出 OK"` 在本机可运行；否则先配置 profile 或改用 `DSH_SWARM_AGENT_CMD`。
9. **角色不匹配的 TODO 任务**：如果没有对应角色或 `ALL` 节点在线，它们会一直等待；`status` 会显示，需要人工调整或启动对应节点。
10. **`priority` 不抢占已启动任务**：高优先级任务只影响等待队列顺序，不会中止正在执行的低优先级任务。

## 6. 验收对照

- 任务 `role` / `priority` / `CANCELLED` 可解析、校验、排序；
- 角色正常亲和：SUPPORT_DEV 不抢 TODO 的 LEAD_DEV 任务，`ALL` 可抢；
- 租约过期后任意角色可接管，`claim_token` 递增且旧节点写状态被 fence；
- 两节点并发抢同一任务只有一个成功；
- `validate` 识别重叠/非重叠 glob 路径，`--pending` 合并未推送任务，冲突时退出码 1；
- live guard 放行白名单和澄清消息，越界文件触发强杀并使任务 `BLOCKED`；
- 澄清消息发布到 `ai-state`、任务转 `BLOCKED`、`status` 可见；
- 低风险任务自动合并证据回收 `DONE`；高风险任务停在 `WAITING_MERGE` 等人工；
- 连续失败熔断、停机释放、doctor 清理与既有 v1 测试不回归。


## v2.8.1 一键协同启动（含 HTTPS git 凭证自动配置）

新项目在业务根目录克隆 `djSwarm/` 后直接执行 `./djSwarm/dsh-swarm start`：自动初始化模板/CI/`ai-state`、提交并推送初始化文件、保存机器级节点身份并启动 daemon。`--node-id/--role/--slots` 只需首次指定，后续项目通过 `~/.dsh-swarm/identity.json` 复用。
