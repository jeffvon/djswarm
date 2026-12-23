import { spawn } from 'node:child_process';
import { AbortError, SwarmError, isAbortError, truncate } from './util.mjs';

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

export function formatCommand(command, args = []) {
  return [command, ...args].map((part) => {
    const text = String(part);
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
    return `'${text.replaceAll("'", "'\\''")}'`;
  }).join(' ');
}

/**
 * Run a command without a shell. Resolves with an exit code even for non-zero
 * exits; callers decide whether a non-zero exit is exceptional.
 */
export function runProcess(command, args = [], options = {}) {
  const {
    cwd,
    env = process.env,
    stdio = 'pipe',
    timeoutMs = 0,
    maxBuffer = DEFAULT_MAX_BUFFER,
    signal,
    quiet = false,
    tee = false,
  } = options;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortError());
      return;
    }

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        stdio: stdio === 'inherit' ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
        shell: false,
        // Put the child in its own process group on POSIX so a timed-out or
        // killed command also terminates descendants such as git's ssh child.
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      reject(new SwarmError(`无法启动命令 ${command}: ${error.message}`, { cause: error }));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let abortRequested = false;
    let timedOut = false;
    let killTimer;
    let timeoutTimer;

    const kill = (sig) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, sig);
        } else {
          child.kill(sig);
        }
      } catch {
        try {
          child.kill(sig);
        } catch {
          // The process may have exited between the check and kill().
        }
      }
    };

    const onAbort = () => {
      abortRequested = true;
      if (signal?.reason?.hardKill === true) {
        kill('SIGKILL');
        return;
      }
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 5000);
      killTimer.unref?.();
    };

    const finish = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        kill('SIGTERM');
        killTimer = setTimeout(() => kill('SIGKILL'), 5000);
        killTimer.unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    if (stdio !== 'inherit') {
      const append = (chunk, which) => {
        const text = chunk.toString('utf8');
        if (which === 'stdout') stdout += text;
        else stderr += text;
        if (tee) {
          if (which === 'stdout') process.stdout.write(chunk);
          else process.stderr.write(chunk);
        }
        if (stdout.length + stderr.length > maxBuffer) {
          if (!quiet) {
            console.error(`命令输出超过 ${maxBuffer} 字节，已终止: ${formatCommand(command, args)}`);
          }
          kill('SIGTERM');
          killTimer = setTimeout(() => kill('SIGKILL'), 1000);
          killTimer.unref?.();
          reject(new SwarmError(`命令输出超过上限: ${formatCommand(command, args)}`));
          settled = true;
          finish();
        }
      };
      child.stdout?.on('data', (chunk) => append(chunk, 'stdout'));
      child.stderr?.on('data', (chunk) => append(chunk, 'stderr'));
    }

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      finish();
      reject(new SwarmError(`无法启动命令 ${command}: ${error.message}`, { cause: error }));
    });

    child.on('close', (code, exitSignal) => {
      if (settled) return;
      settled = true;
      finish();
      if (timedOut) {
        reject(new SwarmError(`命令执行超时 (${timeoutMs}ms): ${formatCommand(command, args)}`, {
          code: 'ERR_COMMAND_TIMEOUT',
        }));
        return;
      }
      if (abortRequested) {
        reject(new AbortError());
        return;
      }
      resolve({ code: code ?? 1, signal: exitSignal, stdout, stderr });
    });
  });
}

export async function runProcessOrThrow(command, args = [], options = {}) {
  const result = await runProcess(command, args, options);
  if (result.code !== 0) {
    const detail = truncate((result.stderr || result.stdout || '').trim(), 4000);
    throw new SwarmError(
      `命令失败 (exit ${result.code}): ${formatCommand(command, args)}${detail ? `\n${detail}` : ''}`,
      { code: 'ERR_COMMAND_FAILED' },
    );
  }
  return result;
}

export function isProcessSpawnError(error) {
  return error?.cause?.code === 'ENOENT' || /ENOENT/.test(error?.message || '');
}

export { isAbortError };
