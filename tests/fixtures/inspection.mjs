import assert from 'node:assert/strict';
import http from 'node:http';
import { attachWebSocketEcho } from './websocket-echo.mjs';
import { once } from 'node:events';
import { waitForAnalysis } from './analysis.mjs';

const publicBody = ' { "label": "한글", "id": 9007199254740997 }\r\n';
const marker = 'PRIVATE_FIXTURE_F4';
export async function inspectionFixture() {
  const json = n => '{ "value":' + n + ',"account":{"private":"' + marker + '"},"token":"'+marker+'" }';
  const routes = new Map([
    ['/one', ['application/json', json('9007199254740993')]], ['/two', ['application/json', json('9007199254740992')]],
    ['/public', ['application/json', publicBody]],
    ['/public-next', ['application/json', publicBody.replace('9007199254740997', '9007199254740998')]],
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
      res.end(route[1]);
    } else if (req.url === '/socket.html') {
      res.setHeader('content-type', 'text/html');
      res.end(`<title>Socket fixture</title><script>const ws = new WebSocket('ws://'+location.host+'/socket');
        ws.onopen = () => ws.send('42["sample",{"account":"PRIVATE_FIXTURE_F4","value":"event"}]');</script>`);
    } else if (req.url === '/') {
      const script = 'for (const path of ' + JSON.stringify([...routes.keys()]) + ') fetch(path, {method:"POST",headers:{"content-type":"application/json","x-customer":path==="/masked-header"?"sample-B":"sample-A"},body:JSON.stringify({token:path==="/masked-body"?"sample-B":"sample-A",value:"posted"})}).then(r=>r.arrayBuffer())';
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<title>Inspection fixture</title><p>Fixture ready</p><script>' + script + '</script>');
    } else { res.writeHead(404); res.end(); }
  });
  const echo = attachWebSocketEcho(server, '');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: 'http://127.0.0.1:' + server.address().port,
    async close() { echo.closeAll(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

export async function verifyInspection(network, engine) {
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
  if (engine === 'camoufox') assert.equal(sourceHex.hex, Buffer.from(publicBody).toString('hex'));
  else assert.equal(sourceHex.status, 'bytes-unavailable');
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
  assert.deepEqual((await network({ inspection: { op: 'search', body: marker } })).matches, []);
  const compare = (a, b, side) => network({ id: id(a), inspection: { op: 'compare', otherId: id(b), side } });
  const original = (await compare('/public', '/public-next', 'response')).source.body;
  assert.equal(original.verdict, 'different');
  assert.equal(original.method, 'direct');
  assert.equal(original.basis, engine === 'camoufox' ? 'entity-bytes' : 'decoded-text');
  assert.equal(original.firstByte, engine === 'camoufox' ? Buffer.byteLength(publicBody.slice(0, publicBody.lastIndexOf('7'))) : undefined);
  const diff = await compare('/one', '/two', 'response');
  assert.equal(diff.verdict, 'different');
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
