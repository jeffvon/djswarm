import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageError } from './util.mjs';
import { NODE_ROLES } from './tasks.mjs';
import { runProcess } from './process.mjs';
import { readNodeConfigFile, readGlobalNodeConfig } from './node-config.mjs';
import { fileURLToPath } from 'node:url';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_AGENT_COMMAND = `node ${JSON.stringify(path.join(PACKAGE_ROOT, 'bin', 'dsh-worker.mjs'))}`;

function intEnv(env, name, fallback, { min = 0, allowZero = true } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || (!allowZero && value === 0)) {
    throw new UsageError(`环境变量 ${name} 必须是不小于 ${min} 的整数，当前值: ${raw}`);
  }
  return value;
}

function boolEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())) return true;
  if (['0', 'false', 'no', 'off'].includes(raw.toLowerCase())) return false;
  throw new UsageError(`环境变量 ${name} 必须是 0/1 或 true/false，当前值: ${raw}`);
}

function branchName(value, name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)) {
    throw new UsageError(`${name} 不是合法的 Git 分支名: ${value}`);
  }
  return value;
}

function canonicalPath(value) {
  const absolute = path.resolve(value);
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

export function createConfig({ repoRoot, env = process.env, overrides = {} } = {}) {
  const root = canonicalPath(repoRoot || env.DSH_SWARM_REPO || process.cwd());
  const localRoot = path.resolve(overrides.localRoot ?? path.join(root, '.dsh-swarm'));
  const nodeConfig = readNodeConfigFile(path.join(localRoot, 'node.json'));
  const globalIdentity = readGlobalNodeConfig(env);
  const maxSlots = overrides.maxSlots
    ?? intEnv(env, 'DSH_MAX_SLOTS', nodeConfig?.maxSlots ?? globalIdentity?.maxSlots ?? 2, { min: 1, allowZero: false });
  if (!Number.isInteger(maxSlots) || maxSlots < 1) {
    throw new UsageError(`DSH_MAX_SLOTS/节点配置的写槽位必须是大于 0 的整数: ${maxSlots}`);
  }
  const heartbeatMs = overrides.heartbeatMs ?? intEnv(env, 'DSH_SWARM_HEARTBEAT_MS', 5 * 60 * 1000, { min: 1 });
  const leaseMs = overrides.leaseMs ?? intEnv(env, 'DSH_SWARM_LEASE_MS', 15 * 60 * 1000, { min: 2 });
  if (leaseMs <= heartbeatMs) {
    throw new UsageError('租约时间必须大于心跳间隔，否则任务会不断被判定为过期');
  }

  const rawNodeRole = overrides.nodeRole
    ?? (env.DSH_NODE_ROLE || nodeConfig?.nodeRole || globalIdentity?.nodeRole || 'ALL');
  const nodeRole = String(rawNodeRole).trim().toUpperCase();
  if (!NODE_ROLES.includes(nodeRole)) {
    throw new UsageError(
      `DSH_NODE_ROLE 必须是 ${NODE_ROLES.join(' / ')}，当前值: ${rawNodeRole}`,
    );
  }

  const projectGh = path.join(localRoot, 'bin', process.platform === 'win32' ? 'gh.exe' : 'gh');
  const config = {
    repoRoot: root,
    reloadCommand: 'dsh-swarm',
    mainBranch: branchName(overrides.mainBranch ?? env.DSH_SWARM_MAIN_BRANCH ?? 'main', 'DSH_SWARM_MAIN_BRANCH'),
    stateBranch: branchName(overrides.stateBranch ?? env.DSH_SWARM_STATE_BRANCH ?? 'ai-state', 'DSH_SWARM_STATE_BRANCH'),
    remote: overrides.remote ?? env.DSH_SWARM_REMOTE ?? 'origin',
    nodeId: overrides.nodeId ?? (env.DSH_NODE_ID || nodeConfig?.nodeId || globalIdentity?.nodeId || os.hostname()),
    nodeRole,
    maxSlots,
    heartbeatMs,
    leaseMs,
    pollMs: overrides.pollMs ?? intEnv(env, 'DSH_SWARM_POLL_MS', 10 * 1000, { min: 50 }),
    mergeCheckMs: overrides.mergeCheckMs ?? intEnv(env, 'DSH_SWARM_MERGE_CHECK_MS', 60 * 1000, { min: 1000 }),
    maxRetries: overrides.maxRetries ?? intEnv(env, 'DSH_SWARM_MAX_RETRIES', 3, { min: 1, allowZero: false }),
    workerTimeoutMs: overrides.workerTimeoutMs ?? intEnv(env, 'DSH_SWARM_WORKER_TIMEOUT_MS', 60 * 60 * 1000, { min: 0 }),
    gateTimeoutMs: overrides.gateTimeoutMs ?? intEnv(env, 'DSH_SWARM_GATE_TIMEOUT_MS', 30 * 60 * 1000, { min: 0 }),
    packageManager: overrides.packageManager ?? env.DSH_SWARM_PM ?? 'pnpm',
    ghBin: overrides.ghBin ?? env.DSH_SWARM_GH_BIN ?? (fs.existsSync(projectGh) ? projectGh : 'gh'),
    agentCommand: overrides.agentCommand ?? env.DSH_SWARM_AGENT_CMD ?? DEFAULT_AGENT_COMMAND,
    enableGitHub: overrides.enableGitHub ?? boolEnv(env, 'DSH_SWARM_GH', true),
    autoMerge: overrides.autoMerge ?? boolEnv(env, 'DSH_SWARM_AUTO_MERGE', true),
    enforceKebab: overrides.enforceKebab ?? boolEnv(env, 'DSH_SWARM_ENFORCE_KEBAB', true),
    liveGuard: overrides.liveGuard ?? boolEnv(env, 'DSH_SWARM_LIVE_GUARD', true),
    buildLockPath: overrides.buildLockPath ?? env.DSH_SWARM_BUILD_LOCK ?? path.join(os.tmpdir(), 'dsh-local-build.lock'),
  };

  config.repoRoot = canonicalPath(overrides.repoRoot ?? config.repoRoot);
  config.localRoot = localRoot;
  config.nodeConfigPath = path.join(localRoot, 'node.json');
  config.stateDir = path.resolve(overrides.stateDir ?? path.join(config.localRoot, 'state'));
  config.worktreeDir = path.resolve(overrides.worktreeDir ?? path.join(config.localRoot, 'worktrees'));
  config.lockDir = path.resolve(overrides.lockDir ?? path.join(config.localRoot, 'locks'));
  config.stateLockPath = path.resolve(overrides.stateLockPath ?? path.join(config.lockDir, 'state.lock'));
  config.daemonLockPath = path.resolve(overrides.daemonLockPath ?? path.join(config.localRoot, 'daemon.lock'));
  for (const [key, value] of Object.entries(overrides)) {
    if (!(key in config)) config[key] = value;
  }
  return config;
}

export async function resolveRepoRoot(cwd = process.cwd()) {
  const result = await runProcess('git', ['rev-parse', '--show-toplevel'], { cwd, timeoutMs: 10 * 1000 });
  if (result.code === 0 && result.stdout.trim()) return path.resolve(result.stdout.trim());
  return path.resolve(cwd);
}

export async function loadConfig({ cwd = process.cwd(), env = process.env, overrides = {} } = {}) {
  const repoRoot = await resolveRepoRoot(cwd);
  return createConfig({ repoRoot, env, overrides });
}

export function describeConfig(config) {
  return [
    `repo=${config.repoRoot}`,
    `node=${config.nodeId} role=${config.nodeRole}`,
    `slots=${config.maxSlots}`,
    `branches=${config.remote}/${config.mainBranch} + ${config.remote}/${config.stateBranch}`,
    `heartbeat=${config.heartbeatMs}ms lease=${config.leaseMs}ms poll=${config.pollMs}ms`,
    `maxRetries=${config.maxRetries} workerTimeout=${config.workerTimeoutMs}ms`,
    `pm=${config.packageManager}`,
    `agent="${config.agentCommand}"`,
    `github=${config.enableGitHub} autoMerge=${config.autoMerge}`,
  ].join(' | ');
}

export function readPackageScripts(repoRoot) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    return pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  } catch {
    return {};
  }
}
