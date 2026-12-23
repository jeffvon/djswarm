# dsh-swarm

> Git 分支 CAS + 独立 Worktree + 租约/Fencing + 三角色角色亲和 + 实时越界守卫 + 审计门禁：给 `dsh` 用的多机、多智能体协同编码调度器。

`dsh-swarm` 实现 v2.1.0 PRD 的 `init / validate / start / status / doctor` 五个子命令，在 v2.4.0 增加 `join` 一键接入和本地启动器，在 v2.5.0 增加自动读取 dsh 当前模型的 Worker，在 v2.6.0 增加自动下载项目本地 GitHub CLI，在 v2.7.0 支持业务仓库内嵌 `djSwarm/` 工具仓库并自动忽略，在 v2.8.0 支持业务根目录 clone 后直接 `start` 自动初始化/提交/推送与机器级身份记忆；同时保留项目级共享 `enable / disable` 协同开关、v1.0.0 已经加固的状态 Worktree、CAS、fencing 与合并对账。核心流程：

- **PM Agent** 在 `dsh web` 独立窗口把业务想法扩写成 PRD，推到 `main`；
- **Architect** 冻结契约/Fixtures/验收测试，拆解互斥路径任务，`validate` 后写入 `ai-state`；
- **LEAD_DEV**（Mac-01）与 **SUPPORT_DEV**（Mac-02）各自运行 daemon，按角色亲和与 `priority` 抢单；
- 每个任务在独立 detached Worktree 中由 Worker 编码，`fs.watch` 实时拦截越界，门禁串行执行，rebase 后推 PR；
- 低风险任务自动进入合并队列；高风险任务等人工审阅；合并后任意节点自动回收 `DONE`。

- v1.0.0 分析：[docs/prd-analysis.md](docs/prd-analysis.md)
- v2.1.0 三角色分析：[docs/prd-analysis-v2.1.0.md](docs/prd-analysis-v2.1.0.md)
- 示例微型 PRD：[examples/mini-prd.md](examples/mini-prd.md)
- 示例任务：[examples/tasks/feat-text-stats-t1.json](examples/tasks/feat-text-stats-t1.json)

## 1. v2.1.0 新增能力

| 能力 | 行为 |
| --- | --- |
| 三角色 | `DSH_NODE_ROLE=LEAD_DEV \| SUPPORT_DEV \| ALL`；任务 `role`；默认 `ALL` |
| 跨角色兜底 | 活跃任务（CLAIMED / IN_PROGRESS / VERIFYING）租约过期后，任何在线节点可接管 |
| `priority` | 1–99，越小越先抢；只影响等待队列，不抢占已启动任务 |
| `validate` | 读取最新 `ai-state`；`--pending <worktree>` 合并尚未推送的任务；glob 感知路径交集检测 |
| `fs.watch` 实时越界 | 触碰未授权文件或非本任务消息文件时中止 Worker；任务 Worktree 整体丢弃 |
| 双向澄清 | Worker 写 `.ai-sync/messages/<req_id>-clarify.json`，daemon 发布到 `ai-state` 并置任务 `BLOCKED`；PM 修订 PRD；`status` 列出待处理消息 |
| 五重防线 | validate、实时守卫、静态审计、本机串行构建锁、HIGH 风险人工审批 + 自动 DONE 回收 |
| `CANCELLED` | 终态，参与 `validate` 和依赖调度时被忽略 |

### 1.1 v2.3.0 项目级共享协同开关

- `dsh-swarm disable` / `dsh-swarm enable` 控制**当前项目**是否参与协同，状态存放在 `ai-state` 的 `.ai-sync/config.json`。
- **所有机器共享同一份开关**：任意节点执行一次，Mac-01 和 Mac-02 在下一轮同步后看到同一个状态，不再需要逐台设置。
- 开关文件缺失时默认 `enabled: true`。
- 禁用后，所有节点停止抢占新任务；已经开始的任务、合并对账和澄清消息处理继续。要完全停止 daemon，请停止各节点进程。
- `dsh-swarm status` 会显示当前项目的协同状态。
- v2.2.0 曾经使用本机文件 `.dsh-swarm/config.json`；v2.3.0 已废弃它并改为共享开关，旧文件会被忽略。若曾用 2.2.0 在本地禁用项目，升级后请重新执行一次 `dsh-swarm disable`。

