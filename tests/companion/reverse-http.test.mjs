import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CaptureHar } from '../../src/capture/capture-har.mjs';
import { importHar } from '../../src/browser/analysis/har-import.mjs';
import { reverseHttpServer } from '../../src/capture/reverse-http.mjs';
import { isSelfRoute, loopbackReverseOptions, readReverseOptions } from '../../src/capture/reverse-options.mjs';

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
  const proxy = reverseHttpServer(loopbackReverseOptions(0, await listening(target)), outcome.resolve, () => writable);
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
  const proxyPort = await start(reverseHttpServer(loopbackReverseOptions(0, upstreamPort), () => {}));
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
  const capture = new CaptureHar('http://127.0.0.1:8080');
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
    const port = await start(reverseHttpServer(loopbackReverseOptions(0, upstream, { key, cert, ca }), outcome.resolve));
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

test('application capture validates transport material, explicit IPs and origin-only configuration', async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'wb-reverse-app-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'application.json');
  const pem = name => fileURLToPath(new URL('../fixtures/capture-test-' + name + '.pem', import.meta.url));
  const makeConfig = () => ({
    version: 1,
    listener: { address: '192.0.2.5', origin: 'https://fixture.invalid:8766', cert: pem('wrong-name'), key: pem('key') },
    upstream: { address: '192.0.2.6', origin: 'http://application.invalid:8080' },
  });
  const read = async config => {
    await writeFile(file, JSON.stringify(config));
    return readReverseOptions(file);
  };
  const { listener, upstream } = await read(makeConfig());
  assert.equal(listener.origin.origin, 'https://fixture.invalid:8766');
  assert.ok(listener.tls.cert.length && listener.tls.key.length);
  assert.equal(upstream.origin.origin, 'http://application.invalid:8080');
  for (const alter of [
    cfg => { cfg.version = 2; },
    cfg => { cfg.upstream.address = 'application.invalid'; },
    cfg => { cfg.upstream.address = '::'; },
    cfg => { cfg.upstream.origin = 'https://application.invalid:0'; },
    cfg => { cfg.upstream.origin = 'https://user:password@application.invalid'; },
    cfg => { cfg.upstream.origin += '/path'; },
    cfg => { cfg.upstream.origin += '?'; },
    cfg => { cfg.upstream.ca = pem('loopback'); },
    cfg => { cfg.listener = { address: '0.0.0.0', origin: 'http://fixture.invalid' }; },
    cfg => { delete cfg.listener.key; },
    cfg => { cfg.listener.key = 'relative.pem'; },
    cfg => { cfg.random = true; },
  ]) {
    const config = makeConfig();
    alter(config);
    await assert.rejects(read(config));
  }
  await assert.rejects(readReverseOptions('application.json'));
  const same = await read({ version: 1, listener: { address: '127.0.0.1', origin: 'http://127.0.0.1:8080' },
    upstream: { address: '::ffff:7f00:1', origin: 'http://application.invalid:8080' } });
  assert.equal(isSelfRoute(same, 8080), true);
  assert.equal(isSelfRoute(same, 8081), false);
});

test('application capture dials a pinned address and checks HTTPS upstream name and trust', { timeout: 5000 }, async t => {
  const pem = name => readFile(new URL('../fixtures/capture-test-' + name + '.pem', import.meta.url));
  const [key, cert, other] = await Promise.all(['key', 'wrong-name', 'loopback'].map(pem));
  const start = async server => {
    t.after(() => { server.closeAllConnections(); server.close(); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  };
  const received = [];
  const upstreamPort = await start(https.createServer({ key, cert }, (req, res) => {
    received.push({ host: req.headers.host, sni: req.socket.servername, url: req.url, forwarded: req.headers.forwarded });
    res.writeHead(302, { location: 'https://different.invalid/only-a-response' }).end();
  }));
  const run = async (name, ca) => {
    const result = Promise.withResolvers();
    const proxy = reverseHttpServer({
      listener: { address: '127.0.0.1', origin: new URL('http://127.0.0.1:0') },
      upstream: { address: '127.0.0.1', origin: new URL(`https://${name}:${upstreamPort}`), ca },
    }, result.resolve);
    const reply = await fetch('http://127.0.0.1:' + await start(proxy) + '/sample?test=1', {
      headers: { forwarded: 'host=unintended.invalid' }, redirect: 'manual',
    });
    await reply.arrayBuffer();
    return { status: reply.status, location: reply.headers.get('location'), row: await result.promise };
  };
  const ok = await run('fixture.invalid', cert);
  assert.equal(ok.status, 302);
  assert.equal(ok.location, 'https://different.invalid/only-a-response');
  assert.equal(ok.row.complete, true);
  assert.equal((await run('other.invalid', cert)).status, 502);
  assert.equal((await run('fixture.invalid', other)).status, 502);
  assert.deepEqual(received, [{ host: 'fixture.invalid:' + upstreamPort, sni: 'fixture.invalid',
    url: '/sample?test=1', forwarded: undefined }]);
});

test('reverse capture regenerates request framing for GET and DELETE entities', { timeout: 5000 }, async t => {
  const received = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ method: req.method, body: Buffer.concat(chunks).toString(), length: req.headers['content-length'],
      encoding: req.headers['transfer-encoding'] });
    res.end('received');
  });
  async function listen(server) {
    t.after(() => { server.closeAllConnections(); server.close(); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  }
  const upstreamPort = await listen(upstream);
  const options = loopbackReverseOptions(0, upstreamPort);
  for (const route of [options, { listener: options.listener, upstream: options.upstream }]) {
    const proxy = reverseHttpServer(route, () => {});
    const port = await listen(proxy);
    for (const [method, headers] of [
      ['GET', { 'transfer-encoding': 'chunked' }],
      ['DELETE', { 'content-length': '6', connection: 'content-length' }],
    ]) {
      const status = await new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, method, path: '/sample', headers, agent: false }, res => {
          res.resume();
          res.once('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end('sample');
      });
      assert.equal(status, 200);
    }
  }
  const expected = [
    { method: 'GET', body: 'sample', length: undefined, encoding: 'chunked' },
    { method: 'DELETE', body: 'sample', length: '6', encoding: undefined },
  ];
  assert.deepEqual(received, [...expected, ...expected]);
});
