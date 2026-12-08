import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { inspectionRegistration } from '../../shared/inspection-policy.mjs';
import { ANALYSIS_LIMITS as A, CASE_LIMITS, INVESTIGATION_LIMITS as L } from '../../shared/analysis/contract.mjs';
import { bounded } from '../../shared/async.mjs';
import { BrowserHostError, fail } from '../../shared/contract.mjs';
import { compareRecords, recordCompareInput } from '../../shared/analysis/compare.mjs';
import { DEVTOOLS_LIMITS } from '../devtools/limits.mjs';
import { generatedScriptBytes, responseBody } from '../devtools/reads.mjs';
import { containsVisible, redactClip } from '../common/redact.mjs';
import { socketView } from '../devtools/socket-evidence.mjs';
import { resolveOperatorMap } from './source-maps.mjs';

const jsonType = type => type === 'application/json' || /^application\/[^/]+\+json$/.test(type);
const errorTextType = type => /^(?:text\/(?:html|plain|xml)|application\/xml)$/.test(type);
const jsType = type => /^(?:application|text)\/(?:x-)?(?:ecmascript|javascript)(?:1\.[0-5])?$/.test(type)
  || ['text/jscript', 'text/livescript'].includes(type);
const measured = value => Number.isFinite(value) && value >= 0;
const excerptless = ({ context, ...mapping }) => mapping;
const generated = position => position && { url: position.url, line: position.line, column: position.column };
const knownDocument = row => row.provenance.document !== undefined && row.provenance.frame !== undefined;
const sameDocument = (a, b) => knownDocument(a) && a.provenance.document === b.provenance.document
  && a.provenance.frame === b.provenance.frame;
const SHAPE_BUDGET = 12000;

function assertPage(page) {
  if (!page.connected || page.closed) fail('CLOSED_TAB', 'Unknown or closed tab');
  page.presentation.assertObservable();
  if (page.paused) fail('AUTOMATION_PAUSED', 'Automation is paused on this tab');
}

function provenance(row) {
  const { scope, frame, document } = row.provenance;
  return { scope, frameId: frame === undefined ? null : 'f' + frame,
    documentId: document === undefined ? null : 'd' + document };
}

async function recordedBody(page, row, signal, check, read) {
  check();
  const target = page.devtools.exportBodyTarget(row);
  if (!target) return undefined;
  let result;
  try {
    result = await bounded(read(target), DEVTOOLS_LIMITS.commandMs, 'Investigation response body', signal);
  } catch {
    result = undefined;
  }
  check();
  return page.devtools.exportBodyTarget(row) === target ? result : undefined;
}

async function freezeBodies(page, rows, signal, check) {
  for (const row of rows) {
    if (row.method === 'HEAD' || [101, 204, 205, 304].includes(row.status)) continue;
    if (row.modifiedBy?.edits?.split(',').includes('body') && !['declined', 'released'].includes(row.modifiedBy.outcome)) {
      if (jsonType(row.type)) row.responseJson = { omitted: 'fixture-body-edit' };
      continue;
    }
    const failed = Number.isInteger(row.status) && row.status >= 400;
    if (jsonType(row.type)) {
      const { codes, ...json } = await recordedBody(page, row, signal, check,
        entry => responseBody(page.driver, entry, A.bodyBytes, signal, { jsonOnly: true, errorCodes: failed })) ?? { omitted: 'unavailable' };
      row.responseJson = json;
      if (codes) row.errorCodes = codes;
    } else if (failed && errorTextType(row.type)) {
      const body = await recordedBody(page, row, signal, check,
        entry => responseBody(page.driver, entry, A.bodyBytes, signal, { excerpt: CASE_LIMITS.excerptBytes }));
      if (body?.excerpt) row.errorExcerpt = body.excerpt;
    }
  }
}

