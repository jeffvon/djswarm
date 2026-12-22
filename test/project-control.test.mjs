import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { StateStore } from '../src/state-store.mjs';
import { runDaemon } from '../src/daemon.mjs';
import {
  baseTask,
  createProject,
  gitRun,
  makeConfig,
  seedRepoFile,
  seedTask,
} from './helpers.mjs';

const WORKER_WRITE = `
import fs from 'node:fs';
fs.mkdirSync('src/feature', { recursive: true });
fs.writeFileSync('src/feature/hello.ts', 'export const hello = 1;\\n');
`;

test('shared project switch defaults to enabled and round-trips on ai-state', async (t) => {
  const project = await createProject(t);
  const store = await new StateStore({ config: project.config, logger: project.logger })
    .init({ allowStale: false });

  const initial = await store.readSettings();
  assert.equal(initial.enabled, true);
  assert.equal(initial.exists, false);

  const disable = await store.setProjectEnabled({ enabled: false, nodeId: 'test-node' });
  assert.equal(disable.updated, true);
  assert.equal(disable.settings.enabled, false);

  const disabled = await store.readSettings();
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.exists, true);

  const repeated = await store.setProjectEnabled({ enabled: false, nodeId: 'test-node' });
  assert.equal(repeated.updated, false);

  await store.setProjectEnabled({ enabled: true, nodeId: 'test-node' });
  const enabled = await store.readSettings();
  assert.equal(enabled.enabled, true);
});

test('invalid shared project switch fails loudly instead of silently enabling', async (t) => {
  const project = await createProject(t);
  await seedRepoFile(
    project.repo,
    '.ai-sync/config.json',
    '{"enabled":"no"}\n',
  );
  const store = await new StateStore({ config: project.config, logger: project.logger })
    .init({ allowStale: false });
  await assert.rejects(
    () => store.readSettings(),
    /enabled 必须是 true\/false/,
  );
});

test('disabled shared project daemon does not claim new tasks until re-enabled', async (t) => {
  const project = await createProject(t, { workerCommand: WORKER_WRITE });
  const { config, repo } = project;
  await seedTask(repo, baseTask());

  const store = await new StateStore({ config, logger: project.logger })
    .init({ allowStale: false });
  await store.setProjectEnabled({ enabled: false, nodeId: 'test-node' });
  await runDaemon({ config, logger: project.logger, once: true });

  let task = (await store.readTasks()).find((item) => item.task.id === 't1').task;
  assert.equal(task.status, 'TODO');
  assert.equal(task.claim_token, 0);

  await store.setProjectEnabled({ enabled: true, nodeId: 'test-node' });
  await runDaemon({ config, logger: project.logger, once: true });
  task = (await store.readTasks()).find((item) => item.task.id === 't1').task;
  assert.equal(task.status, 'WAITING_MERGE');
  assert.equal(task.claim_token, 1);
});


test('two clones share one project switch through ai-state', async (t) => {
  const project = await createProject(t);
  const cloneB = path.join(project.root, 'clone-b');
  await gitRun(project.root, ['clone', '-q', project.remote, cloneB]);
  const configB = makeConfig(cloneB, { nodeId: 'mac-02' });

  const storeA = await new StateStore({ config: project.config, logger: project.logger })
    .init({ allowStale: false });
  const storeB = await new StateStore({ config: configB, logger: project.logger })
    .init({ allowStale: false });

  await storeA.setProjectEnabled({ enabled: false, nodeId: 'mac-01' });
  assert.equal((await storeB.readSettings()).enabled, false);

  await storeB.setProjectEnabled({ enabled: true, nodeId: 'mac-02' });
  assert.equal((await storeA.readSettings()).enabled, true);
});