## 2. 架构

```text
[人类老板] ──> [PM Agent]（dsh web，独立窗口）
                  │  扩写 PRD / 处理澄清
                  ▼
             docs/prds/<req>.md（main）
                  │
                  ▼
[Architect]（Mac-01 dsh 会话）
  读 REPO_MAP → 冻结契约 + Fixtures → 写验收测试 → 拆互斥任务
  → dsh-swarm validate --pending <tmp-worktree> → 推 ai-state
                  │
                  ▼
[LEAD_DEV Mac-01, N 槽]          [SUPPORT_DEV Mac-02, N 槽]
        │ 角色亲和 + priority 抢单          │
        └──────────────┬──────────────────┘
                       ▼
        CAS：fetch ai-state → 改单个任务 → 非强制 push
        租约：5 分钟心跳 / 15 分钟过期 / 接管 token+1
        任务：独立 detached Worktree → fs.watch → Worker
        审计：locked_paths / tests 冻结 / 防作弊 / kebab-case
        门禁：本机锁内 typecheck → build → test
        rebase main → push auto/<req>-<id>-t<token> → PR
        低风险 auto-merge / 高风险人工
        任意节点按 GH PR / commit 祖先 / marker 回收 DONE
```

## 3. 五重防交叉与防作弊

1. **事前 validate**：任务入池前检查所有活跃任务的 `locked_paths`，globs 按段分析；有交集退出码 1。
2. **事中实时越界强杀**：`fs.watch` 递归监听任务 Worktree；受保护路径（`tests/acceptance/`、非本任务 `.ai-sync`、`.git/` 等）优先于白名单，即使 `locked_paths` 写得很宽也会立即中止 Worker；失败时 Worktree 整体删除。
3. **提交前静态审计**：以 Worktree 创建时的 `base_sha` 为基准，审计全部 diff、未跟踪文件、新增行与大小写冲突；拦截 `@ts-ignore`、`@ts-nocheck`、`as any` 与验收测试修改。
4. **16GB 内存防爆**：`dsh-local-build.lock` 原子目录锁强制本机 `typecheck → build → test` 串行；锁带 PID/主机，崩溃后可恢复。
5. **高风险人工阻断**：数据库、鉴权、支付、CI 等路径自动升级为 `HIGH`；只创建 PR，等人工审阅合并。

此外保留 v1.0.0 的机制：

- 租约到期接管与 fencing token；
- 连续失败 3 次进入 `BLOCKED`；实时越界违规直接 `BLOCKED`；
- 合并队列 rebase；PR 状态 / 提交祖先 / marker 三重 `DONE` 证据；
- `doctor` 清理失效锁与残留 Worktree，默认拒绝破坏活跃 daemon 的状态。

## 4. 安装

要求 Node.js ≥ 20、Git、远程 `origin` 可 push。默认 Worker 是 `bin/dsh-worker.mjs`，它会读取 dsh web 当前模型并调用 headless。`init` / `join` / `start` 发现缺少 GitHub CLI 时会自动下载官方发布包到项目本地 `.dsh-swarm/bin/gh`（无需 Homebrew）；自动 PR/合并仍需要 `gh auth login` 或 `GH_TOKEN`。不想自动下载可用 `DSH_SWARM_INSTALL_GH=0`（init/join 也支持 `--no-gh`）。

```bash
cd /path/to/dsh-swarm
pnpm add -g .
# 或者：npm link
dsh-swarm --version     # 应显示 2.8.1
```

> PRD 里的 `pnpm link --global` 在 pnpm 12 已移除；本项目在当前环境使用 `pnpm add -g .`。旧版 pnpm 仍可 `pnpm link --global`。
> 不使用包管理器时也可以 `node bin/cli.mjs <command>`。

### Clone 后一键启动（本项目）

在 `dsh-swarm` 工具仓库里，clone 后可以直接使用仓库根目录的本地启动器，无需先全局安装：

```bash
git clone https://github.com/jeffvon/djswarm.git djswarm
cd djswarm

# Mac-01（首次设置机器身份）
./dsh-swarm start --node-id mac-01 --role LEAD_DEV --slots 1

# Mac-02（首次设置机器身份）
./dsh-swarm start --node-id mac-02 --role SUPPORT_DEV --slots 2
```

`start` 会：