async function freezeSources(dataRoot, page, evidence, enabled, signal, check) {
  const groups = new Map();
  for (const row of evidence.console) {
    row.mappings = (row.stack ?? []).map(frame => {
      if (!enabled) return { status: 'not-requested' };
      if (row.workerAmbiguous || /worker/.test(row.provenance.scope)) return { status: 'worker-unsupported' };
      if (!frame.urlKey) return { status: 'non-network-script' };
      if (!knownDocument(row) || row.networkEvicted) return { status: 'source-unavailable' };
      const scripts = evidence.scripts.get(row.provenance.frame + ':' + frame.urlKey) ?? [];
      const relevant = scripts.filter(script => script.document !== undefined ? script.document === row.provenance.document
        : !script.possibleDocuments || script.possibleDocuments.includes(row.provenance.document));
      if (relevant.length > 1) return { status: 'ambiguous-source' };
      if (!relevant.length && row.documentUrlKey === frame.urlKey) return { status: 'non-network-script' };
      const match = relevant[0];
      const script = match?.row;
      if (!match?.eligible || match.document === undefined || script.state !== 'done' || !jsType(script.type)
        || !Number.isInteger(script.status) || script.status < 200 || script.status >= 300 || script.status === 206
        || script.redirectFrom || script.redirectTo || !measured(script.completedAt)
        || script.completedAt > row.received) return { status: 'source-unavailable' };
      if (!groups.has(script.id) && groups.size >= L.pairs) return { status: 'over-limit' };
      if (!groups.has(script.id)) groups.set(script.id, { script, frames: [] });
      const mapping = { status: 'source-unavailable' };
      groups.get(script.id).frames.push({ frame, mapping });
      return mapping;
    });
  }
  for (const { script, frames } of groups.values()) {
    const body = await recordedBody(page, script, signal, check,
      entry => generatedScriptBytes(page.driver, entry, L.scriptBytes, signal));
    if (!body?.bytes) {
      if (body) for (const { mapping } of frames) mapping.status = body.status;
      continue;
    }
    const { results, ...fallback } = await bounded(resolveOperatorMap({
      dataRoot, bytes: body.bytes, contentType: script.responseHeaders['content-type'], positions: frames.map(({ frame }) => frame), check,
    }), A.timeoutMs, 'Investigation source map', signal);
    check();
    for (const { frame, mapping } of frames) Object.assign(mapping, results?.get(frame) ?? fallback);
  }
}

function errorSignalsOf(row) {
  const failed = Number.isInteger(row.status) && row.status >= 400;
  if (!failed && !row.oauth) return undefined;
  return { status: row.status ?? null, codes: row.errorCodes, oauth: row.oauth,
    challenge: row.correlation?.response?.['www-authenticate'], excerpt: row.errorExcerpt };
}

function freezeEvidence(snapshotId, evidence) {
  const prefix = snapshotId.slice(5);
  const networkIds = new Map(evidence.network.map((row, index) => [row.id, prefix + '.n' + (index + 1)]));
  const network = evidence.network.map(row => ({
    id: networkIds.get(row.id), url: row.url, method: row.method, status: row.status, type: row.type, protocol: row.protocol,
    ...(row.replayOf ? { replayOf: networkIds.get(row.replayOf), replaySourceOmitted: !networkIds.has(row.replayOf) } : {}),
    ...(row.modifiedBy ? { modifiedBy: row.modifiedBy } : {}),
    wall: row.wall, elapsed: row.elapsed, timings: row.timings, state: row.state, resource: row.resource,
    bodySize: row.bodySize, transferSize: row.transferSize, contentSize: row.contentSize,
    requestType: row.requestType, hasRequestBody: row.hasRequestBody, requestJson: row.requestJson, responseJson: row.responseJson,
    requestHeaders: row.requestHeaders, responseHeaders: row.responseHeaders, provenance: provenance(row),
    ...(row.setCookieAttributes ? { setCookieAttributes: row.setCookieAttributes } : {}),
    correlation: row.correlation, errorSignals: errorSignalsOf(row),
    redirectFrom: networkIds.get(row.redirectFrom), redirectTo: networkIds.get(row.redirectTo),
    redirectFromOmitted: Boolean(row.redirectFrom && !networkIds.has(row.redirectFrom)),
    redirectToOmitted: Boolean(row.redirectTo && !networkIds.has(row.redirectTo)), seq: row.seq,
  }));
  const console = evidence.console.map((row, index) => {
    const id = prefix + '.c' + (index + 1);
    const frames = (row.stack ?? []).map((frame, frameIndex) => ({
      stackFrame: id + '.' + (frameIndex + 1), generated: generated(frame), functionName: frame.functionName,
      evidence: 'page-reported', mapping: row.mappings[frameIndex],
    }));
    const relatedRequests = evidence.network.filter(request => request.state === 'done' && sameDocument(row, request)
      && request.completedAt <= row.received && row.received - request.completedAt <= 2000)
      .map(request => ({ id: networkIds.get(request.id), relationship: 'candidate',
        basis: 'same-frame-document-within-2s-companion-receipt' }));
    return { id, level: row.level, message: row.message, kind: row.kind, provenance: provenance(row),
      location: generated(row.location), stackStatus: frames.length ? 'observed' : 'unavailable', frames, relatedRequests,
      seq: row.seq };
  });
  const windows = evidence.humanControlWindows.map((window, index) => ({ id: prefix + '.w' + (index + 1), ...window }));
  return { network, console, windows };
}

