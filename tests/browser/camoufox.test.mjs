import test from 'node:test';
import { fixtureSource, sendFixture } from '../../src/browser/camoufox/fixture-replay.mjs';
import { FixtureTraffic } from '../../src/browser/camoufox/fixture-traffic.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { enableBackgroundWindows } from '../../src/browser/camoufox/window-placement.mjs';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JugglerTransport, CamoufoxProcess, chunkCamouEnv, defaultCamouConfig, defaultCamouPrefs } from '../../src/browser/camoufox/juggler.mjs';
import { FirefoxRdpTransport, FirefoxRdpClient } from '../../src/browser/camoufox/rdp.mjs';
import { CamoufoxPresentation, ChromeToolbarClient, formatPausedStatus, toolbarLabels } from '../../src/browser/camoufox/presentation.mjs';
import { CamoufoxHost } from '../../src/browser/camoufox/host.mjs';
import { pngClipMatchesTile } from '../../src/browser/camoufox/png.mjs';
import { CamoufoxFrameDriver, INPUT_BINDING, INPUT_CREDIT_MS } from '../../src/browser/camoufox/driver.mjs';
import { CAMOUFOX_BOOTSTRAP_URL, createCamoufoxRunnerSandboxFactory } from '../../src/browser/camoufox/runner-sandbox.mjs';
import { deflateSync } from 'node:zlib';
import { acquireProfileLock, releaseProfileLock } from '../../src/shared/profile-lock.mjs';
import { loadUserPreferences } from '../../src/shared/preferences.mjs';
import { connectionPaths } from '../../src/shared/paths.mjs';
import { DevToolsRecorder } from '../../src/browser/devtools/recorder.mjs';
import { PrivacyWindows } from '../../src/browser/devtools/privacy.mjs';
import { responseBody } from '../../src/browser/devtools/reads.mjs';

function makeCaller(sessionId = 'caller-1') {
  const controller = new AbortController();
  return {
    sessionId,
    callId: `call-${Math.random().toString(36).slice(2)}`,
    signal: controller.signal,
    assertLive() { if (controller.signal.aborted) throw new Error('aborted'); },
    abort() { controller.abort(new Error('ended')); },
  };
}

test('selector matching visits each document once, preserving order, frame identity and stale rejection', async () => {
  const driver = new CamoufoxFrameDriver({});
  const selector = '[title="a\\\"b"]';
  const calls = [];
  for (const frameId of ['root', 'child']) driver.frames.set(frameId, { frameId, documentId: frameId });
  driver.evaluate = async (frame, expression) => {
    calls.push(frame.frameId);
    return runInNewContext(expression, { __independentState: {
      documentId: frame.documentId,
      resolve: id => id === 4 ? null : { matches: css => css === selector && (frame.frameId === 'root' || id === 2) },
    } });
  };
  const items = ['root', 'child'].flatMap(frameId => [1, 2, 3, 4].map(id => ({ frameId, documentId: frameId, id })));
  const order = [items[0], items[4], items[5], items[2], items[3]];
  assert.deepEqual(await driver.matchSelector(order, selector), [items[0], items[5], items[2]]);
  assert.deepEqual(calls, ['root', 'child']);
  driver.frames.get('child').documentId = 'new';
  await assert.rejects(driver.matchSelector(order, selector), { code: 'STALE_FRAME' });
});

test('JugglerTransport frames NUL-delimited JSON-RPC across split chunks, routes events and rejects on close', async () => {
  const toBrowser = new PassThrough();
  const fromBrowser = new PassThrough();
  const transport = new JugglerTransport(toBrowser, fromBrowser);
  const received = [];
  toBrowser.on('data', chunk => received.push(chunk.toString('utf8')));

  const events = [];
  transport.on('message', (method, params, sessionId) => events.push({ method, params, sessionId }));

  const call = transport.send('Browser.getInfo', { x: 1 });
  await new Promise(r => setTimeout(r, 10));
  const raw = received.join('');
  assert.ok(raw.endsWith('\0'));
  const sent = JSON.parse(raw.slice(0, -1));
  assert.equal(sent.method, 'Browser.getInfo');

  const payload = JSON.stringify({ method: 'Page.ready', params: { ok: true }, sessionId: 's-1' }) + '\0'
    + JSON.stringify({ id: sent.id, result: { userAgent: 'Firefox/158.0' } }) + '\0';
  fromBrowser.write(payload.slice(0, 17));
  fromBrowser.write(payload.slice(17, 55));
  fromBrowser.write(payload.slice(55));

  const res = await call;
  assert.equal(res.userAgent, 'Firefox/158.0');
  assert.deepEqual(events, [{ method: 'Page.ready', params: { ok: true }, sessionId: 's-1' }]);

  const pending = transport.send('Page.navigate', { url: 'http://example.invalid' });
  transport.close('eof');
  await assert.rejects(pending, /eof/);
});

test('Firefox places each new browser window once and blocks scripted focus when it is in the background', async () => {
  const positions = [];
  const focusCalls = [];
  let inserted;
  let visible = false;
  let foreground = 12n;
  let success = true;
  const pointer = handle => ({ handle, isNull: () => !handle, toString: () => String(handle) });
  const library = { declare: name => ({
    IsWindowVisible: () => visible,
    GetForegroundWindow: () => pointer(foreground),
    SetWindowPos: (...args) => { positions.push(args); return success; },
  })[name] };
  const scope = {
    Services: { env: { get: () => 'owned' }, obs: { addObserver(fn, topic) {
      assert.equal(topic, 'document-element-inserted');
      inserted = fn;
    } } },
    Ci: { nsIBaseWindow: {} },
    ChromeUtils: { importESModule: () => ({ ctypes: { open: () => library, voidptr_t: pointer, UInt64: BigInt } }) },
  };
  const rdp = { chromeEval: expression => runInNewContext(expression, scope) };
  await assert.rejects(enableBackgroundWindows(rdp, 'other'));
  assert.equal(inserted, undefined);
  await enableBackgroundWindows(rdp, 'owned');
  function document(uri, nativeHandle = '0x42') {
    const win = { closed: false, docShell: { treeOwner: { QueryInterface: () => ({ nativeHandle }) } },
      close() { this.closed = true; }, focus(...args) { focusCalls.push([this, args]); } };
    win.top = win;
    return { documentURI: uri, defaultView: win };
  }
  const browser = document('chrome://browser/content/browser.xhtml');
  inserted(document('about:blank'));
  inserted(browser);
  inserted(browser);
  browser.defaultView.focus();
  assert.deepEqual(focusCalls, []);
  foreground = 66n;
  browser.defaultView.focus('foreground');
  assert.deepEqual(focusCalls, [[browser.defaultView, ['foreground']]]);
  foreground = 12n;
  browser.defaultView.focus();
  assert.equal(focusCalls.length, 1);
  visible = true;
  const selected = document(browser.documentURI);
  inserted(selected);
  foreground = 66n;
  inserted(selected);
  assert.equal(selected.defaultView.closed, false);
  const active = document(browser.documentURI);
  inserted(active);
  assert.equal(active.defaultView.closed, true);
  visible = false;
  foreground = 12n;
  success = false;
  const rejected = document(browser.documentURI);
  inserted(rejected);
  assert.equal(rejected.defaultView.closed, true);
  const missing = document(browser.documentURI, '');
  inserted(missing);
  assert.equal(missing.defaultView.closed, true);
  const unguarded = document(browser.documentURI);
  Object.defineProperty(unguarded.defaultView, 'focus', { writable: false });
  inserted(unguarded);
  assert.equal(unguarded.defaultView.closed, true);
  assert.deepEqual(positions.map(args => args.map(v => v?.handle ?? v)),
    [[66n, 1, 0, 0, 0, 0, 0x253], [66n, 1, 0, 0, 0, 0, 0x213], [66n, 1, 0, 0, 0, 0, 0x253]]);
});

