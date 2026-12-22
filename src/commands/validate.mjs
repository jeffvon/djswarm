import fs from 'node:fs';
import path from 'node:path';
import { StateStore } from '../state-store.mjs';
import {
  findTaskPathConflicts,
  pathPatternsOverlap,
  prepareTask,
  taskLabel,
} from '../tasks.mjs';
import { errorMessage, UsageError } from '../util.mjs';
import { git, parseNullSeparated } from '../git.mjs';

const RESERVED_PATHS = ['tests/acceptance', '.ai-sync', '.dsh-swarm', '.git'];

async function changedTaskFilenames({ tasksDir, stateRef }) {
  const gitCheck = await git(['rev-parse', '--is-inside-work-tree'], {
    cwd: tasksDir,
    allowFailure: true,
  });
  if (gitCheck.code !== 0 || gitCheck.stdout.trim() !== 'true') return null;

  const topResult = await git(['rev-parse', '--show-toplevel'], {
    cwd: tasksDir,
    allowFailure: true,
  });
  if (topResult.code !== 0) return null;
  const topLevel = path.resolve(topResult.stdout.trim());
  const relativeTasksDir = path.relative(topLevel, tasksDir);
  if (!relativeTasksDir || relativeTasksDir.startsWith('..') || path.isAbsolute(relativeTasksDir)) {
    return null;
  }
  const taskPath = relativeTasksDir.split(path.sep).join('/');

  let base = null;
  if (stateRef) {
    const mergeBase = await git(['merge-base', 'HEAD', stateRef], {
      cwd: topLevel,
      allowFailure: true,
    });
    if (mergeBase.code === 0) base = mergeBase.stdout.trim();
  }
  if (!base) {
    const head = await git(['rev-parse', '--verify', 'HEAD'], {
      cwd: topLevel,
      allowFailure: true,
    });
    if (head.code !== 0) return null;
    base = head.stdout.trim();
  }

  const changed = await git(
    ['diff', '--name-only', '--no-renames', '-z', base, '--', taskPath],
    { cwd: topLevel, allowFailure: true },
  );
  const untracked = await git(
    ['ls-files', '--others', '-z', '--', taskPath],
    { cwd: topLevel, allowFailure: true },
  );
  if (changed.code !== 0 || untracked.code !== 0) return null;

  return new Set(
    [...parseNullSeparated(changed.stdout), ...parseNullSeparated(untracked.stdout)]
      .filter((file) => file.startsWith(`${taskPath}/`) && file.endsWith('.json'))
      .map((file) => path.posix.basename(file)),
  );
}

async function readPendingTasks(pendingDir, { stateRef } = {}) {
  const root = path.resolve(pendingDir);
  const direct = path.join(root, '.ai-sync', 'tasks');
  const rootIsTasksDir = path.basename(root) === 'tasks';
  const tasksDir = await fs.promises.access(direct).then(() => true, () => false)
    ? direct
    : (rootIsTasksDir ? root : null);
  if (!tasksDir) {
    throw new UsageError(
      `--pending 目录中找不到 .ai-sync/tasks: ${pendingDir}（传入 Architect 的临时 worktree 根目录）`,
    );
  }

  // A real Architect worktree contains a full snapshot of ai-state. Only the
  // task files changed relative to the current ai-state merge base are pending
  // additions; reading the whole snapshot would let stale copies overwrite
  // remote status changes made by other nodes. Resolve symlinks (macOS /var →
  // /private/var) before comparing with git's realpath output.
  const canonicalTasksDir = await fs.promises.realpath(tasksDir).catch(() => tasksDir);
  const changedFilenames = await changedTaskFilenames({
    tasksDir: canonicalTasksDir,
    stateRef,
  });

  const entries = await fs.promises.readdir(canonicalTasksDir);
  const tasks = [];
  const invalid = [];
  for (const filename of entries.filter((name) => name.endsWith('.json')).sort()) {
    if (changedFilenames && !changedFilenames.has(filename)) continue;
    const file = path.join(canonicalTasksDir, filename);
    try {
      const raw = await fs.promises.readFile(file, 'utf8');
      const parsed = JSON.parse(raw);
      tasks.push({ filename, task: prepareTask(parsed), source: 'pending' });
    } catch (error) {
      invalid.push({ filename, error: errorMessage(error), source: 'pending' });
    }
  }
  return { tasks, invalid, tasksDir };
}

