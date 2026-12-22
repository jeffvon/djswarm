import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createConfig } from '../src/config.mjs';
import { ensureGh, ghAssetName, projectGhPath } from '../src/gh.mjs';
import { silentLogger } from './helpers.mjs';

test('gh release asset mapping follows platform and architecture', () => {
  assert.equal(
    ghAssetName('2.108.0', 'darwin', 'arm64'),
    'gh_2.108.0_macOS_arm64.zip',
  );
  assert.equal(
    ghAssetName('v2.108.0', 'darwin', 'x64'),
    'gh_2.108.0_macOS_amd64.zip',
  );
  assert.equal(
    ghAssetName('2.108.0', 'linux', 'x64'),
    'gh_2.108.0_linux_amd64.tar.gz',
  );
  assert.equal(
    ghAssetName('2.108.0', 'win32', 'arm64'),
    'gh_2.108.0_windows_arm64.zip',
  );
  assert.equal(ghAssetName('2.108.0', 'plan9', 'mips'), null);
  assert.equal(projectGhPath('/tmp/project/.dsh-swarm', 'darwin'), '/tmp/project/.dsh-swarm/bin/gh');
  assert.equal(projectGhPath('/tmp/project/.dsh-swarm', 'win32'), '/tmp/project/.dsh-swarm/bin/gh.exe');
});

test('config prefers the project-local gh binary when present', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-gh-config-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const local = projectGhPath(path.join(await fs.realpath(root), '.dsh-swarm'));
  await fs.mkdir(path.dirname(local), { recursive: true });
  await fs.writeFile(local, '#!/bin/sh\\n', 'utf8');
  const config = createConfig({
    repoRoot: root,
    env: {},
    overrides: { heartbeatMs: 1000, leaseMs: 3000 },
  });
  assert.equal(config.ghBin, local);
});

test('ensureGh skips installation when GitHub automation or auto-install is disabled', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-gh-skip-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const base = createConfig({
    repoRoot: root,
    env: {},
    overrides: { heartbeatMs: 1000, leaseMs: 3000, enableGitHub: false },
  });
  assert.deepEqual(await ensureGh({ config: base, logger: silentLogger, env: {} }), {
    path: null,
    skipped: 'github-disabled',
  });

  const disabled = createConfig({
    repoRoot: root,
    env: {},
    overrides: { heartbeatMs: 1000, leaseMs: 3000, enableGitHub: true },
  });
  const result = await ensureGh({
    config: disabled,
    logger: silentLogger,
    env: { DSH_SWARM_INSTALL_GH: '0' },
  });
  assert.equal(result.skipped, 'install-disabled');
  assert.equal(result.path, disabled.ghBin);
});
