> 注：本文对应 v1.0.0 分析；v2.1.0 三角色增量分析与决策见 [prd-analysis-v2.1.0.md](prd-analysis-v2.1.0.md)。

# dsh-swarm PRD 分析与实现决策

## 1. 结论

PRD 的核心思路成立：用 Git 分支保存任务状态、用独立 Worktree 隔离子任务、用租约避免僵尸锁、用统一门禁替代各节点自行判断。  
但 PRD 附带的 `bin/cli.mjs` 是演示级实现，直接照抄会存在会破坏用户工作区、并发抢单不可靠、绕过审计、任务永久卡死等阻断性问题。本实现保留 PRD 的四个子命令和状态模型，重写了状态存储、审计与调度内核。

## 2. PRD 能力与落地映射

| PRD 能力 | 本实现 |
| --- | --- |
| PM 在 dsh 窗口输入 PRD，主脑拆解任务 | `src/templates.mjs` 生成 `AGENTS.md`、`PRD_TEMPLATE.md` 与任务模板；任务由 Architect 写入 `ai-state` 分支 |
| 双槽位 + 跨机溢流 | `DSH_MAX_SLOTS` 控制本机槽位；`ai-state` 分支 CAS 抢单，多台机器共享同一远程分支 |
| 契约 / Fixtures / REPO_MAP | `init` 创建共享契约、验收测试、文档目录和 `REPO_MAP.md` 模板；流程约束写入 `AGENTS.md` |
| 验收测试不可篡改 | 审计以 worktree 创建时的基线 SHA 为参照，拒绝任何 `tests/acceptance/**` 的新增、修改、删除和重命名；`.ai-sync/**` 同样不可由 Worker 改写。唯一例外是 `.ai-sync/messages/<req>-<task>.json` 契约修订消息：daemon 会把它转到 `ai-state` 并把任务置为 BLOCKED，不进入任务分支 |
| 越界路径审计 | `locked_paths` 同时支持精确文件、目录以及 glob；检查的是基线到最终状态的全部差异，而非只看未暂存 `git diff` |
| 防作弊 | 检查新增行中的 `@ts-ignore`、`@ts-nocheck`、`as any`，也覆盖未跟踪的新文件 |
| 大小写与命名 | 检测会引发 macOS/Linux 大小写冲突的路径；新增源码/文档文件执行 kebab-case 规则（约定文件除外） |
| 5 分钟心跳 / 15 分钟租约 | 默认值保持 PRD，另可用环境变量覆盖；心跳携带 claim token 做 fencing |
| Fencing Token | 所有状态写入都校验 `claim_token + owner`；旧节点在租约被接管后无法再写状态或完成合并 |
| 16GB 串行构建 | 使用带 PID 所有者的原子目录锁 `dsh-local-build.lock`，typecheck、build、test 全部在锁内串行；崩溃后可由下一个等待者或 doctor 清理 |
| 连续失败熔断 | 默认失败 3 次进入 `BLOCKED`；Worker 另有默认 60 分钟超时，防止挂死烧预算 |
| 状态看板 / 自愈 | `status`（含 `--json`）和 `doctor`（含 `--force`） |

## 3. 原 PRD 参考源码中的阻断性问题

