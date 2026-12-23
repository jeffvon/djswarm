import fs from 'node:fs';
import path from 'node:path';
import { TEMPLATE_FILES } from '../templates.mjs';
import { readPackageScripts, PACKAGE_ROOT } from '../config.mjs';
import { ensureLocalExclude, ensureNestedToolExclude, git, hasCommit, isGitRepo } from '../git.mjs';
import { ensureGh } from '../gh.mjs';

async function alignWorkflowPackageManager(repoRoot) {
  try {
    const pkg = JSON.parse(await fs.promises.readFile(path.join(repoRoot, 'package.json'), 'utf8'));
    if (typeof pkg.packageManager !== 'string' || !pkg.packageManager.startsWith('pnpm@')) return false;
    const workflow = path.join(repoRoot, '.github/workflows/ai-gate.yml');
    const current = await fs.promises.readFile(workflow, 'utf8');
    const next = current.replace(
      "        with:\n          version: 10\n",
      '',
    );
    if (next === current) return false;
    await fs.promises.writeFile(workflow, next, 'utf8');
    return true;
  } catch {
    return false;
  }
}

const INIT_DIRS = [
  '.ai-sync/requirements',
  '.ai-sync/tasks',
  '.ai-sync/messages',
  'docs/prds',
  'docs/specs',
  'docs/templates',
  'src/types/contracts',
  'tests/acceptance',
  '.github/workflows',
];

export async function initCommand({
  config,
  logger,
  force = false,
  installGh = true,
  env = process.env,
  nextSteps = true,
}) {
  const repoRoot = config.repoRoot;
  const isRepo = await isGitRepo(repoRoot);
  const written = [];
  const skipped = [];

  for (const dir of INIT_DIRS) {
    await fs.promises.mkdir(path.join(repoRoot, dir), { recursive: true });
  }

  for (const [relative, content] of Object.entries(TEMPLATE_FILES)) {
    const absolute = path.join(repoRoot, relative);
    const exists = await fs.promises.access(absolute).then(() => true, () => false);
    if (exists && !force) {
      skipped.push(relative);
      continue;
    }
    await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
    await fs.promises.writeFile(absolute, content, 'utf8');
    written.push(relative);
  }

  if (isRepo) {
    const aligned = await alignWorkflowPackageManager(repoRoot);
    if (aligned) logger.info('已让 CI workflow 使用 package.json 的 packageManager 版本（避免 pnpm 版本冲突）');
    await ensureLocalExclude(repoRoot, `${path.basename(config.localRoot)}/`);
    await ensureNestedToolExclude(repoRoot, PACKAGE_ROOT);
  }

  let branchCreated = false;
  let branchExists = false;
  let headReady = false;
  if (isRepo) {
    headReady = await hasCommit(repoRoot);
    if (headReady) {
      const existing = await git(['rev-parse', '--verify', `refs/heads/${config.stateBranch}`], {
        cwd: repoRoot,
        allowFailure: true,
      });
      branchExists = existing.code === 0;
      if (!branchExists) {
        const create = await git(['branch', config.stateBranch], { cwd: repoRoot, allowFailure: true });
        branchCreated = create.code === 0;
        if (!branchCreated) {
          logger.warn(`无法创建本地 ${config.stateBranch} 分支`);
        }
      }
    }
  }

  const scripts = readPackageScripts(repoRoot);
  const missingScripts = ['typecheck', 'build', 'test'].filter((script) => !scripts[script]);

  logger.info('📦 dsh-swarm 三角色（PM + LEAD_DEV + SUPPORT_DEV）工程规范初始化');
  if (written.length > 0) {
    logger.info(`已写入 ${written.length} 个文件:`);
    for (const file of written) logger.info(`  + ${file}`);
  }
  if (skipped.length > 0) {
    logger.info(`保留已有文件（使用 --force 可覆盖）: ${skipped.join(', ')}`);
  }

  const gh = installGh ? await ensureGh({ config, logger, env }) : null;

  if (!isRepo) {
    logger.warn('当前目录不是 Git 仓库：文件已生成，但无法创建 ai-state 分支。请先 git init 并完成首次提交。');
    logger.warn('未初始化 Git 仓库时 dsh-swarm start/status 不可用。');
    return { written, skipped, branchCreated, branchExists, missingScripts, gh };
  }
  if (!headReady) {
    logger.warn('仓库尚无提交：文件已生成，但无法创建 ai-state 分支。请先完成首次提交，再重新运行 dsh-swarm init。');
  } else if (branchCreated) {
    logger.info(`🌿 已创建本地 ${config.stateBranch} 分支（未切换当前分支、未自动推送）`);
  } else if (branchExists) {
    logger.info(`🌿 ${config.stateBranch} 分支已存在`);
  }

  if (missingScripts.length > 0) {
    logger.warn(`⚠️ package.json 缺少 scripts: ${missingScripts.join(', ')}；门禁执行前必须补齐。`);
  }

  if (nextSteps) {
    logger.info('');
    logger.info('下一步:');
    logger.info('  推荐：全新项目直接在业务根目录执行 dsh-swarm start，它会自动完成初始化、提交、推送和身份保存。');
    logger.info('  以下步骤适用于已经手动 init 的项目：');
    logger.info('  1. 按项目实际技术栈调整 ARCHITECTURE.md；确保 package.json 包含 typecheck / build / test scripts。');
    logger.info('  2. 在 dsh web 中创建「产品经理 (PM)」Agent 预设，提示词见 docs/templates/PM_AGENT_PROMPT.md。');
    logger.info('  3. 提交并推送初始化文件: git add . && git commit -m "chore: init dsh-swarm workflow"');
    logger.info(`  4. git push -u ${config.remote} ${config.mainBranch} ${config.stateBranch}`);
    logger.info('  5. 在 GitHub 分支保护中要求 quality-gate 通过，并开启 Allow auto-merge。');
    logger.info('  6. 首次在某台机器启动: dsh-swarm start --node-id <id> --role <role> --slots <n>');
    logger.info('     （身份会被自动记住；后续只需 dsh-swarm start）');
    logger.info('  7. Worker 编码前先写任务到 ai-state 的临时 worktree，再运行 dsh-swarm validate --pending <architect-worktree>');
    logger.info('  8. dsh-swarm enable / disable   # 按项目开关协同（ai-state 共享；无需重启 daemon）');
    logger.info('');
    logger.info(`提示: Worker 默认命令为 "${config.agentCommand}"（cwd 会设置为独立 Worktree）；可用 DSH_SWARM_AGENT_CMD 替换。`);
    logger.info('确认 dsh-swarm 默认 Worker 可用（复用 dsh web 当前模型）后再启动调度器；如需替换可用 DSH_SWARM_AGENT_CMD。');
  }

  return { written, skipped, branchCreated, branchExists, missingScripts, gh };
}

export { INIT_DIRS };
