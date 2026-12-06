import test from 'node:test';
import assert from 'node:assert/strict';
import { DevToolsRecorder } from '../../src/browser/devtools.mjs';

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
  record('Page.navigationStarted', { frameId: 'root', navigationId: 'initial' });
  request('a', 'previous', { navigationId: 'initial', cause: 'TYPE_DOCUMENT' });
  request('b', 'preload');
  context('old');
  record('Page.navigationCommitted', { frameId: 'root', navigationId: 'initial' });
  request('c', 'late');
  record('Page.navigationStarted', { frameId: 'root', navigationId: 'next' });
  request('d', 'unmatched', { navigationId: 'unmatched', cause: 'TYPE_DOCUMENT' });
  record('Runtime.executionContextDestroyed', { executionContextId: 'old' });
  context('new');
  record('Page.navigationCommitted', { frameId: 'root', navigationId: 'next' });
  request('e', 'bundle.js?token=CANARY');
  for (const id of ['a', 'b', 'c', 'd', 'e']) finish(id);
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
  assert.deepEqual(captured.network.map(row => row.provenance.document), [1, undefined, 1, undefined, 2]);
  assert.deepEqual(captured.console.map(row => row.provenance), [
    { scope: 'page', frame: 1, document: 2 }, { scope: 'page', frame: 1, document: 2 },
    { scope: 'subframe', frame: 2, document: 3 },
  ]);
  const [error, message] = captured.console;
  assert.deepEqual(error.stack.map(({ line, column }) => [line, column]), [[1, 23], [2, 7]]);
  assert.equal(error.location.column, 23);
  assert.equal(message.location.column, 34);
  assert.equal(message.stack, undefined);
  assert.equal(captured.scripts.get('1:' + error.stack[0].urlKey)[0].row, captured.network[4]);
  assert.doesNotMatch(JSON.stringify([...captured.scripts, ...captured.console]), /CANARY|navigationId/);
  const browse = recorder.consoleRows({ limit: 30 });
  assert.doesNotMatch(JSON.stringify(browse), /provenance|urlKey|received|executionContextId/);
  assert.match(JSON.stringify(browse), /fixture\.test\/bundle\.js\?token=/);
});
