import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

test('Linux launcher resolves the release and reaps detached descendants on EOF and SIGKILL', {
  skip: process.platform !== 'linux', timeout: 30000,
}, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wb-linux-launcher-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const release = path.join(dir, 'versions', 'v1.0.0', 'win-browser');
  for (const folder of ['bin', 'app', 'runtime']) await mkdir(path.join(release, folder), { recursive: true });
  const built = spawnSync('cc', ['-Wall', '-Wextra', '-Werror', '-o',
    path.join(release, 'bin/bridge'), 'native/bridge-linux.c'], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  await symlink(process.execPath, path.join(release, 'runtime/electron'));
  await symlink(release, path.join(dir, 'current'));
  const workerSource = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    child.unref();
    console.log(JSON.stringify({ child: child.pid, worker: process.pid, cwd: process.cwd(),
      mode: process.env.ELECTRON_RUN_AS_NODE, preload: process.env.NODE_OPTIONS }));
    process.stdin.resume();
    process.stdin.once('end', () => process.exit(7));
  `;
  await writeFile(path.join(release, 'app/mcp.cjs'), workerSource);
  await writeFile(path.join(release, 'app/companion-camoufox.cjs'), workerSource);
  const bridge = path.join(dir, 'current/bin/bridge');
  assert.equal(spawnSync(bridge, ['--unknown']).status, 64);
  for (const terminate of [false, true]) {
    const proc = spawn(bridge, ['--mcp'], { cwd: dir, env: { ...process.env, NODE_OPTIONS: '--bad-option' } });
    const exited = once(proc, 'exit');
    t.after(() => { if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL'); });
    const lines = createInterface({ input: proc.stdout });
    const [line] = await once(lines, 'line');
    const { worker, child, cwd, mode, preload } = JSON.parse(line);
    assert.equal(cwd, release);
    assert.equal(mode, '1');
    assert.equal(preload, undefined);
    if (terminate) proc.kill('SIGKILL');
    else proc.stdin.end();
    assert.deepEqual(await exited, terminate ? [null, 'SIGKILL'] : [7, null]);
    for (const pid of [worker, child]) {
      const deadline = Date.now() + 5000;
      while (existsSync(`/proc/${pid}`) && Date.now() < deadline) await delay(20);
      assert.equal(existsSync(`/proc/${pid}`), false);
    }
    lines.close();
  }
  const companion = spawn(bridge, ['--browser'], { cwd: dir });
  const closed = once(companion, 'close');
  t.after(() => { if (companion.exitCode === null && !companion.signalCode) companion.kill('SIGKILL'); });
  const lines = createInterface({ input: companion.stdout });
  const [initial] = await once(lines, 'line');
  const { child, worker } = JSON.parse(initial);
  const receipt = once(lines, 'line');
  companion.stdin.end();
  assert.deepEqual(await receipt, ['WB_TREE_EXITED']);
  for (const pid of [worker, child]) assert.equal(existsSync(`/proc/${pid}`), false);
  assert.deepEqual(await closed, [7, null]);
  lines.close();
});
