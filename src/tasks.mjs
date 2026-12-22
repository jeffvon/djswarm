import path from 'node:path';
import {
  TaskValidationError,
  isSafeRepoPath,
  normalizePosixPath,
} from './util.mjs';

export const STATUSES = [
  'TODO',
  'CLAIMED',
  'IN_PROGRESS',
  'VERIFYING',
  'WAITING_MERGE',
  'DONE',
  'BLOCKED',
  'CANCELLED',
];

export const ACTIVE_STATUSES = new Set(['CLAIMED', 'IN_PROGRESS', 'VERIFYING']);
export const TERMINAL_STATUSES = new Set(['DONE', 'CANCELLED']);
export const TASK_ROLES = ['LEAD_DEV', 'SUPPORT_DEV', 'ALL'];
export const NODE_ROLES = ['LEAD_DEV', 'SUPPORT_DEV', 'ALL'];
export const STATUS_ICONS = {
  TODO: '⏳',
  CLAIMED: '🔒',
  IN_PROGRESS: '⚙️',
  VERIFYING: '🧪',
  WAITING_MERGE: '🔀',
  DONE: '✅',
  BLOCKED: '🛑',
  CANCELLED: '🚫',
};

const TASK_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SENSITIVE_SEGMENT_RE = /(^|\/)(db|database|databases|migrations?|prisma|auth|authn|authz|login|session|sessions|payment|payments|billing|checkout|oauth|sql)(\/|$)/i;
const MANIFEST_EXEMPT_STEMS = new Set([
  'readme',
  'license',
  'licence',
  'changelog',
  'contributing',
  'agents',
  'claude',
  'makefile',
  'dockerfile',
  'cname',
  'codeowners',
  'procfile',
]);

export function taskKey(task) {
  return `${task.req_id}/${task.id}`;
}

export function taskLabel(task) {
  return `${task.req_id}/${task.id}`;
}

export function canonicalTaskFilename(reqId, id) {
  return `${reqId}-${id}.json`;
}

export function assertTaskIds(task) {
  if (typeof task.id !== 'string' || !TASK_ID_RE.test(task.id)) {
    throw new TaskValidationError(
      `任务 id 必须是小写 kebab-case（例如 t1、api-contract）：${JSON.stringify(task.id)}`,
    );
  }
  if (typeof task.req_id !== 'string' || !TASK_ID_RE.test(task.req_id)) {
    throw new TaskValidationError(
      `需求 req_id 必须是小写 kebab-case（例如 feat-login）：${JSON.stringify(task.req_id)}`,
    );
  }
}

function normalizeLockedPath(value) {
  if (typeof value !== 'string') {
    throw new TaskValidationError('locked_paths 的每一项必须是字符串');
  }
  let normalized = normalizePosixPath(value).replace(/\/+$/, '');
  if (!normalized) throw new TaskValidationError('locked_paths 不能包含空路径');
  if (normalized.startsWith('!')) {
    throw new TaskValidationError(`locked_paths 不支持否定模式: ${value}`);
  }
  if (!isSafeRepoPath(normalized)) {
    throw new TaskValidationError(`locked_paths 必须使用仓库内相对 POSIX 路径，且不能包含 ..: ${value}`);
  }
  normalized = normalized.replace(/\/{2,}/g, '/');
  return normalized;
}

