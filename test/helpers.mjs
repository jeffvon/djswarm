import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../src/process.mjs';
import { createConfig } from '../src/config.mjs';
import { createLogger } from '../src/util.mjs';
import { initCommand } from '../src/commands/init.mjs';
import { canonicalTaskFilename } from '../src/tasks.mjs';

export async function gitRun(cwd, args, { allowFailure = false, env } = {}) {
  const result = await runProcess('git', args, {
    cwd,
    env: env ? { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' } : { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.code !== 0 && !allowFailure) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

export async function makeTempRoot(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-swarm-test-'));
  if (t) t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  return root;
}

export function makeConfig(repoRoot, overrides = {}) {
  return createConfig({
    repoRoot,
    env: { DSH_SWARM_HOME: path.join(path.dirname(repoRoot), 'dsh-swarm-home') },
    overrides: {
      nodeId: 'test-node',
      maxSlots: 1,
      heartbeatMs: 1000,
      leaseMs: 3000,
      pollMs: 50,
      mergeCheckMs: 1000,
      maxRetries: 3,
      workerTimeoutMs: 0,
      gateTimeoutMs: 10_000,
      packageManager: 'true',
      agentCommand: 'node --version',
      enableGitHub: false,
      autoMerge: false,
      enforceKebab: true,
      buildLockPath: path.join(path.dirname(repoRoot), `dsh-local-build-${path.basename(repoRoot)}.lock`),
      ...overrides,
    },
  });
}

export const silentLogger = createLogger({ silent: true });

export async function initGitRepo(dir, { branch = 'main' } = {}) {
  await fs.mkdir(dir, { recursive: true });
  await gitRun(dir, ['init', '-q', '-b', branch]);
  await gitRun(dir, ['config', 'user.name', 'Test User']);
  await gitRun(dir, ['config', 'user.email', 'test@example.com']);
  await gitRun(dir, ['config', 'commit.gpgsign', 'false']);
}

export async function writePackageJson(repo, scripts = {}) {
  const pkg = {
    name: 'test-project',
    version: '1.0.0',
    private: true,
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      build: 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
      ...scripts,
    },
  };
  await fs.writeFile(path.join(repo, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

export async function createProject(t, {
  initSwarm = true,
  initForce = false,
  withRemote = true,
  packageScripts = {},
  workerCommand = null,
  configOverrides = {},
} = {}) {
  const root = await makeTempRoot(t);
  const repo = path.join(root, 'repo');
  await initGitRepo(repo);
  await writePackageJson(repo, packageScripts);
  await fs.writeFile(path.join(repo, 'README.md'), '# test project\n', 'utf8');
  await gitRun(repo, ['add', '.']);
  await gitRun(repo, ['commit', '-q', '-m', 'initial']);
  const initialSha = (await gitRun(repo, ['rev-parse', 'HEAD'])).stdout.trim();

  let remote = null;
  if (withRemote) {
    remote = path.join(root, 'remote.git');
    await gitRun(root, ['init', '-q', '--bare', remote]);
    await gitRun(repo, ['remote', 'add', 'origin', remote]);
    await gitRun(repo, ['push', '-q', '-u', 'origin', 'main']);
  }

  let workerPath = null;
  if (workerCommand) {
    workerPath = path.join(root, 'worker.mjs');
    await fs.writeFile(workerPath, workerCommand, 'utf8');
  }

  const config = makeConfig(repo, {
    agentCommand: workerPath ? `node ${JSON.stringify(workerPath)}` : undefined,
    ...configOverrides,
  });

  if (initSwarm) {
    await initCommand({ config, logger: silentLogger, force: initForce });
    await gitRun(repo, ['add', '.']);
    const status = (await gitRun(repo, ['status', '--porcelain'])).stdout.trim();
    if (status) await gitRun(repo, ['commit', '-q', '-m', 'chore: init swarm workflow']);
    if (withRemote) {
      await gitRun(repo, ['push', '-q', '-u', 'origin', 'main', 'ai-state']);
    }
  } else {
    await gitRun(repo, ['branch', 'ai-state']);
    if (withRemote) await gitRun(repo, ['push', '-q', 'origin', 'ai-state']);
  }

  return {
    root,
    repo,
    remote,
    config,
    initialSha,
    workerPath,
    logger: silentLogger,
  };
}

export async function seedTask(repo, task, { filename } = {}) {
  const name = filename || canonicalTaskFilename(task.req_id, task.id);
  const seedDir = await fs.mkdtemp(path.join(path.dirname(repo), 'seed-'));
  try {
    await gitRun(repo, ['fetch', '-q', 'origin', 'ai-state']);
    await gitRun(repo, ['worktree', 'add', '-q', '--detach', seedDir, 'origin/ai-state']);
    const tasksDir = path.join(seedDir, '.ai-sync', 'tasks');
    await fs.mkdir(tasksDir, { recursive: true });
    await fs.writeFile(path.join(tasksDir, name), `${JSON.stringify(task, null, 2)}\n`, 'utf8');
    await gitRun(seedDir, ['add', `.ai-sync/tasks/${name}`]);
    await gitRun(seedDir, ['commit', '-q', '-m', `seed ${task.req_id}/${task.id}`]);
    await gitRun(seedDir, ['push', '-q', 'origin', 'HEAD:ai-state']);
  } finally {
    await gitRun(repo, ['worktree', 'remove', '--force', seedDir], { allowFailure: true }).catch(() => {});
    await fs.rm(seedDir, { recursive: true, force: true });
    await gitRun(repo, ['worktree', 'prune'], { allowFailure: true }).catch(() => {});
  }
  return name;
}


export async function seedRepoFile(repo, repoFile, content, message = `seed ${repoFile}`) {
  const seedDir = await fs.mkdtemp(path.join(path.dirname(repo), 'seed-file-'));
  try {
    await gitRun(repo, ['fetch', '-q', 'origin', 'ai-state']);
    await gitRun(repo, ['worktree', 'add', '-q', '--detach', seedDir, 'origin/ai-state']);
    const absolute = path.join(seedDir, repoFile);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content, 'utf8');
    await gitRun(seedDir, ['add', repoFile]);
    await gitRun(seedDir, ['commit', '-q', '-m', message]);
    await gitRun(seedDir, ['push', '-q', 'origin', 'HEAD:ai-state']);
  } finally {
    await gitRun(repo, ['worktree', 'remove', '--force', seedDir], { allowFailure: true }).catch(() => {});
    await fs.rm(seedDir, { recursive: true, force: true });
    await gitRun(repo, ['worktree', 'prune'], { allowFailure: true }).catch(() => {});
  }
}

export async function readRemoteFile(repo, branch, file) {
  await gitRun(repo, ['fetch', '-q', 'origin', branch]);
  return (await gitRun(repo, ['show', `FETCH_HEAD:${file}`])).stdout;
}

export async function listRemoteBranches(repo) {
  const result = await gitRun(repo, ['ls-remote', '--heads', 'origin']);
  return result.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.split(/\t/)[1].replace('refs/heads/', ''));
}

export async function squashMergeBranch(repo, branch, message) {
  await gitRun(repo, ['fetch', '-q', 'origin', branch]);
  await gitRun(repo, ['merge', '-q', '--squash', 'FETCH_HEAD']);
  await gitRun(repo, ['commit', '-q', '-m', message]);
  await gitRun(repo, ['push', '-q', 'origin', 'main']);
}

export async function checkoutMainClean(repo) {
  await gitRun(repo, ['checkout', '-q', 'main']);
  await gitRun(repo, ['reset', '--hard', 'origin/main']);
}

export function baseTask(overrides = {}) {
  return {
    id: 't1',
    req_id: 'feat-demo',
    title: 'add feature',
    status: 'TODO',
    risk_level: 'LOW',
    locked_paths: ['src/feature/**'],
    depends_on: [],
    owner: null,
    claim_token: 0,
    retry_count: 0,
    last_error: null,
    ...overrides,
  };
}
