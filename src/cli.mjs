import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { createLogger, UsageError, errorMessage } from './util.mjs';
import { initCommand } from './commands/init.mjs';
import { statusCommand } from './commands/status.mjs';
import { doctorCommand } from './commands/doctor.mjs';
import { startCommand } from './commands/start.mjs';
import { validateCommand } from './commands/validate.mjs';
import { setProjectEnabled } from './project-control.mjs';
import { joinCommand } from './commands/join.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_JSON = path.resolve(HERE, '../package.json');
const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const HELP = `dsh-swarm ${VERSION}

三角色多机 AI 集群弹性协同编码调度器（Git CAS + Worktree + Lease/Fencing + 审计门禁）

用法:
  dsh-swarm init [--force] [--no-gh]
                                初始化三角色工程规范、模板、CI 与本地 ai-state 分支；
                                缺少 gh 时自动下载项目本地版本
  dsh-swarm validate            入池前校验：读取 ai-state 活跃任务并检查路径交集（冲突退出码 1）
  dsh-swarm validate --pending <worktree>
                                合并待推送的 Architect 临时 worktree 一起校验
  dsh-swarm start [--node-id <id>] [--role <role>] [--slots <n>] [--once] [--no-gh]
                                一键启动：未初始化项目会自动 init、提交并推送初始化文件、
                                保存本机节点身份，然后启动协同 daemon
  dsh-swarm join [--node-id <id>] [--role <role>] [--slots <n>] [--once] [--no-gh]
                                写入本节点配置并立即启动协同 daemon（start 的兼容别名）
  dsh-swarm enable              启用当前项目协同（ai-state 共享开关）
  dsh-swarm disable             禁用当前项目协同（所有节点停止抢新任务）
  dsh-swarm status [--json]     查看 AI 任务看板与待 PM 处理的需求澄清消息
  dsh-swarm doctor [--force]    清理失效锁、残留 Worktree 与无效 worktree 引用
  dsh-swarm --version           打印版本
  dsh-swarm --help              打印帮助

常用环境变量:
  DSH_SWARM_HOME                机器级身份目录（默认 ~/.dsh-swarm，identity.json）
  DSH_NODE_ID                   节点 ID（默认 hostname）
  DSH_NODE_ROLE                 节点角色：LEAD_DEV / SUPPORT_DEV / ALL（默认 ALL）
  DSH_MAX_SLOTS                 本机并发写槽位（默认 2；Mac-01 建议 1）
  DSH_SWARM_AGENT_CMD           Worker 命令（默认使用 bin/dsh-worker.mjs 读取 dsh 当前模型；
                                prompt 作为参数追加，可用 {prompt} 占位符）
  DSH_SWARM_MODEL_PROFILE       读取哪个 dsh profile 的当前模型（默认 web）
  DSH_SWARM_WORKER_PERMISSION_MODE  Worker 权限模式（默认 workspace-write）
  DSH_SWARM_WORKER_APPROVAL_POLICY  Worker 审批策略（默认 never）
  DSH_SWARM_PM                  包管理器（默认 pnpm）
  DSH_SWARM_HEARTBEAT_MS        心跳间隔（默认 300000）
  DSH_SWARM_LEASE_MS            租约时长（默认 900000，必须大于心跳）
  DSH_SWARM_POLL_MS             轮询间隔（默认 10000）
  DSH_SWARM_MAX_RETRIES         失败熔断次数（默认 3）
  DSH_SWARM_WORKER_TIMEOUT_MS   Worker 超时（默认 3600000；0 为禁用）
  DSH_SWARM_GATE_TIMEOUT_MS     单个门禁命令超时（默认 1800000；0 为禁用）
  DSH_SWARM_GH                  1/0，是否使用 GitHub CLI 管理 PR（默认 1）
  DSH_SWARM_INSTALL_GH          1/0，init/join/start 缺少 gh 时是否自动下载（默认 1）
  DSH_SWARM_GH_BIN              指定 gh 可执行文件（默认项目本地/系统 gh）
  DSH_SWARM_GH_VERSION          自动安装时锁定 gh 版本（默认 latest）
  DSH_SWARM_AUTO_MERGE          1/0，是否对 LOW 风险 PR 请求自动合并（默认 1）
  DSH_SWARM_ENFORCE_KEBAB       1/0，是否对新文件执行 kebab-case 审计（默认 1）
  DSH_SWARM_LIVE_GUARD          1/0，是否对任务 Worktree 开启 fs.watch 实时越界强杀（默认 1）

说明:
  - 状态分支默认 ai-state，主分支 main，远程默认 origin；可用 DSH_SWARM_STATE_BRANCH、
    DSH_SWARM_MAIN_BRANCH、DSH_SWARM_REMOTE 覆盖。
  - Worker 运行在独立 git worktree；默认通过子进程 cwd 进入工作区，不依赖 git 切分支。
  - 角色亲和仅限制正常抢单；活跃任务租约过期后任何在线节点都可以跨角色兜底接管。
  - validate 默认读取最新 ai-state；用 --pending <worktree> 可在推送前检查尚未入池的任务。
  - enable/disable 写入 ai-state 的 .ai-sync/config.json，是项目级共享开关；两台机器从此只维护一份状态。
  - 从工具仓库 clone 后可直接执行 ./dsh-swarm join，无需先全局安装；join 会把本机节点身份保存到
    .dsh-swarm/node.json，后续 start/status 自动复用。
  - 新项目在业务根目录克隆 djSwarm 后，直接运行 ./djSwarm/dsh-swarm start；它会自动 init、
    提交并推送初始化文件，并保存本机节点身份。之后的其它新项目只需同样运行 start。
  - 机器级节点身份保存在 ~/.dsh-swarm/identity.json（可用 DSH_SWARM_HOME 覆盖），项目本地
    .dsh-swarm/node.json 优先；首次可用 --node-id/--role/--slots 或环境变量指定一次。
  - init/join/start 缺少 gh 时自动下载官方发布包到项目本地 .dsh-swarm/bin/gh，不需要 Homebrew；
    自动 PR/合并还需一次 gh auth login 或设置 GH_TOKEN。
`;

