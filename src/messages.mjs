import fs from 'node:fs';
import path from 'node:path';
import { AgentError, normalizePosixPath, truncate } from './util.mjs';
import { git } from './git.mjs';
import { taskKey } from './tasks.mjs';

/**
 * PRD v2.1.0 uses one clarification file per requirement. A task-scoped
 * variant is accepted as well so parallel tasks of the same requirement do not
 * overwrite each other. The v1 `<req>-<task>.json` name keeps old workers
 * compatible.
 */
export function clarificationMessageRepoPaths(task) {
  return [
    `.ai-sync/messages/${task.req_id}-clarify.json`,
    `.ai-sync/messages/${task.req_id}-${task.id}-clarify.json`,
    `.ai-sync/messages/${task.req_id}-${task.id}.json`,
  ];
}

export function clarificationMessageRepoPath(task) {
  return clarificationMessageRepoPaths(task)[0];
}

export function contractMessageRepoPath(task) {
  return clarificationMessageRepoPath(task);
}

export function isClarificationMessagePathForTask(filePath, task) {
  const normalized = normalizePosixPath(filePath).replace(/^\.\//, '');
  return clarificationMessageRepoPaths(task).includes(normalized);
}

export function clarificationMessageTemplate(task) {
  return JSON.stringify(
    {
      type: 'clarification-request',
      req_id: task.req_id,
      task_id: task.id,
      summary: '一句话说明需要 PM 澄清的需求点',
      questions: ['需要 PM 明确回答的问题'],
      blocking_reason: '为什么该歧义会阻断当前实现',
      evidence: '相关 PRD 段落、契约、Fixtures 或错误信息',
    },
    null,
    2,
  );
}

export function contractMessageTemplate(task) {
  return clarificationMessageTemplate(task);
}

async function fileAtBase({ worktreePath, baseSha, repoPath }) {
  if (!baseSha) return null;
  const result = await git(['show', `${baseSha}:${repoPath}`], {
    cwd: worktreePath,
    allowFailure: true,
  });
  if (result.code !== 0) return null;
  return result.stdout;
}

async function readChangedMessage({ worktreePath, baseSha, task, repoPath }) {
  const absolute = path.join(worktreePath, repoPath);
  let stat;
  try {
    stat = await fs.promises.stat(absolute);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (stat.size > 128 * 1024) {
    throw new AgentError(`澄清消息过大 (>128KB): ${repoPath}`);
  }
  const raw = await fs.promises.readFile(absolute, 'utf8');

  // Compare with the base commit explicitly. This also catches the message
  // when a project's .gitignore ignores .ai-sync/, in which case
  // `git ls-files --others --exclude-standard` would not list it.
  if (baseSha) {
    const original = await fileAtBase({ worktreePath, baseSha, repoPath });
    if (original !== null && original === raw) return null;
  }

  let message;
  try {
    message = JSON.parse(raw);
  } catch (error) {
    throw new AgentError(`澄清消息不是合法 JSON: ${repoPath}`);
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw new AgentError('澄清消息必须是 JSON 对象');
  }
  if (message.req_id !== undefined && message.req_id !== task.req_id) {
    throw new AgentError(`澄清消息 req_id 不匹配: ${message.req_id}`);
  }
  if (message.task_id !== undefined && message.task_id !== task.id) {
    throw new AgentError(`澄清消息 task_id 不匹配: ${message.task_id}`);
  }
  if (message.summary !== undefined && typeof message.summary !== 'string') {
    throw new AgentError('澄清消息 summary 必须是字符串');
  }
  if (message.questions !== undefined && !Array.isArray(message.questions)) {
    throw new AgentError('澄清消息 questions 必须是字符串数组');
  }
  if (message.questions !== undefined && message.questions.some((item) => typeof item !== 'string')) {
    throw new AgentError('澄清消息 questions 必须是字符串数组');
  }
  return {
    repoPath,
    raw,
    message,
    summary: truncate(message.summary || 'Worker 请求澄清需求', 300),
    label: taskKey(task),
  };
}

/**
 * Detect the first permitted clarification message for this task. The message
 * is never merged into main: the daemon publishes it to ai-state and blocks
 * the task until the PM revises the PRD or the Architect updates the task.
 */
export async function readClarificationMessage({ worktreePath, baseSha, task }) {
  for (const repoPath of clarificationMessageRepoPaths(task)) {
    const found = await readChangedMessage({ worktreePath, baseSha, task, repoPath });
    if (found) return found;
  }
  return null;
}

export async function readContractMessage({ worktreePath, baseSha, task }) {
  return readClarificationMessage({ worktreePath, baseSha, task });
}
