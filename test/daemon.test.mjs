import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { StateStore } from '../src/state-store.mjs';
import { runDaemon } from '../src/daemon.mjs';
import {
  baseTask,
  createProject,
  readRemoteFile,
  seedTask,
  squashMergeBranch,
} from './helpers.mjs';

const WORKER_WRITE = `
import fs from 'node:fs';
fs.mkdirSync('src/feature', { recursive: true });
fs.writeFileSync('src/feature/hello.ts', 'export const hello = 1;\\n');
`;

test('start --once claims, audits, gates, rebases, pushes and reconciles DONE after merge', async (t) => {
  const project = await createProject(t, { workerCommand: WORKER_WRITE });
  const { config, repo } = project;
  await seedTask(repo, baseTask());

  await runDaemon({ config, logger: project.logger, once: true });

  const store = await new StateStore({ config, logger: project.logger }).init({ allowStale: true });
  let tasks = await store.readTasks();
  let task = tasks.find((item) => item.task.id === 't1').task;
  assert.equal(task.status, 'WAITING_MERGE');
  assert.equal(task.claim_token, 1);
  assert.equal(task.owner, 'test-node');
  assert.equal(task.branch, 'auto/feat-demo-t1-t1');
  assert.ok(task.commit_sha);
  assert.equal(task.lease_expires_at, null);

  const worktreeEntries = await fs.readdir(config.worktreeDir).catch(() => []);
  assert.deepEqual(worktreeEntries, []);
  const branchFile = await readRemoteFile(repo, task.branch, 'src/feature/hello.ts');
  assert.match(branchFile, /export const hello = 1/);

  await squashMergeBranch(
    repo,
    task.branch,
    '[dsh-swarm] feat-demo/t1: add feature',
  );

  await runDaemon({ config, logger: project.logger, once: true });
  tasks = await store.readTasks();
  task = tasks.find((item) => item.task.id === 't1').task;
  assert.equal(task.status, 'DONE');
  assert.ok(task.merged_at);
});

test('repeated worker failures transition to BLOCKED after the retry fuse', async (t) => {
  const project = await createProject(t, {
    workerCommand: 'console.error("worker boom"); process.exit(1);\n',
    configOverrides: { maxRetries: 3 },
  });
  const { config, repo } = project;
  await seedTask(repo, baseTask({ id: 't1' }));

  const store = await new StateStore({ config, logger: project.logger }).init({ allowStale: true });
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await runDaemon({ config, logger: project.logger, once: true });
    const tasks = await store.readTasks();
    const task = tasks.find((item) => item.task.id === 't1').task;
    assert.match(task.last_error, /worker boom/);
    if (attempt < 3) {
      assert.equal(task.status, 'TODO');
      assert.equal(task.retry_count, attempt);
      assert.equal(task.owner, null);
    } else {
      assert.equal(task.status, 'BLOCKED');
      assert.equal(task.retry_count, 3);
      assert.equal(task.blocked_reason, 'RETRY_LIMIT');
    }
  }
});

test('contract-change message blocks the task and is published to ai-state', async (t) => {
  const messagePath = '.ai-sync/messages/feat-demo-clarify.json';
  const worker = `
import fs from 'node:fs';
fs.mkdirSync('.ai-sync/messages', { recursive: true });
fs.writeFileSync(${JSON.stringify(messagePath)}, JSON.stringify({
  type: 'contract-change-request',
  req_id: 'feat-demo',
  task_id: 't1',
  summary: 'missing field',
  blocking_reason: 'cannot implement'
}, null, 2));
`;
  const project = await createProject(t, { workerCommand: worker });
  const { config, repo } = project;
  await seedTask(repo, baseTask());

  await runDaemon({ config, logger: project.logger, once: true });
  const store = await new StateStore({ config, logger: project.logger }).init({ allowStale: true });
  const task = (await store.readTasks()).find((item) => item.task.id === 't1').task;
  assert.equal(task.status, 'BLOCKED');
  assert.equal(task.blocked_reason, 'CLARIFICATION_REQUESTED');
  assert.equal(task.clarification_message, messagePath);
  assert.equal(task.contract_message, messagePath);
  assert.match(task.last_error, /missing field/);

  const published = await readRemoteFile(repo, 'ai-state', messagePath);
  assert.match(published, /missing field/);
  assert.match(published, /feat-demo\/t1/);
});


