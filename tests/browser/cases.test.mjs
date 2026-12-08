import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sessionArchive } from '../fixtures/session-archive.mjs';
import { AnalysisExporter } from '../../src/browser/analysis/export.mjs';
import { Cases } from '../../src/browser/analysis/cases.mjs';
import { DevToolsRecorder } from '../../src/browser/devtools/recorder.mjs';
import { Investigation } from '../../src/browser/analysis/investigation.mjs';
import { validateAnalysisArgs } from '../../src/shared/analysis/contract.mjs';
import { recordIdentifiers } from '../../src/shared/analysis/case-logic.mjs';
import { readReport, verifyReport } from '../../src/shared/analysis/case-report.mjs';
import { projectAnalysisRecord, projectLists } from '../../src/shared/analysis/result-view.mjs';
import { fail } from '../../src/shared/contract.mjs';
import { connectionPaths } from '../../src/shared/paths.mjs';
import { isProtectedInternalPath } from '../../src/shared/preferences.mjs';

const OWNER = 'owner';

function tab(id, profile = { id: 'ctx1' }, correlationHeaders) {
  const page = { id, owner: OWNER, profile, connected: true, driver: {}, presentation: { mode: 'automation', generation: 1,
    assertObservable() { if (this.mode !== 'automation') fail('PRIVATE_HANDOFF', 'Private'); } } };
  page.devtools = new DevToolsRecorder(() => page.presentation.mode, () => 'iframe', undefined, undefined, correlationHeaders);
  const bodies = new Map();
  page.driver.jugglerResponseBody = async requestId => ({ base64body: Buffer.from(bodies.get(requestId) ?? '').toString('base64') });
  const record = (method, args) => page.devtools.recordJuggler(method, args);
  record('Page.frameAttached', { frameId: 'frame' });
  record('Runtime.executionContextCreated', { executionContextId: 'context-' + id, auxData: { frameId: 'frame', name: '' } });
  record('Page.navigationCommitted', { frameId: 'frame', url: 'https://app.test/' });
  const exchange = (requestId, { url, method = 'GET', status = 200, mime = 'application/json', body, post, responseHeaders = {} }) => {
    const bytes = post === undefined ? undefined : Buffer.from(JSON.stringify(post));
    record('Network.requestWillBeSent', { requestId, frameId: 'frame', url, method, cause: 'TYPE_FETCH', postData: bytes?.toString('base64'),
      headers: bytes ? [{ name: 'content-type', value: 'application/json' }, { name: 'content-length', value: String(bytes.length) }] : [] });
    record('Network.responseReceived', { requestId, status, headers: [{ name: 'content-type', value: mime },
      ...Object.entries(responseHeaders).map(([name, value]) => ({ name, value }))] });
    if (body !== undefined) bodies.set(requestId, typeof body === 'string' ? body : JSON.stringify(body));
    record('Network.requestFinished', { requestId });
  };
  const consoleError = message => record('Runtime.console', { executionContextId: 'context-' + id, type: 'error', args: [{ value: message }] });
  const handoff = action => {
    page.presentation.mode = 'native-handoff';
    page.devtools.boundary();
    action();
    page.presentation.mode = 'automation';
    page.devtools.boundary();
  };
  return { page, exchange, consoleError, handoff };
}

function harness(root) {
  const investigation = new Investigation(root);
  const cases = new Cases({ dataRoot: root, investigation });
  investigation.onDisposed = id => cases.onSnapshotDisposed(id);
  const pages = new Map();
  const owned = tabId => {
    const page = pages.get(tabId);
    if (!page || page.closed) fail('CLOSED_TAB', 'Unknown or closed tab');
    return page;
  };
  const caller = { sessionId: OWNER, signal: new AbortController().signal };
  const call = unchecked => {
    const args = validateAnalysisArgs(unchecked);
    if (args.action === 'case') return cases.caseOp(args, OWNER, owned);
    if (args.action === 'snapshot') return cases.snapshot(args, owned, caller);
    if (args.action === 'attach') return cases.attach(args, owned, OWNER);
    if (args.action === 'correlate') return cases.correlate(args, owned, OWNER);
    if (args.action === 'reproduce') return cases.reproduce(args, owned, OWNER);
    if (args.caseId && (args.action === 'compare' || args.action === 'get')) return cases[args.action](args, owned, OWNER);
    return investigation.read(args, owned, OWNER);
  };
  const close = item => {
    item.page.closed = true;
    investigation.invalidate(item.page, { dispose: true });
  };
  return { investigation, cases, owned, caller, call, close, add: item => pages.set(item.page.id, item.page) };
}

