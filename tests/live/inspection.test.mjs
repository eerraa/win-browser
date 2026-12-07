import test from 'node:test';
import { electronExecutable } from './electron-executable.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';


import { camoufoxExecutable, connectionPaths } from '../../src/shared/paths.mjs';
import { runInspectionScenarios } from './inspection-scenarios.mjs';

process.env.WB_INSPECTION = '1';
process.env.WB_HANDOFF_HTTP = '1';
process.env.WB_MASK_FIELDS = 'account,x-customer';

test('real Electron inspects masked traffic and cancels a delayed body on Stop', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'wb-inspect-live-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(electronExecutable,
    [path.resolve('tests/live/analysis-harness.mjs'), directory, '--inspection'], { env, timeout: 55000 });
  assert.match(stdout, /INSPECTION_PASSED/);
});

test('real Camoufox inspects masked traffic and cancels a delayed body on Stop', { timeout: 60000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wb-inspect-live-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const { CamoufoxHost } = await import('../../src/browser/camoufox/host.mjs');
  const { CamoufoxFrameDriver } = await import('../../src/browser/camoufox/driver.mjs');
  const cfx = camoufoxExecutable(process.cwd());
  const channel = randomUUID();
  const paths = connectionPaths(root, channel);
  await mkdir(paths.directory, { recursive: true });
  await runInspectionScenarios({ engine: 'camoufox', root, directory: paths.analysis, driver: CamoufoxFrameDriver, bodyMethod: 'jugglerResponseBody',
    createHost: () => new CamoufoxHost({ dataRoot: root, dataDir: paths.directory, channel, enableRdp: true,
      executablePath: cfx.executablePath, camoufoxVersion: cfx.version, onRevokeConnection() {} }),
    control: (host, tabId, _url, action) => host.triggerControlBarAction(action, tabId),
  });
});
