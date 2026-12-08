import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { TextWriter, Uint8ArrayReader, ZipReader } from '@zip.js/zip.js/lib/zip-core-native.js';
import { importSaz } from '../../src/browser/analysis/saz-import.mjs';
import { AnalysisExporter } from '../../src/browser/analysis/export.mjs';
import { DevToolsRecorder } from '../../src/browser/devtools/recorder.mjs';
import { PrivacyWindows } from '../../src/browser/devtools/privacy.mjs';
import { responseBody } from '../../src/browser/devtools/reads.mjs';
import { ANALYSIS_LIMITS as limits } from '../../src/shared/analysis/contract.mjs';
import { fail } from '../../src/shared/contract.mjs';
import { connectionPaths } from '../../src/shared/paths.mjs';
import { isProtectedInternalPath } from '../../src/shared/preferences.mjs';
import { canary, readBundle } from '../fixtures/analysis.mjs';

const configuredReport = { action: 'report', op: 'export', tabId: 't1', bodies: true };
const ok = JSON.stringify({ normal: 'fixture text', token: canary, nested: [false, { password: canary }] });
const staleTime = Date.now() - 5000;

function req(recorder, id, options = {}) {
  const { url = `https://user:${canary}@example.test/${id}?trace=${canary}#hidden`,
    session, method = 'GET', timestamp = 1, postData, postLength = postData ? Buffer.byteLength(postData) : undefined,
    wall = staleTime, redirectResponse } = options;
  const headers = { authorization: `Bearer ${canary}` };
  if (postData) headers['content-type'] = 'Application/Json; charset=utf-8';
  if (postLength !== undefined) headers['content-length'] = String(postLength);
  recorder.record('Network.requestWillBeSent', { requestId: id, timestamp, wallTime: wall / 1000,
    request: { url, method, headers, postData, hasPostData: Boolean(postData) }, redirectResponse }, session);
}

function finish(recorder, id, { mimeType = 'application/json', session, status = 200 } = {}) {
  recorder.record('Network.responseReceived', { requestId: id, response: { status, mimeType, protocol: 'h2',
    statusText: canary, headers: { 'set-cookie': canary }, timing: { requestTime: 1, sendStart: 0, sendEnd: 1, receiveHeadersStart: 2, receiveHeadersEnd: 3 } } }, session);
  recorder.record('Network.loadingFinished', { requestId: id, timestamp: 1.010, encodedDataLength: 128 }, session);
}

async function setup(t, engine = 'electron', existingRoot = null) {
  const root = existingRoot ?? await fs.mkdtemp(path.join(os.tmpdir(), 'wb-analysis-unit-'));
  if (!existingRoot) t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const channel = randomUUID();
  const paths = connectionPaths(root, channel);
  await fs.mkdir(paths.directory, { recursive: true });
  const exporter = new AnalysisExporter({ dataRoot: root, channel, engine });
  const page = { id: 't1', owner: 'analysis-owner', profile: { id: 'ctx1' }, presentation: {
    mode: 'automation', generation: 1,
    assertObservable() { if (this.mode !== 'automation') fail('PRIVATE_HANDOFF', 'Private'); },
  }, driver: {} };
  let sameProfilePrivate = false;
  const shared = new PrivacyWindows(() => !sameProfilePrivate);
  page.devtools = new DevToolsRecorder(() => page.presentation.mode, () => 'shared_worker', shared);
  const connection = new AbortController();
  const caller = { sessionId: page.owner, signal: connection.signal };
  const run = (args = configuredReport, signal, authority = caller) => exporter.export(args, authority, signal, tabId => {
    if (page.closed || tabId !== page.id) fail('CLOSED_TAB', 'Unknown or closed tab');
    if (authority.sessionId !== page.owner) fail('FOREIGN_TAB', 'Foreign');
    return page;
  });
  return { root, paths, run, exporter, page, recorder: page.devtools, connection,
    privacy(value) { sameProfilePrivate = value; page.devtools.boundary(); } };
}