async function dataRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wb-cases-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ['analysis-inbox', 'analysis-scenarios']) await mkdir(path.join(root, directory));
  return root;
}

const jsonl = lines => lines.map(line => typeof line === 'string' ? line : JSON.stringify(line)).join('\n');

test('the recorder keeps correlation headers past the header budget and reports human-control windows', () => {
  const t1 = tab('t1', undefined, ['x-order-id', 'x-cookie-id']);
  t1.exchange('a', { url: 'https://app.test/api/a', status: 401, responseHeaders: { 'content-security-policy': 'x'.repeat(2500),
    'X-Request-Id': 'req-1', 'WWW-Authenticate': 'Bearer error="invalid_token", error_description="expired"',
    'X-Order-ID': 'work-193', 'X-Cookie-ID': 'secret-value' } });
  t1.handoff(() => t1.exchange('b', { url: 'https://app.test/api/b', responseHeaders: { 'x-request-id': 'req-private' } }));
  const snapshot = t1.page.devtools.investigationSnapshot({ maxRows: 200 });
  const row = snapshot.network.find(item => item.url.endsWith('/api/a'));
  assert.equal(row.correlation.response['x-request-id'], 'req-1');
  assert.deepEqual(row.correlation.response['www-authenticate'], { scheme: 'Bearer', error: 'invalid_token', error_description: 'expired' });
  assert.doesNotMatch(JSON.stringify(snapshot), /req-private/);
  assert.equal(snapshot.humanControlWindows.length, 1);
  assert.deepEqual(recordIdentifiers(row.correlation), ['req-1', 'work-193']);
  assert.deepEqual(row.correlation.response['x-cookie-id'], { status: 'masked' });
  assert.ok(snapshot.humanControlWindows[0].withheld.network >= 1);
  assert.doesNotMatch(JSON.stringify(t1.page.devtools.networkRows({ limit: 30 })), /correlation|req-1/);
});

test('a sign-in error during human control links the user report and operator log while the browser layer stays withheld', async t => {
  const root = await dataRoot(t);
  const h = harness(root);
  const t1 = tab('t1');
  h.add(t1);
  t1.exchange('config', { url: 'https://app.test/api/config', body: { ok: true }, responseHeaders: { 'x-request-id': 'cfg-1' } });
  let during;
  t1.handoff(() => {
    during = Date.now();
    t1.exchange('login', { url: 'https://app.test/api/session', method: 'POST', status: 503,
      post: { email: 'person@example.test', password: 'CANARY-PASSWORD' }, responseHeaders: { 'x-request-id': 'req-7f3c' } });
  });
  t1.page.base = { snapshotId: 's9', url: 'https://app.test/login?token=URL-SECRET',
    view: { lines: new Map([['a', 'heading "Sign-in failed"'], ['b', 'text "Request ID: req-7f3c"']]) } };
  const time = new Date(during).toISOString();
  await writeFile(path.join(root, 'analysis-inbox', 'login-incident.jsonl'), jsonl([
    { time, requestId: 'req-7f3c', method: 'POST', path: '/api/session?debug=1', status: 503, errorCode: 'AUTH-503',
      message: 'session store timeout for person@example.test', user: 'person', extra: 'ignored' },
    { time, requestId: 'someone-else', method: 'POST', path: '/api/session', status: 200 }, 'not json']));
  const { caseId } = h.call({ action: 'case', op: 'open', title: 'Sign-in fails' });
  const snapshot = await h.call({ action: 'snapshot', tabId: 't1', caseId, label: 'after-return' });
  assert.equal(snapshot.coverage.humanControlWindows.length, 1);
  const view = await h.call({ action: 'attach', caseId, view: { tabId: 't1', snap: 's9' } });
  await assert.rejects(h.call({ action: 'attach', caseId, view: { tabId: 't1', snap: 's8' } }), { code: 'STALE_VIEW' });
  await h.call({ action: 'attach', caseId, report: { requestId: 'req-7f3c', errorCode: 'AUTH-503' } });
  const log = await h.call({ action: 'attach', caseId, operatorLog: 'login-incident' });
  const search = text => h.call({ action: 'case', op: 'view', caseId, text });
  assert.ok(search('auth-503').matches.some(item => item.kind === 'operator-log' && item.file === 'login-incident'));
  assert.ok(search('AUTH-503').matches.some(item => item.kind === 'user-report'));
  assert.equal(search('CANARY-PASSWORD').total, 0);
  assert.deepEqual(log.lines.rejected, { 'invalid-json': 1 });
  assert.equal(log.refusedFields, 1);
  assert.equal(log.droppedFields, 1);
  const result = h.call({ action: 'correlate', caseId, clockSkewMs: 0 });
  assert.equal(result.placement, 'inside-window');
  assert.deepEqual(result.ledger.browserNetwork, { status: 'missing', code: 'withheld:human-control',
    evidence: [snapshot.coverage.humanControlWindows[0].id] });
  assert.equal(result.ledger.serverLog.status, 'matched');
  assert.deepEqual(result.ledger.browserView.evidence, [view.id]);
  const line = h.call({ action: 'get', caseId, id: result.ledger.serverLog.evidence[0] });
  assert.equal(line.fields.path, '/api/session');
  assert.match(line.fields.message, /\[email\]/);
  assert.doesNotMatch(JSON.stringify(h.call({ action: 'case', op: 'view', caseId })), /CANARY|person@example|URL-SECRET/);

  const second = h.call({ action: 'case', op: 'open', title: 'No server log' });
  await h.call({ action: 'attach', caseId: second.caseId, snapshotId: snapshot.snapshotId });
  await h.call({ action: 'attach', caseId: second.caseId, report: { requestId: 'req-7f3c' } });
  const unsupplied = h.call({ action: 'correlate', caseId: second.caseId });
  assert.equal(unsupplied.ledger.serverLog.status, 'not-supplied');
  assert.equal(unsupplied.ledger.browserNetwork.code, 'browser:no-match');
  assert.deepEqual(unsupplied.ledger.serverCause, { status: 'not-observable-by-browser', evidence: [] });
});