1. 首次运行时自动初始化当前项目（模板、CI、`ai-state`）；
2. 如果在全新项目上执行，会提交并推送初始化文件到 `main` 与 `ai-state`；
3. 把节点身份写入本机 `.dsh-swarm/node.json`，并保存为机器级默认身份；
4. 启动协同 daemon。

后续不再需要导出环境变量或重复填写角色：

```bash
./dsh-swarm status
./dsh-swarm start
```

节点配置优先级：命令行参数 > 环境变量 > 本机 `.dsh-swarm/node.json` > 机器级 `~/.dsh-swarm/identity.json`（可用 `DSH_SWARM_HOME` 覆盖）> 默认值。
`./dsh-swarm` 适用于本工具仓库；业务项目把工具作为**独立 Git 仓库** clone 到 `<业务仓库>/djSwarm/`，然后从业务仓库根目录执行 `./djSwarm/dsh-swarm start`。`start` / `join` 会自动把嵌套工具目录加入业务仓库的 `.git/info/exclude`。

### Worker 前置检查

默认 Worker 已不是裸 `dsh headless`，而是工具自带的 `bin/dsh-worker.mjs`。它会在每个任务启动时：

1. 读取 `dsh` 当前 web profile 的 `agent-default-model` / `llm-pi-ai` 配置；
2. 从 dsh 凭据存储读取 provider 对应的 API key；
3. 以临时 patch 覆盖 headless 的模型配置；
4. 启动 `dsh --profile headless`。

因此它使用的是**你当前在 dsh 里使用的模型/API**，不需要为 dsh-swarm 单独复制 key，也不会固定为 DeepSeek。切换 dsh web 的模型后，下一个 Worker 任务会读取新配置。

手动验证 Worker：

```bash
node bin/dsh-worker.mjs "只输出 OK"
```

> 不要直接用裸 `dsh headless` 验证：裸 headless 不读取 web profile 的模型配置和 GUI 凭据，可能回退到 `deepseek-official` 并报缺少 key/额度不足。

如果 web profile 没有模型配置，包装器会回退到 headless 默认模型并给出提示。其他 Worker 可完全替换：

```bash
export DSH_SWARM_AGENT_CMD='claude -p {prompt}'
# 或
export DSH_SWARM_AGENT_CMD='node "/path/to/my-agent.mjs"'
```

- 没有 `{prompt}` 时，prompt 作为最后一个参数追加。
- 命令按 shell-like 规则拆分引号/空格，但**不经过 shell**，不会做变量展开或命令替换。
- Worker cwd 始终是任务 Worktree。
- 默认权限为 `workspace-write`，审批策略为 `never`；可用 `DSH_SWARM_WORKER_PERMISSION_MODE` / `DSH_SWARM_WORKER_APPROVAL_POLICY` 覆盖。
- `DSH_SWARM_MODEL_PROFILE` 默认读取 `web` profile，可改为其他 profile 名。

## 5. 一次性接入项目（推荐一条命令）

前提：业务仓库已经是一个有远程 `origin` 的 Git 仓库，当前分支为 `main`，并且 `package.json` 有 `typecheck` / `build` / `test` 脚本。

```bash
cd /path/to/project
git clone https://github.com/jeffvon/djswarm.git djSwarm
./djSwarm/dsh-swarm start
```

`start` 在发现项目尚未初始化时会自动完成：

- 写入 `.ai-sync/REPO_MAP.md`、`AGENTS.md`、`ARCHITECTURE.md`、PRD/任务模板和 `.github/workflows/ai-gate.yml`；
- 创建本地 `ai-state` 分支；
- 把初始化文件提交到 `main`；
- 推送 `main` 和 `ai-state` 到 `origin`；
- 保存本机节点身份并启动 daemon。

如果 `origin` 使用 HTTPS，`start` 会在推送前尝试自动执行 `gh auth setup-git`；如果 `gh` 尚未登录，先执行一次 `gh auth login`。

机器的 `--node-id` / `--role` / `--slots` 只需要在第一次设置一次，之后会被 `~/.dsh-swarm/identity.json` 记住；之后任何新项目都只需要克隆 `djSwarm` 并运行 `start`：

```bash
./djSwarm/dsh-swarm start --node-id mac-02 --role SUPPORT_DEV --slots 2
```