test('live guard kills an out-of-scope worker and blocks immediately', async (t) => {
  const worker = `
import fs from 'node:fs';
fs.mkdirSync('src/feature', { recursive: true });
fs.writeFileSync('src/feature/ok.ts', 'export const ok = 1;\\n');
fs.writeFileSync('src/other.ts', 'export const bad = 1;\\n');
setTimeout(() => {}, 30000);
`;
  const project = await createProject(t, {
    workerCommand: worker,
    configOverrides: { workerTimeoutMs: 3000, liveGuard: true },
  });
  const { config, repo } = project;
  await seedTask(repo, baseTask({ locked_paths: ['src/feature/**'] }));

  const startedAt = Date.now();
  await runDaemon({ config, logger: project.logger, once: true });
  const elapsed = Date.now() - startedAt;

  const store = await new StateStore({ config, logger: project.logger }).init({ allowStale: true });
  const task = (await store.readTasks()).find((item) => item.task.id === 't1').task;
  assert.equal(task.status, 'BLOCKED');
  assert.equal(task.blocked_reason, 'LIVE_GUARD_VIOLATION');
  assert.match(task.last_error, /实时越界拦截|未授权路径/);
  assert.ok(elapsed < 2500, `live guard should stop the worker quickly, took ${elapsed}ms`);

  const worktreeEntries = await fs.readdir(config.worktreeDir).catch(() => []);
  assert.deepEqual(worktreeEntries, []);
});


test('live guard allows dsh atomic-write staging for an allowed exact file', async (t) => {
  const worker = `
import fs from 'node:fs';
const dir = 'docs/validation';
const temp = dir + '/.mac-01.md.12345.11111111-2222-3333-4444-555555555555.tmpdir';
fs.mkdirSync(temp, { recursive: true });
fs.writeFileSync(temp + '/mac-01.md.tmp', '# Mac-01\\n');
fs.renameSync(temp + '/mac-01.md.tmp', dir + '/mac-01.md');
fs.rmdirSync(temp);
`;
  const project = await createProject(t, {
    workerCommand: worker,
    configOverrides: { workerTimeoutMs: 5000, liveGuard: true },
  });
  const { config, repo } = project;
  await seedTask(repo, baseTask({ locked_paths: ['docs/validation/mac-01.md'] }));

  await runDaemon({ config, logger: project.logger, once: true });
  const store = await new StateStore({ config, logger: project.logger }).init({ allowStale: true });
  const task = (await store.readTasks()).find((item) => item.task.id === 't1').task;
  assert.equal(task.status, 'WAITING_MERGE');
  assert.equal(task.blocked_reason, null);
});

test('live guard tolerates worktree-named scratch files', async (t) => {
  const worker = `
import fs from 'node:fs';
import path from 'node:path';
const scratch = path.basename(process.cwd());
fs.mkdirSync('docs/validation', { recursive: true });
fs.writeFileSync(scratch, 'scratch\\n');
fs.writeFileSync('docs/validation/worktree-scratch.md', '# ok\\n');
fs.unlinkSync(scratch);
`;
  const project = await createProject(t, {
    workerCommand: worker,
    configOverrides: { workerTimeoutMs: 5000, liveGuard: true },
  });
  const { config, repo } = project;
  await seedTask(repo, baseTask({ locked_paths: ['docs/validation/worktree-scratch.md'] }));

  await runDaemon({ config, logger: project.logger, once: true });
  const store = await new StateStore({ config, logger: project.logger }).init({ allowStale: true });
  const task = (await store.readTasks()).find((item) => item.task.id === 't1').task;
  assert.equal(task.status, 'WAITING_MERGE');
  assert.equal(task.blocked_reason, null);
});

test('live guard tolerates target-bound pnpm-style temp files', async (t) => {
  const worker = `
import fs from 'node:fs';
fs.writeFileSync('.pnpm-lock.yaml.1234.0.tmp', 'lockfileVersion: 9\\n');
fs.renameSync('.pnpm-lock.yaml.1234.0.tmp', 'pnpm-lock.yaml');
`;
  const project = await createProject(t, {
    workerCommand: worker,
    configOverrides: { workerTimeoutMs: 5000, liveGuard: true },
  });
  const { config, repo } = project;
  await seedTask(repo, baseTask({ locked_paths: ['pnpm-lock.yaml'] }));

  await runDaemon({ config, logger: project.logger, once: true });
  const store = await new StateStore({ config, logger: project.logger }).init({ allowStale: true });
  const task = (await store.readTasks()).find((item) => item.task.id === 't1').task;
  assert.equal(task.status, 'WAITING_MERGE');
  assert.equal(task.blocked_reason, null);
});

test('daemon pre-creates parent directories for exact file targets', async (t) => {
  const worker = `
import fs from 'node:fs';
fs.writeFileSync('docs/validation/new/nested.md', '# nested\\n');
`;
  const project = await createProject(t, {
    workerCommand: worker,
    configOverrides: { workerTimeoutMs: 5000, liveGuard: true },
  });
  const { config, repo } = project;
  await seedTask(repo, baseTask({ locked_paths: ['docs/validation/new/nested.md'] }));

  await runDaemon({ config, logger: project.logger, once: true });
  const store = await new StateStore({ config, logger: project.logger }).init({ allowStale: true });
  const task = (await store.readTasks()).find((item) => item.task.id === 't1').task;
  assert.equal(task.status, 'WAITING_MERGE');
  assert.equal(task.blocked_reason, null);
});

