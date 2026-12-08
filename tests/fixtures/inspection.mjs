import assert from 'node:assert/strict';
import http from 'node:http';
import { attachWebSocketEcho } from './websocket-echo.mjs';
import { once } from 'node:events';
import { waitForAnalysis } from './analysis.mjs';

const publicBody = ' { "label": "한글", "id": 9007199254740997 }\r\n';
const marker = 'PRIVATE_FIXTURE_F4';
export const socketCanary = 'PRIVATE_FIXTURE_WS_A';
const socketSamples = new Map([
  ['/socket/first', socketMessage(socketCanary)],
  ['/socket/copy', socketMessage(socketCanary)],
  ['/socket/changed', socketMessage(socketCanary.replace(/A$/, 'B'))],
  ['/socket/opaque', Buffer.from([0, 255, 128, 65])],
  ['/socket/at-limit', Buffer.alloc(16384, 128)],
  ['/socket/over-limit', Buffer.alloc(16385, 128)],
]);

function socketMessage(secret) {
  const value = Buffer.from(secret);
  return Buffer.concat([Buffer.from([0x82, 0xa7]), Buffer.from('account'), Buffer.from([0xa0 + value.length]), value,
    Buffer.from([0xa4]), Buffer.from('blob'), Buffer.from([0xc4, 4, 0, 255, 128, 65])]);
}