test('analysis projects only recorder data, with stable HAR redirects and masked complete JSON', async t => {
  const { root, run, recorder, page } = await setup(t);
  req(recorder, 'redirect', { url: 'https://example.test/first' });
  req(recorder, 'redirect', { url: 'https://example.test/final', redirectResponse: { status: 302, mimeType: 'text/plain' }, timestamp: 1.001 });
  finish(recorder, 'redirect');
  for (const [id, options] of [
    ['post', { method: 'POST', postData: ok }], ['truncated-post', { postData: '0', postLength: 2 }],
    ['opaque', {}], ['large', {}], ['invalid', {}], ['stale', {}],
  ]) {
    req(recorder, id, options);
    finish(recorder, id, id === 'opaque' ? { mimeType: 'text/html' } : {});
  }
  req(recorder, 'stale', { url: 'https://example.test/new' });
  finish(recorder, 'stale');
  req(recorder, 'fail');
  recorder.record('Network.loadingFailed', { requestId: 'fail', timestamp: 1.003, errorText: canary });
  let calls = 0;
  page.driver.devtoolsCommand = async (method, { requestId }) => {
    assert.equal(method, 'Network.getResponseBody');
    calls++;
    if (requestId === 'large') return { body: `"${'x'.repeat(limits.bodyBytes)}"` };
    if (requestId === 'invalid') return { body: `{"token":"${canary}"` };
    if (requestId === 'truncated-post') return { body: '0', truncated: true };
    return { body: ok };
  };
  const disabled = await readBundle(root, await run({ ...configuredReport, bodies: false }), 'electron');
  assert.equal(calls, 0);
  assert.equal(disabled.entries.filter(row => row.request._bodyOmitted === 'disabled').length, 2);
  const { entries, manifest } = await readBundle(root, await run(), 'electron');
  const byPath = name => entries.find(row => new URL(row.request.url).pathname === `/${name}`);
  assert.equal(byPath('first')._redirectTo, byPath('final')._id);
  assert.equal(byPath('final')._redirectFrom, byPath('first')._id);
  assert.equal(byPath('first').response.redirectURL, 'https://example.test/final');
  assert.equal(byPath('final').request.httpVersion, 'h2');
  const { receive, ...measured } = byPath('final').timings;
  assert.deepEqual(measured, { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 1, wait: 1 });
  assert.ok(Math.abs(receive - 7) < 0.001);
  const masked = { normal: 'fixture text', token: '[redacted]', nested: [false, { password: '[redacted]' }] };
  assert.deepEqual(JSON.parse(byPath('post').request.postData.text), masked);
  assert.deepEqual(JSON.parse(byPath('post').response.content.text), masked);
  assert.equal(byPath('truncated-post').request._bodyOmitted, 'unavailable');
  assert.equal(byPath('truncated-post').response._bodyOmitted, 'unavailable');
  assert.equal(byPath('stale').response._bodyOmitted, 'unavailable');
  assert.equal(byPath('opaque').response._bodyOmitted, 'unsupported-type');
  assert.equal(byPath('large').response._bodyOmitted, 'too-large');
  assert.equal(byPath('invalid').response._bodyOmitted, 'invalid-json');
  assert.equal(byPath('fail').response.status, 0);
  assert.ok(manifest.counts.missingTimings > 0);
});

test('analysis snapshots enforce HTTP and socket caps, and retain page and profile privacy boundaries', async t => {
  const { root, run, page, recorder, privacy } = await setup(t, 'camoufox');
  for (let i = 0; i < 103; i++) {
    req(recorder, `r${i}`);
    finish(recorder, `r${i}`, { mimeType: 'text/plain' });
  }
  req(recorder, 'freeze-worker', { session: 'shared' });
  privacy(true);
  finish(recorder, 'freeze-worker', { session: 'shared' });
  req(recorder, 'withheld-worker', { session: 'shared' });
  privacy(false);
  req(recorder, 'freeze-worker', { session: 'shared', redirectResponse: { status: 302 } });
  req(recorder, 'freeze-page');
  page.presentation.mode = 'draining';
  recorder.boundary();
  finish(recorder, 'freeze-page');
  req(recorder, 'private');
  page.presentation.mode = 'automation';
  recorder.boundary();
  for (let i = 0; i < 12; i++) {
    recorder.recordWebSocket('created', { wsid: `w${i}`, timestamp: staleTime, requestURL: `ws://example.test/${i}?key=${canary}` });
    for (let j = 0; j < 12; j++) recorder.recordWebSocket(j % 2 ? 'framesent' : 'framereceived', {
      wsid: `w${i}`, timestamp: staleTime, opcode: 1, data: `${canary}${'x'.repeat(j)}`,
    });
  }
  const report = await readBundle(root, await run({ ...configuredReport, bodies: false }), 'camoufox');
  assert.deepEqual(report.entries.map(row => new URL(row.request.url).pathname), Array.from({ length: 100 }, (_, i) => `/r${i + 3}`));
  assert.equal(report.frames.length, 100);
  assert.deepEqual(report.frames.slice(0, 10).map(frame => [frame.socketId, frame.url, frame.bytes]),
    Array.from({ length: 10 }, (_, i) => ['ws1', 'ws://example.test/2', canary.length + i + 2]));
  assert.equal(report.manifest.counts.incomplete, 2);
  assert.ok(report.manifest.counts.withheld >= 3);
  assert.equal(report.manifest.counts.withheldReason, 'human-control');
  assert.equal(report.manifest.counts.omitted, 25);
});

