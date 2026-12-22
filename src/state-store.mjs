import fs from 'node:fs';
import path from 'node:path';
import {
  FenceLostError,
  GitError,
  SwarmError,
  TaskNotActiveError,
  TaskValidationError,
  atomicWriteFile,
  atomicWriteJson,
  isSafeRepoPath,
  normalizePosixPath,
  sleep,
  truncate,
} from './util.mjs';
import { ensureLocalExclude, git, listWorktrees, parseNullSeparated, resolveGitIdentity } from './git.mjs';
import { acquireDirLock } from './locks.mjs';
import {
  ACTIVE_STATUSES,
  canonicalTaskFilename,
  effectiveRisk,
  isClaimable,
  isDependencySatisfied,
  isLeaseTakeover,
  prepareTask,
  riskEscalationReason,
  roleMatches,
  taskKey,
  taskLabel,
} from './tasks.mjs';

const STATE_LOCK_TIMEOUT_MS = 5 * 60 * 1000;
const CAS_ATTEMPTS = 8;
const PROJECT_CONFIG_PATH = '.ai-sync/config.json';

function isPushRejected(result) {
  const text = `${result.stdout}\n${result.stderr}`.toLowerCase();
  return (
    text.includes('[rejected]') ||
    text.includes('[remote rejected]') ||
    text.includes('non-fast-forward') ||
    text.includes('fetch first') ||
    text.includes('stale info') ||
    text.includes('cannot lock ref') ||
    text.includes('failed to update ref')
  );
}

function taskFilePath(filename) {
  if (typeof filename !== 'string' || !filename.endsWith('.json') || filename !== path.basename(filename)) {
    throw new SwarmError(`非法任务文件名: ${filename}`);
  }
  return `.ai-sync/tasks/${filename}`;
}

function assertPatchSafe(patch) {
  const forbidden = ['id', 'req_id', 'title', 'locked_paths', 'claim_token'];
  for (const field of forbidden) {
    if (Object.hasOwn(patch, field)) {
      throw new SwarmError(`内部错误：不能通过状态补丁修改 ${field}`);
    }
  }
}