function networkSummary(row) {
  const codes = row.errorSignals?.codes?.map(code => code.value);
  return { id: row.id, url: row.url, method: row.method, status: row.status ?? null, resource: row.resource,
    ...(row.modifiedBy ? { modifiedBy: row.modifiedBy } : {}),
    ...(row.replayOf ? { replayOf: row.replayOf } : {}), ...(row.replaySourceOmitted ? { replaySourceOmitted: true } : {}),
    state: row.state, provenance: row.provenance, ...(codes ? { errorCodes: codes } : {}) };
}

function consoleSummary(row) {
  return { id: row.id, level: row.level, kind: row.kind, message: row.message, provenance: row.provenance };
}

export function consoleDetail(row) {
  return { ...consoleSummary(row), location: row.location, stackStatus: row.stackStatus,
    frames: row.frames.map(frame => ({ ...frame, mapping: excerptless(frame.mapping) })), relatedRequests: row.relatedRequests };
}

function networkDetail(row) {
  const redirects = [];
  if (row.redirectFrom) redirects.push({ id: row.redirectFrom, relationship: 'observed', basis: 'engine-redirect', direction: 'from' });
  if (row.redirectTo) redirects.push({ id: row.redirectTo, relationship: 'observed', basis: 'engine-redirect', direction: 'to' });
  return { ...networkSummary(row), mimeType: row.type || null, protocol: row.protocol, elapsedMs: row.elapsed,
    timings: row.timings, redirects, redirectEvidenceOmitted: row.redirectFromOmitted || row.redirectToOmitted,
    requestHeaders: row.requestHeaders, responseHeaders: row.responseHeaders, initiator: 'engine-unavailable',
    ...(row.setCookieAttributes ? { setCookieAttributes: row.setCookieAttributes } : {}),
    ...(row.correlation ? { correlation: row.correlation } : {}), ...(row.errorSignals ? { errorSignals: row.errorSignals } : {}) };
}

export function shape(json, budget = DEVTOOLS_LIMITS.maxChars - 1024) {
  if (!json?.body) return { status: json?.omitted ?? 'unavailable' };
  const entries = [];
  const seen = new Set();
  let truncated = false;
  const visit = (value, path, depth) => {
    if (path.length > 1024 || depth > 80 || seen.has(path)) {
      truncated = true;
      return;
    }
    const array = Array.isArray(value);
    const type = array ? 'array' : value === null ? 'null' : typeof value;
    const entry = { path, type, ...(array ? { length: value.length } : {}) };
    budget -= Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (budget < 0) {
      truncated = true;
      return;
    }
    seen.add(path);
    entries.push(entry);
    if (type !== 'array' && type !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (budget < 0) break;
      const masked = redactClip(key, 256);
      if (key.length > 256) {
        truncated = true;
        continue;
      }
      visit(child, path + '/' + masked.replaceAll('~', '~0').replaceAll('/', '~1'), depth + 1);
    }
  };
  visit(JSON.parse(json.body), '', 0);
  return { status: 'available', entries, truncated };
}

export const comparableRecord = row => ({ ...row, requestShape: shape(row.requestJson, SHAPE_BUDGET),
  responseShape: shape(row.responseJson, SHAPE_BUDGET) });

export function compareInputs(snapshot, row) {
  const records = new Map([...snapshot.networkById].map(([id, item]) => [id, comparableRecord(item)]));
  return recordCompareInput(records.get(row.id), records);
}

