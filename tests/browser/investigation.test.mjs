import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { AnalysisExporter } from '../../src/browser/analysis/export.mjs';
import { DevToolsRecorder } from '../../src/browser/devtools/recorder.mjs';
import { PrivacyWindows } from '../../src/browser/devtools/privacy.mjs';
import { generatedScriptBytes } from '../../src/browser/devtools/reads.mjs';
import { Investigation } from '../../src/browser/analysis/investigation.mjs';
import { resolveOperatorMap } from '../../src/browser/analysis/source-maps.mjs';
import { INVESTIGATION_LIMITS, validateAnalysisArgs } from '../../src/shared/analysis/contract.mjs';
import { fail } from '../../src/shared/contract.mjs';
import { connectionPaths } from '../../src/shared/paths.mjs';
import { isProtectedInternalPath } from '../../src/shared/preferences.mjs';
import { generatedColumn, installOperatorMap, operatorMap, originalPosition, sourceBytes } from '../fixtures/investigation.mjs';

test('Firefox evidence binds a matching navigation and holds a request’s document across a late completion', () => {
  const recorder = new DevToolsRecorder(() => 'automation', () => 'iframe');
  const record = (method, args = {}) => recorder.recordJuggler(method, args);
  const request = (requestId, url, extra) => record('Network.requestWillBeSent', {
    requestId, url: 'http://fixture.test/' + url, frameId: 'root', cause: 'TYPE_SCRIPT', ...extra,
  });
  const finish = requestId => record('Network.requestFinished', { requestId });
  const context = (executionContextId, frameId = 'root') => record('Runtime.executionContextCreated', {
    executionContextId, auxData: { frameId, name: '' },
  });
  record('Page.frameAttached', { frameId: 'root' });
  request('a', 'previous', { navigationId: 'initial', cause: 'TYPE_DOCUMENT' });
  record('Page.navigationStarted', { frameId: 'root', navigationId: 'initial' });
  request('b', 'preload');
  context('old');
  record('Page.navigationCommitted', { frameId: 'root', navigationId: 'initial' });
  request('c', 'late');
  record('Page.navigationStarted', { frameId: 'root', navigationId: 'next' });
  request('d', 'unmatched', { navigationId: 'unmatched', cause: 'TYPE_DOCUMENT' });
  record('Runtime.executionContextDestroyed', { executionContextId: 'old' });
  context('new');
  record('Page.navigationCommitted', { frameId: 'root', navigationId: 'next' });
  request('previous-redirect', 'previous-redirect', { redirectedFrom: 'a', navigationId: 'initial', cause: 'TYPE_DOCUMENT' });
  request('e', 'bundle.js?token=CANARY');
  for (const id of ['a', 'b', 'c', 'd', 'previous-redirect', 'e']) finish(id);
  record('Page.uncaughtError', { frameId: 'root', message: 'Error: fixture',
    stack: 'boom@http://fixture.test/bundle.js?token=CANARY:1:23\n@http://fixture.test/bundle.js?token=CANARY:2:7\n',
    location: { url: 'http://fixture.test/bundle.js?token=CANARY', lineNumber: 0, columnNumber: 22 } });
  record('Runtime.console', { executionContextId: 'new', type: 'log', args: [{ value: 'called' }],
    location: { url: 'http://fixture.test/bundle.js?token=CANARY', lineNumber: 0, columnNumber: 33 } });
  record('Page.frameAttached', { frameId: 'child', parentFrameId: 'root' });
  context('child', 'child');
  record('Page.navigationCommitted', { frameId: 'child' });
  record('Page.uncaughtError', { frameId: 'child', message: 'iframe' });
  const captured = recorder.investigationSnapshot({ bodies: false, sources: true, maxRows: 200 });
  assert.deepEqual(captured.network.map(row => row.provenance.document), [1, undefined, 1, undefined, 1, 2]);
  assert.deepEqual(captured.console.map(row => row.provenance), [
    { scope: 'page', frame: 1, document: 2 }, { scope: 'page', frame: 1, document: 2 },
    { scope: 'subframe', frame: 2, document: 3 },
  ]);
  const [error, message] = captured.console;
  assert.deepEqual(error.stack.map(({ line, column }) => [line, column]), [[1, 23], [2, 7]]);
  assert.equal(error.location.column, 23);
  assert.equal(message.location.column, 34);
  assert.equal(message.stack, undefined);
  assert.equal(captured.scripts.get('1:' + error.stack[0].urlKey)[0].row, captured.network[5]);
  assert.doesNotMatch(JSON.stringify([...captured.scripts, ...captured.console]), /CANARY|navigationId/);
  const browse = recorder.consoleRows({ limit: 30 });
  assert.doesNotMatch(JSON.stringify(browse), /provenance|urlKey|received|executionContextId/);
  assert.match(JSON.stringify(browse), /fixture\.test\/bundle\.js\?token=/);
});

