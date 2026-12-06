import { randomUUID } from 'node:crypto';
import { mkdir, open, rmdir, unlink, writeFile } from 'node:fs/promises';
import { lstatSync, readdirSync, realpathSync, renameSync } from 'node:fs';
import path from 'node:path';
import { ANALYSIS_LIMITS as L, INVESTIGATION_LIMITS, analysisCapabilities, assertAnalysisEngine, validateAnalysisArgs } from '../../shared/analysis/contract.mjs';
import { bounded } from '../../shared/async.mjs';
import { sealReport, verifyReport } from '../../shared/analysis/case-report.mjs';
import { BrowserHostError, fail } from '../../shared/contract.mjs';
import { connectionPaths } from '../../shared/paths.mjs';
import { DEVTOOLS_LIMITS } from '../devtools/limits.mjs';
import { responseBody } from '../devtools/reads.mjs';

const OMISSION_CODES = ['disabled', 'unsupported-type', 'too-large', 'unavailable', 'invalid-json'];
const jsonType = type => type === 'application/json' || /^application\/[^/]+\+json$/.test(type);
const measurement = value => Number.isFinite(value) && value >= 0 ? value : -1;
const size = value => Number.isSafeInteger(value) && value >= 0 ? value : -1;
const protocol = value => /^(?:HTTP\/[0-9](?:\.[0-9])?|h[23]|QUIC)$/i.test(value ?? '') ? value : '';
const date = (wall, fallback) => typeof wall === 'number' && Math.abs(wall) <= 8.64e15 ? new Date(wall).toISOString() : fallback;
const localPath = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);

function harTimings(row) {
  const { dnsMs, tcpMs, tlsMs, sendMs, ttfbMs } = row.timings;
  const elapsed = measurement(row.elapsed);
  const missing = elapsed < 0 || measurement(sendMs) < 0 || measurement(ttfbMs) < 0;
  // HAR requires non-negative send, wait and receive. Preserve an independent
  // elapsed measurement without attributing unmeasured time to a phase.
  const timings = { blocked: -1, dns: measurement(dnsMs), connect: measurement(tcpMs),
    ssl: measurement(tlsMs), send: Math.max(measurement(sendMs), 0), wait: Math.max(measurement(ttfbMs), 0),
    receive: Math.max(measurement(row.timings.receiveMs), 0) };
  const time = ['dns', 'connect', 'send', 'wait', 'receive'].reduce((total, key) => total + Math.max(timings[key], 0), 0);
  return { timings, time, elapsed, missing: missing || measurement(row.timings.receiveMs) < 0 };
}

function bodySelection(enabled, mime, json) {
  if (!enabled) return { omitted: 'disabled' };
  if (!mime) return { omitted: 'unavailable' };
  if (!jsonType(mime)) return { omitted: 'unsupported-type' };
  return json ?? { omitted: 'unavailable' };
}

