import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import test from 'node:test';
import { CaptureHar } from '../../src/capture/capture-har.mjs';
import { importHar } from '../../src/browser/analysis/har-import.mjs';
import { reverseHttpServer } from '../../src/capture/reverse-http.mjs';

test('local reverse capture marks a truncated upstream reply incomplete and respects logging backpressure', { timeout: 5000 }, async t => {
  let received = 0;
  const target = http.createServer((_req, res) => {
    received++;
    res.writeHead(200, { 'content-length': 100 });
    res.write('abc', () => setTimeout(() => res.destroy(), 20));
  });
  const listening = async server => {
    t.after(() => { server.closeAllConnections(); server.close(); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  };
  let writable = false;
  const outcome = Promise.withResolvers();
  const proxy = reverseHttpServer(await listening(target), outcome.resolve, () => writable);
  const url = 'http://127.0.0.1:' + await listening(proxy);
  assert.equal((await fetch(url)).status, 503);
  assert.equal(received, 0);
  writable = true;
  const response = await fetch(url);
  assert.equal(response.status, 200);
  await assert.rejects(response.arrayBuffer());
  const event = await outcome.promise;
  assert.deepEqual([event.complete, event.status, event.responseBodyBytes], [false, 200, 3]);
  assert.equal(received, 1);
});

test('explicit proxy accepts only absolute requests to its configured upstream and preserves the request target', async t => {
  const target = http.createServer((req, res) => res.end(req.url));
  const start = async server => {
    t.after(() => { server.closeAllConnections(); server.close(); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  };
  const upstreamPort = await start(target);
  const proxyPort = await start(reverseHttpServer(upstreamPort, () => {}));
  const host = '127.0.0.1:' + upstreamPort;
  const read = async (url, authority) => {
    const response = await new Promise((resolve, reject) => {
      const req = http.get({ hostname: '127.0.0.1', port: proxyPort, path: url, headers: { host: authority } }, resolve);
      req.on('error', reject);
    });
    let text = '';
    for await (const chunk of response) text += chunk;
    return [response.statusCode, text];
  };
  const path = '/a/../b?q=%2f&x=2';
  assert.deepEqual(await read('http://' + host + path, host), [200, path]);
  assert.deepEqual(await read('http://example.invalid/a', host), [403, '']);
  assert.deepEqual(await read('http://' + host + path, 'example.invalid'), [403, '']);
});

test('captured HTTP outcomes reopen as HAR metadata and report the archive cap', () => {
  const capture = new CaptureHar(8080);
  for (let i = 0; i <= 100; i++) capture.record({ method: 'PUT', status: null, complete: false,
    elapsedMs: 2, requestBodyBytes: 7, responseBodyBytes: 0 }, { target: '/test?code=CANARY',
    wall: 1, requestVersion: '1.1', responseVersion: null });
  const text = capture.serialize();
  assert.ok(!text.includes('CANARY'));
  assert.equal(JSON.parse(text).log._coverage.omitted, 1);
  const rows = importHar(text);
  assert.equal(rows.length, 100);
  assert.deepEqual(rows[0].fields, { method: 'PUT', url: 'http://127.0.0.1:8080/test', status: null,
    harTimeMs: 2, requestBodyBytes: null, responseBodyBytes: null, contentBytes: null });
});

test('local HTTPS capture verifies upstream trust and loopback identity', { timeout: 5000 }, async t => {
  const pem = name => readFile(new URL('../fixtures/capture-test-' + name + '.pem', import.meta.url));
  const [key, cert, wrongName] = await Promise.all(['key', 'loopback', 'wrong-name'].map(pem));
  async function start(server) {
    t.after(() => { server.closeAllConnections(); server.close(); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  }
  let hits = 0;
  const app = async certificate => start(https.createServer({ key, cert: certificate }, (_req, res) => {
    hits++;
    res.end('fixture');
  }));
  const target = await app(cert);
  const differentName = await app(wrongName);
  const run = async (upstream, ca, expected) => {
    const outcome = Promise.withResolvers();
    const port = await start(reverseHttpServer(upstream, outcome.resolve, undefined, { key, cert, ca }));
    const status = await new Promise((resolve, reject) => {
      const request = https.get({ hostname: '127.0.0.1', port, ca: cert, agent: false }, res => {
        res.resume();
        res.once('end', () => resolve(res.statusCode));
      });
      request.on('error', reject);
    });
    assert.equal(status, expected);
    const event = await outcome.promise;
    assert.equal(event.status, expected === 200 ? 200 : null);
    assert.equal(event.complete, expected === 200);
  };
  await run(target, cert, 200);
  await run(target, wrongName, 502);
  await run(differentName, wrongName, 502);
  assert.equal(hits, 1);
});