test('normal and failing sessions compare in one case and a published report verifies after tabs and connection close', async t => {
  const root = await dataRoot(t);
  const channel = randomUUID();
  await mkdir(connectionPaths(root, channel).directory, { recursive: true });
  const h = harness(root);
  const normal = tab('t1', { id: 'ctx1' }), failing = tab('t2', { id: 'ctx2' }), temporary = tab('t3', { id: 'ctx3', temporary: true });
  for (const item of [normal, failing, temporary]) h.add(item);
  normal.exchange('orders', { url: 'https://app.test/api/orders', body: { orders: [{ id: 1 }] }, responseHeaders: { 'x-request-id': 'ok-1' } });
  failing.exchange('orders', { url: 'https://app.test/api/orders', status: 500, body: { error: { code: 'ORDERS_SCOPE', message: 'scope' } },
    responseHeaders: { 'x-request-id': 'bad-1' } });
  failing.consoleError('orders failed 42');
  temporary.exchange('trace', { url: 'https://app.test/api/temporary-trace' });
  const { caseId } = h.call({ action: 'case', op: 'open', title: 'Orders missing' });
  const s1 = await h.call({ action: 'snapshot', tabId: 't1', caseId, label: 'normal', bodies: true });
  const s2 = await h.call({ action: 'snapshot', tabId: 't2', caseId, label: 'failure', bodies: true });
  const s3 = await h.call({ action: 'snapshot', tabId: 't3', caseId, label: 'temporary' });
  const n1 = h.call({ action: 'list', snapshotId: s1.snapshotId, kind: 'network' }).rows[0].id;
  const n2 = h.call({ action: 'list', snapshotId: s2.snapshotId, kind: 'network', filter: { errorCode: 'orders_scope' } }).rows[0].id;
  const mark = (id, text) => h.call({ action: 'case', op: 'mark', caseId, id, text });
  assert.throws(() => mark('other-case.n1', 'note'), { code: 'UNKNOWN_ENTRY' });
  assert.equal(mark(n1, 'check latency').marked, true);
  assert.equal(h.call({ action: 'case', op: 'unmark', caseId, id: n1 }).marked, false);
  assert.equal(mark(n2, 'review token=PRIVATE-MARKER').marked, true);
  assert.equal(h.call({ action: 'case', op: 'view', caseId, text: 'PRIVATE-MARKER' }).total, 0);
  assert.equal(h.call({ action: 'case', op: 'view', caseId, text: 'review' }).matches[0].id, n2);
  assert.equal(h.call({ action: 'get', caseId, id: n2 }).annotation.source, 'agent-authored');
  const before = { snapshotId: s1.snapshotId, id: n1 }, after = { snapshotId: s2.snapshotId, id: n2 };
  assert.throws(() => h.call({ action: 'compare', before, after }), { code: 'INVALID_ARGUMENT' });
  const record = h.call({ action: 'compare', caseId, before, after });
  assert.deepEqual(record.status, { before: 200, after: 500, changed: true });
  assert.deepEqual(record.errorCodes.after, ['ORDERS_SCOPE']);
  assert.equal(record.sameSession, false);
  const whole = h.call({ action: 'compare', caseId, scope: 'snapshots', before: { snapshotId: s1.snapshotId }, after: { snapshotId: s2.snapshotId } });
  assert.deepEqual(whole.requests.statusChanged.map(item => item.signature), ['GET /api/orders fetch']);
  assert.equal(whole.console.onlyAfter.length, 1);

  h.close(normal);
  assert.equal(h.call({ action: 'get', caseId, id: n1 }).status, 200);
  const exporter = new AnalysisExporter({ dataRoot: root, channel, engine: 'camoufox' });
  const publish = findings => exporter.publishCase(validateAnalysisArgs({ action: 'report', op: 'publish', caseId, findings }),
    h.caller, undefined, report => h.cases.publication(report, h.owned, OWNER));
  const temporaryRow = h.call({ action: 'list', snapshotId: s3.snapshotId, kind: 'network' }).rows[0].id;
  await assert.rejects(publish([{ kind: 'observation', claim: 'temporary', evidence: [temporaryRow] }]), { code: 'ANALYSIS_TEMPORARY_SESSION' });
  const { id: userReport } = await h.call({ action: 'attach', caseId, report: { errorCode: 'ORDERS_SCOPE' } });
  await assert.rejects(publish([{ kind: 'observation', claim: 'The user saw it', evidence: [userReport] }]), { code: 'FINDING_INVALID' });
  mark(temporaryRow, 'temporary note');
  await assert.rejects(publish([{ kind: 'observation', claim: 'source', evidence: [n2] }]), { code: 'ANALYSIS_TEMPORARY_SESSION' });
  h.close(temporary);
  assert.deepEqual(h.call({ action: 'case', op: 'view', caseId }).marks.map(item => item.id), [n2]);
  assert.equal(h.call({ action: 'case', op: 'view', caseId }).snapshots.find(item => item.snapshotId === s3.snapshotId).state, 'disposed');
  const published = await publish([
    { kind: 'observation', claim: 'The failing session got 500 with ORDERS_SCOPE', evidence: [record.id, n2] },
    { kind: 'inference', claim: 'The work account lacks the orders scope', evidence: [record.id, whole.id], confidence: 'medium' }]);
  assert.equal(published.verification, 'ok');
  const own = await readReport(root, channel, published.reportId);
  assert.match(own.files['report.md'], /## Marked HTTP records/);
  assert.doesNotMatch(own.files['report.md'], /PRIVATE-MARKER|temporary note/);
  assert.equal(verifyReport(own.files, own.location).status, 'ok');
  assert.doesNotMatch(Object.values(own.files).join('\n'), /temporary-trace|ctx3/);
  const library = path.join(root, 'analysis-library', published.reportId);
  await cp(path.join(connectionPaths(root, channel).analysis, published.reportId), library, { recursive: true });
  const other = await readReport(root, randomUUID(), published.reportId);
  assert.equal(other.location, 'library');
  assert.equal(verifyReport(other.files, 'library').recompute.status, 'match');
  await writeFile(path.join(library, 'har.json'), other.files['har.json'].replace('"log"', '"Log"'));
  const tampered = await readReport(root, randomUUID(), published.reportId);
  assert.equal(verifyReport(tampered.files, 'library').integrity.status, 'mismatch');
  for (const directory of ['analysis-library', 'analysis-inbox', 'analysis-scenarios']) {
    assert.ok(isProtectedInternalPath(path.join(root, directory, 'x.json'), { dataRoot: root }));
  }
});

test('large snapshot comparisons and correlations page their detail while sealed inputs still verify', async t => {
  const root = await dataRoot(t);
  const h = harness(root);
  const channel = randomUUID();
  await mkdir(connectionPaths(root, channel).directory, { recursive: true });
  const exporter = new AnalysisExporter({ dataRoot: root, channel, engine: 'camoufox' });
  t.after(() => exporter.close());
  const t1 = tab('t1');
  h.add(t1);
  const { caseId } = h.call({ action: 'case', op: 'open', title: 'Large incident' });
  const before = await h.call({ action: 'snapshot', tabId: 't1', caseId });
  for (let i = 0; i < 50; i++) {
    const suffix = String.fromCharCode(97 + Math.floor(i / 26), 97 + i % 26);
    t1.exchange('row-' + i, { url: 'https://app.test/fault/' + suffix + '/' + 'long-route/'.repeat(170),
      status: 503, responseHeaders: { 'x-request-id': 'incident-shared-id' } });
  }
  const after = await h.call({ action: 'snapshot', tabId: 't1', caseId });
  const comparison = h.call({ action: 'compare', caseId, scope: 'snapshots',
    before: { snapshotId: before.snapshotId }, after: { snapshotId: after.snapshotId } });
  assert.ok(comparison.requests.onlyAfter.length <= 5);
  assert.equal(comparison.omitted['requests.onlyAfter'], 50 - comparison.requests.onlyAfter.length);
  assert.ok(comparison.requests.onlyAfter[0].signatureClipped);
  assert.ok(Buffer.byteLength(JSON.stringify(comparison)) < 4096);
  const request = { action: 'get', caseId, id: comparison.id, section: 'requests.onlyAfter', limit: 2 };
  const first = h.call(request);
  assert.equal(first.total, 50);
  assert.equal(first.next, '2');
  assert.ok(first.rows[0].signature.length > 1800);
  const second = h.call({ ...request, cursor: first.next });
  assert.equal(second.next, '4');
  assert.notEqual(second.rows[0].signature, first.rows[0].signature);
  assert.throws(() => h.call({ ...request, cursor: '050' }), { code: 'INVALID_ARGUMENT' });
  const match = h.call({ action: 'case', op: 'view', caseId, text: '/fault', limit: 2 });
  assert.equal(match.total, 51);
  assert.equal(match.next, '2');
  const next = h.call({ action: 'case', op: 'view', caseId, text: '/fault', limit: 2, cursor: match.next });
  assert.notEqual(next.matches[0].id, match.matches[0].id);

  await h.call({ action: 'attach', caseId, report: { requestId: 'incident-shared-id' } });
  const linked = h.call({ action: 'correlate', caseId });
  assert.equal(h.call({ action: 'case', op: 'view', caseId }).records[0].id, linked.id);
  assert.equal(linked.ledger.browserNetwork.evidenceCount, 50);
  assert.equal(linked.ledger.browserNetwork.evidence.length, 5);
  const hits = h.call({ action: 'get', caseId, id: linked.id, section: 'browserNetwork', limit: 10, cursor: '45' });
  assert.equal(hits.rows.length, 5);
  assert.equal(hits.next, null);
  const details = h.call({ action: 'get', caseId, id: linked.id });
  assert.equal(details.inputs, undefined);
  assert.equal(details.sections['inputs.browser'], 50);
  const findings = [{ kind: 'observation', claim: 'The incident produced multiple failing endpoints',
    evidence: [comparison.id, linked.id] }];
  const report = await exporter.publishCase({ action: 'report', op: 'publish', caseId, findings }, h.caller, undefined,
    args => h.cases.publication(args, h.owned, OWNER));
  const saved = await readReport(root, channel, report.reportId);
  assert.equal(verifyReport(saved.files, saved.location).status, 'ok');
  const records = JSON.parse(saved.files['report.json']).derived;
  assert.equal(records.find(record => record.id === comparison.id).result.requests.onlyAfter.length, 50);
  assert.equal(records.find(record => record.id === linked.id).inputs.browser.length, 50);
});

test('oversized comparison groups keep their signature and page the evidence IDs separately', () => {
  const ids = Array.from({ length: 200 }, (_, index) => 'd1f67aaf-fa8e-457a-afd1-2a06eba988f1.n' + (index + 1));
  const signature = 'POST /' + '0123456789'.repeat(465) + ' xhr';
  const record = { id: 'k1', kind: 'snapshot-comparison', result: { requests: { onlyAfter: [{ signature, ids }] }, console: {} },
    inputs: { before: { requests: [], console: [] }, after: { requests: [], console: [] } } };
  const page = projectAnalysisRecord(record, { section: 'requests.onlyAfter' });
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 12 * 1024);
  assert.deepEqual(page.rows, [{ signature, idsSection: 'requests.onlyAfter.0.ids', evidenceCount: 200 }]);
  const { rows, next } = projectAnalysisRecord(record, { section: page.rows[0].idsSection, limit: 100 });
  const rest = projectAnalysisRecord(record, { section: page.rows[0].idsSection, cursor: next, limit: 100 });
  assert.deepEqual([...rows, ...rest.rows], ids);
  assert.equal(rest.next, null);
  const findings = Array.from({ length: 10 }, (_, index) => ({ id: 'f' + index, claim: 'x'.repeat(400) }));
  assert.deepEqual(projectLists({}, { findings }, {}).findings, findings);
});

