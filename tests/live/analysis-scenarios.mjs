import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { analysisFixture, readBundle, waitForAnalysis } from '../fixtures/analysis.mjs';

const refOf = (result, label) => {
  const ref = result.text?.match(new RegExp(`(e\\d+) button "${label}"`))?.[1];
  assert.ok(ref, result.text);
  return ref;
};

export async function runAnalysisScenarios({ engine, root, directory, createHost, control, driver, bodyMethod }) {
  const fixture = await analysisFixture();
  const host = createHost();
  const caller = { sessionId: 'analysis-test', callId: 'analysis-call', signal: new AbortController().signal, assertLive() {} };
  const browse = args => host.execute(args, caller);
  const exportTab = (tabId, bodies = false) => host.analyze({ action: 'report', op: 'export', tabId, bodies }, caller);
  const url = `${fixture.url}/`;
  const state = async id => (await browse({ action: 'list_tabs' })).tabs.find(tab => tab.tabId === id);
  const waitReturn = id => waitForAnalysis(async () => {
    const tab = await state(id);
    return tab?.mode === 'automation' && !tab.paused;
  }, 'trusted resume');
  const rows = async tabId => (await browse({ action: 'network', tabId, limit: 100 })).rows ?? [];
  const ready = tabId => waitForAnalysis(async () => {
    const events = await rows(tabId);
    return ['/json', '/text', '/large', '/invalid'].every(name => events.some(event => event.u?.includes(name) && event.s === 200 && !event.st));
  }, 'fixture HTTP requests to finish');
  const click = async (tabId, label) => {
    const observed = await browse({ action: 'observe', tabId, mode: 'full' });
    const result = await browse({ action: 'click', tabId, ref: refOf(observed, label) });
    assert.equal(result.disposition, 'executed');
  };

  const originalBody = driver.prototype[bodyMethod];
  let releaseBody;
  try {
    const { tabId } = await browse({ action: 'open', url });
    await ready(tabId);
    await waitForAnalysis(async () => (await browse({ action: 'observe', tabId, mode: 'full' })).text.includes('Echo received'), 'WebSocket echo');
    const plain = await readBundle(root, await exportTab(tabId), engine);
    const plainJson = plain.entries.find(row => new URL(row.request.url).pathname === '/json');
    assert.equal(plainJson.response._bodyOmitted, 'disabled');
    assert.equal(plainJson.response.content.text, undefined);
    assert.equal(plainJson.request.postData, undefined);
    if (engine === 'camoufox') {
      assert.ok(plain.frames.some(frame => frame.direction === 'in'));
      assert.ok(plain.frames.some(frame => frame.direction === 'out'));
      for (const frame of plain.frames) assert.ok(Object.keys(frame).every(key => ['socketId', 'url', 'direction', 'bytes', 'opcode'].includes(key)));
    }

    const bodies = await readBundle(root, await exportTab(tabId, true), engine);
    const byPath = name => bodies.entries.find(row => new URL(row.request.url).pathname === name);
    assert.deepEqual(JSON.parse(byPath('/json').response.content.text), { normal: 'ordinary value', apiKey: '[redacted]', auth: '[redacted]' });
    assert.deepEqual(JSON.parse(byPath('/json').request.postData.text), { normal: 'posted value', password: '[redacted]' });
    assert.equal(byPath('/text').response._bodyOmitted, 'unsupported-type');
    assert.equal(byPath('/large').response._bodyOmitted, 'too-large');
    assert.equal(byPath('/invalid').response._bodyOmitted, 'invalid-json');
    assert.equal(byPath('/redirect')._redirectTo, byPath('/text')._id);
    assert.equal(byPath('/text')._redirectFrom, byPath('/redirect')._id);
    for (const row of bodies.entries) {
      assert.deepEqual([row.request.headers, row.request.cookies, row.request.queryString, row.response.headers, row.response.cookies], [[], [], [], [], []]);
      const u = new URL(row.request.url);
      assert.equal(u.search + u.hash + u.username + u.password, '');
    }

    const temporary = await browse({ action: 'create_session', name: 'Fixture only' });
    const temp = await browse({ action: 'open', url: `${fixture.url}/temporary`, sessionId: temporary.sessionId });
    await assert.rejects(exportTab(temp.tabId), { code: 'ANALYSIS_TEMPORARY_SESSION' });
    await browse({ action: 'close_session', sessionId: temporary.sessionId });

    await click(tabId, 'Start request');
    await waitForAnalysis(() => fixture.requests.has('/page-delay'), 'delayed page request');
    await click(tabId, 'Start worker request');
    await waitForAnalysis(() => fixture.requests.has('/shared-delay'), 'delayed shared worker request');
    const pauseDuringBody = async (interrupt, code) => {
      const entered = Promise.withResolvers();
      const hold = Promise.withResolvers();
      releaseBody = hold.resolve;
      driver.prototype[bodyMethod] = async function(...args) {
        const result = await originalBody.apply(this, args);
        if (engine === 'camoufox' || args[0] === 'Network.getResponseBody') {
          entered.resolve();
          await hold.promise;
        }
        return result;
      };
      const before = await readdir(directory);
      const flight = exportTab(tabId, true);
      const refused = assert.rejects(flight, { code, requestedInputDispatched: false });
      await Promise.race([entered.promise, refused.then(() => assert.fail('Export ended before the body read'))]);
      await interrupt();
      await refused;
      driver.prototype[bodyMethod] = originalBody;
      hold.resolve();
      assert.deepEqual(await readdir(directory), before);
    };
    await pauseDuringBody(() => control(host, tabId, url, 'stop-automation'), 'AUTOMATION_PAUSED');
    await assert.rejects(exportTab(tabId), { code: 'AUTOMATION_PAUSED' });
    await control(host, tabId, url, 'resume');
    await waitReturn(tabId);

    await pauseDuringBody(() => browse({ action: 'handoff', tabId }), 'PRIVATE_HANDOFF');
    await assert.rejects(exportTab(tabId), { code: 'PRIVATE_HANDOFF' });
    fixture.release('/page-delay');
    fixture.release('/shared-delay');
    await control(host, tabId, url, 'resume');
    await waitReturn(tabId);
    // Leave the inclusive wall-clock privacy window before generating the
    // next request, including the engines' clock rounding.
    await delay(75);
    await click(tabId, 'Request after return');
    await waitForAnalysis(() => fixture.requests.has('/after'), 'post-return HTTP request at the fixture');
    try {
      await waitForAnalysis(async () => (await rows(tabId)).some(row => row.u?.endsWith('/after') && row.s === 200 && !row.st), 'new request after return');
    } catch (error) {
      const recorded = (await rows(tabId)).map(row => [new URL(row.u).pathname, row.s, row.st]);
      throw new Error(`${error.message}; recorder rows ${JSON.stringify(recorded)}`);
    }
    const resumed = await readBundle(root, await exportTab(tabId, true), engine);
    assert.ok(resumed.entries.some(row => row.request.url.endsWith('/after')));
    assert.ok(!resumed.entries.some(row => row.request.url.endsWith('-delay')));
  } finally {
    driver.prototype[bodyMethod] = originalBody;
    releaseBody?.();
    await host.close();
    await fixture.close();
  }
}
