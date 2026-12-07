import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectTraffic } from '../../src/browser/devtools/inspection.mjs';
import { DevToolsRecorder } from '../../src/browser/devtools/recorder.mjs';
import { PrivacyWindows } from '../../src/browser/devtools/privacy.mjs';
import { inspectHeaders } from '../../src/browser/devtools/inspection-entity.mjs';

function record(recorder, key, session) {
  recorder.record('Network.requestWillBeSent', { requestId: key, request: { url: 'http://fixture.test/data', method: 'GET', headers: {} },
    wallTime: (Date.now() - 1000) / 1000, timestamp: 1 }, session);
  recorder.record('Network.responseReceived', { requestId: key, response: { status: 200, headers: {}, mimeType: 'text/plain' } }, session);
  recorder.record('Network.loadingFinished', { requestId: key, timestamp: 2 }, session);
}

test('an awaited inspection discards a reused engine id and a shared-worker reply spanning sibling handoff', async () => {
  for (const interrupt of ['reuse', 'handoff']) {
    let automation = true;
    const recorder = new DevToolsRecorder(() => 'automation', () => 'shared_worker', new PrivacyWindows(() => automation));
    record(recorder, 'key', 'worker');
    const entered = Promise.withResolvers(), reply = Promise.withResolvers();
    const page = { connected: true, presentation: { generation: 1, assertObservable() {} }, devtools: recorder,
      driver: { devtoolsCommand() { entered.resolve(); return reply.promise; } } };
    const caller = { signal: new AbortController().signal };
    const result = inspectTraffic(page, { id: 'n1', inspection: { op: 'read' } }, caller, undefined, () => {});
    await entered.promise;
    if (interrupt === 'reuse') record(recorder, 'key', 'worker');
    else { automation = false; recorder.boundary(); automation = true; recorder.boundary(); }
    reply.resolve({ body: 'LATE_CANARY' });
    assert.deepEqual((await result).records, [{ id: 'n1', body: { status: 'unavailable' } }]);
  }
});

test('inspection pagination reports eviction and confines tokens to the selected tab recorder', () => {
  const recorder = new DevToolsRecorder(() => 'automation', () => 'page');
  for (let i = 0; i < 1002; i++) record(recorder, 'key' + i);
  const first = recorder.inspectionPage();
  assert.equal(first.dropped, 2);
  assert.equal(first.ids.length, 8);
  assert.equal(first.ids[0], 'n1002');
  assert.equal(recorder.inspectionPage(first.nextBefore).ids[0], 'n994');
  assert.throws(() => recorder.inspectionToken('n1'), { code: 'UNKNOWN_ENTRY' });
  const empty = new DevToolsRecorder(() => 'automation', () => 'page');
  assert.throws(() => empty.inspectionToken('n1002'), { code: 'UNKNOWN_ENTRY' });
});

test('header inspection retains repeated engine rows and accounts for clipping, omission and credential masking', () => {
  const input = [{ name: 'Set-Cookie', value: 'CANARY' }, { name: 'Set-Cookie', value: 'CANARY2' },
    { name: 'x-long', value: 'a'.repeat(1024) }, ...Array(70).fill({ name: 'x-public', value: 'ok' })];
  const headers = inspectHeaders(input);
  assert.equal(headers.rows.length, 64);
  assert.equal(headers.omitted, 9);
  assert.equal(headers.clipped, 1);
  const jwt = ['{"alg":"HS256"}', '{"sub":"CANARY"}'].map(text => Buffer.from(text).toString('base64url')).join('.') + '.AA';
  const inspected = inspectHeaders({ Authorization: 'Bearer ' + jwt }).rows[0];
  assert.deepEqual(inspected, { name: 'Authorization', value: '[redacted]', jwt: { algorithm: 'HS256', claims: 1, verified: false } });
  assert.deepEqual(headers.rows.slice(0, 2), Array(2).fill({ name: 'Set-Cookie', value: '[redacted]' }));
});
