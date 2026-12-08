import test from 'node:test';
import assert from 'node:assert/strict';
import { CORRELATE_ALGORITHM, CORRELATE_ALGORITHM_V1, correlate, identifiersOf, recordIdentifiers, reproduce } from '../../src/shared/analysis/case-logic.mjs';
import { canonical, digestOf, sealReport, verifyReport } from '../../src/shared/analysis/case-report.mjs';
import { compareRecords, compareSnapshots, normalizePath, recordCompareInput } from '../../src/shared/analysis/compare.mjs';

const network = (id, status, extra = {}) => ({ id, kind: 'network', source: 'browser-recorded', layer: 'browser', snapshotId: 'snap_a',
  url: 'https://app.test/api/orders/42', method: 'GET', status, state: status >= 400 ? 'done' : 'done', timings: { ttfbMs: 20 }, elapsed: 30,
  requestShape: { status: 'unavailable' }, responseShape: { status: 'available', entries: [{ path: '', type: 'object' }], truncated: false },
  ...extra });

test('identifiers normalize trace headers and request IDs', () => {
  assert.deepEqual(identifiersOf('00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01').sort(),
    ['00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', '4bf92f3577b34da6a3ce929d0e0e4736']);
  assert.deepEqual(recordIdentifiers({ response: { 'x-request-id': 'ABC-1', date: 'Mon, 07 Dec 2026 05:00:00 GMT' } }), ['abc-1']);
  assert.equal(normalizePath('/api/orders/42/items/7f3c2a10-1111-4222-8333-944445555666'), '/api/orders/{id}/items/{id}');
});

test('snapshot comparison lists requests and console errors that only fail afterwards', () => {
  const before = { requests: [{ id: 'a1', signature: 'GET /api/orders/{id} fetch', statusClass: '2xx', failing: false }],
    console: [] };
  const after = { requests: [{ id: 'b1', signature: 'GET /api/orders/{id} fetch', statusClass: '5xx', failing: true },
    { id: 'b2', signature: 'GET /api/scope fetch', statusClass: '4xx', failing: true }],
  console: [{ id: 'b3', signature: 'error orders failed /bundle.js:#' }] };
  const result = compareSnapshots(before, after);
  assert.deepEqual(result.requests.statusChanged.map(item => item.signature), ['GET /api/orders/{id} fetch']);
  assert.deepEqual(result.requests.onlyAfter.map(item => item.ids), [['b2']]);
  assert.deepEqual(result.requests.failedAfter.map(item => item.signature).sort(), ['GET /api/orders/{id} fetch', 'GET /api/scope fetch']);
  assert.deepEqual(result.console.onlyAfter.map(item => item.ids), [['b3']]);
});

test('correlation keeps the human-control gap, the server match and missing layers apart', () => {
  const base = { anchor: { id: 'u1', identifiers: ['req-1'], time: null }, skewMs: 0,
    windows: [{ id: 'w1', start: 1000, end: 5000 }], coverage: [{ snapshotId: 's', recordedSince: 0 }],
    browser: [{ id: 'n1', identifiers: ['cfg'], time: 500, method: 'GET', path: '/config', status: 200, body: 'available' }],
    logs: [{ id: 'l1', identifiers: ['req-1'], time: 3000, method: 'POST', path: '/api/session', status: 503 }], logsSupplied: true, views: ['v1'] };
  const matched = correlate(base);
  assert.equal(matched.placement, 'inside-window');
  assert.deepEqual(matched.ledger.browserNetwork, { status: 'missing', code: 'withheld:human-control', evidence: ['w1'] });
  assert.deepEqual(matched.ledger.serverLog, { status: 'matched', basis: 'request-id', evidence: ['l1'] });
  assert.deepEqual(matched.ledger.serverCause, { status: 'not-observable-by-browser', evidence: ['l1'] });
  assert.equal(matched.ledger.browserView.status, 'found');
  const unsupplied = correlate({ ...base, logs: [], logsSupplied: false });
  assert.equal(unsupplied.ledger.serverLog.status, 'not-supplied');
  assert.deepEqual(unsupplied.ledger.serverCause, { status: 'not-observable-by-browser', evidence: [] });
  const timeOnly = correlate({ ...base, anchor: { id: 'u2', identifiers: [], time: { from: 2900, to: 3100 }, path: '/api/session' },
    logs: [base.logs[0], { ...base.logs[0], id: 'l2', identifiers: ['other'], time: 3050 }] });
  assert.deepEqual(timeOnly.ledger.serverLog, { status: 'ambiguous', basis: 'method-path-time', evidence: ['l1', 'l2'] });
});

