import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { attachWebSocketEcho } from './websocket-echo.mjs';

export const canary = 'ANALYSIS_ONLY_CANARY';
const json = JSON.stringify({ normal: 'ordinary value', apiKey: `${canary}_JSON`, auth: `${canary}_NESTED` });

export async function analysisFixture() {
  const requests = new Set();
  const pending = new Map();
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    requests.add(pathname);
    const send = (mime, body) => {
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
      res.end(body);
    };
    if (pathname === '/json' || pathname === '/after') {
      req.resume();
      send('application/vnd.fixture+json', json);
    } else if (pathname === '/redirect') {
      res.writeHead(302, { Location: `/text?token=${canary}_REDIRECT`, 'X-Auth-Token': canary });
      res.end('redirect');
    } else if (pathname === '/text') {
      send('text/plain', `${canary}_TEXT`);
    } else if (pathname === '/large') {
      send('application/json', JSON.stringify({ data: 'x'.repeat(17000) }));
    } else if (pathname === '/invalid') {
      send('application/json', `{ "token": "${canary}_INVALID"`);
    } else if (pathname.endsWith('-delay')) {
      pending.set(pathname, () => send('application/json', json));
    } else if (pathname === '/shared.js') {
      send('application/javascript', `onconnect = ({ports:[port]}) => {
        port.onmessage = ({data}) => fetch(data).then(r => r.text()).then(() => port.postMessage('done'));
      };`);
    } else {
      send('text/html', `<!doctype html><title>Analysis fixture</title>
        <label>Attachment <input type="file"></label>
        <button onclick="document.querySelector('input').click()">Choose attachment</button>
        <button onclick="fetch('/page-delay')">Start request</button>
        <button onclick="window.shared ??= new SharedWorker('/shared.js');shared.port.postMessage('/shared-delay')">Start worker request</button>
        <button onclick="fetch('/after').then(r => r.text())">Request after return</button><p id="ready">Loading</p>
        <script>
          Promise.all(['/redirect', '/large', '/invalid'].map(url => fetch(url).then(r => r.text())).concat(
            fetch('/json?token=${canary}_QUERY&ordinary=hidden', {method:'POST', headers:{'content-type':'application/json'},
              body: JSON.stringify({normal:'posted value',password:'${canary}_POST'})}).then(r => r.text())
          )).then(() => document.querySelector('#ready').textContent = 'Analysis ready');
          const ws = new WebSocket('ws://' + location.host + '/socket?key=${canary}_WS_URL');
          ws.onopen = () => ws.send('${canary}_WS_PAYLOAD');
          ws.onmessage = () => document.body.append(' Echo received');
        </script>`);
    }
  });
  const echo = attachWebSocketEcho(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    release(name) { pending.get(name)?.(); pending.delete(name); },
    async close() {
      echo.closeAll();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

export async function waitForAnalysis(predicate, label, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await predicate();
    if (value) return value;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

export async function readBundle(root, result, engine) {
  assert.equal(result.disposition, 'executed');
  assert.match(result.exportId, /^exp_[0-9a-f-]{36}$/);
  assert.match(result.directory, /^connections\/[0-9a-f-]{36}\/analysis\/exp_[0-9a-f-]{36}$/);
  const dir = path.join(root, result.directory);
  const expectedFiles = ['har.json', 'manifest.json', ...(engine === 'camoufox' ? ['ws.ndjson'] : [])];
  assert.deepEqual((await readdir(dir)).sort(), expectedFiles);
  const files = Object.fromEntries(await Promise.all(expectedFiles.map(async name => [name, await readFile(path.join(dir, name), 'utf8')])));
  assert.ok(!Object.values(files).some(text => text.includes(canary)) && !JSON.stringify(result).includes(canary));
  const manifest = JSON.parse(files['manifest.json']);
  const { log } = JSON.parse(files['har.json']);
  const frames = (files['ws.ndjson'] ?? '').split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.equal(log.version, '1.2');
  assert.equal(manifest.formatVersion, 1);
  assert.equal(manifest.engine, engine);
  assert.equal(manifest.redaction, 'best-effort');
  assert.equal(manifest.exportId, result.exportId);
  assert.equal(manifest.capabilities.webSocketFrames, engine === 'camoufox' ? 'supported' : 'unsupported');
  assert.deepEqual(manifest.files, expectedFiles.filter(name => name !== 'manifest.json'));
  assert.deepEqual(manifest.counts, result.counts);
  assert.equal(log.entries.length, result.counts.httpEntries);
  assert.equal(frames.length, result.counts.webSocketFrames);
  return { entries: log.entries, manifest, frames, dir };
}
