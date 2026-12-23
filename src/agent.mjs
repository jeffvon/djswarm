import {
  AgentError,
  parseCommandLine,
  truncate,
} from './util.mjs';
import { runProcess } from './process.mjs';
import {
  clarificationMessageRepoPath,
  clarificationMessageTemplate,
} from './messages.mjs';
import {
  effectiveRisk,
  taskLabel,
} from './tasks.mjs';

export function buildWorkerPrompt(task) {
  const label = taskLabel(task);
  const role = task.role || 'ANY';
  const messagePath = clarificationMessageRepoPath(task);
  return [
    `你正在独立 Git Worktree 工作区担任 [${role}]，执行 dsh-swarm 子任务 [${label}: ${task.title}]（priority ${task.priority}）。`,
    '',
    '开始前必须阅读：',
    `1. docs/prds/${task.req_id}.md（原始 PRD）`,
    `2. docs/specs/${task.req_id}.md（技术方案，如存在）`,
    '3. AGENTS.md（三角色协同协议）与 ARCHITECTURE.md（工程规范）',
    '4. .ai-sync/REPO_MAP.md（可复用符号地图）',
    '',
    '硬性约束：',
    `- 只允许修改以下路径: ${JSON.stringify(task.locked_paths)}`,
    '- 严禁修改 tests/acceptance/、.ai-sync/ 下的任何文件（下方澄清消息文件是唯一例外）。',
    '- 严禁使用 @ts-ignore、@ts-nocheck、as any 绕过类型检查。',
    '- 禁止执行 git add / commit / push / checkout / reset / rebase，禁止创建分支；编码完成后退出，由 daemon 统一审计、测试并提交。',
    '- 新增文件使用小写 kebab-case 命名；不要把不同仅大小写的文件路径引入仓库。',
    '- 不要使用 shell 重定向、mktemp 或 _tmp_*/*.tmp 临时文件中转写入；直接使用文件写入/编辑工具写到目标路径。',
    '- daemon 会递归监听本工作区：触碰白名单外文件会立即终止本进程并丢弃工作区。',
    '',
    '小步实时纠偏：',
    '- 每修改完 1 个文件，立即运行针对该文件的类型检查或对应单测，实时修复后再继续。',
    '- 不要等到全部代码写完才第一次运行检查。',
    '',
    '如果 PRD 存在歧义、共享契约缺少字段或规则冲突：',
    '- 不要自行猜测；不要私自修改 src/types/contracts/、tests/acceptance/ 或 PRD。',
    `- 只在任务 worktree 写入澄清消息文件 ${messagePath}，内容格式：`,
    clarificationMessageTemplate(task),
    `- 如果同一需求有多个并行任务可能同时澄清，也可改用任务级文件 .ai-sync/messages/${task.req_id}-${task.id}-clarify.json。`,
    '- 写完该消息文件后立即退出，不要继续实现依赖歧义部分的代码。',
    '- daemon 会把消息发布到 ai-state 分支并把任务置为 BLOCKED，由 PM Agent 修订 PRD。',
    '',
    `任务风险等级: ${effectiveRisk(task)}。` + (effectiveRisk(task) === 'HIGH' ? '该任务不会自动合并，PR 需要人工审阅。' : ''),
    '完成后直接退出。',
  ].join('\n');
}

export function buildAgentInvocation(agentCommand, prompt) {
  const tokens = parseCommandLine(agentCommand);
  if (tokens.length === 0) throw new AgentError('DSH_SWARM_AGENT_CMD 为空');
  const command = tokens[0];
  const args = [];
  let replaced = false;
  for (const token of tokens.slice(1)) {
    if (token.includes('{prompt}')) {
      args.push(token.replaceAll('{prompt}', prompt));
      replaced = true;
    } else {
      args.push(token);
    }
  }
  if (!replaced) args.push(prompt);
  return { command, args };
}

export async function runAgent({
  config,
  task,
  worktreePath,
  token,
  signal,
  logger,
}) {
  const prompt = buildWorkerPrompt(task);
  const { command, args } = buildAgentInvocation(config.agentCommand, prompt);
  const env = {
    ...process.env,
    DSH_SWARM_TASK_ID: task.id,
    DSH_SWARM_REQ_ID: task.req_id,
    DSH_SWARM_TASK_LABEL: taskLabel(task),
    DSH_SWARM_TASK_ROLE: task.role || 'ANY',
    DSH_SWARM_TASK_PRIORITY: String(task.priority),
    DSH_SWARM_CLAIM_TOKEN: String(token),
    DSH_SWARM_NODE_ID: config.nodeId,
    DSH_SWARM_NODE_ROLE: config.nodeRole,
    DSH_SWARM_WORKTREE: worktreePath,
  };

  logger?.info(`启动编码智能体 [${taskLabel(task)}]: ${command}`);
  const result = await runProcess(command, args, {
    cwd: worktreePath,
    env,
    stdio: 'pipe',
    tee: true,
    timeoutMs: config.workerTimeoutMs,
    signal,
  });
  if (result.code !== 0) {
    const output = (result.stderr || result.stdout || '').trim();
    const tail = output.length > 2000 ? output.slice(-2000) : output;
    throw new AgentError(
      `编码智能体退出码 ${result.code}${result.signal ? ` (signal ${result.signal})` : ''}: ${truncate(task.title, 120)}${tail ? `\n${tail}` : ''}`,
    );
  }
  logger?.info(`编码智能体结束 [${taskLabel(task)}]`);
}