export function prepareTask(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) {
    throw new TaskValidationError('任务必须是 JSON 对象');
  }
  assertTaskIds(task);
  if (typeof task.title !== 'string' || !task.title.trim()) {
    throw new TaskValidationError(`任务 ${taskKey(task)} 缺少 title`);
  }

  const normalized = { ...task };
  normalized.title = task.title.trim();
  normalized.status = String(task.status ?? 'TODO').toUpperCase();
  normalized.risk_level = String(task.risk_level ?? 'LOW').toUpperCase();
  normalized.locked_paths = task.locked_paths;
  normalized.depends_on = task.depends_on ?? [];
  normalized.owner = task.owner ?? null;
  normalized.claim_token = task.claim_token ?? 0;
  normalized.retry_count = task.retry_count ?? 0;
  normalized.last_error = task.last_error ?? null;
  normalized.heartbeat_at = task.heartbeat_at ?? null;
  normalized.lease_expires_at = task.lease_expires_at ?? null;
  normalized.priority = task.priority ?? 2;
  if (task.role === undefined || task.role === null || task.role === '') {
    normalized.role = null;
  } else if (typeof task.role === 'string') {
    normalized.role = task.role.trim().toUpperCase();
  } else {
    throw new TaskValidationError('role 必须是 LEAD_DEV、SUPPORT_DEV、ALL 或省略');
  }

  if (!STATUSES.includes(normalized.status)) {
    throw new TaskValidationError(`任务状态非法: ${normalized.status}`);
  }
  if (!['LOW', 'HIGH'].includes(normalized.risk_level)) {
    throw new TaskValidationError(`risk_level 必须是 LOW 或 HIGH: ${normalized.risk_level}`);
  }
  if (normalized.role !== null && !TASK_ROLES.includes(normalized.role)) {
    throw new TaskValidationError(
      `任务 role 必须是 ${TASK_ROLES.join(' / ')} 或省略: ${normalized.role}`,
    );
  }
  if (!Number.isInteger(normalized.priority) || normalized.priority < 1 || normalized.priority > 99) {
    throw new TaskValidationError(`priority 必须是 1–99 的整数: ${JSON.stringify(normalized.priority)}`);
  }
  if (!Array.isArray(normalized.locked_paths) || normalized.locked_paths.length === 0) {
    throw new TaskValidationError(`任务 ${taskKey(task)} 必须声明非空的 locked_paths`);
  }
  normalized.locked_paths = normalized.locked_paths.map(normalizeLockedPath);
  if (!Array.isArray(normalized.depends_on) || normalized.depends_on.some((id) => typeof id !== 'string')) {
    throw new TaskValidationError('depends_on 必须是任务 id 字符串数组');
  }
  if (!Number.isInteger(normalized.claim_token) || normalized.claim_token < 0) {
    throw new TaskValidationError('claim_token 必须是非负整数');
  }
  if (!Number.isInteger(normalized.retry_count) || normalized.retry_count < 0) {
    throw new TaskValidationError('retry_count 必须是非负整数');
  }
  if (normalized.owner !== null && typeof normalized.owner !== 'string') {
    throw new TaskValidationError('owner 必须是字符串或 null');
  }
  if (normalized.lease_expires_at !== null && !Number.isFinite(normalized.lease_expires_at)) {
    throw new TaskValidationError('lease_expires_at 必须是毫秒时间戳或 null');
  }
  if (normalized.heartbeat_at !== null && !Number.isFinite(normalized.heartbeat_at)) {
    throw new TaskValidationError('heartbeat_at 必须是毫秒时间戳或 null');
  }
  return normalized;
}

export function validateTask(task) {
  return prepareTask(task);
}

export function isLeaseExpired(task, now = Date.now()) {
  if (!task.lease_expires_at) return true;
  return now > task.lease_expires_at;
}

export function isClaimable(task, now = Date.now()) {
  if (task.status === 'TODO') return true;
  if (!ACTIVE_STATUSES.has(task.status)) return false;
  return isLeaseExpired(task, now);
}

export function isLeaseTakeover(task, now = Date.now()) {
  return ACTIVE_STATUSES.has(task.status) && isLeaseExpired(task, now);
}

export function roleMatches(task, nodeRole = 'ALL') {
  if (!task.role || task.role === 'ALL') return true;
  if (!nodeRole || nodeRole === 'ALL') return true;
  return task.role === nodeRole;
}

