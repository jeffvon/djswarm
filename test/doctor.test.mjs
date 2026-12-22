import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { doctorCommand } from '../src/commands/doctor.mjs';
import {
  createProject,
  gitRun,
  silentLogger,
} from './helpers.mjs';

async function writeDeadLock(lockDir, label, purpose) {
  await fs.mkdir(lockDir, { recursive: true });
  await fs.writeFile(
    path.join(lockDir, 'owner.json'),
    `${JSON.stringify({
      token: 'dead-token',
      pid: 999999,
      hostname: os.hostname(),
      nodeId: label,
      purpose,
      acquiredAt: Date.now() - 60_000,
    }, null, 2)}\n`,
    'utf8',
  );
}

test('doctor cleans dead locks and managed task worktrees but preserves the state worktree', async (t) => {
  const { config, repo } = await createProject(t);
  await fs.mkdir(config.worktreeDir, { recursive: true });
  const staleWorktree = path.join(config.worktreeDir, 'feat-demo-t1-t1');
  await gitRun(repo, ['worktree', 'add', '-q', '--detach', staleWorktree, 'main']);

  await writeDeadLock(config.buildLockPath, 'dead-build', 'build-gate');
  await writeDeadLock(config.stateLockPath, 'dead-state', 'state-worktree');

  await doctorCommand({ config, logger: silentLogger, force: false });

  assert.equal(await fs.access(staleWorktree).then(() => true, () => false), false);
  assert.equal(await fs.access(config.buildLockPath).then(() => true, () => false), false);
  assert.equal(await fs.access(config.stateLockPath).then(() => true, () => false), false);
  assert.equal(await fs.access(config.daemonLockPath).then(() => true, () => false), false);

  const listed = (await gitRun(repo, ['worktree', 'list', '--porcelain'])).stdout;
  assert.equal(listed.includes('feat-demo-t1-t1'), false);
});
