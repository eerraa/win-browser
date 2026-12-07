import test from 'node:test';
import { electronExecutable } from './electron-executable.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { CamoufoxHost } from '../../src/browser/camoufox/host.mjs';
import { CamoufoxFrameDriver } from '../../src/browser/camoufox/driver.mjs';
import { camoufoxExecutable, connectionPaths } from '../../src/shared/paths.mjs';
import { runAnalysisScenarios } from './analysis-scenarios.mjs';

test('real Electron exports only eligible masked HTTP and cancels on Stop and handoff', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'wb-analysis-live-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(electronExecutable,
    [path.resolve('tests/live/analysis-harness.mjs'), directory], { env, timeout: 55000 });
  assert.match(stdout, /ANALYSIS_CONTRACT_PASSED/);
});

test('real Camoufox exports only eligible masked HTTP and WebSocket metadata, and cancels on Stop and handoff', { timeout: 60000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wb-analysis-live-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const cfx = camoufoxExecutable(process.cwd());
  const channel = randomUUID();
  const paths = connectionPaths(root, channel);
  await mkdir(paths.directory, { recursive: true });
  await runAnalysisScenarios({ engine: 'camoufox', root, directory: paths.analysis, driver: CamoufoxFrameDriver, bodyMethod: 'jugglerResponseBody',
    createHost: () => new CamoufoxHost({ dataRoot: root, dataDir: paths.directory, channel, headless: true, enableRdp: true,
      executablePath: cfx.executablePath, camoufoxVersion: cfx.version, onRevokeConnection() {} }),
    control: (host, tabId, _url, action) => host.triggerControlBarAction(action, tabId),
  });
});