test('targeted case captures identify their coverage and require record-level comparisons', async t => {
  const h = harness(await dataRoot(t));
  const t1 = tab('t1');
  const t2 = tab('t2');
  h.add(t1);
  h.add(t2);
  t1.exchange('selected', { url: 'https://app.test/selected' });
  t2.exchange('other', { url: 'https://app.test/other-tab-canary' });
  const { caseId } = h.call({ action: 'case', op: 'open', title: 'One request' });
  const selected = await h.call({ action: 'snapshot', tabId: 't1', networkId: 'n1', caseId });
  const row = h.call({ action: 'get', caseId, id: selected.evidenceId });
  assert.equal(row.url, 'https://app.test/selected');
  assert.doesNotMatch(JSON.stringify(row), /other-tab-canary/);
  assert.throws(() => h.call({ action: 'compare', caseId, scope: 'snapshots',
    before: { snapshotId: selected.snapshotId }, after: { snapshotId: selected.snapshotId } }), { code: 'INVALID_ARGUMENT' });
  const pending = await h.call({ action: 'snapshot', tabId: 't2', networkId: 'n1' });
  await assert.rejects(h.call({ action: 'attach', caseId, snapshotId: pending.snapshotId, run: { variant: 'fault', attempt: 1 } }),
    { code: 'INVALID_ARGUMENT' });
  assert.equal(h.call({ action: 'case', op: 'view', caseId }).snapshots.length, 1);
  await h.call({ action: 'attach', caseId, report: { requestId: 'unknown-request' } });
  assert.equal(h.call({ action: 'correlate', caseId }).ledger.browserNetwork.code, 'browser:selection-limited');
  await h.call({ action: 'snapshot', tabId: 't1', caseId });
  assert.equal(h.call({ action: 'correlate', caseId }).ledger.browserNetwork.code, 'browser:no-match');
});

