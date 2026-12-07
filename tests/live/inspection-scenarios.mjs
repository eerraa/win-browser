import assert from 'node:assert/strict';
import { inspectionFixture, verifyInspection } from '../fixtures/inspection.mjs';
import { waitForAnalysis } from '../fixtures/analysis.mjs';
import { bounded } from '../../src/shared/async.mjs';

export async function runInspectionScenarios({ engine, createHost, control, driver, bodyMethod }) {
  const fixture = await inspectionFixture();
  const host = createHost();
  const caller = { sessionId: 'inspection', callId: 'inspection', signal: new AbortController().signal, assertLive() {} };
  const browse = args => host.execute(args, caller);
  const url = fixture.url + '/';
  const original = driver.prototype[bodyMethod];
  const hold = Promise.withResolvers();
  try {
    const { tabId } = await browse({ action: 'open', url });
    const network = args => browse({ action: 'network', tabId, ...args });
    const id = await verifyInspection(network, engine);
    if (engine === 'camoufox') {
      const ws = await browse({ action: 'open', url: fixture.url + '/socket.html' });
      await waitForAnalysis(async () => {
        const list = await browse({ action: 'network', tabId: ws.tabId });
        const socket = list.rows?.find(row => row.ty === 'websocket');
        if (!socket) return false;
        const result = await browse({ action: 'network', tabId: ws.tabId, id: socket.id, inspection: { op: 'read' } });
        const body = result.records[0].body;
        if (body.status === 'unavailable') return false;
        assert.equal(body.codec, 'socketio', JSON.stringify(body));
        assert.deepEqual(body.value.data, ['sample', { account: '[redacted]', value: 'event' }]);
        return true;
      }, 'masked Socket.IO echo');
      await browse({ action: 'close_tab', tabId: ws.tabId });
    }
    const entered = Promise.withResolvers();
    driver.prototype[bodyMethod] = async function(...args) {
      const result = await original.apply(this, args);
      if (engine === 'camoufox' || args[0] === 'Network.getResponseBody') {
        entered.resolve();
        await hold.promise;
      }
      return result;
    };
    const refused = assert.rejects(network({ id, inspection: { op: 'read' } }), error =>
      ['AUTOMATION_PAUSED', 'PRESENTATION_CHANGED'].includes(error.code));
    await bounded(entered.promise, 5000, 'inspection response');
    await control(host, tabId, url, 'stop-automation');
    await refused;
    await assert.rejects(network({ id, inspection: { op: 'read' } }), { code: 'AUTOMATION_PAUSED' });
  } finally {
    hold.resolve();
    driver.prototype[bodyMethod] = original;
    await host.close();
    await fixture.close();
  }
}