/**
 * Role affinity only restricts a fresh claim. Once a task's lease has
 * expired, any online node may take it over as the last-resort availability
 * mechanism described by the three-role PRD.
 */
export function isClaimableByRole(task, nodeRole = 'ALL', now = Date.now()) {
  if (!isClaimable(task, now)) return false;
  if (isLeaseTakeover(task, now)) return true;
  return roleMatches(task, nodeRole);
}

export function compareTaskPriority(a, b) {
  const priorityA = Number.isInteger(a.priority) ? a.priority : 99;
  const priorityB = Number.isInteger(b.priority) ? b.priority : 99;
  if (priorityA !== priorityB) return priorityA - priorityB;
  return taskLabel(a).localeCompare(taskLabel(b));
}

function globToRegExp(pattern) {
  let output = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          output += '(?:.*/)?';
          i += 2;
        } else {
          output += '.*';
          i += 1;
        }
      } else {
        output += '[^/]*';
      }
    } else if (char === '?') {
      output += '[^/]';
    } else if (char === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close === -1) {
        output += '\\[';
      } else {
        output += pattern.slice(i, close + 1);
        i = close;
      }
    } else if (char === '\\') {
      output += '\\\\';
    } else if ('.+^$(){}|'.includes(char)) {
      output += `\\${char}`;
    } else {
      output += char;
    }
  }
  output += '$';
  return new RegExp(output);
}

/**
 * Match a repo-relative POSIX path against a task's locked_paths.
 * A plain file path matches exactly; a plain directory path matches its
 * descendants; * ** ? globs are supported. The empty path is never allowed.
 */