export async function validateCommand({
  config,
  logger,
  json = false,
  pending = null,
}) {
  const store = new StateStore({ config, logger });
  const rawRemote = await store.readTasks({ allowStale: true });
  const tasks = [];
  const invalid = [];
  const seen = new Map();

  for (const item of rawRemote) {
    if (item.error) {
      invalid.push({ filename: item.filename, error: item.error, source: 'ai-state' });
      continue;
    }
    let task;
    try {
      task = prepareTask(item.task);
    } catch (error) {
      invalid.push({ filename: item.filename, error: errorMessage(error), source: 'ai-state' });
      continue;
    }
    const key = taskLabel(task);
    if (seen.has(key)) {
      invalid.push({
        filename: item.filename,
        error: `任务 id 重复（已存在文件 ${seen.get(key).filename}）`,
        source: 'ai-state',
      });
      continue;
    }
    const entry = { filename: item.filename, task, source: 'ai-state' };
    seen.set(key, entry);
    tasks.push(entry);
  }

  let pendingDir = null;
  if (pending) {
    const pendingResult = await readPendingTasks(pending, {
      stateRef: `refs/remotes/${config.remote}/${config.stateBranch}`,
    });
    pendingDir = pendingResult.tasksDir;
    invalid.push(...pendingResult.invalid);
    for (const entry of pendingResult.tasks) {
      const key = taskLabel(entry.task);
      const existing = seen.get(key);
      if (existing) {
        const index = tasks.indexOf(existing);
        if (index !== -1) tasks[index] = entry;
        seen.set(key, entry);
      } else {
        seen.set(key, entry);
        tasks.push(entry);
      }
    }
  }

  const reservedErrors = [];
  for (const entry of tasks) {
    for (const pattern of entry.task.locked_paths) {
      for (const reserved of RESERVED_PATHS) {
        if (pathPatternsOverlap(pattern, reserved)) {
          reservedErrors.push(
            `任务 [${taskLabel(entry.task)}] 的 locked_paths "${pattern}" 覆盖了保留路径 "${reserved}"`,
          );
        }
      }
    }
  }

  const active = tasks.filter((entry) => !['DONE', 'CANCELLED'].includes(entry.task.status));
  const conflicts = findTaskPathConflicts(active.map((entry) => entry.task));

  const ok = conflicts.length === 0 && invalid.length === 0 && reservedErrors.length === 0;
  const result = {
    ok,
    checked_tasks: tasks.length,
    active_tasks: active.length,
    pending_dir: pendingDir,
    conflicts,
    invalid,
    invalid_paths: reservedErrors,
  };

  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return result;
  }

  if (invalid.length > 0) {
    logger.error('❌ 任务文件校验失败:');
    for (const item of invalid) {
      logger.error(`  - [${item.source}] ${item.filename}: ${item.error}`);
    }
  }
  if (reservedErrors.length > 0) {
    logger.error('❌ locked_paths 覆盖了受保护路径:');
    for (const message of reservedErrors) logger.error(`  - ${message}`);
  }
  if (conflicts.length > 0) {
    logger.error('❌ 静态路径冲突校验失败！请调整任务 locked_paths 边界或拆分任务：');
    for (const conflict of conflicts) logger.error(`  - ${conflict.message}`);
    logger.error('  说明: depends_on 不会豁免 validate 的路径重叠检查。');
  }
  if (!ok) {
    logger.error('校验未通过，任务池不能安全入池。');
    return result;
  }

  logger.info(
    `✅ 静态路径校验通过！共检查 ${tasks.length} 个任务（活跃 ${active.length} 个）` +
      (pendingDir ? `，含 pending: ${pendingDir}` : '') +
      '，无路径重叠。',
  );
  return result;
}
