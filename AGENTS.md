# 三角色多机 AI 蜂群协同开发协议 (AGENTS.md)

## 1. 三角色定位与资源分配

- **PM Agent（产品经理 AI）**：在 Mac-01 的 `dsh web` 独立对话窗口运行，是 Agent 预设而非 `dsh-swarm` 任务。负责把人类老板的简短业务想法扩写成标准 PRD，归档到 `docs/prds/<需求ID>.md` 并推送 `main`；同时处理 `.ai-sync/messages/` 中的需求澄清。
- **Architect & LEAD_DEV（主设计/主开发）**：Mac-01 的 `dsh` 会话 + `dsh-swarm` daemon。Architect 负责读 PRD、冻结共享契约与验收测试、拆解无路径交集任务、`validate` 后入池；LEAD_DEV 绑定 `DSH_NODE_ROLE=LEAD_DEV`，建议 `DSH_MAX_SLOTS=1`，优先执行 `priority: 1` 的核心主干任务。
- **SUPPORT_DEV（辅助开发）**：Mac-02 的 `dsh-swarm` daemon，绑定 `DSH_NODE_ROLE=SUPPORT_DEV`，默认 `DSH_MAX_SLOTS=2`，负责周边页面、UI 组件、边缘接口与单元测试。
- **跨角色兜底**：角色亲和只限制正常抢单。活跃任务租约过期（默认 15 分钟）后，任何在线节点都可以接管，保证另一台电脑离线时单机也能跑通。

节点环境示例：

```bash
# Mac-01：主设计 + 主开发
export DSH_NODE_ID="mac-01"
export DSH_NODE_ROLE="LEAD_DEV"
export DSH_MAX_SLOTS="1"

# Mac-02：辅助开发
export DSH_NODE_ID="mac-02"
export DSH_NODE_ROLE="SUPPORT_DEV"
export DSH_MAX_SLOTS="2"
```

## 2. PM Agent 的责任

PM 不是编码角色，不要直接改任务文件、Worktree 或门禁。收到新想法时：

1. 先查阅 `REPO_MAP.md`、`ARCHITECTURE.md` 与 `docs/templates/PRD_TEMPLATE.md`，确认现有能力，禁止重复造轮子。
2. 输出 PRD 草案：必须包含【不做什么】、数据结构/接口字段、EARS 句式业务规则、可测试验收标准 AC-1/AC-2。
3. 得到人类老板确认后，将 PRD 保存到 `docs/prds/<需求ID>.md`，提交并推送到 `main`。
4. 处理澄清：开发节点会把问题发布到 `ai-state` 分支的 `.ai-sync/messages/`。PM 读取后优先按产品一致性原则修订 PRD，提交并推送 `main`；涉及核心商业决策时先问人类老板。
5. 每次修订 PRD 后，明确提示人类老板让 Architect 重置对应任务状态（`BLOCKED → TODO`），否则阻塞任务不会自动继续。

PM 的完整可粘贴预设提示词在 `docs/templates/PM_AGENT_PROMPT.md`。

## 3. 收到定稿 PRD 时（Architect 固定动作）

1. 同步最新 `main`，阅读 `.ai-sync/REPO_MAP.md`、`ARCHITECTURE.md` 与 `docs/prds/<需求ID>.md`：
   ```bash
   git checkout main && git pull --rebase origin main
   ```
2. 生成带真实输入输出 Fixtures 的共享契约 `src/types/contracts/<需求ID>.ts` 与技术方案 `docs/specs/<需求ID>.md`；补全 `docs/prds/<需求ID>.md`。
3. **测试前置**：依据 PRD【验收标准】在 `tests/acceptance/<需求ID>.spec.ts` 编写不可篡改的自动化验收测试。契约、方案、验收测试一并提交并推送 `main`。
4. 把需求切成**文件路径绝对互斥**的子任务：
   - 核心状态机、关键后端服务、主链路页面：`role: "LEAD_DEV"`, `priority: 1`。
   - 独立 UI 组件、列表页、边缘接口、单元测试：`role: "SUPPORT_DEV"`, `priority: 2`。
   - 数据库、鉴权、支付、CI 或过宽路径：`risk_level: "HIGH"`；其余 `"LOW"`。
   - `locked_paths` 不能与任何其他活跃任务重叠，不能包含 `tests/acceptance/`、`.ai-sync/`、`.dsh-swarm/` 或 `.git/`。