`start` 不会创建 GitHub 仓库，也不会替你修改分支保护。首次推送后，如需强制 CI 门禁，请一次性在 GitHub 设置：

- Require status checks：`quality-gate`
- Allow auto-merge（GitHub）

### 手动初始化（可选/高级）

需要逐项控制初始化内容时，仍可以直接运行：

```bash
dsh-swarm init
```

它会生成：

- `.ai-sync/REPO_MAP.md`、`AGENTS.md`、`ARCHITECTURE.md`
- `docs/templates/PRD_TEMPLATE.md`、`TASK_TEMPLATE.json`、`PM_AGENT_PROMPT.md`
- `.github/workflows/ai-gate.yml`
- `docs/prds/`、`docs/specs/`、`src/types/contracts/`、`tests/acceptance/` 等目录
- 本地 `ai-state` 分支（不切换当前分支，不自动 push）
- 把 `.dsh-swarm/` 加入 `.git/info/exclude`

已有文件默认保留；仅 `--force` 重写模板。手动 `init` 后仍需自行提交并推送：

```bash
git add .
git commit -m "chore: init dsh-swarm workflow"
git push -u origin main ai-state
```

之后运行 `dsh-swarm start` 启动 daemon。

### 多项目复用与文件复制边界

- **工具本身使用独立仓库**：可以让工具全局安装，也可以把工具作为独立 Git 仓库 clone 到 `<业务仓库>/djSwarm/`。不要把工具源码文件直接复制到业务仓库根目录，也不要把工具仓库提交进业务历史；嵌套 clone 目录会被 `init`/`join` 自动加入业务仓库的 `.git/info/exclude`。每台机器都需要单独 clone/更新工具仓库。
- **每个项目单独发起的接入**：在目标仓库根目录直接执行 `dsh-swarm start`；若项目尚未初始化，它会自动 `init`、提交并推送 `main` 和 `ai-state`。
- **不要复制本项目根目录的 `AGENTS.md` / `ARCHITECTURE.md` / `.ai-sync/REPO_MAP.md` 到业务项目**：本仓库这些文件已针对 `dsh-swarm` 工具自身定制；业务项目应使用 `init` 从 `src/template-files/` 重新生成，并改写成本项目的技术栈和模块地图。
- **只复制文件不足以完成接入**：`ai-state` 是 Git 分支，不是文件；目标仓库必须有该分支和远程同步。推荐直接执行 `dsh-swarm start` 完成自动接入。
- **不要复制 `.dsh-swarm/`**：这是本机状态、锁和任务 Worktree 的目录，复制到别处会造成陈旧状态；由 daemon 在新仓库自动创建。
- 不同项目的协同开关各自存储在各自的 `ai-state:.ai-sync/config.json`，互不影响。
- **业务项目内嵌工具布局**：业务仓库的 root 是业务项目本身；`<业务仓库>/djSwarm/` 是独立工具仓库。请在业务根目录执行 `./djSwarm/dsh-swarm start`（需要手动控制时才用 `init` / `join`），不要进入 `djSwarm/` 后执行，否则会把工具仓库自身当成项目。`ai-state` 分支属于业务仓库。

```text
my-business/              ← 业务项目仓库（workspace root）
  djSwarm/                ← 独立 dsh-swarm Git 仓库，不进入业务历史
  src/                    ← 业务代码
  package.json
```

`start` / `init` / `join` 会把 `djSwarm/` 写入业务仓库的 `.git/info/exclude`。每台机器都要单独 clone/更新 `djSwarm/`；业务仓库的 ordinary clone 不会包含它。

## 6. 双机三角色配置

每台机器安装同一份 `dsh-swarm`，对同一个 Git 仓库（或其 clone）运行。第一次使用某台机器时携带一次节点参数即可，之后会被机器级身份记忆：

```bash
# Mac-01：PM Agent + LEAD_DEV（16GB 机器，低槽位）
./djSwarm/dsh-swarm start --node-id mac-01 --role LEAD_DEV --slots 1

# Mac-02：SUPPORT_DEV
./djSwarm/dsh-swarm start --node-id mac-02 --role SUPPORT_DEV --slots 2
```

后续该机器上的任何新项目只需：

```bash
./djSwarm/dsh-swarm start
```

