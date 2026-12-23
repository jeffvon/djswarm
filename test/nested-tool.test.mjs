import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureNestedToolExclude } from '../src/git.mjs';
import { runProcess } from '../src/process.mjs';
import { fileURLToPath } from 'node:url';
import { initGitRepo, makeTempRoot } from './helpers.mjs';

test('nested tool checkout is excluded from the business repository', async (t) => {
  const root = await makeTempRoot(t);
  const business = path.join(root, 'my-business');
  const tool = path.join(business, 'djSwarm');
  await initGitRepo(business);
  await fs.mkdir(path.join(tool, '.git'), { recursive: true });
  await fs.writeFile(path.join(business, 'README.md'), '# business\n', 'utf8');

  assert.equal(await ensureNestedToolExclude(business, tool), true);
  const exclude = await fs.readFile(path.join(business, '.git/info/exclude'), 'utf8');
  assert.match(exclude, /^djSwarm\/$/m);

  assert.equal(await ensureNestedToolExclude(business, business), false);
  const outside = path.join(root, 'outside-tool');
  await fs.mkdir(path.join(outside, '.git'), { recursive: true });
  assert.equal(await ensureNestedToolExclude(business, outside), false);
});


test('init run through a nested tool checkout excludes the tool directory', async (t) => {
  const toolSource = fileURLToPath(new URL('..', import.meta.url));
  const root = await makeTempRoot(t);
  const business = path.join(root, 'my-business');
  await initGitRepo(business);
  await fs.writeFile(path.join(business, 'README.md'), '# business\n', 'utf8');
  const tool = path.join(business, 'djSwarm');
  for (const entry of ['bin', 'src', 'dsh-swarm', 'package.json']) {
    await fs.cp(path.join(toolSource, entry), path.join(tool, entry), { recursive: true });
  }
  await fs.mkdir(path.join(tool, '.git'), { recursive: true });

  const result = await runProcess(process.execPath, [path.join(tool, 'bin/cli.mjs'), 'init'], {
    cwd: business,
    env: { ...process.env, DSH_SWARM_GH: '0' },
    timeoutMs: 30_000,
  });
  assert.equal(result.code, 0, result.stderr);

  const exclude = await fs.readFile(path.join(business, '.git/info/exclude'), 'utf8');
  assert.match(exclude, /^djSwarm\/$/m);
});
