import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { runProcess } from './process.mjs';

const LATEST_API = 'https://api.github.com/repos/cli/cli/releases/latest';

export function ghBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'gh.exe' : 'gh';
}

export function projectGhPath(localRoot, platform = process.platform) {
  return path.join(localRoot, 'bin', ghBinaryName(platform));
}

function osName(platform) {
  if (platform === 'darwin') return 'macOS';
  if (platform === 'linux') return 'linux';
  if (platform === 'win32') return 'windows';
  return null;
}

function archName(arch) {
  if (arch === 'x64') return 'amd64';
  if (arch === 'arm64') return 'arm64';
  if (arch === 'ia32') return '386';
  if (arch === 'arm') return 'armv6';
  return null;
}

export function ghAssetName(version, platform = process.platform, arch = process.arch) {
  const normalized = String(version).replace(/^v/, '');
  const os = osName(platform);
  const architecture = archName(arch);
  if (!os || !architecture) return null;
  const extension = platform === 'linux' ? 'tar.gz' : 'zip';
  return `gh_${normalized}_${os}_${architecture}.${extension}`;
}

function authHeaders(env) {
  const headers = {
    'User-Agent': 'dsh-swarm',
    Accept: 'application/vnd.github+json',
  };
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function fetchBuffer(url, { env, timeoutMs = 120_000, accept } = {}) {
  const headers = authHeaders(env);
  if (accept) headers.Accept = accept;
  const response = await fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`下载失败 HTTP ${response.status}: ${url}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function fetchReleaseAssets(version, env) {
  const url = `https://api.github.com/repos/cli/cli/releases/tags/v${version}`;
  const response = await fetch(url, {
    headers: authHeaders(env),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`查询 gh ${version} 发布信息失败 HTTP ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data?.assets)) throw new Error(`gh ${version} 发布信息缺少 assets`);
  return new Map(data.assets.map((asset) => [asset.name, asset]));
}

export async function probeGh(bin = 'gh', env = process.env) {
  try {
    const result = await runProcess(bin, ['--version'], { env, timeoutMs: 10_000 });
    if (result.code !== 0) return null;
    return result.stdout.trim().split(/\r?\n/)[0] || 'gh';
  } catch {
    return null;
  }
}

export async function probeGhAuth(bin = 'gh', env = process.env) {
  try {
    const result = await runProcess(bin, ['auth', 'status'], { env, timeoutMs: 15_000 });
    return result.code === 0;
  } catch {
    return false;
  }
}

async function latestVersion(env) {
  const response = await fetch(LATEST_API, {
    headers: authHeaders(env),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`查询 gh 最新版本失败 HTTP ${response.status}`);
  const data = await response.json();
  if (!data?.tag_name) throw new Error('查询 gh 最新版本失败：响应缺少 tag_name');
  return String(data.tag_name).replace(/^v/, '');
}

function parseChecksum(text, asset) {
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (match && match[2].trim() === asset) return match[1].toLowerCase();
  }
  return null;
}

function findBinary(root, name) {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name === name) return full;
    }
  }
  return null;
}

async function extractArchive(archive, destination, platform) {
  let command;
  let args;
  if (archive.endsWith('.tar.gz')) {
    command = 'tar';
    args = ['-xzf', archive, '-C', destination];
  } else if (platform === 'win32') {
    command = 'tar';
    args = ['-xf', archive, '-C', destination];
  } else {
    command = 'unzip';
    args = ['-q', '-o', archive, '-d', destination];
  }
  const result = await runProcess(command, args, { timeoutMs: 120_000 });
  if (result.code !== 0) {
    throw new Error(`解压 gh 失败: ${result.stderr || result.stdout}`);
  }
}

async function installRelease({ env, logger, config, version, platform, arch }) {
  const asset = ghAssetName(version, platform, arch);
  if (!asset) {
    throw new Error(`当前平台不支持自动安装 gh: ${platform}/${arch}`);
  }
  const releaseAssets = await fetchReleaseAssets(version, env);
  const assetMeta = releaseAssets.get(asset);
  const checksumsName = `gh_${version}_checksums.txt`;
  const checksumsMeta = releaseAssets.get(checksumsName);
  if (!assetMeta || !checksumsMeta) {
    throw new Error(`gh ${version} 发布信息中缺少 ${asset} 或 ${checksumsName}`);
  }

  logger?.info(`⬇️ 下载 GitHub CLI ${version} (${platform}/${arch})...`);
  const [archive, checksums] = await Promise.all([
    fetchBuffer(assetMeta.url, { env, accept: 'application/octet-stream' }),
    fetchBuffer(checksumsMeta.url, {
      env,
      accept: 'application/octet-stream',
      timeoutMs: 30_000,
    }),
  ]);
  const expected = parseChecksum(checksums.toString('utf8'), asset);
  if (!expected) {
    throw new Error(`校验文件中找不到 ${asset} 的 SHA-256`);
  }
  const actual = crypto.createHash('sha256').update(archive).digest('hex');
  if (actual !== expected) {
    throw new Error(`gh 下载校验失败: expected ${expected}, got ${actual}`);
  }

  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-swarm-gh-'));
  try {
    const archivePath = path.join(temp, asset);
    await fsp.writeFile(archivePath, archive);
    const extractDir = path.join(temp, 'extract');
    await fsp.mkdir(extractDir);
    await extractArchive(archivePath, extractDir, platform);

    const binary = findBinary(extractDir, ghBinaryName(platform));
    if (!binary) throw new Error('gh 发布包中未找到 gh 可执行文件');
    const destination = projectGhPath(config.localRoot, platform);
    await fsp.mkdir(path.dirname(destination), { recursive: true });
    await fsp.copyFile(binary, destination);
    await fsp.chmod(destination, 0o755);
    const installed = await probeGh(destination, env);
    if (!installed) throw new Error('gh 安装后无法执行');
    return destination;
  } finally {
    await fsp.rm(temp, { recursive: true, force: true });
  }
}

/**
 * Ensure a usable gh binary. Prefer an explicitly configured/local build, then
 * an existing system gh; otherwise download the official release archive into
 * the ignored project directory (no Homebrew or system install needed).
 */
export async function ensureGh({ config, logger, env = process.env }) {
  const done = (result) => {
    if (config && result?.path) config.ghBin = result.path;
    return result;
  };
  if (!config?.enableGitHub) {
    return { path: null, skipped: 'github-disabled' };
  }
  if (env.DSH_SWARM_INSTALL_GH === '0') {
    return { path: config.ghBin || null, skipped: 'install-disabled' };
  }

  const override = env.DSH_SWARM_GH_BIN;
  if (override) {
    const version = await probeGh(override, env);
    if (!version) {
      logger?.warn(`DSH_SWARM_GH_BIN 指向的 gh 不可执行: ${override}`);
      return { path: null, error: new Error(`gh 不可执行: ${override}`) };
    }
    const auth = await probeGhAuth(override, env);
    if (!auth) logger?.warn(`GitHub CLI 已存在但尚未登录: ${override}；运行 "${override} auth login" 或设置 GH_TOKEN。`);
    return done({ path: override, version, auth, source: 'override' });
  }

  const local = projectGhPath(config.localRoot);
  const localVersion = await probeGh(local, env);
  if (localVersion) {
    const auth = await probeGhAuth(local, env);
    if (!auth) logger?.warn(`GitHub CLI 已存在但尚未登录: ${local}；运行 "${local} auth login" 或设置 GH_TOKEN。`);
    return done({ path: local, version: localVersion, auth, source: 'project' });
  }

  const systemVersion = await probeGh('gh', env);
  if (systemVersion) {
    const auth = await probeGhAuth('gh', env);
    if (!auth) logger?.warn('GitHub CLI 已存在但尚未登录；运行 "gh auth login" 或设置 GH_TOKEN。');
    return done({ path: 'gh', version: systemVersion, auth, source: 'system' });
  }

  try {
    const version = String(env.DSH_SWARM_GH_VERSION || await latestVersion(env)).replace(/^v/, '');
    const installed = await installRelease({
      env,
      logger,
      config,
      version,
      platform: process.platform,
      arch: process.arch,
    });
    const auth = await probeGhAuth(installed, env);
    logger?.info(`✅ GitHub CLI 已安装到项目本地: ${path.relative(config.repoRoot, installed)} (${version})`);
    if (!auth) {
      logger?.warn(
        `GitHub CLI 尚未登录；自动 PR 需要先执行 "${path.relative(config.repoRoot, installed)} auth login" 或设置 GH_TOKEN。`,
      );
    }
    return done({ path: installed, version, auth, source: 'downloaded' });
  } catch (error) {
    logger?.warn(
      `自动安装 GitHub CLI 失败: ${error.message}。分支仍会推送，但不会自动创建 PR；可手动安装 gh 或暂时设置 DSH_SWARM_GH=0。`,
    );
    return { path: null, error };
  }
}
