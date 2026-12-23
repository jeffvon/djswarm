# 技术方案：feat-collab-smoke

## 实现范围

两个独立文档任务，不涉及代码、测试、依赖、CI 或协议变更：

| 任务 | 角色 | 路径 | 内容 |
| --- | --- | --- | --- |
| `t1` | `LEAD_DEV` | `docs/validation/mac-01.md` | PRD 第 3 节 Mac-01 文档 |
| `t2` | `SUPPORT_DEV` | `docs/validation/mac-02.md` | PRD 第 3 节 Mac-02 文档 |

## 执行约定

- 每个 Worker 只创建自己 `locked_paths` 中的文件。
- 两个任务没有依赖关系，可以并行领取。
- 文档内容必须与 PRD 完全一致；不要添加时间戳或额外说明。
- 不新增验收测试文件；以 GitHub 上的文件内容、CI `quality-gate` 结果和自动合并回收为验收依据。

## 门禁

- `pnpm run typecheck`
- `pnpm run build`
- `pnpm run test`

## 合并与回收

LOW 风险任务通过 `gh pr merge --auto --squash` 请求自动合并；主分支要求 `quality-gate` 检查通过。合并完成后由 daemon 对账为 `DONE`。