5. **只在 `ai-state` 分支写任务**。不要在主工作区切分支，也不要动 `.dsh-swarm/state`（daemon 的状态 Worktree）。用一次性 detached worktree 写入并做入池前校验：
   ```bash
   git fetch origin
   WT=".dsh-swarm/architect-$(date +%s)"
   git worktree add --detach "$WT" origin/ai-state
   # 在 "$WT/.ai-sync/tasks/" 写入 <需求ID>-<任务ID>.json
   dsh-swarm validate --pending "$WT"
   # 校验通过后：
   git -C "$WT" add .ai-sync/tasks
   git -C "$WT" commit -m "plan(<需求ID>): enqueue tasks"
   git -C "$WT" push origin HEAD:ai-state
   git worktree remove --force "$WT"
   ```
   `validate` 会读取最新 `ai-state` 并合并 `--pending` 中的新任务；有路径交集时退出码为 1。不要 force push。push 被拒时重新 `fetch`，只重放本需求新增的任务文件。
6. 向人类老板汇报任务拆解、角色分配与风险；等所有子任务变为 `DONE` 后更新 `REPO_MAP.md` 并输出验收交付报告。

### 任务文件示例（`<需求ID>-<任务ID>.json`）

```json
{
  "id": "t1",
  "req_id": "feat-xxxx",
  "role": "LEAD_DEV",
  "priority": 1,
  "title": "实现核心状态机",
  "status": "TODO",
  "risk_level": "HIGH",
  "locked_paths": ["src/server/services/xxx/**"],
  "depends_on": [],
  "owner": null,
  "claim_token": 0,
  "retry_count": 0,
  "last_error": null
}
```

- `id`、`req_id` 必须是小写 kebab-case，`req_id` 与 PRD 文件名一致。
- `role` 可选 `LEAD_DEV`、`SUPPORT_DEV`、`ALL` 或省略（省略等价于任意角色）。
- `priority` 必须是 1–99 的整数，默认 2；数字越小越先抢。
- `locked_paths` 必须是仓库内相对 POSIX 路径；支持精确文件、目录前缀及 `*`、`**`、`?`；禁止 `..`、绝对路径与否定模式。
- `depends_on` 使用任务 `id`，支持 `<req_id>/<id>` 跨需求写法。依赖只有在全部 `DONE` 后才放行。
- `depends_on` **不会豁免** `validate` 的路径重叠检查；重叠必须拆分路径。
- 工具会把敏感路径（数据库/鉴权/支付/CI）的 `LOW` 自动升级为 `HIGH`，但 Architect 应一开始就标对。

## 4. Worker 编码铁律

1. **小步实时自检**：每改完一个文件，立即运行单文件类型检查或对应单测，实时修复，禁止积压到最后。
2. **严禁越界与绕门**：
   - 只改 `locked_paths` 内文件，且只改当前任务的 Worktree；
   - 严禁改 `tests/acceptance/`、`.ai-sync/`（唯一例外是澄清消息文件）、`.dsh-swarm/`、`.git/`；
   - 严禁 `@ts-ignore`、`@ts-nocheck`、`as any`；
   - 严禁 `git add/commit/push/checkout/reset/rebase` 或创建分支；
   - 新增文件使用小写 kebab-case，避免仅大小写不同的路径。
3. **过程实时保护**：daemon 会对任务 Worktree 递归 `fs.watch`。触碰白名单外文件会立即中止 Worker 并丢弃 Worktree；不要尝试写授权范围外的临时文件。
4. **需求澄清**：发现 PRD 歧义、契约缺字段或规则冲突时，不要自行猜测。在 Worktree 中写：
   `.ai-sync/messages/<req_id>-clarify.json`
   ```json
   {
     "type": "clarification-request",
     "req_id": "<req_id>",
     "task_id": "<task_id>",
     "summary": "一句话说明需要 PM 澄清的需求点",
     "questions": ["需要 PM 明确回答的问题"],
     "blocking_reason": "为什么该歧义会阻断当前实现",
     "evidence": "相关 PRD 段落、契约、Fixtures 或错误"
   }
   ```
   同一需求有多个并行任务同时澄清时，可改用 `.ai-sync/messages/<req_id>-<task_id>-clarify.json` 避免覆盖。写完即退出。
5. **自动拦截**：daemon 会把消息发布到 `ai-state/.ai-sync/messages/`，任务转 `BLOCKED`（`blocked_reason: CLARIFICATION_REQUESTED`），任务分支不会进入 PR。PM 修订 PRD 后，由 Architect 重置任务。

