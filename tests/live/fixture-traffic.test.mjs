import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForAnalysis } from '../fixtures/analysis.mjs';
import { trafficFixture } from '../fixtures/traffic.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { bounded } from '../../src/shared/async.mjs';
import { camoufoxExecutable } from '../../src/shared/paths.mjs';
import net from 'node:net';
import { once } from 'node:events';
import { FirefoxRdpClient, FirefoxRdpTransport } from '../../src/browser/camoufox/rdp.mjs';
import { cancelPageInterception, fixtureResponseHeld, watchFixtureResponse } from '../../src/browser/camoufox/traffic-fence.mjs';
import { CamoufoxHost } from '../../src/browser/camoufox/host.mjs';
import { CamoufoxProcess } from '../../src/browser/camoufox/juggler.mjs';

test('pinned Camoufox isolates page fulfil and distinguishes cancelling a held request from disabling interception', { timeout: 60000 }, async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-cfx-live-'));
  const site = await trafficFixture();
  let host, browserProcess, ownerSession, rdp;
  const targets = new Map();
  t.after(async () => {
    try { await host?.close(); } finally {
      await site.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const url = site.origin;
  const runtime = camoufoxExecutable(process.cwd());
  const held = [];
  let next;
  host = new CamoufoxHost({ dataDir, executablePath: runtime.executablePath, headless: true,
    enableRdp: true, createRdp(port) { rdp = new FirefoxRdpClient(port); return rdp; }, onRevokeConnection() {}, createProcess(options) {
      browserProcess = new CamoufoxProcess({ ...options, executablePath: runtime.executablePath });
      browserProcess.on('message', (method, params, session) => {
        if (method === 'Browser.attachedToTarget') targets.set(params.sessionId, params.targetInfo.targetId);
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
  assert.equal(site.received, 0);
  await click(control);
  await waitText(control, 'original sample');
  assert.equal(site.received, 1);
  assert.equal(held.length, 1);

  const cancelled = await startHeld();
  assert.equal(host.triggerControlBarAction('stop-automation', target.tabId), true);
  await browserProcess.send('Network.abortInterceptedRequest', { requestId: cancelled.requestId, errorCode: 'NS_BINDING_ABORTED' }, ownerSession);
  await intercept(false);
  await cancelled.action.catch(() => {});
  assert.equal(site.received, 1);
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
  assert.equal(site.received, 2);

  await intercept(true);
  const fenced = await startHeld();
  assert.equal(host.triggerControlBarAction('stop-automation', target.tabId), true);
  await cancelPageInterception(rdp, targets.get(ownerSession));
  await fenced.action.catch(() => {});
  assert.equal(host.triggerControlBarAction('resume', target.tabId), true);
  await waitReady(target);
  await waitText(target, 'cancelled');
  assert.equal(site.received, 2);

  const operations = JSON.parse(await rdp.chromeEval(
    "JSON.stringify(Object.keys(ChromeUtils.importESModule('resource://gre/modules/juggler/protocol/Protocol.js').protocol.domains.Network.methods).sort())"));
  assert.deepEqual(operations, [
    'abortInterceptedRequest', 'fulfillInterceptedRequest', 'getResponseBody', 'resumeInterceptedRequest',
    'setExtraHTTPHeaders', 'setRequestInterception',
  ]);

  const transport = new FirefoxRdpTransport(net.createConnection({ host: '127.0.0.1', port: browserProcess.rdpPort }));
  try {
    await bounded(once(transport, 'greeting'), 3000, 'fixture RDP greeting');
    const { tabs } = await transport.request('root', 'listTabs');
    const actor = tabs.find(tab => tab.url === url + '/target').actor;
    const { actor: watcher } = await transport.request(actor, 'getWatcher', { isServerTargetSwitchingEnabled: true });
    await transport.request(watcher, 'watchResources', { resourceTypes: ['network-event'] });
    const { network } = await transport.request(watcher, 'getNetworkParentActor');
    const override = path.join(dataDir, 'local-sample.txt');
    await writeFile(override, 'overridden sample');
    const beforeOverride = site.received;
    await transport.request(network.actor, 'override', { url: site.endpoint.href, path: override });
    try {
      await click(target);
      const outcome = await waitForAnalysis(async () => {
        const view = await browse({ action: 'observe', mode: 'full', tabId: target.tabId });
        return view.text.includes('overridden sample') ? 'overridden' : view.text.includes('original sample') ? 'original' : null;
      }, 'local override disposition');
      const serverReceipts = site.received - beforeOverride;
      console.log('Local override original-response probe', { outcome, serverReceipts });
      assert.equal(serverReceipts, outcome === 'original' ? 1 : 0,
        'recheck original-response capability if the server receives one request and the page receives replacement data');
    } finally {
      await transport.request(network.actor, 'removeOverride', { url: site.endpoint.href });
    }
    const measure = async (tab, resource) => {
      const expression = `(async () => { const t = performance.now(); const r = await fetch(${JSON.stringify(resource)}); const bytes = await r.arrayBuffer(); return { bytes: bytes.byteLength, ms: performance.now() - t }; })()`;
      const { value } = await browse({ action: 'evaluate', tabId: tab.tabId, expression });
      assert.equal(value.bytes, 128 * 1024);
      return value.ms;
    };
    await transport.request(network.actor, 'setNetworkThrottling', { options: { latency: 0, downloadThroughput: 65536, uploadThroughput: 65536 } });
    const configured = await transport.request(network.actor, 'getNetworkThrottling');
    assert.equal(configured.state.downloadThroughput, 65536);
    const targetMs = await measure(target, '/payload');
    const siblingMs = await measure(control, '/payload');
    const otherPathMs = await measure(target, '/other-payload');
    await transport.request(network.actor, 'clearNetworkThrottling');
    const restoredMs = await measure(target, '/payload');
    console.log('Fixture 128 KiB, ms', { targetMs, siblingMs, otherPathMs, restoredMs });
    assert.ok(Math.min(targetMs, otherPathMs) > 750 && Math.max(siblingMs, restoredMs) < Math.min(targetMs, otherPathMs) / 2);
    const beforeExpiry = site.received;
    site.enableResponseBreak();
    await intercept(true);
    const expiring = await startHeld();
    const targetId = targets.get(ownerSession);
    await watchFixtureResponse(rdp, targetId, expiring.requestId, site.endpoint.href, Date.now() + 1500);
    await waitForAnalysis(() => fixtureResponseHeld(rdp, targetId, expiring.requestId), 'browser-held original response', 1200);
    assert.equal(site.received, beforeExpiry + 1);
    await expiring.action;
    await waitText(target, 'original sample');
    assert.equal(await fixtureResponseHeld(rdp, targetId, expiring.requestId), false);
    assert.equal(await cancelPageInterception(rdp, targetId, expiring.requestId), 'released');
    assert.equal(await cancelPageInterception(rdp, targetId, 'unrelated'), true);
    assert.equal(site.received, beforeExpiry + 1);
    await intercept(true);
    const closing = await startHeld();
    const closingAction = closing.action.catch(() => {});
    await watchFixtureResponse(rdp, targetId, closing.requestId, site.endpoint.href, Date.now() + 30000);
    await waitForAnalysis(() => fixtureResponseHeld(rdp, targetId, closing.requestId), 'response held before close', 5000);
    const readTarget = `ChromeUtils.importESModule('resource://gre/modules/juggler/TargetRegistry.js').TargetRegistry.instance()`;
    const captured = await rdp.chromeEval(`(() => {
      const registry = ${readTarget};
      const { PageNetwork } = ChromeUtils.importESModule('resource://gre/modules/juggler/NetworkObserver.js');
      const target = registry.targets().find(t => t.id() === ${JSON.stringify(targetId)});
      registry.fixtureCloseProbe = PageNetwork.forPageTarget(target);
      return Boolean(registry.fixtureCloseProbe[Symbol.for('win-browser.fixture-response-break')].held);
    })()`);
    assert.equal(captured, true);
    try {
      await browse({ action: 'close_tab', tabId: target.tabId });
      await closingAction;
      await waitForAnalysis(() => rdp.chromeEval(`!${readTarget}.fixtureCloseProbe[Symbol.for('win-browser.fixture-response-break')]`),
        'response hook removed from destroyed target before expiry', 2000);
      assert.equal(site.received, beforeExpiry + 2);
    } finally { await rdp.chromeEval(`delete ${readTarget}.fixtureCloseProbe`); }
  } finally {
    transport.close();
  }
});

test('fixture traffic through the host marks only the synthetic response and expires across Stop', { timeout: 60000 }, async t => {
  const site = await trafficFixture();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-cfx-live-'));
  let loseCancellationAck = false;
  const host = new CamoufoxHost({ dataDir, executablePath: camoufoxExecutable(process.cwd()).executablePath,
    headless: true, trafficEndpoint: site.endpoint, onRevokeConnection() {}, createRdp(port) {
      const client = new FirefoxRdpClient(port);
      const evaluate = client.chromeEval.bind(client);
      client.chromeEval = async (text, timeout) => {
        const result = await evaluate(text, timeout);
        return loseCancellationAck && text.includes('network.disableRequestInterception()') ? false : result;
      };
      return client;
    } });
  t.after(async () => {
    try { await host.close(); } finally {
      await site.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const caller = { sessionId: 'fixture', callId: 'fixture-live', signal: new AbortController().signal, assertLive() {} };
  const browse = args => host.execute(args, caller);
  const { sessionId } = await browse({ action: 'create_session', name: 'fixture' });
  const open = () => browse({ action: 'open', sessionId, url: site.origin });
  const a = await open(), b = await open();
  const click = async tab => {
    const view = await browse({ action: 'observe', tabId: tab.tabId, mode: 'full' });
    const ref = view.text.match(/(e\d+) button "Read sample"/)[1];
    return browse({ action: 'click', tabId: tab.tabId, ref });
  };
  const read = async (tab, expected) => {
    await click(tab);
    const result = await browse({ action: 'observe', tabId: tab.tabId, mode: 'full', wait: { text: expected } });
    assert.ok(result.text.includes(expected), result.text);
  };
  const arm = tab => host.traffic({ action: 'arm', tabId: tab.tabId, body: 'replacement sample' }, caller);
  const rule = await arm(a);
  await read(b, 'original sample');
  assert.equal(site.received, 1);
  await read(a, 'replacement sample');
  assert.equal(site.received, 1);
  const rows = async tab => (await browse({ action: 'network', tabId: tab.tabId })).rows.filter(r => r.u.endsWith('/sample'));
  assert.deepEqual((await rows(a))[0].modifiedBy, { ruleId: rule.ruleId, effect: 'fulfill', outcome: 'fulfilled' });
  assert.equal((await rows(b))[0].modifiedBy, undefined);
  const original = (await rows(b))[0];
  const send = () => host.traffic({ action: 'send', tabId: b.tabId, from: original.id, accept: 'application/json', language: 'ko' }, caller);
  const head = from => host.traffic({ action: 'send', tabId: b.tabId, from, method: 'HEAD' }, caller);
  await assert.rejects(head(original.id), { code: 'TRAFFIC_SOURCE' });
  assert.equal(site.received, 1);
  assert.equal((await send()).status, 200);
  assert.equal(site.lastLanguage, 'ko');
  assert.deepEqual(site.lastRead, { method: 'GET', accept: 'application/json', hasCookie: false });
  assert.equal((await rows(b)).at(-1).replayOf, original.id);
  const snapshotRows = async tab => {
    const { snapshotId } = await host.analyze({ action: 'snapshot', tabId: tab.tabId }, caller);
    return (await host.analyze({ action: 'list', snapshotId, kind: 'network', filter: { path: '/sample' } }, caller)).rows;
  };
  assert.equal((await snapshotRows(a))[0].modifiedBy.ruleId, rule.ruleId);
  const frozen = await snapshotRows(b);
  assert.equal(frozen.length, 2);
  assert.equal(frozen[1].replayOf, frozen[0].id);
  await assert.rejects(send(), { code: 'TRAFFIC_SPENT' });
  assert.equal(site.received, 2);
  await arm(a);
  host.triggerControlBarAction('stop-automation', a.tabId);
  await assert.rejects(arm(a), { code: 'AUTOMATION_PAUSED' });
  host.triggerControlBarAction('resume', a.tabId);
  const deadline = Date.now() + 5000;
  while ((await browse({ action: 'list_tabs' })).tabs.find(t => t.tabId === a.tabId).paused) {
    assert.ok(Date.now() < deadline, 'return timed out');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  await read(a, 'original sample');
  assert.equal(site.received, 3);
  const traffic = args => host.traffic({ tabId: a.tabId, ...args }, caller);
  const breakpoint = await traffic({ action: 'arm', effect: 'break' });
  const pending = await click(a);
  assert.match(pending.text, new RegExp(breakpoint.ruleId));
  assert.equal(site.received, 3);
  const resolution = { action: 'resolve', ruleId: breakpoint.ruleId, effect: 'continue' };
  assert.equal((await traffic(resolution)).outcome, 'continued');
  await assert.rejects(traffic(resolution), { code: 'TRAFFIC_NOT_HELD' });
  assert.equal(site.received, 4);
  await traffic({ action: 'arm', effect: 'delay', delayMs: 200 });
  await read(a, 'original sample');
  await waitForAnalysis(() => site.received === 5, 'delayed fixture request', 3000);
  await traffic({ action: 'arm', effect: 'close' });
  await read(a, 'cancelled');
  assert.equal(site.received, 5);
  const stopped = await traffic({ action: 'arm', effect: 'break' });
  assert.match((await click(a)).text, new RegExp(stopped.ruleId));
  loseCancellationAck = true;
  host.triggerControlBarAction('stop-automation', a.tabId);
  await assert.rejects(traffic({ ...resolution, ruleId: stopped.ruleId }), { code: 'AUTOMATION_PAUSED' });
  host.triggerControlBarAction('resume', a.tabId);
  const state = async () => (await browse({ action: 'list_tabs' })).tabs.find(tab => tab.tabId === a.tabId);
  await waitForAnalysis(async () => (await state()).paused === 'return-failed', 'unconfirmed fixture cancellation', 5000);
  assert.equal(site.received, 5);
  loseCancellationAck = false;
  host.triggerControlBarAction('resume', a.tabId);
  await waitForAnalysis(async () => !(await state()).paused, 'confirmed fixture cancellation', 5000);
  await assert.rejects(traffic({ ...resolution, ruleId: stopped.ruleId }), { code: 'TRAFFIC_NOT_HELD' });
  const last = (await rows(a)).find(row => row.modifiedBy?.ruleId === stopped.ruleId);
  assert.equal(last?.modifiedBy.outcome, 'cancelled');
  site.enableHead();
  await read(b, 'original sample');
  const publicGet = (await rows(b)).at(-1);
  assert.equal(site.lastRead.method, 'GET');
  assert.equal((await head(publicGet.id)).status, 200);
  assert.deepEqual(site.lastRead, { method: 'HEAD', accept: 'text/plain', hasCookie: false });
  const headerRead = (await rows(b)).at(-1);
  assert.equal(headerRead.m, 'HEAD');
  assert.equal(headerRead.replayOf, publicGet.id);
  await assert.rejects(head(headerRead.id), { code: 'TRAFFIC_SOURCE' });
  await assert.rejects(host.traffic({ action: 'send', tabId: b.tabId, from: publicGet.id }, caller), { code: 'TRAFFIC_SPENT' });
  const snapshot = await snapshotRows(b);
  const headerEvidence = snapshot.find(row => row.method === 'HEAD');
  assert.equal(headerEvidence?.state, 'done');
  assert.equal(snapshot.find(row => row.id === headerEvidence.replayOf)?.method, 'GET');
  const unchanged = await browse({ action: 'observe', tabId: b.tabId, mode: 'full' });
  assert.match(unchanged.text, /original sample/);
  const armResponse = () => traffic({ action: 'arm', effect: 'break', phase: 'response' });
  const unmarked = await armResponse();
  await read(a, 'original sample');
  await waitForAnalysis(async () => (await rows(a)).some(row => row.modifiedBy?.ruleId === unmarked.ruleId &&
    row.modifiedBy.outcome === 'passed'), 'unmarked fixture passes through', 3000);
  site.enableResponseBreak();
  const holdResponse = async () => {
    const receipts = site.received;
    const { ruleId } = await armResponse();
    const pending = await click(a);
    assert.match(pending.text, new RegExp('fixture response held ' + ruleId));
    const view = await browse({ action: 'observe', tabId: a.tabId, mode: 'full' });
    assert.match(view.text, /waiting for headers/);
    assert.equal(site.received, receipts + 1);
    return ruleId;
  };
  const ruleId = await holdResponse();
  await assert.rejects(traffic({ action: 'resolve', ruleId, effect: 'fulfill', body: 'irrelevant' }), { code: 'INVALID_ARGUMENT' });
  assert.equal((await traffic({ action: 'resolve', ruleId, effect: 'continue' })).outcome, 'released');
  await assert.rejects(traffic({ action: 'resolve', ruleId, effect: 'continue' }), { code: 'TRAFFIC_NOT_HELD' });
  const originalResult = () => browse({ action: 'observe', tabId: a.tabId, mode: 'full', wait: { text: 'original sample' } });
  assert.match((await originalResult()).text, /original sample/);
  const evidence = (await snapshotRows(a)).find(row => row.modifiedBy?.ruleId === ruleId);
  assert.deepEqual(evidence?.modifiedBy, { ruleId, effect: 'break', phase: 'response', outcome: 'released' });
  const declined = await holdResponse();
  const refusal = await traffic({ action: 'resolve', ruleId: declined, effect: 'edit', label: 'alternate' });
  assert.equal(refusal.outcome, 'declined');
  assert.equal(refusal.replaySafe, false);
  assert.match((await originalResult()).text, /original sample/);
  site.enableEdit();
  const stoppedResponse = await holdResponse();
  loseCancellationAck = true;
  host.triggerControlBarAction('stop-automation', a.tabId);
  await assert.rejects(armResponse(), { code: 'AUTOMATION_PAUSED' });
  await waitForAnalysis(() => site.deliveries === 3, 'response released before its acknowledgement', 3000);
  host.triggerControlBarAction('resume', a.tabId);
  await waitForAnalysis(async () => (await state()).paused === 'return-failed', 'missing response release acknowledgement', 5000);
  loseCancellationAck = false;
  host.triggerControlBarAction('resume', a.tabId);
  await waitForAnalysis(async () => !(await state()).paused, 'response breakpoint resume', 5000);
  assert.match((await originalResult()).text, /original sample/);
  assert.equal((await rows(a)).find(row => row.modifiedBy?.ruleId === stoppedResponse)?.modifiedBy.outcome, 'released');
  assert.match((await originalResult()).text, /200 \/ original \/ original sample \/ baseline/);
  assert.equal(site.received, 11);
  const editing = await holdResponse();
  const edited = await traffic({ action: 'resolve', ruleId: editing, effect: 'edit', status: 202,
    label: 'alternate', body: '수정된 sample', sampleCookie: 'alternate' });
  assert.equal(edited.outcome, 'edited');
  const expected = '202 / alternate / 수정된 sample / alternate';
  const changed = await browse({ action: 'observe', tabId: a.tabId, mode: 'full', wait: { text: expected } });
  assert.ok(changed.text.includes(expected), changed.text);
  assert.equal(site.received, 12);
  assert.equal((await snapshotRows(a)).find(row => row.modifiedBy?.ruleId === editing).modifiedBy.outcome, 'edited');
  const lost = await holdResponse();
  loseCancellationAck = true;
  await assert.rejects(traffic({ action: 'resolve', ruleId: lost, effect: 'edit', label: 'lost-ack' }),
    { code: 'TRAFFIC_UNCERTAIN', replaySafe: false });
  await assert.rejects(traffic({ action: 'resolve', ruleId: lost, effect: 'edit', label: 'again' }), { code: 'TRAFFIC_NOT_HELD' });
  const uncertain = (await snapshotRows(a)).find(row => row.modifiedBy?.ruleId === lost);
  assert.equal(uncertain?.modifiedBy.outcome, 'uncertain');
  assert.equal(uncertain.modifiedBy.edits, 'label');
  loseCancellationAck = false;
  await traffic({ action: 'disarm' });
  assert.equal((await snapshotRows(a)).find(row => row.modifiedBy?.ruleId === lost).modifiedBy.outcome, 'edited');
  const recovered = await originalResult();
  assert.match(recovered.text, /200 \/ lost-ack \/ original sample \/ baseline/);
  site.enableEdit(true);
  const fixed = await holdResponse();
  assert.equal((await traffic({ action: 'resolve', ruleId: fixed, effect: 'edit', body: 'too short', label: 'unused' })).outcome, 'declined');
  assert.match((await originalResult()).text, /200 \/ original \/ original sample \/ baseline/);
  assert.equal((await rows(a)).find(row => row.modifiedBy?.ruleId === fixed)?.modifiedBy.outcome, 'declined');
  const equalLength = await holdResponse();
  assert.equal((await traffic({ action: 'resolve', ruleId: equalLength, effect: 'edit', body: 'modified sample' })).outcome, 'edited');
  const fixedResult = await browse({ action: 'observe', tabId: a.tabId, mode: 'full', wait: { text: 'modified sample' } });
  assert.match(fixedResult.text, /200 \/ original \/ modified sample \/ baseline/);
  for (const setUnrelatedCookie of [true, false]) {
    site.useUnrelatedCookie(setUnrelatedCookie);
    const protectedRule = await holdResponse();
    const result = await traffic({ action: 'resolve', ruleId: protectedRule, effect: 'edit', label: 'unused', sampleCookie: 'alternate' });
    assert.equal(result.outcome, 'declined');
    assert.match((await originalResult()).text, /200 \/ original \/ original sample/);
  }
  await browse({ action: 'handoff', tabId: a.tabId });
  assert.equal(site.received, 17);
});

test('registered fixture bandwidth limits only the selected data request', { timeout: 45000 }, async t => {
  const site = await trafficFixture();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-cfx-live-'));
  const host = new CamoufoxHost({ dataDir, executablePath: camoufoxExecutable(process.cwd()).executablePath,
    headless: true, trafficEndpoint: new URL('/payload', site.origin), onRevokeConnection() {} });
  t.after(async () => {
    try { await host.close(); } finally {
      await site.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const caller = { sessionId: 'fixture', callId: 'rate', signal: new AbortController().signal, assertLive() {} };
  const browse = args => host.execute(args, caller);
  const { sessionId } = await browse({ action: 'create_session', name: 'bandwidth' });
  const { tabId } = await browse({ action: 'open', sessionId, url: site.origin });
  const control = await browse({ action: 'open', sessionId, url: site.origin });
  const measure = id => browse({ action: 'evaluate', tabId: id, expression:
    `Promise.all(['/payload','/other-payload'].map(async url => {
      const t = performance.now(); const body = await (await fetch(url)).arrayBuffer();
      return { ms: performance.now() - t, bytes: body.byteLength };
    }))` });
  const { ruleId } = await host.traffic({ action: 'arm', tabId, effect: 'throttle', bytesPerSecond: 65536 }, caller);
  const [target, sibling] = await Promise.all([measure(tabId), measure(control.tabId)]);
  const restored = await measure(tabId);
  const [limited, other] = target.value;
  const times = { limited, other, sibling: sibling.value, restored: restored.value };
  console.log('Fixture channel bandwidth', times);
  for (const measurement of [limited, other, ...sibling.value, ...restored.value]) assert.equal(measurement.bytes, 128 * 1024);
  assert.ok(limited.ms > 750 && [other, ...sibling.value, ...restored.value].every(item => item.ms < limited.ms / 2));
  const rows = (await browse({ action: 'network', tabId })).rows.filter(row => row.modifiedBy?.ruleId === ruleId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].modifiedBy.outcome, 'throttled');
  await host.traffic({ action: 'arm', tabId, effect: 'throttle', bytesPerSecond: 16384 }, caller);
  const inFlight = measure(tabId).catch(() => null);
  await waitForAnalysis(async () => (await browse({ action: 'network', tabId })).rows
    .some(row => row.modifiedBy?.bytesPerSecond === 16384), 'active fixture transfer', 3000);
  const since = performance.now();
  await browse({ action: 'handoff', tabId });
  await inFlight;
  assert.ok(performance.now() - since < 4000, 'handoff releases the active 8-second transfer');
});