test('live guard tolerates root _tmp_ staging before rename', async (t) => {
  const worker = `
import fs from 'node:fs';
fs.mkdirSync('docs/validation', { recursive: true });
fs.writeFileSync('_tmp_11806_22375a88', '# Mac-02\\n');
fs.renameSync('_tmp_11806_22375a88', 'docs/validation/mac-02.md');
fs.writeFileSync('.tmpScU6VV', 'probe');
fs.unlinkSync('.tmpScU6VV');
`;
  const project = await createProject(t, {
    workerCommand: worker,
    configOverrides: { workerTimeoutMs: 5000, liveGuard: true },
  });
  const { config, repo } = project;
  await seedTask(repo, baseTask({ locked_paths: ['docs/validation/mac-02.md'] }));

  await runDaemon({ config, logger: project.logger, once: true });
  const store = await new StateStore({ config, logger: project.logger }).init({ allowStale: true });
  const task = (await store.readTasks()).find((item) => item.task.id === 't1').task;
  assert.equal(task.status, 'WAITING_MERGE');
  assert.equal(task.blocked_reason, null);
});

test('daemon claims the lower priority number first when slots are limited', async (t) => {
  const worker = `
import fs from 'node:fs';
const id = process.env.DSH_SWARM_TASK_ID;
fs.mkdirSync('src/feature/' + id, { recursive: true });
fs.writeFileSync('src/feature/' + id + '/' + id + '.ts', 'export const value = 1;\\n');
`;
  const project = await createProject(t, {
    workerCommand: worker,
    configOverrides: { maxSlots: 1, nodeRole: 'ALL' },
  });
  const { config, repo } = project;
  await seedTask(repo, baseTask({
    id: 't2',
    priority: 2,
    locked_paths: ['src/feature/t2/**'],
  }), { filename: 'feat-demo-t2.json' });
  await seedTask(repo, baseTask({
    id: 't1',
    priority: 1,
    locked_paths: ['src/feature/t1/**'],
  }), { filename: 'feat-demo-t1.json' });

  await runDaemon({ config, logger: project.logger, once: true });

  const store = await new StateStore({ config, logger: project.logger }).init({ allowStale: true });
  const tasks = await store.readTasks();
  const t1 = tasks.find((item) => item.task?.id === 't1')?.task;
  const t2 = tasks.find((item) => item.task?.id === 't2')?.task;
  assert.equal(t1.status, 'WAITING_MERGE');
  assert.equal(t2.status, 'TODO');
  assert.equal(t2.claim_token, 0);
});


test('daemon pauses all claims when the task pool has overlapping locked_paths', async (t) => {
  const project = await createProject(t, {
    workerCommand: 'process.exit(0);\\n',
    configOverrides: { maxSlots: 1 },
  });
  const { config, repo } = project;
  await seedTask(repo, baseTask({
    id: 't1',
    locked_paths: ['src/feature/**'],
  }), { filename: 'feat-demo-t1.json' });
  await seedTask(repo, baseTask({
    id: 't2',
    locked_paths: ['src/feature/a.ts'],
  }), { filename: 'feat-demo-t2.json' });

  await runDaemon({ config, logger: project.logger, once: true });

  const store = await new StateStore({ config, logger: project.logger }).init({ allowStale: true });
  const tasks = await store.readTasks();
  const t1 = tasks.find((item) => item.task?.id === 't1')?.task;
  const t2 = tasks.find((item) => item.task?.id === 't2')?.task;
  assert.equal(t1.status, 'TODO');
  assert.equal(t1.claim_token, 0);
  assert.equal(t2.status, 'TODO');
  assert.equal(t2.claim_token, 0);
});


test('live guard blocks writes to tests/acceptance even if locked_paths allows it', async (t) => {
  const worker = `
import fs from 'node:fs';
fs.mkdirSync('tests/acceptance', { recursive: true });
fs.writeFileSync('tests/acceptance/evil.ts', 'export const cheat = 1;\\n');
setTimeout(() => {}, 30000);
`;
  const project = await createProject(t, {
    workerCommand: worker,
    configOverrides: { workerTimeoutMs: 3000, liveGuard: true },
  });
  const { config, repo } = project;
  await seedTask(repo, baseTask({ locked_paths: ['tests/acceptance/**'] }));

  await runDaemon({ config, logger: project.logger, once: true });
  const store = await new StateStore({ config, logger: project.logger }).init({ allowStale: true });
  const task = (await store.readTasks()).find((item) => item.task.id === 't1').task;
  assert.equal(task.status, 'BLOCKED');
  assert.equal(task.blocked_reason, 'LIVE_GUARD_VIOLATION');
  assert.match(task.last_error, /受保护/);
});
