import assert from 'node:assert/strict';
import { inspectionFixture, verifyInspection, verifySocketInspection, socketCanary } from '../fixtures/inspection.mjs';
import { headerInspectionFixture, verifyHeaderInspection } from '../fixtures/inspection-headers.mjs';
import { entityInspectionFixture, verifyEntityInspection } from '../fixtures/inspection-entities.mjs';
import { protobufInspectionFixture, verifyProtobufInspection } from '../fixtures/inspection-protobuf.mjs';
import { handoffHttpFixture } from '../fixtures/handoff-http.mjs';
import { waitForAnalysis } from '../fixtures/analysis.mjs';
import { bounded } from '../../src/shared/async.mjs';

export async function runInspectionScenarios({ engine, root, createHost, control, driver, bodyMethod }) {
  const fixture = await inspectionFixture();
  const headerFixture = await headerInspectionFixture();
  const entityFixture = await entityInspectionFixture();
  const protobufFixture = await protobufInspectionFixture(root);
  const handoffFixture = await handoffHttpFixture();
  const host = createHost();
  const caller = { sessionId: 'inspection', callId: 'inspection', signal: new AbortController().signal, assertLive() {} };
  const browse = args => host.execute(args, caller);
  const url = fixture.url + '/';
  const original = driver.prototype[bodyMethod];
  const hold = Promise.withResolvers();
  try {
    const { tabId } = await browse({ action: 'open', url });
    const network = args => browse({ action: 'network', tabId, ...args });
    const id = await verifyInspection(network);
    const headerTab = await browse({ action: 'open', url: headerFixture.url + '/' });
    await verifyHeaderInspection(args => browse({ action: 'network', tabId: headerTab.tabId, ...args }), engine, headerFixture);
    await browse({ action: 'close_tab', tabId: headerTab.tabId });
    const entityTab = await browse({ action: 'open', url: entityFixture.url + '/' });
    await verifyEntityInspection(args => browse({ action: 'network', tabId: entityTab.tabId, ...args }), engine);
    await browse({ action: 'close_tab', tabId: entityTab.tabId });
    const protobufTab = await browse({ action: 'open', url: protobufFixture.url + '/' });
    await verifyProtobufInspection(args => browse({ action: 'network', tabId: protobufTab.tabId, ...args }));
    await browse({ action: 'close_tab', tabId: protobufTab.tabId });
    const { tabId: privateTab } = await browse({ action: 'open', url: handoffFixture.url });
    await waitForAnalysis(() => handoffFixture.gates.size === 2, 'handoff fixture gates');
    await browse({ action: 'handoff', tabId: privateTab });
    handoffFixture.gates.get('/gate-first')();
    await waitForAnalysis(() => handoffFixture.seen.has('/end-observed'), 'browser observed the final handoff response');
    await control(host, privateTab, handoffFixture.url, 'resume');
    const privateHistory = await waitForAnalysis(() => browse({ action: 'network', tabId: privateTab }).catch(() => false),
      'read handoff metadata after return');
    const metadata = privateHistory.handoffHttp;
    assert.deepEqual(metadata?.redirectChains?.map(indices => indices.map(index => metadata.rows[index])),
      [[{ method: 'POST', status: 303 }, { method: 'GET', status: 418 }]], JSON.stringify(privateHistory));
    assert.doesNotMatch(JSON.stringify(privateHistory), /PRIVATE-/);
    await browse({ action: 'close_tab', tabId: privateTab });
    const heldUrl = entityFixture.url + '/hold.html';
    const heldTab = await browse({ action: 'open', url: heldUrl });
    const heldNetwork = args => browse({ action: 'network', tabId: heldTab.tabId, ...args });
    const holding = await waitForAnalysis(async () => (await heldNetwork({})).rows?.find(row => row.u.endsWith('/held-entity') && row.s === 200 && row.st === 'run'),
      'held HTTP entity started');
    await control(host, heldTab.tabId, heldUrl, 'stop-automation');
    assert.equal(entityFixture.releaseHeld(), true);
    await control(host, heldTab.tabId, heldUrl, 'resume');
    const afterStop = await waitForAnalysis(() => heldNetwork({ id: holding.id, inspection: { op: 'read', view: 'source-hex' } })
      .catch(() => false), 'held entity after Stop and return');
    assert.equal(afterStop.records[0].body.status, 'unavailable');
    assert.equal(afterStop.records[0].bodyEvidence, undefined);
    await browse({ action: 'close_tab', tabId: heldTab.tabId });
    {
      const ws = await browse({ action: 'open', url: fixture.url + '/socket-unicode.html' });
      await waitForAnalysis(async () => {
        const list = await browse({ action: 'network', tabId: ws.tabId });
        const socket = list.rows?.find(row => row.ty === 'websocket');
        if (!socket) return false;
        const result = await browse({ action: 'network', tabId: ws.tabId, id: socket.id, inspection: { op: 'read' } });
        const body = result.records[0].body;
        if (body.status === 'unavailable') return false;
        assert.equal(body.codec, 'socketio', JSON.stringify(body));
        assert.deepEqual(body.value.data, ['sample', { account: '[redacted]', value: '한글' }]);
        return true;
      }, 'masked Socket.IO echo');
      await browse({ action: 'close_tab', tabId: ws.tabId });
    }
    const binaryUrl = fixture.url + '/socket-binary.html';
    const ws = await browse({ action: 'open', url: binaryUrl });
    const socketNetwork = args => browse({ action: 'network', tabId: ws.tabId, ...args });
    const late = await verifySocketInspection(socketNetwork, fixture);
    const lateRead = { id: late, inspection: { op: 'read' } };
    await assert.rejects(host.execute({ action: 'network', tabId: ws.tabId, ...lateRead }, { ...caller, sessionId: 'foreign' }),
      { code: 'FOREIGN_TAB' });
    const other = await network({ inspection: { op: 'search', body: socketCanary } });
    assert.deepEqual(other.matches, []);
    await control(host, ws.tabId, binaryUrl, 'stop-automation');
    assert.equal(fixture.sendLateSocketSample(), 1);
    await waitForAnalysis(() => fixture.lateReceipts === 1, 'socket received under Stop');
    await assert.rejects(socketNetwork(lateRead), { code: 'AUTOMATION_PAUSED' });
    await control(host, ws.tabId, binaryUrl, 'resume');
    await waitForAnalysis(() => socketNetwork(lateRead).catch(() => false), 'inspection after Stop and return');
    assert.equal((await socketNetwork(lateRead)).records[0].body.status, 'unavailable');
    assert.equal((await socketNetwork({ id: late, body: true })).recv, 0);
    await browse({ action: 'close_tab', tabId: ws.tabId });
    const handed = await browse({ action: 'open', url: binaryUrl });
    const handedNetwork = args => browse({ action: 'network', tabId: handed.tabId, ...args });
    const handoffId = await waitForAnalysis(async () => (await handedNetwork({})).rows?.find(row => row.u.endsWith('/socket/late') && row.s === 101)?.id,
      'handoff socket connected');
    await browse({ action: 'handoff', tabId: handed.tabId });
    assert.equal(fixture.sendLateSocketSample(), 1);
    await waitForAnalysis(() => fixture.lateReceipts === 2, 'socket received during handoff');
    await assert.rejects(handedNetwork({ id: handoffId, inspection: { op: 'read' } }), { code: 'PRIVATE_HANDOFF' });
    await control(host, handed.tabId, binaryUrl, 'resume');
    await waitForAnalysis(() => handedNetwork({ id: handoffId }).catch(() => false), 'network after handoff and return');
    assert.equal((await handedNetwork({ id: handoffId, body: true })).recv, 0);
    await browse({ action: 'close_tab', tabId: handed.tabId });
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
    await headerFixture.close();
    await entityFixture.close();
    await protobufFixture.close();
    await handoffFixture.close();
  }
}