async function project(snapshot, page, enabled, signal, check, frozen) {
  const bodyOmissions = Object.fromEntries(OMISSION_CODES.map(code => [code, 0]));
  const ids = new Map(snapshot.entries.map((row, index) => [row.id, `r${index + 1}`]));
  const urls = new Map(snapshot.entries.map(row => [row.id, row.url]));
  const entries = [];
  let missingTimings = 0;
  const noteOmission = (side, omitted) => {
    side._bodyOmitted = omitted;
    bodyOmissions[omitted]++;
  };
  for (const row of snapshot.entries) {
    check();
    const httpVersion = protocol(row.protocol);
    const method = /^[!#$%&'*+.^_`|~\w-]{1,20}$/.test(row.method) ? row.method : 'GET';
    const status = Number.isInteger(row.status) && row.status >= 100 && row.status <= 599 ? row.status : 0;
    const request = { method, url: row.url, httpVersion, cookies: [], headers: [], queryString: [], headersSize: -1, bodySize: -1 };
    const content = { size: size(row.contentSize), mimeType: row.type };
    const response = { status, statusText: '', httpVersion, cookies: [], headers: [], content,
      redirectURL: urls.get(row.redirectTo) ?? '', headersSize: -1, bodySize: size(row.bodySize) };
    const transferSize = size(row.transferSize);
    if (transferSize !== -1) response._transferSize = transferSize;
    if (row.hasRequestBody) {
      const json = bodySelection(enabled, row.requestType, row.requestJson);
      if (json.omitted) noteOmission(request, json.omitted);
      else {
        request.bodySize = json.size;
        request.postData = { mimeType: row.requestType, text: json.body };
      }
    }
    if (method !== 'HEAD' && ![101, 204, 205, 304].includes(status)) {
      let json = bodySelection(enabled, row.type, frozen ? row.responseJson : undefined);
      if (!frozen && enabled && jsonType(row.type)) {
        const target = page.devtools.exportBodyTarget(row);
        if (target) {
          try {
            json = await bounded(responseBody(page.driver, target, L.bodyBytes, signal, { jsonOnly: true }),
              DEVTOOLS_LIMITS.commandMs, 'Analysis response body', signal);
          } catch {
            json = { omitted: 'unavailable' };
          }
          check();
          if (page.devtools.exportBodyTarget(row) !== target) json = { omitted: 'unavailable' };
        }
      }
      if (json.omitted) noteOmission(response, json.omitted);
      else Object.assign(content, { text: json.body, size: json.size });
    }
    const { timings, time, elapsed, missing } = harTimings(row);
    if (missing) missingTimings++;
    const redirectFrom = ids.get(row.redirectFrom), redirectTo = ids.get(row.redirectTo);
    entries.push({ _id: ids.get(row.id), ...(redirectFrom ? { _redirectFrom: redirectFrom } : {}),
      ...(redirectTo ? { _redirectTo: redirectTo } : {}), startedDateTime: date(row.wall, snapshot.capturedAt),
      time, ...(elapsed >= 0 ? { _elapsed: elapsed } : {}), request, response, cache: {}, timings });
  }
  const counts = { ...snapshot.counts, bodyOmissions, missingTimings,
    ...(snapshot.counts.withheld ? { withheldReason: 'human-control' } : {}) };
  return { har: { log: { version: '1.2', creator: { name: 'win-browser', version: '1' }, entries } }, counts, ids };
}

function statIfPresent(filename) {
  try { return lstatSync(filename, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function realDirectory(directory) {
  const info = statIfPresent(directory);
  if (!info?.isDirectory() || info.isSymbolicLink() || localPath(realpathSync.native(directory)) !== localPath(directory)) {
    fail('ANALYSIS_WRITE_FAILED', 'Analysis requires real directories under the configured data root');
  }
  return info;
}

async function publish(dataRoot, analysis, id, files, check) {
  const staging = path.join(analysis, `.partial-${id}`);
  const final = path.join(analysis, id);
  const parents = [dataRoot, path.join(dataRoot, 'connections'), path.dirname(analysis)];
  let stagingInfo;
  let analysisInfo;
  const written = [];
  const sameDirectory = (current, before) => current.dev === before.dev && current.ino === before.ino;
  const assertStaging = () => {
    for (const parent of parents) realDirectory(parent);
    if (!sameDirectory(realDirectory(analysis), analysisInfo) || !sameDirectory(realDirectory(staging), stagingInfo)) {
      fail('ANALYSIS_WRITE_FAILED', 'Analysis staging directory changed');
    }
  };
  try {
    check();
    for (const parent of parents) realDirectory(parent);
    try { await mkdir(analysis); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    analysisInfo = realDirectory(analysis);
    if (statIfPresent(final)) fail('ANALYSIS_WRITE_FAILED', 'Analysis destination already exists');
    check();
    await mkdir(staging);
    stagingInfo = realDirectory(staging);
    for (const [name, content] of Object.entries(files)) {
      assertStaging();
      check();
      const filename = path.join(staging, name);
      const file = await open(filename, 'wx');
      written.push(filename);
      try { await writeFile(file, content); }
      finally { await file.close(); }
    }
    assertStaging();
    const stagedFiles = readdirSync(staging, { withFileTypes: true });
    if (stagedFiles.length !== written.length || stagedFiles.some(file => !file.isFile() || !Object.hasOwn(files, file.name))) {
      fail('ANALYSIS_WRITE_FAILED', 'Analysis staging contents changed');
    }
    if (statIfPresent(final)) fail('ANALYSIS_WRITE_FAILED', 'Analysis destination already exists');
    // Keep the authority check and the rename in one turn. A queued Stop,
    // handoff or cancellation cannot run between them.
    check();
    renameSync(staging, final);
    stagingInfo = null;
  } catch (error) {
    if (error instanceof BrowserHostError) throw error;
    fail('ANALYSIS_WRITE_FAILED', 'Could not write the analysis bundle');
  } finally {
    if (stagingInfo) {
      try {
        assertStaging();
        for (const filename of written) await unlink(filename).catch(() => {});
        await rmdir(staging).catch(() => {});
      } catch { /* The original directory is no longer safe to address. */ }
    }
  }
}

export class AnalysisExporter {
  #active = null;
  #completed = 0;

  constructor({ dataRoot, channel, engine }) {
    this.dataRoot = dataRoot;
    this.directory = dataRoot && channel ? connectionPaths(dataRoot, channel).analysis : null;
    this.engine = engine;
  }

  invalidate(page) {
    if (!this.#active || (this.#active.page && this.#active.page !== page)) return;
    try { this.#active.check(); }
    catch (error) { this.#active.controller.abort(error); }
  }

  close() {
    const active = this.#active;
    active?.controller.abort(new BrowserHostError('CONNECTION_CLOSED', 'Browser connection ended'));
    return active?.settled.promise;
  }

  async publishCase(unchecked, caller, requestSignal, selectCase) {
    let timer;
    let flight;
    try {
      const args = validateAnalysisArgs(unchecked);
      assertAnalysisEngine(this.engine, args);
      if (args.action !== 'report' || args.op !== 'publish') fail('INVALID_ARGUMENT', 'Case publication needs op:"publish"');
      const deadline = performance.now() + L.timeoutMs;
      const controller = new AbortController();
      const checkSignals = () => {
        if (caller?.signal?.aborted) fail('CONNECTION_CLOSED', 'Browser connection ended');
        if (requestSignal?.aborted) fail('ABORTED', 'Analysis request cancelled');
        controller.signal.throwIfAborted();
        if (performance.now() >= deadline) fail('TIMEOUT', 'Case report publication timed out');
      };
      checkSignals();
      if (this.#active) fail('ANALYSIS_BUSY', 'An analysis export is already in progress');
      if (this.#completed >= L.exportsPerConnection) fail('ANALYSIS_LIMIT', 'Connection export count limit reached');
      if (!this.directory) fail('ANALYSIS_WRITE_FAILED', 'Analysis storage is unavailable');
      const selected = selectCase(args);
      const check = () => {
        checkSignals();
        selected.check();
      };
      const signal = AbortSignal.any([controller.signal, caller.signal, ...(requestSignal ? [requestSignal] : [])]);
      timer = setTimeout(() => controller.abort(new BrowserHostError('TIMEOUT', 'Case report publication timed out')), L.timeoutMs);
      flight = this.#active = { page: null, check, controller, settled: Promise.withResolvers() };
      const createdAt = new Date().toISOString();
      const { har, ids } = await project({ entries: selected.harRows, counts: {}, capturedAt: createdAt }, null, args.bodies, signal, check, true);
      check();
      const reportId = `rpt_${randomUUID()}`;
      const report = { ...selected.report, reportId, createdAt,
        evidence: selected.report.evidence.map(record => record.kind === 'network' ? { ...record, harId: ids.get(record.id) } : record) };
      const files = sealReport({ report, har });
      if (Object.values(files).reduce((total, content) => total + Buffer.byteLength(content), 0) > L.bundleBytes) {
        fail('ANALYSIS_LIMIT', 'Serialized case report exceeds the size limit; publish without bodies or with fewer records');
      }
      const directory = path.relative(this.dataRoot, path.join(this.directory, reportId)).split(path.sep).join('/');
      await publish(this.dataRoot, this.directory, reportId, files, check);
      this.#completed++;
      const verification = verifyReport(files, 'connection');
      return { disposition: 'executed', reportId, directory, files: Object.keys(files), verification: verification.status,
        findings: report.findings.length, evidence: report.evidence.length, derived: report.derived.length };
    } catch (error) {
      if (error?.code === 'CLOSED_SESSION') fail('CLOSED_TAB', 'The tab browser session is closing or closed', { requestedInputDispatched: false });
      const refusal = error instanceof BrowserHostError ? error
        : new BrowserHostError('ANALYSIS_WRITE_FAILED', 'Could not complete the case report');
      throw Object.assign(refusal, { requestedInputDispatched: false });
    } finally {
      clearTimeout(timer);
      if (flight) {
        this.#active = null;
        flight.settled.resolve();
      }
    }
  }

  async export(unchecked, caller, requestSignal, owned, selectEvidence) {
    let timer;
    let flight;
    try {
      const args = validateAnalysisArgs(unchecked);
      assertAnalysisEngine(this.engine, args);
      if (args.action !== 'report') fail('INVALID_ARGUMENT', 'The browser host accepts only analysis reports');
      const deadline = performance.now() + L.timeoutMs;
      const controller = new AbortController();
      const checkSignals = () => {
        if (caller?.signal?.aborted) fail('CONNECTION_CLOSED', 'Browser connection ended');
        if (requestSignal?.aborted) fail('ABORTED', 'Analysis request cancelled');
        controller.signal.throwIfAborted();
        if (performance.now() >= deadline) fail('TIMEOUT', 'Analysis export timed out');
      };
      checkSignals();
      const selected = args.snapshotId ? selectEvidence(args) : undefined;
      const page = selected?.page ?? owned(args.tabId);
      const generation = page.presentation.generation;
      const check = () => {
        checkSignals();
        if (selected) {
          selected.check();
          return;
        }
        owned(page.id);
        page.presentation.assertObservable();
        if (page.paused) fail('AUTOMATION_PAUSED', 'Automation is paused on this tab');
        if (page.presentation.generation !== generation) fail('PRESENTATION_CHANGED', 'Presentation changed during the export');
        if (args.bodies && page.dialog) fail('DIALOG_OPEN', 'The tab has an open dialog');
      };
      check();
      if (page.profile.temporary) fail('ANALYSIS_TEMPORARY_SESSION', 'Temporary browser sessions cannot be exported');
      if (this.#active) fail('ANALYSIS_BUSY', 'An analysis export is already in progress');
      if (this.#completed >= L.exportsPerConnection) fail('ANALYSIS_LIMIT', 'Connection export count limit reached');
      if (!this.directory) fail('ANALYSIS_WRITE_FAILED', 'Analysis storage is unavailable');

      const signal = AbortSignal.any([controller.signal, caller.signal, ...(requestSignal ? [requestSignal] : [])]);
      timer = setTimeout(() => controller.abort(new BrowserHostError('TIMEOUT', 'Analysis export timed out')), L.timeoutMs);
      flight = this.#active = { page, check, controller, settled: Promise.withResolvers() };
      const capabilities = analysisCapabilities(this.engine);
      const webSocketFrames = !selected && capabilities.webSocketFrames === 'supported';
      const snapshot = selected ?? page.devtools.exportSnapshot({ bodies: args.bodies, webSocketFrames });
      const { har, counts, ids } = await project(snapshot, page, args.bodies, signal, check, Boolean(selected));
      check();
      const exportId = `exp_${randomUUID()}`;
      const manifest = { formatVersion: 1, exportId, engine: this.engine, tabId: page.id, sessionId: page.profile.id,
        capturedAt: snapshot.capturedAt, files: selected ? ['har.json', 'evidence.json'] : webSocketFrames ? ['har.json', 'ws.ndjson'] : ['har.json'],
        capabilities, redaction: 'best-effort', counts, limits: {
          httpEntries: selected ? INVESTIGATION_LIMITS.rows : L.httpEntries,
          webSocketConnections: selected ? 0 : L.webSocketConnections, framesPerConnection: selected ? 0 : L.framesPerConnection,
          bodyBytes: L.bodyBytes, bundleBytes: L.bundleBytes, recorderUrlChars: DEVTOOLS_LIMITS.storedURL,
          recorderRequestBodyChars: DEVTOOLS_LIMITS.requestBody, earlyWorkerTrafficMayBeMissing: true,
        } };
      const files = { 'manifest.json': `${JSON.stringify(manifest)}\n`, 'har.json': `${JSON.stringify(har)}\n` };
      if (webSocketFrames) files['ws.ndjson'] = snapshot.frames.map(frame => `${JSON.stringify(frame)}\n`).join('');
      if (selected) files['evidence.json'] = `${JSON.stringify({ ...selected.index,
        network: selected.entries.map(row => ({ id: row.id, harId: ids.get(row.id), provenance: row.provenance })),
      })}\n`;
      if (Object.values(files).reduce((total, text) => total + Buffer.byteLength(text), 0) > L.bundleBytes) {
        fail('ANALYSIS_LIMIT', 'Serialized analysis bundle exceeds the size limit');
      }
      const directory = path.relative(this.dataRoot, path.join(this.directory, exportId)).split(path.sep).join('/');
      await publish(this.dataRoot, this.directory, exportId, files, check);
      this.#completed++;
      return { disposition: 'executed', exportId, directory, counts };
    } catch (error) {
      if (error?.code === 'CLOSED_SESSION') fail('CLOSED_TAB', 'The tab browser session is closing or closed', { requestedInputDispatched: false });
      const refusal = error instanceof BrowserHostError ? error
        : new BrowserHostError('ANALYSIS_WRITE_FAILED', 'Could not complete the analysis export');
      throw Object.assign(refusal, { requestedInputDispatched: false });
    } finally {
      clearTimeout(timer);
      if (flight) {
        this.#active = null;
        flight.settled.resolve();
      }
    }
  }
}
