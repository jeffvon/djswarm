import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { StateStore } from '../src/state-store.mjs';
import { FenceLostError } from '../src/util.mjs';
import {
  baseTask,
  createProject,
  gitRun,
  makeConfig,
  seedTask,
} from './helpers.mjs';

test('two nodes cannot both claim the same task; takeover fences the old token', async (t) => {
  const project = await createProject(t, {
    configOverrides: {
      nodeId: 'node-a',
      heartbeatMs: 500,
      leaseMs: 5000,
      maxSlots: 1,
      pollMs: 50,
    },
  });
  const { root, repo, remote, config } = project;
  const filename = await seedTask(repo, baseTask());

  const cloneB = path.join(root, 'clone-b');
  await gitRun(root, ['clone', '-q', remote, cloneB]);
  const configB = makeConfig(cloneB, {
    nodeId: 'node-b',
    heartbeatMs: 500,
    leaseMs: 5000,
    pollMs: 50,
  });

  const storeA = await new StateStore({ config, logger: project.logger }).init();
  const storeB = await new StateStore({ config: configB, logger: project.logger }).init();

  const [resultA, resultB] = await Promise.all([
    storeA.claim(filename, { nodeId: 'node-a', leaseMs: 5000 }),
    storeB.claim(filename, { nodeId: 'node-b', leaseMs: 5000 }),
  ]);
  const claimed = [resultA, resultB].filter((result) => result.claimed);
  assert.equal(claimed.length, 1, 'exactly one node must win the CAS claim');

  const winnerStore = resultA.claimed ? storeA : storeB;
  const loserStore = resultA.claimed ? storeB : storeA;
  const winnerNode = resultA.claimed ? 'node-a' : 'node-b';
  const loserNode = resultA.claimed ? 'node-b' : 'node-a';

  let tasks = await storeA.readTasks();
  const task = tasks.find((item) => item.filename === filename).task;
  assert.equal(task.claim_token, 1);
  assert.equal(task.owner, winnerNode);

  // Force the winner's lease into the past instead of waiting several seconds;
  // the takeover path only requires an expired lease, not the original owner.
  const expired = await winnerStore.updateIfStatus(filename, {
    expectedStatuses: ['CLAIMED'],
    patch: { lease_expires_at: Date.now() - 1 },
  });
  assert.equal(expired.updated, true);

  const takeover = await loserStore.claim(filename, { nodeId: loserNode, leaseMs: 5000 });
  assert.equal(takeover.claimed, true);
  assert.equal(takeover.task.claim_token, 2);
  assert.equal(takeover.task.owner, loserNode);

  await assert.rejects(
    () => winnerStore.updateTask(filename, {
      nodeId: winnerNode,
      token: 1,
      allowedStatuses: ['CLAIMED', 'IN_PROGRESS', 'VERIFYING'],
      patch: { status: 'VERIFYING' },
    }),
    FenceLostError,
  );

  const updated = await loserStore.updateTask(filename, {
    nodeId: loserNode,
    token: 2,
    allowedStatuses: ['CLAIMED', 'IN_PROGRESS', 'VERIFYING'],
    patch: { status: 'VERIFYING' },
  });
  assert.equal(updated.status, 'VERIFYING');
  assert.equal(updated.claim_token, 2);
});

test('claim waits for satisfied dependencies', async (t) => {
  const project = await createProject(t);
  const { repo, config } = project;
  const name1 = await seedTask(repo, baseTask({ id: 't1' }));
  const name2 = await seedTask(repo, baseTask({ id: 't2', depends_on: ['t1'] }));
  const store = await new StateStore({ config, logger: project.logger }).init();

  const result = await store.claim(name2, { nodeId: 'test-node', leaseMs: 1000 });
  assert.equal(result.claimed, false);
  assert.equal(result.waitingForDependency, true);

  const first = await store.claim(name1, { nodeId: 'test-node', leaseMs: 1000 });
  assert.equal(first.claimed, true);
});


test('role affinity blocks a mismatched fresh claim but allows expired takeover', async (t) => {
  const project = await createProject(t);
  const { repo, config } = project;
  const filename = await seedTask(repo, baseTask({ role: 'SUPPORT_DEV', priority: 2 }));
  const store = await new StateStore({ config, logger: project.logger }).init();

  const blocked = await store.claim(filename, {
    nodeId: 'mac-01',
    nodeRole: 'LEAD_DEV',
    leaseMs: 5000,
  });
  assert.equal(blocked.claimed, false);
  assert.equal(blocked.roleMismatch, true);

  const support = await store.claim(filename, {
    nodeId: 'mac-02',
    nodeRole: 'SUPPORT_DEV',
    leaseMs: 5000,
  });
  assert.equal(support.claimed, true);
  assert.equal(support.task.claimer_role, 'SUPPORT_DEV');

  await store.updateIfStatus(filename, {
    expectedStatuses: ['CLAIMED'],
    patch: { lease_expires_at: Date.now() - 1 },
  });

  const leadTakeover = await store.claim(filename, {
    nodeId: 'mac-01',
    nodeRole: 'LEAD_DEV',
    leaseMs: 5000,
  });
  assert.equal(leadTakeover.claimed, true);
  assert.equal(leadTakeover.task.claim_token, support.task.claim_token + 1);
  assert.equal(leadTakeover.task.failover, true);
  assert.equal(leadTakeover.task.failover_from, 'SUPPORT_DEV');
  assert.equal(leadTakeover.task.claimer_role, 'LEAD_DEV');
});
