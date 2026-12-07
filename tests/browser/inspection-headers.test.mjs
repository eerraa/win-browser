import assert from 'node:assert/strict';
import test from 'node:test';

process.env.WB_INSPECTION = '1';
process.env.WB_MASK_FIELDS = 'x-private';
const { inspectNetworkHeaders } = await import('../../src/browser/devtools/header-evidence.mjs');
const { compareSources, sourceOf } = await import('../../src/browser/devtools/inspection-source.mjs');
const { DevToolsRecorder } = await import('../../src/browser/devtools/recorder.mjs');
const { inspectTraffic, invalidateInspection } = await import('../../src/browser/devtools/inspection.mjs');

function block(...lines) {
  return ['HTTP/1.1 200 OK', ...lines, '', ''].join('\r\n');
}

test('validated HTTP/1 fields preserve order, repeated names, casing and source whitespace', () => {
  const headers = { 'X-Duplicate': 'first\nthird', 'x-duplicate': 'second', 'X-Private': 'FixtureSensitiveValue' };
  const lines = ['X-Duplicate: first', 'x-duplicate:\t second  ', 'X-Duplicate: third', 'X-Private: FixtureSensitiveValue'];
  const projected = inspectNetworkHeaders(headers, { engine: 'cdp', status: 200, text: block(...lines) });
  assert.equal(projected.scope, 'validated-http1-header-text');
  assert.deepEqual(projected.rows, [
    { name: 'X-Duplicate', value: 'first' }, { name: 'x-duplicate', value: 'second' },
    { name: 'X-Duplicate', value: 'third' }, { name: 'X-Private', value: '[redacted]' },
  ]);
  const different = inspectNetworkHeaders(headers, { engine: 'cdp', status: 200, text: block(lines[1].trimEnd(), lines[0], ...lines.slice(2)) });
  assert.deepEqual(compareSources({ headers: projected }, { headers: different }).headers, {
    basis: 'engine-http1-header-text', method: 'keyed-sha256', verdict: 'different',
    changedNames: ['x-duplicate'], orderChanged: true,
  });
  assert.ok(!JSON.stringify(projected).includes('FixtureSensitiveValue'));
});

test('raw field merging, unexpected fields and incomplete structured headers limit the evidence', () => {
  const input = { 'X-Public': 'café', 'X-Private': 'FixtureSensitiveValue' };
  const merged = block('X-Public: cafX-Private: FixtureSensitiveValue');
  const untrusted = block('X-Public: cafe', 'X-Extra: FixtureSensitiveValue');
  for (const text of [merged, untrusted, block('X-Public: café', 'X-Private: FixtureSensitiveValue')]) {
    const projected = inspectNetworkHeaders(input, { engine: 'cdp', status: 200, text });
    assert.equal(projected.scope, 'cdp-extra-info');
    assert.deepEqual(projected.rows, [{ name: 'X-Public', value: 'café' }, { name: 'X-Private', value: '[redacted]' }]);
    assert.equal(sourceOf(projected).order, undefined);
  }
  const h2 = inspectNetworkHeaders({ ':path': '/?secret=PRIVATE', 'X-Public': 'visible' }, { engine: 'cdp' });
  assert.deepEqual(h2.rows, [{ name: 'X-Public', value: 'visible' }]);
  assert.equal(h2.omitted, 1);
  assert.equal(sourceOf(h2), undefined);
});

const caller = { signal: new AbortController().signal };

function browser(mode = () => 'automation') {
  const devtools = new DevToolsRecorder(mode, () => 'page');
  devtools.attach(undefined, 'page');
  const wire = {
    send(event, params) { devtools.record('Network.' + event, { requestId: 'request', ...params }); },
    start(redirectResponse, wallTime = Date.now() / 1000) {
      this.send('requestWillBeSent', { wallTime, timestamp: 1, redirectResponse, redirectHasExtraInfo: !!redirectResponse,
        request: { url: 'http://fixture.test/path', method: 'GET', headers: { 'X-Fallback': 'fallback' } } });
    },
    request(value) { this.send('requestWillBeSentExtraInfo', { headers: { 'X-Hop': value } }); },
    response(value, statusCode) { this.send('responseReceivedExtraInfo', { headers: { 'X-Hop': value }, statusCode }); },
    confirm(status = 200) { this.send('responseReceived', { response: { status, headers: { 'X-Fallback': 'fallback' }, mimeType: 'application/json' }, hasExtraInfo: true }); },
    end() { this.send('loadingFinished', { timestamp: 2 }); },
  };
  const read = async (id, side = 'response') => (await inspectTraffic({
    connected: true, devtools, presentation: { generation: 1, assertObservable() {} },
    driver: { devtoolsCommand: async () => ({ body: '{"item":"effective cached entity"}', base64Encoded: false }) },
  }, { id, inspection: { op: 'read', side } }, caller, undefined, () => {})).records[0];
  return { devtools, wire, read };
}