test('a scenario reproduces the same fault three times and the fixed build recovers', async t => {
  const root = await dataRoot(t);
  await writeFile(path.join(root, 'analysis-scenarios', 'signup-503.json'), JSON.stringify({
    formatVersion: 1, id: 'signup-503', title: 'Signup step one fails for one domain',
    origins: { baseline: 'https://app.test', fault: 'https://app.test', fixed: 'https://fixed.app.test' },
    trigger: { request: { method: 'POST', path: '/api/signup/start' }, condition: { jsonPointer: '/email', suffix: '@fault.example.test' },
      serverLogRule: 'signup-503' },
    expect: { baseline: { status: 200 }, fault: { status: 503, errorCode: 'SIGNUP_UPSTREAM', console: { level: 'error', text: 'signup failed' } },
      fixed: { status: 200 } },
    attempts: { baseline: 1, fault: 3, fixed: 1 },
  }));
  const time = new Date().toISOString();
  await writeFile(path.join(root, 'analysis-inbox', 'signup-503.jsonl'), jsonl([
    { time, requestId: 'base-1', method: 'POST', path: '/api/signup/start', status: 200, trigger: false, build: '1.4.2' },
    ...[1, 2, 3].map(n => ({ time, requestId: 'fault-' + n, method: 'POST', path: '/api/signup/start', status: 503, scenario: 'signup-503',
      rule: 'signup-503', trigger: true, build: '1.4.2' })),
    { time, requestId: 'fixed-1', method: 'POST', path: '/api/signup/start', status: 200, scenario: 'signup-503', trigger: true, build: '1.4.3' }]));
  const h = harness(root);
  const app = tab('t1'), fixed = tab('t2');
  h.add(app);
  h.add(fixed);
  const { caseId } = h.call({ action: 'case', op: 'open', title: 'Signup 503' });
  await h.call({ action: 'attach', caseId, scenario: 'signup-503' });
  const attempt = async (item, requestId, variant, number, origin, email, status, body) => {
    item.exchange(requestId, { url: origin + '/api/signup/start', method: 'POST', post: { email }, status, body,
      responseHeaders: { 'x-request-id': requestId } });
    if (status >= 500) item.consoleError('signup failed: upstream unavailable');
    return await h.call({ action: 'snapshot', tabId: item.page.id, caseId, bodies: true,
      run: { variant, attempt: number, procedure: 'fill email; click Start' } });
  };
  await attempt(app, 'base-1', 'baseline', 1, 'https://app.test', 'ok@example.test', 200, { ok: true });
  for (const n of [1, 2, 3]) {
    await attempt(app, 'fault-' + n, 'fault', n, 'https://app.test', 'x@fault.example.test', 503, { error: { code: 'SIGNUP_UPSTREAM' } });
  }
  await attempt(fixed, 'fixed-1', 'fixed', 1, 'https://fixed.app.test', 'x@fault.example.test', 200, { ok: true });
  await h.call({ action: 'attach', caseId, operatorLog: 'signup-503' });
  const verdict = h.call({ action: 'reproduce', caseId });
  assert.equal(verdict.overall, 'reproduced-and-recovered');
  assert.equal(verdict.variants.fault.verdict, 'reproduced');
  assert.equal(verdict.variants.fault.sameProcedure, true);
  assert.deepEqual(verdict.builds, { baseline: ['1.4.2'], fault: ['1.4.2'], fixed: ['1.4.3'] });
  for (const item of verdict.attempts.filter(entry => entry.variant !== 'baseline')) {
    assert.deepEqual(item.trigger, { status: 'confirmed', basis: ['request-json', 'server-log'] });
  }
  assert.equal(h.call({ action: 'case', op: 'view', caseId }).snapshots.filter(item => item.state === 'live').length, 5);
});

