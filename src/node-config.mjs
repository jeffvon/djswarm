import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJson, UsageError } from './util.mjs';
import { NODE_ROLES } from './tasks.mjs';

/**
 * A clone-local node identity. This is intentionally outside Git: Mac-01 and
 * Mac-02 are different nodes, even when they share a project repository.
 */
export function readNodeConfigFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new UsageError(`节点配置文件不是合法 JSON: ${file}\n${error.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new UsageError(`节点配置文件必须是 JSON 对象: ${file}`);
  }

  const result = {};
  if (data.nodeId !== undefined) {
    if (typeof data.nodeId !== 'string' || !data.nodeId.trim()) {
      throw new UsageError(`节点配置的 nodeId 必须是非空字符串: ${file}`);
    }
    result.nodeId = data.nodeId.trim();
  }
  if (data.nodeRole !== undefined) {
    const role = String(data.nodeRole).trim().toUpperCase();
    if (!NODE_ROLES.includes(role)) {
      throw new UsageError(
        `节点配置的 nodeRole 必须是 ${NODE_ROLES.join(' / ')}: ${data.nodeRole}`,
      );
    }
    result.nodeRole = role;
  }
  if (data.maxSlots !== undefined) {
    if (!Number.isInteger(data.maxSlots) || data.maxSlots < 1) {
      throw new UsageError(`节点配置的 maxSlots 必须是大于 0 的整数: ${data.maxSlots}`);
    }
    result.maxSlots = data.maxSlots;
  }
  return result;
}

export async function writeNodeConfigFile(file, { nodeId, nodeRole, maxSlots }) {
  if (typeof nodeId !== 'string' || !nodeId.trim()) {
    throw new UsageError('节点配置需要非空的 nodeId');
  }
  const role = String(nodeRole || '').trim().toUpperCase();
  if (!NODE_ROLES.includes(role)) {
    throw new UsageError(`节点角色必须是 ${NODE_ROLES.join(' / ')}: ${nodeRole}`);
  }
  if (!Number.isInteger(maxSlots) || maxSlots < 1) {
    throw new UsageError(`节点写槽位必须是大于 0 的整数: ${maxSlots}`);
  }
  const payload = {
    nodeId: nodeId.trim(),
    nodeRole: role,
    maxSlots,
    updatedAt: new Date().toISOString(),
  };
  await atomicWriteJson(file, payload);
  return payload;
}


/**
 * Machine-wide fallback identity. It lets a brand-new project use the same
 * node id/role without asking the operator to repeat join flags for every
 * repository. Project-local node.json always takes precedence.
 */
export function globalNodeConfigPath(env = process.env) {
  const dir = env.DSH_SWARM_HOME
    ? path.resolve(env.DSH_SWARM_HOME)
    : path.join(os.homedir(), '.dsh-swarm');
  return path.join(dir, 'identity.json');
}

export function readGlobalNodeConfig(env = process.env) {
  return readNodeConfigFile(globalNodeConfigPath(env));
}

export async function writeGlobalNodeConfig(env, { nodeId, nodeRole, maxSlots }) {
  const payload = {
    nodeId: nodeId.trim(),
    nodeRole: String(nodeRole || '').trim().toUpperCase(),
    maxSlots,
    updatedAt: new Date().toISOString(),
  };
  if (!payload.nodeId) throw new UsageError('节点配置需要非空的 nodeId');
  if (!NODE_ROLES.includes(payload.nodeRole)) {
    throw new UsageError(`节点角色必须是 ${NODE_ROLES.join(' / ')}: ${nodeRole}`);
  }
  if (!Number.isInteger(payload.maxSlots) || payload.maxSlots < 1) {
    throw new UsageError(`节点写槽位必须是大于 0 的整数: ${maxSlots}`);
  }
  await atomicWriteJson(globalNodeConfigPath(env), payload);
  return payload;
}
