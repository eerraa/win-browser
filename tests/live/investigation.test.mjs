import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CamoufoxHost } from '../../src/browser/camoufox/host.mjs';
import { CamoufoxFrameDriver } from '../../src/browser/camoufox/driver.mjs';
import { camoufoxExecutable, connectionPaths } from '../../src/shared/paths.mjs';
import { installOperatorMap, investigationFixture, runInvestigationWorkflow } from '../fixtures/investigation.mjs';
import { waitForAnalysis } from '../fixtures/analysis.mjs';

test('real Camoufox compares synthetic submissions and freezes mapped evidence across privacy transitions', { timeout: 60000 }, async t => {
  const site = await investigationFixture();
  const root = await mkdtemp(path.join(os.tmpdir(), 'wb-investigation-live-'));
  let host;
  t.after(async () => {
    try { await host?.close(); }
    finally {
      await site.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const channel = randomUUID();
  const paths = connectionPaths(root, channel);
  await mkdir(paths.directory, { recursive: true });
  const map = await installOperatorMap(root);
  const cfx = camoufoxExecutable(process.cwd());
  host = new CamoufoxHost({ dataRoot: root, dataDir: paths.directory, channel, headless: true, enableRdp: true,
    executablePath: cfx.executablePath, camoufoxVersion: cfx.version, onRevokeConnection() {} });
  const owner = { sessionId: 'investigation-live', signal: new AbortController().signal, assertLive() {} };
  let calls = 0;
  const call = () => ({ ...owner, callId: 'live-' + ++calls });
  const browse = args => host.execute(args, call());
  const analyze = args => host.analyze(args, call());
  const workflow = await runInvestigationWorkflow({ browse, analyze, root, url: site.url });
  assert.equal(site.submissions, 2);
  const { tabId, source, sourceArgs, snapshotId, network, console: error, get, click, capture, list } = workflow;

  await unlink(map);
  assert.deepEqual(await analyze(sourceArgs), source);
  const missing = await capture();
  const missingRow = (await list(missing.snapshotId, 'console', { text: 'page synthetic failure' })).rows[0];
  const missingDetail = await analyze({ action: 'get', snapshotId: missing.snapshotId, id: missingRow.id });
  const missingSource = await analyze({ action: 'source', snapshotId: missing.snapshotId, stackFrame: missingDetail.frames[0].stackFrame });
  assert.equal(missingSource.status, 'map-unavailable');
  assert.deepEqual(missingSource.generated, source.generated);

  await click('Load bundle again');
  const ambiguous = await capture();
  const ambiguousRow = (await list(ambiguous.snapshotId, 'console', { text: 'page synthetic failure' })).rows[0];
  const ambiguousDetail = await analyze({ action: 'get', snapshotId: ambiguous.snapshotId, id: ambiguousRow.id });
  assert.equal(ambiguousDetail.frames[0].mapping.status, 'ambiguous-source');
  assert.equal(site.mapRequests, 0);

  const originalRead = CamoufoxFrameDriver.prototype.jugglerResponseBody;
  let entered, unblock;
  const blockBody = async (boundary, code) => {
    entered = Promise.withResolvers();
    unblock = Promise.withResolvers();
    CamoufoxFrameDriver.prototype.jugglerResponseBody = async function (...args) {
      entered.resolve();
      await unblock.promise;
      return originalRead.apply(this, args);
    };
    try {
      const pending = capture();
      const refused = assert.rejects(pending, { code });
      await Promise.race([entered.promise, refused.then(() => assert.fail('Capture ended before the body read'))]);
      await boundary();
      await refused;
      await assert.rejects(get(error.id), { code });
      await assert.rejects(analyze({ action: 'report', op: 'export', snapshotId, evidenceIds: [error.id] }), { code });
    } finally {
      unblock.resolve();
      CamoufoxFrameDriver.prototype.jugglerResponseBody = originalRead;
    }
    assert.equal(host.triggerControlBarAction('resume', tabId), true);
    await waitForAnalysis(async () => (await browse({ action: 'list_tabs' })).tabs.some(tab =>
      tab.tabId === tabId && tab.mode === 'automation' && !tab.paused), 'toolbar return');
    assert.deepEqual(await get(network.id), network);
    assert.deepEqual(await analyze(sourceArgs), source);
  };
  await blockBody(() => host.triggerControlBarAction('stop-automation', tabId), 'AUTOMATION_PAUSED');
  await blockBody(() => browse({ action: 'handoff', tabId }), 'PRIVATE_HANDOFF');

  await browse({ action: 'close_tab', tabId });
  await assert.rejects(analyze(sourceArgs), { code: 'SNAPSHOT_UNAVAILABLE' });
  await host.close();
});