test('error signals keep codes, OAuth errors and HTML error text while OTP-shaped values stay masked', async t => {
  const h = harness(await dataRoot(t));
  const t1 = tab('t1');
  h.add(t1);
  t1.exchange('json', { url: 'https://app.test/api/session', method: 'POST', status: 401, post: { code: '123456' },
    body: { error: { code: 'E_SESSION', message: 'expired' }, error_code: 'AUTH-503', code: 123456 } });
  t1.exchange('html', { url: 'https://app.test/api/gateway', status: 502, mime: 'text/html',
    body: '<html><style>p { color: red }</style><script>var token = "x"</script><h1>502 Bad Gateway</h1><p>Request ID: abc-123</p></html>' });
  t1.exchange('callback', { url: 'https://app.test/callback?error=access_denied&error_description=User%20denied&state=STATE-SECRET',
    mime: 'text/html', body: '<p>ok</p>' });
  const { caseId } = h.call({ action: 'case', op: 'open', title: 'Signals' });
  const { snapshotId } = await h.call({ action: 'snapshot', tabId: 't1', caseId, bodies: true });
  const rows = h.call({ action: 'list', snapshotId, kind: 'network' }).rows;
  const detail = id => h.call({ action: 'get', snapshotId, id });
  const json = detail(rows.find(row => row.url.endsWith('/api/session')).id);
  assert.deepEqual(json.errorSignals.codes, [{ path: '/error/code', value: 'E_SESSION' }, { path: '/error_code', value: 'AUTH-503' }]);
  assert.equal(detail(rows.find(row => row.url.endsWith('/api/session')).id).errorCodes.length, 2);
  const html = detail(rows.find(row => row.url.endsWith('/api/gateway')).id);
  assert.equal(html.errorSignals.excerpt, '502 Bad Gateway Request ID: abc-123');
  const callback = detail(rows.find(row => row.url.endsWith('/callback')).id);
  assert.deepEqual(callback.errorSignals.oauth, { error: 'access_denied', error_description: 'User denied' });
  assert.doesNotMatch(JSON.stringify(rows.map(row => detail(row.id))), /123456|STATE-SECRET|token/);
});

