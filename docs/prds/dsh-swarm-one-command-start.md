# 一键协同启动（dsh-swarm v2.8.0）

## 背景

原流程需要在每台机器、每个新项目重复执行 `init`、手工提交/推送、`join`、设置角色和 `start`，步骤过多，且新手容易在远端权限、节点身份和初始化文件提交上卡住。

## 目标

在业务项目根目录克隆 `djSwarm/` 后，只执行一次：

```bash
./djSwarm/dsh-swarm start
```

即可完成新项目接入并开始协同。

## 行为

1. 若项目未初始化，自动执行 `init`：写入模板、CI、文档和本地 `ai-state` 分支。
2. 自动提交初始化文件到 `main`，并推送 `main`、`ai-state` 到 `origin`。
3. 为本项目写入 `.dsh-swarm/node.json`，并保存机器级身份 `~/.dsh-swarm/identity.json`。
4. 启动 daemon。
5. 机器级身份无需在后续项目重复填写；`--node-id/--role/--slots` 只在首次指定。
6. 已初始化的项目执行 `start` 时只启动/续跑，不自动提交已有项目文件。
7. `init` 生成的工作流自动适配 `package.json` 的 `packageManager`，避免 pnpm 版本冲突。

## 非目标

- 不自动创建 GitHub 仓库；
- 不自动修改 GitHub 分支保护；
- 不自动创建 PM Agent 预设（该预设为 dsh web 全局配置）。

## 验收

- 全新克隆项目执行 `start --once` 后，模板、`main` 推送、`ai-state` 推送、本地节点身份和机器级身份均存在；
- 第二个新项目执行裸 `start --once` 后复用机器级节点身份；
- 不破坏原有 `join`、`init`、`start` 行为；
- 门禁测试全部通过。
