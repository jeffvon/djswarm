import { git } from './git.mjs';
import { runProcess } from './process.mjs';
import { probeGhAuth } from './gh.mjs';
import {
  SwarmError,
  errorMessage,
  truncate,
} from './util.mjs';
import {
  effectiveRisk,
  taskLabel,
} from './tasks.mjs';

function markerFor(task) {
  return `[dsh-swarm] ${taskLabel(task)}`;
}

function prTitle(task) {
  const prefix = `${markerFor(task)}: `;
  const budget = Math.max(20, 220 - prefix.length);
  return `${prefix}${truncate(task.title || '', budget)}`;
}

function prBody(task) {
  const paths = (task.locked_paths || []).map((p) => `- \`${p}\``).join('\n');
  return [
    '## dsh-swarm',
    '',
    `- 任务：\`${taskLabel(task)}\``,
    `- Claim token：\`${task.claim_token}\``,
    `- 风险：\`${effectiveRisk(task)}\``,
    `- 执行节点：\`${task.owner || '-'}\``,
    '',
    '### 写入范围',
    paths || '- (none)',
    '',
    '### 合并与回收',
    '',
    `提交与 PR 标题包含 marker \`${markerFor(task)}\`，用于合并后自动回收状态。`,
    '',
    '> 由 dsh-swarm 自动创建。高风险任务必须人工审阅；低风险任务仅在仓库启用 auto-merge 与分支保护时自动进入合并队列。',
  ].join('\n');
}

function findPrUrl(output) {
  const match = output.match(/https?:\/\/\S+/);
  return match ? match[0].replace(/[),.;]+$/, '') : null;
}

export class MergeManager {
  constructor({ config, store, logger }) {
    this.config = config;
    this.store = store;
    this.logger = logger;
    this.ghAvailable = null;
    this.ghChecked = false;
    this.inflight = new Map();
    this.throttle = new Map();
    this.lastMainFetch = 0;
    this.autoMergeThrottle = new Map();
  }

  async init() {
    if (!this.config.enableGitHub) {
      this.ghAvailable = false;
      return;
    }
    this.ghChecked = true;
    const ghBin = this.config.ghBin || 'gh';
    try {
      const result = await runProcess(ghBin, ['--version'], {
        cwd: this.config.repoRoot,
        timeoutMs: 15 * 1000,
      });
      if (result.code !== 0) {
        this.ghAvailable = false;
        return;
      }
      if (!(await probeGhAuth(ghBin))) {
        this.ghAvailable = false;
        this.logger?.warn(
          `GitHub CLI 已安装但尚未登录 (${ghBin})：分支仍会推送，但不会自动创建 PR/自动合并；请运行 "${ghBin} auth login" 或设置 GH_TOKEN 后重启 daemon。`,
        );
        return;
      }
      this.ghAvailable = true;
    } catch (error) {
      this.ghAvailable = false;
      this.logger?.warn(
        `未检测到可用的 GitHub CLI (${ghBin}): ${errorMessage(error)}。分支仍会推送，但不会自动创建 PR/自动合并；可设置 DSH_SWARM_GH=0 关闭该检查。`,
      );
    }
  }

  _warnThrottled(key, message, ms = 60 * 1000) {
    const now = Date.now();
    const last = this.throttle.get(key) || 0;
    if (now - last < ms) return;
    this.throttle.set(key, now);
    this.logger?.warn(message);
  }

  async _gh(args, { allowFailure = false } = {}) {
    const result = await runProcess(this.config.ghBin || 'gh', args, {
      cwd: this.config.repoRoot,
      timeoutMs: 60 * 1000,
    });
    if (result.code !== 0 && !allowFailure) {
      const detail = truncate((result.stderr || result.stdout || '').trim(), 2000);
      throw new SwarmError(`gh ${args.join(' ')} 失败 (exit ${result.code})${detail ? `\n${detail}` : ''}`);
    }
    return result;
  }