test('analysis cancels on Stop, handoff, dialog, generation change, request cancellation and connection loss', async t => {
  const { paths, run, page, recorder, exporter, connection } = await setup(t);
  req(recorder, 'held');
  finish(recorder, 'held');
  await assert.rejects(run({ ...configuredReport, tabId: 'gone' }), { code: 'CLOSED_TAB' });
  await assert.rejects(run(configuredReport, undefined, { signal: connection.signal, sessionId: 'foreign' }), { code: 'FOREIGN_TAB' });
  page.profile.temporary = true;
  await assert.rejects(run(), { code: 'ANALYSIS_TEMPORARY_SESSION' });
  page.profile.temporary = false;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    page.driver.devtoolsCommand = () => new Promise(() => {});
    const timedOut = assert.rejects(run(), { code: 'TIMEOUT' });
    t.mock.timers.tick(limits.timeoutMs);
    await timedOut;
  } finally { t.mock.timers.reset(); }
  for (const [code, interrupt] of [
    ['AUTOMATION_PAUSED', () => { page.paused = 'explicit-stop'; }],
    ['PRIVATE_HANDOFF', () => { page.presentation.mode = 'draining'; }],
    ['DIALOG_OPEN', () => { page.dialog = {}; }],
    ['PRESENTATION_CHANGED', () => { page.presentation.generation++; }],
    ['CLOSED_TAB', () => { page.closed = true; }],
    ['ABORTED', controller => controller.abort()],
    ['CONNECTION_CLOSED', () => connection.abort()],
  ]) {
    const started = Promise.withResolvers();
    page.driver.devtoolsCommand = (_method, _params, _session, signal) => {
      started.resolve(signal);
      return new Promise(() => {});
    };
    const request = new AbortController();
    const inProgress = run(configuredReport, request.signal);
    const rejected = assert.rejects(inProgress, { code, requestedInputDispatched: false });
    const signal = await started.promise;
    await assert.rejects(run(), { code: 'ANALYSIS_BUSY' });
    interrupt(request);
    exporter.invalidate(page);
    assert.equal(signal.aborted, true);
    await rejected;
    await assert.rejects(fs.stat(paths.analysis), { code: 'ENOENT' });
    Object.assign(page, { closed: false, dialog: null, paused: null });
    page.presentation.mode = 'automation';
  }
  await assert.rejects(run(), { code: 'CONNECTION_CLOSED' });
});

test('analysis body matching fences new rows, reused IDs, and shared worker privacy across return', async t => {
  const { root, run, recorder, page, privacy } = await setup(t);
  req(recorder, 'chosen', { session: 'shared' });
  finish(recorder, 'chosen', { session: 'shared' });
  page.driver.devtoolsCommand = async () => {
    privacy(true);
    privacy(false);
    req(recorder, 'chosen', { url: 'https://example.test/reused' });
    finish(recorder, 'chosen');
    req(recorder, 'late');
    finish(recorder, 'late');
    return { body: ok };
  };
  const { entries } = await readBundle(root, await run(), 'electron');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].request.url, 'https://example.test/chosen');
  assert.equal(entries[0].response._bodyOmitted, 'unavailable');
  const rdp = { rdpResponseBody: async () => ({ text: '0', size: 2, complete: false }) };
  assert.deepEqual(await responseBody(rdp, { source: 'rdp', rdpActor: 'actor' }, 16, undefined, { jsonOnly: true }), { omitted: 'unavailable' });
});