1. **直接切换用户工作区的分支**：`syncState()` 在所有命令中执行 `git checkout ai-state`，然后 `reset --hard`。用户主工作区若有未提交修改，或主工作区正用于其他开发，会被破坏。本实现使用 `.dsh-swarm/state` 下的独立 detached Worktree，只读同步、提交并推送到远程 `ai-state`，不碰用户的 `main` checkout。
2. **抢单不是可重试 CAS**：并发 push 被拒后直接 reset 返回，不做“重新读取 → 重新判断 → 重新提交”。本实现使用“fetch/reset → 读取 → 修改 → commit → 非强制 push → 拒绝后重试”的乐观并发控制，并且每次重试重新检查任务是否仍可抢。
3. **文件名与状态更新路径不一致**：PRD 写任务用 `${req_id}-${task_id}.json`，`updateState()` 却读取 `${taskId}.json`，心跳/完成状态根本写不回去。本实现把 state snapshot 的 `filename` 与任务绑定。
4. **心跳与状态回收只校验 owner，不校验 token**：节点重启或同名节点接管后，旧进程仍可能覆盖新状态。本实现的状态写入同时校验 `owner` 与 `claim_token`。
5. **旧节点可能在失去租约后继续创建自动合并 PR**：PRD 的 fencing token 仅用于状态字段。本实现在状态迁移、分支提交、PR 创建和合并回收处都会检查 token/branch，并定期对账已合并 PR；仍存在“远端动作成功后状态落盘前崩溃”的窄窗口，见第 6 节。
6. **`DONE` 回收只扫描最近 30 条 main 日志，且只回收 owner 仍是本机的任务**：一旦原节点崩溃，已合并任务永远停在 `WAITING_MERGE`。本实现支持三类证据：GitHub PR 状态、任务提交 SHA 是否已成为 main 祖先、main 中的 marker 提交；任何在线节点都可以把 `WAITING_MERGE` 对账为 `DONE`。
7. **工作区隔离名不副实**：`tests/acceptance/` 只是被字符串检查，且 `auditChanges` 使用 `git status --porcelain`；Worker 若创建未跟踪文件、重命名或提交后再改，就会漏审，`git diff` 也看不到未跟踪文件中的作弊。本实现从基线 SHA 生成差异与未跟踪列表，再分别扫描新增行和未跟踪文件正文。
8. **`locked_paths` 前缀判断过宽**：`src/foo` 被 `startsWith` 当成可匹配 `src/foobar`。本实现区分目录、精确文件和 glob。
9. **默认 Worker 命令与当前 DSH 不兼容**：PRD 调用的 `dsh run --cwd <path> <prompt>` 在 DSH 0.3 中不存在；`headless` profile 的入口是 `dsh headless <prompt>`，且 cwd 由启动进程的 cwd 决定。本实现默认使用 `dsh headless`，通过子进程 cwd 设置工作目录，并允许用 `DSH_SWARM_AGENT_CMD` 替换。
10. **异常发生在 try 之外**：worktree 创建失败、fetch 失败时，PRD 的 `runTask` 没有错误处理，任务会停留在 `CLAIMED` 直到租约过期。本实现把抢单后整个生命周期放进统一的失败/释放逻辑。
11. **定时器无法在同步子进程期间触发**：PRD 大量使用 `execSync`，运行构建时 Node 事件循环被阻塞，心跳不能续租，容易误触发接管。本实现使用异步子进程，心跳与构建可并发运行。
12. **固定的 Worktree 目录会碰撞**：`../worktrees/${req_id}-${task.id}` 不包含 claim token，多个项目或重复尝试会共用目录。本实现使用项目内 `.dsh-swarm/worktrees/<req>-<id>-t<token>`，并为每个任务校验分支/目录命名。
13. **`init` 会无提示覆盖定制文件**：PRD 直接覆盖 `AGENTS.md`、`ARCHITECTURE.md` 等。本实现默认只在文件不存在时写入，已有文件保留，`--force` 才覆盖。
14. **缺少对 `as any` 的检查**：AGENTS 禁止，但审计代码没有实现。本实现补上，并明确它是静态启发式检查而非安全边界。
15. **`doctor` 可能删掉正在使用的锁**：PRD 无条件删除编译锁。本实现检查锁 owner 的 PID/主机；只有确定失效或显式 `--force` 才清理，并默认拒绝清理活跃 daemon 的 Worktree。
16. **PR 自动合并没有恢复路径**：PRD 依赖 `gh pr merge --auto`，但 PR 创建失败、进程崩溃或仓库未开启 auto-merge 时没有重试/对账。本实现把 PR 对账做成幂等操作，可在下一轮调度中补齐 PR、记录 URL、补发 auto-merge 请求。
17. **`init` 只创建本地 `ai-state` 分支，却要求 `git push -u origin main ai-state`**：本实现同样不擅自 push，但会输出明确的远程分支准备步骤，并在 `start` 缺少远程 `ai-state` 时给出直接提示。

## 4. 关键实现决策

### 4.1 状态存储

- 远程 `ai-state` 是唯一真相源；本机使用 `.dsh-swarm/state` 的 **detached Worktree**，不创建/占用本地 `ai-state` 分支。
- 每次 CAS 写入：`fetch` 状态分支 → `reset --hard` 到跟踪引用 → 校验 → 修改单个任务文件 → `git add` 指定文件 → commit → `git push origin HEAD:refs/heads/ai-state`。
- push 被拒代表远程已被其他节点更新，重新 fetch 后依据最新状态决定是否仍可抢/更新；不会 force push。
- 状态写操作本地用目录互斥锁串行化，远程靠 Git 的非快进拒绝实现跨机互斥。

### 4.2 租约与令牌

