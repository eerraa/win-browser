import test from 'node:test';
import assert from 'node:assert/strict';
import { PrivacyWindows } from '../../src/browser/devtools/privacy.mjs';

process.env.WB_INSPECTION = '1';
delete process.env.WB_MASK_FIELDS;
const [{ inspectTraffic }, { DevToolsRecorder }, { inspectHeaders }] = await Promise.all([
  import('../../src/browser/devtools/inspection.mjs'),
  import('../../src/browser/devtools/recorder.mjs'),
  import('../../src/browser/devtools/inspection-entity.mjs'),
]);

function record(recorder, key, session, { url = 'http://fixture.test/data', method = 'GET', status = 200 } = {}) {
  recorder.record('Network.requestWillBeSent', { requestId: key, request: { url, method, headers: {} },
    wallTime: (Date.now() - 1000) / 1000, timestamp: 1 }, session);
  recorder.record('Network.responseReceived', { requestId: key, response: { status, headers: {}, mimeType: 'text/plain' } }, session);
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

test('inspection comparison defaults to a compact verdict and keeps explicit detail available', async () => {
  const recorder = new DevToolsRecorder(() => 'automation', () => 'page');
  record(recorder, 'first');
  record(recorder, 'second');
  const plain = 'Public fixture response. '.repeat(700).slice(0, 16382);
  const page = { connected: true, presentation: { generation: 1, assertObservable() {} }, devtools: recorder,
    driver: { devtoolsCommand(_command, params) {
      return { body: plain + (params.requestId === 'first' ? ' A' : ' B'), base64Encoded: false };
    } } };
  const caller = { signal: new AbortController().signal };
  const compare = view => inspectTraffic(page,
    { id: 'n1', inspection: { op: 'compare', otherId: 'n2', ...(view ? { view } : {}) } }, caller, undefined, () => {});
  const summary = await compare();
  assert.equal(summary.view, 'summary');
  assert.equal(summary.source.body.verdict, 'different');
  assert.equal(summary.bodyDifference.firstByte, 16383);
  assert.equal(summary.records[0].body.text, undefined);
  assert.equal(summary.records[0].headers.rows, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 1024);
  const raw = await compare('raw');
  assert.equal(raw.records[0].body.text, plain + ' A');
  assert.equal(raw.records[1].body.text, plain + ' B');
  assert.deepEqual(raw.source, summary.source);
});

test('inspection narrows retained rows by projected URL, method and status before reading bodies', async () => {
  const recorder = new DevToolsRecorder(() => 'automation', () => 'page');
  record(recorder, 'older', undefined, { url: 'http://fixture.test/older?token=PRIVATE_CANARY', method: 'POST', status: 503 });
  for (let i = 0; i < 999; i++) record(recorder, 'noise' + i);
  const reads = [];
  const page = { connected: true, presentation: { generation: 1, assertObservable() {} }, devtools: recorder,
    driver: { devtoolsCommand(_command, { requestId }) {
      reads.push(requestId);
      return { body: 'public incident', base64Encoded: false };
    } } };
  const caller = { signal: new AbortController().signal };
  const args = { filter: '/older method:POST status:5xx', inspection: { op: 'search', body: 'incident' } };
  const result = await inspectTraffic(page, args, caller, undefined, () => {});
  assert.deepEqual(result.matches, ['n1']);
  assert.equal(result.examined, 1);
  assert.equal(result.nextBefore, undefined);
  assert.deepEqual(reads, ['older']);
  const hidden = await inspectTraffic(page,
    { filter: 'PRIVATE_CANARY', inspection: { op: 'search' } }, caller, undefined, () => {});
  assert.deepEqual(hidden.matches, []);
  assert.deepEqual(reads, ['older']);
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
