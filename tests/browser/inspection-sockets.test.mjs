import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

process.env.WB_INSPECTION = '1';
delete process.env.WB_MASK_FIELDS;
const { DevToolsRecorder } = await import('../../src/browser/devtools/recorder.mjs');
const { inspectTraffic } = await import('../../src/browser/devtools/inspection.mjs');

const url = 'ws://fixture.test/sample';
const windows = new AbortController();
const caller = { signal: windows.signal };
const read = (recorder, inspection, id = 'n1') => inspectTraffic({
  devtools: recorder, connected: true, presentation: { generation: 1, assertObservable() {} },
}, { inspection: { op: 'read', ...inspection }, id }, caller, undefined, () => {});

function cdp(recorder, requestId, session) {
  const wallTime = Date.now() / 1000;
  const send = (event, payload = {}) => recorder.record('Network.webSocket' + event, { requestId, ...payload }, session);
  return {
    start: () => {
      send('Created', { url });
      send('WillSendHandshakeRequest', { timestamp: 75365.465012, wallTime, request: { headers: {} } });
      send('HandshakeResponseReceived', { timestamp: 75365.465048, response: { status: 101,
        headers: { 'Sec-WebSocket-Accept': 'fixture-' + requestId } } });
    },
    frame: (bytes, opcode = 2) => send('FrameReceived', { timestamp: 75365.467881, response: { opcode, payloadData: bytes } }),
    close: () => send('Closed', { timestamp: 75365.47 }),
  };
}

function juggler(recorder, wsid) {
  const send = (event, payload = {}) => recorder.recordJuggler('Page.webSocket' + event, { wsid, ...payload });
  send('Created', { requestURL: url });
  send('Opened', { effectiveURL: url });
  return (dir, data, opcode = 2) => send(dir === 'out' ? 'FrameSent' : 'FrameReceived', { opcode, data });
}

test('CDP WebSocket records require attachment-local creation and respect privacy across a return', async () => {
  let mode = 'automation';
  const recorder = new DevToolsRecorder(() => mode, () => 'iframe');
  recorder.attach(undefined, 'page');
  const socket = cdp(recorder, 'old');
  socket.frame('AA==');
  assert.equal(recorder.networkRows({}).rows, undefined);
  socket.start();
  socket.frame('gA==');
  assert.equal(recorder.wsFrames('n1').frames[0].sz, 1);
  const token = recorder.inspectionToken('n1');
  recorder.detach(undefined);
  recorder.attach(undefined, 'page');
  socket.frame('AA==');
  assert.equal(recorder.detail('n1').st, 'incomplete');
  assert.equal(recorder.wsFrames('n1').frames.length, 1);
  assert.equal(recorder.inspectionTarget(token), null);
  mode = 'native-handoff';
  const privateSocket = cdp(recorder, 'private');
  privateSocket.start();
  mode = 'automation';
  recorder.boundary();
  privateSocket.frame('AA==');
  assert.equal(recorder.networkRows({}).rows.length, 1);
  assert.ok(recorder.networkRows({}).withheld >= 2);
  await setTimeout(3);
  const newer = cdp(recorder, 'newer');
  newer.start();
  newer.frame('gA==');
  mode = 'paused';
  recorder.boundary();
  newer.frame('AA==');
  assert.equal(recorder.wsFrames('n2').frames.length, 1);
  mode = 'automation';
  recorder.boundary();
  assert.equal((await read(recorder, {}, 'n2')).records[0].body.status, 'unavailable');
});

