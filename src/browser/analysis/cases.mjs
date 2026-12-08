import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { socketView } from '../devtools/socket-evidence.mjs';
import { CASE_LIMITS as C } from '../../shared/analysis/contract.mjs';
import { CORRELATE_ALGORITHM, PRECISION_MS, REPRODUCE_ALGORITHM, correlate, identifiersOf, recordIdentifiers, reproduce } from '../../shared/analysis/case-logic.mjs';
import { summarize } from '../../shared/analysis/case-report.mjs';
import { projectAnalysisRecord, projectLists, projectMatches, summarizeResult } from '../../shared/analysis/result-view.mjs';
import { BrowserHostError, fail } from '../../shared/contract.mjs';
import { COMPARE_ALGORITHM, compareSnapshots, snapshotIndex } from '../../shared/analysis/compare.mjs';
import { comparableRecord, consoleDetail, containsEvidence, matchesFilter, shape } from './investigation.mjs';
import { importSaz } from './saz-import.mjs';
import { importHar } from './har-import.mjs';
import { readOperatorFile } from '../common/operator-files.mjs';
import { redactClip, redactInvestigationText, redactText } from '../common/redact.mjs';

const RFC3339 = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,9})?)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const IDENTITY_FIELD = /user|e-?mail|\bip\b|address|cookie|authorization|passw|token|secret|session|phone/i;
const LOG_FIELDS = { requestId: 'id', traceId: 'id', method: 'method', path: 'path', status: 'integer', errorCode: 'id',
  errorClass: 'text', message: 'text', service: 'text', build: 'id', scenario: 'id', rule: 'id', trigger: 'boolean',
  durationMs: 'number', level: 'text' };
const OBSERVED = new Set(['browser-recorded', 'browser-observed', 'operator-supplied', 'tool-derived']);
const DERIVED = new Set(['comparison', 'snapshot-comparison', 'correlation', 'reproduction']);
const VARIANTS = ['baseline', 'fault', 'fixed'];
const sha256 = data => createHash('sha256').update(data).digest('hex');
const mask = (value, max) => redactClip(String(value ?? ''), max, redactInvestigationText);
const maskPersonal = (value, max) => mask(value, max)
  .replace(/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g, '[email]')
  .replace(/\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/g, '[ip]');
const pathOf = value => {
  try { return new URL(value, 'http://relative.invalid').pathname; }
  catch { return undefined; }
};
const originOf = value => {
  try { return new URL(value).origin; }
  catch { return null; }
};
const decode = input => new TextDecoder('utf-8', { fatal: true }).decode(input);

function projectUrl(value) {
  try {
    const url = new URL(value);
    url.username = url.password = url.search = url.hash = '';
    return redactText(url.href).slice(0, 2000);
  } catch {
    return undefined;
  }
}

function pointerValue(json, pointer) {
  if (pointer === undefined || !json?.body) return undefined;
  let value;
  try { value = JSON.parse(json.body); }
  catch { return undefined; }
  for (const token of pointer.split('/').slice(1)) {
    const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
    value = value && typeof value === 'object' ? value[key] : undefined;
  }
  return ['string', 'number', 'boolean'].includes(typeof value) ? String(value) : undefined;
}

