import fs from 'node:fs/promises';
import path from 'node:path';
import { initCommand } from './commands/init.mjs';
import { probeGhAuth } from './gh.mjs';
import { runProcess } from './process.mjs';
import { git, hasCommit, isGitRepo, resolveGitIdentity } from './git.mjs';
import {
  readGlobalNodeConfig,
  readNodeConfigFile,
  writeGlobalNodeConfig,
  writeNodeConfigFile,
} from './node-config.mjs';
import { UsageError } from './util.mjs';

const REQUIRED_INIT_FILES = [
  '.ai-sync/REPO_MAP.md',
  'AGENTS.md',
  '.github/workflows/ai-gate.yml',
];

export async function isProjectInitialized(repoRoot) {
  for (const relative of REQUIRED_INIT_FILES) {
    const exists = await fs.access(path.join(repoRoot, relative)).then(() => true, () => false);
    if (!exists) return false;
  }
  return true;
}

/**
 * Persist the identity for this project and for the machine. The machine-wide
 * copy is used as a fallback when a fresh project has no local node.json.
 */
export async function ensureNodeIdentity({ config, logger, env = process.env }) {
  const local = readNodeConfigFile(config.nodeConfigPath);
  const payload = {
    nodeId: config.nodeId,
    nodeRole: config.nodeRole,
    maxSlots: config.maxSlots,
  };
  if (local) {
    const global = readGlobalNodeConfig(env);
    if (!global || global.nodeId !== local.nodeId || global.nodeRole !== local.nodeRole) {
      await writeGlobalNodeConfig(env, local);
      logger?.info(`🧩 已同步本机默认身份: node=${local.nodeId} | role=${local.nodeRole} | slots=${local.maxSlots}`);
    }
    return local;
  }
  await writeNodeConfigFile(config.nodeConfigPath, payload);
  await writeGlobalNodeConfig(env, payload);
  logger?.info(`🧩 已保存节点身份: node=${payload.nodeId} | role=${payload.nodeRole} | slots=${payload.maxSlots}`);
  logger?.info('   后续新项目只需执行 dsh-swarm start，无需重复填写节点/角色。');
  return payload;
}

export async function ensureHttpsGitCredential({ config, logger, env = process.env }) {
  if (!config.enableGitHub || !config.ghBin) return false;
  const remote = await git(['remote', 'get-url', config.remote], {
    cwd: config.repoRoot,
    allowFailure: true,
  });
  if (remote.code !== 0) return false;
  const remoteUrl = remote.stdout.trim();
  if (!/^https:\/\//i.test(remoteUrl)) return false;
  if (!(await probeGhAuth(config.ghBin, env))) return false;
  const setup = await runProcess(config.ghBin, ['auth', 'setup-git', '--hostname', 'github.com'], {
    cwd: config.repoRoot,
    env,
    timeoutMs: 30_000,
  });
  if (setup.code === 0) {
    logger?.info('🔐 已配置 GitHub HTTPS git 凭证助手（gh auth setup-git）');
    return true;
  }
  logger?.warn('未能自动配置 GitHub HTTPS git 凭证助手；如果 push 失败，请运行 gh auth login 和 gh auth setup-git。');
  return false;
}

async function commitAndPushInitialization({ config, logger, written, env }) {
  const cwd = config.repoRoot;
  if (!(await isGitRepo(cwd))) {
    throw new UsageError('当前目录不是 Git 仓库，无法初始化协同；请先 git init 并配置远程仓库。');
  }
  const current = await git(['branch', '--show-current'], { cwd });
  const branch = current.stdout.trim();
  if (branch !== config.mainBranch) {
    throw new UsageError(
      `自动初始化要求当前分支为 ${config.mainBranch}，当前为 ${branch || '(detached)'}；请切换后再执行。`,
    );
  }

  const identity = await resolveGitIdentity(cwd);
  const head = await hasCommit(cwd);
  let commitMessage = null;

  if (!head) {
    await git(['add', '-A'], { cwd });
    const status = await git(['status', '--porcelain'], { cwd });
    if (status.stdout.trim()) {
      await git([...identity.args, 'commit', '-q', '-m', 'chore: initialize dsh-swarm project'], { cwd });
      commitMessage = 'chore: initialize dsh-swarm project';
    }
  } else {
    const paths = [...new Set(written || [])].filter(Boolean);
    if (paths.length > 0) {
      await git(['add', '--', ...paths], { cwd });
      const staged = await git(['diff', '--cached', '--name-only', '--', ...paths], { cwd });
      if (staged.stdout.trim()) {
        await git(
          [...identity.args, 'commit', '-q', '-m', 'chore: init dsh-swarm workflow', '--', ...paths],
          { cwd },
        );
        commitMessage = 'chore: init dsh-swarm workflow';
      }
    }
  }

  if (commitMessage) logger?.info(`📝 ${commitMessage}`);

  const stateBranch = await git(['rev-parse', '--verify', `refs/heads/${config.stateBranch}`], {
    cwd,
    allowFailure: true,
  });
  if (stateBranch.code !== 0) {
    await git(['branch', config.stateBranch], { cwd });
    logger?.info(`🌿 已创建本地 ${config.stateBranch} 分支`);
  }

  const remote = await git(['remote', 'get-url', config.remote], {
    cwd,
    allowFailure: true,
  });
  if (remote.code !== 0) {
    throw new UsageError(
      `未配置远程仓库 ${config.remote}，无法进行多机协同；请先添加远程并重新执行 dsh-swarm start。`,
    );
  }

  await ensureHttpsGitCredential({ config, logger, env });

  let pushFailure = null;
  try {
    await git(['push', '-q', '-u', config.remote, config.mainBranch, config.stateBranch], { cwd });
  } catch (error) {
    pushFailure = error;
  }
  if (pushFailure) {
    throw new UsageError(
      `初始化文件已提交，但推送 ${config.remote}/${config.mainBranch} 与 ${config.stateBranch} 失败：${pushFailure.message}\n` +
        '请检查远程权限、SSH/HTTPS 凭证和分支保护后重试 dsh-swarm start。',
    );
  }
  logger?.info(`🚀 已推送 ${config.remote}/${config.mainBranch} 与 ${config.stateBranch}`);
}

/**
 * Make a cloned business repository ready for collaboration. Idempotent:
 * existing projects only ensure the local/global identity. A fresh project is
 * initialized, the generated bootstrap files are committed on main, and main
 * plus ai-state are pushed before the daemon starts.
 */
export async function prepareProject({
  config,
  logger,
  installGh = true,
  env = process.env,
}) {
  if (!(await isGitRepo(config.repoRoot))) {
    throw new UsageError('当前目录不是 Git 仓库；请在业务项目根目录克隆或初始化 Git 后再启动。');
  }

  let initResult = null;
  if (!(await isProjectInitialized(config.repoRoot))) {
    logger?.info('🪄 项目尚未初始化，自动执行 dsh-swarm init...');
    initResult = await initCommand({ config, logger, installGh, env, nextSteps: false });
  }

  await ensureNodeIdentity({ config, logger, env });

  if (initResult) {
    await commitAndPushInitialization({
      config,
      logger,
      written: initResult.written,
      env,
    });
  }

  return { initialized: Boolean(initResult) };
}
