import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

const page = `<!doctype html><meta charset="utf-8"><title>Incident app</title>
<h1>Incident app</h1>
<label>Email <input id="email" aria-label="Email"></label>
<button id="start">Start signup</button>
<button id="signin">Sign in</button>
<button id="orders">Load orders</button>
<p id="status" role="status">Ready</p>
<script>
const status = document.querySelector('#status');
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
let attempts = 0;
document.querySelector('#start').onclick = async () => {
  const response = await post('/api/signup/start', { email: document.querySelector('#email').value });
  if (!response.ok) console.error('signup failed: upstream ' + response.status);
  status.textContent = 'Signup ' + response.status + ' attempt ' + (++attempts);
};
document.querySelector('#signin').onclick = async () => {
  status.textContent = 'Waiting for password';
  await fetch('/api/wait');
  const response = await post('/api/session', { email: 'person@example.test', password: 'CANARY-PASSWORD' });
  status.textContent = 'Sign-in failed. Request ID: ' + response.headers.get('x-request-id');
};
document.querySelector('#orders').onclick = async () => {
  const response = await fetch('/api/orders?account=' + new URLSearchParams(location.search).get('account'));
  if (!response.ok) console.error('orders failed ' + response.status);
  status.textContent = 'Orders ' + response.status;
};
</script>`;

const readJson = request => new Promise(resolve => {
  let text = '';
  request.on('data', chunk => { text += chunk; });
  request.on('end', () => {
    try { resolve(JSON.parse(text || '{}')); }
    catch { resolve({}); }
  });
});

export async function incidentApp(root) {
  const inbox = path.join(root, 'analysis-inbox');
  const scenarios = path.join(root, 'analysis-scenarios');
  await mkdir(inbox, { recursive: true });
  await mkdir(scenarios, { recursive: true });
  const logFile = path.join(inbox, 'incident.jsonl');
  const lines = [];
  let waiting = Promise.withResolvers();
  let count = 0;
  const create = build => http.createServer(async (request, response) => {
    count++;
    const url = new URL(request.url, 'http://fixture.invalid');
    const requestId = randomUUID();
    const line = { time: new Date().toISOString(), requestId, method: request.method, path: url.pathname, build };
    const reply = (status, body, type = 'application/json') => {
      line.status = status;
      lines.push(line);
      appendFileSync(logFile, JSON.stringify(line) + '\n');
      response.writeHead(status, { 'content-type': type, 'x-request-id': requestId, 'cache-control': 'no-store' });
      response.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (url.pathname === '/') return reply(200, page, 'text/html; charset=utf-8');
    if (url.pathname === '/api/wait') {
      await waiting.promise;
      return reply(200, { released: true });
    }
    if (url.pathname === '/api/session') {
      await readJson(request);
      Object.assign(line, { errorCode: 'AUTH-503', message: 'session store timeout' });
      return reply(503, { error: { code: 'AUTH-503', message: 'Sign-in is temporarily unavailable' } });
    }
    if (url.pathname === '/api/orders') {
      response.setHeader('set-cookie', 'sample=FIXTURE_COOKIE_VALUE; Path=/cookie-fixture; HttpOnly; SameSite=Lax');
      if (url.searchParams.get('account') === 'work') {
        line.errorCode = 'ORDERS_SCOPE';
        return reply(500, { error: { code: 'ORDERS_SCOPE', message: 'missing scope' } });
      }
      return reply(200, { orders: [{ id: 1, total: 12 }] });
    }
    if (url.pathname === '/api/signup/start') {
      const { email = '' } = await readJson(request);
      const trigger = String(email).endsWith('@fault.example.test');
      Object.assign(line, { scenario: 'signup-503', trigger, ...(trigger ? { rule: 'signup-503' } : {}) });
      if (trigger && build === '1.4.2') {
        line.errorCode = 'SIGNUP_UPSTREAM';
        return reply(503, { error: { code: 'SIGNUP_UPSTREAM', message: 'upstream unavailable' } });
      }
      return reply(200, { ok: true });
    }
    return reply(404, { error: { code: 'NOT_FOUND' } });
  });
  const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
  const app = create('1.4.2'), fixed = create('1.4.3');
  const [url, fixedUrl] = await Promise.all([listen(app), listen(fixed)]);
  await writeFile(path.join(scenarios, 'signup-503.json'), JSON.stringify({
    formatVersion: 1, id: 'signup-503', title: 'Signup step one fails for the fault domain',
    origins: { baseline: url, fault: url, fixed: fixedUrl },
    trigger: { request: { method: 'POST', path: '/api/signup/start' }, condition: { jsonPointer: '/email', suffix: '@fault.example.test' },
      serverLogRule: 'signup-503' },
    expect: { baseline: { status: 200 }, fault: { status: 503, errorCode: 'SIGNUP_UPSTREAM', console: { level: 'error', text: 'signup failed' } },
      fixed: { status: 200 } },
    attempts: { baseline: 1, fault: 3, fixed: 1 },
  }));
  return {
    url, fixedUrl, log: () => [...lines], requests: () => count,
    release() {
      waiting.resolve();
      waiting = Promise.withResolvers();
    },
    async close() {
      waiting.resolve();
      for (const server of [app, fixed]) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    },
  };
}
