import { StateStore } from '../state-store.mjs';
import {
  ACTIVE_STATUSES,
  STATUSES,
  STATUS_ICONS,
  compareTaskPriority,
  effectiveRisk,
  isLeaseExpired,
  prepareTask,
  taskLabel,
} from '../tasks.mjs';
import { errorMessage, truncate } from '../util.mjs';

function remaining(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes}m${String(seconds).padStart(2, '0')}s` : `${seconds}s`;
}

export async function statusCommand({ config, logger, json = false }) {
  const store = new StateStore({ config, logger });
  const projectState = await store.readProjectState({ allowStale: true });
  const raw = projectState.tasks;
  const projectControl = projectState.settings;
  const rawMessages = await store.readMessages({ allowStale: true });
  const now = Date.now();
  const tasks = raw.map((item) => {
    if (item.error) return { ...item, task: null, invalid: true };
    try {
      return { filename: item.filename, task: prepareTask(item.task), invalid: false };
    } catch (error) {
      return { filename: item.filename, task: null, error: errorMessage(error), invalid: true };
    }
  });
  tasks.sort((a, b) => {
    if (a.invalid || b.invalid) return a.invalid === b.invalid ? 0 : (a.invalid ? 1 : -1);
    return compareTaskPriority(a.task, b.task);
  });
  const messages = rawMessages.map((item) => ({
    filename: item.filename,
    path: item.path,
    message: item.message,
    error: item.error,
    summary: item.message
      ? truncate(item.message.summary || item.message.blocking_reason || '未提供摘要', 300)
      : null,
  }));

  if (json) {
    const output = {
      generated_at: new Date(now).toISOString(),
      node_id: config.nodeId,
      node_role: config.nodeRole,
      repo: config.repoRoot,
      state_branch: `${config.remote}/${config.stateBranch}`,
      project_enabled: projectControl.enabled,
      project_control_path: projectControl.path,
      project_control_error: null,
      tasks: tasks.map((item) => (
        item.task
          ? { filename: item.filename, ...item.task, effective_risk: effectiveRisk(item.task) }
          : { filename: item.filename, invalid: true, error: item.error }
      )),
      messages,
    };
    console.log(JSON.stringify(output, null, 2));
    return tasks;
  }

  console.log('\n📊 dsh-swarm 三角色多机协同集群任务看板');
  console.log(`节点: ${config.nodeId} | 角色: ${config.nodeRole} | 状态分支: ${config.remote}/${config.stateBranch} | 槽位: ${config.maxSlots} | 项目协同: ${projectControl.enabled ? '启用' : '禁用'} (${projectControl.path})`);
  console.log('='.repeat(96));

  const printMessages = () => {
    if (messages.length === 0) return;
    console.log(`💬 待 PM 澄清消息: ${messages.length} 条（.ai-sync/messages/，ai-state 分支）`);
    for (const item of messages) {
      console.log(`   - ${item.filename}${item.summary ? `: ${item.summary}` : ''}${item.error ? ` [解析失败: ${item.error}]` : ''}`);
    }
    if (!messages.some((item) => item.message)) {
      console.log('   ⚠️ 未发现已发布到 ai-state 分支的澄清消息内容。');
    }
  };

  if (tasks.length === 0) {
    console.log('📭 当前暂无任务记录。');
    console.log('='.repeat(96));
    printMessages();
    return tasks;
  }

  for (const item of tasks) {
    if (item.invalid) {
      console.log(`❓ [INVALID      ] ${item.filename} | 无法解析: ${item.error}`);
      continue;
    }
    const task = item.task;
    const icon = STATUS_ICONS[task.status] || '❓';
    const owner = String(task.owner || '-').padEnd(12);
    const risk = effectiveRisk(task);
    const retry = task.retry_count ? ` retry=${task.retry_count}` : '';
    const role = String(task.role || 'ANY').padEnd(11);
    console.log(
      `${icon} [${String(task.status).padEnd(13)}] P${String(task.priority).padEnd(2)} | ${role} | ${taskLabel(task)} | 节点: ${owner} | 风险: ${risk}${retry} | ${task.title}`,
    );
    if (ACTIVE_STATUSES.has(task.status) && isLeaseExpired(task, now)) {
      console.log('   └─ ⌛ 租约已过期，可被其他节点接管');
    } else if (ACTIVE_STATUSES.has(task.status) && task.lease_expires_at) {
      console.log(`   └─ ⏱ 租约剩余 ${remaining(task.lease_expires_at - now)}`);
    }
    if (task.branch) console.log(`   └─ 🌿 分支: ${task.branch}`);
    if (task.pr_url) console.log(`   └─ 📬 PR: ${task.pr_url}`);
    if (task.status === 'WAITING_MERGE' && task.commit_sha) {
      console.log(`   └─ 🔖 待合并提交: ${task.commit_sha.slice(0, 12)}`);
    }
    if (task.status === 'DONE' && task.merged_at) {
      console.log(`   └─ ✅ 合并时间: ${new Date(task.merged_at).toLocaleString('zh-CN', { hour12: false })}`);
    }
    if (task.failover) {
      console.log(`   └─ 🔁 跨角色兜底接管: ${task.failover_from || 'ANY'} → ${task.claimer_role || config.nodeRole}`);
    }
    if (task.status === 'BLOCKED' || task.status === 'TODO') {
      if (task.blocked_reason) console.log(`   └─ 🛑 熔断类型: ${task.blocked_reason}`);
      if (task.last_error) console.log(`   └─ 🛑 ${task.last_error}`);
      const clarificationMessage = task.clarification_message || task.contract_message;
      if (clarificationMessage) console.log(`   └─ ✉️ 澄清消息: ${clarificationMessage}`);
    }
  }

  console.log('='.repeat(96));
  const counts = Object.fromEntries(STATUSES.map((status) => [status, 0]));
  let invalid = 0;
  let expiredActive = 0;
  for (const item of tasks) {
    if (item.invalid) {
      invalid += 1;
      continue;
    }
    counts[item.task.status] += 1;
    if (ACTIVE_STATUSES.has(item.task.status) && isLeaseExpired(item.task, now)) expiredActive += 1;
  }
  console.log(
    `合计: ${tasks.length} | ` +
      STATUSES.map((status) => `${STATUS_ICONS[status]} ${status} ${counts[status]}`).join(' | '),
  );
  if (invalid || expiredActive) {
    console.log(`⚠️ 非法任务文件: ${invalid} | 租约过期的活跃任务: ${expiredActive}`);
  }
  printMessages();
  console.log('');

  return tasks;
}
