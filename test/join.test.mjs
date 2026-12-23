import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfig } from '../src/config.mjs';
import { StateStore } from '../src/state-store.mjs';
import { runProcess } from '../src/process.mjs';
import {
  readGlobalNodeConfig,
  readNodeConfigFile,
  writeNodeConfigFile,
} from '../src/node-config.mjs';
import {
  baseTask,
  createProject,
  makeTempRoot,
  seedTask,
} from './helpers.mjs';

const WRAPPER = fileURLToPath(new URL('../dsh-swarm', import.meta.url));

const WORKER_WRITE = `
import fs from 'node:fs';
fs.mkdirSync('src/feature', { recursive: true });
fs.writeFileSync('src/feature/hello.ts', 'export const hello = 1;\\n');
`;

test('node identity file round-trips and is used with env/override precedence', async (t) => {
  const root = await makeTempRoot(t);
  const repo = path.join(root, 'repo');
  const file = path.join(repo, '.dsh-swarm', 'node.json');
  await fs.mkdir(path.dirname(file), { recursive: true });

  const written = await writeNodeConfigFile(file, {
    nodeId: 'mac-file',
    nodeRole: 'SUPPORT_DEV',
    maxSlots: 3,
  });
  assert.equal(written.nodeRole, 'SUPPORT_DEV');
  assert.deepEqual(await readNodeConfigFile(file), {
    nodeId: 'mac-file',
    nodeRole: 'SUPPORT_DEV',
    maxSlots: 3,
  });

  const home = { DSH_SWARM_HOME: path.join(root, 'dsh-swarm-home') };
  const fromFile = createConfig({
    repoRoot: repo,
    env: home,
    overrides: { heartbeatMs: 1000, leaseMs: 3000 },
  });
  assert.equal(fromFile.nodeId, 'mac-file');
  assert.equal(fromFile.nodeRole, 'SUPPORT_DEV');
  assert.equal(fromFile.maxSlots, 3);

  const fromEnv = createConfig({
    repoRoot: repo,
    env: {
      ...home,
      DSH_NODE_ID: 'mac-env',
      DSH_NODE_ROLE: 'LEAD_DEV',
      DSH_MAX_SLOTS: '4',
    },
    overrides: { heartbeatMs: 1000, leaseMs: 3000 },
  });
  assert.equal(fromEnv.nodeId, 'mac-env');
  assert.equal(fromEnv.nodeRole, 'LEAD_DEV');
  assert.equal(fromEnv.maxSlots, 4);

  const fromOverride = createConfig({
    repoRoot: repo,
    env: { ...home, DSH_NODE_ID: 'mac-env', DSH_NODE_ROLE: 'LEAD_DEV' },
    overrides: {
      nodeId: 'mac-override',
      nodeRole: 'ALL',
      maxSlots: 2,
      heartbeatMs: 1000,
      leaseMs: 3000,
    },
  });
  assert.equal(fromOverride.nodeId, 'mac-override');
  assert.equal(fromOverride.nodeRole, 'ALL');
  assert.equal(fromOverride.maxSlots, 2);
});

test('invalid node identity fails loudly', async (t) => {
  const root = await makeTempRoot(t);
  const file = path.join(root, '.dsh-swarm', 'node.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{"nodeRole":"QA"}\n', 'utf8');
  assert.throws(
    () => createConfig({ repoRoot: root, env: { DSH_SWARM_HOME: path.join(root, 'home') }, overrides: {} }),
    /nodeRole/,
  );
});

test('local ./dsh-swarm join writes node identity and starts one-command collaboration', async (t) => {
  const project = await createProject(t, { workerCommand: WORKER_WRITE });
  await seedTask(project.repo, baseTask({ role: 'LEAD_DEV', priority: 1 }));

  const cleanEnv = { ...process.env };
  delete cleanEnv.DSH_NODE_ID;
  delete cleanEnv.DSH_NODE_ROLE;
  delete cleanEnv.DSH_MAX_SLOTS;
  const home = path.join(project.root, 'dsh-swarm-home');
  const env = {
    ...cleanEnv,
    DSH_SWARM_HOME: home,
    DSH_SWARM_GH: '0',
    DSH_SWARM_PM: 'true',
    DSH_SWARM_BUILD_LOCK: project.config.buildLockPath,
    DSH_SWARM_AGENT_CMD: project.config.agentCommand,
  };

  const joined = await runProcess(
    WRAPPER,
    ['join', '--once', '--node-id', 'mac-01', '--role', 'LEAD_DEV', '--slots', '1'],
    { cwd: project.repo, env },
  );
  assert.equal(joined.code, 0, joined.stderr);

  const nodeConfig = JSON.parse(
    await fs.readFile(path.join(project.repo, '.dsh-swarm', 'node.json'), 'utf8'),
  );
  assert.equal(nodeConfig.nodeId, 'mac-01');
  assert.equal(nodeConfig.nodeRole, 'LEAD_DEV');
  assert.equal(nodeConfig.maxSlots, 1);
  const globalNode = readGlobalNodeConfig(env);
  assert.equal(globalNode.nodeId, 'mac-01');
  assert.equal(globalNode.nodeRole, 'LEAD_DEV');
  assert.equal(globalNode.maxSlots, 1);

  const store = await new StateStore({ config: project.config, logger: project.logger })
    .init({ allowStale: true });
  const task = (await store.readTasks()).find((item) => item.task.id === 't1').task;
  assert.equal(task.status, 'WAITING_MERGE');
  assert.equal(task.owner, 'mac-01');

  const status = await runProcess(WRAPPER, ['status', '--json'], {
    cwd: project.repo,
    env: { ...cleanEnv, DSH_SWARM_HOME: home, DSH_SWARM_GH: '0' },
  });
  assert.equal(status.code, 0, status.stderr);
  const data = JSON.parse(status.stdout);
  assert.equal(data.node_id, 'mac-01');
  assert.equal(data.node_role, 'LEAD_DEV');
});
