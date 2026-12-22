import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../src/process.mjs';

test('timeout kills the whole process group, including grandchildren', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-process-group-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const pidFile = path.join(root, 'child.pid');
  const script = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(process.env.CHILD_PID_FILE, String(child.pid));
setInterval(() => {}, 1000);
`;
  const env = { ...process.env, CHILD_PID_FILE: pidFile };
  await assert.rejects(
    () => runProcess(process.execPath, ['-e', script], { env, timeoutMs: 1500 }),
    /命令执行超时/,
  );

  const pid = Number(await fs.readFile(pidFile, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 0);
  await new Promise((resolve) => setTimeout(resolve, 100));
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  if (alive) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Ignore cleanup failures.
    }
  }
  assert.equal(alive, false);
});
