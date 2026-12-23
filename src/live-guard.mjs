import fs from 'node:fs';
import path from 'node:path';
import {
  LiveGuardError,
  normalizePosixPath,
} from './util.mjs';
import { pathMatchesAllowed, protectedPathReason } from './tasks.mjs';
import {
  clarificationMessageRepoPaths,
  isClarificationMessagePathForTask,
} from './messages.mjs';

const IGNORED_TOP_LEVEL = new Set([
  '.git',
  '.dsh',
  'node_modules',
  'dist',
  '.nuxt',
  '.output',
  '.next',
  '.svelte-kit',
  '.astro',
  'coverage',
  '.turbo',
  '.cache',
  '.vitest',
  'test-results',
  'playwright-report',
  'reports',
  'build',
  'out',
  '.parcel-cache',
  '.webpack',
  '.pnpm-store',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
]);

function isIgnoredEventPath(relativePath) {
  const normalized = normalizePosixPath(relativePath).replace(/^\.\//, '');
  if (!normalized) return true;
  const lower = normalized.toLowerCase();
  if (lower === '.git' || lower.startsWith('.git/')) return true;
  const parts = lower.split('/');
  if (IGNORED_TOP_LEVEL.has(parts[0])) return true;
  if (parts.some((part) => part === 'node_modules' || part === '.git')) return true;
  const base = parts[parts.length - 1];
  if (base === '.ds_store' || base === '.eslintcache') return true;
  // Root-level dot-temp probes/staging (e.g. mktemp .tmpXXXXXX) are transient.
  if (parts.length === 1 && base.startsWith('.tmp')) return true;
  // Some model/tool file writes stage through a root-level _tmp_* file before
  // renaming it to the target. Keep the final audit authoritative while not
  // killing the Worker for this transient implementation detail.
  if (base.startsWith('_tmp_')) return true;
  if (base.endsWith('.tsbuildinfo')) return true;
  return false;
}

function patternBase(pattern) {
  const normalized = normalizePosixPath(pattern).replace(/^\.\//, '').replace(/\/+$/, '');
  const parts = normalized.split('/').filter(Boolean);
  const wildcardIndex = parts.findIndex((part) => /[*?[]/.test(part));
  return wildcardIndex === -1 ? parts : parts.slice(0, wildcardIndex);
}

function atomicWriteTarget(relativePath) {
  const parts = relativePath.split('/').filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    const match = parts[i].match(/^\.(.+)\.(\d+)\.[0-9a-fA-F-]+\.tmpdir$/);
    if (!match) continue;
    const target = [...parts.slice(0, i), match[1]].join('/');
    const rest = parts.slice(i + 1);
    if (rest.length === 0) return { target, directory: true };
    if (rest.length === 1 && (rest[0] === `${match[1]}.tmp` || rest[0] === match[1])) {
      return { target, directory: false };
    }
    return null;
  }
  return null;
}

function isWorktreeScratch(relativePath, worktreePath) {
  const scratch = path.basename(worktreePath);
  if (!scratch) return false;
  return relativePath === scratch || relativePath.startsWith(`${scratch}/`);
}

function isAllowedTempForTarget(relativePath, task) {
  const parts = relativePath.split('/').filter(Boolean);
  const base = parts.pop();
  const match = base?.match(/^\.(.+)\.\d+\.\d+\.tmp$/);
  if (!match) return false;
  const target = [...parts, match[1]].join('/');
  if (protectedPathReason(target)) return false;
  if (isClarificationMessagePathForTask(target, task)) return true;
  return pathMatchesAllowed(target, task.locked_paths);
}

function isAllowedAtomicWrite(relativePath, task) {
  const atomic = atomicWriteTarget(relativePath);
  if (!atomic) return false;
  if (protectedPathReason(atomic.target)) return false;
  if (isClarificationMessagePathForTask(atomic.target, task)) return true;
  return pathMatchesAllowed(atomic.target, task.locked_paths);
}

function dirMayContainPaths(dirPath, patterns) {
  const dirParts = normalizePosixPath(dirPath).replace(/^\.\//, '').split('/').filter(Boolean);
  for (const pattern of patterns) {
    const base = patternBase(pattern);
    if (base.length === 0) return true; // a leading `**` can live anywhere
    if (base.length <= dirParts.length) {
      if (base.every((part, index) => part === dirParts[index])) return true;
    } else if (dirParts.every((part, index) => part === base[index])) {
      return true;
    }
  }
  return false;
}

/**
 * Watch the task worktree for writes outside the task whitelist. This is a
 * best-effort process guard, not a security sandbox: the final diff audit
 * remains authoritative, and a Worker still runs with the host user's rights.
 */
export function startLiveGuard({ worktreePath, task, logger, onViolation }) {
  let watcher = null;
  let closed = false;
  let violation = null;

  const trigger = (message) => {
    if (closed || violation) return;
    violation = new LiveGuardError(message);
    logger?.warn(`🚨 ${message}`);
    try {
      onViolation?.(violation);
    } catch (error) {
      logger?.warn(`处理实时越界回调失败: ${error.message}`);
    }
  };

  const handleEvent = (filename) => {
    if (!filename) return;
    const relativePath = normalizePosixPath(filename).replace(/^\.\//, '').replace(/\/+$/, '');
    if (!relativePath) return;

    // The clarification message is the one permitted `.ai-sync` write.
    if (isClarificationMessagePathForTask(relativePath, task)) return;
    // dsh's atomic file writer stages writes as
    // .<name>.<pid>.<uuid>.tmpdir/<name>.tmp inside the target directory.
    // Permit that staging only when the final target is authorized.
    if (isAllowedAtomicWrite(relativePath, task)) return;
    // pnpm and similar atomic writers use .<target>.<pid>.<n>.tmp.
    if (isAllowedTempForTarget(relativePath, task)) return;

    const absolute = path.join(worktreePath, relativePath);
    let isDirectory = false;
    try {
      isDirectory = fs.statSync(absolute).isDirectory();
    } catch {
      // A deletion or a transient atomic-write path; check it as a file.
    }

    if (isDirectory) {
      // Allow the ancestors of this task's clarification message so the
      // Worker can create .ai-sync/messages directories without being killed.
      if (dirMayContainPaths(relativePath, clarificationMessageRepoPaths(task))) return;
      const protectedReason = protectedPathReason(relativePath);
      if (protectedReason) {
        trigger(
          `编码过程中触发实时越界拦截: 触碰了受保护目录 ${relativePath}（${protectedReason}）`,
        );
        return;
      }
      if (isWorktreeScratch(relativePath, worktreePath)) return;
      if (dirMayContainPaths(relativePath, task.locked_paths)) return;
      if (isIgnoredEventPath(`${relativePath}/`)) return;
      trigger(
        `编码过程中触发实时越界拦截: 创建了未授权目录 ${relativePath}`,
      );
      return;
    }

    // Protected paths win over a broad locked_paths pattern such as `**`.
    const protectedReason = protectedPathReason(relativePath);
    if (protectedReason) {
      trigger(
        `编码过程中触发实时越界拦截: 修改了受保护路径 ${relativePath}（${protectedReason}）`,
      );
      return;
    }
    if (isWorktreeScratch(relativePath, worktreePath)) return;
    if (pathMatchesAllowed(relativePath, task.locked_paths)) return;
    if (isIgnoredEventPath(relativePath)) return;
    trigger(
      `编码过程中触发实时越界拦截: 修改了未授权路径 ${relativePath}（允许范围: ${JSON.stringify(task.locked_paths)}）`,
    );
  };

  try {
    watcher = fs.watch(
      worktreePath,
      { recursive: true, encoding: 'utf8' },
      (_eventType, filename) => {
        if (closed) return;
        try {
          handleEvent(filename);
        } catch (error) {
          logger?.warn(`实时越界监听事件处理失败: ${error.message}`);
        }
      },
    );
    watcher.on('error', (error) => {
      if (closed) return;
      logger?.warn(
        `实时越界监听出现错误，将依赖最终差异审计: ${error.message}`,
      );
    });
  } catch (error) {
    logger?.warn(
      `实时越界监听不可用（将依赖最终差异审计）: ${error.message}`,
    );
    return {
      supported: false,
      get violation() {
        return violation;
      },
      close() {},
    };
  }

  return {
    supported: true,
    get violation() {
      return violation;
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        watcher?.close();
      } catch {
        // A closed watcher is harmless.
      }
    },
  };
}
