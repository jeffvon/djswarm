import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AbortError,
  LockTimeoutError,
  atomicWriteJson,
  isProcessAlive,
  randomToken,
  sleep,
} from './util.mjs';

const ACTIVE_RECHECK_MS = 500;

export async function readLockOwner(lockDir) {
  try {
    const raw = await fs.promises.readFile(path.join(lockDir, 'owner.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export async function isLockStale(lockDir, owner) {
  if (!owner) {
    try {
      const stat = await fs.promises.stat(lockDir);
      return Date.now() - stat.mtimeMs > 5 * 60 * 1000;
    } catch {
      return true;
    }
  }
  if (!Number.isInteger(owner.pid)) return true;
  if (owner.hostname && owner.hostname !== os.hostname()) return false;
  return !isProcessAlive(owner.pid);
}

function describeOwner(owner) {
  if (!owner) return '未知持有者';
  const parts = [];
  if (owner.nodeId) parts.push(`node=${owner.nodeId}`);
  if (owner.purpose) parts.push(`purpose=${owner.purpose}`);
  if (owner.taskId) parts.push(`task=${owner.taskId}`);
  if (owner.pid) parts.push(`pid=${owner.pid}`);
  if (owner.hostname) parts.push(`host=${owner.hostname}`);
  return parts.join(' ') || '未知持有者';
}

export async function cleanupLock(lockDir, { force = false } = {}) {
  const owner = await readLockOwner(lockDir);
  const exists = await fs.promises.access(lockDir).then(() => true, () => false);
  if (!exists) return { removed: false, reason: 'not-found', owner };
  if (!force && !(await isLockStale(lockDir, owner))) {
    return { removed: false, reason: 'active', owner };
  }
  try {
    await fs.promises.rm(lockDir, { recursive: true, force: true });
    return { removed: true, reason: force ? 'forced' : 'stale', owner };
  } catch (error) {
    return { removed: false, reason: `error: ${error.message}`, owner };
  }
}

/**
 * Acquire an atomic directory lock. `mkdir` is the mutual-exclusion primitive;
 * owner.json is used only for diagnostics and stale-lock recovery.
 *
 * Returns a release function. Release checks the lock token so a process whose
 * stale lock was reclaimed cannot accidentally delete the new owner's lock.
 */
export async function acquireDirLock(lockDir, options = {}) {
  const {
    nodeId,
    purpose = path.basename(lockDir),
    taskId = null,
    wait = true,
    timeoutMs = 0,
    pollMs = 250,
    signal,
    onWait,
    extra = {},
  } = options;

  await fs.promises.mkdir(path.dirname(lockDir), { recursive: true });
  const token = randomToken();
  const owner = {
    token,
    pid: process.pid,
    hostname: os.hostname(),
    nodeId: nodeId || null,
    purpose,
    taskId,
    acquiredAt: Date.now(),
    ...extra,
  };

  const startedAt = Date.now();
  let warned = false;

  while (true) {
    if (signal?.aborted) throw new AbortError('等待锁时收到中止信号');
    try {
      await fs.promises.mkdir(lockDir);
      try {
        await atomicWriteJson(path.join(lockDir, 'owner.json'), owner);
      } catch (error) {
        await fs.promises.rm(lockDir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      return async () => {
        try {
          const current = await readLockOwner(lockDir);
          if (current?.token === token) {
            await fs.promises.rm(lockDir, { recursive: true, force: true });
          }
        } catch {
          // Releasing an already-removed lock is harmless.
        }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }

    const currentOwner = await readLockOwner(lockDir);
    if (await isLockStale(lockDir, currentOwner)) {
      await fs.promises.rm(lockDir, { recursive: true, force: true }).catch(() => {});
      // A short jitter prevents a thundering herd when several nodes recover the
      // same stale lock at once.
      await sleep(20 + Math.floor(Math.random() * 80), signal).catch(() => {});
      continue;
    }

    if (!wait) {
      throw new LockTimeoutError(`锁正被占用: ${lockDir} (${describeOwner(currentOwner)})`, {
        code: 'ERR_LOCK_BUSY',
      });
    }

    const elapsed = Date.now() - startedAt;
    if (timeoutMs > 0 && elapsed >= timeoutMs) {
      throw new LockTimeoutError(`等待锁超时 (${timeoutMs}ms): ${lockDir} (${describeOwner(currentOwner)})`);
    }

    if (!warned && onWait) {
      warned = true;
      onWait(currentOwner);
    }
    await sleep(pollMs + Math.floor(Math.random() * Math.min(pollMs, ACTIVE_RECHECK_MS)), signal);
  }
}

export { describeOwner };
