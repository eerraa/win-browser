import { fail } from '../../shared/contract.mjs';
import { socketEvidence } from './socket-evidence.mjs';
import { SocketFrames } from './socket-frames.mjs';
import { ANALYSIS_LIMITS } from '../../shared/analysis/contract.mjs';
import { clip, redactClip, redactInvestigationText } from '../common/redact.mjs';
import { DEVTOOLS_LIMITS, compact, sessionKey } from './limits.mjs';
import { header, HTTP_PROTOCOLS, exportUrl, exportHttp, evidenceHeaders, oauthOf, mergeCorrelation } from './evidence.mjs';
import { CdpRecorder } from './cdp-recorder.mjs';
import { CamoufoxRecorder } from './camoufox-recorder.mjs';
import { parseFilter, collapse, page } from './query.mjs';
import { HandoffHttp } from './handoff-http.mjs';
import { PrivacyWindows } from './privacy.mjs';

const L = DEVTOOLS_LIMITS;
const A = ANALYSIS_LIMITS;

const HTTP_TERMINAL = new Set(['done', 'fail', 'redirected']);

const PAGE_TARGETS = new Set(['iframe', 'worker']);

class RecordingTargets {
  #targetType;
  #contexts = new Map();
  #childFrames = new Set();

  constructor(targetType) {
    this.#targetType = targetType;
  }

