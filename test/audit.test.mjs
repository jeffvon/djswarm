import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { auditWorktree } from '../src/audit.mjs';
import { AuditError } from '../src/util.mjs';
import { gitRun, initGitRepo, makeTempRoot } from './helpers.mjs';

async function setup(t, files = {}) {
  const root = await makeTempRoot(t);
  const repo = path.join(root, 'repo');
  await initGitRepo(repo);
  const defaults = {
    'src/feature/a.ts': 'export const a = 1;\n',
    'tests/acceptance/a.spec.ts': 'test("a", () => {});\n',
    'src/other.ts': 'export const other = 1;\n',
    ...files,
  };
  for (const [file, content] of Object.entries(defaults)) {
    await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await fs.writeFile(path.join(repo, file), content, 'utf8');
  }
  await gitRun(repo, ['add', '.']);
  await gitRun(repo, ['commit', '-q', '-m', 'base']);
  const baseSha = (await gitRun(repo, ['rev-parse', 'HEAD'])).stdout.trim();
  return { root, repo, baseSha };
}

test('audit accepts in-scope tracked changes and untracked kebab-case files', async (t) => {
  const { repo, baseSha } = await setup(t);
  await fs.writeFile(path.join(repo, 'src/feature/a.ts'), 'export const a = 2;\n', 'utf8');
  await fs.mkdir(path.join(repo, 'src/feature'), { recursive: true });
  await fs.writeFile(path.join(repo, 'src/feature/new-file.ts'), 'export const n = 1;\n', 'utf8');

  const result = await auditWorktree({
    worktreePath: repo,
    baseSha,
    lockedPaths: ['src/feature/**'],
  });
  assert.deepEqual(result.changed.sort(), ['src/feature/a.ts', 'src/feature/new-file.ts']);
  assert.deepEqual(result.untracked, ['src/feature/new-file.ts']);
});

test('audit rejects changes outside locked_paths and protected acceptance tests', async (t) => {
  const { repo, baseSha } = await setup(t);
  await fs.writeFile(path.join(repo, 'src/other.ts'), 'export const other = 2;\n', 'utf8');
  await assert.rejects(
    () => auditWorktree({ worktreePath: repo, baseSha, lockedPaths: ['src/feature/**'] }),
    /越界修改未授权路径/,
  );

  await gitRun(repo, ['reset', '--hard', 'HEAD']);
  await fs.writeFile(path.join(repo, 'tests/acceptance/a.spec.ts'), 'test("a", () => { throw new Error(); });\n', 'utf8');
  await assert.rejects(
    () => auditWorktree({ worktreePath: repo, baseSha, lockedPaths: ['**'] }),
    /tests\/acceptance/,
  );
});

test('audit blocks @ts-ignore, @ts-nocheck and as any in added lines', async (t) => {
  for (const line of [
    '// @ts-ignore\n',
    '// @ts-nocheck\n',
    'export const x = value as any;\n',
  ]) {
    const { repo, baseSha } = await setup(t);
    await fs.writeFile(path.join(repo, 'src/feature/a.ts'), `${line}export const value = 1;\n`, 'utf8');
    await assert.rejects(
      () => auditWorktree({ worktreePath: repo, baseSha, lockedPaths: ['src/feature/**'] }),
      /违规用法/,
    );
  }
});

test('audit scans forbidden code in untracked files and rejects out-of-scope new paths', async (t) => {
  const { repo, baseSha } = await setup(t);
  await fs.writeFile(path.join(repo, 'src/feature/bad.ts'), 'export const x = y as any;\n', 'utf8');
  await assert.rejects(
    () => auditWorktree({ worktreePath: repo, baseSha, lockedPaths: ['src/feature/**'] }),
    /违规用法/,
  );

  const second = await setup(t);
  await fs.mkdir(path.join(second.repo, 'tests/acceptance'), { recursive: true });
  await fs.writeFile(path.join(second.repo, 'tests/acceptance/evil.ts'), 'export const x = 1;\n', 'utf8');
  await assert.rejects(
    () => auditWorktree({ worktreePath: second.repo, baseSha: second.baseSha, lockedPaths: ['**'] }),
    /tests\/acceptance/,
  );
});

test('audit rejects PascalCase new files and empty changes', async (t) => {
  const { repo, baseSha } = await setup(t);
  await fs.writeFile(path.join(repo, 'src/feature/NewFile.ts'), 'export const n = 1;\n', 'utf8');
  await assert.rejects(
    () => auditWorktree({ worktreePath: repo, baseSha, lockedPaths: ['src/feature/**'] }),
    /kebab-case/,
  );

  const clean = await setup(t);
  await assert.rejects(
    () => auditWorktree({ worktreePath: clean.repo, baseSha: clean.baseSha, lockedPaths: ['src/feature/**'] }),
    AuditError,
  );
});

test('audit rejects .ai-sync modifications', async (t) => {
  const { repo, baseSha } = await setup(t);
  await fs.mkdir(path.join(repo, '.ai-sync/messages'), { recursive: true });
  await fs.writeFile(path.join(repo, '.ai-sync/messages/x.json'), '{}\n', 'utf8');
  await assert.rejects(
    () => auditWorktree({ worktreePath: repo, baseSha, lockedPaths: ['**'] }),
    /\.ai-sync/,
  );
});
