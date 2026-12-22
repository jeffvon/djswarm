import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../src/process.mjs';
import {
  baseTask,
  createProject,
  seedRepoFile,
  seedTask,
} from './helpers.mjs';

const CLI = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));

test('status --json exposes role, priority and pending clarification messages', async (t) => {
  const project = await createProject(t);
  await seedTask(project.repo, baseTask({ role: 'LEAD_DEV', priority: 1 }));
  await seedRepoFile(
    project.repo,
    '.ai-sync/messages/feat-demo-clarify.json',
    `${JSON.stringify({
      type: 'clarification-request',
      req_id: 'feat-demo',
      task_id: 't1',
      summary: '需要确认错误提示语',
      questions: ['403 时应该提示什么？'],
      blocking_reason: 'PRD 未定义提示文案',
      evidence: 'PRD 第 3 节',
    }, null, 2)}\n`,
  );

  const result = await runProcess(process.execPath, [CLI, 'status', '--json'], {
    cwd: project.repo,
    env: { ...process.env, DSH_NODE_ROLE: 'LEAD_DEV', DSH_SWARM_GH: '0' },
  });
  assert.equal(result.code, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.node_role, 'LEAD_DEV');
  assert.equal(data.project_enabled, true);
  assert.equal(data.tasks.length, 1);
  assert.equal(data.tasks[0].role, 'LEAD_DEV');
  assert.equal(data.tasks[0].priority, 1);
  assert.equal(data.messages.length, 1);
  assert.equal(data.messages[0].filename, 'feat-demo-clarify.json');
  assert.match(data.messages[0].summary, /错误提示语/);
});


test('status reflects a disabled project switch', async (t) => {
  const project = await createProject(t);
  const disabled = await runProcess(process.execPath, [CLI, 'disable'], {
    cwd: project.repo,
    env: { ...process.env, DSH_SWARM_GH: '0' },
  });
  assert.equal(disabled.code, 0, disabled.stderr);

  const result = await runProcess(process.execPath, [CLI, 'status', '--json'], {
    cwd: project.repo,
    env: { ...process.env, DSH_NODE_ROLE: 'LEAD_DEV', DSH_SWARM_GH: '0' },
  });
  assert.equal(result.code, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.project_enabled, false);
});
