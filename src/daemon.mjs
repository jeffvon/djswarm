import fs from 'node:fs';
import path from 'node:path';
import {
  AuditError,
  FenceLostError,
  GitError,
  LiveGuardError,
  LockTimeoutError,
  SwarmError,
  TaskNotActiveError,
  errorMessage,
  isAbortError,
  sleep,
  truncate,
  normalizePosixPath,
} from './util.mjs';
import {
  ACTIVE_STATUSES,
  compareTaskPriority,
  effectiveRisk,
  findTaskPathConflicts,
  isClaimableByRole,
  isDependencySatisfied,
  prepareTask,
  taskKey,
  taskLabel,
} from './tasks.mjs';
import { auditWorktree } from './audit.mjs';
import { readClarificationMessage } from './messages.mjs';
import { runAgent } from './agent.mjs';
import { startLiveGuard } from './live-guard.mjs';
import { MergeManager } from './pr-manager.mjs';
import { StateStore } from './state-store.mjs';
import { acquireDirLock } from './locks.mjs';
import { git, resolveGitIdentity } from './git.mjs';
import { readPackageScripts } from './config.mjs';
import { runProcess } from './process.mjs';

const GATE_SCRIPTS = ['typecheck', 'build', 'test'];
const ACTIVE_STATUS_LIST = [...ACTIVE_STATUSES];