function fixture(root = null) {
  const connection = new AbortController();
  const page = { id: 't1', owner: 'owner', profile: { id: 'ctx1' }, connected: true, driver: {}, presentation: {
    mode: 'automation', generation: 1,
    assertObservable() { if (this.mode !== 'automation') fail('PRIVATE_HANDOFF', 'Private'); },
  } };
  let sharedOpen = true;
  const privacy = new PrivacyWindows(() => sharedOpen);
  const recorder = new DevToolsRecorder(() => page.presentation.mode, () => 'shared_worker', privacy);
  page.devtools = recorder;
  const manager = new Investigation(root);
  const owned = () => page;
  const caller = { sessionId: page.owner, signal: connection.signal };
  const record = (method, args) => recorder.recordJuggler(method, args);
  record('Page.frameAttached', { frameId: 'frame' });
  record('Runtime.executionContextCreated', { executionContextId: 'context', auxData: { frameId: 'frame', name: '' } });
  record('Page.navigationCommitted', { frameId: 'frame', url: 'https://fixture.test/document' });
  const prepare = (id, { mime = 'application/json', url = 'https://fixture.test/' + id, cause = 'TYPE_FETCH',
    method = 'POST', post = { ordinary: 'value', password: 'CANARY' }, status = 200 } = {}) => {
    const bytes = Buffer.from(JSON.stringify(post));
    record('Network.requestWillBeSent', { requestId: id, frameId: 'frame', url, cause, method,
      postData: bytes.toString('base64'), headers: [
        { name: 'content-type', value: 'application/json' }, { name: 'content-length', value: String(bytes.length) },
      ] });
    record('Network.responseReceived', { requestId: id, status, headers: [{ name: 'content-type', value: mime }] });
  };
  const finish = requestId => record('Network.requestFinished', { requestId });
  const capture = (options = {}, signal) => manager.capture(validateAnalysisArgs({ action: 'snapshot', tabId: page.id, ...options }), owned, caller, signal);
  const read = (args, owner = page.owner) => manager.read(validateAnalysisArgs(args), owned, owner);
  const list = (snapshotId, kind = 'network', options = {}) => read({ action: 'list', snapshotId, kind, ...options });
  return { page, recorder, manager, prepare, finish, capture, read, list, record, connection, owned, caller,
    setWorkerGate(open) { sharedOpen = open; recorder.boundary(); manager.invalidate(page); } };
}

test('snapshot detail preserves separately reported Set-Cookie flags without cookie or scope values', async () => {
  const f = fixture();
  f.prepare('settings');
  f.record('Network.responseReceived', { requestId: 'settings', status: 200, headers: [
    { name: 'Set-Cookie', value: 'private_name=SECRET; Path=/PRIVATE; Secure; SameSite=None' },
    { name: 'set-cookie', value: 'other=SECRET; HttpOnly; Expires=Tue, 07 Aug 2030 12:00:00 GMT; Domain=PRIVATE' },
    { name: 'set-cookie', value: 'folded=SECRET, second=SECRET; Secure' },
  ] });
  f.finish('settings');
  const { snapshotId } = await f.capture();
  const id = f.list(snapshotId).rows[0].id;
  const detail = f.read({ action: 'get', snapshotId, id });
  assert.deepEqual(detail.setCookieAttributes, { rows: [{ path: true, secure: true, samesite: 'none' },
    { httponly: true, expires: true, domain: true }], omitted: 1 });
  assert.doesNotMatch(JSON.stringify(detail), /private_name|SECRET|PRIVATE/);
});

