import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../src/process.mjs';
import { createConfig } from '../src/config.mjs';

const WORKER = fileURLToPath(new URL('../bin/dsh-worker.mjs', import.meta.url));

test('worker wrapper mirrors current web model/provider and dsh API keys', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-worker-test-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const dshHome = path.join(root, '.dsh');
  const profileDir = path.join(dshHome, 'profiles', 'web');
  const fakeBin = path.join(root, 'bin');
  const recordFile = path.join(root, 'worker-record.json');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(fakeBin, { recursive: true });

  await fs.writeFile(
    path.join(profileDir, 'cordis.patch.yml'),
    [
      '- id: ui-settings-general',
      '  name: "@deepseek-ai/dsh-client-ui-settings-general"',
      '  config:',
      '    welcomeNoticeVersion: test',
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      '    provider: deploy',
      '    model: test/model-x',
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      '      deploy:',
      '        apiKeyEnv: DEPLOY_API_KEY',
      '        api: openai-completions',
      '        baseURL: https://example.invalid/v1',
      '        models:',
      '          - id: test/model-x',
      '            name: test/model-x',
      '- id: unused-plugin',
      '  name: unused',
      '',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(dshHome, '.credentials.yaml'),
    [
      'version: 1',
      'refs:',
      '  DEPLOY_API_KEY: "deploy-secret"',
      '  SILICONFLOW_API_KEY: "silicon-secret"',
      'records: {}',
      '',
    ].join('\n'),
    'utf8',
  );

  await fs.writeFile(
    path.join(fakeBin, 'dsh'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const patchIndex = args.indexOf('--patch');
const patch = patchIndex >= 0 ? fs.readFileSync(args[patchIndex + 1], 'utf8') : null;
fs.writeFileSync(process.env.WORKER_RECORD, JSON.stringify({
  args,
  patch,
  deployKey: process.env.DEPLOY_API_KEY,
  siliconKey: process.env.SILICONFLOW_API_KEY
}));
console.log('fake dsh ok');
`,
    { mode: 0o755 },
  );

  const result = await runProcess(
    process.execPath,
    [WORKER, 'do the task'],
    {
      cwd: root,
      env: {
        ...process.env,
        DSH_HOME: dshHome,
        WORKER_RECORD: recordFile,
        DSH_SWARM_DEBUG: '1',
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
      timeoutMs: 30_000,
    },
  );
  assert.equal(result.code, 0, result.stderr);
  const record = JSON.parse(await fs.readFile(recordFile, 'utf8'));
  assert.ok(record.args.includes('--profile'));
  assert.ok(record.args.includes('headless'));
  assert.ok(record.args.includes('--patch'));
  assert.ok(record.args.includes('--permission-mode'));
  assert.ok(record.args.includes('workspace-write'));
  assert.ok(record.args.includes('--approval-policy'));
  assert.ok(record.args.includes('never'));
  assert.equal(record.args[record.args.length - 1], 'do the task');
  assert.match(record.patch, /agent-default-model/);
  assert.match(record.patch, /provider: deploy/);
  assert.match(record.patch, /model: test\/model-x/);
  assert.match(record.patch, /llm-pi-ai/);
  assert.doesNotMatch(record.patch, /unused-plugin/);
  assert.equal(record.deployKey, 'deploy-secret');
  assert.equal(record.siliconKey, 'silicon-secret');
});


test('default worker command uses the current-model dsh worker wrapper', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-worker-default-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const config = createConfig({
    repoRoot: root,
    env: {},
    overrides: { heartbeatMs: 1000, leaseMs: 3000 },
  });
  assert.match(config.agentCommand, /bin\/dsh-worker\.mjs/);
});