test('reproduction needs confirmed triggers, repeated faults and a recovered fixed build', () => {
  const scenario = { id: 'signup-503', origins: { baseline: 'https://app.test', fault: 'https://app.test', fixed: 'https://fixed.test' },
    trigger: { request: { method: 'POST', path: '/start' }, condition: { jsonPointer: '/email', suffix: '@fault.test' }, serverLogRule: 'r' },
    expect: { baseline: { status: 200 }, fault: { status: 503, errorCode: 'UPSTREAM' }, fixed: { status: 200 } },
    attempts: { baseline: 1, fault: 3, fixed: 1 } };
  const target = (id, origin, status, value, codes = []) => ({ id, origin, method: 'POST', path: '/start', status, errorCodes: codes,
    responseShape: [], requestValue: value, identifiers: [id] });
  const run = (id, variant, attempt, targets) => ({ id, variant, attempt, snapshotId: 's' + id, targets, console: [], logs: [] });
  const runs = [run('r1', 'baseline', 1, [target('a', 'https://app.test', 200, 'ok@ok.test')]),
    ...[1, 2, 3].map(n => run('r' + (n + 1), 'fault', n, [target('f' + n, 'https://app.test', 503, 'x@fault.test', ['UPSTREAM'])])),
    run('r5', 'fixed', 1, [target('x', 'https://fixed.test', 200, 'x@fault.test')])];
  const result = reproduce({ scenario, runs });
  assert.equal(result.overall, 'reproduced-and-recovered');
  assert.deepEqual(result.attempts[1].trigger, { status: 'confirmed', basis: ['request-json'] });
  const unconfirmed = reproduce({ scenario, runs: runs.map(item => ({ ...item,
    targets: item.targets.map(entry => ({ ...entry, requestValue: undefined })) })) });
  assert.equal(unconfirmed.variants.fault.verdict, 'inconclusive');
  const flaky = reproduce({ scenario, runs: runs.map(item => item.id === 'r3'
    ? { ...item, targets: [target('f2', 'https://app.test', 200, 'x@fault.test')] } : item) });
  assert.equal(flaky.variants.fault.verdict, 'partially-reproduced');
  const broken = reproduce({ scenario, runs: runs.map(item => item.id === 'r5'
    ? { ...item, targets: [target('x', 'https://fixed.test', 503, 'x@fault.test', ['UPSTREAM'])] } : item) });
  assert.equal(broken.overall, 'reproduced-not-recovered');
});

function sampleReport() {
  const before = network('a.n1', 200), after = network('b.n1', 500, { snapshotId: 'snap_b',
    errorSignals: { status: 500, codes: [{ path: '/error/code', value: 'ORDERS_SCOPE' }] } });
  const evidence = new Map([[before.id, before], [after.id, after]]);
  const inputs = { before: recordCompareInput(before, evidence), after: recordCompareInput(after, evidence) };
  return {
    formatVersion: 2, kind: 'case-report', reportId: 'rpt_1', caseId: 'case_1', title: 'Orders fail', engine: 'camoufox',
    createdAt: '2026-12-07T00:00:00.000Z', algorithms: {}, snapshots: [{ snapshotId: 'snap_a', coverage: {} }],
    evidence: [before, after, { id: 'u1', kind: 'user-report', source: 'user-reported', layer: 'user', fields: { errorCode: 'X' } }],
    derived: [{ id: 'k1', kind: 'comparison', source: 'tool-derived', layer: 'tool', before: { id: before.id }, after: { id: after.id },
      inputs, result: compareRecords(inputs.before, inputs.after), references: [before.id, after.id] }],
    findings: [{ id: 'f1', kind: 'observation', claim: 'Orders returned 500 with ORDERS_SCOPE', evidence: ['k1', after.id] },
      { id: 'f2', kind: 'inference', claim: 'Scope is missing', evidence: ['k1'], confidence: 'medium' }],
  };
}