test('chunkCamouEnv and defaultCamouConfig/Prefs shape Camoufox environment cleanly', async () => {
  const chunks = chunkCamouEnv('CAMOU_CONFIG', { a: 'x'.repeat(2500) });
  assert.ok(chunks.CAMOU_CONFIG_1 && chunks.CAMOU_CONFIG_2);
  assert.equal(JSON.parse(chunks.CAMOU_CONFIG_1 + chunks.CAMOU_CONFIG_2).a.length, 2500);
  const cfg = defaultCamouConfig({ version: '158.0.1-beta.41', locale: 'ko-KR' });
  assert.match(cfg['navigator.userAgent'], /Firefox\/158\.0$/);
  assert.equal(cfg['navigator.userAgent'], cfg['headers.User-Agent']);
  const defaultPrefs = defaultCamouPrefs({ enableRdp: true });
  assert.equal(defaultPrefs['permissions.default.persistent-storage'], 2);
  assert.equal(defaultPrefs['browser.tabs.loadDivertedInBackground'], true);
  assert.equal(defaultPrefs['browser.tabs.loadInBackground'], true);
  assert.equal(defaultPrefs['dom.disable_window_flip'], true);
  assert.equal(defaultPrefs['browser.startup.preXulSkeletonUI'], false);
  const runnerPrefs = defaultCamouPrefs({ enableRdp: true, hardenedRunner: true });
  assert.equal(runnerPrefs['media.peerconnection.enabled'], false);
  assert.equal(runnerPrefs['devtools.debugger.remote-enabled'], false);
  assert.equal(formatPausedStatus('ko-KR', 'unexpected-page-input'), '직접 입력 감지');
  assert.equal(formatPausedStatus('ko-KR', 'explicit-stop'), '사용자 중지');
  assert.equal(formatPausedStatus('en-US', 'unexpected-page-input'), 'Paused: Direct input');
  assert.equal(formatPausedStatus('ko-KR', 'unknown-internal-code'), '일시정지됨');

  let capturedEnv = null;
  const cfgDir = mkdtempSync(path.join(os.tmpdir(), 'wb-cfx-cfg-'));
  try {
    const fakeProc = new CamoufoxProcess({
      executablePath: 'C:\\fake\\camoufox.exe',
      profileDir: cfgDir,
      headless: true,
      enableRdp: false,
      hardenedRunner: true,
      spawnImpl: (_exe, _args, opts) => {
        capturedEnv = opts.env;
        const child = new EventEmitter();
        child.pid = 0;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdio = [null, child.stdout, child.stderr, new PassThrough(), new PassThrough()];
        child.kill = () => {};
        queueMicrotask(() => child.emit('exit', 1, null));
        return child;
      },
    });
    await fakeProc.start().catch(() => {});
    assert.ok(capturedEnv?.CAMOU_CONFIG_1, 'hardenedRunner must populate CAMOU_CONFIG_1');
    assert.ok(capturedEnv?.CAMOU_PREFS_1?.includes('media.peerconnection.enabled'), 'hardenedRunner preserves network/WebRTC lockdown prefs');
  } finally {
    rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('FirefoxRdpTransport frames length-prefixed UTF-8 packets, matches replies, and emits unsolicited resources', async () => {
  const sock = new PassThrough();
  const written = [];
  const origWrite = sock.write.bind(sock);
  sock.write = (chunk, ...rest) => { written.push(chunk.toString('utf8')); return true; };
  const transport = new FirefoxRdpTransport(sock);

  const frame = obj => {
    const json = JSON.stringify(obj);
    return `${Buffer.byteLength(json, 'utf8')}:${json}`;
  };
  let greeted = null;
  transport.once('greeting', g => { greeted = g; });
  const events = [];
  transport.on('event', e => events.push(e));

  const greeting = frame({ from: 'root', applicationType: 'browser', traits: {} });
  origWrite(greeting.slice(0, 10));
  origWrite(greeting.slice(10));
  assert.equal(greeted?.from, 'root');

  const req = transport.request('root', 'listTabs');
  assert.match(written[0], /^\d+:\{"to":"root","type":"listTabs"\}$/);

  origWrite(frame({ type: 'resources-available-array', from: 'watcher1', array: [['console-message', [{ text: '한글 로그' }]]] }));
  origWrite(frame({ from: 'root', tabs: [{ actor: 'tab1', url: 'https://example.test/' }] }));

  const reply = await req;
  assert.equal(reply.tabs.length, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'resources-available-array');
  transport.close();

  const sock2 = new PassThrough();
  const origWrite2 = sock2.write.bind(sock2);
  let currentActor = 'con0';
  const attempted = [];
  sock2.write = chunk => {
    const text = chunk.toString('utf8');
    const json = JSON.parse(text.slice(text.indexOf(':') + 1));
    if (json.type === 'getProcess') {
      origWrite2(frame({ from: 'root', processDescriptor: { actor: 'proc0' } }));
    } else if (json.type === 'getTarget') {
      origWrite2(frame({ from: 'proc0', process: { consoleActor: currentActor } }));
    } else if (json.type === 'evaluateJSAsync') {
      attempted.push([json.to, json.text]);
      if (json.to !== currentActor) origWrite2(frame({ from: json.to, error: 'noSuchActor' }));
      else origWrite2(
        frame({ from: currentActor, resultID: 'fast-1' })
        + frame({ from: currentActor, type: 'evaluationResult', resultID: 'fast-1', result: 42 }),
      );
    }
    return true;
  };
  const client = new FirefoxRdpClient(12345, { connectImpl: () => sock2 });
  const connectP = client.ensureConnected(1000);
  origWrite2(frame({ from: 'root', applicationType: 'browser', traits: {} }));
  assert.equal(await connectP, true);
  assert.equal(await client.chromeEval('42', 1000), 42);
  currentActor = 'con1';
  assert.equal(await client.chromeRead('42'), 42);
  currentActor = 'con2';
  await assert.rejects(client.chromeEval('mutate()'), { rdpError: 'noSuchActor' });
  assert.equal(await client.chromeRead('42'), 42);
  assert.deepEqual(attempted, [['con0', '42'], ['con0', '42'], ['con1', '42'], ['con1', 'mutate()'], ['con2', '42']]);
  client.close();
});

test('DevToolsRecorder Juggler HTTP, redirects, timing, TLS, WebSockets, RDP dedup, enrichment and handoff privacy', async () => {
  let mode = 'automation';
  const shared = new PrivacyWindows(() => mode === 'automation');
  const rec = new DevToolsRecorder(
    () => mode,
    sid => (sid?.startsWith('rdp:service_worker') ? 'service_worker' : sid?.startsWith('worker:') ? 'worker' : 'iframe'),
    shared,
  );

  rec.recordJuggler('Runtime.executionContextCreated', { executionContextId: 'ctx-page', auxData: { frameId: 'f-root', name: '' } });
  rec.recordJuggler('Runtime.executionContextCreated', { executionContextId: 'ctx-iso', auxData: { frameId: 'f-root', name: 'wb-walker-1' } });
  rec.recordJuggler('Runtime.console', { executionContextId: 'ctx-iso', type: 'error', args: [{ value: 'hidden walker noise' }] });
  rec.recordJuggler('Runtime.console', { executionContextId: 'ctx-page', type: 'error', args: [{ value: 'visible page error Bearer secret12345' }] });
  rec.recordJuggler('Runtime.console', { executionContextId: 'ctx-page', type: 'log', args: [
    { value: 'page values' }, {}, { value: null }, { value: false }, { value: 0 }, { unserializableValue: '-0' }, { type: 'symbol', objectId: 's1' },
  ] });
  rec.recordJuggler('Page.dispatchMessageFromWorker', {
    workerId: 'w1',
    message: JSON.stringify({ method: 'runtime.runtimeConsole', params: { type: 'log', args: [{ value: 'worker hello' }, {}] } }),
  });

  const con = rec.consoleRows({});
  assert.equal(con.rows.length, 3);
  assert.ok(!con.rows[0].msg.includes('secret12345'));
  assert.equal(con.rows[0].in, undefined, 'main-frame console has no iframe tag');
  assert.equal(con.rows[1].msg, 'page values undefined null false 0 -0 symbol');
  assert.equal(con.rows[2].msg, 'worker hello undefined');
  assert.equal(con.rows[2].in, 'worker');

  rec.recordJuggler('Network.requestWillBeSent', {
    requestId: 'r1', frameId: 'f-root', method: 'POST', url: 'https://api.test/login?token=abc',
    cause: 'TYPE_FETCH',
    headers: [{ name: 'Authorization', value: 'Bearer topsecret' }, { name: 'Content-Type', value: 'application/json' }],
    postData: Buffer.from(JSON.stringify({ user: 'alice', password: 'pw!' })).toString('base64'),
  });
  rec.recordJuggler('Network.responseReceived', {
    requestId: 'r1', status: 302, statusText: 'Found',
    headers: [{ name: 'Location', value: '/final' }, { name: 'Set-Cookie', value: 'sid=xyz' }],
    timing: { startTime: 1000, domainLookupStart: 1000, domainLookupEnd: 6000, connectStart: 6000, connectEnd: 16000, secureConnectionStart: 10000, requestStart: 16000, responseStart: 36000 },
    securityDetails: { protocol: 'TLSv1.3', subjectName: 'api.test', issuer: 'Test CA' },
  });
  rec.recordJuggler('Network.requestWillBeSent', {
    requestId: 'r2', redirectedFrom: 'r1', frameId: 'f-root', method: 'GET', url: 'https://api.test/final', cause: 'TYPE_FETCH',
  });
  rec.recordJuggler('Network.requestFinished', { requestId: 'r1', transferSize: 200, encodedBodySize: 0, responseEndTime: 41000, protocolVersion: 'HTTP/2' });
  rec.recordJuggler('Network.responseReceived', {
    requestId: 'r2', status: 200, statusText: 'OK',
    headers: [{ name: 'Content-Type', value: 'application/json' }], fromServiceWorker: true,
  });
  rec.recordJuggler('Network.requestFinished', { requestId: 'r2', transferSize: 512, encodedBodySize: 120, protocolVersion: 'HTTP/2' });

  const list = rec.networkRows({});
  assert.equal(list.rows.length, 2);
  const d1 = rec.detail(list.rows[0].id);
  const d2 = rec.detail(list.rows[1].id);
  assert.equal(d1.redirectTo, d2.id);
  assert.equal(d2.redirectFrom, d1.id);
  assert.equal(d1.st, 'redirected');
  assert.equal(d1.ms, 40);
  assert.equal(d1.timing.dnsMs, 5);
  assert.equal(d1.timing.tlsMs, 6);
  assert.equal(d1.timing.ttfbMs, 20);
  assert.equal(d1.tls.protocol, 'TLSv1.3');
  assert.equal(d1.reqHeaders.Authorization, '[redacted]');
  assert.equal(d1.resHeaders['Set-Cookie'], '[redacted]');
  assert.ok(!d1.reqBody.includes('pw!'));
  assert.equal(d2.c, 'sw');
  assert.throws(() => rec.bodyTarget(d1.id), /redirect/);

  const body = await responseBody({
    jugglerResponseBody: async reqId => {
      assert.equal(reqId, 'r2');
      return { base64body: Buffer.from(JSON.stringify({ ok: true, api_key: 'SECRET_KEY' })).toString('base64') };
    },
  }, rec.bodyTarget(d2.id), 4000);
  assert.ok(body.body.includes('"ok":true') && !body.body.includes('SECRET_KEY'));

  rec.recordJuggler('Page.webSocketCreated', { wsid: 'ws1', frameId: 'f-root', requestURL: 'wss://api.test/ws?token=wssecret' });
  rec.recordJuggler('Page.webSocketOpened', { wsid: 'ws1', effectiveURL: 'wss://api.test/ws?token=wssecret', requestId: 'r2' });
  rec.recordJuggler('Page.webSocketFrameSent', { wsid: 'ws1', opcode: 1, data: '{"token":"my-ws-token","msg":"ping"}' });
  rec.recordJuggler('Page.webSocketFrameReceived', { wsid: 'ws1', opcode: 1, data: '{"msg":"pong"}' });
  rec.recordJuggler('Page.webSocketFrameReceived', { wsid: 'ws1', opcode: 2, data: 'AP+AQQ==' });
  rec.recordJuggler('Page.webSocketClosed', { wsid: 'ws1' });
  const wsRow = rec.networkRows({ filter: 'type:websocket' }).rows[0];
  assert.ok(wsRow);
  assert.ok(!wsRow.u.includes('wssecret'));
  const wsFrames = rec.wsFrames(wsRow.id, 4000);
  assert.equal(wsFrames.sent, 1);
  assert.equal(wsFrames.recv, 2);
  assert.ok(!wsFrames.frames[0].data.includes('my-ws-token'));
  assert.ok(wsFrames.frames[1].data.includes('pong'));
  assert.deepEqual(wsFrames.frames[2], { dir: 'in', op: 2, sz: 4, data: '[binary 4 bytes]' });

  rec.recordRdp('available', 'network-event', { actor: 'net-dup', url: 'https://api.test/final', method: 'GET', timeStamp: Date.now() }, 'frame');
  rec.recordRdp('available', 'network-event', { actor: 'net-worker', url: 'https://api.test/worker-data', method: 'POST', cause: { type: 'fetch' }, timeStamp: Date.now() }, 'worker');
  rec.recordRdp('updated', 'network-event', { actor: 'net-worker', resourceUpdates: { status: 201, statusText: 'Created', mimeType: 'application/json', eventTimingsAvailable: true, totalTime: 18 } }, 'worker');
  const workerRow = rec.networkRows({}).rows.find(r => r.u.includes('/worker-data'));
  assert.ok(workerRow);
  assert.equal(workerRow.in, 'worker');
  assert.equal(rec.rdpActorForEnrichment(workerRow.id), 'net-worker');
  rec.enrichRdp(workerRow.id, {
    reqHeaders: { Authorization: 'Bearer worker-secret', Accept: '*/*' },
    resHeaders: { 'Content-Type': 'application/json' },
    reqBody: '{"password":"wpw","count":3}',
  });
  assert.equal(rec.rdpActorForEnrichment(workerRow.id), null, 'enriched once');
  const wd = rec.detail(workerRow.id);
  assert.equal(wd.reqHeaders.Authorization, '[redacted]');
  assert.ok(!wd.reqBody.includes('wpw') && wd.reqBody.includes('"count":3'));

  rec.recordJuggler('Network.requestWillBeSent', {
    requestId: 'r-beacon-ok', frameId: 'f-root', method: 'POST', url: 'https://api.test/telemetry', cause: 'TYPE_BEACON',
  });
  rec.recordJuggler('Network.responseReceived', { requestId: 'r-beacon-ok', status: 204, statusText: 'No Content' });
  rec.recordJuggler('Network.requestFailed', { requestId: 'r-beacon-ok', errorCode: 'NS_ERROR_DOM_NETWORK_ERR' });
  rec.recordJuggler('Network.requestWillBeSent', {
    requestId: 'r-beacon-bad', frameId: 'f-root', method: 'POST', url: 'https://api.test/telemetry-fail', cause: 'TYPE_BEACON',
  });
  rec.recordJuggler('Network.requestFailed', { requestId: 'r-beacon-bad', errorCode: 'NS_ERROR_CONNECTION_REFUSED' });
  const failedRows = rec.networkRows({ filter: 'is:failed' }).rows;
  assert.ok(!failedRows.some(r => r.u.includes('/telemetry') && !r.u.includes('-fail')), '204 beacon must not count as failed');
  assert.ok(failedRows.some(r => r.u.includes('/telemetry-fail')), 'real failed beacon must still count as failed');
  rec.recordJuggler('Network.requestWillBeSent', {
    requestId: 'r-beacon-json', frameId: 'f-root', method: 'POST', url: 'https://api.test/beacon-json', cause: 'TYPE_BEACON',
  });
  rec.recordJuggler('Network.responseReceived', { requestId: 'r-beacon-json', status: 200, headers: [{ name: 'Content-Type', value: 'application/json' }] });
  rec.recordJuggler('Network.requestFailed', { requestId: 'r-beacon-json', errorCode: 'NS_ERROR_DOM_NETWORK_ERR' });
  const beacon = rec.exportSnapshot({ bodies: true }).entries.find(row => row.url.endsWith('/beacon-json'));
  assert.equal(beacon.status, 200);
  assert.equal(rec.exportBodyTarget(beacon), null);

  mode = 'native-handoff';
  rec.boundary();
  rec.recordJuggler('Network.requestWillBeSent', { requestId: 'r-priv', frameId: 'f-root', method: 'POST', url: 'https://bank.test/otp' });
  rec.recordJuggler('Page.webSocketCreated', { wsid: 'ws-priv', frameId: 'f-root', requestURL: 'wss://bank.test/ws' });
  rec.recordRdp('available', 'network-event', { actor: 'net-priv', url: 'https://bank.test/sw', method: 'GET', timeStamp: Date.now() }, 'service_worker');
  mode = 'automation';
  rec.boundary();
  const after = rec.networkRows({});
  assert.ok(!after.rows.some(r => r.u.includes('bank.test')));
  assert.ok(after.withheld >= 3);
});

test('Juggler timing omits unavailable endpoints and retains measured zero duration', () => {
  const rec = new DevToolsRecorder(() => 'automation');
  const startTime = 1_796_578_211_000_000;
  rec.recordJuggler('Network.requestWillBeSent', { requestId: 'r', method: 'GET', url: 'http://127.0.0.1/' });
  rec.recordJuggler('Network.responseReceived', { requestId: 'r', status: 200, timing: {
    startTime, domainLookupStart: 0, domainLookupEnd: 0, connectStart: 0, connectEnd: startTime + 1000,
    secureConnectionStart: 0, requestStart: startTime + 2000, responseStart: startTime + 2000,
  } });
  rec.recordJuggler('Network.requestFinished', { requestId: 'r', responseEndTime: startTime + 3000 });
  const row = rec.networkRows({}).rows[0];
  assert.deepEqual(rec.detail(row.id).timing, { ttfbMs: 0 });
  assert.deepEqual(rec.exportSnapshot({}).entries[0].timings, { ttfbMs: 0, receiveMs: 1 });
  assert.equal(rec.detail(row.id).ms, 3);
});

test('CamoufoxPresentation transitions fail closed and reflect elevated/return-failed bar entries', () => {
  let elevated = true;
  let syncs = 0;
  const p = new CamoufoxPresentation({ id: 't1', locale: 'en-US', isElevated: () => elevated, onSync: () => { syncs++; } });
  assert.equal(p.mode, 'automation');
  assert.equal(p.barEntry().status, 'Elevated active');
  assert.equal(p.barEntry({ title: 'HubSpot OAuth', url: 'https://app.hubspot.com/oauth' }).label, 't1 · HubSpot OAuth');
  assert.equal(p.barEntry({ title: '', url: 'https://app.hubspot.com/oauth' }).label, 't1 · app.hubspot.com');
  assert.equal(p.barEntry().needsReturn, false);
  const g1 = p.beginDrain('human-handoff');
  assert.throws(() => p.assertObservable(), { code: 'PRIVATE_HANDOFF' });
  assert.equal(p.enterNative('human-handoff', g1), true);
  assert.equal(p.barEntry().primaryAction, 'resume');
  assert.equal(p.barEntry().needsReturn, true);
  p.failReturn({ stage: 'privacy', code: 'RETURN_FAILED' });
  assert.equal(p.mode, 'draining');
  assert.match(p.barEntry().status, /Return failed \(privacy\)/);
  const g2 = p.beginReturn();
  assert.equal(p.finishReturn(g2), true);
  assert.equal(p.mode, 'automation');
  elevated = false;
  assert.equal(p.barEntry().status, 'Agent active');
  assert.ok(syncs >= 4);
});

test('CamoufoxHost with mock Juggler+RDP enforces standard vs elevated mode, one-way revert, prompt dialogs, and isolated sessions', async () => {
  const dataRoot = mkdtempSync(path.join(os.tmpdir(), 'wb-cfx-host-unit-'));
  const channel = randomUUID();
  const { directory: dataDir } = connectionPaths(dataRoot, channel);
  mkdirSync(dataDir, { recursive: true });
  try {
    class MockProc extends EventEmitter {
      closed = false;
      rdpPort = 0;
      contexts = new Set();
      sent = [];
      async start() { return this; }
      async send(method, params = {}, sessionId) { return this.sendRaw(method, params, sessionId); }
      async sendRaw(method, params = {}, sessionId) {
        this.sent.push({ method, params, sessionId });
        if (method === 'Browser.createBrowserContext') {
          const id = `bc-${this.contexts.size + 1}`;
          this.contexts.add(id);
          return { browserContextId: id };
        }
        if (method === 'Browser.removeBrowserContext') {
          this.contexts.delete(params.browserContextId);
          return {};
        }
        if (method === 'Browser.newPage') {
          const sid = `sess-${this.sent.length}`;
          const tid = `tgt-${this.sent.length}`;
          queueMicrotask(() => {
            this.emit('message', 'Browser.attachedToTarget', { sessionId: sid, targetInfo: { targetId: tid, browserContextId: params.browserContextId } });
            this.emit('message', 'Page.frameAttached', { frameId: 'f-root' }, sid);
            this.emit('message', 'Runtime.executionContextCreated', { executionContextId: 'ctx-walker', auxData: { frameId: 'f-root', name: '' } }, sid);
          });
          return { targetId: tid };
        }
        if (method === 'Page.setInitScripts') {
          const walkerWorld = params.scripts[0].worldName;
          const evalWorld = params.scripts[1].worldName;
          const dtWorld = params.scripts[2].worldName;
          this.emit('message', 'Runtime.executionContextCreated', { executionContextId: 'ctx-w', auxData: { frameId: 'f-root', name: walkerWorld } }, sessionId);
          this.emit('message', 'Runtime.executionContextCreated', { executionContextId: 'ctx-e', auxData: { frameId: 'f-root', name: evalWorld } }, sessionId);
          this.emit('message', 'Runtime.executionContextCreated', { executionContextId: 'ctx-d', auxData: { frameId: 'f-root', name: dtWorld } }, sessionId);
          return {};
        }
        if (method === 'Page.navigate') {
          this.emit('message', 'Page.navigationCommitted', { frameId: 'f-root', url: params.url }, sessionId);
          this.emit('message', 'Page.eventFired', { frameId: 'f-root', name: 'DOMContentLoaded' }, sessionId);
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression ?? '');
          if (expr.includes('snapshot(')) {
            return {
              result: {
                value: {
                  url: 'https://app.test/login', title: 'Login', scrollHeight: 800,
                  checkpoint: { documentId: 'doc-1', revision: 1, x: 0, y: 0, w: 1120, h: 820 },
                  nodes: [
                    { id: 1, k: 'i', r: 'textbox', n: 'Password', v: '', s: [], b: [10, 10, 200, 30], vp: true, o: 1, x: 1 },
                    { id: 2, k: 'i', r: 'button', n: 'Ask', v: '', s: [], b: [10, 60, 100, 30], vp: true, o: 2 },
                  ],
                  texts: [], gone: [], renamed: [],
                },
              },
            };
          }
          if (expr.includes('getBoundingClientRect') || expr.includes('targetPoint')) {
            return { result: { value: { x: 50, y: 25 } } };
          }
          if (expr.includes('inspectTarget(')) {
            const isBtn = expr.includes('inspectTarget(2)');
            return {
              result: {
                value: {
                  described: isBtn ? { role: 'button', name: 'Ask' } : { role: 'textbox', name: 'Password' },
                  view: { inView: true, proxied: false },
                  info: isBtn
                    ? { connected: true, disabled: false, readOnly: false, tag: 'INPUT', type: 'file', multiple: false, editable: false, sensitive: false }
                    : { connected: true, disabled: false, readOnly: false, tag: 'INPUT', type: 'password', multiple: false, editable: false, sensitive: true },
                },
              },
            };
          }
          if (expr.includes('describe(')) {
            const isBtn = expr.includes('(2,');
            return { result: { value: { described: isBtn ? { role: 'button', name: 'Ask' } : { role: 'textbox', name: 'Password' } } } };
          }
          if (expr.includes('inView(')) return { result: { value: { view: { inView: true, proxied: false } } } };
          if (expr.includes('armGuard')) return { result: { value: { armed: true } } };
          if (expr.includes('disarmGuard')) return { result: { value: { guard: { fired: true, inside: true } } } };
          if (expr.includes('quiet(')) return { result: { value: { quiet: true } } };
          if (expr.includes('privatize(')) return { result: { value: { marked: 0 } } };
          if (expr.includes('resolve(')) return { result: { objectId: expr.includes('(2,') ? 'obj-file' : 'obj-1' } };
          return { result: { value: 0 } };
        }
        if (method === 'Runtime.callFunction') {
          const fn = String(params.functionDeclaration ?? '');
          if (fn.includes('sensitive(this)')) {
            const isFile = params.args?.[0]?.objectId === 'obj-file';
            return {
              result: {
                value: isFile
                  ? { connected: true, disabled: false, readOnly: false, tag: 'INPUT', type: 'file', multiple: false, editable: false, sensitive: false }
                  : { connected: true, disabled: false, readOnly: false, tag: 'INPUT', type: 'password', multiple: false, editable: false, sensitive: true },
              },
            };
          }
          if (fn.includes('activeElement')) return { result: { value: true } };
          return { result: { value: null } };
        }
        return {};
      }
      async close() { this.closed = true; }
    }

    const proc = new MockProc();
    const host = new CamoufoxHost({
      dataDir,
      dataRoot,
      channel,
      executablePath: 'C:\\fake\\camoufox.exe',
      headless: true,
      enableRdp: false,
      automationMode: 'elevated',
      automationModeSource: 'env',
      createProcess: () => proc,
      onRevokeConnection: () => {},
    });
    const caller = makeCaller('u1');

    const st = await host.execute({ action: 'status' }, caller);
    assert.equal(st.engine, 'camoufox');
    assert.equal(st.automationMode, 'elevated');
    assert.deepEqual(st.capabilities.javascriptDialogs.supported, ['alert', 'confirm', 'prompt']);

    const opened = await host.execute({ action: 'open', url: 'https://app.test/login' }, caller);
    assert.equal(opened.disposition, 'executed');
    const report = { action: 'report', op: 'export', tabId: opened.tabId };
    await assert.rejects(host.analyze(report, makeCaller('other')), { code: 'FOREIGN_TAB', requestedInputDispatched: false });
    assert.equal((await host.analyze(report, caller)).disposition, 'executed');
    assert.match(opened.text, /e1 textbox "Password"/);
    const fillElevated = await host.execute({ action: 'fill', tabId: opened.tabId, ref: 'e1', text: 'hunter2' }, caller);
    assert.equal(fillElevated.disposition, 'executed');

    host.triggerControlBarAction('revert-standard');
    assert.equal((await host.execute({ action: 'status' }, caller)).automationMode, 'standard');
    await assert.rejects(
      host.execute({ action: 'fill', tabId: opened.tabId, ref: 'e1', text: 'hunter2' }, caller),
      err => err.code === 'SENSITIVE_INPUT_REFUSED' && err.requestedInputDispatched === false,
    );
    const cleared = await host.execute({ action: 'fill', tabId: opened.tabId, ref: 'e1', text: '' }, caller);
    assert.equal(cleared.disposition, 'executed');

    const tabSession = proc.sent.find(s => s.method === 'Page.navigate').sessionId;
    proc.emit('message', 'Page.dialogOpened', { dialogId: 'dlg-1', type: 'prompt', message: 'Enter code', defaultValue: '000' }, tabSession);
    const reqs = await host.execute({ action: 'requests', tabId: opened.tabId }, caller);
    assert.equal(Object.hasOwn(reqs, 'capabilities'), false);
    assert.equal(reqs.pending.length, 1);
    assert.equal(reqs.pending[0].context.type, 'prompt');
    await host.execute({ action: 'handle_dialog', tabId: opened.tabId, accept: true, promptText: '9876' }, caller);
    const handled = proc.sent.find(s => s.method === 'Page.handleDialog');
    assert.deepEqual(handled.params, { dialogId: 'dlg-1', accept: true, promptText: '9876' });

    const ses = await host.execute({ action: 'create_session', name: 'Work' }, caller);
    assert.equal(ses.temporary, true);
    assert.equal(proc.contexts.size, 1);
    const listed = await host.execute({ action: 'list_sessions' }, caller);
    assert.equal(listed.sessions.length, 2);
    const closedSes = await host.execute({ action: 'close_session', sessionId: ses.sessionId }, caller);
    assert.equal(closedSes.cleanupComplete, true);
    assert.equal(proc.contexts.size, 0);

    await host.close();
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('CamoufoxHost persistentProfileDir acquires atomic lock, falls back to ephemeral-busy on live conflict, recovers stale lock, and supports resume-all', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wb-cfx-persist-'));
  try {
    const persistentDir = path.join(root, 'profiles', 'camoufox-default');
    const lockPath = `${persistentDir}.lock`;
    const makeMockProc = () => {
      const p = new EventEmitter();
      p.closed = false;
      p.rdpPort = 0;
      p.pid = 42424;
      p.profileDir = null;
      p.start = async () => p;
      p.send = async (method, params = {}, sessionId) => {
        if (method === 'Browser.newPage') {
          const sid = `s-${Math.random().toString(36).slice(2, 7)}`;
          const tid = `t-${Math.random().toString(36).slice(2, 7)}`;
          queueMicrotask(() => {
            p.emit('message', 'Browser.attachedToTarget', { sessionId: sid, targetInfo: { targetId: tid } });
            p.emit('message', 'Page.frameAttached', { frameId: 'f-root' }, sid);
          });
          return { targetId: tid };
        }
        if (method === 'Page.setInitScripts') {
          for (const sc of params.scripts) {
            p.emit('message', 'Runtime.executionContextCreated', { executionContextId: `c-${sc.worldName}`, auxData: { frameId: 'f-root', name: sc.worldName } }, sessionId);
          }
          return {};
        }
        if (method === 'Page.navigate') {
          p.emit('message', 'Page.navigationCommitted', { frameId: 'f-root', url: params.url }, sessionId);
          p.emit('message', 'Page.eventFired', { frameId: 'f-root', name: 'DOMContentLoaded' }, sessionId);
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression ?? '');
          if (expr.includes('snapshot(')) {
            return {
              result: {
                value: {
                  url: 'https://app.test/', title: 'App', scrollHeight: 800,
                  checkpoint: { documentId: 'doc-1', revision: 1, x: 0, y: 0, w: 1120, h: 820 },
                  nodes: [], texts: [], gone: [], renamed: [],
                },
              },
            };
          }
          if (expr.includes('privatize(')) return { result: { value: { marked: 0 } } };
          if (expr.includes('quiet(')) return { result: { value: { quiet: true } } };
          return { result: { value: 0 } };
        }
        return {};
      };
      p.sendRaw = p.send;
      p.close = async () => { p.closed = true; };
      return p;
    };

    const dataA = path.join(root, 'conn-a');
    const dataB = path.join(root, 'conn-b');
    const dataC = path.join(root, 'conn-c');
    let usedA = null;
    let usedB = null;
    let usedC = null;

    const hostA = new CamoufoxHost({
      dataDir: dataA, persistentProfileDir: persistentDir, executablePath: 'C:\\fake\\camoufox.exe',
      headless: true, enableRdp: false, onRevokeConnection: () => {},
      createProcess: ({ profileDir }) => { usedA = profileDir; return makeMockProc(); },
    });
    const caller = makeCaller('u-persist');
    assert.equal((await hostA.execute({ action: 'status' }, caller)).profilePersistence, 'persistent-pending');
    const t1 = await hostA.execute({ action: 'open', url: 'https://app.test/' }, caller);
    const t2 = await hostA.execute({ action: 'open', url: 'https://app.test/' }, caller);
    assert.equal(usedA, persistentDir);
    assert.equal((await hostA.execute({ action: 'status' }, caller)).profilePersistence, 'persistent');
    assert.equal(existsSync(lockPath), true);

    const hostB = new CamoufoxHost({
      dataDir: dataB, persistentProfileDir: persistentDir, executablePath: 'C:\\fake\\camoufox.exe',
      headless: true, enableRdp: false, onRevokeConnection: () => {},
      createProcess: ({ profileDir }) => { usedB = profileDir; return makeMockProc(); },
    });
    await hostB.execute({ action: 'open', url: 'https://app.test/' }, caller);
    assert.notEqual(usedB, persistentDir);
    assert.equal((await hostB.execute({ action: 'status' }, caller)).profilePersistence, 'ephemeral-busy');

    await hostA.execute({ action: 'handoff', tabId: t1.tabId }, caller);
    await hostA.execute({ action: 'handoff', tabId: t2.tabId }, caller);
    assert.equal((await hostA.execute({ action: 'status' }, caller)).pausedCount, 2);
    hostA.triggerControlBarAction('resume-all');
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && (await hostA.execute({ action: 'status' }, caller)).pausedCount > 0) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal((await hostA.execute({ action: 'status' }, caller)).pausedCount, 0);

    await hostB.close();
    await hostA.close();
    assert.equal(existsSync(lockPath), false, 'clean close releases persistent profile lock');

    writeFileSync(lockPath, JSON.stringify({ pid: 999999, connectionId: 'dead', acquiredAt: 1 }), 'utf8');
    const hostC = new CamoufoxHost({
      dataDir: dataC, persistentProfileDir: persistentDir, executablePath: 'C:\\fake\\camoufox.exe',
      headless: true, enableRdp: false, onRevokeConnection: () => {},
      createProcess: ({ profileDir }) => { usedC = profileDir; return makeMockProc(); },
    });
    await hostC.execute({ action: 'open', url: 'https://app.test/' }, caller);
    assert.equal(usedC, persistentDir);
    assert.equal((await hostC.execute({ action: 'status' }, caller)).profilePersistence, 'persistent');
    await hostC.close();
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ChromeToolbarClient retries until Firefox confirms a mount, then streams state and flash over authenticated SSE', async t => {
  const evals = [];
  let port = 0;
  let token = '';
  let connects = 0;
  const responses = [undefined, 0, new Error('transient startup'), 1];
  const mockRdp = {
    connected: true,
    closed: false,
    async ensureConnected() { return ++connects > 1; },
    async chromeEval(script) {
      evals.push(script);
      const response = responses.shift();
      if (response instanceof Error) throw response;
      if (response !== 1) return response;
      const pm = script.match(/const PORT = (\d+);/);
      const tm = script.match(/const TOKEN = ("[^"]+");/);
      if (pm) port = Number(pm[1]);
      if (tm) token = JSON.parse(tm[1]);
      return response;
    },
  };
  const bar = new ChromeToolbarClient({ getRdp: () => mockRdp, headless: false, locale: 'ko-KR' });
  t.after(() => bar.close());
  const actions = [];
  bar.on('action', (action, tabId) => actions.push({ action, tabId }));

  const s1 = { elevated: false, activeId: 't1', visible: true, tabs: [{ id: 't1', status: '에이전트 자동화 중', primaryText: '직접 조작', primaryAction: 'take-control', stopEnabled: true, needsReturn: false }] };
  bar.sync(s1);
  const deadline = Date.now() + 5500;
  while (Date.now() < deadline && !port) await new Promise(r => setTimeout(r, 25));
  assert.ok(port > 0 && token.length >= 32, 'bootstrap retries without another sync and embeds loopback port + 32-byte token');
  assert.equal(connects, 5);
  assert.equal(evals.length, 4, 'missing, zero and failed responses must be retried');
  assert.ok(evals.at(-1).includes('wb-agent-nav-bar') && evals.at(-1).includes('/events'));

  const badSse = await fetch(`http://127.0.0.1:${port}/events`, { headers: { 'X-WB-Token': 'wrong-token' } });
  assert.equal(badSse.status, 403);
  assert.equal(badSse.headers.get('access-control-allow-origin'), null);

  const sseAbort = new AbortController();
  const sseRes = await fetch(`http://127.0.0.1:${port}/events`, { headers: { 'X-WB-Token': token }, signal: sseAbort.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  const events = [];
  const readChunk = async () => {
    const { value } = await reader.read();
    for (const block of dec.decode(value, { stream: true }).split('\n\n')) {
      const line = block.split('\n').find(l => l.startsWith('data:'));
      if (line) events.push(JSON.parse(line.slice(5).trim()));
    }
  };
  await readChunk();
  const s2 = { ...s1, tabs: [{ id: 't1', status: '직접 조작 중', primaryText: '에이전트에게 돌려주기', primaryAction: 'resume', stopEnabled: true, needsReturn: true }] };
  bar.sync(s2);
  bar.flash('t1');
  while (events.length < 3) await readChunk();
  assert.equal(events[0].type, 'state');
  assert.equal(events[0].state.tabs[0].primaryAction, 'take-control');
  assert.equal(events[1].type, 'state');
  assert.equal(events[1].state.tabs[0].primaryAction, 'resume');
  assert.deepEqual(events[2], { type: 'flash', tabId: 't1' });
  assert.equal(evals.length, 4, 'subsequent sync/flash must push over SSE with zero extra chromeEval calls');
  sseAbort.abort();

  const badTok = await fetch(`http://127.0.0.1:${port}/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WB-Token': 'wrong-token' },
    body: JSON.stringify({ action: 'resume', tabId: 't1' }),
  });
  assert.equal(badTok.status, 403);
  const badAct = await fetch(`http://127.0.0.1:${port}/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WB-Token': token },
    body: JSON.stringify({ action: 'eval-js', tabId: 't1' }),
  });
  assert.equal(badAct.status, 400);
  const okRes = await fetch(`http://127.0.0.1:${port}/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WB-Token': token },
    body: JSON.stringify({ action: 'resume', tabId: 't1' }),
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(actions, [{ action: 'resume', tabId: 't1' }]);

  bar.close();
  assert.ok(evals.some(s => s.includes('__wbNavToolbar?.destroy()')));
});

test('CamoufoxHost named persistent profiles isolate colliding Juggler IDs, enforce PROFILE_IN_USE, coalesce binds, preserve disk storage on close_session, and guard stale-lock recovery', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wb-cfx-multi-'));
  try {
    const profilesRoot = path.join(root, 'profiles');
    const makeCollidingProc = tag => {
      const p = new EventEmitter();
      p.closed = false;
      p.rdpPort = 0;
      p.pid = 51000 + Math.floor(Math.random() * 1000);
      p.tag = tag;
      p.sent = [];
      p.contexts = new Set();
      p.start = async () => p;
      p.send = async (method, params = {}, sessionId) => {
        p.sent.push({ method, params, sessionId });
        if (method === 'Browser.createBrowserContext') {
          const id = `bc-${p.contexts.size + 1}`;
          p.contexts.add(id);
          return { browserContextId: id };
        }
        if (method === 'Browser.newPage') {
          const sid = 'sess-colliding-1';
          const tid = 'tgt-colliding-1';
          queueMicrotask(() => {
            p.emit('message', 'Browser.attachedToTarget', { sessionId: sid, targetInfo: { targetId: tid } });
            p.emit('message', 'Page.frameAttached', { frameId: 'f-root' }, sid);
          });
          return { targetId: tid };
        }
        if (method === 'Page.setInitScripts') {
          for (const sc of params.scripts) {
            p.emit('message', 'Runtime.executionContextCreated', { executionContextId: `c-${sc.worldName}`, auxData: { frameId: 'f-root', name: sc.worldName } }, sessionId);
          }
          return {};
        }
        if (method === 'Page.navigate') {
          p.emit('message', 'Page.navigationCommitted', { frameId: 'f-root', url: params.url }, sessionId);
          p.emit('message', 'Page.eventFired', { frameId: 'f-root', name: 'DOMContentLoaded' }, sessionId);
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression ?? '');
          if (expr.includes('snapshot(')) {
            return {
              result: {
                value: {
                  url: `https://${tag}.test/`, title: `Page ${tag}`, scrollHeight: 800,
                  checkpoint: { documentId: `doc-${tag}`, revision: 1, x: 0, y: 0, w: 1120, h: 820 },
                  nodes: [{ id: 1, k: 'i', r: 'button', n: `marker:${tag}`, v: '', s: [], b: [10, 10, 120, 30], vp: true, o: 1 }],
                  texts: [], gone: [], renamed: [],
                },
              },
            };
          }
          if (expr.includes('quiet(')) return { result: { value: { quiet: true } } };
          return { result: { value: 0 } };
        }
        return {};
      };
      p.sendRaw = p.send;
      p.close = async () => { p.closed = true; };
      return p;
    };

    const procs = new Map();
    const hostA = new CamoufoxHost({
      dataDir: path.join(root, 'conn-a'),
      dataRoot: root,
      profilesRoot,
      persistentProfilesEnabled: true,
      executablePath: 'C:\\fake\\camoufox.exe',
      headless: true,
      enableRdp: false,
      onRevokeConnection: () => {},
      createProcess: ({ profileSlug }) => {
        const proc = makeCollidingProc(profileSlug || 'ephemeral');
        procs.set(profileSlug || 'ephemeral', proc);
        return proc;
      },
    });
    const caller = makeCaller('u-multi');

    const listed0 = await hostA.execute({ action: 'list_profiles' }, caller);
    assert.equal(listed0.supported, true);
    assert.deepEqual(listed0.profiles.map(p => p.profile), ['default', 'work', 'personal']);
    assert.ok(listed0.profiles.every(p => p.state === 'available' && p.existsOnDisk === false));
    assert.equal(existsSync(profilesRoot), false, 'list_profiles must not create profiles directory');

    const [w1, w2] = await Promise.all([
      hostA.execute({ action: 'create_session', profile: 'work', name: 'Work' }, caller),
      hostA.execute({ action: 'create_session', profile: 'work', name: 'Work' }, caller),
    ]);
    assert.equal(w1.sessionId, w2.sessionId);
    assert.equal(w1.profile, 'work');
    assert.equal(w1.persistent, true);
    assert.equal(w1.temporary, false);

    const [openDefault, openWork] = await Promise.all([
      hostA.execute({ action: 'open', url: 'https://default.test/' }, caller),
      hostA.execute({ action: 'open', url: 'https://work.test/', sessionId: w1.sessionId }, caller),
    ]);
    assert.match(openDefault.text, /Page default/);
    assert.match(openWork.text, /Page work/);
    assert.notEqual(openDefault.tabId, openWork.tabId);

    const tabs = (await hostA.execute({ action: 'list_tabs' }, caller)).tabs;
    assert.equal(tabs.find(t => t.tabId === openDefault.tabId).profile, 'default');
    assert.equal(tabs.find(t => t.tabId === openWork.tabId).profile, 'work');

    const hostB = new CamoufoxHost({
      dataDir: path.join(root, 'conn-b'),
      dataRoot: root,
      profilesRoot,
      persistentProfilesEnabled: true,
      executablePath: 'C:\\fake\\camoufox.exe',
      headless: true,
      enableRdp: false,
      onRevokeConnection: () => {},
      createProcess: ({ profileSlug }) => makeCollidingProc(`b-${profileSlug || 'eph'}`),
    });
    const listB = await hostB.execute({ action: 'list_profiles' }, caller);
    assert.equal(listB.profiles.find(p => p.profile === 'work').state, 'in-use-other');
    assert.equal(listB.profiles.find(p => p.profile === 'personal').state, 'available');
    await assert.rejects(
      hostB.execute({ action: 'create_session', profile: 'work' }, caller),
      err => err.code === 'PROFILE_IN_USE' && err.requestedInputDispatched === false,
    );

    const closedWork = await hostA.execute({ action: 'close_session', sessionId: w1.sessionId }, caller);
    assert.equal(closedWork.cleanupComplete, true);
    assert.equal(closedWork.storagePreserved, true);
    assert.equal(procs.get('work').closed, true);
    assert.equal(existsSync(path.join(profilesRoot, 'camoufox-work.lock')), false);
    assert.equal(existsSync(path.join(profilesRoot, 'camoufox-work')), true, 'on-disk persistent profile survives close_session');
    assert.equal(procs.get('default').closed, false, 'default runtime stays open');

    const reboundB = await hostB.execute({ action: 'create_session', profile: 'work' }, caller);
    assert.equal(reboundB.profile, 'work');
    assert.equal(reboundB.persistent, true);

    await hostB.close();
    await hostA.close();

    const staleLock = path.join(profilesRoot, 'camoufox-race.lock');
    writeFileSync(staleLock, JSON.stringify({ pid: 999999, token: 'dead-token', acquiredAt: 1 }), 'utf8');
    const [r1, r2] = await Promise.all([
      acquireProfileLock(profilesRoot, 'race', { connectionId: 'c1' }),
      acquireProfileLock(profilesRoot, 'race', { connectionId: 'c2' }),
    ]);
    const winners = [r1, r2].filter(r => r.ok);
    const losers = [r1, r2].filter(r => !r.ok);
    assert.equal(winners.length, 1, 'exactly one contender may reclaim a stale lock');
    assert.equal(losers.length, 1);
    assert.equal(losers[0].reason, 'busy');
    assert.equal(existsSync(staleLock), true, 'winner lock must still exist');
    assert.equal(await releaseProfileLock({ lockPath: staleLock, token: 'wrong-token' }), false);
    assert.equal(existsSync(staleLock), true);
    assert.equal(await releaseProfileLock(winners[0]), true);
    assert.equal(existsSync(staleLock), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CamoufoxHost persisted #nav-bar elevation toggle, pinned-standard ceiling, in-flight Revert race guard, and internal upload block', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wb-cfx-pref-'));
  try {
    let onFocusBeforeInsert = null;
    const makeProc = () => {
      const p = new EventEmitter();
      p.closed = false;
      p.rdpPort = 0;
      p.pid = 61001;
      p.inserted = [];
      p.start = async () => p;
      p.send = async (method, params = {}, sessionId) => {
        if (method === 'Browser.newPage') {
          const sid = 's-1', tid = 't-1';
          queueMicrotask(() => {
            p.emit('message', 'Browser.attachedToTarget', { sessionId: sid, targetInfo: { targetId: tid } });
            p.emit('message', 'Page.frameAttached', { frameId: 'f-root' }, sid);
          });
          return { targetId: tid };
        }
        if (method === 'Page.setInitScripts') {
          for (const sc of params.scripts) {
            p.emit('message', 'Runtime.executionContextCreated', { executionContextId: `c-${sc.worldName}`, auxData: { frameId: 'f-root', name: sc.worldName } }, sessionId);
          }
          return {};
        }
        if (method === 'Page.navigate') {
          p.emit('message', 'Page.navigationCommitted', { frameId: 'f-root', url: params.url }, sessionId);
          p.emit('message', 'Page.eventFired', { frameId: 'f-root', name: 'DOMContentLoaded' }, sessionId);
          return {};
        }
        if (method === 'Page.insertText') {
          p.inserted.push(params.text);
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression ?? '');
          if (expr.includes('snapshot(')) {
            return {
              result: {
                value: {
                  url: 'https://login.test/', title: 'Login', scrollHeight: 800,
                  checkpoint: { documentId: 'd1', revision: 1, x: 0, y: 0, w: 1120, h: 820 },
                  nodes: [
                    { id: 1, k: 'i', r: 'textbox', n: 'Password', v: '', s: [], b: [10, 10, 200, 30], vp: true, o: 1, x: 1 },
                    { id: 2, k: 'i', r: 'button', n: 'File', v: '', s: [], b: [10, 50, 100, 30], vp: true, o: 2 },
                  ],
                  texts: [], gone: [], renamed: [],
                },
              },
            };
          }
          if (expr.includes('inspectTarget(')) {
            const isFile = expr.includes('inspectTarget(2)');
            return {
              result: {
                value: {
                  described: isFile ? { role: 'button', name: 'File' } : { role: 'textbox', name: 'Password' },
                  view: { inView: true, proxied: false },
                  info: isFile
                    ? { connected: true, disabled: false, readOnly: false, tag: 'INPUT', type: 'file', multiple: false, editable: false, sensitive: false }
                    : { connected: true, disabled: false, readOnly: false, tag: 'INPUT', type: 'password', multiple: false, editable: false, sensitive: true },
                },
              },
            };
          }
          if (expr.includes('describe(')) {
            const isFile = expr.includes('describe(2)');
            return { result: { value: { described: isFile ? { role: 'button', name: 'File' } : { role: 'textbox', name: 'Password' } } } };
          }
          if (expr.includes('inView(')) return { result: { value: { view: { inView: true, proxied: false } } } };
          if (expr.includes('getBoundingClientRect') || expr.includes('targetPoint')) return { result: { value: { x: 40, y: 25 } } };
          if (expr.includes('armGuard')) return { result: { value: { armed: true } } };
          if (expr.includes('disarmGuard')) return { result: { value: { guard: { fired: true, inside: true } } } };
          if (expr.includes('quiet(')) return { result: { value: { quiet: true } } };
          if (expr.includes('resolve(')) return { result: { objectId: expr.includes('resolve(2)') ? 'obj-file' : 'obj-1' } };
          return { result: { value: 0 } };
        }
        if (method === 'Runtime.callFunction') {
          const fn = String(params.functionDeclaration ?? '');
          if (fn.includes('sensitive(this)')) {
            const isFile = params.args?.[0]?.objectId === 'obj-file';
            return {
              result: {
                value: isFile
                  ? { connected: true, disabled: false, readOnly: false, tag: 'INPUT', type: 'file', multiple: false, editable: false, sensitive: false }
                  : { connected: true, disabled: false, readOnly: false, tag: 'INPUT', type: 'password', multiple: false, editable: false, sensitive: true },
              },
            };
          }
          if (fn.includes('activeElement')) {
            if (onFocusBeforeInsert) { const cb = onFocusBeforeInsert; onFocusBeforeInsert = null; cb(); }
            return { result: { value: true } };
          }
          return { result: { value: null } };
        }
        return {};
      };
      p.sendRaw = p.send;
      p.close = async () => { p.closed = true; };
      return p;
    };

    const proc = makeProc();
    const host = new CamoufoxHost({
      dataDir: path.join(root, 'connections', 'c1'),
      dataRoot: root,
      profilesRoot: path.join(root, 'profiles'),
      persistentProfilesEnabled: true,
      executablePath: 'C:\\fake\\camoufox.exe',
      headless: true,
      enableRdp: false,
      automationMode: 'standard',
      automationModeSource: 'default',
      automationModePinned: false,
      createProcess: () => proc,
      onRevokeConnection: () => {},
    });
    const caller = makeCaller('u-pref');
    const st0 = await host.execute({ action: 'status' }, caller);
    assert.equal(st0.automationMode, 'standard');
    assert.equal(st0.capabilities.automation.canElevate, true);

    const okElev = await host.triggerControlBarAction('set-automation-mode', null, 'elevated');
    assert.equal(okElev, true);
    assert.equal((await host.execute({ action: 'status' }, caller)).automationMode, 'elevated');
    assert.equal((await loadUserPreferences(root)).automationMode, 'elevated');

    const opened = await host.execute({ action: 'open', url: 'https://login.test/' }, caller);
    let revertDone = null;
    onFocusBeforeInsert = () => { revertDone = host.triggerControlBarAction('revert-standard'); };
    await assert.rejects(
      host.execute({ action: 'type', tabId: opened.tabId, ref: 'e1', text: 'MIDFLIGHT_SECRET' }, caller),
      err => err.code === 'SENSITIVE_INPUT_REFUSED' && err.requestedInputDispatched === false,
    );
    assert.deepEqual(proc.inserted, [], 'zero characters may reach Page.insertText after mid-flight Revert');
    assert.equal((await host.execute({ action: 'status' }, caller)).automationMode, 'standard');
    assert.equal((await host.execute({ action: 'status' }, caller)).capabilities.automation.canElevate, false, 'one-way emergency Revert stays latched on this connection');
    assert.equal(await host.triggerControlBarAction('set-automation-mode', null, 'elevated'), false);
    assert.equal(await revertDone, true);
    assert.equal((await loadUserPreferences(root)).automationMode, 'standard');

    await assert.rejects(
      host.execute({ action: 'upload', tabId: opened.tabId, ref: 'e2', files: [path.join(root, 'user-preferences.json')] }, caller),
      err => err.code === 'INVALID_UPLOAD_FILE' && err.requestedInputDispatched === false,
    );
    await host.close();

    const pinned = new CamoufoxHost({
      dataDir: path.join(root, 'connections', 'c2'),
      dataRoot: root,
      executablePath: 'C:\\fake\\camoufox.exe',
      headless: true,
      enableRdp: false,
      automationMode: 'standard',
      automationModeSource: 'env',
      automationModePinned: true,
      createProcess: () => makeProc(),
      onRevokeConnection: () => {},
    });
    assert.equal((await pinned.execute({ action: 'status' }, caller)).capabilities.automation.canElevate, false);
    assert.equal(await pinned.triggerControlBarAction('set-automation-mode', null, 'elevated'), false);
    await pinned.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeSolidPng(width, height, rgba, mutate = null) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 4;
      const col = mutate?.(x, y) ?? rgba;
      raw[p] = col[0]; raw[p + 1] = col[1]; raw[p + 2] = col[2]; raw[p + 3] = col[3];
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('Camoufox latency optimizations: in-view click skips resolveObject/disposeObject, scopes pointerdown disarm, matches iframes in parallel, and verifies clipped 32x32 PNG tiles', async () => {
  const basePng = makeSolidPng(100, 100, [10, 20, 30, 255], (x, y) => (x === 45 && y === 45 ? [200, 100, 50, 255] : null));
  const okClip = makeSolidPng(32, 32, [10, 20, 30, 255], (x, y) => (x === 15 && y === 15 ? [200, 100, 50, 255] : null));
  const mutatedClip = makeSolidPng(32, 32, [10, 20, 30, 255], (x, y) => (x === 15 && y === 15 ? [201, 100, 50, 255] : null));
  assert.equal(pngClipMatchesTile(basePng, okClip, 100, 100, 30, 30, 32, 32), true);
  assert.equal(pngClipMatchesTile(basePng, mutatedClip, 100, 100, 30, 30, 32, 32), false);

  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wb-cfx-opt-unit-'));
  try {
    const sent = [];
    let inflightDescribe = 0;
    let maxConcurrentDescribe = 0;
    const proc = new EventEmitter();
    proc.closed = false;
    proc.rdpPort = 0;
    proc.start = async () => proc;
    proc.send = async (method, params = {}, sessionId) => {
      sent.push({ method, params, sessionId });
      if (method === 'Browser.newPage') {
        queueMicrotask(() => {
          proc.emit('message', 'Browser.attachedToTarget', { sessionId: 's-opt', targetInfo: { targetId: 't-opt' } });
          proc.emit('message', 'Page.frameAttached', { frameId: 'f-root' }, 's-opt');
          proc.emit('message', 'Page.frameAttached', { frameId: 'f-child-1', parentFrameId: 'f-root' }, 's-opt');
          proc.emit('message', 'Page.frameAttached', { frameId: 'f-child-2', parentFrameId: 'f-root' }, 's-opt');
        });
        return { targetId: 't-opt' };
      }
      if (method === 'Page.setInitScripts') {
        for (const fid of ['f-root', 'f-child-1', 'f-child-2']) {
          for (const sc of params.scripts) {
            proc.emit('message', 'Runtime.executionContextCreated', {
              executionContextId: `c-${fid}-${sc.worldName}`, auxData: { frameId: fid, name: sc.worldName },
            }, sessionId);
          }
        }
        return {};
      }
      if (method === 'Page.navigate') {
        proc.emit('message', 'Page.navigationCommitted', { frameId: 'f-root', url: params.url }, sessionId);
        proc.emit('message', 'Page.eventFired', { frameId: 'f-root', name: 'DOMContentLoaded' }, sessionId);
        return {};
      }
      if (method === 'Page.describeNode') {
        inflightDescribe++;
        maxConcurrentDescribe = Math.max(maxConcurrentDescribe, inflightDescribe);
        await new Promise(r => setTimeout(r, 10));
        inflightDescribe--;
        return { contentFrameId: params.objectId === 'obj-f1' ? 'f-child-1' : 'f-child-2' };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        const isRoot = String(params.executionContextId ?? '').includes('f-root');
        if (expr.includes('snapshot(')) {
          return {
            result: {
              value: isRoot
                ? {
                  url: 'https://opt.test/', title: 'Opt', scrollHeight: 800,
                  checkpoint: { documentId: 'doc-r', revision: 1, x: 0, y: 0, w: 1120, h: 820 },
                  nodes: [
                    { id: 1, k: 'i', r: 'button', n: 'Fast', v: '', s: [], b: [10, 10, 80, 30], vp: true, o: 1 },
                    { id: 2, k: 'f', r: 'iframe', n: 'One', v: '', s: [], b: [10, 50, 80, 30], vp: true, o: 2 },
                    { id: 3, k: 'f', r: 'iframe', n: 'Two', v: '', s: [], b: [10, 90, 80, 30], vp: true, o: 3 },
                  ],
                  texts: [], gone: [], renamed: [],
                }
                : {
                  url: 'https://opt.test/child', title: 'Child', scrollHeight: 100,
                  checkpoint: { documentId: `doc-${params.executionContextId}`, revision: 1, x: 0, y: 0, w: 80, h: 30 },
                  nodes: [], texts: [], gone: [], renamed: [],
                },
            },
          };
        }
        if (expr.includes('resolve(2)')) return { result: { objectId: 'obj-f1' } };
        if (expr.includes('resolve(3)')) return { result: { objectId: 'obj-f2' } };
        if (expr.includes('inspectTarget(1)')) {
          return {
            result: {
              value: {
                described: { role: 'button', name: 'Fast' },
                view: { inView: true, proxied: false },
                info: { connected: true, disabled: false, readOnly: false, tag: 'BUTTON', type: 'button', multiple: false, editable: false, sensitive: false },
              },
            },
          };
        }
        if (expr.includes('getBoundingClientRect') || expr.includes('targetPoint')) return { result: { value: { x: 40, y: 25 } } };
        if (expr.includes('armGuard')) return { result: { value: { armed: true } } };
        if (expr.includes('disarmGuard')) return { result: { value: { guard: { fired: true, inside: true } } } };
        if (expr.includes('quiet(')) return { result: { value: { quiet: true } } };
        return { result: { value: 0 } };
      }
      return {};
    };
    proc.sendRaw = proc.send;
    proc.close = async () => { proc.closed = true; };

    const host = new CamoufoxHost({
      dataDir, executablePath: 'C:\\fake\\camoufox.exe', headless: true, enableRdp: false,
      createProcess: () => proc, onRevokeConnection: () => {},
    });
    const caller = makeCaller('u-opt');
    const opened = await host.execute({ action: 'open', url: 'https://opt.test/' }, caller);
    assert.equal(maxConcurrentDescribe, 2, 'iframe owners in a parent frame must resolve in parallel');

    sent.length = 0;
    const clicked = await host.execute({ action: 'click', tabId: opened.tabId, ref: 'e1' }, caller);
    assert.equal(clicked.disposition, 'executed');
    const clickPhase = sent.slice(0, sent.findIndex(s => s.method === 'Runtime.evaluate' && String(s.params.expression).includes('snapshot(')));
    assert.equal(clickPhase.some(s => String(s.params?.expression ?? '').includes('resolve(1)')), false, 'in-view click skips resolveObject');
    assert.equal(clickPhase.some(s => String(s.params?.expression ?? '').includes('inView(1)')), false, 'in-view click uses combined inspectTarget');
    assert.equal(clickPhase.filter(s => String(s.params?.expression ?? '').includes('disarmGuard')).length, 1, 'pointerdown click disarms target frame only');

    await host.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('createCamoufoxRunnerSandboxFactory pre-warms at most one unused spare, leases exclusively, isolates concurrent runs, enforces exact bootstrap URL, and expires idle spares', async () => {
  const created = [];
  const makeRunnerProc = () => {
    const id = created.length + 1;
    const p = new EventEmitter();
    p.id = id;
    p.closed = false;
    p.forceClosed = false;
    p.bindings = [];
    p.evals = [];
    p.start = async () => p;
    p.send = async (method, params = {}, sessionId) => {
      if (method === 'Browser.createBrowserContext') return { browserContextId: `bc-${id}` };
      if (method === 'Browser.newPage') {
        queueMicrotask(() => {
          p.emit('message', 'Browser.attachedToTarget', { sessionId: `s-${id}`, targetInfo: { browserContextId: `bc-${id}` } });
          p.emit('message', 'Page.frameAttached', { frameId: `f-${id}` }, `s-${id}`);
        });
        return { targetId: `t-${id}` };
      }
      if (method === 'Page.navigate') {
        queueMicrotask(() => {
          p.emit('message', 'Page.navigationCommitted', { frameId: `f-${id}`, url: params.url }, sessionId);
          p.emit('message', 'Runtime.executionContextCreated', { executionContextId: `c-${id}`, auxData: { frameId: `f-${id}`, name: '' } }, sessionId);
          p.emit('message', 'Page.eventFired', { frameId: `f-${id}`, name: 'load' }, sessionId);
        });
        return {};
      }
      if (method === 'Page.addBinding') { p.bindings.push(params.name); return {}; }
      if (method === 'Runtime.evaluate') { p.evals.push(params.expression); return { result: { value: { status: 'ok', procId: id } } }; }
      return {};
    };
    p.sendRaw = p.send;
    p.close = async (opts = {}) => { p.closed = true; if (opts.force) p.forceClosed = true; return { exited: true }; };
    created.push(p);
    return p;
  };

  const factory = createCamoufoxRunnerSandboxFactory({
    executablePath: 'C:\\fake\\camoufox.exe',
    createProcess: makeRunnerProc,
    enableWarmSpare: true,
    spareIdleMs: 120,
  });

  assert.equal(created.length, 0);
  assert.equal(factory.hasWarmSpare(), false);

  const run1 = await factory({ onOp: async () => ({ ok: true }) });
  assert.equal(created[0].bindings.length, 1, 'leased proc gets fresh per-run binding');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(created.length, 2, 'one unused spare is pre-warmed in background');
  assert.equal(created[1].bindings.length, 0, 'unused spare holds no binding, nonce, or caller state');
  assert.equal(factory.hasWarmSpare(), true);

  const run2 = await factory({ onOp: async () => ({ ok: true }) });
  run1.destroy();
  assert.equal(created[0].forceClosed, true, 'destroyed run force-kills its own process tree');
  assert.equal(created[1].closed, false, 'concurrent run2 process stays completely untouched');

  const res2 = await run2.evaluate('1+1');
  assert.equal(res2.procId, 2);

  await new Promise(r => setTimeout(r, 30));
  assert.equal(created.length, 3);
  const opsAfterSpoof = [];
  const run3 = await factory({ onOp: async op => { opsAfterSpoof.push(op); return { ok: true }; } });
  const realNonce = created[2].evals[0]?.match(/nonce: "([^"]+)"/)?.[1];
  assert.ok(realNonce && realNonce.length >= 32);
  assert.equal((await run3.evaluate('2+2')).procId, 3);
  created[2].emit('message', 'Page.navigationCommitted', { frameId: 'f-3', url: 'data:text/html,<h1>spoof</h1>' }, 's-3');
  created[2].emit('message', 'Page.bindingCalled', { name: '__wbRunnerOp', payload: JSON.stringify({ id: 1, nonce: realNonce, op: 'tabs' }) }, 's-3');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(opsAfterSpoof.length, 0, 'spoofed data: URL must never reach onOp even with the real nonce');

  run2.destroy();
  run3.destroy();
  assert.equal(created[1].forceClosed, true);
  assert.equal(created[2].forceClosed, true);

  await new Promise(r => setTimeout(r, 200));
  assert.equal(factory.hasWarmSpare(), false, 'idle unused spare shuts down automatically after TTL');
  assert.ok(created.every(p => p.closed), 'all spawned runner processes are cleanly terminated');

  await factory.close();
  assert.ok(CAMOUFOX_BOOTSTRAP_URL.startsWith('data:text/html;charset=utf-8,'));
});

test('CamoufoxHost reclaims idle non-default persistent profiles into dormant state while retaining .lock, wakes transparently on open/grant, prevents cross-caller bind races, and requires exact token + affirmative exit on release', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wb-cfx-idle-'));
  try {
    const profilesRoot = path.join(root, 'profiles');
    const spawned = [];
    let failExitForSlug = null;

    const makeIdleProc = slug => {
      const idx = spawned.length + 1;
      const p = new EventEmitter();
      p.idx = idx;
      p.slug = slug;
      p.closed = false;
      p.exited = false;
      p.rdpPort = 0;
      p.pid = 70000 + idx;
      p.grants = [];
      p.start = async () => {
        await new Promise(r => setTimeout(r, 15));
        return p;
      };
      p.send = async (method, params = {}, sessionId) => {
        if (method === 'Browser.grantPermissions') { p.grants.push(params); return {}; }
        if (method === 'Browser.newPage') {
          const sid = `s-${idx}-${Math.random().toString(36).slice(2, 6)}`;
          const tid = `t-${idx}-${Math.random().toString(36).slice(2, 6)}`;
          queueMicrotask(() => {
            p.emit('message', 'Browser.attachedToTarget', { sessionId: sid, targetInfo: { targetId: tid } });
            p.emit('message', 'Page.frameAttached', { frameId: 'f-root' }, sid);
          });
          return { targetId: tid };
        }
        if (method === 'Page.setInitScripts') {
          for (const sc of params.scripts) {
            p.emit('message', 'Runtime.executionContextCreated', { executionContextId: `c-${sc.worldName}`, auxData: { frameId: 'f-root', name: sc.worldName } }, sessionId);
          }
          return {};
        }
        if (method === 'Page.navigate') {
          p.emit('message', 'Page.navigationCommitted', { frameId: 'f-root', url: params.url }, sessionId);
          p.emit('message', 'Page.eventFired', { frameId: 'f-root', name: 'DOMContentLoaded' }, sessionId);
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression ?? '');
          if (expr.includes('snapshot(')) {
            return {
              result: {
                value: {
                  url: `https://${slug}.test/`, title: `Title ${slug} #${idx}`, scrollHeight: 800,
                  checkpoint: { documentId: `doc-${idx}`, revision: 1, x: 0, y: 0, w: 1120, h: 820 },
                  nodes: [], texts: [], gone: [], renamed: [],
                },
              },
            };
          }
          if (expr.includes('quiet(')) return { result: { value: { quiet: true } } };
          return { result: { value: 0 } };
        }
        return {};
      };
      p.sendRaw = p.send;
      p.close = async () => {
        p.closed = true;
        if (failExitForSlug === slug) {
          p.exited = false;
          return { exited: false };
        }
        p.exited = true;
        return { exited: true };
      };
      spawned.push(p);
      return p;
    };

    const host = new CamoufoxHost({
      dataDir: path.join(root, 'conn-a'),
      dataRoot: root,
      profilesRoot,
      persistentProfilesEnabled: true,
      idleProfileTimeoutMs: 70,
      executablePath: 'C:\\fake\\camoufox.exe',
      headless: true,
      enableRdp: false,
      onRevokeConnection: () => {},
      createProcess: ({ profileSlug }) => makeIdleProc(profileSlug || 'ephemeral'),
    });
    const callerA = makeCaller('caller-a');
    const callerB = makeCaller('caller-b');

    const defOpen = await host.execute({ action: 'open', url: 'https://default.test/' }, callerA);
    await host.execute({ action: 'close_tab', tabId: defOpen.tabId }, callerA);

    const work = await host.execute({ action: 'create_session', profile: 'work', name: 'Work' }, callerA);
    const workTab = await host.execute({ action: 'open', url: 'https://work.test/', sessionId: work.sessionId }, callerA);
    await new Promise(r => setTimeout(r, 120));
    const workProc1 = spawned.find(p => p.slug === 'work');
    assert.equal(workProc1.closed, false, 'profile with open tab must NOT retire');
    const defProc = spawned.find(p => p.slug === 'default');
    assert.equal(defProc.closed, false, 'default profile is excluded from idle reclamation');

    await host.execute({ action: 'close_tab', tabId: workTab.tabId }, callerA);
    await new Promise(r => setTimeout(r, 150));
    assert.equal(workProc1.closed, true, 'idle zero-tab named profile process is reclaimed');
    const workLock = path.join(profilesRoot, 'camoufox-work.lock');
    assert.equal(existsSync(workLock), true, 'dormant session retains its exclusive .lock on disk');

    const sessDormant = (await host.execute({ action: 'list_sessions' }, callerA)).sessions.find(s => s.sessionId === work.sessionId);
    assert.equal(sessDormant.state, 'open');
    assert.equal(sessDormant.runtimeState, 'dormant');
    const profDormant = (await host.execute({ action: 'list_profiles' }, callerA)).profiles.find(p => p.profile === 'work');
    assert.equal(profDormant.state, 'in-use-here');
    assert.equal(profDormant.runtimeState, 'dormant');

    const countBeforeRebind = spawned.length;
    const rebind = await host.execute({ action: 'create_session', profile: 'work' }, callerA);
    assert.equal(rebind.sessionId, work.sessionId);
    assert.equal(rebind.runtimeState, 'dormant');
    assert.equal(spawned.length, countBeforeRebind, 're-binding dormant own profile does not spawn Firefox');

    const wokenTab = await host.execute({ action: 'open', url: 'https://work.test/woken', sessionId: work.sessionId }, callerA);
    assert.equal(wokenTab.sessionId, work.sessionId);
    assert.equal(spawned.length, countBeforeRebind + 1);
    const workProc2 = spawned.at(-1);
    assert.equal(workProc2.slug, 'work');
    assert.equal(workProc2.closed, false);

    await host.execute({ action: 'close_tab', tabId: wokenTab.tabId }, callerA);
    await new Promise(r => setTimeout(r, 150));
    assert.equal(workProc2.closed, true);
    const countBeforeDormantClose = spawned.length;
    const closedDormant = await host.execute({ action: 'close_session', sessionId: work.sessionId }, callerA);
    assert.equal(closedDormant.cleanupComplete, true);
    assert.equal(closedDormant.storagePreserved, true);
    assert.equal(spawned.length, countBeforeDormantClose, 'closing dormant profile never spawns Firefox');
    assert.equal(existsSync(workLock), false, 'closing dormant profile releases its .lock');

    const [rA, rB] = await Promise.allSettled([
      host.execute({ action: 'create_session', profile: 'shared-race' }, callerA),
      host.execute({ action: 'create_session', profile: 'shared-race' }, callerB),
    ]);
    const fulfilled = [rA, rB].filter(r => r.status === 'fulfilled');
    const rejected = [rA, rB].filter(r => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'exactly one caller wins concurrent cross-caller bind');
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, 'PROFILE_IN_USE');

    const noTokenLock = path.join(profilesRoot, 'camoufox-notoken.lock');
    writeFileSync(noTokenLock, JSON.stringify({ pid: process.pid }), 'utf8');
    assert.equal(await releaseProfileLock({ lockPath: noTokenLock, token: 'expected-token' }), false, 'missing token in lock file must refuse unlink');
    assert.equal(existsSync(noTokenLock), true);

    failExitForSlug = 'stuck-exit';
    const stuck = await host.execute({ action: 'create_session', profile: 'stuck-exit' }, callerA);
    const stuckClose = await host.execute({ action: 'close_session', sessionId: stuck.sessionId }, callerA);
    assert.equal(stuckClose.cleanupComplete, false);
    assert.equal(stuckClose.code, 'SESSION_CLEANUP_FAILED');
    assert.equal(existsSync(path.join(profilesRoot, 'camoufox-stuck-exit.lock')), true, 'lock must remain held when process exit is unconfirmed');

    failExitForSlug = null;
    await host.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Camoufox #nav-bar uses Disconnect/연결 종료 with × window-close guidance, and AC18 respawns default runtime after last-window exit', async () => {
  const ko = toolbarLabels('ko-KR');
  assert.equal(ko.revoke, '연결 종료');
  assert.equal(ko.cancel, '취소');
  assert.match(ko.revokeTitle, /모든 브라우저 창/);
  assert.match(ko.revokeTitle, /×/);
  assert.match(ko.revokeConfirmMessage, /연결을 종료/);
  assert.match(ko.revokeConfirmDetail, /×/);
  const en = toolbarLabels('en-US');
  assert.equal(en.revoke, 'Disconnect');
  assert.equal(en.cancel, 'Cancel');
  assert.match(en.revokeTitle, /every browser window/);
  assert.match(en.revokeTitle, /×/);
  assert.match(en.revokeConfirmMessage, /Disconnect/);
  assert.match(en.revokeConfirmDetail, /×/);

  const root = mkdtempSync(path.join(os.tmpdir(), 'wb-cfx-ac18-'));
  try {
    const profilesRoot = path.join(root, 'profiles');
    const spawned = [];
    const makeProc = () => {
      const idx = spawned.length + 1;
      const p = new EventEmitter();
      p.idx = idx;
      p.closed = false;
      p.exited = false;
      p.rdpPort = 0;
      p.pid = 75000 + idx;
      p.start = async () => p;
      p.send = async (method, params = {}, sessionId) => {
        if (method === 'Browser.newPage') {
          const sid = `s-${idx}`;
          const tid = `t-${idx}`;
          queueMicrotask(() => {
            p.emit('message', 'Browser.attachedToTarget', { sessionId: sid, targetInfo: { targetId: tid } });
            p.emit('message', 'Page.frameAttached', { frameId: 'f-root' }, sid);
          });
          return { targetId: tid };
        }
        if (method === 'Page.setInitScripts') {
          for (const sc of params.scripts) {
            p.emit('message', 'Runtime.executionContextCreated', { executionContextId: `c-${sc.worldName}`, auxData: { frameId: 'f-root', name: sc.worldName } }, sessionId);
          }
          return {};
        }
        if (method === 'Page.navigate') {
          p.emit('message', 'Page.navigationCommitted', { frameId: 'f-root', url: params.url }, sessionId);
          p.emit('message', 'Page.eventFired', { frameId: 'f-root', name: 'DOMContentLoaded' }, sessionId);
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression ?? '');
          if (expr.includes('snapshot(')) {
            return {
              result: {
                value: {
                  url: `https://ac18.test/${idx}`, title: `AC18 #${idx}`, scrollHeight: 600,
                  checkpoint: { documentId: `doc-${idx}`, revision: 1, x: 0, y: 0, w: 1120, h: 820 },
                  nodes: [], texts: [], gone: [], renamed: [],
                },
              },
            };
          }
          if (expr.includes('quiet(')) return { result: { value: { quiet: true } } };
          return { result: { value: 0 } };
        }
        return {};
      };
      p.sendRaw = p.send;
      p.start = async () => {};
      p.close = async () => { p.closed = true; p.exited = true; return { exited: true }; };
      spawned.push(p);
      return p;
    };

    const host = new CamoufoxHost({
      dataDir: path.join(root, 'conn-ac18'),
      dataRoot: root,
      profilesRoot,
      persistentProfilesEnabled: true,
      executablePath: 'C:\\fake\\camoufox.exe',
      headless: true,
      enableRdp: false,
      onRevokeConnection: () => {},
      createProcess: () => makeProc(),
    });
    const caller = makeCaller('caller-ac18');
    assert.equal(host.status().capabilities.delegation.engine, 'camoufox');

    const first = await host.execute({ action: 'open', url: 'https://ac18.test/1' }, caller);
    assert.equal(spawned.length, 1);
    const lockPath = path.join(profilesRoot, 'camoufox-default.lock');
    assert.equal(existsSync(lockPath), true);

    spawned[0].emit('message', 'Browser.detachedFromTarget', { sessionId: 's-1', targetId: 't-1' });
    const exitConfirmed = Promise.withResolvers();
    const closing = Promise.withResolvers();
    spawned[0].close = async () => {
      closing.resolve();
      await exitConfirmed.promise;
      spawned[0].exited = true;
      return { exited: true };
    };
    spawned[0].closed = true;
    spawned[0].emit('close');
    const reopen = host.execute({ action: 'open', url: 'https://ac18.test/2' }, caller);
    await closing.promise;
    assert.equal(existsSync(lockPath), true, 'a closed Juggler pipe does not prove browser process exit');
    assert.equal(spawned.length, 1);
    exitConfirmed.resolve();
    const second = await reopen;
    assert.equal(second.disposition, 'executed');
    assert.notEqual(second.tabId, first.tabId);
    assert.equal(spawned.length, 2, 'fresh Camoufox process launched on same channel after last-window ×');
    assert.equal(existsSync(lockPath), true, 'fresh default process reacquired persistent lock');

    const shown = await host.execute({ action: 'show', tabId: second.tabId }, caller);
    assert.match(shown.text, /taskbar highlighted without taking focus/);
    await host.execute({ action: 'handoff', tabId: second.tabId }, caller);
    const shownPrivate = await host.execute({ action: 'show', tabId: second.tabId }, caller);
    assert.doesNotMatch(shownPrivate.text, /AC18 #2/);

    spawned[1].closed = true;
    spawned[1].exited = true;
    spawned[1].emit('close');
    const tabsAfterCrash = (await host.execute({ action: 'list_tabs' }, caller)).tabs;
    assert.deepEqual(tabsAfterCrash, []);
    await assert.rejects(host.execute({ action: 'open', url: 'https://ac18.test/3' }, caller), { code: 'AUTOMATION_PAUSED' });
    assert.equal(spawned.length, 2, 'a lost runtime under handoff cannot be restarted by open');

    await host.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CamoufoxFrameDriver settles keydown credits and expires value credits after acknowledgement', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const trusted = [];
  let failOnKey = null;
  const sent = [];
  const insertAcknowledgement = Promise.withResolvers();
  const proc = {
    sendRaw: async (method, params) => {
      sent.push({ method, params });
      if (failOnKey && method === 'Page.dispatchKeyEvent' && params.key === failOnKey) {
        throw new Error(`simulated ${failOnKey} failure`);
      }
      if (method === 'Page.insertText') return insertAcknowledgement.promise;
      return {};
    },
  };
  const driver = new CamoufoxFrameDriver({
    page: {
      id: 't1', connected: true, closed: false, dialog: null,
      presentation: { mode: 'automation' },
      onTrustedInput: kind => trusted.push(kind),
    },
    process: proc,
    sessionId: 's1',
  });
  const reportTrusted = payload => driver.onMessage('Page.bindingCalled', { name: INPUT_BINDING, payload });

  await driver.dispatchSelectAllDelete();
  assert.ok(driver.inputCredits.every(c => Number.isFinite(c.until)), 'every credit must settle to a finite deadline');
  for (let i = 0; i < 3; i++) {
    reportTrusted('keydown');
  }
  assert.deepEqual(trusted, [], 'the 3 agent keydowns are covered by credits');
  reportTrusted('keydown');
  assert.deepEqual(trusted, ['keydown'], 'an extra trusted keydown reaches the fail-closed handler');

  driver.inputCredits.length = 0;
  trusted.length = 0;
  failOnKey = 'Backspace';
  await assert.rejects(() => driver.dispatchSelectAllDelete(), /simulated Backspace failure/);
  assert.ok(driver.inputCredits.every(c => Number.isFinite(c.until)), 'aborted sequence still settles every granted credit');

  driver.inputCredits.length = 0;
  sent.length = 0;
  const inserting = driver.dispatchInsertText('example');
  assert.equal(sent.length, 1, 'the input was sent before acknowledgement');
  now += INPUT_CREDIT_MS * 4;
  reportTrusted('value');
  assert.deepEqual(trusted, [], 'the value change is credited during a delayed acknowledgement');

  insertAcknowledgement.resolve({});
  await inserting;
  now += INPUT_CREDIT_MS;
  reportTrusted('value');
  assert.deepEqual(trusted, [], 'the acknowledgement cutoff is inclusive');

  now++;
  reportTrusted('value');
  assert.deepEqual(trusted, ['value'], 'a trusted value change after expiry reaches the fail-closed handler');
  assert.deepEqual(sent, [{ method: 'Page.insertText', params: { text: 'example' } }], 'the input is sent exactly once');
});

test('CamoufoxHost cleans up finished downloads and detached target buffers so named profiles retire cleanly', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wb-cfx-cleanup-'));
  const profilesRoot = path.join(root, 'profiles');
  const spawned = [];
  try {
    const makeProc = () => {
      const p = new EventEmitter();
      p.closed = false;
      p.exited = false;
      let tabIdx = 0;
      p.send = async (method, params = {}, sessionId = undefined) => {
        if (method === 'Browser.newPage') {
          const i = ++tabIdx;
          const sid = `s-${i}`, tid = `t-${i}`;
          queueMicrotask(() => {
            p.emit('message', 'Browser.attachedToTarget', { sessionId: sid, targetInfo: { targetId: tid } });
            p.emit('message', 'Page.frameAttached', { frameId: 'f-root' }, sid);
          });
          return { targetId: tid };
        }
        if (method === 'Page.setInitScripts') {
          for (const sc of params.scripts) {
            p.emit('message', 'Runtime.executionContextCreated', { executionContextId: `c-${sc.worldName}`, auxData: { frameId: 'f-root', name: sc.worldName } }, sessionId);
          }
          return {};
        }
        if (method === 'Page.navigate') {
          p.emit('message', 'Page.navigationCommitted', { frameId: 'f-root', url: params.url }, sessionId);
          p.emit('message', 'Page.eventFired', { frameId: 'f-root', name: 'DOMContentLoaded' }, sessionId);
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression ?? '');
          if (expr.includes('snapshot(')) {
            return {
              result: {
                value: {
                  url: 'https://cleanup.test/', title: 'Cleanup', scrollHeight: 400,
                  checkpoint: { documentId: 'doc-1', revision: 1, x: 0, y: 0, w: 1120, h: 820 },
                  nodes: [], texts: [], gone: [], renamed: [],
                },
              },
            };
          }
          return { result: { value: 0 } };
        }
        return {};
      };
      p.sendRaw = p.send;
      p.start = async () => {};
      p.close = async () => { p.closed = true; p.exited = true; return { exited: true }; };
      spawned.push(p);
      return p;
    };

    const host = new CamoufoxHost({
      dataDir: path.join(root, 'conn-cleanup'),
      dataRoot: root,
      profilesRoot,
      persistentProfilesEnabled: true,
      executablePath: 'C:\\fake\\camoufox.exe',
      headless: true,
      enableRdp: false,
      idleProfileTimeoutMs: 40,
      onRevokeConnection: () => {},
      createProcess: () => makeProc(),
    });
    const caller = makeCaller('caller-cleanup');
    const created = await host.execute({ action: 'create_session', profile: 'work' }, caller);
    const opened = await host.execute({ action: 'open', sessionId: created.sessionId, url: 'https://cleanup.test/' }, caller);
    const workProc = spawned[0];

    workProc.emit('message', 'Browser.downloadCreated', { uuid: 'dl-1', pageTargetId: 't-1', url: 'https://cleanup.test/a.txt', suggestedFileName: 'a.txt' });
    workProc.emit('message', 'Browser.downloadFinished', { uuid: 'dl-1', canceled: false });
    const dls = await host.execute({ action: 'downloads', tabId: opened.tabId }, caller);
    assert.equal(dls.items.length, 1);
    assert.equal(dls.items[0].state, 'completed');

    workProc.emit('message', 'Browser.attachedToTarget', { sessionId: 'orphan-s', targetInfo: { targetId: 'orphan-t' } });
    workProc.emit('message', 'Page.frameAttached', { frameId: 'orphan-f' }, 'orphan-s');
    workProc.emit('message', 'Browser.detachedFromTarget', { sessionId: 'orphan-s', targetId: 'orphan-t' });

    await host.execute({ action: 'close_tab', tabId: opened.tabId }, caller);
    let dormant = false;
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 20));
      const info = (await host.execute({ action: 'list_sessions' }, caller)).sessions.find(s => s.sessionId === created.sessionId);
      if (info?.runtimeState === 'dormant') { dormant = true; break; }
    }
    assert.equal(dormant, true, 'named profile retires to dormant once downloads finish and detached targets clear');
    await host.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CamoufoxHost enforces C7 role/name ref drift on read and inspect and keeps closed-tab STALE_REF diagnosis', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wb-cfx-c7-'));
  try {
    let describedName = 'Original';
    let describedRole = 'button';
    let tabIdx = 0;
    const makeProc = () => {
      const p = new EventEmitter();
      p.closed = false;
      p.exited = false;
      p.send = async (method, params = {}, sessionId = undefined) => {
        if (method === 'Browser.newPage') {
          const i = ++tabIdx;
          const sid = `s-${i}`, tid = `t-${i}`;
          queueMicrotask(() => {
            p.emit('message', 'Browser.attachedToTarget', { sessionId: sid, targetInfo: { targetId: tid } });
            p.emit('message', 'Page.frameAttached', { frameId: 'f-root' }, sid);
          });
          return { targetId: tid };
        }
        if (method === 'Page.setInitScripts') {
          for (const sc of params.scripts) {
            p.emit('message', 'Runtime.executionContextCreated', { executionContextId: `c-${sc.worldName}`, auxData: { frameId: 'f-root', name: sc.worldName } }, sessionId);
          }
          return {};
        }
        if (method === 'Page.navigate') {
          p.emit('message', 'Page.navigationCommitted', { frameId: 'f-root', url: params.url }, sessionId);
          p.emit('message', 'Page.eventFired', { frameId: 'f-root', name: 'DOMContentLoaded' }, sessionId);
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression ?? '');
          if (expr.includes('snapshot(')) {
            return {
              result: {
                value: {
                  url: 'https://c7.test/', title: 'C7', scrollHeight: 400,
                  checkpoint: { documentId: 'doc-1', revision: 1, x: 0, y: 0, w: 1120, h: 820 },
                  nodes: [{ id: 1, p: 0, k: 'i', r: describedRole, n: describedName, b: [10, 10, 80, 24], vp: true, o: 0 }],
                  texts: [], gone: [], renamed: [],
                },
              },
            };
          }
          if (expr.includes('describe(')) {
            return { result: { value: { described: { role: describedRole, name: describedName } } } };
          }
          return { result: { value: 0 } };
        }
        return {};
      };
      p.sendRaw = p.send;
      p.start = async () => {};
      p.close = async () => { p.closed = true; p.exited = true; return { exited: true }; };
      return p;
    };

    const host = new CamoufoxHost({
      dataDir: path.join(root, 'conn-c7'),
      dataRoot: root,
      executablePath: 'C:\\fake\\camoufox.exe',
      headless: true,
      enableRdp: false,
      onRevokeConnection: () => {},
      createProcess: () => makeProc(),
    });
    const caller = makeCaller('caller-c7');
    const first = await host.execute({ action: 'open', url: 'https://c7.test/' }, caller);
    const ref1 = first.text.match(/\b(e\d+)\s+button\s+"Original"/)?.[1];
    assert.ok(ref1, 'initial button ref observed');

    describedName = 'Mutated';
    await assert.rejects(
      host.execute({ action: 'read', tabId: first.tabId, ref: ref1 }, caller),
      err => err.code === 'STALE_REF' && /changed its role or name/.test(err.message),
    );

    const obs2 = await host.execute({ action: 'observe', tabId: first.tabId }, caller);
    const ref2 = obs2.text.match(/\b(e\d+)\s+button\s+"Mutated"/)?.[1];
    assert.ok(ref2, 'fresh button ref observed');
    describedRole = 'link';
    await assert.rejects(
      host.execute({ action: 'inspect', tabId: first.tabId, ref: ref2 }, caller),
      err => err.code === 'STALE_REF' && /changed its role or name/.test(err.message),
    );

    const second = await host.execute({ action: 'open', url: 'https://c7.test/' }, caller);
    const obs3 = await host.execute({ action: 'observe', tabId: first.tabId }, caller);
    const ref3 = obs3.text.match(/\b(e\d+)\s+link\s+"Mutated"/)?.[1];
    assert.ok(ref3);
    await host.execute({ action: 'close_tab', tabId: first.tabId }, caller);
    await assert.rejects(
      host.execute({ action: 'read', tabId: second.tabId, ref: ref3 }, caller),
      err => err.code === 'STALE_REF' && /which is closed/.test(err.message),
    );
    await host.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CamoufoxProcess detaches startup readers and keeps only bounded stderr metadata', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wb-cfx-stdio-'));
  try {
    let fakeChild = null;
    let killCount = 0;
    const lifecycle = [];
    const proc = new CamoufoxProcess({
      executablePath: 'C:\\fake\\camoufox.exe',
      profileDir: path.join(root, 'profile'),
      headless: true,
      enableRdp: false,
      onLifecycle: (stage, fields) => lifecycle.push({ stage, ...fields }),
      spawnImpl: () => {
        const child = new EventEmitter();
        child.pid = 0;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        const toBrowser = new PassThrough();
        const fromBrowser = new PassThrough();
        child.stdio = [null, child.stdout, child.stderr, toBrowser, fromBrowser];
        child.kill = () => {
          killCount++;
          queueMicrotask(() => { child.emit('exit', 0, null); child.emit('close', 0, null); });
          return true;
        };
        let buf = '';
        toBrowser.on('data', chunk => {
          buf += chunk.toString('utf8');
          let idx;
          while ((idx = buf.indexOf('\0')) !== -1) {
            const msg = JSON.parse(buf.slice(0, idx));
            buf = buf.slice(idx + 1);
            if (msg.method === 'Browser.getInfo') {
              fromBrowser.write(JSON.stringify({ id: msg.id, result: { userAgent: 'Firefox/158.0' } }) + '\0');
            } else {
              fromBrowser.write(JSON.stringify({ id: msg.id, result: {} }) + '\0');
            }
          }
        });
        queueMicrotask(() => child.stdout.write('Juggler listening to the pipe\n'));
        fakeChild = child;
        return child;
      },
    });
    await proc.start();
    assert.equal(fakeChild.stdout.listenerCount('data'), 0, 'startup stdout listener detached after start');
    assert.equal(fakeChild.stderr.listenerCount('data'), 1, 'only the lifetime byte counter remains after start');
    fakeChild.stdout.write('x'.repeat(80 * 1024));
    fakeChild.stderr.write('e'.repeat(80 * 1024));
    await new Promise(r => setImmediate(r));
    assert.equal(killCount, 0);
    assert.equal(proc.closed, false);
    await proc.close({ force: true });
    assert.deepEqual(lifecycle.at(-1), { stage: 'exited', pid: 0, code: 0, signal: null, stderrBytes: 80 * 1024 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CamoufoxFrameDriver caches iframe owners per parent documentId and invalidates on document replacement', async () => {
  let docId = 'doc-1';
  let describeCalls = 0;
  const proc = {
    send: async (method, params = {}) => {
      if (method === 'Page.setInitScripts') {
        for (const sc of params.scripts) {
          driver.onMessage('Runtime.executionContextCreated', { executionContextId: `c-root-${sc.worldName}`, auxData: { frameId: 'f-root', name: sc.worldName } });
          driver.onMessage('Runtime.executionContextCreated', { executionContextId: `c-child-${sc.worldName}`, auxData: { frameId: 'f-child', name: sc.worldName } });
        }
        return {};
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        const isRoot = params.executionContextId?.startsWith('c-root-');
        if (expr.includes('snapshot(')) {
          return {
            result: {
              value: isRoot
                ? {
                  url: 'https://parent.test/', title: 'Parent', scrollHeight: 400,
                  checkpoint: { documentId: docId, revision: 1, x: 0, y: 0, w: 800, h: 600 },
                  nodes: [{ id: 10, p: 0, k: 'f', r: 'iframe', n: 'Child', b: [0, 0, 300, 200], vp: true, o: 0 }],
                  texts: [], gone: [], renamed: [],
                }
                : {
                  url: 'https://child.test/', title: 'Child', scrollHeight: 200,
                  checkpoint: { documentId: 'child-doc-1', revision: 1, x: 0, y: 0, w: 300, h: 200 },
                  nodes: [], texts: [], gone: [], renamed: [],
                },
            },
          };
        }
        if (expr.includes('resolve(')) return { result: { objectId: `obj-${docId}` } };
        return { result: { value: null } };
      }
      if (method === 'Page.describeNode') {
        describeCalls++;
        return { contentFrameId: 'f-child' };
      }
      return {};
    },
    sendRaw: async (method, params = {}) => proc.send(method, params),
  };
  const page = { id: 't1', sessionId: 's-1', connected: true, onTrustedInput: () => {}, onNativeDialog: () => {}, onNativeDialogClosed: () => {}, onNativePicker: () => {} };
  proc.closed = false;
  const driver = new CamoufoxFrameDriver({ page, process: proc, sessionId: 's-1', rdp: null, invalidate: () => {} });
  driver.onMessage('Page.frameAttached', { frameId: 'f-root', parentFrameId: null });
  driver.onMessage('Page.frameAttached', { frameId: 'f-child', parentFrameId: 'f-root' });
  await driver.start();

  const first = await driver.snapshot();
  assert.equal(first.find(f => f.frameId === 'f-child')?.ownerId, 10);
  assert.equal(describeCalls, 1, 'first snapshot resolves iframe owner via Page.describeNode');

  const second = await driver.snapshot();
  assert.equal(second.find(f => f.frameId === 'f-child')?.ownerId, 10);
  assert.equal(describeCalls, 1, 'second snapshot reuses cached iframe owner without extra describeNode RPC');

  docId = 'doc-2';
  const third = await driver.snapshot();
  assert.equal(third.find(f => f.frameId === 'f-child')?.ownerId, 10);
  assert.equal(describeCalls, 2, 'new parent documentId invalidates cached iframe owner');
});

test('ending a fixture caller retires an unresolved breakpoint even after its arm call returned', async () => {
  const endpoint = new URL('http://127.0.0.1:12345/data');
  const caller = new AbortController();
  const sent = [];
  const fences = [];
  const p = { id: 't1', profile: { temporary: true }, presentation: { mode: 'automation' },
    connected: true, visible: true, targetId: 'target', sessionId: 'page',
    driver: { rootFrameId: 'root', rootFrame: () => ({ origin: endpoint.origin }) },
    runtime: { rdp: { connected: true, async chromeEval() { fences.push(true); return true; } },
      proc: { async send(method) { sent.push(method); } } } };
  const registry = { owned: () => p, pages: new Map([[p.id, p]]), signal() {} };
  const traffic = new FixtureTraffic(registry, endpoint);
  await traffic.execute({ action: 'arm', effect: 'break', tabId: p.id }, caller, caller.signal);
  const mark = traffic.request(p, { isIntercepted: true, requestId: 'sample', method: 'GET',
    url: endpoint.href, cause: 'TYPE_FETCH', frameId: 'root' });
  assert.equal(mark.outcome, 'held');
  const confirm = p.runtime.rdp.chromeEval;
  p.runtime.rdp.chromeEval = async () => false;
  caller.abort();
  assert.equal(p.trafficRule.retired, true);
  await assert.rejects(traffic.disarm(p), { code: 'TRAFFIC_CLEANUP_UNCONFIRMED' });
  assert.equal(mark.outcome, 'uncertain');
  assert.equal(p.trafficRule.retired, true);
  p.runtime.rdp.chromeEval = confirm;
  await traffic.disarm(p);
  assert.equal(mark.outcome, 'cancelled');
  assert.deepEqual(sent, ['Network.setRequestInterception']);
  assert.equal(fences.length, 2);
});

test('fixture read attribution requires the dispatched method and marker; only an original GET can be a source', () => {
  const endpoint = new URL('http://127.0.0.1:8080/sample');
  const page = { profile: { temporary: true }, presentation: { mode: 'automation' }, fixtureEpoch: 3,
    driver: { rootFrameId: 'root', rootFrame: () => ({ origin: endpoint.origin }) } };
  const params = { method: 'HEAD', url: endpoint.href, frameId: 'root', cause: 'TYPE_FETCH' };
  assert.equal(fixtureSource(page, params, endpoint), undefined);
  assert.deepEqual(fixtureSource(page, { ...params, method: 'GET' }, endpoint), { fixtureEpoch: 3 });
  const headers = [{ name: 'X-WB-Fixture-Read', value: 'test-read' }];
  page.fixtureSend = { token: 'test-read', method: 'HEAD', from: 'n2', seen: false };
  assert.equal(fixtureSource(page, { ...params, method: 'GET', headers }, endpoint), undefined);
  assert.equal(fixtureSource(page, { ...params, headers: [{ ...headers[0], value: 'different' }] }, endpoint), undefined);
  assert.deepEqual(fixtureSource(page, { ...params, headers }, endpoint), { replayOf: 'n2' });
  assert.equal(fixtureSource(page, { ...params, headers }, endpoint), undefined);
});

test('retiring a response breakpoint during setup drains its channel before accepting another rule', async () => {
  const endpoint = new URL('http://127.0.0.1:12345/sample');
  const owner = new AbortController();
  const setup = Promise.withResolvers();
  const outcomes = [];
  const page = { id: 't1', profile: { temporary: true }, visible: true, connected: true, presentation: { mode: 'automation' },
    driver: { rootFrameId: 'root', rootFrame: () => ({ origin: endpoint.origin }) }, targetId: 'target', sessionId: 'page',
    runtime: { proc: { async send() {} }, rdp: { connected: true, async chromeEval(expression) {
      if (expression.includes('Services.obs.addObserver')) {
        outcomes.push('watch');
        return setup.promise;
      }
      outcomes.push('clean');
      return outcomes.length === 1 ? true : 'released';
    } } } };
  const traffic = new FixtureTraffic({ pages: new Map([[page.id, page]]), owned: () => page,
    signal: () => assert.fail('retired breakpoint signalled') }, endpoint);
  await traffic.execute({ action: 'arm', tabId: page.id, effect: 'break', phase: 'response' }, owner, owner.signal);
  const mark = traffic.request(page, { requestId: 'one', method: 'GET', isIntercepted: true, url: endpoint.href,
    frameId: 'root', cause: 'TYPE_FETCH' });
  const response = traffic.response(page, 'one');
  owner.abort();
  const cleanup = traffic.disarm(page);
  assert.equal(page.trafficRule.retired, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(outcomes, ['clean', 'watch', 'clean']);
  assert.equal(page.trafficRule.retired, true);
  setup.resolve(true);
  await Promise.all([response, cleanup]);
  assert.equal(page.trafficRule, undefined);
  assert.equal(mark.outcome, 'released');
  assert.deepEqual(outcomes, ['clean', 'watch', 'clean']);
});

test('an interrupted fixture metadata read spends its source only once dispatch starts', async () => {
  const endpoint = new URL('http://127.0.0.1:8080/sample');
  const caller = { signal: new AbortController().signal };
  const args = { tabId: 't1', from: 'n1', method: 'HEAD', accept: 'text/plain' };
  const frame = { origin: endpoint.origin, frameId: 'root' };
  let stopBeforeDispatch = true, dispatched = 0;
  const page = { id: 't1', profile: { temporary: true }, presentation: { mode: 'automation' },
    devtools: { assertFixtureSource() {} }, driver: {
      rootFrame: () => frame, evaluationContext: async () => ({ frame, contextId: 'fixture' }),
      async evaluateUser(_frame, _context, _expression, _world, onDispatch) {
        if (stopBeforeDispatch) page.paused = 'explicit-stop';
        onDispatch();
        dispatched++;
        page.paused = 'explicit-stop';
        return 200;
      },
    } };
  const registry = { pages: new Map([[page.id, page]]),
    owned() { if (page.paused) throw Object.assign(new Error('Stopped'), { code: 'AUTOMATION_PAUSED' }); },
    connection: { queue: { run: (_key, run, signal) => run(signal) }, observation: { assertNoSensitive() {} } } };
  const send = () => sendFixture(page, args, caller, caller.signal, registry, endpoint);
  await assert.rejects(send(), { code: 'AUTOMATION_PAUSED' });
  assert.equal(page.fixtureReads.size, 0);
  assert.equal(dispatched, 0);
  page.paused = null;
  stopBeforeDispatch = false;
  await assert.rejects(send(), { code: 'TRAFFIC_UNCERTAIN', replaySafe: false });
  assert.equal(page.fixtureReads.size, 1);
  page.paused = null;
  await assert.rejects(send(), { code: 'TRAFFIC_SPENT' });
  assert.equal(dispatched, 1);
});
