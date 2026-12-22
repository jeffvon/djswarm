import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireDirLock, cleanupLock } from '../src/locks.mjs';
import { LockTimeoutError } from '../src/util.mjs';
import { makeTempRoot } from './helpers.mjs';

test('directory lock is exclusive until released', async (t) => {
  const root = await makeTempRoot(t);
  const lockDir = path.join(root, 'resource.lock');
  const release = await acquireDirLock(lockDir, {
    nodeId: 'node-a',
    purpose: 'test',
    wait: false,
  });

  await assert.rejects(
    () => acquireDirLock(lockDir, { nodeId: 'node-b', purpose: 'test', wait: false }),
    (error) => error instanceof LockTimeoutError && error.code === 'ERR_LOCK_BUSY',
  );

  await release();
  const releaseAgain = await acquireDirLock(lockDir, {
    nodeId: 'node-b',
    purpose: 'test',
    wait: false,
  });
  await releaseAgain();
});

test('stale owner lock is reclaimed after PID death, active lock is not', async (t) => {
  const root = await makeTempRoot(t);
  const lockDir = path.join(root, 'stale.lock');
  await fs.mkdir(lockDir, { recursive: true });
  await fs.writeFile(path.join(lockDir, 'owner.json'), JSON.stringify({
    token: 'dead',
    pid: 999999,
    hostname: os.hostname(),
    nodeId: 'dead-node',
    purpose: 'test',
  }), 'utf8');

  const cleanup = await cleanupLock(lockDir, { force: false });
  assert.equal(cleanup.removed, true);

  await fs.mkdir(lockDir, { recursive: true });
  await fs.writeFile(path.join(lockDir, 'owner.json'), JSON.stringify({
    token: 'alive',
    pid: process.pid,
    hostname: os.hostname(),
    nodeId: 'live-node',
    purpose: 'test',
  }), 'utf8');
  const active = await cleanupLock(lockDir, { force: false });
  assert.equal(active.removed, false);
  assert.equal(active.reason, 'active');
});