test('socket snapshots freeze frame counts and masked samples across close, selection and privacy changes', async () => {
  const f = fixture();
  const emit = (name, params = {}) => f.record('Page.webSocket' + name, { wsid: 'ws1', ...params });
  const base = Date.now();
  emit('Created', { requestURL: 'wss://fixture.test/socket?token=SECRET', timestamp: base });
  emit('Opened', { timestamp: base + 1 });
  for (let i = 0; i < 12; i++) emit('FrameReceived', { opcode: 1, data: '{"visible":"hello","token":"SECRET"}' });
  const { snapshotId } = await f.capture({ bodies: true });
  const { rows } = f.list(snapshotId, 'websocket', { filter: { text: 'hello' } });
  assert.equal(rows.length, 1);
  const id = rows[0].id;
  const get = () => f.read({ action: 'get', snapshotId, id });
  assert.equal(get().openedAt, base + 1);
  assert.equal(get().closedAt, null);
  assert.equal(get().received, 12);
  assert.equal(get().omittedFrames, 2);
  assert.equal(get().frames.length, 10);
  assert.match(get().frames[0].text, /redacted/);
  assert.doesNotMatch(JSON.stringify(get()), /SECRET/);
  const selected = bodies => f.manager.selection({ snapshotId, evidenceIds: [id], bodies }, f.owned, f.caller.sessionId);
  assert.equal(selected(false).index.websocket[0].frames[0].text, undefined);
  assert.equal(selected(true).counts.webSocketFrames, 10);
  emit('Closed', { timestamp: base + 50, error: 'SECRET' });
  assert.equal(get().closedAt, null);
  const after = await f.capture();
  const closed = f.list(after.snapshotId, 'websocket').rows[0];
  assert.equal(closed.closedAt, base + 50);
  assert.equal(closed.closeError, 'engine-error');
  f.page.presentation.mode = 'draining';
  assert.throws(get);
});

test('a live network id freezes one masked request beyond the full snapshot row limit', async () => {
  const f = fixture();
  const reads = [];
  f.page.driver.jugglerResponseBody = async id => {
    reads.push(id);
    return { base64body: Buffer.from('{"visible":"value","token":"CANARY"}').toString('base64') };
  };
  for (let i = 0; i < 205; i++) {
    f.prepare('row-' + i);
    f.finish('row-' + i);
  }
  f.prepare('running');
  const rows = f.recorder.networkRows({ limit: 10, filter: '/row-0' }).rows;
  assert.equal(rows.find(row => row.u.endsWith('/row-0')).id, 'n1');
  const captured = await f.capture({ networkId: 'n1', bodies: true });
  assert.deepEqual(captured.counts, { network: 1, console: 0 });
  assert.equal(captured.coverage.selection, 'selected-http');
  assert.equal(captured.publishable, true);
  assert.deepEqual(reads, ['row-0']);
  const { snapshotId, evidenceId: id } = captured;
  assert.equal(f.read({ action: 'get', snapshotId, id }).url, 'https://fixture.test/row-0');
  const body = f.read({ action: 'get', snapshotId, id, view: 'responseBody' });
  assert.equal(body.body.visible, 'value');
  assert.doesNotMatch(JSON.stringify(body), /CANARY/);
  await assert.rejects(f.capture({ networkId: 'n206' }), { code: 'UNKNOWN_ENTRY' });
  f.page.presentation.mode = 'native-handoff';
  f.recorder.boundary();
  f.finish('running');
  f.page.presentation.mode = 'automation';
  f.recorder.boundary();
  await assert.rejects(f.capture({ networkId: 'n206' }), { code: 'UNKNOWN_ENTRY' });
  await assert.rejects(f.capture({ networkId: 'n999999' }), { code: 'UNKNOWN_ENTRY' });
  await assert.rejects(f.capture({ networkIds: ['n1', 'n206'], bodies: true }), { code: 'UNKNOWN_ENTRY' });
  assert.deepEqual(reads, ['row-0']);
  const batch = await f.capture({ networkIds: ['n205', 'n1'], bodies: true });
  const get = id => f.read({ action: 'get', snapshotId: batch.snapshotId, id });
  assert.deepEqual(batch.evidenceIds.map(id => get(id).url), ['https://fixture.test/row-204', 'https://fixture.test/row-0']);
  assert.deepEqual(reads, ['row-0', 'row-204', 'row-0']);
  f.page.profile.temporary = true;
  assert.equal((await f.capture({ networkId: 'n1' })).publishable, false);
});

