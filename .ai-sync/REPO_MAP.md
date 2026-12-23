# 仓库可复用符号与组件地图 (REPO_MAP.md)

> 所有 AI（PM Agent、主设计/主开发、辅助开发）在编写文档或代码前必须先查阅此表，严禁重复造轮子。合并新能力后由 Architect 更新。

## 1. 调度与状态核心
| 路径 | 导出符号 | 用途 | 使用约束 |
| --- | --- | --- | --- |
| `src/state-store.mjs` | `StateStore` | `ai-state` 状态 Worktree、CAS 抢单/心跳/状态写、共享开关 | 任务状态只能经此写入 |
| `src/daemon.mjs` | `runDaemon` | 调度循环、角色筛选、门禁、PR/合并回收、实时守卫 | 不直接改任务 JSON |
| `src/tasks.mjs` | `prepareTask`、`pathMatchesAllowed`、`findTaskPathConflicts`、`isClaimableByRole` | 任务协议、路径 glob、角色/优先级、风险升级 | 任务字段校验的唯一入口 |
| `src/audit.mjs` | `auditWorktree` | 提交前路径/防作弊/大小写审计 | 不能跳过 |
| `src/live-guard.mjs` | `startLiveGuard` | `fs.watch` 实时越界中止 | 受保护路径优先于白名单 |
| `src/project-control.mjs` | `setProjectEnabled` | `ai-state:.ai-sync/config.json` 项目级共享开关 | 使用 CLI 操作，不手改远端状态 |
| `src/messages.mjs` | `readClarificationMessage` | PRD/契约澄清消息检测与校验 | 消息不进入任务 PR |
| `src/pr-manager.mjs` | `MergeManager` | PR 创建、auto-merge、合并证据回收 | GitHub 不可用时保留 WAITING_MERGE |
| `src/locks.mjs` | `acquireDirLock` | 本机原子目录锁、PID/主机失效恢复 | 构建锁跨项目共享，按机器生效 |

## 2. CLI 与配置
| 路径 | 导出/入口 | 用途 | 使用约束 |
| --- | --- | --- | --- |
| `bin/cli.mjs` | 可执行入口 | 调用 `src/cli.mjs` | package bin 入口 |
| `bin/dsh-worker.mjs` | Worker 包装器 | 读取 web 当前模型/凭据并调用 dsh headless | 默认 Worker；可被 DSH_SWARM_AGENT_CMD 覆盖 |
| `src/gh.mjs` | `ensureGh`、`probeGh` | 检测/下载项目本地 GitHub CLI | init/join 自动调用；可设 GH_BIN/INSTALL_GH |
| `dsh-swarm` | 仓库根启动器 | clone 后直接 `./dsh-swarm join`，无需先全局安装 | 只适用于本工具仓库 |
| `src/cli.mjs` | `main` | 子命令解析、帮助、版本 | 新增命令需同步帮助和测试 |
| `src/config.mjs` | `createConfig`、`loadConfig` | 环境变量、节点本地配置、路径、角色、锁路径 | 配置默认值集中维护 |
| `src/node-config.mjs` | `readNodeConfigFile`、`writeNodeConfigFile`、`readGlobalNodeConfig` | 项目本地 `.dsh-swarm/node.json` 与机器级 `~/.dsh-swarm/identity.json` | 不入 Git，按机器独立 |
| `src/commands/init.mjs` | `initCommand` | 生成项目规范、模板、CI、本地 ai-state | 默认不覆盖已有文件 |
| `src/commands/join.mjs` | `joinCommand` | 写入节点身份并启动 daemon | start 的兼容别名 |
| `src/commands/start.mjs` | `startCommand` | 自动初始化/提交推送/身份准备、daemon 信号处理与启动 | 一个项目/机器一个 daemon |
| `src/bootstrap.mjs` | `prepareProject`、`ensureNodeIdentity` | `start` 的项目就绪检查、初始化文件提交推送、机器级身份记忆 | 仅对未初始化项目自动提交，不覆盖已有项目 |
| `src/commands/status.mjs` | `statusCommand` | 看板、任务/消息/共享开关 | 支持 `--json` |
| `src/commands/validate.mjs` | `validateCommand` | 入池前路径/任务/保留路径校验 | 支持 `--pending` |
| `src/commands/doctor.mjs` | `doctorCommand` | 清理失效锁/残留 Worktree | 默认不破坏活跃 daemon |

## 3. 模板、测试与工具脚本
| 路径 | 用途 | 备注 |
| --- | --- | --- |
| `src/template-files/` | `init` 写入业务项目的模板 | 修改后必须测试 `init` 输出 |
| `test/*.test.mjs` | Node 内置测试 | `pnpm test` 运行 |
| `tests/acceptance/` | 预留验收测试目录 | 若使用需同步扩展根 test 脚本 |
| `scripts/check-syntax.mjs` | 递归 `node --check` | `pnpm run typecheck` |
| `docs/prds/`、`docs/specs/` | 需求 PRD 与技术方案 | 由 PM/Architect 维护 |
| `.ai-sync/` | 仓库规范资产 | `ai-state` 分支另有任务/消息/共享状态 |

## 4. 测试与 Fixtures
| 路径 | 用途 | 备注 |
| --- | --- | --- |
| `test/helpers.mjs` | 临时仓库、bare remote、任务种子 | 不是测试文件本身 |
| `test/*.test.mjs` | 单元与端到端测试 | 当前 64 项 |
| `tests/acceptance/` | 未来需求的验收测试 | 需同步更新 `package.json` 的 test 脚本 |

## 5. 维护规则
1. 新功能先查本表，确认已有实现后才允许新增。
2. 每次需求合并后由 Architect 更新对应行，不写任务运行状态、临时路径或机器相关路径。
3. 修改协议字段时同步更新 `src/tasks.mjs`、相关测试与 `ARCHITECTURE.md`。
4. 本项目是 `dsh-swarm` 工具本身；其他项目不要复制这个仓库来接入协同，应在目标项目运行 `dsh-swarm init`。
