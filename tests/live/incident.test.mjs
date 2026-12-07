import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CamoufoxHost } from '../../src/browser/camoufox/host.mjs';
import { readReport, verifyReport } from '../../src/shared/analysis/case-report.mjs';
import { camoufoxExecutable, connectionPaths } from '../../src/shared/paths.mjs';
import { waitForAnalysis } from '../fixtures/analysis.mjs';
import { incidentApp } from '../fixtures/incident-app.mjs';

test('real Camoufox cases correlate a withheld sign-in, compare tabs, reproduce a fault and verify a saved report', { timeout: 120000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wb-incident-live-'));
  const site = await incidentApp(root);
  let host;
  t.after(async () => {
    try { await host?.close(); }
    finally {
      await site.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const channel = randomUUID();
  await mkdir(connectionPaths(root, channel).directory, { recursive: true });
  const cfx = camoufoxExecutable(process.cwd());
  host = new CamoufoxHost({ dataRoot: root, dataDir: connectionPaths(root, channel).directory, channel, headless: true, enableRdp: true,
    executablePath: cfx.executablePath, camoufoxVersion: cfx.version, onRevokeConnection() {} });
  const owner = { sessionId: 'incident-live', signal: new AbortController().signal, assertLive() {} };
  let calls = 0;
  const call = () => ({ ...owner, callId: 'live-' + ++calls });
  const browse = args => host.execute(args, call());
  const analyze = args => host.analyze(args, call());
  const act = async (action, tabId, name, extra = {}) => {
    const result = await browse({ action, tabId, target: { name, exact: true }, ...extra });
    assert.equal(result.disposition, 'executed', JSON.stringify(result));
  };
  const shows = (tabId, text) => waitForAnalysis(async () => (await browse({ action: 'observe', tabId, mode: 'text' })).text.includes(text), text, 15000);
  const tabState = (tabId, predicate, label) => waitForAnalysis(async () =>
    (await browse({ action: 'list_tabs' })).tabs.some(tab => tab.tabId === tabId && predicate(tab)), label, 15000);

  const t1 = (await browse({ action: 'open', url: site.url + '/?account=default' })).tabId;
  await shows(t1, 'Ready');
  const incident = await analyze({ action: 'case', op: 'open', title: 'Sign-in and orders fail' });
  await act('click', t1, 'Sign in');
  await shows(t1, 'Waiting for password');
  await browse({ action: 'handoff', tabId: t1 });
  await tabState(t1, tab => tab.mode === 'native-handoff', 'handoff');
  site.release();
  await waitForAnalysis(() => site.log().some(line => line.path === '/api/session'), 'sign-in request during handoff', 15000);
  assert.equal(host.triggerControlBarAction('resume', t1), true);
  await tabState(t1, tab => tab.mode === 'automation' && !tab.paused, 'return');
  await shows(t1, 'Request ID');
  const view = await browse({ action: 'observe', tabId: t1 });
  const session = site.log().find(line => line.path === '/api/session');
  const afterReturn = await analyze({ action: 'snapshot', tabId: t1, caseId: incident.caseId, label: 'after-return', bodies: true });
  assert.equal(afterReturn.coverage.humanControlWindows.length, 1);
  assert.ok(afterReturn.coverage.humanControlWindows[0].withheld.network >= 1, JSON.stringify(afterReturn.coverage));
  await analyze({ action: 'attach', caseId: incident.caseId, view: { tabId: t1, snap: view.snapshotId, text: 'Request ID' } });
  await analyze({ action: 'attach', caseId: incident.caseId, report: { requestId: session.requestId, errorCode: 'AUTH-503' } });
  await analyze({ action: 'attach', caseId: incident.caseId, operatorLog: 'incident' });
  const ledger = await analyze({ action: 'correlate', caseId: incident.caseId, clockSkewMs: 0 });
  assert.equal(ledger.placement, 'inside-window', JSON.stringify(ledger));
  assert.equal(ledger.ledger.browserNetwork.code, 'withheld:human-control');
  assert.equal(ledger.ledger.serverLog.status, 'matched');
  assert.equal(ledger.ledger.browserView.status, 'found');

  const t2 = (await browse({ action: 'open', url: site.url + '/?account=work' })).tabId;
  await shows(t2, 'Ready');
  await act('click', t1, 'Load orders');
  await shows(t1, 'Orders 200');
  await act('click', t2, 'Load orders');
  await shows(t2, 'Orders 500');
  const normal = await analyze({ action: 'snapshot', tabId: t1, caseId: incident.caseId, label: 'normal', bodies: true });
  const failing = await analyze({ action: 'snapshot', tabId: t2, caseId: incident.caseId, label: 'failure', bodies: true });
  const ok = (await analyze({ action: 'list', snapshotId: normal.snapshotId, kind: 'network', filter: { path: '/api/orders' } })).rows[0];
  const bad = (await analyze({ action: 'list', snapshotId: failing.snapshotId, kind: 'network', filter: { errorCode: 'orders_scope' } })).rows[0];
  assert.ok(ok && bad);
  const comparison = await analyze({ action: 'compare', caseId: incident.caseId, before: { snapshotId: normal.snapshotId, id: ok.id },
    after: { snapshotId: failing.snapshotId, id: bad.id } });
  assert.deepEqual(comparison.status, { before: 200, after: 500, changed: true });
  assert.deepEqual(comparison.errorCodes.after, ['ORDERS_SCOPE']);
  const detail = await analyze({ action: 'get', snapshotId: failing.snapshotId, id: bad.id });
  assert.deepEqual(detail.setCookieAttributes, { rows: [{ path: true, httponly: true, samesite: 'lax' }], omitted: 0 });
  const searched = await analyze({ action: 'list', snapshotId: failing.snapshotId, kind: 'network', filter: { text: 'orders_scope' } });
  assert.ok(searched.rows.some(row => row.id === bad.id));
  assert.equal(searched.searchScope, 'retained-masked-evidence');
  assert.equal(detail.correlation.response['x-request-id'], site.log().find(line => line.errorCode === 'ORDERS_SCOPE').requestId);
  await browse({ action: 'close_tab', tabId: t1 });
  assert.equal((await analyze({ action: 'get', caseId: incident.caseId, id: ok.id })).status, 200);

  const repro = await analyze({ action: 'case', op: 'open', title: 'Signup 503' });
  await analyze({ action: 'attach', caseId: repro.caseId, scenario: 'signup-503' });
  const attempt = async (tabId, variant, number, email, status, count) => {
    await act('fill', tabId, 'Email', { text: email });
    await act('click', tabId, 'Start signup');
    await shows(tabId, `Signup ${status} attempt ${count}`);
    return await analyze({ action: 'snapshot', tabId, caseId: repro.caseId, bodies: true,
      run: { variant, attempt: number, procedure: 'fill Email; click Start signup' } });
  };
  const t3 = (await browse({ action: 'open', url: site.url + '/' })).tabId;
  await shows(t3, 'Ready');
  await attempt(t3, 'baseline', 1, 'ok@example.test', 200, 1);
  for (const n of [1, 2, 3]) await attempt(t3, 'fault', n, 'x@fault.example.test', 503, n + 1);
  const t4 = (await browse({ action: 'open', url: site.fixedUrl + '/' })).tabId;
  await shows(t4, 'Ready');
  await attempt(t4, 'fixed', 1, 'x@fault.example.test', 200, 1);
  await analyze({ action: 'attach', caseId: repro.caseId, operatorLog: 'incident' });
  const requests = site.requests();
  const verdict = await analyze({ action: 'reproduce', caseId: repro.caseId });
  assert.equal(verdict.overall, 'reproduced-and-recovered', JSON.stringify(verdict));
  assert.deepEqual(verdict.builds.fault, ['1.4.2']);

  const published = await analyze({ action: 'report', op: 'publish', caseId: repro.caseId, findings: [
    { kind: 'observation', claim: 'Signup step one returned 503 SIGNUP_UPSTREAM in three attempts on build 1.4.2', evidence: [verdict.id] },
    { kind: 'observation', claim: 'Build 1.4.3 returned 200 for the same input', evidence: [verdict.id] }] });
  assert.equal(published.verification, 'ok');
  const incidentReport = await analyze({ action: 'report', op: 'publish', caseId: incident.caseId, bodies: true, findings: [
    { kind: 'observation', claim: 'The server answered the sign-in with 503 AUTH-503', evidence: ledger.ledger.serverLog.evidence },
    { kind: 'gap', claim: 'The browser holds no record of the sign-in request because a person was in control', evidence: [ledger.id],
      missing: ['withheld:human-control'] },
    { kind: 'observation', claim: 'The work account receives 500 ORDERS_SCOPE for orders', evidence: [comparison.id, bad.id] }] });
  assert.equal(incidentReport.verification, 'ok');
  assert.equal(site.requests(), requests, 'analysis sent no request to the application');

  const own = await readReport(root, channel, incidentReport.reportId);
  assert.doesNotMatch(Object.values(own.files).join('\n'), /CANARY-PASSWORD|person@example\.test|FIXTURE_COOKIE_VALUE|cookie-fixture/);
  await host.close();
  host = null;
  const library = path.join(root, 'analysis-library', incidentReport.reportId);
  await cp(path.join(connectionPaths(root, channel).analysis, incidentReport.reportId), library, { recursive: true });
  const saved = await readReport(root, randomUUID(), incidentReport.reportId);
  assert.equal(saved.location, 'library');
  assert.equal(verifyReport(saved.files, saved.location).status, 'ok');
});
