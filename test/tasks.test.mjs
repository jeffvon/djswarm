import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareTaskPriority,
  effectiveRisk,
  findCaseCollisions,
  hasSensitivePath,
  isClaimable,
  isClaimableByRole,
  isDependencySatisfied,
  isKebabCaseFilename,
  isLeaseTakeover,
  pathMatchesAllowed,
  pathPatternsOverlap,
  prepareTask,
  roleMatches,
  taskKey,
} from '../src/tasks.mjs';
import { TaskValidationError, parseCommandLine } from '../src/util.mjs';
import { baseTask } from './helpers.mjs';

test('locked_paths: directory, exact file and glob matching', () => {
  assert.equal(pathMatchesAllowed('src/feature/a.ts', ['src/feature/**']), true);
  assert.equal(pathMatchesAllowed('src/feature', ['src/feature/**']), false);
  assert.equal(pathMatchesAllowed('src/feature2/a.ts', ['src/feature/**']), false);
  assert.equal(pathMatchesAllowed('src/other.ts', ['src/feature/**']), false);
  assert.equal(pathMatchesAllowed('src/feature/a.ts', ['src/feature']), true);
  assert.equal(pathMatchesAllowed('src/feature/deep/a.ts', ['src/feature']), true);
  assert.equal(pathMatchesAllowed('src/feature.ts', ['src/feature']), false);
  assert.equal(pathMatchesAllowed('src/foo.ts', ['src/foo.ts']), true);
  assert.equal(pathMatchesAllowed('src/foo.tsx', ['src/foo.ts']), false);
  assert.equal(pathMatchesAllowed('src/feature/a.ts', ['src/feature/*.ts']), true);
  assert.equal(pathMatchesAllowed('src/feature/deep/a.ts', ['src/feature/*.ts']), false);
  assert.equal(pathMatchesAllowed('src/feature/deep/a.ts', ['src/**/*.ts']), true);
});

test('prepareTask validates ids, paths and status', () => {
  const task = prepareTask(baseTask());
  assert.equal(task.status, 'TODO');
  assert.equal(task.risk_level, 'LOW');
  assert.deepEqual(task.locked_paths, ['src/feature/**']);
  assert.equal(taskKey(task), 'feat-demo/t1');

  assert.throws(() => prepareTask(baseTask({ id: 'T1' })), TaskValidationError);
  assert.throws(() => prepareTask(baseTask({ req_id: 'feat_demo' })), TaskValidationError);
  assert.throws(() => prepareTask(baseTask({ locked_paths: [] })), TaskValidationError);
  assert.throws(() => prepareTask(baseTask({ locked_paths: ['../secret'] })), TaskValidationError);
  assert.throws(() => prepareTask(baseTask({ locked_paths: ['/etc/passwd'] })), TaskValidationError);
  assert.throws(() => prepareTask(baseTask({ locked_paths: ['!src/feature/**'] })), TaskValidationError);
  assert.throws(() => prepareTask(baseTask({ status: 'RUNNING' })), TaskValidationError);
  assert.throws(() => prepareTask(baseTask({ risk_level: 'MEDIUM' })), TaskValidationError);
});

test('sensitive paths escalate LOW risk but ordinary feature paths do not', () => {
  assert.equal(hasSensitivePath(baseTask()), false);
  assert.equal(effectiveRisk(baseTask()), 'LOW');
  for (const pathValue of [
    'src/auth/**',
    'src/database/migrations/**',
    'src/payments/**',
    'src/session/**',
    '.github/workflows/**',
  ]) {
    const task = prepareTask(baseTask({ locked_paths: [pathValue] }));
    assert.equal(hasSensitivePath(task), true, pathValue);
    assert.equal(effectiveRisk(task), 'HIGH', pathValue);
  }
  const explicitHigh = prepareTask(baseTask({ risk_level: 'HIGH' }));
  assert.equal(effectiveRisk(explicitHigh), 'HIGH');
});

test('new file naming follows kebab-case with conventional manifest exemptions', () => {
  assert.equal(isKebabCaseFilename('src/feature/hello-world.ts'), true);
  assert.equal(isKebabCaseFilename('src/feature/hello.test.ts'), true);
  assert.equal(isKebabCaseFilename('src/feature/Foo.ts'), false);
  assert.equal(isKebabCaseFilename('src/feature/foo_bar.ts'), false);
  assert.equal(isKebabCaseFilename('.env'), true);
  assert.equal(isKebabCaseFilename('README.md'), true);
  assert.equal(isKebabCaseFilename('docs/README.zh.md'), true);
  assert.equal(isKebabCaseFilename('AGENTS.md'), true);
});

test('case-fold collisions are reported', () => {
  const groups = findCaseCollisions(['src/foo.ts', 'src/Foo.ts', 'src/bar.ts']);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].sort(), ['src/Foo.ts', 'src/foo.ts']);
});

