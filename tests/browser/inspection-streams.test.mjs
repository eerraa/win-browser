import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

process.env.WB_INSPECTION = '1';
delete process.env.WB_MASK_FIELDS;
const { DevToolsRecorder } = await import('../../src/browser/devtools/recorder.mjs');
const { inspectTraffic } = await import('../../src/browser/devtools/inspection.mjs');

const caller = { signal: new AbortController().signal };

function browser() {
  let mode = 'automation';
  const devtools = new DevToolsRecorder(() => mode, session => session === 'frame' ? 'iframe' : 'page');
  const commands = [];
  const open = requestId => {
    const pending = Promise.withResolvers();
    commands.push({ requestId, pending });
    return pending.promise;
  };
  devtools.attach(undefined, 'page', false, open);
  const send = (method, params, sessionId) => devtools.record('Network.' + method, params, sessionId);
  const setup = (requestId, { status = 200, type = 'text/plain', charset = 'UTF-8', headers = {}, fromDiskCache, method = 'GET' } = {}) => {
    send('requestWillBeSent', { requestId, timestamp: 1, wallTime: Date.now() / 1000, request: { url: 'http://fixture.test/body', method, headers: {} } });
    send('responseReceived', { requestId, response: { status, charset, mimeType: type, fromDiskCache, headers } });
  };
  const data = (requestId, dataLength, data, sessionId) => send('dataReceived', { requestId, dataLength, data }, sessionId);
  const finish = requestId => send('loadingFinished', { requestId, timestamp: 2 });
  const read = async (id = 'n1', more = {}) => {
    return inspectTraffic({
      devtools, connected: true, presentation: { generation: 1, assertObservable() {} },
      driver: { devtoolsCommand: async () => ({ base64Encoded: false, body: 'ordinary decoded text' }) },
    }, { id, inspection: { op: 'read', view: 'source-hex', ...more } }, caller, undefined, () => {});
  };
  return { setup, data, finish, send, commands, open, devtools, read, setMode(next) { mode = next; devtools.boundary(); } };
}

test('CDP assembles the acknowledged prefix and the verified suffix even when completion precedes the acknowledgment', async () => {
  const probe = browser();
  probe.setup('body', { headers: { 'Content-Length': '5' } });
  assert.equal(probe.commands.length, 1);
  probe.data('body', 2);
  probe.data('body', 3, Buffer.from('llo').toString('base64'));
  probe.data('body', 0);
  probe.finish('body');
  probe.commands[0].pending.resolve({ bufferedData: Buffer.from('he').toString('base64') });
  await Promise.resolve();
  const original = (await probe.read()).records[0];
  assert.equal(original.bodyEvidence, 'cdp-response-stream');
  assert.equal(original.body.hex, '68656c6c6f');
  const ordinary = (await probe.read('n1', { view: 'raw' })).records[0].body;
  assert.equal(ordinary.text, 'ordinary decoded text');
});

test('CDP keeps arbitrary bytes private and leaves source display in the engine charset', async () => {
  const probe = browser();
  const bytes = Buffer.from([0xff, 0x80, 0, 0x41]);
  for (const [id, headers, charset] of [
    ['encoded', { 'Content-Encoding': 'gzip', 'Content-Length': '27' }, 'windows-1252'],
    ['identity', { 'Content-Length': '4' }, 'windows-1252'],
  ]) {
    probe.setup(id, { headers, charset });
    probe.commands.at(-1).pending.resolve({ bufferedData: '' });
    probe.data(id, bytes.length, bytes.toString('base64'));
    probe.finish(id);
  }
  await Promise.resolve();
  const result = await probe.read('n1', { op: 'compare', otherId: 'n2', view: 'raw' });
  assert.deepEqual(result.source.body, { basis: 'entity-bytes', method: 'keyed-sha256', verdict: 'equal' });
  assert.ok(result.records.every(record => record.bodyEvidence === 'cdp-response-stream'));
  assert.equal((await probe.read()).records[0].body.hex, undefined);
  const original = (await probe.read('n1', { view: 'source' })).records[0].body;
  assert.equal(original.representation, 'decoded-text');
  assert.equal(original.text, 'ordinary decoded text');
});

test('CDP declines byte evidence when a stream omits data, has the wrong lengths or finishes unsuccessfully', async () => {
  for (const problem of ['prefix', 'chunk', 'metadata', 'length', 'over-limit', 'failure', 'missing-all']) {
    const probe = browser();
    probe.setup('body', { headers: problem === 'length' ? { 'Content-Length': '5' } : {} });
    probe.commands[0].pending.resolve({ bufferedData: problem === 'prefix' ? 'AA==' : '' });
    if (problem !== 'missing-all') probe.data('body', problem === 'over-limit' ? 1024 * 1024 + 1 : 1, problem === 'chunk' ? 'AAE=' : 'AA==');
    if (problem === 'metadata') probe.data('body', 1);
    if (problem === 'failure') probe.send('loadingFailed', { requestId: 'body', timestamp: 2 });
    else probe.finish('body');
    const original = (await probe.read()).records[0];
    assert.equal(original.bodyEvidence, undefined, problem);
    assert.equal(original.body.status, problem === 'failure' ? 'unavailable' : 'bytes-unavailable', problem);
  }
});

test('CDP stops admission across pause and detach and keeps cancelled streams budgeted until engine termination', async () => {
  const probe = browser();
  for (let index = 0; index < 4; index++) probe.setup(String(index));
  assert.equal(probe.commands.length, 4);
  probe.setMode('paused');
  probe.setMode('automation');
  await setTimeout(3);
  probe.setup('blocked');
  assert.equal(probe.commands.length, 4);
  probe.send('loadingFailed', { requestId: '0', timestamp: 2 });
  probe.setup('next');
  assert.equal(probe.commands.length, 5);
  probe.devtools.detach(undefined);
  probe.devtools.attach(undefined, 'page', false, probe.open);
  for (const command of probe.commands) command.pending.resolve({ bufferedData: 'AA==' });
  probe.setup('reattached');
  assert.equal(probe.commands.length, 6);
});

test('CDP skips empty, partial, cached and oversized entities before opening a stream', () => {
  const probe = browser();
  probe.setup('head', { method: 'HEAD' });
  probe.setup('empty', { status: 204 });
  probe.setup('partial', { status: 206 });
  probe.setup('not-modified', { status: 304 });
  probe.setup('cache', { fromDiskCache: true });
  probe.setup('large', { headers: { 'Content-Length': '1048577' } });
  assert.deepEqual(probe.commands, []);
});