test('HAR import keeps archive attribution, statuses and known sizes and never fetches entry URLs', async t => {
  const root = await dataRoot(t);
  const h = harness(root);
  const { caseId } = h.call({ action: 'case', op: 'open', title: 'External session' });
  t.mock.method(globalThis, 'fetch', () => assert.fail('HAR import attempted a network request'));
  const file = path.join(root, 'analysis-inbox', 'sample.har');
  const entry = { request: { method: 'GET', url: 'https://u:CANARY@fixture.invalid/work?q=CANARY#CANARY',
    headers: [{ name: 'Authorization', value: 'CANARY' }], bodySize: 0 }, response: { status: 200, bodySize: -1,
    content: { size: 4, text: 'CANARY' }, cookies: [{ name: 's', value: 'CANARY' }] }, time: 0 };
  const save = entries => writeFile(file, JSON.stringify({ log: { version: '1.2', entries } }));
  const attach = () => h.call({ action: 'attach', caseId, har: 'sample' });
  await save([entry, { request: { method: 'GET', url: 'file:///CANARY' }, response: { status: 200 } }]);
  await assert.rejects(attach(), { code: 'OPERATOR_FILE_INVALID' });
  assert.equal(h.call({ action: 'case', op: 'view', caseId }).records.length, 0);
  await save([entry]);
  const imported = await attach();
  assert.deepEqual(await attach(), imported);
  const record = h.call({ action: 'get', caseId, id: imported.ids[0] });
  assert.equal(record.source, 'operator-supplied');
  assert.equal(record.index, 0);
  assert.match(record.fileDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(record.fields, { method: 'GET', url: 'https://fixture.invalid/work', status: 200,
    harTimeMs: 0, requestBodyBytes: 0, responseBodyBytes: null, contentBytes: 4 });
  assert.equal(h.call({ action: 'case', op: 'view', caseId, text: 'CANARY' }).total, 0);
  assert.equal(h.call({ action: 'case', op: 'view', caseId, text: 'fixture.invalid/work' }).total, 1);
  const publication = h.cases.publication({ caseId, findings: [{ kind: 'observation', claim: 'Archive reported 200',
    evidence: imported.ids }] }, h.owned, OWNER);
  assert.equal(publication.report.evidence[0].fileDigest, imported.fileDigest);
  assert.deepEqual(publication.harRows, []);
  await save(Array(101).fill(entry));
  await assert.rejects(attach(), { code: 'ANALYSIS_LIMIT' });
});

test('SAZ sessions preserve file identity and partial pairs, reject ambiguous archives and never expose payloads', async t => {
  const root = await dataRoot(t);
  const h = harness(root);
  const { caseId } = h.call({ action: 'case', op: 'open', title: 'External sessions' });
  const file = path.join(root, 'analysis-inbox', 'sample.saz');
  const attach = () => h.call({ action: 'attach', caseId, saz: 'sample' });
  const req = 'POST https://example.invalid/cart?token=CANARY HTTP/1.1\r\nAuthorization: CANARY\r\n\r\nCANARY';
  const sessions = { 'raw/07_s.txt': 'HTTP/1.1 409 Conflict\r\nSet-Cookie: CANARY\r\n\r\nCANARY',
    'raw/07_c.txt': req, 'raw/8_c.txt': 'GET /relative?key=CANARY HTTP/1.1\r\nHost: CANARY\r\n\r\n' };
  await writeFile(file, await sessionArchive({ ...sessions, 'raw/7_c.txt': req }));
  await assert.rejects(attach(), { code: 'OPERATOR_FILE_INVALID' });
  await writeFile(file, await sessionArchive(sessions, { password: 'synthetic' }));
  await assert.rejects(attach(), { code: 'OPERATOR_FILE_INVALID' });
  assert.equal(h.call({ action: 'case', op: 'view', caseId }).records.length, 0);
  await writeFile(file, await sessionArchive(sessions));
  const imported = await attach();
  assert.deepEqual(await attach(), imported);
  const rows = imported.ids.map(id => h.call({ action: 'get', caseId, id }));
  assert.deepEqual(rows.map(row => [row.index, row.fields]), [
    [7, { method: 'POST', url: 'https://example.invalid/cart', status: 409 }],
    [8, { method: 'GET', url: null, path: '/relative', status: null }],
  ]);
  assert.equal(rows[0].source, 'operator-supplied');
  assert.equal(rows[0].fileDigest, imported.fileDigest);
  assert.doesNotMatch(JSON.stringify(rows), /CANARY/);
  await writeFile(file, await sessionArchive({ 'raw/1_c.txt': req + ' '.repeat(8 * 1024 * 1024) }));
  await assert.rejects(attach(), { code: 'ANALYSIS_LIMIT' });
});
