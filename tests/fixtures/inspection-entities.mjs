import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { waitForAnalysis } from './analysis.mjs';

const entity = Buffer.from([0, 255, 128, 97, 13, 10, 195, 169]);
const changed = Buffer.from([1, 255, 128, 97, 13, 10, 195, 169]);
const publicText = '{"label":"한글","number":9007199254740997}';
const routes = new Map([
  ['/binary', { type: 'application/octet-stream', wire: entity }],
  ['/charset', { type: 'text/plain; charset=windows-1252', wire: entity }],
  ['/compressed', { type: 'text/plain; charset=windows-1252', wire: gzipSync(entity), encoding: 'gzip' }],
  ['/chunked', { type: 'text/plain; charset=windows-1252', wire: entity, chunked: true }],
  ['/changed', { type: 'text/plain; charset=windows-1252', wire: changed }],
  ['/public-text', { type: 'application/json; charset=utf-8', wire: Buffer.from(publicText) }],
  ['/instant', { type: 'application/octet-stream', wire: entity, instant: true }],
  ['/cut', { type: 'application/octet-stream', wire: entity, cut: true }],
]);

export async function entityInspectionFixture() {
  let heldResponse;
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<title>Entity fixture</title><script>void (async () => { for (const url of '
        + JSON.stringify([...routes.keys()]) + ') { try { await (await fetch(url)).arrayBuffer(); } catch {} } })()</script>');
      return;
    }
    if (req.url === '/hold.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<title>Held entity</title><script>fetch("/held-entity").then(r => r.arrayBuffer())</script>');
      return;
    }
    if (req.url === '/held-entity') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': entity.length });
      res.write(entity.subarray(0, 4));
      heldResponse = res;
      return;
    }
    const data = routes.get(req.url);
    if (!data) { res.writeHead(404); res.end(); return; }
    const headers = { 'Content-Type': data.type, 'Cache-Control': 'no-store' };
    if (data.encoding) headers['Content-Encoding'] = data.encoding;
    if (!data.chunked) headers['Content-Length'] = data.wire.length;
    res.writeHead(200, headers);
    if (data.instant) { res.end(data.wire); return; }
    const split = Math.ceil(data.wire.length / 2);
    res.write(data.wire.subarray(0, split));
    setTimeout(() => {
      if (data.cut) res.destroy();
      else res.end(data.wire.subarray(split));
    }, 120);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    releaseHeld() {
      if (!heldResponse) return false;
      heldResponse.end(entity.subarray(4));
      heldResponse = undefined;
      return true;
    },
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

export async function verifyEntityInspection(network, engine) {
  const rows = await waitForAnalysis(async () => {
    const { rows = [] } = await network({});
    const selected = rows.filter(row => routes.has(new URL(row.u).pathname));
    return selected.length === routes.size && selected.every(row => !row.st) && selected;
  }, 'HTTP entity fixture complete');
  const id = route => rows.find(row => row.u.endsWith(route)).id;
  const read = async (name, view) => (await network({ id: id(name), inspection: { op: 'read', view } })).records[0];
  for (const [route, verdict] of [
    ['/charset', 'equal'], ['/compressed', 'equal'], ['/chunked', 'equal'], ['/changed', 'different'],
  ]) {
    const result = await network({ id: id('/binary'), inspection: { op: 'compare', otherId: id(route) } });
    assert.deepEqual(result.source.body, { basis: 'entity-bytes', method: 'keyed-sha256', verdict }, JSON.stringify(result));
    if (engine === 'electron') assert.equal(result.records[1].bodyEvidence, 'cdp-response-stream');
  }
  const visible = await read('/public-text', 'source-hex');
  assert.equal(visible.body.representation, 'entity-bytes', JSON.stringify(visible));
  assert.equal(visible.body.hex, Buffer.from(publicText).toString('hex'));
  if (engine === 'electron') assert.equal(visible.bodyEvidence, 'cdp-response-stream');
  const privateBytes = await read('/charset', 'source-hex');
  assert.equal(privateBytes.body.hex, undefined);
  const cut = await read('/cut', 'source-hex');
  assert.equal(cut.bodyEvidence, undefined);
  assert.equal(cut.body.status, 'unavailable');
  const ordinary = await network({ id: id('/public-text'), body: true });
  assert.ok(JSON.stringify(ordinary).includes('한글'), JSON.stringify(ordinary));
  const immediate = await network({ id: id('/instant'), inspection: { op: 'compare', otherId: id('/binary') } });
  assert.equal(immediate.source.body.verdict, 'equal');
}