单独覆盖某台机器/某次运行的参数仍可使用 `DSH_NODE_ID`、`DSH_NODE_ROLE`、`DSH_MAX_SLOTS` 环境变量或 `--node-id/--role/--slots`。

PM Agent 在 `dsh web` 中独立运行，不占 `dsh-swarm` 槽位，也不参与抢单。它使用 Agent 预设，而不是 `dsh-swarm` 子命令。预设提示词见 `docs/templates/PM_AGENT_PROMPT.md`。

## 7. 日常流程

1. **PM 定需求**：在「产品经理 (PM)」窗口输入业务想法；PM 生成 PRD 草案，确认后写入 `docs/prds/<需求ID>.md` 并推 `main`。
2. **Architect 接单**：在 Mac-01 的另一个 dsh 会话发“接单 `docs/prds/<需求ID>.md`”。主设计冻结契约/Fixtures、写验收测试、拆任务。
3. **入池前校验**：
   ```bash
   git fetch origin
   WT=".dsh-swarm/architect-$(date +%s)"
   git worktree add --detach "$WT" origin/ai-state
   # 写 "$WT/.ai-sync/tasks/<req>-<task>.json"
   dsh-swarm validate --pending "$WT"
   git -C "$WT" add .ai-sync/tasks
   git -C "$WT" commit -m "plan(<req>): enqueue tasks"
   git -C "$WT" push origin HEAD:ai-state
   git worktree remove --force "$WT"
   ```
4. **开发集群**：双机分别 `dsh-swarm start`；LEAD_DEV 先抢 P1 核心任务，SUPPORT_DEV 抢 P2 辅助任务；角色匹配但无槽位/无合适任务时等待。
5. **过程保护**：Worker 改文件时 `fs.watch` 实时检查；违反 `locked_paths` 立即终止。发现 PRD 歧义时 Worker 写澄清消息并退出。
6. **门禁与 PR**：同一机器串行 `typecheck → build → test`；通过后 rebase 最新 `main`、推任务分支、创建 PR。
7. **合并与回收**：LOW 风险请求 auto-merge；HIGH 任务等待人工。任意节点根据 PR/commit/marker 把 `WAITING_MERGE` 回收为 `DONE`，解锁依赖任务。
8. **PM 澄清闭环**：
   - `dsh-swarm status` / `status --json` 查看 `messages`；
   - PM 修订 PRD 并推 `main`；
   - Architect 更新契约/验收测试后，把相关 `BLOCKED` 任务重置为 `TODO`。
9. **监控与自愈**：`dsh-swarm status`；异常卡死时 `dsh-swarm doctor`。

## 8. 命令

| 命令 | 作用 |
| --- | --- |
| `dsh-swarm init [--force] [--no-gh]` | 手动初始化三角色规范、模板、CI 与本地 `ai-state` 分支；缺少 gh 时自动下载 |
| `dsh-swarm validate [--pending <worktree>] [--json]` | 读取 `ai-state` 并合并 pending，检查参数/路径交集；冲突退出码 1 |
| `dsh-swarm join [--node-id <id>] [--role <role>] [--slots <n>] [--once] [--no-gh]` | `start` 的兼容别名；手动写入本机节点身份并启动 daemon |
| `dsh-swarm start [--node-id <id>] [--role <role>] [--slots <n>] [--once] [--no-gh]` | 一键启动：未初始化项目自动 init/提交/推送、保存身份并启动 daemon；`--once` 执行一轮 |
| `dsh-swarm enable` | 启用当前项目协同（ai-state 共享开关） |
| `dsh-swarm disable` | 禁用当前项目协同（所有节点停止抢新任务） |
| `dsh-swarm status [--json]` | 任务看板、角色/优先级、租约、PR、澄清消息 |
| `dsh-swarm doctor [--force]` | 清理失效锁/残留任务 Worktree；默认不破坏活跃 daemon |
| `dsh-swarm --version` / `--help` | 版本与帮助 |

`validate` 的 `--pending` 指向 Architect 尚未推送任务的临时 worktree 根目录（包含 `.ai-sync/tasks/`），也可以直接指向只含新任务的 tasks 目录。对于真实 Git worktree，只把相对当前 `ai-state` merge-base 有新增/修改的任务文件当作 pending，避免旧快照覆盖远程状态。本实现有意让 validate 读取远程 `ai-state`，修复 PRD 原代码在主工作区读不到任务池的问题。