test('sealed case reports verify and reveal tampering of files, records and derived results', () => {
  const files = sealReport({ report: sampleReport(), har: { log: { entries: [] } } });
  assert.equal(verifyReport(files, 'connection').status, 'ok');
  assert.match(files['report.md'], /Orders returned 500/);
  const byte = { ...files, 'har.json': files['har.json'].replace('entries', 'entrieS') };
  assert.equal(verifyReport(byte, 'library').integrity.files['har.json'], 'mismatch');
  const report = JSON.parse(files['report.json']);
  report.derived[0].result.status.after = 200;
  report.derived[0].digest = digestOf(report.derived[0]);
  const rewritten = sealReport({ report: { ...report, derived: report.derived.map(({ digest, ...item }) => item),
    evidence: report.evidence.map(({ digest, ...item }) => item), findings: report.findings.map(({ digest, ...item }) => item) },
  har: { log: { entries: [] } } });
  const verification = verifyReport(rewritten, 'library');
  assert.equal(verification.integrity.status, 'ok');
  assert.deepEqual(verification.recompute.items, { k1: 'mismatch' });
  assert.equal(verification.status, 'failed');
  const userOnly = sampleReport();
  userOnly.findings = [{ id: 'f1', kind: 'observation', claim: 'The user saw X', evidence: ['u1'] }];
  const labels = verifyReport(sealReport({ report: userOnly, har: {} }), 'connection').labels;
  assert.deepEqual(labels.problems, [{ id: 'f1', problem: 'observation-without-observed-evidence' }]);
  assert.equal(canonical({ b: 1, a: undefined, c: [undefined] }), '{"b":1,"c":[null]}');
  const coverageReport = sampleReport();
  const inputs = { anchor: { id: 'u1', identifiers: [], time: { from: 1000, to: 2000 } },
    skewMs: 0,
    coverage: [{ recordedSince: 900, capturedAt: new Date(2100).toISOString(), selection: 'selected-http' }] };
  const old = correlate({ ...inputs, coverage: [] }, CORRELATE_ALGORITHM_V1);
  const current = correlate(inputs);
  assert.equal(old.ledger.browserNetwork.code, 'browser:no-match');
  assert.equal(current.ledger.browserNetwork.code, 'browser:selection-limited');
  const full = { recordedSince: 900, capturedAt: new Date(2100).toISOString() };
  assert.equal(correlate({ ...inputs, coverage: [...inputs.coverage, full] }).ledger.browserNetwork.code, 'browser:no-match');
  assert.equal(correlate({ ...inputs, coverage: [...inputs.coverage, { ...full, recordedSince: 1100 }] })
    .ledger.browserNetwork.code, 'browser:selection-limited');
  const derived = { kind: 'correlation', source: 'tool-derived', layer: 'tool', references: ['u1'] };
  coverageReport.derived.push({ ...derived, id: 'x1', algorithm: CORRELATE_ALGORITHM_V1, inputs: { ...inputs, coverage: [] }, result: old },
    { ...derived, id: 'x2', algorithm: CORRELATE_ALGORITHM, inputs, result: current });
  assert.deepEqual(verifyReport(sealReport({ report: coverageReport, har: {} }), 'library').recompute.items,
    { k1: 'match', x1: 'match', x2: 'match' });
});

test('report waterfall orders measured requests per snapshot and distinguishes missing and zero timings', () => {
  const report = sampleReport();
  report.evidence = [network('n2', 200, { wall: 105, elapsed: 0 }), network('n1', 200, { wall: 100, elapsed: 10 }),
    network('n3', 200, { elapsed: 12 }), network('n4', 200, { wall: 120, elapsed: null, snapshotId: 'snap_b' })];
  const files = sealReport({ report, har: {} });
  const section = files['report.md'].split('## Request waterfall')[1].split('## Evidence')[0];
  assert.match(section, /0 \| 10 \| #{32} \| n1/);
  assert.match(section, /5 \| 0 \| {17}\| +\| n2/);
  assert.match(section, /\? \| 12 \| \? +\| n3/);
  assert.match(section, /### snap_b[\s\S]*0 \| \? \| \? +\| n4/);
  assert.ok(section.indexOf('n1') < section.indexOf('n2'));
  assert.doesNotMatch(section, /app\.test/);
});

test('report statistics count selected HTTP evidence per snapshot and exclude unknown durations from the mean', () => {
  const report = sampleReport();
  report.evidence = [network('a', 200, { elapsed: 0 }), network('b', 404, { elapsed: 15 }),
    network('c', null, { elapsed: -1 }), network('d', 502, { elapsed: null, snapshotId: 'snap_other' }),
    { kind: 'console', id: 'log', level: 'info', message: 'ok' }];
  const markdown = sealReport({ report, har: {} })['report.md'];
  assert.match(markdown, /Selected HTTP records: 3\. Response classes: unknown 1, 1xx 0, 2xx 1, 3xx 0, 4xx 1, 5xx 0\./);
  assert.match(markdown, /Duration ms \(min \/ mean \/ max\): 0 \/ 7\.5 \/ 15\. Measured: 2\. Missing: 1\./);
  assert.match(markdown, /### snap_other[\s\S]*Selected HTTP records: 1\.[\s\S]*5xx 1\.[\s\S]*max\): unknown\. Measured: 0\. Missing: 1\./);
});