export function containsEvidence(value, term) {
  if (value == null) return false;
  if (Array.isArray(value)) return value.some(item => containsEvidence(item, term));
  if (typeof value === 'object') return Object.entries(value)
    .some(([key, item]) => item != null && !inspectionRegistration.masks(key) && (containsVisible(key, term) || containsEvidence(item, term)));
  return containsVisible(value, term);
}

export function matchesFilter(filter, kind, row) {
  if (kind === 'websocket') return !filter.text || containsEvidence([row.url, row.closeError, row.frames.map(frame => frame.text)], filter.text);
  if (kind === 'console') return (!filter.level || filter.level === row.level)
    && (!filter.text || containsEvidence([row.message, row.location, row.frames.map(frame =>
      [frame.generated, frame.functionName, frame.mapping?.original])], filter.text));
  if (filter.text && !containsEvidence([row.url, row.method, row.status, row.type, row.resource,
    row.requestHeaders, row.responseHeaders, row.setCookieAttributes, row.correlation, row.errorSignals,
    row.requestJson?.body, row.responseJson?.body], filter.text)) return false;
  if (filter.method && filter.method !== row.method.toUpperCase()) return false;
  if (filter.type && filter.type !== row.resource) return false;
  if (filter.path && !new URL(row.url).pathname.toLowerCase().includes(filter.path)) return false;
  if (filter.correlation && !Object.values({ ...row.correlation?.request, ...row.correlation?.response })
    .some(value => containsVisible(typeof value === 'string' ? value : value?.identifier ?? '', filter.correlation))) return false;
  if (filter.errorCode && !(row.errorSignals?.codes ?? []).some(code => String(code.value).toLowerCase() === filter.errorCode)) return false;
  if (!filter.status) return true;
  return filter.status.endsWith('xx') ? String(row.status)[0] === filter.status[0] : String(row.status) === filter.status;
}

export class Investigation {
  #snapshots = new Map();
  #evicted = new Map();
  #epochs = new WeakMap();
  #flight;
  #secret = randomBytes(32);

  constructor(dataRoot) {
    this.dataRoot = dataRoot;
    this.onDisposed = () => {};
  }

  invalidate(page, { navigation = false, dispose = page.closed || !page.connected } = {}) {
    if (navigation || dispose) this.#epochs.set(page, (this.#epochs.get(page) ?? 0) + 1);
    const flight = this.#flight;
    if (flight?.page === page) {
      try { flight.check(); }
      catch (error) { flight.controller.abort(error); }
    }
    if (!dispose) return;
    for (const [id, snapshot] of this.#snapshots) {
      if (snapshot.page !== page) continue;
      if (snapshot.retainedBy.size && !snapshot.temporary) snapshot.detached = true;
      else {
        this.#snapshots.delete(id);
        this.onDisposed(id);
      }
    }
  }

  close() {
    const flight = this.#flight;
    flight?.controller.abort(new BrowserHostError('CONNECTION_CLOSED', 'Browser connection ended'));
    this.#snapshots.clear();
    this.#evicted.clear();
    return flight?.settled.promise;
  }

