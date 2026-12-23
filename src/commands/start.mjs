import { runDaemon } from '../daemon.mjs';
import { ensureGh } from '../gh.mjs';
import { ensureHttpsGitCredential, prepareProject } from '../bootstrap.mjs';

export async function startCommand({
  config,
  logger,
  once = false,
  installGh = true,
  env = process.env,
}) {
  const controller = new AbortController();
  let stopping = false;

  const onSignal = (signalName) => {
    if (stopping) {
      logger.warn('再次收到停止信号，强制退出。');
      process.exitCode = signalName === 'SIGINT' ? 130 : 143;
      setImmediate(() => process.exit(process.exitCode));
      return;
    }
    stopping = true;
    logger.info(`收到 ${signalName}，停止抢单并等待进行中的任务释放...`);
    controller.abort();
  };

  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  if (!once) {
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
  }

  try {
    await prepareProject({ config, logger, installGh, env });
    if (installGh) await ensureGh({ config, logger, env });
    await ensureHttpsGitCredential({ config, logger, env });
    await runDaemon({
      config,
      logger,
      once,
      signal: controller.signal,
    });
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
}