test('investigation pagination is stable after recorder eviction and cursor filters are normalized', async () => {
  const f = fixture();
  for (let i = 0; i < 205; i++) {
    f.prepare('item-' + i, { mime: 'text/plain' });
    f.finish('item-' + i);
  }
  await pause(5);
  f.prepare('incomplete');
  f.page.presentation.mode = 'draining';
  f.recorder.boundary();
  f.prepare('withheld');
  f.page.presentation.mode = 'automation';
  f.recorder.boundary();
  await pause(5);
  const s = await f.capture();
  assert.deepEqual(s.counts, { network: 200, console: 0 });
  assert.equal(s.coverage.incomplete, 1);
  assert.equal(s.coverage.omitted.network, 5);
  assert.equal(s.coverage.withheld.network, 1);
  const filter = { path: '/ITEM', method: 'post', status: '2XX', type: 'FETCH' };
  const result = f.list(s.snapshotId, 'network', { limit: 100, filter });
  assert.equal(result.rows.length, 100);
  assert.match(result.rows[0].url, /item-5$/);
  assert.ok(result.next);
  assert.throws(() => f.list(s.snapshotId, 'network', { cursor: result.next, filter: { path: 'other' } }), { code: 'INVALID_ARGUMENT' });
  const second = f.list(s.snapshotId, 'network', { limit: 100, cursor: result.next,
    filter: { type: 'fetch', status: '2xx', method: 'POST', path: '/item' } });
  assert.match(second.rows[0].url, /item-105$/);
  assert.equal(second.next, null);

  for (let i = 0; i < 1002; i++) {
    f.prepare('later-' + i, { mime: 'text/plain' });
    f.finish('later-' + i);
  }
  assert.deepEqual(f.list(s.snapshotId, 'network', { limit: 100, filter }), result);
  const later = await f.capture();
  assert.ok(later.coverage.dropped.network > 0);
  assert.throws(() => f.list(later.snapshotId, 'network', { cursor: result.next, filter }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => f.read({ action: 'get', snapshotId: later.snapshotId, id: result.rows[0].id }), { code: 'UNKNOWN_ENTRY' });
  assert.throws(() => f.read({ action: 'get', snapshotId: s.snapshotId, id: result.rows[0].id }, 'other-owner'), { code: 'SNAPSHOT_UNAVAILABLE' });
  for (let i = 0; i < 2; i++) assert.deepEqual((await f.capture()).evicted, []);
  assert.deepEqual((await f.capture()).evicted, [s.snapshotId]);
  assert.throws(() => f.list(s.snapshotId), { code: 'SNAPSHOT_EVICTED' });
  assert.throws(() => f.read({ action: 'list', kind: 'network', snapshotId: s.snapshotId }, 'other-owner'), { code: 'SNAPSHOT_UNAVAILABLE' });
});

test('investigation preserves masked structural evidence and separates missing measurements and body data', async () => {
  const f = fixture();
  const body = { value: 0, deep: [{ info: 'normal' }], token: 'SECRET_JSON' };
  f.page.driver.jugglerResponseBody = async () => ({ base64body: Buffer.from(JSON.stringify(body)).toString('base64') });
  f.prepare('before', { post: { details: [1], secret: 'SECRET_JSON' } });
  f.finish('before');
  const a = await f.capture({ bodies: true });
  const before = f.list(a.snapshotId).rows[0].id;
  const search = text => f.list(a.snapshotId, 'network', { filter: { text } });
  assert.deepEqual(search('NoRmAl').rows.map(row => row.id), [before]);
  assert.equal(search('details').total, 1);
  assert.equal(search('Content-TYPE').total, 1);
  assert.equal(search('SECRET_JSON').total, 0);
  assert.equal(search('[redacted]').total, 0);
  assert.equal(search('normal').searchScope, 'retained-masked-evidence');
  body.value = 'text';
  delete body.deep;
  f.prepare('after', { post: { details: [1, 2], secret: 'SECRET_JSON' }, status: 422 });
  f.finish('after');
  const b = await f.capture({ bodies: true });
  const after = f.list(b.snapshotId, 'network', { filter: { status: 422 } }).rows[0].id;
  const compare = f.read({ action: 'compare', before: { snapshotId: a.snapshotId, id: before }, after: { snapshotId: b.snapshotId, id: after } });
  assert.deepEqual(compare.status, { before: 200, after: 422, changed: true });
  assert.ok(compare.requestShape.changes.some(change => change.path === '/details' && change.after.length === 2));
  assert.ok(compare.responseShape.changes.some(change => change.path === '/value' && change.after.type === 'string'));
  assert.ok(compare.responseShape.changes.some(change => change.path === '/deep' && change.after === null));
  assert.equal(compare.timings.ttfbMs, undefined);
  assert.equal(compare.timings.elapsedMs.before >= 0, true);
  assert.doesNotMatch(JSON.stringify(compare), /SECRET_JSON|normal/);
  const oldBody = f.read({ action: 'get', snapshotId: a.snapshotId, id: before, view: 'responseBody' });
  assert.deepEqual(oldBody.body, { value: 0, deep: [{ info: 'normal' }], token: '[redacted]' });
  const noBodies = await f.capture();
  const missing = f.list(noBodies.snapshotId).rows[0].id;
  const noComparison = f.read({ action: 'compare', before: { snapshotId: a.snapshotId, id: before }, after: { snapshotId: noBodies.snapshotId, id: missing } });
  assert.deepEqual(noComparison.responseShape, { status: 'unavailable', before: 'available', after: 'unavailable' });
});

test('snapshot byte limits evict only after a successful capture', async () => {
  const f = fixture();
  const recorder = f.recorder.investigationSnapshot.bind(f.recorder);
  for (let i = 0; i < 200; i++) {
    f.prepare('budget-' + i, { mime: 'text/plain' });
    f.finish('budget-' + i);
  }
  const withBodies = (size, both = false) => {
    f.recorder.investigationSnapshot = args => {
      const snapshot = recorder(args);
      const body = { body: JSON.stringify('x'.repeat(size)) };
      for (const row of snapshot.network) {
        row.requestJson = body;
        if (both) row.responseJson = body;
      }
      return snapshot;
    };
  };
  withBodies(15500);
  const first = await f.capture();
  const second = await f.capture();
  assert.deepEqual(second.evicted, []);
  withBodies(15500, true);
  await assert.rejects(f.capture(), { code: 'ANALYSIS_LIMIT' });
  assert.equal(f.list(first.snapshotId).total, 200);
  assert.equal(f.list(second.snapshotId).total, 200);
  withBodies(15500);
  assert.deepEqual((await f.capture()).evicted, [first.snapshotId]);
});

test('investigation cancels body reads at privacy, dialog, navigation and connection boundaries', async () => {
  for (const [code, interrupt] of [
    ['AUTOMATION_PAUSED', f => { f.page.paused = 'explicit-stop'; f.manager.invalidate(f.page); }],
    ['PRIVATE_HANDOFF', f => f.setWorkerGate(false)],
    ['DIALOG_OPEN', f => { f.page.dialog = {}; f.manager.invalidate(f.page); }],
    ['PRESENTATION_CHANGED', f => f.manager.invalidate(f.page, { navigation: true })],
    ['CLOSED_TAB', f => { f.page.connected = false; f.manager.invalidate(f.page); }],
    ['ABORTED', (_f, request) => request.abort()],
    ['CONNECTION_CLOSED', f => f.connection.abort()],
  ]) {
    const f = fixture();
    f.recorder.recordRdp('available', 'console-message', { arguments: ['profile worker log'] }, 'shared_worker');
    f.prepare('hold');
    f.finish('hold');
    const first = await f.capture();
    const entered = Promise.withResolvers();
    const request = new AbortController();
    f.page.driver.jugglerResponseBody = (_id, signal) => {
      entered.resolve(signal);
      return new Promise(() => {});
    };
    const refusal = assert.rejects(f.capture({ bodies: true }, request.signal), { code });
    const delivery = await entered.promise;
    await assert.rejects(f.capture(), { code: 'ANALYSIS_BUSY' });
    interrupt(f, request);
    if (code === 'PRIVATE_HANDOFF') assert.throws(() => f.list(first.snapshotId), { code });
    await refusal;
    assert.ok(delivery.aborted);
    f.page.paused = null;
    f.setWorkerGate(true);
    const closed = code === 'CLOSED_TAB';
    if (closed) assert.throws(() => f.list(first.snapshotId), { code: 'SNAPSHOT_UNAVAILABLE' });
    else if (code !== 'CONNECTION_CLOSED') assert.equal(f.list(first.snapshotId, 'console').rows.length, 1);
  }
});

test('operator source-map reads check full bytes, malformed mappings, identity and bounds', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-investigation-unit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const map = await installOperatorMap(root);
  const position = { line: 1, column: generatedColumn };
  const resolve = (bytes = sourceBytes, check = () => {}) => resolveOperatorMap({
    dataRoot: root, bytes, contentType: 'application/javascript; charset=utf-8', positions: [position], check,
  });
  const mapped = (await resolve()).results.get(position);
  assert.deepEqual(mapped.original, originalPosition);
  assert.doesNotMatch(JSON.stringify(mapped), /MAP_SECRET/);
  const different = Buffer.concat([sourceBytes, Buffer.from(' ')]);
  assert.equal((await resolve(different)).status, 'map-unavailable');
  assert.equal((await resolve(different)).provenance.sha256, createHash('sha256').update(different).digest('hex'));
  for (const mappings of ['///////A', 'AAAA,', 'AACA,DAAA', 'AAAA,ACAA', 'AAA']) {
    await fs.writeFile(map, JSON.stringify({ ...operatorMap, mappings }));
    assert.equal((await resolve()).status, 'invalid-map', mappings);
  }
  await fs.truncate(map, INVESTIGATION_LIMITS.mapBytes + 1);
  assert.equal((await resolve()).status, 'over-limit');
  await installOperatorMap(root);
  await assert.rejects(resolve(sourceBytes, () => fail('ABORTED', 'Capture invalidated after file lookup')), { code: 'ABORTED' });
  const hardlink = path.join(root, 'second-link');
  await fs.link(map, hardlink);
  assert.equal((await resolve()).status, 'map-unavailable');
  await fs.unlink(hardlink);
  const moved = path.join(root, 'moved');
  await fs.rename(path.dirname(map), moved);
  await fs.symlink(moved, path.dirname(map), 'junction');
  assert.equal((await resolve()).status, 'map-unavailable');
  assert.ok(isProtectedInternalPath(map, { dataRoot: root }));
  await fs.unlink(path.dirname(map));

  const oversized = { jugglerResponseBody: async () => ({ base64body: Buffer.alloc(17).toString('base64') }) };
  assert.deepEqual(await generatedScriptBytes(oversized, { requestId: 'script' }, 16), { status: 'over-limit' });
  const truncated = { jugglerResponseBody: async () => ({ base64body: 'YQ==', truncated: true }) };
  assert.deepEqual(await generatedScriptBytes(truncated, { requestId: 'script' }, 16), { status: 'source-unavailable' });
});