test('lease and dependency helpers', () => {
  const todo = prepareTask(baseTask());
  assert.equal(isClaimable(todo, 1000), true);
  const active = prepareTask(baseTask({
    status: 'IN_PROGRESS',
    owner: 'node-a',
    claim_token: 1,
    lease_expires_at: 5000,
  }));
  assert.equal(isClaimable(active, 4000), false);
  assert.equal(isClaimable(active, 5001), true);
  const waiting = prepareTask(baseTask({ status: 'WAITING_MERGE', lease_expires_at: 1 }));
  assert.equal(isClaimable(waiting, 99999), false);

  const done = new Set(['t0', 'feat-demo/t0']);
  assert.equal(isDependencySatisfied('t0', done, todo), true);
  assert.equal(isDependencySatisfied('feat-demo/t0', done, todo), true);
  assert.equal(isDependencySatisfied('t9', done, todo), false);
});

test('agent command parsing supports quotes without shell execution', () => {
  assert.deepEqual(parseCommandLine('dsh headless'), ['dsh', 'headless']);
  assert.deepEqual(parseCommandLine('node "/tmp/a b/worker.mjs" --flag'), ['node', '/tmp/a b/worker.mjs', '--flag']);
  assert.deepEqual(parseCommandLine("claude -p 'hello world'"), ['claude', '-p', 'hello world']);
  assert.throws(() => parseCommandLine('node "unterminated'));
});


test('v2 role and priority fields are validated with defaults', () => {
  const defaults = prepareTask(baseTask());
  assert.equal(defaults.role, null);
  assert.equal(defaults.priority, 2);
  const roleTask = prepareTask(baseTask({ role: 'lead_dev', priority: 1 }));
  assert.equal(roleTask.role, 'LEAD_DEV');
  assert.equal(roleTask.priority, 1);
  assert.throws(() => prepareTask(baseTask({ role: 'QA' })), /role/);
  assert.throws(() => prepareTask(baseTask({ priority: 0 })), /priority/);
  assert.throws(() => prepareTask(baseTask({ priority: 1.5 })), /priority/);
  assert.throws(() => prepareTask(baseTask({ priority: 100 })), /priority/);
});

test('role affinity only restricts fresh claims, not expired takeovers', () => {
  const leadTodo = prepareTask(baseTask({ role: 'LEAD_DEV' }));
  const supportTodo = prepareTask(baseTask({ role: 'SUPPORT_DEV' }));
  assert.equal(roleMatches(leadTodo, 'LEAD_DEV'), true);
  assert.equal(roleMatches(leadTodo, 'ALL'), true);
  assert.equal(roleMatches(leadTodo, 'SUPPORT_DEV'), false);
  assert.equal(isClaimableByRole(leadTodo, 'LEAD_DEV'), true);
  assert.equal(isClaimableByRole(leadTodo, 'SUPPORT_DEV'), false);
  assert.equal(isClaimableByRole(leadTodo, 'ALL'), true);
  assert.equal(isClaimableByRole(supportTodo, 'LEAD_DEV'), false);

  const expired = prepareTask(baseTask({
    role: 'LEAD_DEV',
    status: 'IN_PROGRESS',
    owner: 'mac-01',
    claim_token: 1,
    lease_expires_at: Date.now() - 1000,
  }));
  assert.equal(isLeaseTakeover(expired), true);
  assert.equal(isClaimableByRole(expired, 'SUPPORT_DEV'), true);
  assert.equal(isClaimableByRole(expired, 'ALL'), true);

  const verifyingExpired = prepareTask(baseTask({
    role: 'LEAD_DEV',
    status: 'VERIFYING',
    owner: 'mac-01',
    claim_token: 1,
    lease_expires_at: Date.now() - 1000,
  }));
  assert.equal(isClaimableByRole(verifyingExpired, 'SUPPORT_DEV'), true);
});

test('priority sorting is ascending and deterministic', () => {
  const p1 = prepareTask(baseTask({ id: 't1', priority: 1 }));
  const p2 = prepareTask(baseTask({ id: 't2', priority: 2 }));
  assert.ok(compareTaskPriority(p1, p2) < 0);
  assert.ok(compareTaskPriority(p2, p1) > 0);
  assert.equal(compareTaskPriority(p1, p1), 0);
});

test('CANCELLED is a terminal, non-claimable status', () => {
  const cancelled = prepareTask(baseTask({ status: 'CANCELLED' }));
  assert.equal(isClaimable(cancelled), false);
  assert.equal(isClaimableByRole(cancelled, 'ALL'), false);
});

test('pathPatternsOverlap matches glob semantics used by validate', () => {
  assert.equal(pathPatternsOverlap('src/feature/**', 'src/feature/a.ts'), true);
  assert.equal(pathPatternsOverlap('src/foo', 'src/foobar'), false);
  assert.equal(pathPatternsOverlap('src/feature', 'src/feature/a.ts'), true);
  assert.equal(pathPatternsOverlap('src/*.ts', 'src/foo.ts'), true);
  assert.equal(pathPatternsOverlap('src/*.ts', 'src/server/foo.ts'), false);
  assert.equal(pathPatternsOverlap('src/**/*.ts', 'src/server/foo.ts'), true);
  assert.equal(pathPatternsOverlap('src/feature/*.ts', 'src/feature/a.js'), false);
  assert.equal(pathPatternsOverlap('tests/acceptance/**', 'src/**'), false);
  assert.equal(pathPatternsOverlap('**', 'tests/acceptance'), true);
  assert.equal(pathPatternsOverlap('src/**', '.git'), false);
  assert.equal(pathPatternsOverlap('.github/**', '.git'), false);
  assert.equal(pathPatternsOverlap('**', '.git'), true);
});
