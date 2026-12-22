import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { validateCommand } from '../src/commands/validate.mjs';
import { baseTask, createProject, gitRun, seedTask } from './helpers.mjs';

async function writePending(project, task) {
  const tasksDir = path.join(project.root, `pending-${task.id}`, '.ai-sync', 'tasks');
  await fs.mkdir(tasksDir, { recursive: true });
  const filename = `${task.req_id}-${task.id}.json`;
  await fs.writeFile(path.join(tasksDir, filename), `${JSON.stringify(task, null, 2)}\n`, 'utf8');
  return path.dirname(path.dirname(tasksDir));
}

test('validate passes when active locked_paths do not overlap', async (t) => {
  const project = await createProject(t);
  await seedTask(project.repo, baseTask({ id: 't1', role: 'LEAD_DEV', priority: 1 }));
  const pendingDir = await writePending(project, baseTask({
    id: 't2',
    role: 'SUPPORT_DEV',
    priority: 2,
    locked_paths: ['src/other/**'],
  }));

  const result = await validateCommand({
    config: project.config,
    logger: project.logger,
    pending: pendingDir,
  });
  assert.equal(result.ok, true);
  assert.equal(result.checked_tasks, 2);
  assert.equal(result.conflicts.length, 0);
});

test('validate detects overlap between ai-state tasks and pending tasks', async (t) => {
  const project = await createProject(t);
  await seedTask(project.repo, baseTask({
    id: 't1',
    role: 'LEAD_DEV',
    priority: 1,
    locked_paths: ['src/feature/**'],
  }));
  const pendingDir = await writePending(project, baseTask({
    id: 't2',
    role: 'SUPPORT_DEV',
    priority: 2,
    locked_paths: ['src/feature/foo.ts'],
  }));

  const result = await validateCommand({
    config: project.config,
    logger: project.logger,
    pending: pendingDir,
  });
  assert.equal(result.ok, false);
  assert.equal(result.conflicts.length, 1);
  assert.match(result.conflicts[0].message, /路径重叠冲突/);
});

test('validate ignores terminal DONE and CANCELLED tasks', async (t) => {
  const project = await createProject(t);
  await seedTask(project.repo, baseTask({
    id: 't1',
    status: 'DONE',
    locked_paths: ['src/feature/**'],
  }));
  await seedTask(project.repo, baseTask({
    id: 't2',
    status: 'CANCELLED',
    locked_paths: ['src/feature/a.ts'],
  }));
  const result = await validateCommand({
    config: project.config,
    logger: project.logger,
  });
  assert.equal(result.ok, true);
  assert.equal(result.active_tasks, 0);
});

test('validate rejects reserved paths, invalid tasks and duplicate ids', async (t) => {
  const project = await createProject(t);
  const reservedDir = await writePending(project, baseTask({
    id: 't1',
    locked_paths: ['**'],
  }));
  const reserved = await validateCommand({
    config: project.config,
    logger: project.logger,
    pending: reservedDir,
  });
  assert.equal(reserved.ok, false);
  assert.ok(reserved.invalid_paths.some((message) => message.includes('保留路径')));

  const invalidDir = path.join(project.root, 'invalid-pending', '.ai-sync', 'tasks');
  await fs.mkdir(invalidDir, { recursive: true });
  await fs.writeFile(path.join(invalidDir, 'bad.json'), '{"req_id":"feat-x"}', 'utf8');
  const invalid = await validateCommand({
    config: project.config,
    logger: project.logger,
    pending: path.dirname(path.dirname(invalidDir)),
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.invalid.length, 1);

  await seedTask(project.repo, baseTask({ id: 'dup', locked_paths: ['src/a/**'] }), {
    filename: 'feat-demo-dup-a.json',
  });
  await seedTask(project.repo, baseTask({ id: 'dup', locked_paths: ['src/b/**'] }), {
    filename: 'feat-demo-dup-b.json',
  });
  const duplicate = await validateCommand({
    config: project.config,
    logger: project.logger,
  });
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.invalid.some((item) => /重复/.test(item.error)));
});


test('pending worktree only contributes task files changed relative to ai-state', async (t) => {
  const project = await createProject(t);
  const staleFilename = await seedTask(project.repo, baseTask({
    id: 't1',
    locked_paths: ['src/a/**'],
  }));

  // Simulate an Architect worktree opened before another node finished t1.
  const pendingDir = path.join(project.root, 'architect-pending');
  await gitRun(project.repo, ['fetch', '-q', 'origin', 'ai-state']);
  await gitRun(project.repo, ['worktree', 'add', '-q', '--detach', pendingDir, 'origin/ai-state']);

  // Remote t1 becomes DONE after the pending snapshot was taken.
  await seedTask(project.repo, baseTask({
    id: 't1',
    status: 'DONE',
    locked_paths: ['src/a/**'],
  }), { filename: staleFilename });

  // The pending worktree still has t1 as TODO, but the only actual pending
  // addition is t2; t1's stale copy must not override remote DONE.
  await fs.writeFile(
    path.join(pendingDir, '.ai-sync', 'tasks', 'feat-demo-t2.json'),
    `${JSON.stringify(baseTask({
      id: 't2',
      status: 'TODO',
      locked_paths: ['src/a/new.ts'],
    }), null, 2)}\n`,
    'utf8',
  );

  const result = await validateCommand({
    config: project.config,
    logger: project.logger,
    pending: pendingDir,
  });
  assert.equal(result.ok, true);
  assert.equal(result.checked_tasks, 2);
  assert.equal(result.conflicts.length, 0);
});
