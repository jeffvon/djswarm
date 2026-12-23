# PRD：双机协同链路冒烟

- **需求 ID**：`feat-collab-smoke`
- **关联文档**：`docs/specs/feat-collab-smoke.md`
- **契约**：无（本需求只新增两份验证文档）

## 1. 业务目标与范围边界

- **目标**：在真实双机环境中验证 dsh-swarm 的角色任务领取、Worker 调用 dsh 当前模型、本地门禁、分支推送、PR/CI 与自动合并回收。
- **不做什么（防 AI 加戏）**：
  - 不修改任何源码、脚本、依赖、测试或 CI 配置；
  - 不新增 API、数据结构或契约文件；
  - 不创建或修改 PRD、技术方案、任务文件；
  - 不手工创建、合并或关闭 PR，合并由 dsh-swarm/GitHub 自动完成。

## 2. 数据结构与接口约定

本需求没有 API 或程序数据结构，只有两份固定内容的 Markdown 文档：

- `docs/validation/mac-01.md`
- `docs/validation/mac-02.md`

两份文档必须使用 UTF-8，并且除下面规定的内容外不得添加其他文件或章节。

## 3. 核心业务规则（EARS 句式）

1. **Mac-01 正常场景**：当 `LEAD_DEV` 任务 `t1` 被 Mac-01 领取并执行时，系统必须只创建 `docs/validation/mac-01.md`，内容为：

   ```markdown
   # Mac-01 协同验证

   - 节点: mac-01
   - 角色: LEAD_DEV
   - 验证: dsh-swarm Worker 已通过当前 dsh 模型完成本任务。
   ```

2. **Mac-02 正常场景**：当 `SUPPORT_DEV` 任务 `t2` 被 Mac-02 领取并执行时，系统必须只创建 `docs/validation/mac-02.md`，内容为：

   ```markdown
   # Mac-02 协同验证

   - 节点: mac-02
   - 角色: SUPPORT_DEV
   - 验证: dsh-swarm Worker 已通过当前 dsh 模型完成本任务。
   ```

3. **任务隔离**：两个任务的 `locked_paths` 绝对互斥；任一任务不得修改另一任务的验证文件或任何其他文件。

4. **合并回收**：当两个任务分别推送分支、创建 PR 且 CI 通过后，系统必须自动合并并把任务回收为 `DONE`。

## 4. 验收标准

- [ ] AC-1：`docs/validation/mac-01.md` 存在，内容与 PRD 第 3 节完全一致。
- [ ] AC-2：`docs/validation/mac-02.md` 存在，内容与 PRD 第 3 节完全一致。
- [ ] AC-3：`typecheck`、`build` 与 `test` 全部通过，且 main 分支保护要求的 `quality-gate` CI 通过。
- [ ] AC-4：两个任务通过自动合并回收为 `DONE`。

本需求是协同链路冒烟测试，不新增自动化验收测试文件；文件内容和 CI 门禁作为验收依据。

## 5. 非目标 / 约束

- 本期明确不做：业务功能、性能优化、重构、依赖升级。
- 需要兼容的历史行为：不改变现有初始化、调度和门禁协议。
- 数据迁移、权限或支付相关风险：无。

## 6. 角色分工建议（Architect 填写）

- **LEAD_DEV / P1**：`t1`，只创建 `docs/validation/mac-01.md`。
- **SUPPORT_DEV / P2**：`t2`，只创建 `docs/validation/mac-02.md`。
- **需要跨角色兜底吗**：默认不需要；若某台机器不在线，等待在线节点即可。