  isShared(sessionId) {
    return sessionId !== undefined && !PAGE_TARGETS.has(this.#targetType(sessionId));
  }

  isPageWorld(sessionId, contextId) {
    if (contextId === undefined || (sessionId !== undefined && this.#targetType(sessionId) !== 'iframe')) return true;
    return this.#contexts.has(`${sessionKey(sessionId)}:${contextId}`);
  }

  target(sessionId, frameId) {
    if (sessionId === undefined) return frameId !== undefined && this.#childFrames.has(frameId) ? 'iframe' : undefined;
    return this.#targetType(sessionId) ?? 'target';
  }

  contextFrame(sessionId, contextId) {
    return contextId === undefined ? undefined : this.#contexts.get(`${sessionKey(sessionId)}:${contextId}`);
  }

  recordContext(sessionId, contextId, frameId) {
    this.#contexts.set(`${sessionKey(sessionId)}:${contextId}`, frameId);
  }

  removeContext(sessionId, contextId) {
    this.#contexts.delete(`${sessionKey(sessionId)}:${contextId}`);
  }

  clearContexts(sessionId) {
    const prefix = `${sessionKey(sessionId)}:`;
    for (const context of this.#contexts.keys()) if (context.startsWith(prefix)) this.#contexts.delete(context);
  }

  trackFrame(frameId, child) {
    if (child) this.#childFrames.add(frameId);
    else this.#childFrames.delete(frameId);
  }
}

export class DevToolsRecorder {
  #cdp;
  #camoufox;
  #targets;
  #console = [];
  #network = [];
  #inspectionSockets = [];
  #socketFrames = new SocketFrames();
  #socketDropped = 0;
  #socketWithheld = 0;
  #socketFrozen = new Set();
  #requests = new Map();
  #ids = new Map();
  #running = new Set();
  #frozen = new Set();
  #seq = 0;
  #rev = 0;
  #nextId = 0;
  #dropped = { console: 0, network: 0 };
  #withheld = { console: 0, network: 0 };
  #windows;
  #sharedAllowed = true;
  #sharedRevision = 0;
  #consoleEvidence = new WeakMap();
  #human = [];
  #pageAllowed = true;
  #evictedUntil = null;

  #onInspectionComplete;
  #handoffHttp;

  constructor(mode, targetType, shared, onInspectionComplete, correlationHeaders, handoffState, schemas) {
    if (handoffState) this.#handoffHttp = new HandoffHttp(handoffState);
    this.#onInspectionComplete = onInspectionComplete;
    this.mode = mode;
    this.targetType = targetType;
    this.#windows = new PrivacyWindows(() => mode() === 'automation');
    this.shared = shared ?? this.#windows;
    this.sheets = new Map();
    this.css = new Set();
    this.#targets = new RecordingTargets(sessionId => this.targetType(sessionId));
    const extra = new Set(correlationHeaders);
    const recording = {
      matchInspectionSchema: (url, method) => schemas?.match(url, method),
      mergeCorrelation: (current, side, headers) => mergeCorrelation(current, side, headers, extra),
      admit: (kind, time, sessionId) => this.#admit(kind, time, sessionId),
      admitRequest: (key, time, sessionId) => this.#admitRequest(key, time, sessionId),
      boundary: () => this.boundary(),
      freeze: entry => this.#freeze(entry),
      isFrozen: key => this.#frozen.has(key),
      withholdRequest: options => this.#withholdRequest(options),
      request: key => this.#requests.get(key),
      liveRequest: (sessionId, requestId) => this.#live(sessionId, requestId),
      findRecentRequest: predicate => this.#network.findLast(predicate),
      nextRequestId: () => `n${++this.#nextId}`,
      pushRequest: entry => this.#pushNetwork(entry),
      updateRequest: entry => this.#updateRequest(entry),
      finishRequest: (entry, timestamp) => this.#finishRequest(entry, timestamp),
      appendSocketFrame: (entry, ...args) => this.#socketFrames.append(entry, ...args),
      admitInspectionSocket: (key, time, session) => this.#admitInspectionSocket(key, time, session),
      admitInspectionSocketEvent: (time, session) => this.#admit('websocket', time, session),
      withholdInspectionSocket: () => { this.#socketWithheld++; },
      retireInspectionSockets: attachment => this.#retireInspectionSockets(attachment),
      hasInspectionHeaderEntry: entry => this.#ids.get(entry.id) === entry && !this.#frozen.has(entry.key)
        && this.#cdp.attachmentId(entry.session) === entry.attachmentId,
      isCurrentInspectionEntity: entry => this.#isCurrentInspectionEntity(entry),
      recordConsole: (row, evidence) => this.#log(row, evidence),
    };
    const recorder = this;
    this.#cdp = new CdpRecorder(recording, this.#targets, {
      get css() { return recorder.css; },
      get sheets() { return recorder.sheets; },
    });
    this.#camoufox = new CamoufoxRecorder(recording, this.#targets);
  }

  attach(sessionId, type, replays = false, openInspectionStream) {
    if (sessionId === undefined) this.#handoffHttp?.retire();
    return this.#cdp.attach(sessionId, type, replays, openInspectionStream);
  }

  detach(sessionId) {
    if (sessionId === undefined) this.#handoffHttp?.retire();
    this.#cdp.detach(sessionId);
  }

  record(method, params, sessionId) {
    this.#handoffHttp?.record(method, params, sessionId, 'cdp');
    this.#cdp.record(method, params, sessionId);
  }

  recordJuggler(method, params = {}, sessionId) {
    this.#handoffHttp?.record(method, params, sessionId, 'juggler');
    this.#camoufox.recordJuggler(method, params, sessionId);
  }

  recordWebSocket(event, params = {}, sessionId) {
    this.#camoufox.recordWebSocket(event, params, sessionId);
  }

  recordRdp(phase, resourceType, item, targetType = null, networkEpoch) {
    this.#camoufox.recordRdp(phase, resourceType, item, targetType, networkEpoch);
  }

  inspectionHeaderActor(entry) {
    return this.#camoufox.inspectionHeaderActor(entry);
  }

  rdpActorForEnrichment(id) {
    return this.#camoufox.rdpActorForEnrichment(this.#entry(id));
  }

  enrichRdp(id, evidence = {}) {
    this.#camoufox.enrichRdp(this.#ids.get(id), evidence);
  }

  since(cursor = {}) {
    const cAfter = cursor.console ?? Infinity;
    const nAfter = cursor.network ?? Infinity;
    let errors = 0;
    if (cAfter < this.#seq) {
      for (let i = this.#console.length - 1; i >= 0; i--) {
        const row = this.#console[i];
        if (row.i <= cAfter) break;
        if (row.lv === 'error') errors++;
      }
    }
    let failed = 0;
    if (nAfter < this.#rev) {
      for (const entry of this.#network) {
        if (entry.rev > nAfter && (entry.st === 'fail' || entry.s >= 400)) failed++;
      }
    }
    return { errors, failed, cursor: { console: this.#seq, network: this.#rev } };
  }
  running(wallMs) {
    let count = 0;
    for (const entry of this.#running) if (entry.wall >= wallMs && ['fetch', 'xhr'].includes(entry.ty)) count++;
    return count;
  }
  boundary() {
    this.#handoffHttp?.boundary();
    const page = this.#windows.update();
    if (page !== this.#pageAllowed) {
      this.#humanTransition(page);
      if (!page) this.#cdp.discardInspection();
    }
    const sharedWasAllowed = this.#sharedAllowed;
    this.#sharedAllowed = this.shared === this.#windows ? page : this.shared.update();
    if (sharedWasAllowed !== this.#sharedAllowed) {
      this.#sharedRevision++;
      if (!this.#sharedAllowed) this.#cdp.discardInspection(true);
    }
    if (!page || !this.#sharedAllowed) {
      for (const entry of this.#running) if (!page || entry.shared) this.#freeze(entry);
    }
    return page;
  }

  #humanTransition(page) {
    this.#pageAllowed = page;
    const now = Date.now();
    if (page) {
      const open = this.#human.at(-1);
      if (open && open.end === undefined) Object.assign(open, { end: now, withheldAtEnd: { ...this.#withheld } });
      return;
    }
    this.#human.push({ start: now, withheldAtStart: { ...this.#withheld } });
    if (this.#human.length > L.privateWindows) {
      const [first, second] = this.#human.splice(0, 2);
      this.#human.unshift({ start: first.start, end: second.end, withheldAtStart: first.withheldAtStart,
        withheldAtEnd: second.withheldAtEnd, merged: true });
    }
  }

  humanControlWindows() {
    this.boundary();
    return this.#human.map(window => {
      const end = window.withheldAtEnd ?? this.#withheld;
      return { start: Math.floor(window.start / 1000) * 1000, end: window.end === undefined ? null : Math.ceil(window.end / 1000) * 1000,
        withheld: { network: end.network - window.withheldAtStart.network, console: end.console - window.withheldAtStart.console },
        approximate: true, ...(window.merged ? { merged: true } : {}) };
    });
  }

  coverageTimes() {
    return { recordedSince: this.#network[0]?.wall ?? null, evictedUntil: this.#evictedUntil };
  }

  sharedEvidenceGate() {
    this.boundary();
    return { allowed: this.#sharedAllowed, revision: this.#sharedRevision };
  }
  #freeze(entry) {
    entry.st = 'incomplete';
    entry.rev = ++this.#rev;
    this.#running.delete(entry);
    this.#remember(entry.key, entry.source === 'cdp-socket' ? this.#socketFrozen : this.#frozen);
    this.#cdp.retireInspectionBody(entry);
    this.#camoufox.freeze(entry);
  }

  #isCurrentInspectionEntity(entry) {
    return this.boundary() && (!entry.shared || this.#sharedAllowed) && (entry.st === 'run' || entry.st === 'done')
      && this.#ids.get(entry.id) === entry && this.#requests.get(entry.key) === entry && !this.#frozen.has(entry.key)
      && this.#cdp.attachmentId(entry.session) === entry.attachmentId;
  }
  #remember(key, frozen = this.#frozen) {
    frozen.delete(key);
    frozen.add(key);
    if (frozen.size > L.frozenKeys) frozen.delete(frozen.values().next().value);
  }
  #admit(kind, time, sessionId) {
    if (kind === 'console' && this.#cdp.isReplay(sessionId, time)) return false;
    const page = this.boundary();
    const shared = this.#targets.isShared(sessionId);
    if (!page || this.#windows.holds(time) || (shared && (!this.#sharedAllowed || this.shared.holds(time)))) {
      if (kind === 'websocket') this.#socketWithheld++;
      else this.#withheld[kind]++;
      return false;
    }
    return true;
  }
  #admitRequest(key, time, sessionId) {
    if (this.#admit('network', time, sessionId)) return true;
    this.#remember(key);
    return false;
  }
  #admitInspectionSocket(key, time, session) {
    if (this.#socketFrozen.has(key)) { this.#socketWithheld++; return false; }
    if (this.#admit('websocket', time, session)) return true;
    this.#remember(key, this.#socketFrozen);
    return false;
  }
  #retireInspectionSockets(attachment) {
    if (attachment === undefined) return;
    for (const entry of this.#inspectionSockets) {
      if (entry.attachmentId === attachment && entry.st === 'run') this.#freeze(entry);
    }
  }
  #withholdRequest(remember) {
    this.boundary();
    if (remember) this.#remember(remember.key);
    this.#withheld.network++;
  }
  #log(row, evidence) {
    row.i = ++this.#seq;
    row.msg = redactClip(row.msg, L.message);
    const stored = compact(row);
    if (evidence) this.#consoleEvidence.set(stored, evidence);
    this.#console.push(stored);
    if (this.#console.length > L.console) { this.#console.shift(); this.#dropped.console++; }
  }
  #live(sessionId, requestId) {
    const page = this.boundary();
    const entry = this.#requests.get(requestId);
    if (!page || entry?.st !== 'run') return null;
    if (this.#targets.isShared(sessionId)) {
      entry.shared = true;
      if (!this.#sharedAllowed) { this.#freeze(entry); return null; }
    }
    entry.session = sessionId;
    return entry;
  }
  #updateRequest(entry) {
    entry.rev = ++this.#rev;
  }
  #finishRequest(entry, timestamp) {
    this.#running.delete(entry);
    if (timestamp !== undefined && entry.t0 !== undefined) entry.ms = Math.round((timestamp - entry.t0) * 1000);
    this.#updateRequest(entry);
    if (entry.st === 'done' && !entry.ws) this.#onInspectionComplete?.(entry);
  }

  consoleRows({ since, filter, limit }) {
    const terms = parseFilter(filter, 'console');
    const levels = terms.level?.map(level => level === 'warning' ? 'warn' : level);
    const rows = collapse(this.#console.filter(row => (since === undefined || row.i > since)
      && (!levels || levels.includes(row.lv))
      && terms.text.every(text => `${row.msg} ${row.at ?? ''} ${row.k ?? ''}`.toLowerCase().includes(text))));
    const { selected, next, omitted } = page(rows, since, limit, this.#seq, row => row.i);
    return compact({
      rows: selected.map(row => compact({ ...row, lv: row.lv === 'log' ? undefined : row.lv })),
      next, omitted, withheld: this.#withheld.console || undefined, dropped: this.#dropped.console || undefined,
    });
  }
  networkRows({ since, filter, limit }) {
    const terms = parseFilter(filter, 'network');
    const rows = this.#browseNetwork().filter(entry => (since === undefined || entry.rev > since)
      && (!terms.status || terms.status.some(code => code.endsWith('xx') ? Math.floor(entry.s / 100) === Number(code[0]) : entry.s === Number(code)))
      && (!terms.type || terms.type.includes(entry.ty))
      && (!terms.method || terms.method.includes(entry.m.toLowerCase()))
      && (!terms.is || terms.is.every(is => is === 'failed' ? entry.st === 'fail' || entry.s >= 400
        : is === 'running' ? entry.st === 'run' : !!entry.c))
      && terms.text.every(text => entry.url.toLowerCase().includes(text)));
    if (since !== undefined) rows.sort((a, b) => a.rev - b.rev);
    const { selected, next, omitted } = page(rows, since, limit, this.#rev, entry => entry.rev);
    return compact({
      rows: selected.map(entry => compact({
        id: entry.id, m: entry.m === 'GET' ? undefined : entry.m, u: clip(entry.url, L.url), ty: entry.ty, s: entry.s,
        modifiedBy: entry.modifiedBy, replayOf: entry.replayOf, mt: entry.mt, sz: entry.sz, ms: entry.ms, err: entry.err, c: entry.c,
        st: ['run', 'incomplete'].includes(entry.st) ? entry.st : undefined, in: entry.in,
      })),
      next, omitted, handoffHttp: filter || since !== undefined ? undefined : this.#handoffHttp?.view(),
      withheld: this.#withheld.network + this.#socketWithheld || undefined, dropped: this.#dropped.network + this.#socketDropped || undefined,
    });
  }
  #entry(id) {
    const entry = this.#ids.get(id);
    if (!entry) fail('UNKNOWN_ENTRY', 'Unknown or evicted network id; list network rows again');
    return entry;
  }
  #browseNetwork() {
    if (!this.#inspectionSockets.length) return this.#network;
    return [...this.#network, ...this.#inspectionSockets].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  }
  #pushNetwork(entry) {
    entry.rev = ++this.#rev;
    const inspectionOnly = entry.source === 'cdp-socket';
    const store = inspectionOnly ? this.#inspectionSockets : this.#network;
    const limit = inspectionOnly ? L.wsInspectionSockets : L.network;
    store.push(entry);
    this.#requests.set(entry.key, entry);
    this.#ids.set(entry.id, entry);
    if (entry.st === 'run') this.#running.add(entry);
    if (store.length > limit) {
      const evicted = store.shift();
      this.#ids.delete(evicted.id);
      this.#running.delete(evicted);
      if (this.#requests.get(evicted.key) === evicted) this.#requests.delete(evicted.key);
      if (inspectionOnly) this.#socketDropped++;
      else {
        if (Number.isFinite(evicted.wall)) this.#evictedUntil = Math.max(this.#evictedUntil ?? evicted.wall, evicted.wall);
        this.#camoufox.evict(evicted);
        this.#cdp.retireInspectionBody(evicted);
        this.#dropped.network++;
      }
    }
  }

  assertFixtureSource(id, epoch, method) {
    const entry = this.#entry(id);
    if (!entry.fixtureReplayable || entry.fixtureEpoch !== epoch || entry.replayOf || entry.modifiedBy || entry.st !== 'done'
      || entry.c || entry.redirectTo || entry.redirectFrom || this.#frozen.has(entry.key)
      || this.#requests.get(entry.key) !== entry || this.#windows.holds(entry.wall)) {
      fail('TRAFFIC_SOURCE', 'Expected an original completed, public, replay-enabled fixture read from this document');
    }
    if (method === 'HEAD' && !entry.fixtureAllowsHead) fail('TRAFFIC_SOURCE', 'The original fixture response must list HEAD in Allow');
  }

  detail(id) {
    const e = this.#entry(id);
    return compact({
      id, modifiedBy: e.modifiedBy, replayOf: e.replayOf, url: e.url, m: e.m, ty: e.ty, s: e.s, statusText: e.statusText, mt: e.mt,
      st: e.st === 'done' ? undefined : e.st, err: e.err, c: e.c, sz: e.sz, transferSize: e.transferSize,
      ms: e.ms, timing: e.timing, proto: e.proto, ip: e.ip, tls: e.tls,
      redirectFrom: e.redirectFrom, redirectTo: e.redirectTo, handshake: e.handshakeRequestId,
      init: e.init, in: e.in, reqHeaders: e.reqHeaders, resHeaders: e.resHeaders, reqBody: e.body,
      reqBodyOmitted: e.hasBody && e.body === undefined
        ? e.binaryRequest ? 'binary' : `over ${L.postData} bytes; not captured` : undefined,
      ws: e.ws ? compact({
        sent: e.ws.sent, recv: e.ws.recv, sentBytes: e.ws.sentBytes, recvBytes: e.ws.recvBytes,
        dropped: e.ws.dropped || undefined, frames: e.ws.frames.slice(-10),
      }) : undefined,
    });
  }
  wsFrames(id, limit = L.chars) {
    const e = this.#entry(id);
    if (!e.ws) fail('BODY_UNAVAILABLE', 'Entry is not a WebSocket');
    let used = 0;
    const frames = [];
    for (const frame of e.ws.frames) {
      const size = JSON.stringify(frame).length + 2;
      if (used + size > limit && frames.length) break;
      frames.push(frame);
      used += size;
    }
    return compact({
      id: e.id, ty: 'websocket', sent: e.ws.sent, recv: e.ws.recv,
      dropped: e.ws.dropped || undefined, omitted: Math.max(0, e.ws.frames.length - frames.length) || undefined,
      frames,
    });
  }
  inspectionPage(before) {
    this.boundary();
    const cutoff = before ? Number(before.slice(1)) : Infinity;
    const rows = this.#browseNetwork().filter(entry => Number(entry.id.slice(1)) < cutoff);
    const selected = rows.slice(-8).reverse();
    return { ids: selected.map(entry => entry.id), nextBefore: rows.length > selected.length ? selected.at(-1).id : undefined,
      dropped: this.#dropped.network + this.#socketDropped, withheld: this.#withheld.network + this.#socketWithheld };
  }
  inspectionToken(id) {
    this.boundary();
    const entry = this.#entry(id);
    return { id, rev: entry.rev, sharedRevision: this.#sharedRevision, investigationRevision: entry.investigationRevision ?? 0 };
  }
  inspectionTarget(token) {
    this.boundary();
    const socket = this.#ids.get(token.id);
    if (socket?.ws) {
      const attached = socket.source !== 'cdp-socket' || socket.attachmentId === this.#cdp.attachmentId(socket.session);
      return attached && socket.rev === token.rev && socket.st !== 'incomplete' && this.#windows.allowed()
        && !this.#windows.holds(socket.wall) && this.#requests.get(socket.key) === socket
        && this.#sharedAllowed && this.#sharedRevision === token.sharedRevision ? socket : null;
    }
    const entry = this.#recordForEvidence(token);
    if (!entry || this.#frozen.has(entry.key) || this.#windows.holds(entry.wall)
      || ((entry.shared || entry.investigationShared) && this.shared.holds(entry.wall))) return null;
    if (entry.st === 'redirected') return entry;
    return (entry.st === 'done' || entry.st === 'fail') && this.#requests.get(entry.key) === entry ? entry : null;
  }

  bodyTarget(id) {
    const entry = this.#entry(id);
    if (entry.st === 'incomplete') fail('BODY_UNAVAILABLE', 'The response was still loading when recording stopped (person in control); it is withheld');
    if (entry.st === 'redirected') fail('BODY_UNAVAILABLE', 'This hop ended in a redirect; its body is not kept. Read the final hop');
    if (entry.st !== 'done') fail('BODY_UNAVAILABLE', `The request has not finished successfully (${entry.st === 'run' ? 'running' : entry.err})`);
    if (this.#requests.get(entry.key) !== entry || this.#frozen.has(entry.key)) {
      fail('BODY_UNAVAILABLE', 'A later request reused this id; the browser no longer holds this body');
    }
    return entry;
  }

  exportSnapshot({ bodies, webSocketFrames }) {
    this.boundary();
    const capturedAt = new Date().toISOString();
    const http = [];
    const sockets = [];
    let incomplete = 0;
    for (const entry of this.#network) {
      if (entry.st === 'incomplete' || (entry.st === 'run' && !entry.ws)) { incomplete++; continue; }
      if (this.#frozen.has(entry.key) || this.#windows.holds(entry.wall) || (entry.shared && this.shared.holds(entry.wall))) continue;
      if (entry.ws) {
        const url = webSocketFrames && exportUrl(entry.url, ['ws:', 'wss:']);
        if (url) sockets.push({ entry, url });
        continue;
      }
      const url = exportUrl(entry.url, ['http:', 'https:']);
      if (url && HTTP_TERMINAL.has(entry.st)) http.push({ entry, url });
    }
    const entries = http.slice(-A.httpEntries).map(({ entry, url }) => exportHttp(entry, url, bodies, this.#sharedRevision));
    const selected = sockets.slice(-A.webSocketConnections);
    const frames = selected.flatMap(({ entry, url }, index) => entry.ws.frames.slice(-A.framesPerConnection)
      .map(frame => ({ socketId: `ws${index + 1}`, url, direction: frame.dir, bytes: frame.sz ?? null,
        ...(Number.isInteger(frame.op) ? { opcode: frame.op } : {}) })));
    return { capturedAt, entries, frames, counts: {
      httpEntries: entries.length, webSocketFrames: frames.length, dropped: this.#dropped.network + this.#camoufox.droppedFrames,
      withheld: this.#withheld.network, incomplete,
      omitted: http.length - entries.length + sockets.length - selected.length
        + selected.reduce((sum, { entry }) => sum + Math.max(0, entry.ws.frames.length - A.framesPerConnection), 0),
    } };
  }

  investigationSnapshot({ bodies, sources, maxRows }) {
    this.boundary();
    const network = [];
    const websocket = [];
    const scripts = new Map();
    const console = [];
    const capturedAt = new Date().toISOString();
    let incomplete = 0;
    const scopeOf = e => e.investigation ?? { scope: e.in ?? 'unknown' };
    for (const entry of this.#network) {
      const scope = scopeOf(entry);
      const shared = Boolean(entry.shared || entry.investigationShared);
      const eligible = !this.#frozen.has(entry.key) && !this.#windows.holds(entry.wall)
        && !(shared && (!this.#sharedAllowed || this.shared.holds(entry.wall)));
      if (entry.ws) {
        if (eligible && entry.st !== 'incomplete') {
          const socket = socketEvidence(entry, bodies);
          if (socket) websocket.push({ ...socket, shared });
        }
        continue;
      }
      if (entry.st === 'run' || entry.st === 'incomplete') incomplete++;
      const url = exportUrl(entry.url, HTTP_PROTOCOLS);
      if (!url) continue;
      const provenance = { scope: scope.scope, frame: scope.frame, document: scope.document?.id };
      const row = { ...exportHttp(entry, url, bodies, this.#sharedRevision), investigationRevision: entry.investigationRevision ?? 0,
        state: entry.redirectTo ? 'redirected' : entry.st, resource: entry.ty, provenance, shared, completedAt: entry.completedAt,
        correlation: entry.correlation, oauth: oauthOf(entry.url, header(entry.resHeaders, 'location')), seq: Number(entry.id.slice(1)),
        requestHeaders: evidenceHeaders(entry.reqHeaders), responseHeaders: evidenceHeaders(entry.resHeaders),
        setCookieAttributes: entry.setCookieAttributes };
      if (eligible && HTTP_TERMINAL.has(entry.st)) network.push(row);
      if (sources && scope.urlKey && scope.frame !== undefined && row.resource === 'script') {
        const key = `${scope.frame}:${scope.urlKey}`;
        if (!scripts.has(key)) scripts.set(key, []);
        scripts.get(key).push({ row, eligible, document: scope.document?.id,
          possibleDocuments: scope.transition?.id === undefined ? undefined : [scope.transition.previousId, scope.transition.id] });
      }
    }
    for (const row of this.#console) {
      const evidence = this.#consoleEvidence.get(row);
      if (!evidence || (evidence.shared && (!this.#sharedAllowed || this.shared.holds(evidence.wall)))) continue;
      const { scope, frame, document, frameRecord, received, location, stack, shared, workerAmbiguous } = evidence;
      console.push({ level: row.lv, message: redactClip(row.msg, L.message, redactInvestigationText),
        kind: row.k ?? 'message', location, stack, shared: Boolean(shared), seq: row.i,
        workerAmbiguous, received, provenance: { scope, frame, document: document?.id },
        documentUrlKey: document?.urlKey, networkEvicted: Boolean(document?.networkEvicted || frameRecord?.unknownScriptEvicted) });
    }
    return { capturedAt, scripts, network: network.slice(-maxRows), console: console.slice(-maxRows), websocket: websocket.slice(-A.webSocketConnections),
      humanControlWindows: this.humanControlWindows(), ...this.coverageTimes(), sequence: { network: this.#nextId, console: this.#seq }, counts: {
      incomplete, dropped: { ...this.#dropped }, withheld: { ...this.#withheld },
      omitted: { network: Math.max(0, network.length - maxRows), console: Math.max(0, console.length - maxRows),
        ...(websocket.length ? { websocket: Math.max(0, websocket.length - A.webSocketConnections) } : {}) },
    } };
  }

  exportBodyTarget(snapshot) {
    this.boundary();
    const entry = this.#recordForEvidence(snapshot);
    if (!entry || entry.exportResponseFailed) return null;
    try { return this.bodyTarget(snapshot.id); }
    catch { return null; }
  }

  #recordForEvidence(snapshot) {
    const entry = this.#ids.get(snapshot.id);
    if (!entry || entry.rev !== snapshot.rev || !this.#windows.allowed()
      || (entry.shared && (!this.#sharedAllowed || snapshot.sharedRevision !== this.#sharedRevision))) return null;
    if (snapshot.investigationRevision !== undefined && (
      snapshot.investigationRevision !== (entry.investigationRevision ?? 0)
      || (entry.investigationShared && (!this.#sharedAllowed || snapshot.sharedRevision !== this.#sharedRevision)))) return null;
    if (!entry.source && entry.attachmentId !== this.#cdp.attachmentId(entry.session)) return null;
    return entry;
  }
}
