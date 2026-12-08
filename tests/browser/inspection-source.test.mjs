import assert from 'node:assert/strict';
import test from 'node:test';
import { DevToolsRecorder } from '../../src/browser/devtools/recorder.mjs';
import { inspectRequest, inspectHeaders, inspectResponse } from '../../src/browser/devtools/inspection-entity.mjs';
import { compareSources, sourceOf } from '../../src/browser/devtools/inspection-source.mjs';
import { captureInspectionResponse, inspectTraffic, invalidateInspection } from '../../src/browser/devtools/inspection.mjs';

test('original comparisons detect masked header values, repeated rows and binary differences hidden by the decoder', () => {
  const make = (secret, byte) => {
    const raw = Buffer.from([0x0a, 1, byte]);
    const body = inspectRequest('application/protobuf', [{ bytes: raw.subarray(0, 1).toString('base64') },
      { bytes: raw.subarray(1).toString('base64') }], undefined, '3', true);
    const headers = inspectHeaders([{ name: 'Set-Cookie', value: 'a=fixture' }, { name: 'Set-Cookie', value: 'b=' + secret }]);
    return { headers, body, bodySource: sourceOf(body) };
  };
  const a = make('SampleA', 255), b = make('SampleB', 254);
  assert.deepEqual(a.body, b.body);
  assert.deepEqual(a.headers, b.headers);
  const diff = compareSources(a, b);
  assert.deepEqual(diff.headers.changedNames, ['Set-Cookie']);
  assert.deepEqual(diff.body, { basis: 'entity-bytes', method: 'keyed-sha256', verdict: 'different' });
  assert.equal(compareSources(a, make('SampleA', 255)).verdict, 'equal');
  assert.doesNotMatch(JSON.stringify([diff, a.headers, a.body]), /SampleA|SampleB|[a-f0-9]{64}/);
});

test('engine-decoded text, entity bytes and unavailable prefixes retain distinct comparison evidence', async () => {
  const headers = inspectHeaders({});
  const read = async reply => {
    const body = await inspectResponse({ devtoolsCommand: async () => reply }, { mt: 'text/plain' }, undefined, undefined, true);
    return { headers, bodySource: sourceOf(body) };
  };
  const text = await read({ body: '한글', base64Encoded: false });
  const bytes = await read({ body: Buffer.from('한글').toString('base64'), base64Encoded: true });
  assert.equal(compareSources(text, text).body.basis, 'decoded-text');
  assert.equal(compareSources(text, bytes).verdict, 'indeterminate');
  const partial = await read({ body: 'prefix', truncated: true });
  assert.equal(compareSources(partial, partial).verdict, 'indeterminate');
  const over = await read({ body: 'x'.repeat(1048577) });
  assert.equal(compareSources(over, over).body.verdict, 'indeterminate');
  const missingPart = inspectRequest('text/plain', [{ bytes: 'YQ==' }, {}], 'a', '1', true);
  assert.equal(sourceOf(missingPart), undefined);
});

test('completion evidence survives engine buffer eviction and a capture interrupted by Stop stays unknown', async () => {
  const recorder = new DevToolsRecorder(() => 'automation', () => 'page');
  const page = { connected: true, presentation: { mode: 'automation', generation: 1, assertObservable() {} },
    devtools: recorder, driver: { devtoolsCommand: async () => ({ body: 'original reply' }) } };
  const caller = { signal: new AbortController().signal };
  const entries = [];
  for (const key of ['a', 'b', 'c']) {
    recorder.record('Network.requestWillBeSent', { requestId: key, request: { url: 'http://fixture.test/', method: 'GET', headers: {} },
      wallTime: Date.now() / 1000, timestamp: 1 });
    recorder.record('Network.responseReceived', { requestId: key, response: { status: 200, mimeType: 'text/plain', headers: {} } });
    recorder.record('Network.loadingFinished', { requestId: key, timestamp: 2 });
    entries.push(recorder.inspectionTarget(recorder.inspectionToken('n' + (entries.length + 1))));
  }
  await captureInspectionResponse(page, entries[0]);
  await captureInspectionResponse(page, entries[1]);
  const held = Promise.withResolvers();
  page.driver.devtoolsCommand = () => held.promise;
  const late = captureInspectionResponse(page, entries[2]);
  invalidateInspection(page);
  held.resolve({ body: 'original reply' });
  await late;
  page.driver.devtoolsCommand = async () => { throw new Error('evicted'); };
  const compare = otherId => inspectTraffic(page, { id: 'n1', inspection: { op: 'compare', otherId } }, caller, undefined, () => {});
  const retained = await inspectTraffic(page, { id: 'n1', inspection: { op: 'read', view: 'source' } }, caller, undefined, () => {});
  assert.deepEqual(retained.records[0].body, { representation: 'decoded-text', text: 'original reply', status: 'complete' });
  const preserved = await compare('n2');
  assert.equal(preserved.records[0].body.status, 'unavailable');
  assert.equal(preserved.source.body.verdict, 'equal');
  assert.equal((await compare('n3')).source.body.verdict, 'indeterminate');
});