function parseOperatorLog(text) {
  const lines = [];
  const rejected = {};
  let read = 0, droppedFields = 0, refusedFields = 0;
  const reject = code => { rejected[code] = (rejected[code] ?? 0) + 1; };
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    read++;
    if (read > C.operatorLines) { reject('over-limit'); continue; }
    if (Buffer.byteLength(raw) > C.operatorLineBytes) { reject('too-long'); continue; }
    let value;
    try { value = JSON.parse(raw); }
    catch { reject('invalid-json'); continue; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) { reject('invalid-json'); continue; }
    const time = typeof value.time === 'string' && RFC3339.test(value.time) ? Date.parse(value.time) : NaN;
    if (!Number.isFinite(time)) { reject('invalid-time'); continue; }
    const fields = { timeText: value.time };
    for (const [key, item] of Object.entries(value)) {
      if (key === 'time') continue;
      const kind = LOG_FIELDS[key];
      if (!kind) {
        if (IDENTITY_FIELD.test(key)) refusedFields++;
        else droppedFields++;
        continue;
      }
      if (kind === 'boolean') { if (typeof item === 'boolean') fields[key] = item; continue; }
      if (kind === 'integer') { if (Number.isInteger(item)) fields[key] = item; continue; }
      if (kind === 'number') { if (Number.isFinite(item)) fields[key] = item; continue; }
      if (typeof item !== 'string' && typeof item !== 'number') continue;
      if (kind === 'method') fields[key] = String(item).toUpperCase().slice(0, 20);
      else if (kind === 'path') fields[key] = maskPersonal(String(item).split(/[?#]/)[0], 512);
      else if (kind === 'id') fields[key] = mask(item, 128);
      else fields[key] = maskPersonal(item, 300);
    }
    lines.push({ line: read, time, fields,
      identifiers: [...new Set([...identifiersOf(fields.requestId), ...identifiersOf(fields.traceId)])] });
  }
  return { lines, rejected, read, droppedFields, refusedFields };
}

function parseScenario(value) {
  const invalid = reason => fail('OPERATOR_FILE_INVALID', 'Invalid scenario: ' + reason, { requestedInputDispatched: false });
  const text = (item, max) => typeof item === 'string' && item.length > 0 && item.length <= max;
  if (!value || typeof value !== 'object' || value.formatVersion !== 1) invalid('formatVersion must be 1');
  if (!text(value.id, 64)) invalid('id');
  const request = value.trigger?.request;
  if (!request || !text(request.method, 20) || !text(request.path, 512) || !request.path.startsWith('/')) invalid('trigger.request');
  const trigger = { request: { method: request.method.toUpperCase(), path: request.path } };
  const condition = value.trigger.condition;
  if (condition !== undefined) {
    const kinds = ['equals', 'prefix', 'suffix'].filter(key => condition?.[key] !== undefined);
    if (typeof condition?.jsonPointer !== 'string' || (condition.jsonPointer && !condition.jsonPointer.startsWith('/'))
      || kinds.length !== 1 || !text(condition[kinds[0]], 256)) invalid('trigger.condition');
    trigger.condition = { jsonPointer: condition.jsonPointer, [kinds[0]]: condition[kinds[0]] };
  }
  if (value.trigger.serverLogRule !== undefined) {
    if (!text(value.trigger.serverLogRule, 64)) invalid('trigger.serverLogRule');
    trigger.serverLogRule = value.trigger.serverLogRule;
  }
  const origins = {};
  for (const variant of VARIANTS) {
    const origin = value.origins?.[variant];
    if (origin === undefined) continue;
    let parsed;
    try { parsed = new URL(origin); }
    catch { invalid('origins.' + variant); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== String(origin).replace(/\/$/, '')) invalid('origins.' + variant);
    origins[variant] = parsed.origin;
  }
  const expect = {};
  for (const variant of VARIANTS) {
    const item = value.expect?.[variant];
    if (item === undefined) continue;
    const out = {};
    if (item.status !== undefined) {
      const numeric = Number.isInteger(item.status) && item.status >= 100 && item.status <= 599;
      if (!numeric && !/^[1-5]xx$/i.test(String(item.status))) invalid('expect.' + variant + '.status');
      out.status = numeric ? item.status : String(item.status).toLowerCase();
    }
    if (item.errorCode !== undefined) {
      if (!text(String(item.errorCode), 64)) invalid('expect.' + variant + '.errorCode');
      out.errorCode = String(item.errorCode);
    }
    if (item.responseShape !== undefined) {
      if (!Array.isArray(item.responseShape) || item.responseShape.length > 20 || !item.responseShape.every(node =>
        typeof node?.path === 'string' && (node.type === undefined || typeof node.type === 'string'))) invalid('expect.' + variant + '.responseShape');
      out.responseShape = item.responseShape.map(({ path: pointer, type }) => type ? { path: pointer, type } : { path: pointer });
    }
    if (item.console !== undefined) {
      const { level, text: message } = item.console ?? {};
      if ((level !== undefined && !['error', 'warn', 'info', 'log', 'debug'].includes(level))
        || (message !== undefined && !text(message, 200))) invalid('expect.' + variant + '.console');
      out.console = { ...(level ? { level } : {}), ...(message ? { text: message } : {}) };
    }
    expect[variant] = out;
  }
  const attempts = {};
  for (const variant of VARIANTS) {
    const count = value.attempts?.[variant];
    if (count === undefined) continue;
    if (!Number.isInteger(count) || count < 0 || count > 20) invalid('attempts.' + variant);
    attempts[variant] = count;
  }
  return { id: value.id, ...(text(value.title, 200) ? { title: mask(value.title, 200) } : {}), origins, trigger, expect, attempts };
}

function networkRecord(snapshot, row, bodies) {
  const record = comparableRecord(row);
  return {
    id: row.id, kind: 'network', source: 'browser-recorded', layer: 'browser', snapshotId: snapshot.id,
    ...(row.replayOf ? { replayOf: row.replayOf } : {}), ...(row.replaySourceOmitted ? { replaySourceOmitted: true } : {}),
    ...(row.modifiedBy ? { modifiedBy: row.modifiedBy } : {}),
    url: row.url, method: row.method, status: row.status, state: row.state, resource: row.resource, type: row.type,
    protocol: row.protocol, wall: row.wall, elapsed: row.elapsed, timings: row.timings, provenance: row.provenance,
    correlation: row.correlation, errorSignals: row.errorSignals, requestHeaders: row.requestHeaders, responseHeaders: row.responseHeaders,
    ...(row.setCookieAttributes ? { setCookieAttributes: row.setCookieAttributes } : {}),
    redirectFrom: row.redirectFrom, redirectTo: row.redirectTo, redirectFromOmitted: row.redirectFromOmitted,
    redirectToOmitted: row.redirectToOmitted, requestShape: record.requestShape, responseShape: record.responseShape,
    ...(bodies ? { requestJson: row.requestJson, responseJson: row.responseJson } : {}),
  };
}

const consoleRecord = (snapshot, row) => ({ kind: 'console', source: 'browser-recorded', layer: 'browser', snapshotId: snapshot.id,
  ...consoleDetail(row) });
const windowRecord = (snapshot, window) => ({ kind: 'human-control-window', source: 'browser-recorded', layer: 'browser',
  snapshotId: snapshot.id, ...window });

export class Cases {
  #cases = new Map();

  constructor({ dataRoot, investigation }) {
    this.dataRoot = dataRoot;
    this.investigation = investigation;
  }

  #case(caseId, owner) {
    const found = this.#cases.get(caseId);
    if (!found || found.owner !== owner) fail('CASE_UNAVAILABLE', 'Unknown or closed case');
    return found;
  }

  #id(c, letter) {
    c.counters[letter] = (c.counters[letter] ?? 0) + 1;
    return `${c.id.slice(5)}.${letter}${c.counters[letter]}`;
  }

  #derived(c, record) {
    if ([...c.records.values()].filter(item => DERIVED.has(item.kind)).length >= C.derived) {
      fail('CASE_LIMIT', 'The case holds the maximum number of derived results');
    }
    c.records.set(record.id, record);
    return record;
  }

  #sources(c, owned, owner) {
    const sources = [];
    for (const [snapshotId, meta] of c.snapshots) {
      if (meta.disposed || this.investigation.stateOf(snapshotId) === 'disposed') continue;
      sources.push(this.investigation.access(snapshotId, owned, owner));
    }
    return sources;
  }

  #snapshotOf(sources, id) {
    const snapshotId = 'snap_' + String(id).split('.')[0];
    return sources.find(item => item.snapshot.id === snapshotId)?.snapshot;
  }

  #resolve(c, sources, id, bodies = false) {
    if (c.records.has(id)) return c.records.get(id);
    const snapshot = this.#snapshotOf(sources, id);
    if (!snapshot) return null;
    if (snapshot.networkById.has(id)) {
      const record = networkRecord(snapshot, snapshot.networkById.get(id), bodies);
      if (c.marks.has(id)) record.annotation = c.marks.get(id);
      return record;
    }
    if (snapshot.consoleById.has(id)) return consoleRecord(snapshot, snapshot.consoleById.get(id));
    const socket = snapshot.websocket.find(row => row.id === id);
    if (socket) return { ...socketView(socket, bodies), kind: 'websocket', layer: 'browser', source: 'browser-recorded', snapshotId: snapshot.id };
    if (snapshot.windowsById.has(id)) return windowRecord(snapshot, snapshot.windowsById.get(id));
    return null;
  }

  #search(c, owned, owner, args) {
    const sources = this.#sources(c, owned, owner);
    const matches = [];
    const text = args.text.toLowerCase();
    for (const { snapshot } of sources) {
      for (const kind of ['network', 'console', 'websocket']) {
        for (const row of snapshot[kind]) {
          if (matchesFilter({ text }, kind, row) || containsEvidence(c.marks.get(row.id)?.comment, text)) matches.push({ snapshotId: snapshot.id, kind, id: row.id });
        }
      }
    }
    for (const r of c.records.values()) {
      if (r.kind === 'operator-log') continue;
      if (containsEvidence([r.kind, r.fields, r.lines, r.url, r.result, r.scenario, r.variant, r.summary], text)) matches.push({ kind: r.kind, id: r.id });
    }
    for (const [file, log] of c.logs) {
      for (const row of log.lines) {
        if (containsEvidence(row.fields, text)) matches.push({ kind: 'operator-log', file, line: row.line, id: log.ids.get(row.line) });
      }
    }
    return projectMatches({ caseId: c.id, searchScope: 'retained-masked-evidence' }, matches, args);
  }

  caseOp(args, owner, owned) {
    if (args.op === 'open') {
      if ([...this.#cases.values()].filter(item => item.owner === owner).length >= C.cases) {
        fail('CASE_LIMIT', 'Close a case before opening another');
      }
      const id = 'case_' + randomUUID();
      const title = mask(args.title, 200);
      this.#cases.set(id, { id, owner, title, openedAt: new Date().toISOString(), snapshots: new Map(), records: new Map(),
        logs: new Map(), marks: new Map(), scenario: null, counters: {} });
      return { caseId: id, title, limits: { snapshots: C.snapshotsPerCase, views: C.viewsPerCase, findings: C.findings } };
    }
    const c = this.#case(args.caseId, owner);
    if (args.op === 'mark' || args.op === 'unmark') {
      const snapshot = this.#snapshotOf(this.#sources(c, owned, owner), args.id);
      if (!snapshot?.networkById.has(args.id)) fail('UNKNOWN_ENTRY', 'Unknown HTTP evidence in this case');
      if (args.op === 'unmark') c.marks.delete(args.id);
      else {
        if (!c.marks.has(args.id) && c.marks.size >= C.marks) fail('CASE_LIMIT', 'Remove a mark before adding another');
        c.marks.set(args.id, { source: 'agent-authored', ...(args.text ? { comment: maskPersonal(args.text, 512) } : {}) });
      }
      return { caseId: c.id, id: args.id, marked: c.marks.has(args.id), annotation: c.marks.get(args.id) };
    }
    if (args.op === 'view' && args.text) return this.#search(c, owned, owner, args);
    if (args.op === 'close') {
      for (const snapshotId of c.snapshots.keys()) this.investigation.release(snapshotId, c.id);
      this.#cases.delete(c.id);
      return { caseId: c.id, closed: true, released: c.snapshots.size };
    }
    if (c.marks.size) this.#sources(c, owned, owner);
    const snapshots = [...c.snapshots].map(([snapshotId, meta]) => ({ snapshotId, label: meta.label, ...meta.info,
      run: meta.runId, state: meta.disposed ? 'disposed' : this.investigation.stateOf(snapshotId) }));
    return projectLists({ caseId: c.id, title: c.title, openedAt: c.openedAt,
      scenario: c.scenario, publishable: snapshots.every(snapshot => !snapshot.temporary) }, {
      snapshots,
      ...(c.marks.size ? { marks: [...c.marks].map(([id, annotation]) => ({ id, ...annotation })) } : {}),
      records: [...c.records.values()].reverse().map(record => ({ id: record.id, kind: record.kind, source: record.source, summary: summarize(record) })),
      operatorLogs: [...c.logs].map(([slug, log]) => ({ slug, fileDigest: log.digest, lines: log.lines.length })),
    }, args);
  }

  #join(c, snapshotId, { label, run }, owned, owner) {
    const { snapshot } = this.investigation.access(snapshotId, owned, owner);
    if (run && snapshot.coverage.selection) fail('INVALID_ARGUMENT', 'Reproduction attempts require a full snapshot');
    this.investigation.retain(snapshotId, owned, owner, c.id);
    const meta = { label: label ? mask(label, 64) : undefined,
      info: { tabId: snapshot.tabId, sessionId: snapshot.sessionId, capturedAt: snapshot.capturedAt, temporary: snapshot.temporary,
        selection: snapshot.coverage.selection } };
    if (run) {
      const id = this.#id(c, 'r');
      c.records.set(id, { id, kind: 'run', source: 'agent-authored', layer: 'tool', snapshotId, variant: run.variant,
        attempt: run.attempt, procedureDigest: run.procedure ? sha256(run.procedure) : undefined,
        summary: run.summary ? mask(run.summary, 300) : undefined });
      meta.runId = id;
    }
    c.snapshots.set(snapshotId, meta);
    return meta.runId;
  }

  async snapshot(args, owned, caller, signal) {
    if (!args.caseId) return await this.investigation.capture(args, owned, caller, signal);
    const c = this.#case(args.caseId, caller.sessionId);
    if (c.snapshots.size >= C.snapshotsPerCase) fail('CASE_LIMIT', 'The case holds the maximum number of snapshots');
    const result = await this.investigation.capture(args, owned, caller, signal, { retainFor: c.id });
    if (this.#cases.get(c.id) !== c) {
      this.investigation.release(result.snapshotId, c.id);
      fail('CASE_UNAVAILABLE', 'The case closed during the snapshot');
    }
    try {
      const runId = this.#join(c, result.snapshotId, args, owned, caller.sessionId);
      return { ...result, caseId: c.id, label: c.snapshots.get(result.snapshotId).label, runId };
    } catch (error) {
      this.investigation.release(result.snapshotId, c.id);
      throw error;
    }
  }

  async attach(args, owned, owner) {
    const c = this.#case(args.caseId, owner);
    if (args.snapshotId) {
      if (c.snapshots.has(args.snapshotId)) fail('INVALID_ARGUMENT', 'The snapshot is already in this case');
      if (c.snapshots.size >= C.snapshotsPerCase) fail('CASE_LIMIT', 'The case holds the maximum number of snapshots');
      return { caseId: c.id, snapshotId: args.snapshotId, runId: this.#join(c, args.snapshotId, args, owned, owner) };
    }
    if (args.view) return this.#attachView(c, owned, args.view);
    if (args.report) return this.#attachReport(c, args.report);
    if (args.har || args.saz) return await this.#attachArchive(c, args.har ? 'har' : 'saz', args.har ?? args.saz);
    if (args.operatorLog) return await this.#attachLog(c, args.operatorLog);
    return await this.#attachScenario(c, args.scenario);
  }

  #attachView(c, owned, { tabId, snap, text }) {
    const page = owned(tabId);
    if (!page.connected || page.closed) fail('CLOSED_TAB', 'Unknown or closed tab');
    page.presentation.assertObservable();
    if (page.paused) fail('AUTOMATION_PAUSED', 'Automation is paused on this tab');
    if (!page.base || page.base.snapshotId !== snap) fail('STALE_VIEW', 'Observe the tab again and attach its latest snapshot id');
    if ([...c.records.values()].filter(record => record.kind === 'page-view').length >= C.viewsPerCase) {
      fail('CASE_LIMIT', 'The case holds the maximum number of page views');
    }
    const wanted = text?.toLowerCase();
    const lines = [];
    let budget = C.viewBytes;
    let truncated = false;
    for (const value of page.base.view.lines.values()) {
      for (const piece of (Array.isArray(value) ? value : [value]).flatMap(item => String(item).split('\n'))) {
        if (wanted && !piece.toLowerCase().includes(wanted)) continue;
        const line = mask(piece, 400);
        budget -= Buffer.byteLength(line) + 1;
        if (budget < 0) { truncated = true; break; }
        lines.push(line);
      }
      if (truncated) break;
    }
    const id = this.#id(c, 'v');
    c.records.set(id, { id, kind: 'page-view', source: 'browser-observed', layer: 'browser', tabId, snap,
      url: projectUrl(page.base.url), capturedAt: new Date().toISOString(), lines, truncated });
    return { caseId: c.id, id, lines: lines.length, truncated };
  }

  #attachReport(c, report) {
    const fields = {};
    for (const key of ['requestId', 'traceId', 'errorCode']) if (report[key] !== undefined) fields[key] = mask(report[key], 128);
    if (report.message !== undefined) fields.message = maskPersonal(report.message, 300);
    if (report.url !== undefined) {
      const url = projectUrl(report.url);
      if (url) fields.url = url;
    }
    if (report.at !== undefined) Object.assign(fields, { at: report.at, atPrecision: report.atPrecision ?? 'minute' });
    const id = this.#id(c, 'u');
    c.records.set(id, { id, kind: 'user-report', source: 'user-reported', layer: 'user', fields });
    return { caseId: c.id, id, fields };
  }

  async #operatorFile(directory, name, maxBytes, binary = false) {
    if (!this.dataRoot) fail('OPERATOR_FILE_UNAVAILABLE', 'No data root is configured', { requestedInputDispatched: false });
    const file = await readOperatorFile(path.resolve(this.dataRoot, directory), name, maxBytes);
    if (file.status === 'over-limit') fail('ANALYSIS_LIMIT', 'The operator file exceeds its size limit');
    if (!file.input) fail('OPERATOR_FILE_UNAVAILABLE', `Place a regular file at ${directory}/${name} under the data root`);
    if (binary) return file;
    try { return { input: file.input, text: decode(file.input) }; }
    catch { fail('OPERATOR_FILE_INVALID', 'The operator file is not UTF-8'); }
  }

  async #attachArchive(c, format, slug) {
    const { input, text } = await this.#operatorFile('analysis-inbox', slug + '.' + format, C.operatorBytes, format === 'saz');
    const rows = format === 'saz' ? await importSaz(input) : importHar(text);
    if (this.#cases.get(c.id) !== c) fail('CASE_UNAVAILABLE', 'The case closed during archive import');
    const fileDigest = sha256(input);
    const existing = [...c.records.values()].filter(record => ['har-entry', 'saz-entry'].includes(record.kind));
    const prior = existing.filter(record => record.fileDigest === fileDigest);
    if (prior.length) return { caseId: c.id, fileDigest, ids: prior.map(record => record.id) };
    if (rows.length + existing.length > C.harEntries) fail('ANALYSIS_LIMIT', 'The archived HTTP entries exceed the case limit');
    const ids = rows.map(({ index, fields }) => {
      const id = this.#id(c, 'h');
      c.records.set(id, { id, kind: format + '-entry', source: 'operator-supplied', layer: 'operator', slug, fileDigest, index, fields });
      return id;
    });
    return { caseId: c.id, fileDigest, ids };
  }

  async #attachLog(c, slug) {
    const { input, text } = await this.#operatorFile('analysis-inbox', slug + '.jsonl', C.operatorBytes);
    const parsed = parseOperatorLog(text);
    const digest = sha256(input);
    c.logs.set(slug, { digest, lines: parsed.lines, ids: new Map() });
    return { caseId: c.id, operatorLog: slug, fileDigest: digest,
      lines: { read: parsed.read, accepted: parsed.lines.length, rejected: parsed.rejected },
      droppedFields: parsed.droppedFields, refusedFields: parsed.refusedFields };
  }

  async #attachScenario(c, slug) {
    const { input, text } = await this.#operatorFile('analysis-scenarios', slug + '.json', C.scenarioBytes);
    let scenario;
    try { scenario = parseScenario(JSON.parse(text)); }
    catch (error) {
      if (error instanceof BrowserHostError) throw error;
      fail('OPERATOR_FILE_INVALID', 'The scenario file is not valid JSON');
    }
    const id = this.#id(c, 's');
    c.records.set(id, { id, kind: 'scenario', source: 'operator-supplied', layer: 'server', file: slug, fileDigest: sha256(input), scenario });
    c.scenario = id;
    return { caseId: c.id, id, scenario };
  }

  #logRecord(c, slug, line) {
    const log = c.logs.get(slug);
    if (log.ids.has(line.line)) return c.records.get(log.ids.get(line.line));
    if ([...c.records.values()].filter(record => record.kind === 'operator-log').length >= C.retainedLines) {
      fail('CASE_LIMIT', 'The case holds the maximum number of operator log lines');
    }
    const id = this.#id(c, 'l');
    const record = { id, kind: 'operator-log', source: 'operator-supplied', layer: 'server', file: slug, fileDigest: log.digest,
      line: line.line, time: line.time, fields: line.fields, identifiers: line.identifiers };
    c.records.set(id, record);
    log.ids.set(line.line, id);
    return record;
  }

  #anchor(record) {
    if (record.kind === 'user-report') {
      const { fields } = record;
      const at = fields.at === undefined ? NaN : Date.parse(fields.at);
      const precision = PRECISION_MS[fields.atPrecision] ?? PRECISION_MS.minute;
      return { id: record.id, identifiers: [...new Set([...identifiersOf(fields.requestId), ...identifiersOf(fields.traceId)])],
        time: Number.isFinite(at) ? { from: at - precision, to: at + precision } : null, path: fields.url ? pathOf(fields.url) : undefined };
    }
    if (record.kind === 'network') {
      return { id: record.id, identifiers: recordIdentifiers(record.correlation), time: { from: record.wall, to: record.wall },
        method: record.method, path: pathOf(record.url), status: record.status ?? null };
    }
    if (record.kind === 'operator-log') {
      return { id: record.id, identifiers: record.identifiers, time: { from: record.time, to: record.time },
        method: record.fields.method, path: record.fields.path, status: record.fields.status ?? null };
    }
    fail('INVALID_ARGUMENT', 'The anchor must be a user report, HTTP evidence or an operator log line');
  }

  correlate(args, owned, owner) {
    const c = this.#case(args.caseId, owner);
    const sources = this.#sources(c, owned, owner);
    const anchorRecord = args.anchor ? this.#resolve(c, sources, args.anchor)
      : [...c.records.values()].reverse().find(record => record.kind === 'user-report');
    if (!anchorRecord) fail(args.anchor ? 'UNKNOWN_ENTRY' : 'INVALID_ARGUMENT', args.anchor ? 'Unknown anchor' : 'Attach a user report or pass anchor');
    const anchor = this.#anchor(anchorRecord);
    const browser = sources.flatMap(({ snapshot }) => snapshot.network.map(row => ({ id: row.id, identifiers: recordIdentifiers(row.correlation),
      time: row.wall, method: row.method, path: pathOf(row.url), status: row.status ?? null,
      body: row.responseJson?.body ? 'available' : row.responseJson?.omitted ?? 'not-requested' })));
    const lines = [...c.logs].flatMap(([slug, log]) => log.lines.map(line => ({ slug, line })));
    const logs = lines.map(({ slug, line }) => ({ id: `${slug}#${line.line}`, identifiers: line.identifiers, time: line.time,
      method: line.fields.method, path: line.fields.path, status: line.fields.status ?? null }));
    const base = {
      anchor, skewMs: args.clockSkewMs ?? 2000,
      windows: sources.flatMap(({ snapshot }) => snapshot.coverage.humanControlWindows.map(({ id, start, end }) => ({ id, start, end }))),
      coverage: sources.map(({ snapshot }) => ({ snapshotId: snapshot.id, recordedSince: snapshot.coverage.recordedSince,
        capturedAt: snapshot.capturedAt, selection: snapshot.coverage.selection })),
      logsSupplied: c.logs.size > 0,
      views: [...c.records.values()].filter(record => record.kind === 'page-view').map(record => record.id),
    };
    const first = correlate({ ...base, browser, logs });
    const cited = new Set(Object.values(first.ledger).flatMap(item => item.evidence));
    const logIds = new Map();
    for (const { slug, line } of lines) {
      const temporary = `${slug}#${line.line}`;
      if (cited.has(temporary)) logIds.set(temporary, this.#logRecord(c, slug, line).id);
    }
    const inputs = { ...base, browser: browser.filter(item => cited.has(item.id)),
      logs: logs.filter(item => logIds.has(item.id)).map(item => ({ ...item, id: logIds.get(item.id) })),
      considered: { browser: browser.length, logs: logs.length,
        logFiles: [...c.logs].map(([slug, log]) => ({ slug, fileDigest: log.digest, lines: log.lines.length })) } };
    const result = correlate(inputs);
    const id = this.#id(c, 'x');
    const references = [...new Set([anchor.id, ...Object.values(result.ledger).flatMap(item => item.evidence).filter(Boolean)])];
    this.#derived(c, { id, kind: 'correlation', source: 'tool-derived', layer: 'tool', algorithm: CORRELATE_ALGORITHM, inputs, result, references });
    return { caseId: c.id, id, ...summarizeResult('correlation', result) };
  }

  compare(args, owned, owner) {
    const c = this.#case(args.caseId, owner);
    for (const selector of [args.before, args.after]) {
      if (!c.snapshots.has(selector.snapshotId)) fail('INVALID_ARGUMENT', 'Both snapshots must be in the case');
    }
    const id = this.#id(c, 'k');
    if (args.scope === 'snapshots') {
      const a = this.investigation.access(args.before.snapshotId, owned, owner);
      const b = this.investigation.access(args.after.snapshotId, owned, owner);
      if (a.snapshot.coverage.selection || b.snapshot.coverage.selection) {
        fail('INVALID_ARGUMENT', 'Compare full snapshots, or compare two evidence ids');
      }
      const inputs = { before: snapshotIndex(a.snapshot.network, a.snapshot.console), after: snapshotIndex(b.snapshot.network, b.snapshot.console) };
      const result = compareSnapshots(inputs.before, inputs.after);
      a.check();
      b.check();
      this.#derived(c, { id, kind: 'snapshot-comparison', source: 'tool-derived', layer: 'tool', algorithm: COMPARE_ALGORITHM,
        before: args.before, after: args.after, inputs, result, references: [] });
      return { caseId: c.id, id, before: args.before, after: args.after,
        ...summarizeResult('snapshot-comparison', result) };
    }
    const { output, inputs, snapshots: [a, b] } = this.investigation.compare(args, owned, owner, { crossPage: true });
    const { before, after, ...result } = output;
    const scope = { sameTab: a.tabId === b.tabId, sameSession: a.sessionId === b.sessionId };
    this.#derived(c, { id, kind: 'comparison', source: 'tool-derived', layer: 'tool', algorithm: COMPARE_ALGORITHM,
      before, after, inputs, result, ...scope, references: [before.id, after.id] });
    return { caseId: c.id, id, ...output, ...scope };
  }

  reproduce(args, owned, owner) {
    const c = this.#case(args.caseId, owner);
    const scenarioRecord = c.records.get(c.scenario);
    if (!scenarioRecord) fail('SCENARIO_UNAVAILABLE', 'Attach a scenario before judging reproduction');
    const runs = [...c.records.values()].filter(record => record.kind === 'run');
    if (!runs.length) fail('INVALID_ARGUMENT', 'Take case snapshots with run to record attempts');
    const sources = this.#sources(c, owned, owner).map(item => item.snapshot);
    const ordered = sources.filter(snapshot => !snapshot.coverage.selection).sort((x, y) => x.capturedMono - y.capturedMono);
    const { scenario } = scenarioRecord;
    const lines = [...c.logs].flatMap(([slug, log]) => log.lines.map(line => ({ slug, line })));
    const runInputs = runs.map(run => {
      const base = { id: run.id, variant: run.variant, attempt: run.attempt, snapshotId: run.snapshotId,
        procedureDigest: run.procedureDigest, targets: [], console: [], logs: [] };
      const snapshot = sources.find(item => item.id === run.snapshotId);
      if (!snapshot) return base;
      if (snapshot.simulated || snapshot.network.some(row => row.modifiedBy)) {
        fail('SIMULATED_TRAFFIC', 'A fixture-modified attempt cannot confirm an original server fault');
      }
      const previous = ordered.filter(item => item.tabId === snapshot.tabId && item.capturedMono < snapshot.capturedMono).at(-1);
      const fromNetwork = previous?.sequence.network ?? -Infinity;
      const fromConsole = previous?.sequence.console ?? -Infinity;
      const targets = snapshot.network.filter(row => row.seq > fromNetwork && row.method.toUpperCase() === scenario.trigger.request.method
        && pathOf(row.url) === scenario.trigger.request.path).map(row => ({
        id: row.id, origin: originOf(row.url), method: row.method.toUpperCase(), path: pathOf(row.url), status: row.status ?? null,
        errorCodes: [...new Set((row.errorSignals?.codes ?? []).map(code => String(code.value)))].sort(),
        responseShape: (shape(row.responseJson).entries ?? []).map(({ path: pointer, type }) => ({ path: pointer, type })),
        requestValue: pointerValue(row.requestJson, scenario.trigger.condition?.jsonPointer),
        identifiers: recordIdentifiers(row.correlation),
      }));
      const wanted = new Set(targets.flatMap(target => target.identifiers));
      const logs = lines.filter(({ line }) => line.identifiers.some(value => wanted.has(value))).map(({ slug, line }) => {
        const record = this.#logRecord(c, slug, line);
        return { id: record.id, identifiers: line.identifiers, trigger: line.fields.trigger, scenario: line.fields.scenario,
          rule: line.fields.rule, build: line.fields.build, status: line.fields.status ?? null };
      });
      const consoleRows = snapshot.console.filter(row => row.seq > fromConsole && (row.level === 'error' || row.level === 'warn'))
        .slice(-100).map(row => ({ id: row.id, level: row.level, message: row.message }));
      return { ...base, targets, console: consoleRows, logs };
    });
    const inputs = { scenario: { ...scenario }, runs: runInputs };
    const result = reproduce(inputs);
    const id = this.#id(c, 'y');
    const references = [scenarioRecord.id, ...runs.map(run => run.id),
      ...result.attempts.flatMap(attempt => [attempt.request, ...attempt.logs]).filter(Boolean)];
    this.#derived(c, { id, kind: 'reproduction', source: 'tool-derived', layer: 'tool', algorithm: REPRODUCE_ALGORITHM,
      inputs, result, references: [...new Set(references)] });
    return { caseId: c.id, id, ...result };
  }

  get(args, owned, owner) {
    const c = this.#case(args.caseId, owner);
    const record = this.#resolve(c, this.#sources(c, owned, owner), args.id);
    if (!record) fail('UNKNOWN_ENTRY', 'Unknown evidence in this case');
    return { caseId: c.id, ...projectAnalysisRecord(record, args) };
  }

  publication(args, owned, owner) {
    const c = this.#case(args.caseId, owner);
    const sources = this.#sources(c, owned, owner);
    const resolve = id => this.#resolve(c, sources, id, args.bodies);
    const problems = [];
    const findings = args.findings.map((finding, index) => {
      const records = finding.evidence.map(resolve);
      const unknown = finding.evidence.filter((_id, position) => !records[position]);
      if (unknown.length) problems.push({ index, code: 'unknown-evidence', ids: unknown });
      const basis = [...new Set(records.filter(Boolean).map(record => record.source))].sort();
      if (finding.kind === 'observation' && !basis.some(source => OBSERVED.has(source))) {
        problems.push({ index, code: 'observation-without-observed-evidence' });
      }
      if (finding.kind === 'inference' && !finding.confidence) problems.push({ index, code: 'inference-without-confidence' });
      if (finding.kind === 'gap' && !finding.missing?.length
        && !records.some(record => record?.kind === 'correlation' || record?.kind === 'human-control-window')) {
        problems.push({ index, code: 'gap-without-missing-evidence' });
      }
      return { id: `${c.id.slice(5)}.f${index + 1}`, kind: finding.kind, claim: maskPersonal(finding.claim, C.claimChars),
        evidence: finding.evidence, ...(finding.confidence ? { confidence: finding.confidence } : {}),
        ...(finding.missing ? { missing: finding.missing.map(code => mask(code, 64)) } : {}), basis };
    });
    if (problems.length) fail('FINDING_INVALID', 'Fix the findings and publish again', { problems, requestedInputDispatched: false });
    const queue = [...c.records.keys(), ...c.marks.keys(), ...findings.flatMap(finding => finding.evidence)];
    for (const record of c.records.values()) queue.push(...(record.references ?? []));
    const included = new Map();
    while (queue.length) {
      const id = queue.shift();
      if (included.has(id)) continue;
      const record = resolve(id);
      if (!record) continue;
      included.set(id, record);
      if (record.kind === 'network') for (const next of [record.redirectFrom, record.redirectTo]) if (next) queue.push(next);
    }
    const temporary = [...included.values()].some(record => record.snapshotId
      && sources.find(item => item.snapshot.id === record.snapshotId)?.snapshot.temporary);
    if (temporary) fail('ANALYSIS_TEMPORARY_SESSION', 'Evidence from a temporary browser session cannot be published');
    const compared = new Set([...included.values()].filter(record => record.kind === 'snapshot-comparison')
      .flatMap(record => [record.before.snapshotId, record.after.snapshotId]));
    const snapshots = sources.filter(({ snapshot }) => !snapshot.temporary).map(({ snapshot }) => {
      const { dropped, withheld, incomplete, omitted, recordedSince, evictedUntil, humanControlWindows, bodies, sources: mapped,
        selection } = snapshot.coverage;
      return { snapshotId: snapshot.id, label: c.snapshots.get(snapshot.id)?.label, tabId: snapshot.tabId, sessionId: snapshot.sessionId,
        capturedAt: snapshot.capturedAt, coverage: { dropped, withheld, incomplete, omitted, recordedSince, evictedUntil, bodies,
          sources: mapped, selection,
          humanControlWindows: humanControlWindows.map(({ id, start, end, withheld: count }) => ({ id, start, end, withheld: count })) },
        ...(compared.has(snapshot.id) ? { index: snapshotIndex(snapshot.network, snapshot.console) } : {}) };
    });
    const records = [...included.values()].map(({ references, ...record }) => DERIVED.has(record.kind) ? { ...record, references } : record);
    const harRows = [...included.values()].filter(record => record.kind === 'network')
      .map(record => this.#snapshotOf(sources, record.id).networkById.get(record.id));
    return {
      check: () => {
        if (this.#cases.get(c.id) !== c) fail('CASE_UNAVAILABLE', 'The case closed during publication');
        for (const source of sources) source.check();
      },
      harRows,
      report: { formatVersion: 2, kind: 'case-report', caseId: c.id, title: c.title, engine: 'camoufox',
        algorithms: { compare: COMPARE_ALGORITHM, correlate: CORRELATE_ALGORITHM, reproduce: REPRODUCE_ALGORITHM },
        snapshots, evidence: records.filter(record => !DERIVED.has(record.kind)), derived: records.filter(record => DERIVED.has(record.kind)),
        findings },
    };
  }

  onSnapshotDisposed(snapshotId) {
    for (const c of this.#cases.values()) {
      const meta = c.snapshots.get(snapshotId);
      if (meta) {
        meta.disposed = true;
        const prefix = snapshotId.slice(5) + '.';
        for (const id of c.marks.keys()) if (id.startsWith(prefix)) c.marks.delete(id);
      }
    }
  }

  close() {
    this.#cases.clear();
  }
}