export function pathMatchesAllowed(filePath, patterns) {
  const file = normalizePosixPath(filePath).replace(/^\.\//, '');
  if (!file) return false;
  for (const rawPattern of patterns || []) {
    const pattern = normalizePosixPath(rawPattern).replace(/\/+$/, '');
    if (!pattern) continue;
    if (/[*?]/.test(pattern)) {
      if (globToRegExp(pattern).test(file)) return true;
    } else if (file === pattern || file.startsWith(`${pattern}/`)) {
      return true;
    }
  }
  return false;
}

function patternSegments(pattern) {
  const normalized = normalizePosixPath(pattern).replace(/\/+$/, '');
  const tokens = normalized.split('/');
  if (!/[*?[]/.test(normalized)) tokens.push('**');
  return tokens;
}

function segmentPatternsOverlap(a, b) {
  // Character classes are rare in locked_paths; treating them as potentially
  // overlapping is the conservative choice for a pre-flight conflict check.
  if (a.includes('[') || b.includes('[')) return true;
  // `**` inside a segment has cross-segment semantics in globToRegExp. Treat it
  // conservatively rather than pretending it is an ordinary `*`.
  if (a.includes('**') || b.includes('**')) return true;

  const memo = new Map();
  const go = (i, j) => {
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let result = false;
    if (i === a.length && j === b.length) {
      result = true;
    } else if (i < a.length && a[i] === '*') {
      result = go(i + 1, j) || (j < b.length && go(i, j + 1));
    } else if (j < b.length && b[j] === '*') {
      result = go(i, j + 1) || (i < a.length && go(i + 1, j));
    } else if (i < a.length && j < b.length) {
      const charA = a[i];
      const charB = b[j];
      if (charA === '?' || charB === '?' || charA === charB) {
        result = go(i + 1, j + 1);
      }
    }
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
}

function segmentSequenceOverlap(a, b) {
  const memo = new Map();
  const go = (i, j) => {
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let result = false;
    if (i === a.length && j === b.length) {
      result = true;
    } else if (i < a.length && a[i] === '**') {
      result = go(i + 1, j) || (j < b.length && go(i, j + 1));
    } else if (j < b.length && b[j] === '**') {
      result = go(i, j + 1) || (i < a.length && go(i + 1, j));
    } else if (i < a.length && j < b.length) {
      result = segmentPatternsOverlap(a[i], b[j]) && go(i + 1, j + 1);
    }
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
}

/**
 * Conservative glob-aware overlap test used by `dsh-swarm validate`.
 * A plain path (no wildcard) is treated as a directory/file prefix, matching
 * `pathMatchesAllowed` semantics: `src/feature` can allow descendants.
 */
export function pathPatternsOverlap(patternA, patternB) {
  const a = patternSegments(patternA);
  const b = patternSegments(patternB);
  if (segmentSequenceOverlap(a, b)) return true;
  return false;
}

export function findTaskPathConflicts(tasks) {
  const active = tasks.filter((task) => !TERMINAL_STATUSES.has(task.status));
  const conflicts = [];
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      const a = active[i];
      const b = active[j];
      for (const pathA of a.locked_paths || []) {
        for (const pathB of b.locked_paths || []) {
          if (pathPatternsOverlap(pathA, pathB)) {
            conflicts.push({
              tasks: [taskLabel(a), taskLabel(b)],
              paths: [pathA, pathB],
              message: `任务 [${taskLabel(a)}] (${pathA}) 与 任务 [${taskLabel(b)}] (${pathB}) 存在路径重叠冲突`,
            });
          }
        }
      }
    }
  }
  return conflicts;
}

export function protectedPathReason(filePath) {
  const normalized = normalizePosixPath(filePath).replace(/^\.\//, '');
  const lower = normalized.toLowerCase();
  if (lower === 'tests/acceptance' || lower.startsWith('tests/acceptance/')) {
    return '验收测试目录 tests/acceptance/ 对 Worker 只读';
  }
  if (lower === '.ai-sync' || lower.startsWith('.ai-sync/')) {
    return '集群状态目录 .ai-sync/ 只能由调度器写入';
  }
  if (lower === '.dsh-swarm' || lower.startsWith('.dsh-swarm/')) {
    return '本地调度器目录 .dsh-swarm/ 不可提交';
  }
  if (lower === '.git' || lower.startsWith('.git/')) {
    return '.git 元数据不可修改';
  }
  return null;
}

export function hasSensitivePath(task) {
  const patterns = task.locked_paths || [];
  return patterns.some((pattern) => {
    const normalized = normalizePosixPath(pattern);
    return SENSITIVE_SEGMENT_RE.test(normalized) || /(^|\/)\.github\/workflows(\/|$)/i.test(normalized);
  });
}

export function effectiveRisk(task) {
  return task.risk_level === 'HIGH' || hasSensitivePath(task) ? 'HIGH' : 'LOW';
}

export function riskEscalationReason(task) {
  if (task.risk_level === 'HIGH' || hasSensitivePath(task)) return 'locked_paths 涉及数据库/鉴权/支付/CI 或范围过宽';
  return null;
}

export function isKebabCaseFilename(filePath) {
  const base = path.posix.basename(normalizePosixPath(filePath));
  if (!base) return true;
  if (base.startsWith('.')) return true;
  const stem = base.split('.')[0].toLowerCase();
  if (MANIFEST_EXEMPT_STEMS.has(stem)) return true;
  return /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+)*$/.test(base);
}

export function findCaseCollisions(paths) {
  const groups = new Map();
  for (const file of paths) {
    const normalized = normalizePosixPath(file).toLowerCase();
    const bucket = groups.get(normalized);
    if (bucket) {
      if (!bucket.includes(file)) bucket.push(file);
    } else {
      groups.set(normalized, [file]);
    }
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

export function taskDependencyIds(task) {
  return (task.depends_on || []).map((dep) => String(dep));
}

export function isDependencySatisfied(dep, doneTasks, task) {
  if (doneTasks.has(dep)) return true;
  if (doneTasks.has(`${task.req_id}/${dep}`)) return true;
  if (doneTasks.has(`${task.req_id}-${dep}`)) return true;
  return false;
}
