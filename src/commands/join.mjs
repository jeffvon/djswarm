import path from 'node:path';
import { writeNodeConfigFile, writeGlobalNodeConfig } from '../node-config.mjs';
import { PACKAGE_ROOT } from '../config.mjs';
import { ensureNestedToolExclude } from '../git.mjs';
import { startCommand } from './start.mjs';

/**
 * One-command onboarding for a clone: persist this machine's node identity
 * locally and immediately start the scheduler. Requirements for this project
 * (AGENTS.md, templates, ai-state) already come from Git, so join does not
 * need init or a global CLI installation.
 */
export async function joinCommand({
  config,
  logger,
  once = false,
  installGh = true,
  env = process.env,
}) {
  await ensureNestedToolExclude(config.repoRoot, PACKAGE_ROOT);
  const saved = await writeNodeConfigFile(config.nodeConfigPath, {
    nodeId: config.nodeId,
    nodeRole: config.nodeRole,
    maxSlots: config.maxSlots,
  });
  await writeGlobalNodeConfig(env, saved);
  logger.info(`🧩 节点身份已保存: ${path.relative(config.repoRoot, config.nodeConfigPath)}`);
  logger.info(
    `   node-id=${saved.nodeId} | role=${saved.nodeRole} | slots=${saved.maxSlots}`,
  );
  logger.info('🚀 正在启动协同调度 daemon...');
  await startCommand({ config, logger, once, installGh, env });
}