test('CDP message comparison reports handshake and payload verdicts separately and keeps the HTTP report budget', async () => {
  const recorder = new DevToolsRecorder(() => 'automation', () => 'page');
  recorder.attach(undefined, 'page');
  recorder.record('Network.requestWillBeSent', { requestId: 'first', wallTime: Date.now() / 1000,
    request: { method: 'GET', url: 'http://fixture.test/http', headers: {} } });
  const snapshot = recorder.exportSnapshot({}).counts;
  for (const id of ['first', 'second']) {
    const socket = cdp(recorder, id);
    socket.start();
    socket.frame('gA==');
    socket.close();
  }
  const diff = await read(recorder, { op: 'compare', otherId: 'n3', codec: 'messagepack' }, 'n2');
  assert.equal(diff.scope, 'engine-websocket-message');
  assert.equal(diff.verdict, 'equal');
  assert.equal(diff.visibleVerdict, 'visible-equal');
  assert.deepEqual(diff.source.body, { basis: 'websocket-message-bytes', method: 'keyed-sha256', verdict: 'equal' });
  assert.equal(diff.source.headers.verdict, 'different');
  assert.deepEqual(diff.source.headers.changedNames, ['Sec-WebSocket-Accept']);
  assert.ok(recorder.detail('n2').ms >= 0 && recorder.detail('n2').ms < 1000);
  assert.ok(Math.abs(recorder.coverageTimes().recordedSince - Date.now()) < 2000);
  for (let index = 0; index < 64; index++) cdp(recorder, 'extra' + index).start();
  assert.throws(() => recorder.inspectionToken('n2'), { code: 'UNKNOWN_ENTRY' });
  assert.equal(recorder.inspectionPage().dropped, 2);
  assert.deepEqual(recorder.exportSnapshot({}).counts, snapshot);
});

test('Juggler messages verify byte provenance, preserve Unicode and keep one sample per direction', async () => {
  const recorder = new DevToolsRecorder(() => 'automation', () => 'page');
  const frame = juggler(recorder, 'one');
  frame('out', 'AP+AQQ==');
  for (let index = 0; index < 51; index++) frame('in', 'gA==');
  assert.equal(recorder.wsFrames('n1').frames.length, 50);
  assert.equal(recorder.wsFrames('n1').dropped, 2);
  const outgoing = (await read(recorder, { side: 'request', view: 'source-hex' })).records[0].body;
  assert.equal(outgoing.bytes, 4);
  assert.equal(outgoing.status, 'opaque');
  assert.equal(outgoing.hex, undefined);
  frame('in', Buffer.from('한').toString('latin1'), 1);
  const text = (await read(recorder, {})).records[0].body;
  assert.equal(text.text, '한');
  assert.equal(text.bytes, 3);
  assert.deepEqual(Object.keys(recorder.wsFrames('n1').frames.at(-1)).sort(), ['data', 'dir', 'op', 'sz']);
  for (const invalid of ['\u0100', '\u00ff']) {
    frame('in', invalid, 1);
    assert.equal((await read(recorder, { view: 'source-hex' })).records[0].body.status, 'bytes-unavailable');
  }
  frame('in', '?');
  assert.equal((await read(recorder, {})).records[0].body.status, 'bytes-unavailable');
  frame('in', '');
  assert.equal((await read(recorder, {})).records[0].body.bytes, 0);
  frame('in', Buffer.alloc(16384).toString('base64'));
  assert.equal((await read(recorder, {})).records[0].body.bytes, 16384);
  frame('in', Buffer.alloc(16385).toString('base64'));
  assert.equal((await read(recorder, {})).records[0].body.status, 'over-limit');
  assert.equal(recorder.detail('n1').sz, undefined);
  assert.equal(recorder.exportSnapshot({ webSocketFrames: true }).frames.at(-1).bytes, null);
  assert.equal(recorder.investigationSnapshot({ bodies: true, maxRows: 50 }).websocket[0].frames.at(-1).recordedBytes, null);
});

test('WebSocket Protobuf projection withholds tag bytes and bounds synchronous inspection work', async () => {
  const recorder = new DevToolsRecorder(() => 'automation', () => 'page');
  const frame = juggler(recorder, 'one');
  frame('in', Buffer.from('80808080').toString('base64'));
  const body = (await read(recorder, { codec: 'protobuf' })).records[0].body;
  assert.deepEqual(body.value, { fieldLengths: [1, 1, 1, 1] });
  const raw = Buffer.alloc(16384, 42).toString('base64');
  for (let index = 0; index < 256; index++) frame('in', raw);
  assert.equal((await read(recorder, { view: 'source' })).records[0].body.status, 'rate-limited');
});
