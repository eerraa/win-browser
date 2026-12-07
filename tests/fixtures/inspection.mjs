import assert from 'node:assert/strict';
import http from 'node:http';
import { attachWebSocketEcho } from './websocket-echo.mjs';
import { once } from 'node:events';
import { waitForAnalysis } from './analysis.mjs';

const marker = 'PRIVATE_FIXTURE_F4';
export async function inspectionFixture() {
  const json = n => '{ "value":' + n + ',"account":{"private":"' + marker + '"},"token":"'+marker+'" }';
  const routes = new Map([
    ['/one', ['application/json', json('9007199254740993')]], ['/two', ['application/json', json('9007199254740992')]],
    ['/sse', ['text/event-stream', 'data: {"visible":"event","account":"' + marker + '"}\n\n']],
    ['/binary', ['application/grpc', Buffer.from([0, 0, 0, 0, 3, 0x12, 1, 255])]],
    ['/large-a', ['text/plain', 'x'.repeat(17000) + 'a']], ['/large-b', ['text/plain', 'x'.repeat(17000) + 'b']],
  ]);
  const server = http.createServer((req, res) => {
    const route = routes.get(req.url);
    if (route) {
      req.resume();
      res.writeHead(200, { 'content-type': route[0], 'content-length': Buffer.byteLength(route[1]), 'x-public-tag': 'fixture',
        'x-customer': marker, 'cache-control': 'no-store', date: 'Sun, 01 Jan 2023 00:00:00 GMT' });
      res.end(route[1]);
    } else if (req.url === '/socket.html') {
      res.setHeader('content-type', 'text/html');
      res.end(`<title>Socket fixture</title><script>const ws = new WebSocket('ws://'+location.host+'/socket');
        ws.onopen = () => ws.send('42["sample",{"account":"PRIVATE_FIXTURE_F4","value":"event"}]');</script>`);
    } else if (req.url === '/') {
      const script = 'for (const path of ' + JSON.stringify([...routes.keys()]) + ') fetch(path, {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token:"synthetic",value:"posted"})}).then(r=>r.arrayBuffer())';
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

export async function verifyInspection(network) {
  const rows = await waitForAnalysis(async () => {
    const result = (await network({})).rows ?? [];
    return ['/one', '/two', '/sse', '/binary', '/large-a', '/large-b'].every(s => result.some(r => r.u.endsWith(s) && r.s === 200 && !r.st)) && result;
  }, 'inspection fixture records');
  const id = suffix => rows.find(row => row.u.endsWith(suffix)).id;
  const read = (name, more = {}) => network({ id: id(name), inspection: { op: 'read', ...more } });
  const check = result => { assert.ok(!JSON.stringify(result).includes(marker)); return result.records[0].body; };
  assert.match(check(await read('/one')).text, /9007199254740993/);
  const hex = check(await read('/one', { view: 'hex' }));
  assert.equal(hex.representation, 'projected-utf8');
  assert.match(Buffer.from(hex.hex, 'hex').toString(), /\[redacted\]/);
  assert.ok(!Buffer.from(hex.hex, 'hex').toString().includes(marker));
  assert.match(check(await read('/one', { side: 'request' })).text, /posted/);
  assert.equal(check(await read('/binary')).value[0].fields[0].number, 2);
  assert.equal(check(await read('/sse')).value[0].data.visible, 'event');
  const search = await network({ inspection: { op: 'search', header: 'x-public-tag: fixture', body: '9007199254740993' } });
  assert.deepEqual(search.matches, [id('/one')]);
  assert.ok(search.unsearched >= 2);
  assert.deepEqual((await network({ inspection: { op: 'search', body: marker } })).matches, []);
  const diff = await network({ id: id('/one'), inspection: { op: 'compare', otherId: id('/two') } });
  assert.equal(diff.verdict, 'visible-different');
  assert.equal(diff.bodyDifference.firstByte, Buffer.byteLength('{ "value":900719925474099'));
  assert.equal((await network({ id: id('/large-a'), inspection: { op: 'compare', otherId: id('/large-b') } })).verdict, 'indeterminate');
  return id('/one');
}