  async listPullRequests(branch) {
    if (!this.ghAvailable) return null;
    try {
      const result = await this._gh([
        'pr',
        'list',
        '--head',
        branch,
        '--state',
        'all',
        '--limit',
        '10',
        '--json',
        'state,mergedAt,url,number,title',
      ]);
      const parsed = JSON.parse(result.stdout.trim() || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      this._warnThrottled(`list:${branch}`, `查询 PR 失败 (${branch}): ${errorMessage(error)}`);
      return null;
    }
  }

  async remoteBranchState(branch) {
    const result = await git(['ls-remote', '--exit-code', '--heads', this.config.remote, branch], {
      cwd: this.config.repoRoot,
      allowFailure: true,
      timeoutMs: 60 * 1000,
    });
    if (result.code === 0 && result.stdout.trim()) return 'exists';
    if (result.code === 2) return 'missing';
    this._warnThrottled(`lsremote:${branch}`, `检查远程分支失败 (${branch})`);
    return 'unknown';
  }

  async fetchMain({ force = false } = {}) {
    if (!force && Date.now() - this.lastMainFetch < 5000) return true;
    const result = await git(
      ['fetch', '--prune', this.config.remote, `+refs/heads/${this.config.mainBranch}:refs/remotes/${this.config.remote}/${this.config.mainBranch}`],
      { cwd: this.config.repoRoot, allowFailure: true, timeoutMs: 120 * 1000 },
    );
    if (result.code !== 0) {
      this._warnThrottled('fetch-main', `刷新 ${this.config.mainBranch} 失败，无法进行 Git 侧合并对账`);
      return false;
    }
    this.lastMainFetch = Date.now();
    return true;
  }

  async isMergedByGit(task, { forceFetch = false } = {}) {
    if (!(await this.fetchMain({ force: forceFetch }))) return false;
    const mainRef = `refs/remotes/${this.config.remote}/${this.config.mainBranch}`;
    if (task.commit_sha) {
      const ancestor = await git(['merge-base', '--is-ancestor', task.commit_sha, mainRef], {
        cwd: this.config.repoRoot,
        allowFailure: true,
      });
      if (ancestor.code === 0) return true;
    }
    const marker = markerFor(task);
    const markerResult = await git(
      ['log', mainRef, '-n', '1', '--fixed-strings', '--grep', marker, '--format=%H'],
      { cwd: this.config.repoRoot, allowFailure: true },
    );
    if (markerResult.code === 0 && markerResult.stdout.trim()) return true;
    const label = taskLabel(task);
    // Tolerate manual squash/merge commits whose subject kept the task label
    // but not the exact automatic marker. This is a last-resort fallback.
    const labelResult = await git(
      ['log', mainRef, '-n', '1', '--fixed-strings', '--grep', label, '--format=%H'],
      { cwd: this.config.repoRoot, allowFailure: true },
    );
    return labelResult.code === 0 && Boolean(labelResult.stdout.trim());
  }

  async _markMerged(task, filename, { mergeUrl = null, mergedAt = Date.now() } = {}) {
    const result = await this.store.updateIfStatus(filename, {
      expectedStatuses: ['WAITING_MERGE'],
      expectedBranch: task.pr_branch || task.branch || null,
      patch: {
        status: 'DONE',
        merged_at: mergedAt,
        merge_url: mergeUrl || task.pr_url || null,
        lease_expires_at: null,
        heartbeat_at: null,
        last_error: null,
        merged_by: this.config.nodeId,
      },
    });
    if (result.updated) {
      this.logger?.info(`🎉 任务 [${taskLabel(task)}] 已合并，状态回收为 DONE`);
    }
    return result.updated;
  }

  async _block(task, filename, reason, { prUrl = null } = {}) {
    const result = await this.store.updateIfStatus(filename, {
      expectedStatuses: ['WAITING_MERGE'],
      expectedBranch: task.pr_branch || task.branch || null,
      patch: {
        status: 'BLOCKED',
        last_error: truncate(reason, 2000),
        blocked_reason: 'PR_CLOSED_OR_MISSING',
        pr_url: prUrl || task.pr_url || null,
        lease_expires_at: null,
        heartbeat_at: null,
      },
    });
    if (result.updated) {
      this.logger?.warn(`🛑 任务 [${taskLabel(task)}] 进入 BLOCKED: ${reason}`);
    }
    return result.updated;
  }

  async _recordPr(task, filename, pr) {
    const patch = {};
    if (pr.url && pr.url !== task.pr_url) patch.pr_url = pr.url;
    if (pr.number !== undefined && pr.number !== task.pr_number) patch.pr_number = pr.number;
    if (Object.keys(patch).length === 0) return task;
    const result = await this.store.updateIfStatus(filename, {
      expectedStatuses: ['WAITING_MERGE'],
      expectedBranch: task.pr_branch || task.branch || null,
      patch,
    });
    return result.updated ? result.task : task;
  }

  async _requestAutoMerge(task, filename, pr) {
    if (!this.config.autoMerge || effectiveRisk(task) !== 'LOW') return;
    if (!pr?.url || pr.state !== 'OPEN') return;
    if (task.auto_merge_requested_at) return;
    const key = filename;
    const now = Date.now();
    const last = this.autoMergeThrottle.get(key) || 0;
    if (now - last < 5 * 60 * 1000) return;
    this.autoMergeThrottle.set(key, now);

    const result = await this._gh(['pr', 'merge', pr.url, '--auto', '--squash'], { allowFailure: true });
    if (result.code === 0) {
      const update = await this.store.updateIfStatus(filename, {
        expectedStatuses: ['WAITING_MERGE'],
        expectedBranch: task.pr_branch || task.branch || null,
        patch: { auto_merge_requested_at: Date.now() },
      });
      if (update.updated) {
        this.logger?.info(`✅ 低风险任务 [${taskLabel(task)}] 已进入自动合并队列: ${pr.url}`);
      }
    } else {
      const detail = truncate(`${result.stderr || ''}\n${result.stdout || ''}`.trim(), 1000);
      this.logger?.warn(
        `无法为 [${taskLabel(task)}] 开启自动合并（检查 auto-merge 开关与分支保护）: ${detail || 'gh pr merge 失败'}`,
      );
    }
  }

  async _createPullRequest(task, filename, branch) {
    let url = null;
    try {
      const result = await this._gh([
        'pr',
        'create',
        '--base',
        this.config.mainBranch,
        '--head',
        branch,
        '--title',
        prTitle(task),
        '--body',
        prBody(task),
      ]);
      url = findPrUrl(result.stdout.trim());
    } catch (error) {
      // A concurrent node may have created it between list and create.
      const existing = await this.listPullRequests(branch);
      if (existing?.length) return existing[0];
      this._warnThrottled(`create:${branch}`, `创建 PR 失败 (${branch}): ${errorMessage(error)}`);
      return null;
    }
    if (!url) {
      const existing = await this.listPullRequests(branch);
      return existing?.[0] || null;
    }
    this.logger?.info(`📬 已创建 PR: ${url}`);
    return { url, state: 'OPEN', number: undefined, title: prTitle(task) };
  }

  async _ensureTask(task, filename, { force = false, fetchMainForFallback = true } = {}) {
    if (task.status !== 'WAITING_MERGE') return false;
    const branch = task.pr_branch || task.branch;
    if (!branch) {
      await this._block(task, filename, 'WAITING_MERGE 任务缺少分支信息');
      return true;
    }

    if (!this.config.enableGitHub) {
      const merged = await this.isMergedByGit(task, { forceFetch: force });
      if (merged) await this._markMerged(task, filename, {});
      return merged;
    }

    if (this.ghAvailable === false) {
      const merged = await this.isMergedByGit(task, { forceFetch: force });
      if (merged) await this._markMerged(task, filename, {});
      return merged;
    }

    let prs = await this.listPullRequests(branch);
    if (prs === null) {
      // GitHub unavailable/offline: still allow Git-side reconciliation.
      const merged = await this.isMergedByGit(task, { forceFetch: force });
      if (merged) await this._markMerged(task, filename, {});
      return merged;
    }

    let pr = prs[0] || null;
    if (pr?.state === 'MERGED') {
      await this._markMerged(task, filename, {
        mergeUrl: pr.url,
        mergedAt: pr.mergedAt ? Date.parse(pr.mergedAt) : Date.now(),
      });
      return true;
    }

    if (!pr) {
      const merged = await this.isMergedByGit(task, { forceFetch: fetchMainForFallback || force });
      if (merged) {
        await this._markMerged(task, filename, {});
        return true;
      }
      const remoteState = await this.remoteBranchState(branch);
      if (remoteState === 'missing') {
        await this._block(task, filename, `远程分支不存在且没有已合并证据: ${branch}`);
        return true;
      }
      if (remoteState === 'unknown') return false;
      pr = await this._createPullRequest(task, filename, branch);
      if (!pr) return false;
    }

    if (pr.state === 'CLOSED') {
      await this._block(task, filename, `PR 已关闭但未合并: ${pr.url || branch}`, { prUrl: pr.url });
      return true;
    }

    let updatedTask = await this._recordPr(task, filename, pr);
    await this._requestAutoMerge(updatedTask, filename, pr);
    return true;
  }

  async ensureTask(task, filename, { force = false } = {}) {
    if (task.status !== 'WAITING_MERGE') return false;
    if (this.inflight.has(filename)) return this.inflight.get(filename);
    const promise = (async () => {
      try {
        return await this._ensureTask(task, filename, { force, fetchMainForFallback: true });
      } catch (error) {
        this._warnThrottled(`ensure:${filename}`, `PR/合并对账失败 [${taskLabel(task)}]: ${errorMessage(error)}`);
        return false;
      } finally {
        this.inflight.delete(filename);
      }
    })();
    this.inflight.set(filename, promise);
    return promise;
  }

  async reconcileTask(task, filename) {
    if (task.status !== 'WAITING_MERGE') return;
    const last = this.throttle.get(`reconcile:${filename}`) || 0;
    const now = Date.now();
    if (now - last < this.config.mergeCheckMs) return;
    this.throttle.set(`reconcile:${filename}`, now);
    await this.ensureTask(task, filename, { force: false });
  }

  async reconcileWaiting(tasks) {
    const waiting = tasks.filter((item) => item.task?.status === 'WAITING_MERGE');
    if (waiting.length === 0) return;
    await this.fetchMain();
    for (const item of waiting) {
      await this.reconcileTask(item.task, item.filename);
    }
  }
}

export { markerFor, prTitle };
