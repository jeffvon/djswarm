import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { initCommand } from '../src/commands/init.mjs';
import { TEMPLATE_FILES } from '../src/templates.mjs';
import {
  gitRun,
  initGitRepo,
  makeConfig,
  makeTempRoot,
  silentLogger,
  writePackageJson,
} from './helpers.mjs';

test('init creates templates, CI, local ai-state branch and does not switch branches', async (t) => {
  const root = await makeTempRoot(t);
  const repo = path.join(root, 'repo');
  await initGitRepo(repo);
  await writePackageJson(repo);
  await fs.writeFile(path.join(repo, 'README.md'), '# demo\n', 'utf8');
  await gitRun(repo, ['add', '.']);
  await gitRun(repo, ['commit', '-q', '-m', 'init']);
  const config = makeConfig(repo);

  await initCommand({ config, logger: silentLogger });

  for (const relative of Object.keys(TEMPLATE_FILES)) {
    const exists = await fs.access(path.join(repo, relative)).then(() => true, () => false);
    assert.equal(exists, true, relative);
  }
  const branch = await gitRun(repo, ['rev-parse', '--verify', 'refs/heads/ai-state']);
  assert.equal(branch.code, 0);
  const current = (await gitRun(repo, ['branch', '--show-current'])).stdout.trim();
  assert.equal(current, 'main');
  const exclude = await fs.readFile(path.join(repo, '.git/info/exclude'), 'utf8');
  assert.match(exclude, /^\.dsh-swarm\/$/m);
});

test('init is idempotent and only overwrites templates with --force', async (t) => {
  const root = await makeTempRoot(t);
  const repo = path.join(root, 'repo');
  await initGitRepo(repo);
  await writePackageJson(repo);
  await fs.writeFile(path.join(repo, 'README.md'), '# demo\n', 'utf8');
  await gitRun(repo, ['add', '.']);
  await gitRun(repo, ['commit', '-q', '-m', 'init']);
  const config = makeConfig(repo);

  await initCommand({ config, logger: silentLogger });
  const agentsPath = path.join(repo, 'AGENTS.md');
  const original = await fs.readFile(agentsPath, 'utf8');
  await fs.writeFile(agentsPath, '# Custom agents\n', 'utf8');

  await initCommand({ config, logger: silentLogger });
  assert.equal(await fs.readFile(agentsPath, 'utf8'), '# Custom agents\n');

  await initCommand({ config, logger: silentLogger, force: true });
  assert.equal(await fs.readFile(agentsPath, 'utf8'), original);
});


test('init aligns the generated CI pnpm version with packageManager', async (t) => {
  const root = await makeTempRoot(t);
  const repo = path.join(root, 'repo');
  await initGitRepo(repo);
  await writePackageJson(repo);
  const pkgPath = path.join(repo, 'package.json');
  const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
  pkg.packageManager = 'pnpm@12.30.1';
  await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  await fs.writeFile(path.join(repo, 'README.md'), '# demo\n', 'utf8');
  await gitRun(repo, ['add', '.']);
  await gitRun(repo, ['commit', '-q', '-m', 'init']);
  const config = makeConfig(repo);

  await initCommand({ config, logger: silentLogger });
  const workflow = await fs.readFile(path.join(repo, '.github/workflows/ai-gate.yml'), 'utf8');
  assert.doesNotMatch(workflow, /version: 10/);
  assert.match(workflow, /pnpm\/action-setup@v4/);
});
