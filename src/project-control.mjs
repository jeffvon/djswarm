import { StateStore } from './state-store.mjs';

/**
 * Project collaboration is a shared property of the Git state branch, not a
 * per-machine file. One operator (or either node) updates ai-state/.ai-sync/
 * config.json and every daemon observes the same value after its next sync.
 */
export async function setProjectEnabled({ config, logger, enabled }) {
  const store = new StateStore({ config, logger });
  await store.init({ allowStale: false });
  const result = await store.setProjectEnabled({ enabled, nodeId: config.nodeId });

  if (result.updated) {
    logger.info(
      `✅ 项目协同已${enabled ? '启用' : '禁用'}（共享开关）: ${config.repoRoot}`,
    );
  } else {
    logger.info(`ℹ️ 项目协同已经是${enabled ? '启用' : '禁用'}状态，无需修改`);
  }

  if (enabled) {
    logger.info('   运行中的 daemon 会在下一轮同步后恢复抢单。');
  } else {
    logger.info('   运行中的 daemon 会在下一轮同步后停止抢新任务；已开始的任务与合并对账继续。');
    logger.info('   如需让该项目完全停止 daemon，请在每台机器上停止对应进程。');
  }
  logger.info(`   共享开关: ai-state:${result.settings.path}`);
  return result;
}
