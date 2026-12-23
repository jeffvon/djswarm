import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../src/process.mjs';
import { readGlobalNodeConfig } from '../src/node-config.mjs';
import { ensureHttpsGitCredential } from '../src/bootstrap.mjs';
import {
  createProject,
  gitRun,
  makeConfig,
  readRemoteFile,
  silentLogger,
} from './helpers.mjs';

const WRAPPER = fileURLToPath(new URL('../dsh-swarm', import.meta.url));

function cleanEnv() {
  const env = { ...process.env };
  delete env.DSH_NODE_ID;
  delete env.DSH_NODE_ROLE;
  delete env.DSH_MAX_SLOTS;
  return env;
}

function cliEnv(project, home) {
  return {
    ...cleanEnv(),
    DSH_SWARM_HOME: home,
    DSH_SWARM_GH: '0',
    DSH_SWARM_PM: 'true',
    DSH_SWARM_BUILD_LOCK: project.config.buildLockPath,
    DSH_SWARM_AGENT_CMD: project.config.agentCommand,
  };
}

test('start auto-initializes a cloned project, commits and pushes bootstrap files', async (t) => {
  const project = await createProject(t, { initSwarm: false });
  const home = path.join(project.root, 'dsh-swarm-home');
  const env = cliEnv(project, home);

  const started = await runProcess(
    WRAPPER,
    ['start', '--once', '--node-id', 'mac-01', '--role', 'LEAD_DEV', '--slots', '1'],
    { cwd: project.repo, env },
  );
  assert.equal(started.code, 0, started.stderr);
  assert.match(`${started.stdout}\n${started.stderr}`, /项目尚未初始化|已保存节点身份/);

  for (const relative of ['.ai-sync/REPO_MAP.md', 'AGENTS.md', '.github/workflows/ai-gate.yml']) {
    await fs.access(path.join(project.repo, relative));
  }
  const remoteAgents = await readRemoteFile(project.repo, 'main', 'AGENTS.md');
  assert.match(remoteAgents, /PM/);

  const localNode = JSON.parse(
    await fs.readFile(path.join(project.repo, '.dsh-swarm/node.json'), 'utf8'),
  );
  assert.equal(localNode.nodeId, 'mac-01');
  assert.equal(localNode.nodeRole, 'LEAD_DEV');
  assert.equal(localNode.maxSlots, 1);

  const globalNode = readGlobalNodeConfig(env);
  assert.equal(globalNode.nodeId, 'mac-01');
  assert.equal(globalNode.nodeRole, 'LEAD_DEV');

  const status = await runProcess(WRAPPER, ['status', '--json'], { cwd: project.repo, env });
  assert.equal(status.code, 0, status.stderr);
  const board = JSON.parse(status.stdout);
  assert.equal(board.node_id, 'mac-01');
  assert.equal(board.node_role, 'LEAD_DEV');
});

test('a new project reuses the machine identity with a bare start command', async (t) => {
  const first = await createProject(t, { initSwarm: false });
  const home = path.join(first.root, 'dsh-swarm-home');
  const firstEnv = cliEnv(first, home);
  const firstStart = await runProcess(
    WRAPPER,
    ['start', '--once', '--node-id', 'mac-02', '--role', 'SUPPORT_DEV', '--slots', '2'],
    { cwd: first.repo, env: firstEnv },
  );
  assert.equal(firstStart.code, 0, firstStart.stderr);

  const second = await createProject(t, { initSwarm: false });
  const secondEnv = cliEnv(second, home);
  const secondStart = await runProcess(
    WRAPPER,
    ['start', '--once'],
    { cwd: second.repo, env: secondEnv },
  );
  assert.equal(secondStart.code, 0, secondStart.stderr);

  const localNode = JSON.parse(
    await fs.readFile(path.join(second.repo, '.dsh-swarm/node.json'), 'utf8'),
  );
  assert.equal(localNode.nodeId, 'mac-02');
  assert.equal(localNode.nodeRole, 'SUPPORT_DEV');
  assert.equal(localNode.maxSlots, 2);
});


test('HTTPS remotes get gh git-credential setup automatically', async (t) => {
  const project = await createProject(t, { initSwarm: false });
  await gitRun(project.repo, ['remote', 'set-url', 'origin', 'https://github.com/example/repo.git']);
  const marker = path.join(project.root, 'gh-args.txt');
  const gh = path.join(project.root, 'fake-gh');
  await fs.writeFile(
    gh,
    `#!/bin/sh\necho "$@" >> ${JSON.stringify(marker)}\nexit 0\n`,
    'utf8',
  );
  await fs.chmod(gh, 0o755);
  const config = makeConfig(project.repo, { enableGitHub: true, ghBin: gh });
  const env = { DSH_SWARM_HOME: path.join(project.root, 'dsh-swarm-home') };

  const configured = await ensureHttpsGitCredential({ config, logger: silentLogger, env });
  assert.equal(configured, true);
  assert.match(await fs.readFile(marker, 'utf8'), /auth setup-git --hostname github.com/);
});