test('CDP associates early and late ExtraInfo with each redirect and separates 304 headers from the effective body', async () => {
  const { wire, read } = browser();
  wire.request('redirect request');
  wire.start();
  wire.response('redirect response', 302);
  wire.start({ status: 302, headers: {}, mimeType: 'text/plain' });
  wire.confirm();
  wire.end();
  assert.equal((await read('n2')).headerCoverage, 'browser-projection');
  wire.response('final revalidation', 304);
  wire.request('final request');
  const redirect = await read('n1');
  assert.equal(redirect.headers.rows[0].value, 'redirect response');
  assert.equal(redirect.body.status, 'unavailable');
  assert.equal((await read('n1', 'request')).headers.rows[0].value, 'redirect request');
  const final = await read('n2');
  assert.equal(final.headers.status, 304);
  assert.equal(final.headers.rows[0].value, 'final revalidation');
  assert.equal(final.bodyScope, 'revalidated-cache-entity');
  assert.equal(final.body.text, '{"item":"effective cached entity"}');
  assert.equal((await read('n2', 'request')).headers.rows[0].value, 'final request');
});

test('CDP retains base headers after ambiguous status or a privacy transition', async () => {
  for (const interruption of ['status', 'Stop', 'detach', 'eviction']) {
    let mode = 'automation';
    const { devtools, wire, read } = browser(() => mode);
    wire.start(undefined, (Date.now() - 1000) / 1000);
    wire.confirm();
    wire.end();
    wire.request('extra request');
    if (interruption === 'Stop') {
      mode = 'paused';
      devtools.boundary();
      mode = 'automation';
      devtools.boundary();
    } else if (interruption === 'detach') {
      devtools.detach(undefined);
      devtools.attach(undefined, 'page');
    } else if (interruption === 'eviction') {
      for (let index = 0; index < 128; index++) {
        wire.send('requestWillBeSentExtraInfo', { requestId: 'early-' + index, headers: { 'X-Hop': 'extra' } });
      }
    }
    wire.response('unassociated response', interruption === 'status' ? 201 : 200);
    const result = await read('n1');
    assert.equal(result.headers?.rows[0].value, interruption === 'detach' ? undefined : 'fallback');
    assert.ok(!JSON.stringify(result).includes('unassociated'));
  }
});

test('Firefox header enrichment requires a matching channel and discards in-flight data on Stop', async () => {
  let mode = 'automation';
  const devtools = new DevToolsRecorder(() => mode, () => 'page');
  const url = 'http://fixture.test/path';
  const id = '5-redirect1';
  devtools.recordJuggler('Network.requestWillBeSent', { requestId: id, url, method: 'GET', headers: [] });
  devtools.recordJuggler('Network.responseReceived', { requestId: id, status: 204, headers: [] });
  devtools.recordJuggler('Network.requestFinished', { requestId: id });
  const entry = devtools.inspectionTarget(devtools.inspectionToken('n1'));
  const epoch = Symbol(), currentEpoch = Symbol();
  const wrong = { resourceId: 5, actor: 'other', url: url + '?token=same-in-masked-view', method: 'GET', innerWindowId: 1 };
  devtools.recordRdp('available', 'network-event', wrong, null, epoch);
  assert.equal(devtools.inspectionHeaderActor(entry), undefined);
  devtools.recordRdp('available', 'network-event', { ...wrong, actor: 'test', url }, null, epoch);
  assert.equal(devtools.inspectionHeaderActor(entry), undefined);
  devtools.recordRdp('available', 'network-event', { ...wrong, actor: 'test', url }, null, currentEpoch);
  assert.equal(devtools.inspectionHeaderActor(entry).actor, 'test');
  const entered = Promise.withResolvers(), hold = Promise.withResolvers();
  const page = { connected: true, devtools, presentation: { generation: 1, assertObservable() {} } };
  const read = inspectTraffic(page, { id: 'n1', inspection: { op: 'read' } }, caller, undefined, () => {}, () => {
    entered.resolve();
    return hold.promise;
  });
  const refused = assert.rejects(read, { code: 'AUTOMATION_PAUSED' });
  await entered.promise;
  page.paused = true;
  mode = 'paused';
  devtools.boundary();
  invalidateInspection(page);
  hold.resolve(inspectNetworkHeaders([{ name: 'X-Late', value: 'PRIVATE_CANARY' }], { engine: 'rdp' }));
  await refused;
});