### 使用项目级共享开关

```bash
# 可在任意一台能访问 origin/ai-state 的机器执行
dsh-swarm disable       # 项目级禁用，所有节点下一轮同步后生效
dsh-swarm status        # 查看“项目协同: 禁用”
dsh-swarm enable        # 项目级恢复，所有节点下一轮恢复抢单
```

开关行为：

- `enable/disable` 会向 `ai-state` 写入 `.ai-sync/config.json` 并推送到远程；
- `disable` 停止**所有节点的新任务抢占**，不强制终止正在执行的任务；
- 已有的 `WAITING_MERGE` 任务仍会做合并对账，避免合并后永远卡住；
- 正在运行的 daemon 每轮同步 `ai-state`，不需要重启；
- 节点离线时会在恢复连接后的下一轮同步生效；
- 不同项目有各自的 `ai-state` 和开关；无需全局白名单；
- 需要远程 `ai-state` 可写；如果无法 push，开关不会更新，daemon 也不会误以为已禁用。

## 9. 任务协议

任务文件位于 `ai-state` 分支：`.ai-sync/tasks/<req_id>-<task_id>.json`。

```json
{
  "id": "t1",
  "req_id": "feat-text-stats",
  "role": "LEAD_DEV",
  "priority": 1,
  "title": "实现文本统计核心函数",
  "status": "TODO",
  "risk_level": "LOW",
  "locked_paths": ["src/text-stats/**"],
  "depends_on": []
}
```

- `id`、`req_id` 必须是小写 kebab-case。
- `role`：`LEAD_DEV` / `SUPPORT_DEV` / `ALL`，或省略（任意角色）。
- `priority`：1–99，默认 2；按数字升序抢单。
- `locked_paths`：仓库内相对 POSIX 路径；支持精确文件、目录前缀、`*`、`**`、`?`；禁止 `..`、绝对路径和否定模式。
- `depends_on`：任务 `id` 或 `<req_id>/<id>`；依赖 `DONE` 后放行。
- `depends_on` **不会**豁免 validate 的路径重叠；重叠必须拆任务。
- 敏感路径自动升级为 `HIGH`；非法角色/优先级会拒收任务文件。

状态：`TODO → CLAIMED → IN_PROGRESS → VERIFYING → WAITING_MERGE → DONE`；失败回 `TODO`，连续 3 次进 `BLOCKED`；实时越界直接 `BLOCKED`；`CANCELLED` 为终态。

### 阻塞/澄清任务重置

Architect 在 `ai-state` 上把 `BLOCKED` 改回 `TODO`，并清空：

`owner`、`lease_expires_at`、`retry_count`、`last_error`、`blocked_reason`、`clarification_message`、`contract_message`、`pr_branch`、`branch`。

## 10. 澄清消息

主路径：`.ai-sync/messages/<req_id>-clarify.json`。并行任务可改用 `.ai-sync/messages/<req_id>-<task_id>-clarify.json`；v1 的 `<req_id>-<task_id>.json` 也兼容。

```json
{
  "type": "clarification-request",
  "req_id": "feat-xxxx",
  "task_id": "t1",
  "summary": "一句话说明需要 PM 澄清的需求点",
  "questions": ["需要 PM 明确回答的问题"],
  "blocking_reason": "为什么该歧义会阻断当前实现",
  "evidence": "相关 PRD 段落、契约、Fixtures 或错误"
}
```

Worker 写完后立即退出。daemon 会：

1. 读取消息并校验 JSON/字段；
2. 发布到 `ai-state/.ai-sync/messages/`；
3. 任务转 `BLOCKED`（`CLARIFICATION_REQUESTED`）；
4. 任务分支不进入 PR，Worktree 丢弃。

工具不自动修订 PRD，也不自动唤醒 PM；“PM 读取消息 → 修订 PRD → Architect 重置任务”是产品协作步骤。`status` 会列出待处理消息与摘要。