- 可接管状态：`CLAIMED`、`IN_PROGRESS`、`VERIFYING` 且租约到期；`WAITING_MERGE` 不参与抢单，由对账逻辑推进。
- 每次接管 `claim_token + 1`，并写入分支名 `auto/<req>-<id>-t<token>`。
- 心跳、状态迁移、最终提交前检查都以 `owner + token` 为条件。失败信息会带上 token，便于排查。
- 正常停机时把本机正在执行的任务释放回 `TODO`（不计入失败次数），避免等待完整租约过期。

### 4.3 审计与门禁

- 每个任务 Worktree 从 `origin/main` 的 detached HEAD 创建，记录 `base_sha`。
- 最终差异包含 Worker 是否自行 commit 的改动；未跟踪文件通过 `git ls-files --others --exclude-standard` 纳入。
- 禁止修改 `tests/acceptance/**`、`.ai-sync/**`；唯一例外是 Worker 写 `.ai-sync/messages/<req>-<task>.json` 契约修订消息。daemon 在该消息出现时不进入审计/合并流程，而是以 fence 校验把消息发布到 `ai-state`、把任务置为 `BLOCKED` 并丢弃任务分支。其余路径必须全部被 `locked_paths` 覆盖。
- 禁止新增行中出现 `@ts-ignore`、`@ts-nocheck`、`as any`。该检查宁可误报，发现后要求修正。
- 新增文件命名默认 kebab-case，排除 `README.md`、`AGENTS.md`、`Dockerfile` 等约定文件；同时检测已跟踪路径的大小写折叠冲突。
- 门禁按 `typecheck → build → test` 顺序在同一把本机编译锁内执行；使用 `DSH_SWARM_PM` 可切换 pnpm/npm，默认 pnpm。
- 验证通过后提交、`fetch origin main`、`rebase origin/main`、push。rebase 冲突按失败重试计数。若平台支持，建议同时启用 GitHub Merge Queue 与 “Require branches to be up to date”。

### 4.4 合并与回收

- 低风险任务在 PR 创建后调用 `gh pr merge <url> --auto --squash`；高风险任务只创建 PR，不请求自动合并。
- 如果 `gh` 不存在、未认证或仓库是 Gitee 等非 GitHub 平台，任务仍会推分支并停在 `WAITING_MERGE`，不会谎报成功；可用 `DSH_SWARM_GH=0` 显式关闭 GitHub 对账。
- 对账证据优先级：GitHub PR merged → `commit_sha` 是 `origin/main` 祖先 → main 日志中的 `[dsh-swarm] <req>/<id>` marker。任一成立即 `DONE`。
- PR 被关闭但未合并时任务转 `BLOCKED`，避免无限等待；修正后由 Architect 重置为 `TODO`。

## 5. 仍需人工/平台保证的部分

- Git Worktree 是**文件隔离**，不是安全沙箱。Worker 进程仍拥有当前用户对机器和网络的权限；`locked_paths`、测试保护只靠差异审计，不能阻止 Worker 暂时读取或修改其他目录。生产环境应将不可信 Agent 放进容器/低权限账号。
- “每改一个文件就自我纠偏”是写给 Agent 的指令，工具无法验证其过程，只能保证最终门禁和差异审计。
- `REPO_MAP.md` 的语义更新仍需 Architect 在合并后完成；本工具负责状态回收与清理 Worktree，不做语义化的符号地图生成。
- 跨机租约依赖各机时钟大致同步；若网络不可用，节点无法心跳，任务会在租约到期后被其他节点接管。这是设计上的可用性取舍。
- 合并队列的最终防漂移仍依赖平台的 branch protection/merge queue。工具在推送前会 rebase 最新 main，但在 CI 运行期间 main 继续前进时，需要平台保证“分支必须最新”或原生 merge queue。

## 6. 验收对照

- `init`：目录、模板、CI、`ai-state` 分支、kebab-case 隔离约定；重复执行不破坏自定义内容。
- `status`：读取 `ai-state` 分支，显示全部状态、owner、风险、租约、错误与 PR；支持 JSON。
- `doctor`：清理失效编译锁/状态锁、任务 Worktree、无效 worktree 引用；默认拒绝清理活跃 daemon 正在使用的资源。
- `start`：槽位限制、远端 CAS 抢单、独立 Worktree、Agent 编码、路径与防作弊审计、串行门禁、rebase、PR/auto-merge、完成回收、失败重试/熔断、优雅停机释放；`--once` 便于演练非守护进程执行。
