import fs from 'node:fs';
import path from 'node:path';
import {
  cleanupLock,
  isLockStale,
  readLockOwner,
} from '../locks.mjs';
import {
  ensureLocalExclude,
  git,
  isGitRepo,
  listWorktrees,
} from '../git.mjs';
import { acquireDirLock } from '../locks.mjs';
import { errorMessage, sleep } from '../util.mjs';

function isInside(parent, child) {
  const absParent = path.resolve(parent);
  const absChild = path.resolve(child);
  return absChild === absParent || absChild.startsWith(`${absParent}${path.sep}`);
}

async function removeDirectory(target) {
  if (await fs.promises.access(target).then(() => true, () => false)) {
    await fs.promises.rm(target, { recursive: true, force: true });
    return true;
  }
  return false;
}

async function removeTaskWorktree(absolute, config) {
  const result = await git(['worktree', 'remove', '--force', absolute], {
    cwd: config.repoRoot,
    allowFailure: true,
  });
  const removedDir = await removeDirectory(absolute);
  return result.code === 0 || removedDir;
}

export async function doctorCommand({ config, logger, force = false }) {
  logger.info('🩺 dsh-swarm 集群健康体检');
  const isRepo = await isGitRepo(config.repoRoot);
  if (!isRepo) logger.warn('当前目录不是 Git 仓库：只能清理临时锁，无法处理 Worktree。');

  const daemonExists = await fs.promises.access(config.daemonLockPath).then(() => true, () => false);
  const daemonOwner = await readLockOwner(config.daemonLockPath);
  const daemonActive = daemonExists && !(await isLockStale(config.daemonLockPath, daemonOwner));

  if (daemonActive) {
    logger.warn(
      `检测到本仓库 daemon 仍在运行 (${daemonOwner?.nodeId || '-'} pid=${daemonOwner?.pid || '-'})`,
    );
    if (!force) logger.warn('为避免破坏正在执行的任务，本次跳过 Worktree 清理；使用 --force 可强制清理。');
  }

  const cleanBuild = await cleanupLock(config.buildLockPath, { force });
  if (cleanBuild.removed) {
    logger.info('  ✔ 已清理失效的本机编译互斥锁');
  } else if (cleanBuild.reason === 'active') {
    logger.warn(
      `  ⚠️ 本机编译锁仍被占用 (${cleanBuild.owner?.nodeId || '-'} pid=${cleanBuild.owner?.pid || '-'})，跳过`,
    );
  } else if (cleanBuild.reason !== 'not-found') {
    logger.warn(`  ⚠️ 清理本机编译锁失败: ${cleanBuild.reason}`);
  }

  const cleanStateLock = await cleanupLock(config.stateLockPath, { force });
  if (cleanStateLock.removed) {
    logger.info('  ✔ 已清理失效的状态锁');
  } else if (cleanStateLock.reason === 'active') {
    logger.debug('状态锁当前被使用，跳过');
  }

  let guardRelease = null;
  if (isRepo) {
    if (daemonActive && !force) {
      await git(['worktree', 'prune'], { cwd: config.repoRoot, allowFailure: true });
      logger.info('  ✔ 已修剪无效的 Git Worktree 引用');
    } else {
      if (daemonActive && force) {
        logger.warn('  ⚠️ --force 将清理活跃 daemon 的任务 Worktree，可能导致正在执行的任务失败');
        await cleanupLock(config.daemonLockPath, { force: true });
      } else {
        try {
          guardRelease = await acquireDirLock(config.daemonLockPath, {
            nodeId: config.nodeId,
            purpose: 'doctor',
            wait: false,
          });
        } catch (error) {
          logger.warn(`  ⚠️ 无法取得 daemon 清理锁，跳过 Worktree 清理: ${errorMessage(error)}`);
        }
      }

      if (guardRelease || (daemonActive && force)) {
        await removeManagedWorktrees({ config, logger, force });
      }
    }
  }

  await ensureLocalExcludeRepo(config, logger);

  if (guardRelease) {
    await guardRelease();
    guardRelease = null;
  } else if (!daemonActive) {
    await cleanupLock(config.daemonLockPath, { force: false });
  }

  await sleep(20);
  logger.info('✅ 体检完成。');
}

async function removeManagedWorktrees({ config, logger, force }) {
  const registered = await listWorktrees(config.repoRoot);
  const registeredPaths = new Set(registered.map((item) => path.resolve(item.path)));
  const worktreeDirExists = await fs.promises
    .access(config.worktreeDir)
    .then(() => true, () => false);

  let removed = 0;
  let orphans = 0;

  if (worktreeDirExists) {
    const entries = await fs.promises.readdir(config.worktreeDir, { withFileTypes: true });
    for (const entry of entries) {
      const target = path.join(config.worktreeDir, entry.name);
      if (!isInside(config.worktreeDir, target)) continue;
      if (await removeTaskWorktree(target, config)) {
        removed += 1;
        logger.info(`  ✔ 已清理任务 Worktree: ${path.relative(config.repoRoot, target)}`);
      } else if (!registeredPaths.has(path.resolve(target))) {
        orphans += 1;
      }
    }
  }

  const stateExists = await fs.promises.access(config.stateDir).then(() => true, () => false);
  if (stateExists && !registeredPaths.has(path.resolve(config.stateDir))) {
    const removedState = await removeDirectory(config.stateDir);
    if (removedState) logger.warn('  ✔ 已清理未注册的残留状态目录 .dsh-swarm/state');
  }

  await git(['worktree', 'prune'], { cwd: config.repoRoot, allowFailure: true });
  if (removed === 0 && orphans === 0) {
    logger.info('  ✔ 未发现残留任务 Worktree');
  }
  if (orphans > 0) {
    logger.warn(`  ⚠️ 仍有 ${orphans} 个目录无法清理，请手动检查 ${config.worktreeDir}`);
  }
}

async function ensureLocalExcludeRepo(config, logger) {
  try {
    await ensureLocalExclude(config.repoRoot, `${path.basename(config.localRoot)}/`);
  } catch (error) {
    logger.debug(`ensure exclude skipped: ${errorMessage(error)}`);
  }
}
