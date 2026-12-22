import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export class SwarmError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = this.constructor.name;
    this.code = options.code || 'ERR_SWARM';
  }
}

export class UsageError extends SwarmError {}
export class GitError extends SwarmError {}
export class LockTimeoutError extends SwarmError {}
export class FenceLostError extends SwarmError {}
export class TaskNotActiveError extends SwarmError {}
export class AuditError extends SwarmError {}
export class TaskValidationError extends SwarmError {}
export class AgentError extends SwarmError {}
export class LiveGuardError extends SwarmError {
  constructor(message, options = {}) {
    super(message, { code: 'ERR_LIVE_GUARD', ...options });
    this.name = 'LiveGuardError';
    // process.mjs inspects signal.reason.hardKill to skip the graceful
    // SIGTERM window and terminate an out-of-scope worker immediately.
    this.hardKill = true;
  }
}
export class UnknownError extends SwarmError {}

export function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new AbortError());
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    if (signal) {
      if (signal.aborted) {
        cleanup();
        reject(new AbortError());
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export class AbortError extends SwarmError {
  constructor(message = '操作已中止') {
    super(message, { code: 'ERR_ABORTED' });
  }
}

export function isAbortError(error) {
  return error?.code === 'ERR_ABORTED' || error?.name === 'AbortError';
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function truncate(value, max = 2000) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

export function errorMessage(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  return error.message || String(error);
}

export function normalizePosixPath(value) {
  return String(value)
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/');
}

export function isSafeRepoPath(value) {
  const normalized = normalizePosixPath(value);
  if (!normalized) return false;
  if (normalized.startsWith('/')) return false;
  if (/^[A-Za-z]:\//.test(normalized)) return false;
  const parts = normalized.split('/');
  return !parts.some((part) => part === '..' || part === '' || part === '.');
}

export async function atomicWriteFile(file, content, options = {}) {
  const dir = path.dirname(file);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await fs.promises.open(tmp, 'wx', options.mode ?? 0o644);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.promises.rename(tmp, file);
  } finally {
    await handle?.close().catch(() => {});
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
}

export async function atomicWriteJson(file, value, options = {}) {
  await atomicWriteFile(file, `${JSON.stringify(value, null, 2)}\n`, options);
}

export function createLogger({ prefix = '', silent = false, writer = console } = {}) {
  const stamp = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const format = (args) => {
    const lead = prefix ? `[${stamp()}] [${prefix}]` : `[${stamp()}]`;
    return `${lead} ${args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' ')}`;
  };
  return {
    info(...args) {
      if (!silent) writer.log(format(args));
    },
    warn(...args) {
      if (!silent) writer.warn(format(args));
    },
    error(...args) {
      if (!silent) writer.error(format(args));
    },
    debug(...args) {
      if (!silent && process.env.DSH_SWARM_DEBUG === '1') writer.log(format(args));
    },
  };
}

/**
 * Parse a command line from an environment variable without invoking a shell.
 * Quotes and backslash escapes are honoured; no glob, variable or command
 * expansion is performed.
 */
export function parseCommandLine(input) {
  const source = String(input ?? '');
  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;

  const push = () => {
    if (hasToken) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };

  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (char === quote) {
        quote = null;
        continue;
      }
      if (char === '\\' && quote === '"' && i + 1 < source.length) {
        const next = source[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
          continue;
        }
      }
      current += char;
      continue;
    }

    if (/\s/.test(char)) {
      push();
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasToken = true;
      continue;
    }
    if (char === '\\' && i + 1 < source.length) {
      current += source[i + 1];
      hasToken = true;
      i += 1;
      continue;
    }
    current += char;
    hasToken = true;
  }

  if (quote) throw new UsageError('命令字符串中存在未闭合的引号');
  push();
  return tokens;
}

export function randomToken() {
  return randomUUID().replaceAll('-', '');
}
