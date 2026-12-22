import fs from 'node:fs';
import path from 'node:path';
import { AuditError } from './util.mjs';
import { git, parseNullSeparated } from './git.mjs';
import {
  findCaseCollisions,
  isKebabCaseFilename,
  pathMatchesAllowed,
  protectedPathReason,
} from './tasks.mjs';

const FORBIDDEN_PATTERNS = [
  { label: '@ts-ignore', regex: /@ts-ignore\b/ },
  { label: '@ts-nocheck', regex: /@ts-nocheck\b/ },
  { label: 'as any', regex: /\bas\s+any\b/ },
];

function findForbiddenLine(text) {
  for (const line of text.split(/\r?\n/)) {
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.regex.test(line)) return rule.label;
    }
  }
  return null;
}

async function findDiskCaseMismatch(worktreePath, repoFile) {
  const parts = repoFile.split('/');
  let current = worktreePath;
  for (const part of parts) {
    let entries;
    try {
      entries = await fs.promises.readdir(current);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    }
    if (entries.includes(part)) {
      current = path.join(current, part);
      continue;
    }
    const folded = entries.find((entry) => entry.toLowerCase() === part.toLowerCase());
    if (folded) {
      return `${repoFile} 的实际磁盘路径段为 "${folded}"，与 Git 索引大小写不一致`;
    }
    return null;
  }
  return null;
}

async function readTextPrefix(file, maxBytes = 4 * 1024 * 1024) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const stat = await handle.stat();
    const size = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Audit all changes from the worktree's base commit, including changes that
 * the Worker committed itself and files that are still untracked.
 */
export async function auditWorktree({
  worktreePath,
  baseSha,
  lockedPaths,
  enforceKebab = true,
}) {
  if (!baseSha) throw new AuditError('缺少 worktree 基线提交，无法审计');

  const changedResult = await git(
    ['diff', '--name-only', '--no-renames', '-z', baseSha, '--'],
    { cwd: worktreePath },
  );
  const untrackedResult = await git(
    ['ls-files', '--others', '--exclude-standard', '-z'],
    { cwd: worktreePath },
  );
  const addedResult = await git(
    ['diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', baseSha, '--'],
    { cwd: worktreePath },
  );

  const changed = parseNullSeparated(changedResult.stdout);
  const untracked = parseNullSeparated(untrackedResult.stdout);
  const added = [...new Set([...parseNullSeparated(addedResult.stdout), ...untracked])];
  const allChanged = [...new Set([...changed, ...untracked])];

  if (allChanged.length === 0) {
    throw new AuditError('未检测到任何有效代码改动');
  }

  for (const file of allChanged) {
    const protectedReason = protectedPathReason(file);
    if (protectedReason) throw new AuditError(`${protectedReason}: ${file}`);
    if (!pathMatchesAllowed(file, lockedPaths)) {
      throw new AuditError(
        `越界修改未授权路径: ${file} (允许范围: ${JSON.stringify(lockedPaths)})`,
      );
    }
  }

  if (enforceKebab) {
    for (const file of added) {
      if (!isKebabCaseFilename(file)) {
        throw new AuditError(`新增文件必须使用小写 kebab-case 命名: ${file}`);
      }
    }
  }

  for (const file of allChanged) {
    const mismatch = await findDiskCaseMismatch(worktreePath, file);
    if (mismatch) throw new AuditError(mismatch);
  }

  const tracked = parseNullSeparated(
    (await git(['ls-files', '-z'], { cwd: worktreePath })).stdout,
  );
  const changedFolded = new Set(allChanged.map((file) => file.toLowerCase()));
  const collisions = findCaseCollisions([...tracked, ...untracked]).filter((group) =>
    group.some((file) => changedFolded.has(file.toLowerCase())),
  );
  if (collisions.length > 0) {
    throw new AuditError(
      `检测到会引发 macOS/Linux 路径冲突的大小写折叠重复: ${collisions
        .map((group) => group.join(' <> '))
        .join('; ')}`,
    );
  }

  const diffResult = await git(
    ['diff', '--unified=0', '--no-color', '--no-ext-diff', baseSha, '--'],
    { cwd: worktreePath, maxBuffer: 128 * 1024 * 1024 },
  );
  for (const line of diffResult.stdout.split(/\r?\n/)) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const violation = findForbiddenLine(line.slice(1));
    if (violation) {
      throw new AuditError(`检测到违规用法 ${violation}（位于新增代码行）`);
    }
  }
  for (const file of untracked) {
    const absolute = path.join(worktreePath, file);
    const content = await readTextPrefix(absolute);
    const violation = findForbiddenLine(content);
    if (violation) {
      throw new AuditError(`检测到违规用法 ${violation}（未跟踪文件 ${file}）`);
    }
  }

  return { changed: allChanged, diff: [...changed], untracked, added };
}
