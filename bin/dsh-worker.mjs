#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// Use the model/provider that the user is currently using in dsh web. The
// shipped headless profile hard-codes deepseek-official and does not read the
// web profile's saved credentials, so a plain `dsh headless` can silently fall
// back to the wrong provider (or no balance). This worker builds a temporary
// headless overlay from the web profile's current model entries, injects the
// API keys from dsh's credential refs, then invokes dsh headless.

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const MODEL_PROFILE = process.env.DSH_SWARM_MODEL_PROFILE || 'web';

function log(message) {
  if (process.env.DSH_SWARM_DEBUG === '1') {
    console.error(`[dsh-worker] ${message}`);
  }
}

function extractTopLevelEntry(text, id) {
  const lines = text.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^- id:\s*(\S+)\s*$/);
    if (match && match[1] === id) start = i;
  }
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^- id:/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function buildModelPatch() {
  const source = path.join(DSH_HOME, 'profiles', MODEL_PROFILE, 'cordis.patch.yml');
  let text;
  try {
    text = fs.readFileSync(source, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { patch: '', source, provider: null, model: null };
    throw error;
  }
  const entries = ['agent-default-model', 'llm-pi-ai']
    .map((id) => extractTopLevelEntry(text, id))
    .filter(Boolean);
  if (entries.length === 0) return { patch: '', source, provider: null, model: null };
  const patch = `${entries.join('\n')}\n`;

  const modelBlock = entries.find((entry) => /^- id: agent-default-model/.test(entry)) || '';
  const providerMatch = modelBlock.match(/provider:\s*([^\s#]+)/);
  const modelMatch = modelBlock.match(/model:\s*([^\s#]+)/);
  return {
    patch,
    source,
    provider: providerMatch?.[1] || null,
    model: modelMatch?.[1] || null,
  };
}

function readCredentialRefs() {
  const file = path.join(DSH_HOME, '.credentials.yaml');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }

  const refs = {};
  let inRefs = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^refs:\s*$/.test(line)) {
      inRefs = true;
      continue;
    }
    if (!inRefs) continue;
    if (/^\S/.test(line)) break;
    const match = line.match(/^\s{2}([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value) refs[match[1]] = value;
  }
  return refs;
}

function cleanup(patchPath) {
  if (!patchPath) return;
  try {
    fs.rmSync(patchPath, { force: true });
  } catch {
    // Cleanup is best-effort.
  }
}

let patchPath = null;
try {
  const { patch, source, provider, model } = buildModelPatch();
  const env = { ...process.env };

  for (const [name, value] of Object.entries(readCredentialRefs())) {
    if (!env[name]) env[name] = value;
  }

  if (patch) {
    patchPath = path.join(
      os.tmpdir(),
      `dsh-swarm-worker-model-${process.pid}-${Date.now()}.yml`,
    );
    fs.writeFileSync(patchPath, patch, { mode: 0o600 });
    log(`model source=${source} provider=${provider || '?'} model=${model || '?'}`);
  } else {
    console.error(
      `[dsh-worker] 无法从 ${source} 读取当前 web 模型配置；回退到 headless 默认模型`,
    );
  }

  const permissionMode = process.env.DSH_SWARM_WORKER_PERMISSION_MODE || 'workspace-write';
  const approvalPolicy = process.env.DSH_SWARM_WORKER_APPROVAL_POLICY || 'never';
  const args = ['--profile', 'headless'];
  if (patchPath) args.push('--patch', patchPath);
  args.push(
    '--permission-mode',
    permissionMode,
    '--approval-policy',
    approvalPolicy,
    ...process.argv.slice(2),
  );

  const child = spawn('dsh', args, {
    cwd: process.cwd(),
    env,
    stdio: 'inherit',
  });

  const forward = (signal) => {
    try {
      child.kill(signal);
    } catch {
      // The child may have already exited.
    }
  };
  const onSigint = () => forward('SIGINT');
  const onSigterm = () => forward('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  child.on('error', (error) => {
    cleanup(patchPath);
    console.error(`[dsh-worker] 无法启动 dsh: ${error.message}`);
    process.exit(1);
  });
  child.on('exit', (code) => {
    cleanup(patchPath);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    process.exit(code ?? 1);
  });
} catch (error) {
  cleanup(patchPath);
  console.error(`[dsh-worker] ${error.message}`);
  process.exit(1);
}
