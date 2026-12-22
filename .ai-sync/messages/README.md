# .ai-sync/messages

这里保存开发 Worker 对 **PRD 或共享契约的需求澄清请求**。消息被 daemon 发布到 `ai-state` 分支后，对应任务会进入 `BLOCKED`，等待 PM Agent 修订 PRD，或等待 Architect 更新契约/重置任务。

## 允许的文件路径

- 主路径（符合 v2.1.0 协议）：`.ai-sync/messages/<req_id>-clarify.json`
- 同一需求多个并行任务同时澄清时：`.ai-sync/messages/<req_id>-<task_id>-clarify.json`
- v1 兼容：`.ai-sync/messages/<req_id>-<task_id>.json`

Worker 只能在本任务 Worktree 中写上述文件；其他 `.ai-sync/` 路径会被实时越界监听或最终审计拦截。消息文件不会进入任务 PR，daemon 会把它发布到 `ai-state` 分支。

## 推荐内容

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

## 处理流程

1. Worker 写入消息后立即退出，不要继续实现依赖歧义部分的代码。
2. daemon 将消息发布到 `ai-state/.ai-sync/messages/`，任务转 `BLOCKED`（`CLARIFICATION_REQUESTED`），任务分支不合并。
3. PM Agent 查看消息（`dsh-swarm status --json` 的 `messages` 字段，或从 `ai-state` 分支读取），修订 `main` 上的 PRD。
4. Architect 更新受影响契约/验收测试后，把任务状态从 `BLOCKED` 重置为 `TODO`，并清空 `clarification_message`、`contract_message`、`blocked_reason`、`owner`、`lease_expires_at`、`last_error`、`retry_count`、`pr_branch`、`branch`。

不要把消息文件提交到 `main`；它是开发集群与 PM 之间的临时协作记录，由 `ai-state` 保存。