## 11. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_SWARM_HOME` | `~/.dsh-swarm` | 机器级节点身份目录（`identity.json`） |
| `DSH_NODE_ID` | hostname | 节点 ID |
| `DSH_NODE_ROLE` | `ALL` | 节点角色：`LEAD_DEV` / `SUPPORT_DEV` / `ALL` |
| `DSH_MAX_SLOTS` | `2` | 本机并发槽位 |
| `DSH_SWARM_AGENT_CMD` | 内置 `bin/dsh-worker.mjs` | Worker 命令；支持 `{prompt}`，否则 prompt 追加尾部 |
| `DSH_SWARM_MODEL_PROFILE` | `web` | dsh-worker 读取当前模型配置的 profile |
| `DSH_SWARM_WORKER_PERMISSION_MODE` | `workspace-write` | dsh headless Worker 权限模式 |
| `DSH_SWARM_WORKER_APPROVAL_POLICY` | `never` | dsh headless Worker 审批策略 |
| `DSH_SWARM_PM` | `pnpm` | 门禁包管理器，需支持 `run <script>` |
| `DSH_SWARM_MAIN_BRANCH` | `main` | 主分支 |
| `DSH_SWARM_STATE_BRANCH` | `ai-state` | 状态分支 |
| `DSH_SWARM_REMOTE` | `origin` | 远程名 |
| `DSH_SWARM_HEARTBEAT_MS` | `300000` | 心跳（5 分钟，必须小于租约） |
| `DSH_SWARM_LEASE_MS` | `900000` | 租约过期（15 分钟） |
| `DSH_SWARM_POLL_MS` | `10000` | 调度轮询 |
| `DSH_SWARM_MERGE_CHECK_MS` | `60000` | WAITING_MERGE 对账节流 |
| `DSH_SWARM_MAX_RETRIES` | `3` | 普通失败熔断次数 |
| `DSH_SWARM_WORKER_TIMEOUT_MS` | `3600000` | Worker 超时；`0` 禁用 |
| `DSH_SWARM_GATE_TIMEOUT_MS` | `1800000` | 单个门禁命令超时；`0` 禁用 |
| `DSH_SWARM_GH` | `1` | 是否用 `gh` 创建/查询 PR；非 GitHub 可设 `0` |
| `DSH_SWARM_INSTALL_GH` | `1` | `init`/`join`/`start` 缺少 gh 时是否自动下载项目本地版本 |
| `DSH_SWARM_GH_BIN` | 自动 | 指定 gh 可执行文件路径；优先于项目本地/系统 gh |
| `DSH_SWARM_GH_VERSION` | latest | 自动安装时锁定 gh 版本，例如 `2.108.0` |
| `DSH_SWARM_AUTO_MERGE` | `1` | LOW 风险是否请求 auto-merge |
| `DSH_SWARM_ENFORCE_KEBAB` | `1` | 新文件是否强制 kebab-case |
| `DSH_SWARM_LIVE_GUARD` | `1` | 是否启用 `fs.watch` 实时越界监听 |
| `DSH_SWARM_BUILD_LOCK` | `$TMPDIR/dsh-local-build.lock` | 本机编译锁目录 |
| `DSH_SWARM_DEBUG` | - | `1` 输出调试信息/堆栈 |

节点身份优先级：命令行参数 > 环境变量 > 本机 `.dsh-swarm/node.json` > 机器级 `~/.dsh-swarm/identity.json`（`DSH_SWARM_HOME` 可覆盖）> 默认值。`start` / `join` 都会写入项目本地与机器级身份，后续 `start` / `status` 会直接复用。

## 12. 合并回收

`WAITING_MERGE` 任务用以下任一证据回收 `DONE`：

1. GitHub PR 状态为 merged；
2. `commit_sha` 已成为 `origin/main` 祖先（普通 merge）；
3. main 日志存在 `[dsh-swarm] <req>/<id>` marker（squash/rebase merge）。

`gh` 不可用或未认证时，任务仍会推分支并停在 `WAITING_MERGE`；可以手动建 PR 并合并，或设置 `DSH_SWARM_GH=0` 依赖 Git 证据。非 GitHub 平台建议 `DSH_SWARM_GH=0`。

## 13. 安全边界与已知限制