export class StateStore {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
    this.identityArgs = [];
    this.identityEnsured = false;
    this.excludeEnsured = false;
    this.initialized = false;
  }

  async _ensurePrereqs() {
    if (!this.excludeEnsured) {
      await ensureLocalExclude(this.config.repoRoot, `${path.basename(this.config.localRoot)}/`);
      this.excludeEnsured = true;
    }
    if (!this.identityEnsured) {
      const identity = await resolveGitIdentity(this.config.repoRoot);
      this.identityArgs = identity.args;
      this.identityEnsured = true;
    }
  }

  async init({ allowStale = false } = {}) {
    await this._ensurePrereqs();
    if (!this.initialized) {
      await this._lock(async () => {
        await this._syncToState({ requireRemote: !allowStale, allowStale });
      });
      this.initialized = true;
    }
    return this;
  }

  async _lock(fn, { onWait } = {}) {
    const release = await acquireDirLock(this.config.stateLockPath, {
      nodeId: this.config.nodeId,
      purpose: 'state-worktree',
      timeoutMs: STATE_LOCK_TIMEOUT_MS,
      onWait: onWait || ((owner) => this.logger?.info(`等待状态锁: ${owner?.nodeId || owner?.pid || '未知'}`)),
    });
    try {
      return await fn();
    } finally {
      await release();
    }
  }

  async _resolveStateRef({ requireRemote = true, allowStale = false } = {}) {
    const { remote, stateBranch, repoRoot } = this.config;
    const fetch = await git(
      ['fetch', '--prune', remote, `+refs/heads/${stateBranch}:refs/remotes/${remote}/${stateBranch}`],
      { cwd: repoRoot, allowFailure: true, timeoutMs: 120 * 1000 },
    );
    if (fetch.code === 0) {
      return { ref: `refs/remotes/${remote}/${stateBranch}`, remote: true };
    }

    const remoteRef = `refs/remotes/${remote}/${stateBranch}`;
    const localRef = `refs/heads/${stateBranch}`;
    if (!requireRemote || allowStale) {
      const existing = await git(['rev-parse', '--verify', remoteRef], {
        cwd: repoRoot,
        allowFailure: true,
      });
      if (existing.code === 0) {
        this.logger?.warn(`无法从 ${remote} 刷新 ${stateBranch}，使用上次同步的本地引用`);
        return { ref: remoteRef, remote: false };
      }
      const local = await git(['rev-parse', '--verify', localRef], {
        cwd: repoRoot,
        allowFailure: true,
      });
      if (local.code === 0) {
        this.logger?.warn(`远程分支 ${remote}/${stateBranch} 不可用，使用本地 ${stateBranch} 分支`);
        return { ref: localRef, remote: false };
      }
    }

    const detail = truncate((fetch.stderr || fetch.stdout || '').trim(), 1200);
    throw new SwarmError(
      `无法从 ${remote} 获取状态分支 ${stateBranch}。\n` +
        `请确认远程分支已经创建：git push -u ${remote} ${this.config.mainBranch} ${stateBranch}\n` +
        (detail ? `${detail}` : ''),
      { code: 'ERR_STATE_BRANCH_UNAVAILABLE' },
    );
  }

  async _ensureStateWorktree(ref) {
    const { stateDir, repoRoot, localRoot } = this.config;
    const exists = await fs.promises.access(stateDir).then(() => true, () => false);
    if (exists) {
      const check = await git(['rev-parse', '--is-inside-work-tree'], {
        cwd: stateDir,
        allowFailure: true,
      });
      if (check.code !== 0 || check.stdout.trim() !== 'true') {
        throw new SwarmError(
          `状态目录存在但不是有效的 Git Worktree: ${stateDir}\n请运行 dsh-swarm doctor --force 清理后重试`,
          { code: 'ERR_STATE_DIR_OCCUPIED' },
        );
      }
      const registered = await listWorktrees(repoRoot);
      const stateRealPath = await fs.promises.realpath(stateDir).catch(() => path.resolve(stateDir));
      let found = false;
      for (const item of registered) {
        const itemRealPath = await fs.promises.realpath(item.path).catch(() => path.resolve(item.path));
        if (itemRealPath === stateRealPath) {
          found = true;
          break;
        }
      }
      if (!found) {
        throw new SwarmError(
          `状态目录不是由当前仓库注册的 Worktree: ${stateDir}\n请运行 dsh-swarm doctor --force 清理后重试`,
          { code: 'ERR_STATE_DIR_OCCUPIED' },
        );
      }
    } else {
      await fs.promises.mkdir(localRoot, { recursive: true });
      const add = await git(['worktree', 'add', '--detach', stateDir, ref], {
        cwd: repoRoot,
        allowFailure: true,
      });
      if (add.code !== 0) {
        const detail = truncate((add.stderr || add.stdout || '').trim(), 2000);
        throw new GitError(`创建状态 Worktree 失败: ${stateDir}${detail ? `\n${detail}` : ''}`);
      }
    }

    const reset = await git(['reset', '--hard', ref], {
      cwd: stateDir,
      allowFailure: true,
    });
    if (reset.code !== 0) {
      const detail = truncate((reset.stderr || reset.stdout || '').trim(), 2000);
      throw new GitError(`同步状态 Worktree 失败${detail ? `\n${detail}` : ''}`);
    }
    await git(['clean', '-fd'], { cwd: stateDir, allowFailure: true });
  }

  async _syncToState({ requireRemote = true, allowStale = false } = {}) {
    await this._ensurePrereqs();
    const resolved = await this._resolveStateRef({ requireRemote, allowStale });
    await this._ensureStateWorktree(resolved.ref);
    return resolved;
  }

  async _readTaskUnlocked(filename) {
    const abs = path.join(this.config.stateDir, taskFilePath(filename));
    let raw;
    try {
      raw = await fs.promises.readFile(abs, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new SwarmError(`任务文件不存在: ${filename}`);
      }
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new TaskValidationError(`任务 ${filename} 不是合法 JSON: ${error.message}`);
    }
    const task = prepareTask(parsed);
    return { filename, task, raw };
  }

  async _readAllTasksUnlocked({ includeInvalid = false } = {}) {
    const dir = path.join(this.config.stateDir, '.ai-sync/tasks');
    let entries;
    try {
      entries = await fs.promises.readdir(dir);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }

    const tasks = [];
    for (const filename of entries.filter((name) => name.endsWith('.json')).sort()) {
      try {
        const { task, raw } = await this._readTaskUnlocked(filename);
        tasks.push({ filename, task, raw });
      } catch (error) {
        if (includeInvalid) {
          tasks.push({ filename, error: error.message, task: null, raw: null });
        }
      }
    }
    return tasks;
  }

  async _commitAndPush(paths, message) {
    const relPaths = paths.map((p) => normalizePosixPath(p));
    await git(['add', '--force', '--', ...relPaths], { cwd: this.config.stateDir });
    const staged = parseNullSeparated(
      (await git(['diff', '--cached', '--name-only', '-z'], { cwd: this.config.stateDir })).stdout,
    );
    if (!staged.length) throw new SwarmError('状态提交没有产生任何变更');
    const unexpected = staged.filter((file) => !relPaths.includes(file));
    if (unexpected.length > 0) {
      throw new SwarmError(`状态工作区包含意外暂存文件: ${unexpected.join(', ')}`);
    }

    await git([...this.identityArgs, 'commit', '-m', message], {
      cwd: this.config.stateDir,
      allowFailure: false,
    });

    const push = await git(
      ['push', '--porcelain', this.config.remote, `HEAD:refs/heads/${this.config.stateBranch}`],
      { cwd: this.config.stateDir, allowFailure: true, timeoutMs: 120 * 1000 },
    );
    if (push.code !== 0) {
      if (isPushRejected(push)) return { pushed: false, rejected: true };
      const detail = truncate(`${push.stderr || ''}\n${push.stdout || ''}`.trim(), 3000);
      throw new GitError(`推送状态分支失败${detail ? `\n${detail}` : ''}`);
    }
    return { pushed: true, rejected: false };
  }

  async readTasks({ allowStale = false } = {}) {
    return this._lock(async () => {
      await this._syncToState({ requireRemote: !allowStale, allowStale });
      return this._readAllTasksUnlocked({ includeInvalid: true });
    });
  }


  async _readSettingsUnlocked() {
    const abs = path.join(this.config.stateDir, PROJECT_CONFIG_PATH);
    let raw;
    try {
      raw = await fs.promises.readFile(abs, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { enabled: true, exists: false, path: PROJECT_CONFIG_PATH, raw: null, data: null };
      }
      throw error;
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      throw new SwarmError(
        `项目协同配置文件不是合法 JSON: ${PROJECT_CONFIG_PATH}\n${error.message}`,
      );
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new SwarmError(`项目协同配置必须是 JSON 对象: ${PROJECT_CONFIG_PATH}`);
    }
    if (typeof data.enabled !== 'boolean') {
      throw new SwarmError(`项目协同配置的 enabled 必须是 true/false: ${PROJECT_CONFIG_PATH}`);
    }
    return { enabled: data.enabled, exists: true, path: PROJECT_CONFIG_PATH, raw, data };
  }

  async readSettings({ allowStale = false } = {}) {
    return this._lock(async () => {
      await this._syncToState({ requireRemote: !allowStale, allowStale });
      return this._readSettingsUnlocked();
    });
  }

  async readProjectState({ allowStale = false } = {}) {
    return this._lock(async () => {
      await this._syncToState({ requireRemote: !allowStale, allowStale });
      return {
        tasks: await this._readAllTasksUnlocked({ includeInvalid: true }),
        settings: await this._readSettingsUnlocked(),
      };
    });
  }

  /**
   * Update the shared project switch on ai-state. Last writer wins after a
   * normal fetch/reapply on push rejection; this is intentional for an
   * operator-controlled toggle rather than a task claim.
   */
  async setProjectEnabled({ enabled, nodeId }) {
    if (typeof enabled !== 'boolean') {
      throw new SwarmError('项目协同开关必须是布尔值');
    }
    const abs = path.join(this.config.stateDir, PROJECT_CONFIG_PATH);
    return this._lock(async () => {
      for (let attempt = 1; attempt <= CAS_ATTEMPTS; attempt += 1) {
        await this._syncToState({ requireRemote: true });
        const current = await this._readSettingsUnlocked();
        if (current.exists && current.enabled === enabled) {
          return { updated: false, enabled, settings: current };
        }
        const next = {
          ...(current.data || {}),
          enabled,
          updated_at: Date.now(),
          updated_by: nodeId,
        };
        await atomicWriteJson(abs, next);
        const commit = await this._commitAndPush(
          [PROJECT_CONFIG_PATH],
          `control(${enabled ? 'enable' : 'disable'}): project shared switch`,
        );
        if (commit.pushed) {
          return {
            updated: true,
            enabled,
            settings: {
              enabled,
              exists: true,
              path: PROJECT_CONFIG_PATH,
              raw: `${JSON.stringify(next, null, 2)}\n`,
              data: next,
            },
          };
        }
        await sleep(40 + Math.floor(Math.random() * 120));
      }
      throw new SwarmError('更新项目协同开关冲突重试超限');
    });
  }

  async _readMessagesUnlocked() {
    const dir = path.join(this.config.stateDir, '.ai-sync/messages');
    let entries;
    try {
      entries = await fs.promises.readdir(dir);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const messages = [];
    for (const filename of entries.filter((name) => name.endsWith('.json')).sort()) {
      const relative = `.ai-sync/messages/${filename}`;
      try {
        const raw = await fs.promises.readFile(path.join(dir, filename), 'utf8');
        const message = JSON.parse(raw);
        messages.push({ filename, path: relative, message, raw, error: null });
      } catch (error) {
        messages.push({ filename, path: relative, message: null, raw: null, error: error.message });
      }
    }
    return messages;
  }

  async readMessages({ allowStale = false } = {}) {
    return this._lock(async () => {
      await this._syncToState({ requireRemote: !allowStale, allowStale });
      return this._readMessagesUnlocked();
    });
  }

  async claim(filename, { nodeId, nodeRole = 'ALL', leaseMs, now = Date.now(), onRetry } = {}) {
    const relPath = taskFilePath(filename);
    return this._lock(async () => {
      for (let attempt = 1; attempt <= CAS_ATTEMPTS; attempt += 1) {
        await this._syncToState({ requireRemote: true });
        let current;
        try {
          current = await this._readTaskUnlocked(filename);
        } catch (error) {
          if (error instanceof TaskValidationError) throw error;
          throw error;
        }
        const task = current.task;
        const nowMs = Date.now();
        const leaseExpired = isLeaseTakeover(task, nowMs);
        if (!isClaimable(task, nowMs)) return { claimed: false, task };
        if (!roleMatches(task, nodeRole) && !leaseExpired) {
          return { claimed: false, task, roleMismatch: true };
        }
        const all = await this._readAllTasksUnlocked();
        const done = new Set();
        for (const item of all) {
          if (item.task?.status === 'DONE') {
            done.add(item.task.id);
            done.add(taskKey(item.task));
            done.add(`${item.task.req_id}-${item.task.id}`);
          }
        }
        if ((task.depends_on || []).some((dep) => !isDependencySatisfied(dep, done, task))) {
          return { claimed: false, task, waitingForDependency: true };
        }

        const token = task.claim_token + 1;
        let next = {
          ...task,
          status: 'CLAIMED',
          owner: nodeId,
          claim_token: token,
          claimed_at: nowMs,
          heartbeat_at: nowMs,
          lease_expires_at: nowMs + leaseMs,
          last_heartbeat_at: nowMs,
          claimer_role: nodeRole,
          updated_at: nowMs,
        };
        if (leaseExpired) {
          next.taken_over_at = nowMs;
          next.taken_over_from = task.owner || null;
          if (!roleMatches(task, nodeRole)) {
            next.failover = true;
            next.failover_from = task.role || null;
          }
        }

        const risk = effectiveRisk(task);
        if (risk === 'HIGH' && task.risk_level !== 'HIGH') {
          next = {
            ...next,
            risk_level: 'HIGH',
            risk_escalated: true,
            risk_escalation_reason: riskEscalationReason(task),
          };
        }
        next = prepareTask(next);
        await atomicWriteJson(path.join(this.config.stateDir, relPath), next);
        try {
          const commit = await this._commitAndPush(
            [relPath],
            `claim(${taskLabel(next)}): t${token}`,
          );
          if (commit.pushed) return { claimed: true, task: next, filename };
        } catch (error) {
          if (error instanceof FenceLostError) throw error;
          throw error;
        }

        onRetry?.(attempt);
        await sleep(40 + Math.floor(Math.random() * 120));
      }
      this.logger?.warn(`抢单冲突重试达上限: ${filename}`);
      return { claimed: false, conflict: true };
    });
  }

  async _updateWithGuard(filename, guard, patch, commitMessage) {
    assertPatchSafe(patch);
    const relPath = taskFilePath(filename);
    return this._lock(async () => {
      for (let attempt = 1; attempt <= CAS_ATTEMPTS; attempt += 1) {
        await this._syncToState({ requireRemote: true });
        const current = await this._readTaskUnlocked(filename);
        const guardResult = guard(current.task);
        if (!guardResult.allowed) {
          return { updated: false, reason: guardResult.reason, task: current.task };
        }
        const next = prepareTask({
          ...current.task,
          ...patch,
          updated_at: Date.now(),
        });
        await atomicWriteJson(path.join(this.config.stateDir, relPath), next);
        const commit = await this._commitAndPush([relPath], commitMessage(next, current.task));
        if (commit.pushed) return { updated: true, task: next };
        await sleep(40 + Math.floor(Math.random() * 120));
      }
      throw new SwarmError(`更新任务状态冲突重试超限: ${filename}`);
    });
  }

  async updateTask(filename, { nodeId, token, patch, allowedStatuses = null } = {}) {
    if (!Number.isInteger(token)) throw new SwarmError('updateTask 需要 claim token');
    const result = await this._updateWithGuard(
      filename,
      (current) => {
        if (current.claim_token !== token || current.owner !== nodeId) {
          return { allowed: false, reason: 'fenced' };
        }
        if (allowedStatuses && !allowedStatuses.includes(current.status)) {
          return { allowed: false, reason: 'inactive' };
        }
        return { allowed: true };
      },
      patch,
      (next) => `state(${taskLabel(next)}): ${patch.status || 'heartbeat'}`,
    );
    if (!result.updated) {
      if (result.reason === 'fenced') {
        throw new FenceLostError(`任务 ${filename} 的租约已被接管（owner/token 已过期）`);
      }
      throw new TaskNotActiveError(`任务 ${filename} 当前状态 ${result.task?.status} 已不可更新`);
    }
    return result.task;
  }

  async updateIfStatus(filename, { expectedStatuses = ['WAITING_MERGE'], expectedBranch = null, patch } = {}) {
    const result = await this._updateWithGuard(
      filename,
      (current) => {
        if (!expectedStatuses.includes(current.status)) {
          return { allowed: false, reason: 'status' };
        }
        if (expectedBranch && current.pr_branch !== expectedBranch && current.branch !== expectedBranch) {
          return { allowed: false, reason: 'branch' };
        }
        return { allowed: true };
      },
      patch,
      (next) => `state(${taskLabel(next)}): ${patch.status || 'reconcile'}`,
    );
    return result;
  }

  async assertFence(filename, { nodeId, token, allowedStatuses = null } = {}) {
    return this._lock(async () => {
      await this._syncToState({ requireRemote: true });
      const { task } = await this._readTaskUnlocked(filename);
      if (task.claim_token !== token || task.owner !== nodeId) {
        throw new FenceLostError(`任务 ${filename} 的租约已被接管`);
      }
      if (allowedStatuses && !allowedStatuses.includes(task.status)) {
        throw new TaskNotActiveError(`任务 ${filename} 当前状态 ${task.status} 已不可继续`);
      }
      return task;
    });
  }

  async recordMessageAndBlock(filename, { nodeId, token, messageFile, content, reason } = {}) {
    const relTaskPath = taskFilePath(filename);
    const relMessagePath = normalizePosixPath(messageFile);
    if (!relMessagePath.startsWith('.ai-sync/messages/') || !relMessagePath.endsWith('.json')) {
      throw new SwarmError(`契约消息路径非法: ${messageFile}`);
    }
    if (!isSafeRepoPath(relMessagePath)) throw new SwarmError(`契约消息路径非法: ${messageFile}`);

    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      throw new SwarmError(`Worker 生成的澄清消息不是合法 JSON: ${error.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SwarmError('Worker 生成的澄清消息必须是 JSON 对象');
    }

    return this._lock(async () => {
      for (let attempt = 1; attempt <= CAS_ATTEMPTS; attempt += 1) {
        await this._syncToState({ requireRemote: true });
        const current = await this._readTaskUnlocked(filename);
        if (current.task.claim_token !== token || current.task.owner !== nodeId) {
          throw new FenceLostError(`任务 ${filename} 的租约已被接管`);
        }
        if (!ACTIVE_STATUSES.has(current.task.status)) {
          throw new TaskNotActiveError(`任务 ${filename} 当前状态 ${current.task.status} 已不可记录消息`);
        }
        const next = prepareTask({
          ...current.task,
          status: 'BLOCKED',
          blocked_reason: 'CLARIFICATION_REQUESTED',
          clarification_message: relMessagePath,
          // v1 compatibility field; status and docs prefer clarification_message.
          contract_message: relMessagePath,
          last_error: truncate(reason || 'Worker 请求 PM 澄清需求', 2000),
          lease_expires_at: null,
          heartbeat_at: null,
          updated_at: Date.now(),
        });
        const enrichedMessage = {
          ...parsed,
          req_id: parsed.req_id ?? current.task.req_id,
          task_id: parsed.task_id ?? current.task.id,
          source_task: parsed.source_task ?? taskLabel(current.task),
          source_node: parsed.source_node ?? nodeId,
          source_claim_token: parsed.source_claim_token ?? token,
          received_at: parsed.received_at ?? Date.now(),
        };
        await atomicWriteJson(path.join(this.config.stateDir, relTaskPath), next);
        await atomicWriteFile(
          path.join(this.config.stateDir, relMessagePath),
          `${JSON.stringify(enrichedMessage, null, 2)}\n`,
        );
        const commit = await this._commitAndPush(
          [relTaskPath, relMessagePath],
          `message(${taskLabel(next)}): clarification requested`,
        );
        if (commit.pushed) return next;
        await sleep(40 + Math.floor(Math.random() * 120));
      }
      throw new SwarmError(`记录契约消息冲突重试超限: ${filename}`);
    });
  }
}

export { taskFilePath, canonicalTaskFilename };
