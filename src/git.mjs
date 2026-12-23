import fs from 'node:fs';
import path from 'node:path';
import { GitError, truncate } from './util.mjs';
import { runProcess } from './process.mjs';

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
};

export async function git(args, options = {}) {
  const {
    cwd,
    allowFailure = false,
    env,
    timeoutMs = 0,
    signal,
    maxBuffer,
  } = options;
  const result = await runProcess('git', args, {
    cwd,
    env: env ? { ...GIT_ENV, ...env } : GIT_ENV,
    timeoutMs,
    signal,
    maxBuffer,
  });
  if (result.code !== 0 && !allowFailure) {
    const detail = truncate((result.stderr || result.stdout || '').trim(), 4000);
    throw new GitError(`git ${args.join(' ')} 失败 (exit ${result.code})${detail ? `\n${detail}` : ''}`);
  }
  return result;
}

export function parseNullSeparated(value) {
  return value.split('\0').filter(Boolean);
}

export async function resolveGitIdentity(repoRoot) {
  const [nameResult, emailResult] = await Promise.all([
    git(['config', '--get', 'user.name'], { cwd: repoRoot, allowFailure: true }),
    git(['config', '--get', 'user.email'], { cwd: repoRoot, allowFailure: true }),
  ]);
  const name = nameResult.code === 0 ? nameResult.stdout.trim() : '';
  const email = emailResult.code === 0 ? emailResult.stdout.trim() : '';
  const args = [];
  if (!name) args.push('-c', 'user.name=dsh-swarm');
  if (!email) args.push('-c', 'user.email=dsh-swarm@localhost');
  return { name, email, args };
}

/**
 * Add the local scheduler directory to .git/info/exclude (not the tracked
 * .gitignore) so nested state/task worktrees never show up in git status.
 */
export async function ensureLocalExclude(repoRoot, pattern = '.dsh-swarm/') {
  const found = await git(['rev-parse', '--git-path', 'info/exclude'], {
    cwd: repoRoot,
    allowFailure: true,
  });
  if (found.code !== 0) return false;
  const excludePath = path.resolve(repoRoot, found.stdout.trim());
  await fs.promises.mkdir(path.dirname(excludePath), { recursive: true });
  let content = '';
  try {
    content = await fs.promises.readFile(excludePath, 'utf8');
  } catch {
    // A missing exclude file is created below.
  }
  const lines = content.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(pattern)) return true;
  const suffix = content && !content.endsWith('\n') ? '\n' : '';
  await fs.promises.appendFile(excludePath, `${suffix}${pattern}\n`, 'utf8');
  return true;
}

/**
 * If this tool checkout lives inside a business repository (the supported
 * `<business>/djSwarm` layout), keep the nested tool repository out of the
 * business repo's status and commits. A tracked directory/submodule is never
 * hidden.
 */
export async function ensureNestedToolExclude(repoRoot, toolRoot) {
  const root = path.resolve(repoRoot);
  const tool = path.resolve(toolRoot);
  if (root === tool) return false;
  const relative = path.relative(root, tool);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
  if (!fs.existsSync(path.join(tool, '.git'))) return false;
  const tracked = await git(['ls-files', '--error-unmatch', '--', relative], {
    cwd: root,
    allowFailure: true,
  });
  if (tracked.code === 0) return false;
  const pattern = `${relative.split(path.sep).join('/')}/`;
  return ensureLocalExclude(root, pattern);
}

export async function listWorktrees(repoRoot) {
  const result = await git(['worktree', 'list', '--porcelain'], {
    cwd: repoRoot,
    allowFailure: true,
  });
  if (result.code !== 0) return [];
  const worktrees = [];
  let current = null;
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current) worktrees.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) worktrees.push(current);
      current = { path: line.slice('worktree '.length), detached: false, branch: null, bare: false };
    } else if (line === 'detached' && current) {
      current.detached = true;
    } else if (line.startsWith('branch ') && current) {
      current.branch = line.slice('branch '.length);
    } else if (line === 'bare' && current) {
      current.bare = true;
    }
  }
  if (current) worktrees.push(current);
  return worktrees;
}

export async function isGitRepo(dir) {
  const result = await git(['rev-parse', '--is-inside-work-tree'], {
    cwd: dir,
    allowFailure: true,
  });
  return result.code === 0 && result.stdout.trim() === 'true';
}

export async function hasCommit(dir) {
  const result = await git(['rev-parse', '--verify', 'HEAD'], {
    cwd: dir,
    allowFailure: true,
  });
  return result.code === 0;
}