- **Worktree 不是安全沙箱**。实时监听和差异审计是防误操作/提高作弊成本，不是内核级隔离。恶意 Worker 仍拥有本机用户权限；高敏感仓库请用容器/低权限账号运行 Worker。
- **`fs.watch` 是 best-effort**：平台不支持递归 watch 时会降级到最终审计；生成物目录被忽略，最终审计仍会检查未跟踪/已跟踪差异；被 gitignore 的生成物不参与提交。
- **`depends_on` 不替代路径拆分**：validate 和 daemon 都会暂停存在路径重叠的任务池。
- **角色兜底依赖租约与时钟**：网络不可用会导致任务被接管；各机时间应大致同步。
- **PM Agent 是外部 dsh 预设**：工具负责消息发布、状态与模板，不自动判断商业决策。
- **澄清文件并发**：`<req>-clarify.json` 每需求一个；并行任务建议用任务级文件名。
- **代码级防护**：`@ts-ignore` / `as any` 是文本启发式检查，不是完整的安全分析。
- **平台合并队列**：仍建议启用 GitHub Merge Queue / Require branches up to date，避免 CI 期间 main 前移造成的集成漂移。
- **`REPO_MAP.md` 语义更新**：由 Architect 在合并后维护，工具不自动生成。
- **Worker 模型/凭据**：默认包装器读取 dsh web 当前模型和凭据；若本机 dsh 不可用或 web profile 没有模型配置，请改用 `DSH_SWARM_AGENT_CMD`。
- **GitHub CLI**：`init`/`join`/`start` 会自动下载到 `.dsh-swarm/bin/gh`；但自动 PR/合并还需要一次 GitHub 认证（`gh auth login` 或 `GH_TOKEN`）。没有认证时任务仍会推分支并停在 `WAITING_MERGE`。

## 14. 开发与测试

```bash
pnpm test
node --test test/daemon.test.mjs
```

测试覆盖：

- 任务结构、role/priority、CANCELLED、glob 路径交集；
- 验收测试/越界/防作弊/未跟踪文件审计；
- 两节点并发 CAS 抢单、租约接管、fencing；
- 角色亲和、跨角色过期兜底；
- `validate` 与 `--pending`、保留路径、重复任务；
- daemon 优先级调度、单次运行、失败熔断；
- 澄清消息发布与 `BLOCKED`；
- `fs.watch` 实时越界强杀；
- `init` 幂等、`doctor` 清理；
- 项目级共享 `enable/disable` 开关与 daemon 禁用行为；
- `start` 一键初始化/提交/推送、机器级身份记忆与 `.dsh-swarm/node.json` 优先级；
- HTTPS remote 自动执行 `gh auth setup-git`；
- Worker 自动读取 dsh web 当前模型/凭据、进程组超时清理；
- gh 资产映射、项目本地路径解析与自动下载开关；
- 业务仓库内嵌 `djSwarm/` 工具仓库的自动 exclude 与 init 集成；
- live guard 允许 dsh 原子写临时目录、临时 `_tmp_*` / 根级 `.tmp*` 暂存文件及 worktree 同名临时文件，同时仍由最终审计拦截越界产物；
- Worker 失败时，`last_error` 会附带 stderr 末尾，便于在 status 中定位。

## 15. 目录结构

```text
dsh-swarm                    仓库根的本地启动器（clone 后可直接 ./dsh-swarm）
bin/cli.mjs                  可执行入口
bin/dsh-worker.mjs           读取 dsh web 当前模型/凭据并调用 headless 的 Worker
src/cli.mjs                  参数解析与帮助
src/commands/                init / validate / join / start / status / doctor
src/bootstrap.mjs             start 自动初始化、提交推送与节点身份准备
src/node-config.mjs          本机节点身份（.dsh-swarm/node.json）
src/gh.mjs                   GitHub CLI 检测、校验下载与项目本地安装
src/project-control.mjs      项目级 enable/disable 共享开关
src/state-store.mjs          ai-state Worktree + CAS 状态事务
src/daemon.mjs               角色调度、心跳、Worktree、审计、门禁、提交流程
src/live-guard.mjs           fs.watch 实时越界监听
src/messages.mjs             需求澄清消息检测与 schema
src/pr-manager.mjs           PR 创建、自动合并请求、DONE 对账
src/audit.mjs                路径/防作弊/大小写审计
src/locks.mjs                原子目录锁、PID/主机失效检测
src/tasks.mjs                任务协议、glob 交集、角色、风险与命名规则
src/template-files/          init 生成的规范/模板/CI/PM 提示词
scripts/check-syntax.mjs     pnpm run typecheck 的实现
docs/prd-analysis-v2.1.0.md  v2.1.0 PRD 分析与设计决策
test/                        Node 内置测试
```