export async function inspectionFixture() {
  let lateReceipts = 0;
  const json = n => '{ "value":' + n + ',"account":{"private":"' + marker + '"},"token":"'+marker+'" }';
  const routes = new Map([
    ['/one', ['application/json', json('9007199254740993')]], ['/two', ['application/json', json('9007199254740992')]],
    ['/public', ['application/json; charset=utf-8', publicBody]],
    ['/public-next', ['application/json; charset=utf-8', publicBody.replace('9007199254740997', '9007199254740998')]],
    ['/sse', ['text/event-stream', 'data: {"visible":"event","account":"' + marker + '"}\n\n']],
    ['/binary', ['application/grpc', Buffer.from([0, 0, 0, 0, 3, 0x12, 1, 255])]],
    ['/large-a', ['text/plain', 'x'.repeat(17000) + 'a']], ['/large-b', ['text/plain', 'x'.repeat(17000) + 'b']],
  ]);
  routes.set('/masked-body', ['application/json', json('9007199254740993').replace('"token":"'+marker, '"token":"'+marker.replace(/.$/, '5'))]);
  routes.set('/masked-header', routes.get('/one'));
  routes.set('/copy', routes.get('/one'));
  const server = http.createServer((req, res) => {
    const route = routes.get(req.url);
    if (route) {
      req.resume();
      res.writeHead(200, { 'content-type': route[0], 'content-length': Buffer.byteLength(route[1]), 'x-public-tag': 'fixture',
        'x-customer': req.url === '/masked-header' ? marker.replace(/.$/, '5') : marker, 'cache-control': 'no-store', date: 'Sun, 01 Jan 2023 00:00:00 GMT' });
      res.flushHeaders();
      setTimeout(() => res.end(route[1]), 60);
    } else if (req.url === '/socket.html' || req.url === '/socket-unicode.html') {
      const label = req.url === '/socket.html' ? 'event' : '한글';
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<title>Socket fixture</title><script>const ws = new WebSocket('ws://'+location.host+'/socket');
        ws.onopen = () => ws.send(${JSON.stringify('42["sample",{"account":"PRIVATE_FIXTURE_F4","value":"' + label + '"}]')});</script>`);
    } else if (req.url === '/socket-binary.html') {
      const wire = [...socketSamples].map(([route, data]) => [route, data.toString('base64')]);
      wire.push(['/socket/fragments', null], ['/socket/compression', null], ['/socket/late', null]);
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<title>Binary socket fixture</title><p id="messages"></p><script>
        for (const [route, encoded] of ${JSON.stringify(wire)}) {
          const ws = new WebSocket('ws://'+location.host+route);
          ws.binaryType = 'arraybuffer';
          ws.onmessage = ({data}) => {
            document.querySelector('#messages').append(route + '=' + data.byteLength + ' ');
            if (route === '/socket/late') void fetch('/socket-late-receipt');
          };
          if (encoded !== null) ws.onopen = () => ws.send(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
        }</script>`);
    } else if (req.url === '/socket-late-receipt') {
      lateReceipts++;
      res.writeHead(204);
      res.end();
    } else if (req.url === '/') {
      const script = 'void (async () => { for (const path of ' + JSON.stringify([...routes.keys()]) + ') await fetch(path, {method:"POST",headers:{"content-type":"application/json","x-customer":path==="/masked-header"?"sample-B":"sample-A"},body:JSON.stringify({token:path==="/masked-body"?"sample-B":"sample-A",value:"posted"})}).then(r=>r.arrayBuffer()); })()';
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<title>Inspection fixture</title><p>Fixture ready</p><script>' + script + '</script>');
    } else { res.writeHead(404); res.end(); }
  });
  const echo = attachWebSocketEcho(server, '', { compressRoute: '/socket/compression' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: 'http://127.0.0.1:' + server.address().port,
    sendFragmentedSocketSample() {
      return echo.sendBinary('/socket/fragments', socketSamples.get('/socket/first'), { splitAt: 4 });
    },
    sendCompressedSocketSample() {
      return echo.sendBinary('/socket/compression', socketSamples.get('/socket/first'), { compress: true });
    },
    sendLateSocketSample() {
      return echo.sendBinary('/socket/late', socketMessage('PRIVATE_FIXTURE_WS_LATE'));
    },
    get lateReceipts() { return lateReceipts; },
    async close() { echo.closeAll(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

export async function verifyInspection(network) {
  const rows = await waitForAnalysis(async () => {
    const result = (await network({})).rows ?? [];
    return ['/one', '/two', '/sse', '/binary', '/large-a', '/large-b', '/masked-body', '/masked-header', '/copy', '/public', '/public-next'].every(s => result.some(r => r.u.endsWith(s) && r.s === 200 && !r.st)) && result;
  }, 'inspection fixture records');
  const id = suffix => rows.find(row => row.u.endsWith(suffix)).id;
  const read = (name, more = {}) => network({ id: id(name), inspection: { op: 'read', ...more } });
  const check = result => { assert.ok(!JSON.stringify(result).includes(marker)); return result.records[0].body; };
  assert.match(check(await read('/one')).text, /9007199254740993/);
  const source = check(await read('/public', { view: 'source' }));
  assert.equal(source.text, publicBody);
  const sourceHex = check(await read('/public', { view: 'source-hex' }));
  assert.equal(sourceHex.hex, Buffer.from(publicBody).toString('hex'));
  assert.equal(check(await read('/one', { view: 'source-hex' })).status, 'masked');
  const hex = check(await read('/one', { view: 'hex' }));
  assert.equal(hex.representation, 'projected-utf8');
  assert.match(Buffer.from(hex.hex, 'hex').toString(), /\[redacted\]/);
  assert.ok(!Buffer.from(hex.hex, 'hex').toString().includes(marker));
  assert.match(check(await read('/one', { side: 'request' })).text, /posted/);
  assert.equal(check(await read('/binary')).value[0].fields[0].number, 2);
  assert.equal(check(await read('/sse')).value[0].data.visible, 'event');
  const matches = [];
  let before, unsearched = 0;
  do {
    const search = await network({ inspection: { op: 'search', header: 'x-public-tag: fixture', body: '9007199254740993', ...(before ? { before } : {}) } });
    matches.push(...search.matches);
    unsearched += search.unsearched;
    before = search.nextBefore;
  } while (before);
  assert.deepEqual(matches.sort(), ['/one', '/masked-body', '/masked-header', '/copy'].map(id).sort());
  assert.ok(unsearched >= 2);
  const narrowed = await network({ filter: '/public-next status:200', inspection: { op: 'search' } });
  assert.deepEqual(narrowed.matches, [id('/public-next')]);
  assert.equal(narrowed.examined, 1);
  assert.deepEqual((await network({ inspection: { op: 'search', body: marker } })).matches, []);
  const compare = (a, b, side) => network({ id: id(a), inspection: { op: 'compare', otherId: id(b), side } });
  const original = (await compare('/public', '/public-next', 'response')).source.body;
  assert.equal(original.verdict, 'different');
  assert.equal(original.method, 'direct');
  assert.equal(original.basis, 'entity-bytes');
  assert.equal(original.firstByte, Buffer.byteLength(publicBody.slice(0, publicBody.lastIndexOf('7'))));
  const diff = await compare('/one', '/two', 'response');
  assert.equal(diff.verdict, 'different');
  assert.equal(diff.view, 'summary');
  assert.equal(diff.records[0].body.text, undefined);
  assert.equal(diff.bodyDifference.firstByte, Buffer.byteLength('{ "value":900719925474099'));
  const large = await compare('/large-a', '/large-b', 'response');
  assert.equal(large.visibleVerdict, 'indeterminate');
  assert.equal(large.source.body.verdict, 'different');
  for (const side of ['request', 'response']) {
    const body = await compare('/one', '/masked-body', side);
    assert.equal(body.source.body.verdict, 'different');
    assert.equal(body.source.body.method, 'keyed-sha256');
    assert.equal(body.verdict, 'different');
    assert.ok(!JSON.stringify(body).includes(marker));
    const header = await compare('/one', '/masked-header', side);
    assert.equal(header.source.body.verdict, 'equal');
    assert.ok(header.source.headers.changedNames.some(name => name.toLowerCase() === 'x-customer'));
    assert.equal(header.verdict, 'different');
    if (side === 'response') {
      assert.equal(body.visibleVerdict, 'visible-equal');
      assert.equal(header.visibleVerdict, 'visible-equal');
      const copy = await compare('/one', '/copy', side);
      assert.equal(copy.verdict, 'equal', JSON.stringify(copy.source));
    }
  }
  return id('/one');
}

export async function verifySocketInspection(network, fixture) {
  const rows = await waitForAnalysis(async () => {
    const rows = (await network({})).rows ?? [];
    const expected = [...socketSamples.keys(), '/socket/fragments', '/socket/compression', '/socket/late'];
    return expected.every(route => rows.some(row => row.u.endsWith(route) && row.s === 101)) && rows;
  }, 'binary WebSocket handshakes');
  const id = name => rows.find(row => row.u.endsWith('/socket/' + name)).id;
  const body = async (name, inspection = {}) => {
    const result = await network({ id: id(name), inspection: { op: 'read', ...inspection } });
    assert.ok(!JSON.stringify(result).includes(socketCanary));
    return result.records[0].body;
  };
  assert.equal(fixture.sendFragmentedSocketSample(), 1);
  assert.equal(fixture.sendCompressedSocketSample(), 1);
  await waitForAnalysis(async () => {
    for (const name of ['first', 'copy', 'changed', 'fragments', 'compression', 'opaque', 'at-limit', 'over-limit']) {
      if ((await body(name)).opcode !== 2) return false;
    }
    return true;
  }, 'binary messages recorded by the engine');
  const main = await body('first');
  assert.equal(main.status, 'opaque');
  assert.equal(main.bytes, socketSamples.get('/socket/first').length);
  assert.equal((await body('first', { side: 'request' })).bytes, main.bytes);
  assert.equal((await body('opaque')).bytes, 4);
  assert.equal((await body('at-limit')).bytes, 16384);
  assert.equal((await body('over-limit')).status, 'over-limit');
  assert.equal((await body('first', { codec: 'messagepack' })).status, 'masked');
  assert.equal((await body('first', { view: 'source-hex' })).hex, undefined);
  assert.equal((await body('first', { view: 'hex' })).hex, undefined);
  const transcript = await network({ id: id('first'), body: true });
  assert.deepEqual(transcript.frames.map(frame => [frame.dir, frame.op, frame.sz]), [['out', 2, main.bytes], ['in', 2, main.bytes]]);
  assert.deepEqual((await network({ id: id('fragments'), body: true })).frames.filter(frame => frame.op === 2)
    .map(frame => [frame.dir, frame.sz]), [['in', main.bytes]]);
  for (const name of ['copy', 'changed', 'fragments', 'compression']) {
    const diff = await network({ id: id('first'), inspection: { op: 'compare', otherId: id(name) } });
    assert.equal(diff.scope, 'engine-websocket-message');
    assert.deepEqual(diff.source.body, { basis: 'websocket-message-bytes', method: 'keyed-sha256',
      verdict: name === 'changed' ? 'different' : 'equal' }, JSON.stringify(diff));
    assert.equal(diff.verdict, diff.source.body.verdict);
    assert.equal(diff.visibleVerdict, 'indeterminate');
  }
  const search = await network({ inspection: { op: 'search', codec: 'messagepack', body: socketCanary } });
  assert.deepEqual(search.matches, []);
  return id('late');
}