  #checkPage(page, owned, shared, dialog = false) {
    const generation = page.presentation.generation;
    const epoch = this.#epochs.get(page);
    const revision = page.devtools.sharedEvidenceGate().revision;
    return () => {
      if (owned(page.id) !== page) fail('CLOSED_TAB', 'Unknown or closed tab');
      assertPage(page);
      if (generation !== page.presentation.generation || epoch !== this.#epochs.get(page)) {
        fail('PRESENTATION_CHANGED', 'The tab changed during investigation');
      }
      if (dialog && page.dialog) fail('DIALOG_OPEN', 'The tab has an open dialog');
      if (shared()) {
        const current = page.devtools.sharedEvidenceGate();
        if (!current.allowed || revision !== current.revision) fail('PRIVATE_HANDOFF', 'The profile worker evidence is private');
      }
    };
  }

  #missing(id, owner) {
    if (this.#evicted.get(id) === owner) fail('SNAPSHOT_EVICTED', 'This investigation snapshot was evicted');
    fail('SNAPSHOT_UNAVAILABLE', 'Unknown or expired investigation snapshot');
  }

  #snapshot(id, owned, owner) {
    const snapshot = this.#snapshots.get(id);
    if (!snapshot || snapshot.page.owner !== owner) this.#missing(id, owner);
    const checkPage = snapshot.detached ? () => {} : this.#checkPage(snapshot.page, owned, () => snapshot.shared);
    const check = () => {
      if (this.#snapshots.get(id) !== snapshot) this.#missing(id, owner);
      if (!snapshot.detached) checkPage();
    };
    check();
    return { snapshot, check };
  }

  access(id, owned, owner) {
    return this.#snapshot(id, owned, owner);
  }

  stateOf(id) {
    const snapshot = this.#snapshots.get(id);
    return !snapshot ? 'disposed' : snapshot.detached ? 'detached' : 'live';
  }

  #retained() {
    const retained = [...this.#snapshots.values()].filter(snapshot => snapshot.retainedBy.size);
    return { count: retained.length, bytes: retained.reduce((total, snapshot) => total + snapshot.bytes, 0) };
  }

  retain(id, owned, owner, caseId) {
    const { snapshot } = this.#snapshot(id, owned, owner);
    if (!snapshot.retainedBy.size) {
      const used = this.#retained();
      if (used.count + 1 > L.retained || used.bytes + snapshot.bytes > L.retainedBytes) {
        fail('ANALYSIS_LIMIT', 'Cases already hold the maximum number or size of snapshots');
      }
    }
    snapshot.retainedBy.add(caseId);
    return snapshot;
  }

  release(id, caseId) {
    const snapshot = this.#snapshots.get(id);
    if (!snapshot) return;
    snapshot.retainedBy.delete(caseId);
    if (!snapshot.retainedBy.size && snapshot.detached) {
      this.#snapshots.delete(id);
      this.onDisposed(id);
    }
  }

  async capture(args, owned, caller, requestSignal, { retainFor } = {}) {
    const page = owned(args.tabId);
    assertPage(page);
    if (this.#flight) fail('ANALYSIS_BUSY', 'A snapshot is already being built');
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, caller.signal, ...(requestSignal ? [requestSignal] : [])]);
    const timeout = () => new BrowserHostError('TIMEOUT', 'Investigation snapshot timed out');
    const deadline = performance.now() + A.timeoutMs;
    let shared = false;
    const checkPage = this.#checkPage(page, owned, () => shared, args.bodies || args.sources);
    const check = () => {
      if (caller.signal.aborted) fail('CONNECTION_CLOSED', 'Browser connection ended');
      if (requestSignal?.aborted) fail('ABORTED', 'Investigation request cancelled');
      controller.signal.throwIfAborted();
      if (performance.now() >= deadline) throw timeout();
      checkPage();
    };
    check();
    const settled = Promise.withResolvers();
    this.#flight = { page, check, controller, settled };
    const timer = setTimeout(() => controller.abort(timeout()), A.timeoutMs);
    try {
      const networkIds = args.networkId ? [args.networkId] : args.networkIds;
      const evidence = page.devtools.investigationSnapshot({ ...args, networkIds, maxRows: L.rows });
      const sockets = evidence.websocket ?? [];
      shared = [...evidence.network, ...evidence.console, ...sockets].some(row => row.shared);
      const coverage = { ...evidence.counts, sharedWorkerGate: page.devtools.sharedEvidenceGate().allowed ? 'open' : 'private',
        candidateClock: 'companion-receipt-monotonic', earlyWorkerTrafficMayBeMissing: true,
        bodies: args.bodies, sources: args.sources, recordedSince: evidence.recordedSince, evictedUntil: evidence.evictedUntil,
        ...(networkIds ? { selection: 'selected-http' } : {}) };
      if (args.bodies) await freezeBodies(page, evidence.network, signal, check);
      await freezeSources(this.dataRoot, page, evidence, args.sources, signal, check);
      check();
      const id = 'snap_' + randomUUID();
      const { network, console, windows } = freezeEvidence(id, evidence);
      const websocket = sockets.map(({ shared, ...row }, index) => ({ ...row, id: id.slice(5) + '.ws' + (index + 1) }));
      coverage.humanControlWindows = windows;
      const counts = { network: network.length, console: console.length, ...(websocket.length ? { websocket: websocket.length } : {}) };
      const { capturedAt } = evidence;
      const bytes = Buffer.byteLength(JSON.stringify({ network, console, websocket, capturedAt, counts, coverage }));
      if (bytes > L.snapshotBytes) fail('ANALYSIS_LIMIT', 'Snapshot exceeds the size limit');
      if (retainFor) {
        const used = this.#retained();
        if (used.count + 1 > L.retained || used.bytes + bytes > L.retainedBytes) {
          fail('ANALYSIS_LIMIT', 'Cases already hold the maximum number or size of snapshots');
        }
      }
      check();
      const evicted = [];
      const free = [...this.#snapshots.values()].filter(snapshot => !snapshot.retainedBy.size);
      let count = free.length + (retainFor ? 0 : 1);
      let used = free.reduce((total, snapshot) => total + snapshot.bytes, retainFor ? 0 : bytes);
      for (const snapshot of free) {
        if (count <= L.snapshots && used <= L.connectionBytes) break;
        this.#snapshots.delete(snapshot.id);
        this.#evicted.set(snapshot.id, snapshot.page.owner);
        evicted.push(snapshot.id);
        count--;
        used -= snapshot.bytes;
        if (this.#evicted.size > L.evictionNotices) this.#evicted.delete(this.#evicted.keys().next().value);
      }
      this.#snapshots.set(id, { id, page, shared, bytes, network, console, websocket, coverage, capturedAt,
        capturedWall: Date.now(), capturedMono: performance.now(), sequence: evidence.sequence, tabId: page.id, sessionId: page.profile.id,
        simulated: Boolean(page.profile.simulatedTraffic), temporary: Boolean(page.profile.temporary), retainedBy: new Set(retainFor ? [retainFor] : []), detached: false,
        networkById: new Map(network.map(row => [row.id, row])), consoleById: new Map(console.map(row => [row.id, row])),
        windowsById: new Map(windows.map(window => [window.id, window])),
        frames: new Map(console.flatMap(row => row.frames.map(frame => [frame.stackFrame, frame]))) });
      return { snapshotId: id, tabId: page.id, sessionId: page.profile.id, capturedAt, counts, coverage, evicted,
        publishable: !page.profile.temporary, ...(args.networkId ? { evidenceId: network[0].id } : {}),
        ...(args.networkIds ? { evidenceIds: network.map(row => row.id) } : {}) };
    } finally {
      clearTimeout(timer);
      this.#flight = undefined;
      settled.resolve();
    }
  }

  #cursor(args, offset) {
    const stamp = createHmac('sha256', this.#secret)
      .update(JSON.stringify([args.snapshotId, args.kind, args.filter, offset])).digest('base64url');
    return offset + '.' + stamp;
  }

  #list(snapshot, args) {
    const offset = args.cursor === undefined ? 0 : Number(args.cursor.split('.', 1)[0]);
    if (!Number.isSafeInteger(offset) || offset < 0 || (args.cursor !== undefined && this.#cursor(args, offset) !== args.cursor)) {
      fail('INVALID_ARGUMENT', 'Cursor does not match this snapshot, kind and filter');
    }
    const rows = [];
    const matches = snapshot[args.kind].filter(row => matchesFilter(args.filter, args.kind, row));
    let index = offset;
    let available = DEVTOOLS_LIMITS.maxChars - 1024;
    for (; index < matches.length && rows.length < args.limit; index++) {
      let row;
      if (args.kind === 'websocket') {
        const { frames, ...summary } = matches[index];
        row = summary;
      } else row = args.kind === 'network' ? networkSummary(matches[index]) : consoleSummary(matches[index]);
      available -= Buffer.byteLength(JSON.stringify(row)) + 1;
      if (available < 0) break;
      rows.push(row);
    }
    return { snapshotId: snapshot.id, kind: args.kind, rows, total: matches.length,
      ...(args.filter.text ? { searchScope: 'retained-masked-evidence' } : {}),
      next: index < matches.length ? this.#cursor(args, index) : null };
  }

  compare(args, owned, owner, { crossPage = false } = {}) {
    const a = this.#snapshot(args.before.snapshotId, owned, owner);
    const b = this.#snapshot(args.after.snapshotId, owned, owner);
    if (!crossPage && a.snapshot.page !== b.snapshot.page) {
      fail('INVALID_ARGUMENT', 'Compare requires snapshots from the same tab and session; open a case to compare across tabs and sessions');
    }
    const before = a.snapshot.networkById.get(args.before.id), after = b.snapshot.networkById.get(args.after.id);
    if (!before || !after) fail('UNKNOWN_ENTRY', 'Unknown HTTP evidence');
    const inputs = { before: compareInputs(a.snapshot, before), after: compareInputs(b.snapshot, after) };
    const output = { before: { snapshotId: a.snapshot.id, id: before.id }, after: { snapshotId: b.snapshot.id, id: after.id },
      ...compareRecords(inputs.before, inputs.after) };
    if (Buffer.byteLength(JSON.stringify(output)) > DEVTOOLS_LIMITS.maxChars) {
      fail('ANALYSIS_LIMIT', 'Comparison exceeds the output budget. Retrieve the cited records for details.');
    }
    a.check();
    b.check();
    return { output, inputs, snapshots: [a.snapshot, b.snapshot] };
  }

  read(args, owned, owner) {
    if (args.action === 'compare') return this.compare(args, owned, owner).output;
    const { snapshot, check } = this.#snapshot(args.snapshotId, owned, owner);
    let result;
    if (args.action === 'list') result = this.#list(snapshot, args);
    else if (args.action === 'source') {
      const frame = snapshot.frames.get(args.stackFrame);
      if (!frame) fail('UNKNOWN_ENTRY', 'Unknown stack frame');
      const { generated, evidence, mapping } = frame;
      result = { snapshotId: snapshot.id, stackFrame: frame.stackFrame, generated, evidence, ...excerptless(mapping) };
      if (args.contextLines !== undefined && mapping.context) {
        result.context = mapping.context.filter(line => Math.abs(line.line - mapping.original.line) <= args.contextLines);
      }
    } else {
      const network = snapshot.networkById.get(args.id);
      const console = snapshot.consoleById.get(args.id);
      const socket = snapshot.websocket.find(row => row.id === args.id);
      if (!network && !console && !socket) fail('UNKNOWN_ENTRY', 'Unknown investigation evidence');
      if (args.view === 'detail') result = socket ?? (network ? networkDetail(network) : consoleDetail(console));
      else {
        if (!network) fail('INVALID_ARGUMENT', 'Body and shape views require HTTP evidence');
        const body = args.view.startsWith('request') ? network.requestJson : network.responseJson;
        result = args.view.endsWith('Shape') ? shape(body)
          : body?.body ? { status: 'available', body: JSON.parse(body.body) } : { status: body?.omitted ?? 'unavailable' };
      }
      result = { snapshotId: snapshot.id, id: args.id, ...result };
    }
    check();
    return result;
  }

  selection(args, owned, owner) {
    const { snapshot, check } = this.#snapshot(args.snapshotId, owned, owner);
    const ids = new Set(args.evidenceIds);
    const websocket = snapshot.websocket.filter(row => ids.has(row.id)).map(row => socketView(row, args.bodies));
    for (const id of ids) if (!snapshot.networkById.has(id) && !snapshot.consoleById.has(id) && !websocket.some(row => row.id === id)) {
      fail('UNKNOWN_ENTRY', 'Unknown investigation evidence');
    }
    const entries = snapshot.network.filter(row => ids.has(row.id));
    const console = snapshot.console.filter(row => ids.has(row.id)).map(row => {
      const detail = consoleDetail(row);
      return { ...detail, relatedRequests: detail.relatedRequests.filter(link => ids.has(link.id)) };
    });
    const { dropped, withheld, incomplete, omitted } = snapshot.coverage;
    const counts = { httpEntries: entries.length, consoleEntries: console.length, webSocketFrames: websocket.reduce((sum, row) => sum + row.frames.length, 0),
      dropped: dropped.network + dropped.console, withheld: withheld.network + withheld.console, incomplete,
      omitted: omitted.network + omitted.console + (omitted.websocket ?? 0) };
    return { check, page: snapshot.page, capturedAt: snapshot.capturedAt, entries, counts,
      index: { formatVersion: 1, snapshotId: snapshot.id, coverage: snapshot.coverage, console, ...(websocket.length ? { websocket } : {}) } };
  }
}