test('analysis writes masked staging files exclusively and cleans up failed or invalidated publication', async t => {
  const { paths, run, page, recorder, exporter } = await setup(t);
  req(recorder, 'staged', { postData: ok });
  finish(recorder, 'staged');
  page.driver.devtoolsCommand = async () => ({ body: ok });
  const writeFile = fs.writeFile;
  let atWrite = Promise.withResolvers();
  let release = Promise.withResolvers();
  const mock = t.mock.method(fs, 'writeFile', async (file, content) => {
    assert.ok(!content.includes(canary));
    await writeFile(file, content);
    if (content.includes('"log"')) {
      atWrite.resolve();
      await release.promise;
    }
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  for (const mode of ['stop', 'handoff', 'revoke', 'collision', 'write-failure']) {
    const pending = run();
    const refused = assert.rejects(pending, { code: { stop: 'AUTOMATION_PAUSED', handoff: 'PRIVATE_HANDOFF',
      revoke: 'CONNECTION_CLOSED', collision: 'ANALYSIS_WRITE_FAILED', 'write-failure': 'ANALYSIS_WRITE_FAILED' }[mode] });
    await atWrite.promise;
    const [stage] = await fs.readdir(paths.analysis);
    assert.match(stage, /^\.partial-exp_/);
    const final = stage.slice('.partial-'.length);
    const stagedHar = await fs.readFile(path.join(paths.analysis, stage, 'har.json'), 'utf8');
    assert.ok(stagedHar.includes('fixture text') && !stagedHar.includes(canary));
    if (mode === 'stop') { page.paused = 'explicit-stop'; exporter.invalidate(page); }
    if (mode === 'handoff') { page.presentation.mode = 'draining'; exporter.invalidate(page); }
    const closing = mode === 'revoke' ? exporter.close() : undefined;
    if (mode === 'collision') await fs.mkdir(path.join(paths.analysis, final));
    if (mode === 'write-failure') release.reject(new Error(`simulated disk write failure ${canary}`));
    else release.resolve();
    await refused;
    await closing;
    assert.deepEqual(await fs.readdir(paths.analysis), mode === 'collision' ? [final] : []);
    if (mode === 'collision') await fs.rmdir(path.join(paths.analysis, final));
    page.paused = null;
    page.presentation.mode = 'automation';
    atWrite = Promise.withResolvers();
    release = Promise.withResolvers();
  }
});

test('analysis rejects junctions and maintains per-connection limits through local removal', async t => {
  const { root, paths, run, recorder } = await setup(t);
  const other = await setup(t, 'camoufox', root);
  await fs.mkdir(other.paths.analysis);
  await fs.symlink(other.paths.analysis, paths.analysis, 'junction');
  await assert.rejects(run(), { code: 'ANALYSIS_WRITE_FAILED' });
  assert.deepEqual(await fs.readdir(other.paths.analysis), []);
  await fs.unlink(paths.analysis);
  const created = await readBundle(root, await run(), 'electron');
  const separate = await readBundle(root, await other.run(), 'camoufox');
  assert.equal(separate.frames.length, 0);
  assert.notEqual(path.dirname(created.dir), path.dirname(separate.dir));
  assert.ok(isProtectedInternalPath(path.join(created.dir, 'har.json'), { dataRoot: root, connectionDataDir: other.paths.directory }));
  await assert.rejects(other.run({ ...configuredReport, directory: created.dir }), { code: 'INVALID_ARGUMENT' });
  await fs.unlink(path.join(created.dir, 'manifest.json'));
  await fs.unlink(path.join(created.dir, 'har.json'));
  await fs.rmdir(created.dir);

  const original = recorder.exportSnapshot.bind(recorder);
  recorder.exportSnapshot = options => ({ ...original(options), frames: [], entries: Array.from({ length: 100 }, (_, index) => ({
    id: `x${index}`, requestType: 'application/json', hasRequestBody: true, requestJson: { body: 'a'.repeat(43000), size: 43000 }, timings: {},
  })) });
  await assert.rejects(run(), { code: 'ANALYSIS_LIMIT' });
  assert.deepEqual(await fs.readdir(paths.analysis), []);
  recorder.exportSnapshot = original;
  for (let i = 1; i < limits.exportsPerConnection; i++) await run();
  assert.equal((await fs.readdir(paths.analysis)).length, limits.exportsPerConnection - 1);
  await assert.rejects(run(), { code: 'ANALYSIS_LIMIT' });
});

test('projected SAZ identifies its HTTP rendering, reopens projected targets and preserves missing responses', async t => {
  const { root, run, recorder } = await setup(t);
  req(recorder, 'done', { method: 'POST', postData: ok });
  finish(recorder, 'done', { status: 201 });
  req(recorder, 'failed');
  recorder.record('Network.loadingFailed', { requestId: 'failed', errorText: 'failed', timestamp: 2 });
  const bundle = await run({ ...configuredReport, format: 'saz' });
  const dir = path.join(root, bundle.directory);
  const manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json')));
  assert.ok(manifest.files.includes('session.saz'));
  const bytes = await fs.readFile(path.join(dir, 'session.saz'));
  const rows = await importSaz(bytes);
  assert.deepEqual(rows.map(row => row.fields), [{ method: 'POST', url: 'https://example.test/done', status: 201 },
    { method: 'GET', url: 'https://example.test/failed', status: null }]);
  const reader = new ZipReader(new Uint8ArrayReader(bytes), { useWebWorkers: false });
  try {
    const files = new Map();
    for await (const entry of reader.getEntriesGenerator()) files.set(entry.filename, await entry.getData(new TextWriter()));
    assert.ok(!files.has('raw/002_s.txt'));
    assert.ok([...files.values()].every(text => !text.includes(canary)));
    assert.match(files.get('raw/001_c.txt'), /fixture text/);
    assert.match(files.get('raw/001_m.xml'), /Projected HAR/);
    assert.equal(JSON.parse(files.get('win-browser.json')).sessions[0].protocol, 'h2');
  } finally { await reader.close(); }
});