const BOOLEAN_FLAGS = {
  init: new Set(['--force', '--no-gh']),
  start: new Set(['--once', '--no-gh']),
  status: new Set(['--json']),
  doctor: new Set(['--force']),
  validate: new Set(['--json']),
  enable: new Set(),
  disable: new Set(),
  join: new Set(['--once', '--no-gh']),
};

const VALUE_FLAGS = {
  validate: new Set(['--pending']),
  start: new Set(['--node-id', '--role', '--slots']),
  join: new Set(['--node-id', '--role', '--slots']),
};

function parseFlags(command, args) {
  const flags = new Set();
  const values = new Map();
  const allowed = BOOLEAN_FLAGS[command];
  const valueAllowed = VALUE_FLAGS[command] || new Set();

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      flags.add('--help');
      continue;
    }
    const inlineValue = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : null;
    if (inlineValue && valueAllowed.has(inlineValue)) {
      if (values.has(inlineValue)) throw new UsageError(`参数重复: ${inlineValue}`);
      const value = arg.slice(arg.indexOf('=') + 1);
      if (!value) throw new UsageError(`参数需要值: ${inlineValue}`);
      values.set(inlineValue, value);
      continue;
    }
    if (valueAllowed.has(arg)) {
      if (values.has(arg)) throw new UsageError(`参数重复: ${arg}`);
      const value = args[i + 1];
      if (!value || value.startsWith('--')) throw new UsageError(`参数需要值: ${arg}`);
      values.set(arg, value);
      i += 1;
      continue;
    }
    if (!allowed?.has(arg)) {
      throw new UsageError(`未知参数: ${arg}\n\n${HELP}`);
    }
    flags.add(arg);
  }
  return { flags, values };
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const cwd = options.cwd || process.cwd();
  const env = options.env || process.env;
  const command = argv[0];

  if (!command || command === '--help' || command === '-h' || command === 'help') {
    console.log(HELP);
    return 0;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    console.log(VERSION);
    return 0;
  }
  if (!['init', 'start', 'status', 'doctor', 'validate', 'enable', 'disable', 'join'].includes(command)) {
    console.error(`❌ 未知子命令: ${command}\n`);
    console.error(HELP);
    return 1;
  }

  try {
    const { flags, values } = parseFlags(command, argv.slice(1));
    if (flags.has('--help')) {
      console.log(HELP);
      return 0;
    }

    const overrides = {};
    if (command === 'join' || command === 'start') {
      if (values.has('--node-id')) overrides.nodeId = values.get('--node-id');
      if (values.has('--role')) overrides.nodeRole = values.get('--role');
      if (values.has('--slots')) {
        const rawSlots = values.get('--slots');
        const slots = Number(rawSlots);
        if (!Number.isInteger(slots) || slots < 1) {
          throw new UsageError(`--slots 必须是大于 0 的整数: ${rawSlots}`);
        }
        overrides.maxSlots = slots;
      }
    }

    const config = await loadConfig({ cwd, env, overrides });
    const logger = createLogger({ prefix: config.nodeId, writer: console });

    if (command === 'init') {
      await initCommand({
        config,
        logger,
        force: flags.has('--force'),
        installGh: !flags.has('--no-gh'),
        env,
      });
    } else if (command === 'status') {
      await statusCommand({ config, logger, json: flags.has('--json') });
    } else if (command === 'doctor') {
      await doctorCommand({ config, logger, force: flags.has('--force') });
    } else if (command === 'validate') {
      const result = await validateCommand({
        config,
        logger,
        json: flags.has('--json'),
        pending: values.get('--pending') || null,
      });
      return result?.ok === false ? 1 : 0;
    } else if (command === 'enable') {
      await setProjectEnabled({ config, logger, enabled: true });
    } else if (command === 'disable') {
      await setProjectEnabled({ config, logger, enabled: false });
    } else if (command === 'join') {
      await joinCommand({
        config,
        logger,
        once: flags.has('--once'),
        installGh: !flags.has('--no-gh'),
        env,
      });
    } else if (command === 'start') {
      await startCommand({
        config,
        logger,
        once: flags.has('--once'),
        installGh: !flags.has('--no-gh'),
        env,
      });
    }
    return 0;
  } catch (error) {
    console.error(`❌ ${errorMessage(error)}`);
    if (env.DSH_SWARM_DEBUG === '1' && error?.stack) {
      console.error(error.stack);
    }
    return 1;
  }
}
