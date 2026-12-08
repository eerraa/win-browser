import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { waitForAnalysis } from './analysis.mjs';

const cookieCanary = 'PRIVATE_FIXTURE_HEADER_COOKIE';
const valueCanary = 'PRIVATE_FIXTURE_HEADER_VALUE';
const routes = ['/wire-a', '/wire-b', '/latin1', '/wire-redirect', '/wire-cache', '/wire-cache'];
const duplicates = ['X-Wire-Duplicate: first', 'x-WIRE-duplicate:\t second  ', 'X-Wire-Duplicate: third'];

export async function headerInspectionFixture() {
  let revalidated = false;
  const server = http.createServer((req, res) => {
    const route = req.url;
    if (route === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'headerProbe=' + cookieCanary + '; Path=/' });
      res.end('<title>Header inspection fixture</title><script>void (async () => { for (const url of '
        + JSON.stringify(routes) + ') await (await fetch(url)).text(); })()</script>');
      return;
    }
    if (!routes.includes(route) && route !== '/wire-hop') { res.writeHead(404); res.end(); return; }
    const cache = route === '/wire-cache';
    const notModified = cache && req.headers['if-none-match'] === '"fixture-headers"';
    if (notModified) revalidated = true;
    const redirect = route === '/wire-redirect';
    const status = redirect ? '302 Found' : notModified ? '304 Not Modified' : '200 OK';
    const body = notModified ? '' : '{"sample":"retained"}';
    const octet = 'X-Wire-Octet: ' + (route === '/latin1' ? 'café' : 'cafe');
    const fields = [
      'HTTP/1.1 ' + status, 'Connection: close', ...(route === '/wire-b' ? [octet, ...duplicates] : [...duplicates, octet]),
      'X-Customer: ' + valueCanary,
      'X-Hop: ' + (route === '/wire-a' || route === '/wire-b' ? 'order' : route.slice(1)),
      ...(redirect ? ['Location: /wire-hop'] : []),
      ...(cache ? ['Cache-Control: no-cache', 'ETag: "fixture-headers"', 'X-Cache-Source: ' + (notModified ? 'revalidated' : 'initial')] : []),
      ...(notModified ? [] : ['Content-Length: ' + Buffer.byteLength(body), 'Content-Type: application/json']),
    ];
    req.socket.end(Buffer.from(fields.join('\r\n') + '\r\n\r\n' + body, 'latin1'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    get revalidated() { return revalidated; },
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

export async function verifyHeaderInspection(network, engine, fixture) {
  const rows = await waitForAnalysis(async () => {
    const { rows = [] } = await network({});
    const selected = rows.filter(row => /\/(?:wire-(?:a|b|redirect|hop|cache)|latin1)$/.test(row.u));
    return fixture.revalidated && selected.length === 7 && selected.every(row => !row.st) ? selected : false;
  }, 'HTTP/1 header fixture and revalidation');
  const id = route => rows.find(row => row.u.endsWith(route)).id;
  const expectedScope = engine === 'electron' ? 'validated-http1-header-text' : 'rdp-header-list';
  const read = async (id, extra = {}) => {
    const record = (await network({ id, inspection: { op: 'read', ...extra } })).records[0];
    assert.ok(!JSON.stringify(record).includes('PRIVATE_FIXTURE_HEADER'));
    return record;
  };
  const covered = (route, coverage) => waitForAnalysis(async () => {
    const current = await read(id(route));
    return current.headerCoverage === coverage && current;
  }, `${engine} ${route} ${coverage}`);
  const a = await covered('/wire-a', expectedScope);
  assert.deepEqual(a.headers.rows.filter(row => /^x-wire-duplicate$/i.test(row.name)), [
    { name: 'X-Wire-Duplicate', value: 'first' }, { name: 'x-WIRE-duplicate', value: 'second' },
    { name: 'X-Wire-Duplicate', value: 'third' },
  ]);
  await covered('/wire-b', expectedScope);
  const changed = await network({ id: id('/wire-a'), inspection: { op: 'compare', otherId: id('/wire-b') } });
  assert.equal(changed.source.headers.verdict, 'different');
  assert.ok(changed.source.headers.orderChanged);
  assert.equal(changed.visibleVerdict, 'visible-equal');
  const bad = await covered('/latin1', engine === 'electron' ? 'cdp-extra-info' : 'rdp-header-list');
  assert.equal(bad.headers.rows.find(row => row.name.toLowerCase() === 'x-wire-octet').value, 'café');
  assert.equal(bad.headers.rows.find(row => row.name.toLowerCase() === 'x-customer').value, '[redacted]');
  const request = await read(id('/wire-a'), { side: 'request' });
  assert.equal(request.headers.rows.find(row => row.name.toLowerCase() === 'cookie').value, '[redacted]');
  const hop = await read(id('/wire-redirect'));
  assert.equal(hop.headers.rows.find(row => row.name.toLowerCase() === 'x-hop').value, 'wire-redirect');
  assert.equal(hop.body.status, 'unavailable');
  assert.equal((await read(id('/wire-hop'))).headers.rows.find(row => row.name.toLowerCase() === 'x-hop').value, 'wire-hop');
  const caches = rows.filter(row => row.u.endsWith('/wire-cache'));
  const cache = await read(caches.at(-1).id);
  assert.equal(cache.headers.status, 304, JSON.stringify(cache));
  assert.equal(cache.headers.rows.find(row => row.name.toLowerCase() === 'x-cache-source')?.value, 'revalidated', JSON.stringify(cache));
  if (engine === 'electron') assert.equal(cache.bodyScope, 'revalidated-cache-entity');
  else assert.equal(cache.body.status, 'no-body');
  assert.deepEqual((await network({ inspection: { op: 'search', header: valueCanary } })).matches, []);
}
