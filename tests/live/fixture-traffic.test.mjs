import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { bounded } from '../../src/shared/async.mjs';
import { camoufoxExecutable } from '../../src/shared/paths.mjs';
import { CamoufoxHost } from '../../src/browser/camoufox/host.mjs';
import { CamoufoxProcess } from '../../src/browser/camoufox/juggler.mjs';

test('pinned Camoufox isolates page fulfil and distinguishes cancelling a held request from disabling interception', { timeout: 60000 }, async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-cfx-live-'));
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/sample') {
      received++;
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('original sample');
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(
        '<button onclick="fetch(\'/sample\').then(r=>r.text()).then(t=>document.querySelector(\'p\').textContent=t).catch(()=>document.querySelector(\'p\').textContent=\'cancelled\')">Read sample</button><p>ready</p>');
    }
  });
  let host, browserProcess, ownerSession, received = 0;
  t.after(async () => {
    try { await host?.close(); } finally {
      if (server.listening) await new Promise(resolve => server.close(resolve));
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const runtime = camoufoxExecutable(process.cwd());
  const held = [];
  let next;
  host = new CamoufoxHost({ dataDir, executablePath: runtime.executablePath, headless: true,
    enableRdp: false, onRevokeConnection() {}, createProcess(options) {
      browserProcess = new CamoufoxProcess({ ...options, executablePath: runtime.executablePath });
      browserProcess.on('message', (method, params, session) => {
        if (method !== 'Network.requestWillBeSent') return;
        if (params.url === url + '/target') ownerSession = session;
        if (!params.isIntercepted) return;
        if (params.url === url + '/sample') {
          held.push(params.requestId);
          next?.resolve(params.requestId);
        } else {
          browserProcess.send('Network.resumeInterceptedRequest', { requestId: params.requestId }, session).catch(() => {});
        }
      });
      return browserProcess;
    } });
  let seq = 0;
  const signal = new AbortController().signal;
  const browse = args => host.execute(args, { sessionId: 'fixture', callId: String(++seq), signal, assertLive() {} });
  const { sessionId } = await browse({ action: 'create_session', name: 'QA' });
  const target = await browse({ action: 'open', sessionId, url: url + '/target' });
  const control = await browse({ action: 'open', sessionId, url: url + '/control' });
  assert.ok(ownerSession);
  const intercept = enabled => browserProcess.send('Network.setRequestInterception', { enabled }, ownerSession);
  const click = async ({ tabId }) => {
    const view = await browse({ action: 'observe', tabId, mode: 'full' });
    return browse({ action: 'click', tabId, ref: view.text.match(/(e\d+) button "Read sample"/)[1] });
  };
  const waitText = async (tab, text) => {
    const result = await browse({ action: 'observe', mode: 'full', tabId: tab.tabId, wait: { text } });
    assert.ok(result.text.includes(text), result.text);
  };
  const waitReady = async tab => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const state = (await browse({ action: 'list_tabs' })).tabs.find(item => item.tabId === tab.tabId);
      if (state.mode === 'automation' && !state.paused) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('toolbar return timed out');
  };
  const startHeld = async () => {
    next = Promise.withResolvers();
    const action = click(target);
    const requestId = await bounded(next.promise, 5000, 'fixture interception');
    return { requestId, action };
  };
  await intercept(true);
  const first = await startHeld();
  await browserProcess.send('Network.fulfillInterceptedRequest', { requestId: first.requestId, status: 200, statusText: 'OK',
    headers: [{ name: 'Content-Type', value: 'text/plain' }, { name: 'Cache-Control', value: 'no-store' }],
    base64body: Buffer.from('replacement sample').toString('base64') }, ownerSession);
  await first.action;
  await waitText(target, 'replacement sample');
  assert.equal(received, 0);
  await click(control);
  await waitText(control, 'original sample');
  assert.equal(received, 1);
  assert.equal(held.length, 1);

  const cancelled = await startHeld();
  assert.equal(host.triggerControlBarAction('stop-automation', target.tabId), true);
  await browserProcess.send('Network.abortInterceptedRequest', { requestId: cancelled.requestId, errorCode: 'NS_BINDING_ABORTED' }, ownerSession);
  await intercept(false);
  await cancelled.action.catch(() => {});
  assert.equal(received, 1);
  assert.equal(host.triggerControlBarAction('resume', target.tabId), true);
  await waitReady(target);
  await waitText(target, 'cancelled');

  await intercept(true);
  const pending = await startHeld();
  assert.equal(host.triggerControlBarAction('stop-automation', target.tabId), true);
  await intercept(false);
  await pending.action.catch(() => {});
  assert.equal(host.triggerControlBarAction('resume', target.tabId), true);
  await waitReady(target);
  await waitText(target, 'original sample');
  assert.equal(received, 2);
});