function ensureLockedParentDirs(worktreePath, lockedPaths) {
  for (const rawPattern of lockedPaths || []) {
    const pattern = normalizePosixPath(rawPattern).replace(/\/+$/, '');
    if (!pattern) continue;
    const parts = pattern.split('/').filter(Boolean);
    const wildcardIndex = parts.findIndex((part) => /[*?[]/.test(part));
    const dirParts = wildcardIndex === -1 ? parts.slice(0, -1) : parts.slice(0, wildcardIndex);
    if (dirParts.length === 0) continue;
    const dir = path.resolve(worktreePath, ...dirParts);
    if (dir !== worktreePath && !dir.startsWith(`${worktreePath}${path.sep}`)) continue;
    if (dir.split(path.sep).includes('.git')) continue;
    fs.mkdirSync(dir, { recursive: true });
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const error = new Error('操作已中止');
    error.name = 'AbortError';
    error.code = 'ERR_ABORTED';
    throw error;
  }
}

async function removeManagedWorktree(worktreePath, config, logger) {
  const abs = path.resolve(worktreePath);
  const base = path.resolve(config.worktreeDir);
  if (abs !== base && !abs.startsWith(`${base}${path.sep}`)) {
    throw new SwarmError(`拒绝清理不在托管目录内的 Worktree: ${abs}`);
  }
  await git(['worktree', 'remove', '--force', abs], {
    cwd: config.repoRoot,
    allowFailure: true,
  });
  if (await fs.promises.access(abs).then(() => true, () => false)) {
    await fs.promises.rm(abs, { recursive: true, force: true });
  }
  await git(['worktree', 'prune'], { cwd: config.repoRoot, allowFailure: true });
}

function gateCommands(config) {
  return GATE_SCRIPTS.map((script) => ({
    label: script,
    command: config.packageManager,
    args: ['run', script],
  }));
}

function assertGateScripts(worktreePath) {
  const scripts = readPackageScripts(worktreePath);
  const missing = GATE_SCRIPTS.filter((script) => !scripts[script]);
  if (missing.length > 0) {
    throw new SwarmError(
      `package.json 缺少门禁 scripts: ${missing.join(', ')}（需要 typecheck / build / test）`,
    );
  }
}

async function withBuildLock(config, { taskId, signal, logger }, fn) {
  const release = await acquireDirLock(config.buildLockPath, {
    nodeId: config.nodeId,
    purpose: 'build-gate',
    taskId,
    wait: true,
    signal,
    onWait: (owner) => logger?.info(
      `⏳ 等待本机编译互斥锁 (${taskId})，当前持有者: ${owner?.nodeId || owner?.pid || '未知'}`,
    ),
  });
  try {
    return await fn();
  } finally {
    await release();
  }
}

async function commitWorktree({ worktreePath, baseSha, task, token, nodeId, identityArgs }) {
  const status = await git(['status', '--porcelain', '-z'], { cwd: worktreePath });
  if (status.stdout.length > 0) {
    await git(['add', '-A'], { cwd: worktreePath });
    const staged = await git(['diff', '--cached', '--name-only', '-z'], { cwd: worktreePath });
    if (!staged.stdout) throw new AuditError('没有可提交的代码改动');
    const message = [
      `[dsh-swarm] ${taskLabel(task)}: ${truncate(task.title, 140)}`,
      '',
      `Claim-Token: ${token}`,
      `Node: ${nodeId}`,
    ].join('\n');
    await git([...identityArgs, 'commit', '-m', message], { cwd: worktreePath });
  }
  const head = (await git(['rev-parse', 'HEAD'], { cwd: worktreePath })).stdout.trim();
  if (head === baseSha) throw new AuditError('工作区没有任何提交');
  return head;
}

async function runGate({ config, task, worktreePath, signal, logger }) {
  assertGateScripts(worktreePath);
  for (const gate of gateCommands(config)) {
    logger?.info(`▶ [${taskLabel(task)}] ${gate.command} ${gate.args.join(' ')}`);
    const result = await runProcess(gate.command, gate.args, {
      cwd: worktreePath,
      stdio: 'inherit',
      timeoutMs: config.gateTimeoutMs,
      signal,
    });
    if (result.code !== 0) {
      throw new SwarmError(
        `门禁失败 [${taskLabel(task)}]: ${gate.label} exit ${result.code}`,
        { code: 'ERR_GATE_FAILED' },
      );
    }
  }
}

export async function runDaemon({ config, logger, once = false, signal = null } = {}) {
  if (!logger) throw new SwarmError('runDaemon 需要 logger');
  const store = new StateStore({ config, logger });
  const mergeManager = new MergeManager({ config, store, logger });
  const active = new Map();
  const warnings = new Map();
  let releaseDaemonLock = null;
  let started = false;

  const warnThrottled = (key, message, ms = 60 * 1000) => {
    const now = Date.now();
    const last = warnings.get(key) || 0;
    if (now - last < ms) return;
    warnings.set(key, now);
    logger.warn(message);
  };

  const onAbort = () => {
    for (const slot of active.values()) {
      if (!slot.controller.signal.aborted) slot.controller.abort();
    }
  };

  const startSlot = ({ filename, task, token }) => {
    const controller = new AbortController();
    if (signal?.aborted) controller.abort();
    const slot = { filename, task, token, controller, promise: null };
    active.set(filename, slot);
    slot.promise = runTask(slot)
      .catch((error) => {
        if (!isAbortError(error)) {
          logger.error(`后台任务异常 [${taskLabel(task)}]: ${errorMessage(error)}`);
        }
      })
      .finally(() => {
        active.delete(filename);
      });
  };

  const tick = async () => {
    if (signal?.aborted) return;
    const snapshot = await store.readProjectState();
    const rawTasks = snapshot.tasks;
    const prepared = [];
    for (const item of rawTasks) {
      if (item.error) {
        warnThrottled(`invalid-file:${item.filename}`, `跳过非法任务文件 ${item.filename}: ${item.error}`);
        continue;
      }
      try {
        prepared.push({ filename: item.filename, task: prepareTask(item.task) });
      } catch (error) {
        warnThrottled(`invalid-task:${item.filename}`, `跳过非法任务 ${item.filename}: ${errorMessage(error)}`);
      }
    }

    await mergeManager.reconcileWaiting(prepared);

    if (!snapshot.settings.enabled) {
      warnThrottled(
        'project-disabled',
        '⏸️ 项目协同已在 ai-state 共享开关中禁用（dsh-swarm enable 恢复）；当前不抢新任务，已运行任务与合并对账继续',
      );
      return;
    }

    const pathConflicts = findTaskPathConflicts(prepared.map((item) => item.task));
    if (pathConflicts.length > 0) {
      warnThrottled(
        'path-conflicts',
        `⚠️ 任务池存在路径重叠冲突，暂停自动抢单: ${pathConflicts.map((item) => item.message).join('; ')}`,
      );
      return;
    }

    const done = new Set();
    for (const item of prepared) {
      if (item.task.status === 'DONE') {
        done.add(item.task.id);
        done.add(taskKey(item.task));
        done.add(`${item.task.req_id}-${item.task.id}`);
      }
    }

    prepared.sort((a, b) => compareTaskPriority(a.task, b.task));
    for (const item of prepared) {
      if (active.size >= config.maxSlots) break;
      if (active.has(item.filename)) continue;
      const task = item.task;
      if (!isClaimableByRole(task, config.nodeRole)) continue;
      if ((task.depends_on || []).some((dep) => !isDependencySatisfied(dep, done, task))) continue;

      let claimResult;
      try {
        claimResult = await store.claim(item.filename, {
          nodeId: config.nodeId,
          nodeRole: config.nodeRole,
          leaseMs: config.leaseMs,
        });
      } catch (error) {
        if (isAbortError(error)) return;
        logger.error(`抢单失败 [${taskLabel(task)}]: ${errorMessage(error)}`);
        continue;
      }
      if (!claimResult?.claimed) continue;
      const claimed = claimResult.task;
      logger.info(
        `🚀 抢单成功 [${taskLabel(claimed)}] (role=${claimed.role || 'ANY'}, P${claimed.priority}, 槽位 ${active.size + 1}/${config.maxSlots}, token=${claimed.claim_token}, risk=${effectiveRisk(claimed)})${claimed.failover ? ' [跨角色兜底]' : ''}`,
      );
      startSlot({ filename: item.filename, task: claimed, token: claimed.claim_token });
    }
  };

  async function runTask(slot) {
    const { filename, task, token, controller } = slot;
    const label = taskLabel(task);
    const branch = `auto/${task.req_id}-${task.id}-t${token}`;
    const worktreePath = path.join(config.worktreeDir, `${task.req_id}-${task.id}-t${token}`);
    const taskSignal = controller.signal;
    let heartbeatTimer = null;
    let heartbeatPromise = null;
    let baseSha = null;
    let liveGuard = null;

    const startHeartbeat = () => {
      heartbeatTimer = setInterval(() => {
        if (heartbeatPromise) return;
        heartbeatPromise = (async () => {
          try {
            await store.updateTask(filename, {
              nodeId: config.nodeId,
              token,
              allowedStatuses: ACTIVE_STATUS_LIST,
              patch: {
                heartbeat_at: Date.now(),
                lease_expires_at: Date.now() + config.leaseMs,
                last_heartbeat_at: Date.now(),
              },
            });
          } catch (error) {
            if (error instanceof FenceLostError || error instanceof TaskNotActiveError) {
              logger.warn(`⚠️ [${label}] 心跳发现租约失效，停止当前执行: ${error.message}`);
              if (heartbeatTimer) clearInterval(heartbeatTimer);
              heartbeatTimer = null;
              if (!controller.signal.aborted) controller.abort(error);
            } else {
              warnThrottled(`heartbeat:${filename}`, `心跳失败 [${label}]: ${errorMessage(error)}`);
            }
          }
        })().finally(() => {
          heartbeatPromise = null;
        });
      }, config.heartbeatMs);
    };

    const stopHeartbeat = async () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      if (heartbeatPromise) {
        try {
          await heartbeatPromise;
        } catch {
          // The heartbeat promise already reports its own errors.
        }
      }
    };

    try {
      throwIfAborted(taskSignal);
      await fs.promises.mkdir(config.worktreeDir, { recursive: true });
      await removeManagedWorktree(worktreePath, config, logger);

      const fetchMain = await git(
        ['fetch', '--prune', config.remote, `+refs/heads/${config.mainBranch}:refs/remotes/${config.remote}/${config.mainBranch}`],
        { cwd: config.repoRoot, allowFailure: true, timeoutMs: 120 * 1000 },
      );
      if (fetchMain.code !== 0) {
        throw new GitError(`刷新 ${config.remote}/${config.mainBranch} 失败，无法创建任务沙盒`);
      }
      const add = await git(
        ['worktree', 'add', '--detach', worktreePath, `refs/remotes/${config.remote}/${config.mainBranch}`],
        { cwd: config.repoRoot, allowFailure: true },
      );
      if (add.code !== 0) {
        const detail = truncate(`${add.stderr || add.stdout || ''}`.trim(), 1500);
        throw new SwarmError(`创建任务 Worktree 失败 (${branch})${detail ? `\n${detail}` : ''}`);
      }
      baseSha = (await git(['rev-parse', 'HEAD'], { cwd: worktreePath })).stdout.trim();
      ensureLockedParentDirs(worktreePath, task.locked_paths);

      await store.updateTask(filename, {
        nodeId: config.nodeId,
        token,
        allowedStatuses: ['CLAIMED', 'IN_PROGRESS'],
        patch: { status: 'IN_PROGRESS', branch, worker_started_at: Date.now() },
      });
      startHeartbeat();

      if (config.liveGuard) {
        liveGuard = startLiveGuard({
          worktreePath,
          task,
          logger,
          onViolation: (error) => {
            if (!controller.signal.aborted) controller.abort(error);
          },
        });
        if (!liveGuard.supported) {
          warnThrottled(
            `live-guard:${filename}`,
            `实时越界监听不可用 [${label}]，将仅依赖最终差异审计`,
          );
        }
      }

      let agentError = null;
      try {
        await runAgent({
          config,
          task,
          worktreePath,
          token,
          signal: taskSignal,
          logger,
        });
      } catch (error) {
        agentError = error;
      }

      if (liveGuard?.violation) throw liveGuard.violation;
      if (taskSignal.reason instanceof FenceLostError || taskSignal.reason instanceof TaskNotActiveError) {
        throw taskSignal.reason;
      }
      if (agentError && isAbortError(agentError) && taskSignal.aborted) throw agentError;

      // Close the watcher before the gate: typecheck/build/test legitimately
      // create generated files and must not trip the worker-only live guard.
      if (liveGuard) {
        liveGuard.close();
        liveGuard = null;
      }

      const clarificationMessage = await readClarificationMessage({ worktreePath, baseSha, task });
      if (clarificationMessage) {
        const blocked = await store.recordMessageAndBlock(filename, {
          nodeId: config.nodeId,
          token,
          messageFile: clarificationMessage.repoPath,
          content: clarificationMessage.raw,
          reason: `需求澄清请求: ${clarificationMessage.summary}`,
        });
        logger.warn(
          `🛑 任务 [${label}] 请求 PM 澄清，已发布消息 ${blocked.clarification_message || blocked.contract_message}，状态 BLOCKED`,
        );
        await stopHeartbeat();
        return;
      }
      if (agentError) throw agentError;
      throwIfAborted(taskSignal);

      const audit = await auditWorktree({
        worktreePath,
        baseSha,
        lockedPaths: task.locked_paths,
        enforceKebab: config.enforceKebab,
      });
      logger.info(`🔎 [${label}] 审计通过，变更 ${audit.changed.length} 个文件`);

      await store.updateTask(filename, {
        nodeId: config.nodeId,
        token,
        allowedStatuses: ACTIVE_STATUS_LIST,
        patch: { status: 'VERIFYING', verifying_started_at: Date.now() },
      });
      throwIfAborted(taskSignal);

      await withBuildLock(config, { taskId: label, signal: taskSignal, logger }, async () => {
        await runGate({ config, task, worktreePath, signal: taskSignal, logger });
      });
      throwIfAborted(taskSignal);

      const identity = await resolveGitIdentity(worktreePath);
      const commitSha = await commitWorktree({
        worktreePath,
        baseSha,
        task,
        token,
        nodeId: config.nodeId,
        identityArgs: identity.args,
      });

      const rebaseFetch = await git(
        ['fetch', '--prune', config.remote, `+refs/heads/${config.mainBranch}:refs/remotes/${config.remote}/${config.mainBranch}`],
        { cwd: worktreePath, allowFailure: true, timeoutMs: 120 * 1000 },
      );
      if (rebaseFetch.code !== 0) throw new GitError('rebase 前刷新 main 失败');
      const rebase = await git(
        ['rebase', `refs/remotes/${config.remote}/${config.mainBranch}`],
        { cwd: worktreePath, allowFailure: true },
      );
      if (rebase.code !== 0) {
        const detail = truncate(`${rebase.stderr || rebase.stdout || ''}`.trim(), 2000);
        await git(['rebase', '--abort'], { cwd: worktreePath, allowFailure: true });
        throw new SwarmError(`rebase 最新 main 失败，需排查冲突${detail ? `\n${detail}` : ''}`);
      }
      const finalSha = (await git(['rev-parse', 'HEAD'], { cwd: worktreePath })).stdout.trim();

      await store.assertFence(filename, {
        nodeId: config.nodeId,
        token,
        allowedStatuses: ACTIVE_STATUS_LIST,
      });
      throwIfAborted(taskSignal);

      const push = await git(
        ['push', '--porcelain', config.remote, `HEAD:refs/heads/${branch}`],
        { cwd: worktreePath, allowFailure: true, timeoutMs: 120 * 1000 },
      );
      if (push.code !== 0) {
        const detail = truncate(`${push.stderr || push.stdout || ''}`.trim(), 2000);
        throw new SwarmError(`推送任务分支 ${branch} 失败${detail ? `\n${detail}` : ''}`);
      }

      await stopHeartbeat();
      const waiting = await store.updateTask(filename, {
        nodeId: config.nodeId,
        token,
        allowedStatuses: ACTIVE_STATUS_LIST,
        patch: {
          status: 'WAITING_MERGE',
          branch,
          pr_branch: branch,
          commit_sha: finalSha,
          lease_expires_at: null,
          heartbeat_at: null,
          last_error: null,
          blocked_reason: null,
          worker_finished_at: Date.now(),
        },
      });

      logger.info(`✅ [${label}] 编码与门禁通过，已推送分支 ${branch}，等待合并`);
      try {
        await mergeManager.ensureTask(waiting, filename, { force: true });
      } catch (error) {
        warnThrottled(`ensure:${filename}`, `PR 创建/自动合并失败 [${label}]: ${errorMessage(error)}`);
      }
      if (task.commit_sha !== finalSha) {
        logger.debug(`HEAD ${commitSha} -> rebase ${finalSha}`);
      }
    } catch (error) {
      await stopHeartbeat();
      const guardError =
        liveGuard?.violation || (error instanceof LiveGuardError ? error : null)
        || (taskSignal.reason instanceof LiveGuardError ? taskSignal.reason : null);
      if (guardError) {
        const message = truncate(errorMessage(guardError), 2000);
        logger.warn(`🚨 实时越界熔断 [${label}]: ${message}`);
        try {
          await store.updateTask(filename, {
            nodeId: config.nodeId,
            token,
            allowedStatuses: ACTIVE_STATUS_LIST,
            patch: {
              status: 'BLOCKED',
              retry_count: (task.retry_count || 0) + 1,
              last_error: message,
              blocked_reason: 'LIVE_GUARD_VIOLATION',
              lease_expires_at: null,
              heartbeat_at: null,
            },
          });
        } catch (updateError) {
          if (!(updateError instanceof FenceLostError) && !(updateError instanceof TaskNotActiveError)) {
            logger.error(`记录实时越界熔断状态失败 [${label}]: ${errorMessage(updateError)}`);
          }
        }
        return;
      }
      if (
        error instanceof FenceLostError ||
        error instanceof TaskNotActiveError ||
        taskSignal.reason instanceof FenceLostError ||
        taskSignal.reason instanceof TaskNotActiveError
      ) {
        const reason = error instanceof FenceLostError || error instanceof TaskNotActiveError
          ? error
          : taskSignal.reason;
        logger.warn(`⚠️ 任务 [${label}] 失去租约/状态已变，放弃本地变更: ${reason.message}`);
        return;
      }
      if (isAbortError(error) || signal?.aborted || taskSignal.aborted) {
        logger.info(`⏸️ 任务 [${label}] 被中止，释放回 TODO`);
        try {
          await store.updateTask(filename, {
            nodeId: config.nodeId,
            token,
            allowedStatuses: ACTIVE_STATUS_LIST,
            patch: {
              status: 'TODO',
              owner: null,
              lease_expires_at: null,
              heartbeat_at: null,
              branch: null,
              pr_branch: null,
              last_error: '节点停机或任务被中断，已释放',
            },
          });
        } catch (releaseError) {
          if (!(releaseError instanceof FenceLostError) && !(releaseError instanceof TaskNotActiveError)) {
            logger.error(`释放被中断任务失败 [${label}]: ${errorMessage(releaseError)}`);
          }
        }
        return;
      }

      const retry = (task.retry_count || 0) + 1;
      const blocked = retry >= config.maxRetries;
      const message = truncate(errorMessage(error), 2000);
      logger.warn(`🛑 任务失败 [${label}] (重试 ${retry}/${config.maxRetries}): ${message}`);
      try {
        await store.updateTask(filename, {
          nodeId: config.nodeId,
          token,
          allowedStatuses: ACTIVE_STATUS_LIST,
          patch: blocked
            ? {
                status: 'BLOCKED',
                retry_count: retry,
                last_error: message,
                blocked_reason: 'RETRY_LIMIT',
                lease_expires_at: null,
                heartbeat_at: null,
              }
            : {
                status: 'TODO',
                owner: null,
                retry_count: retry,
                last_error: message,
                lease_expires_at: null,
                heartbeat_at: null,
                branch: null,
                pr_branch: null,
                blocked_reason: null,
              },
        });
      } catch (updateError) {
        if (!(updateError instanceof FenceLostError) && !(updateError instanceof TaskNotActiveError)) {
          logger.error(`记录任务失败状态失败 [${label}]: ${errorMessage(updateError)}`);
        }
      }
      return;
    } finally {
      await stopHeartbeat();
      try {
        liveGuard?.close();
      } catch {
        // The guard is only a best-effort process control.
      }
      try {
        await removeManagedWorktree(worktreePath, config, logger);
      } catch (error) {
        logger.warn(`清理任务 Worktree 失败 (${worktreePath}): ${errorMessage(error)}`);
      }
    }
  }

  try {
    releaseDaemonLock = await acquireDirLock(config.daemonLockPath, {
      nodeId: config.nodeId,
      purpose: 'daemon',
      wait: false,
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) throwIfAborted(signal);

    await store.init({ allowStale: false });
    await mergeManager.init();
    const startupControl = await store.readSettings();
    started = true;
    logger.info(`🛡️ dsh-swarm 调度引擎启动 | node=${config.nodeId} | role=${config.nodeRole} | slots=${config.maxSlots}`);
    logger.info(`项目协同共享开关: ${startupControl.enabled ? '启用' : '禁用（仅对账，不抢新任务）'} | ai-state:${startupControl.path}`);
    logger.info(
      `分支: ${config.remote}/${config.mainBranch} → ${config.remote}/${config.stateBranch} | heartbeat=${config.heartbeatMs}ms lease=${config.leaseMs}ms poll=${config.pollMs}ms`,
    );
    logger.info(
      `角色亲和: 正常仅抢 ${config.nodeRole} 任务；活跃任务租约过期后允许跨角色兜底 | 实时越界监听: ${config.liveGuard ? '开启' : '关闭'}`,
    );
    if (mergeManager.ghAvailable === false) {
      logger.warn('GitHub CLI 不可用：任务仍会推分支并进入 WAITING_MERGE；合并回收将走 Git 证据对账。');
    }

    if (once) {
      await tick();
      await Promise.allSettled([...active.values()].map((slot) => slot.promise));
      return;
    }

    while (!signal?.aborted) {
      try {
        await tick();
      } catch (error) {
        if (isAbortError(error)) break;
        warnThrottled('tick', `调度轮询失败: ${errorMessage(error)}`, 30 * 1000);
      }
      try {
        await sleep(config.pollMs, signal || undefined);
      } catch (error) {
        if (isAbortError(error)) break;
        throw error;
      }
    }

    onAbort();
    if (active.size > 0) {
      logger.info(`等待 ${active.size} 个进行中的任务安全退出...`);
      await Promise.allSettled([...active.values()].map((slot) => slot.promise));
    }
  } catch (error) {
    if (error instanceof LockTimeoutError && error.code === 'ERR_LOCK_BUSY') {
      throw new LockTimeoutError(
        `本仓库已有 dsh-swarm daemon 在运行（${error.message}）。如确认是残留锁，请运行 dsh-swarm doctor。`,
        { code: 'ERR_DAEMON_BUSY' },
      );
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (started) logger.info('🛑 dsh-swarm 调度引擎已停止');
    if (releaseDaemonLock) await releaseDaemonLock();
  }
}

export { ACTIVE_STATUS_LIST, gateCommands };