## 5. 任务状态与恢复

正常路径：`TODO → CLAIMED → IN_PROGRESS → VERIFYING → WAITING_MERGE → DONE`。

- 失败回到 `TODO`；连续 3 次失败进入 `BLOCKED`。
- 实时越界违规会直接 `BLOCKED`（`LIVE_GUARD_VIOLATION`），不自动重试三次。
- 正常停机时正在执行的任务释放回 `TODO`；`kill -9` 依赖租约过期接管。
- 人工修正后，由 Architect 在 `ai-state` 分支把 `BLOCKED` 任务改回 `TODO`，清空 `owner`、`lease_expires_at`、`last_error`、`retry_count`、`blocked_reason`、`clarification_message`、`contract_message`、`pr_branch`、`branch`，再提交。
- 取消需求时把状态改为 `CANCELLED`（终态），不要把任务删除；`validate` 会忽略终态。
- `DONE` / `CANCELLED` 任务不要重复投递。

## 6. 审计边界

- 路径白名单、验收测试冻结、防作弊由 daemon 在提交前审计，CI 的 `ai-gate` 再做最终验证。
- 自动合并仅对 `LOW` 风险任务开启；`HIGH` 任务只创建 PR，等待人工审阅。
- Git Worktree 只提供文件隔离，不是安全沙箱；Worker 仍拥有本机用户权限。不要在 Worker 环境中放入与任务无关的密钥。
- `.ai-sync/REPO_MAP.md` 的语义更新由 Architect 在需求合并后完成，工具不会自动生成。

## 7. 本项目特化（dsh-swarm 工具自身）

- 本仓库是 `dsh-swarm` 工具源码，不是业务应用。运行时是 **Node.js ≥ 20 + 纯 ESM**，没有 TypeScript、Vue/Nuxt 或构建产物。
- 门禁命令固定为 `pnpm run typecheck`、`pnpm run build`、`pnpm test`；其中 `typecheck` 是递归 `node --check`，`build` 是显式 no-op，测试使用 Node 内置测试运行器。
- 任务/状态/消息/共享开关协议以 `src/tasks.mjs`、`src/state-store.mjs`、`src/messages.mjs`、`src/project-control.mjs` 为准；修改这些协议时同步更新测试和 `ARCHITECTURE.md`。
- 新增功能需求写入 `docs/prds/dsh-swarm-<需求ID>.md`；新测试优先放在 `test/<需求ID>.test.mjs`。如果使用 `tests/acceptance/`，需要同步扩展根 `package.json` 的 `test` 脚本，否则验收测试不会被运行。
- 本项目自身已接入 `dsh-swarm`；本地 `main` 和 `ai-state` 通过 `origin` 同步。不要手改 `.dsh-swarm/` 或远端 `ai-state` 的任务状态。
- clone 后可使用仓库根的本地启动器 `./dsh-swarm start --node-id <id> --role <role> --slots <n>` 一键写入节点身份并启动；`start` 在未初始化项目上会自动 `init`、提交并推送初始化文件。机器级身份保存在 `~/.dsh-swarm/identity.json`（可用 `DSH_SWARM_HOME` 覆盖），项目本地 `.dsh-swarm/node.json` 优先，后续新项目无需重复填写节点参数。
- 默认 Worker 是 `bin/dsh-worker.mjs`：每次任务读取 dsh web profile 的当前模型/凭据，并使用 headless 执行；不要把模型或 API key 写死为 DeepSeek，也不要把 key 复制进仓库。
- `init` / `join` / `start` 会在缺少 gh 时下载官方发布包到本机 `.dsh-swarm/bin/gh`（不需要 Homebrew）；自动 PR 仍需一次 `gh auth login` 或 `GH_TOKEN`，不要提交 `.dsh-swarm/`。
- 业务项目首次接入推荐在根目录克隆 `djSwarm/` 后直接执行 `./djSwarm/dsh-swarm start`：会自动生成模板、创建 `ai-state`、提交并推送初始化文件；节点角色只需每台机器首次指定一次。
- **工具仓库可以使用独立 clone 放在业务仓库的 `djSwarm/` 子目录**；它必须是独立 Git 仓库，不能把工具源码文件复制进业务根目录或提交进业务历史。`start`/`init`/`join` 会自动把该嵌套目录加入业务仓库的 `.git/info/exclude`。其他仓库也可以使用全局命令 `dsh-swarm init`。