test('snapshot publication checks membership, temporary sessions and privacy after staging writes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-investigation-unit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const channel = randomUUID();
  const paths = connectionPaths(root, channel);
  await fs.mkdir(paths.directory, { recursive: true });
  const f = fixture(root);
  f.prepare('report');
  f.finish('report');
  const { snapshotId } = await f.capture();
  const id = f.list(snapshotId).rows[0].id;
  const args = { action: 'report', op: 'export', snapshotId, evidenceIds: [id] };
  const exporter = new AnalysisExporter({ dataRoot: root, channel, engine: 'camoufox' });
  const publish = () => exporter.export(args, f.caller, undefined, f.owned,
    selected => f.manager.selection(selected, f.owned, f.caller.sessionId));
  f.page.profile.temporary = true;
  await assert.rejects(publish(), { code: 'ANALYSIS_TEMPORARY_SESSION' });
  assert.equal(f.list(snapshotId).rows[0].id, id);
  f.page.profile.temporary = false;
  const writeFile = fs.writeFile;
  let entered = Promise.withResolvers(), release = Promise.withResolvers();
  const mock = t.mock.method(fs, 'writeFile', async (file, content) => {
    await writeFile(file, content);
    if (String(content).includes('"coverage"')) {
      entered.resolve();
      await release.promise;
    }
  });
  syncBuiltinESMExports();
  try {
    for (const code of ['PRIVATE_HANDOFF', 'PRESENTATION_CHANGED', 'SNAPSHOT_EVICTED']) {
      const refused = assert.rejects(publish(), { code });
      await Promise.race([entered.promise, refused.then(() => assert.fail('Report ended before staging evidence'))]);
      if (code === 'PRIVATE_HANDOFF') {
        f.page.presentation.mode = 'draining';
        exporter.invalidate(f.page);
        f.page.presentation.mode = 'automation';
      } else if (code === 'PRESENTATION_CHANGED') {
        f.manager.invalidate(f.page, { navigation: true });
        exporter.invalidate(f.page);
      } else {
        for (let i = 0; i < 4; i++) await f.capture();
      }
      release.resolve();
      await refused;
      assert.deepEqual(await fs.readdir(paths.analysis), []);
      entered = Promise.withResolvers();
      release = Promise.withResolvers();
    }
  } finally {
    release.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('navigation cancels operator file work without changing completed snapshots', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-investigation-unit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const filename = await installOperatorMap(root);
  const f = fixture(root);
  const url = 'https://fixture.test/app.js';
  f.prepare('bundle', { url, mime: 'application/javascript; charset=utf-8', cause: 'TYPE_SCRIPT', method: 'GET' });
  f.finish('bundle');
  f.record('Page.uncaughtError', { frameId: 'frame', message: 'example failure',
    stack: 'crash@' + url + ':1:' + generatedColumn });
  f.page.driver.jugglerResponseBody = async () => ({ base64body: sourceBytes.toString('base64') });
  const stable = await f.capture({ sources: true });
  const original = fs.open;
  const reached = Promise.withResolvers(), continueOpening = Promise.withResolvers();
  let file;
  const mock = t.mock.method(fs, 'open', async (...args) => {
    file = await original(...args);
    if (args[0] === filename) {
      reached.resolve();
      await continueOpening.promise;
    }
    return file;
  });
  syncBuiltinESMExports();
  try {
    const pending = assert.rejects(f.capture({ sources: true }), { code: 'PRESENTATION_CHANGED' });
    await Promise.race([reached.promise, pending.then(() => assert.fail('Capture ended before the open'))]);
    f.manager.invalidate(f.page, { navigation: true });
    await pending;
    continueOpening.resolve();
    const row = f.list(stable.snapshotId, 'console').rows[0];
    const detail = f.read({ action: 'get', snapshotId: stable.snapshotId, id: row.id });
    assert.deepEqual(detail.frames[0].mapping.original, originalPosition);
  } finally {
    continueOpening.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  for (let attempts = 0; file?.fd !== -1 && attempts < 20; attempts++) await pause(5);
  assert.equal(file?.fd, -1);
});
