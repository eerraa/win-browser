import { createHmac, randomBytes } from 'node:crypto';
import { inspectionRegistration } from '../../shared/inspection-policy.mjs';
import { inspectHeaders, inspectRequest, matchingSchema } from './inspection-entity.mjs';
import { bindResponseSchema } from './inspection-schemas.mjs';
import { clip, redactBody, redactHeaders, redactText, redactURL } from '../common/redact.mjs';
import { header, safeMime, SOURCE_URL_CHARS, firefoxPosition, firefoxStack, requestJson, setCookieAttributes } from './evidence.mjs';
import { DEVTOOLS_LIMITS as L, compact, firstLine } from './limits.mjs';
import { CONSOLE_LEVELS, jugglerDuration, jugglerTimings, mapJugglerCause, consoleText, location } from './protocol.mjs';

export class CamoufoxRecorder {
  #recording;
  #targets;
  #websockets = new Map();
  #rdpActors = new Map();
  #rdpByResourceId = new Map();
  #rdpHeaderActors = new Map();
  #droppedFrames = 0;
  #frames = new Map();
  #contextFrames = new Map();
  #nextFrame = 0;
  #nextDocument = 0;
  #urlSecret;
  #workers = new Map();

  constructor(recording, targets) {
    this.#recording = recording;
    this.#targets = targets;
  }

  get droppedFrames() {
    return this.#droppedFrames;
  }

  freeze(entry) {
    if (entry.wsid) this.#websockets.delete(entry.wsid);
  }

  evict(entry) {
    if (entry.ty === 'script' && entry.investigation?.urlKey) {
      const { document, frameRecord } = entry.investigation;
      if (document) document.networkEvicted = true;
      else if (frameRecord) frameRecord.unknownScriptEvicted = true;
    }
    if (entry.wsid && this.#websockets.get(entry.wsid) === entry) this.#websockets.delete(entry.wsid);
    if (entry.rdpActor && this.#rdpActors.get(entry.rdpActor) === entry) this.#rdpActors.delete(entry.rdpActor);
    if (entry.rdpResourceId !== undefined && this.#rdpByResourceId.get(entry.rdpResourceId) === entry) {
      this.#rdpByResourceId.delete(entry.rdpResourceId);
    }
  }

  #urlKey = url => {
    this.#urlSecret ??= randomBytes(32);
    return createHmac('sha256', this.#urlSecret).update(url).digest('hex');
  };

  #pendingDocument(frame, navigationId) {
    if (!frame || navigationId === undefined) return undefined;
    if (frame.document?.navigationId === navigationId) return frame.document;
    frame.navigations ??= new Map();
    if (!frame.navigations.has(navigationId)) {
      frame.navigations.set(navigationId, { navigationId, previousId: frame.document?.id });
      if (frame.navigations.size > 8) frame.navigations.delete(frame.navigations.keys().next().value);
    }
    return frame.navigations.get(navigationId);
  }

  #jugglerDocument(method, params) {
    const frame = this.#frames.get(params.frameId ?? params.auxData?.frameId);
    switch (method) {
      case 'Page.frameAttached':
        if (!frame) this.#frames.set(params.frameId, {
          id: ++this.#nextFrame, scope: params.parentFrameId ? 'subframe' : 'page',
        });
        break;
      case 'Page.frameDetached':
        if (frame?.context) this.#contextFrames.delete(frame.context.id);
        this.#frames.delete(params.frameId);
        break;
      case 'Page.navigationStarted':
        if (frame) {
          const pending = this.#pendingDocument(frame, params.navigationId);
          if (!pending?.id) frame.pending = pending;
        }
        break;
      case 'Page.navigationAborted':
        if (frame?.pending && frame.pending.navigationId === params.navigationId) frame.pending = null;
        frame?.navigations?.delete(params.navigationId);
        break;
      case 'Page.navigationCommitted':
        if (frame) {
          const document = frame.navigations?.get(params.navigationId) ?? { navigationId: params.navigationId };
          document.id = ++this.#nextDocument;
          if (typeof params.url === 'string' && params.url.length <= SOURCE_URL_CHARS) document.urlKey = this.#urlKey(params.url);
          frame.document = document;
          frame.navigations?.delete(params.navigationId);
          if (frame.pending === document || params.navigationId === undefined) frame.pending = null;
          if (frame.context && !frame.context.document) frame.context.document = document;
          if (frame.context && frame.context.document !== document) {
            this.#contextFrames.delete(frame.context.id);
            frame.context = null;
          }
        }
        break;
      case 'Runtime.executionContextCreated':
        if (frame && !params.auxData?.name) {
          if (frame.context) this.#contextFrames.delete(frame.context.id);
          frame.context = { id: params.executionContextId };
          this.#contextFrames.set(params.executionContextId, frame);
        }
        break;
      case 'Runtime.executionContextDestroyed': {
        const owner = this.#contextFrames.get(params.executionContextId);
        if (owner) owner.context = null;
        this.#contextFrames.delete(params.executionContextId);
        break;
      }
      case 'Runtime.executionContextsCleared':
        for (const item of this.#contextFrames.values()) item.context = null;
        this.#contextFrames.clear();
        break;
      case 'Page.workerCreated':
        if (frame) frame.workerObserved = true;
        this.#workers.set(params.workerId, ++this.#nextFrame);
        break;
      case 'Page.workerDestroyed':
        this.#workers.delete(params.workerId);
        break;
    }
  }

  #frameEvidence(frame, document) {
    return { scope: frame?.scope ?? 'unknown', frame: frame?.id, frameRecord: frame, document };
  }

  recordJuggler(method, params = {}, sessionId) {
    this.#jugglerDocument(method, params);
    if (method === 'Runtime.executionContextCreated') {
      if (!params.auxData?.name) {
        this.#targets.recordContext(sessionId, params.executionContextId, params.auxData?.frameId);
      }
      return;
    }
    if (method === 'Runtime.executionContextDestroyed') {
      this.#targets.removeContext(sessionId, params.executionContextId);
      return;
    }
    if (method === 'Runtime.executionContextsCleared') {
      this.#targets.clearContexts(sessionId);
      return;
    }
    if (method === 'Page.frameAttached' || method === 'Page.frameDetached') {
      this.#targets.trackFrame(params.frameId, method === 'Page.frameAttached' && params.parentFrameId);
      return;
    }
    if (method === 'Runtime.console') {
      if (params.type === 'endGroup') return;
      if (!this.#targets.isPageWorld(sessionId, params.executionContextId) || !this.#recording.admit('console', Date.now(), sessionId)) return;
      const loc = params.location;
      const frame = this.#frames.get(this.#targets.contextFrame(sessionId, params.executionContextId));
      const document = frame?.context?.id === params.executionContextId ? frame?.context?.document : undefined;
      this.#recording.recordConsole({
        lv: CONSOLE_LEVELS[params.type] ?? 'log',
        msg: consoleText(params.args),
        at: loc?.url ? location(loc) : undefined,
        in: this.#targets.target(sessionId, this.#targets.contextFrame(sessionId, params.executionContextId)),
      }, { ...this.#frameEvidence(frame, document), received: performance.now(),
        location: loc && firefoxPosition(loc.url, loc.lineNumber + 1, loc.columnNumber + 1, this.#urlKey) });
      return;
    }
    if (method === 'Page.uncaughtError') {
      if (!this.#recording.admit('console', Date.now(), sessionId)) return;
      const loc = params.location;
      const stackLines = String(params.stack ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const frame = this.#frames.get(params.frameId);
      const document = frame && !frame.pending && frame.context?.document === frame.document ? frame.document : undefined;
      const workerAmbiguous = Boolean(frame?.workerObserved);
      this.#recording.recordConsole({
        lv: 'error', k: 'exception',
        msg: firstLine(String(params.message ?? 'Uncaught error').slice(0, L.message * 2)),
        at: loc?.url ? location(loc) : undefined,
        stack: stackLines.length ? stackLines.slice(0, L.stack).map(line => clip(redactText(line), 160)) : undefined,
        in: this.#targets.target(sessionId, params.frameId),
      }, { ...(workerAmbiguous ? { scope: 'unknown', frame: frame?.id, workerAmbiguous } : this.#frameEvidence(frame, document)),
        received: performance.now(), stack: firefoxStack(params.stack, this.#urlKey),
        location: loc && firefoxPosition(loc.url, loc.lineNumber + 1, loc.columnNumber + 1, this.#urlKey) });
      return;
    }
    if (method === 'Page.dispatchMessageFromWorker') {
      let parsed;
      try { parsed = JSON.parse(params.message); } catch { return; }
      if (parsed?.method === 'Runtime.console' || parsed?.method === 'runtime.runtimeConsole' || parsed?.method === 'runtimeConsole') {
        const msg = parsed.params ?? {};
        if (msg.type === 'endGroup') return;
        if (!this.#recording.admit('console', Date.now(), `worker:${params.workerId}`)) return;
        const loc = msg.location;
        this.#recording.recordConsole({
          lv: CONSOLE_LEVELS[msg.type] ?? 'log',
          msg: consoleText(msg.args),
          at: loc?.url ? location(loc) : undefined,
          in: 'worker',
        }, { scope: 'worker', frame: this.#workers.get(params.workerId),
          location: loc && firefoxPosition(loc.url, loc.lineNumber + 1, loc.columnNumber + 1, this.#urlKey) });
      }
      return;
    }
    if (method === 'Network.requestWillBeSent') {
      const key = params.requestId;
      const redirectedFrom = params.redirectedFrom ? this.#recording.request(params.redirectedFrom) : null;
      if (this.#recording.isFrozen(key) || (params.redirectedFrom && this.#recording.isFrozen(params.redirectedFrom))) {
        this.#recording.withholdRequest({ key });
        return;
      }
      const now = Date.now();
      if (!this.#recording.admitRequest(key, now, sessionId)) return;
      if (redirectedFrom && redirectedFrom.st === 'run') {
        redirectedFrom.st = 'redirected';
        this.#recording.finishRequest(redirectedFrom);
      }
      const headers = Object.fromEntries((params.headers ?? []).map(h => [h.name, h.value]));
      const schemas = this.#recording.matchInspectionSchema(params.url, params.method);
      const postBytes = params.postData === undefined ? undefined : Buffer.from(params.postData, 'base64');
      const rawPost = postBytes?.toString('utf8');
      const requestMime = safeMime(header(headers, 'content-type'));
      const binaryRequest = matchingSchema(requestMime, schemas?.request);
      const frame = this.#frames.get(params.frameId);
      const resource = mapJugglerCause(params.cause, params.internalCause);
      const navigation = params.navigationId !== undefined || resource === 'document' || resource === 'iframe';
      const previous = redirectedFrom?.investigation;
      const sameFrame = previous && (!frame || frame.id === previous.frame);
      const pending = sameFrame && previous.document?.navigationId === params.navigationId
        ? previous.document : this.#pendingDocument(frame, params.navigationId);
      if (frame && pending && !pending.id && !frame.pending) frame.pending = pending;
      const document = navigation
        ? pending
        : (frame && !frame.pending && !frame.workerObserved && frame.context?.document === frame.document ? frame.document : undefined);
      const worker = /WORKER/i.test(params.internalCause ?? '');
      const scope = sameFrame
        ? { scope: previous.scope, frame: previous.frame, frameRecord: previous.frameRecord,
          document: previous.document, transition: previous.transition }
        : worker ? { scope: 'worker' } : { ...this.#frameEvidence(frame, document), transition: !document ? frame?.pending : undefined };
      const entry = {
        id: this.#recording.nextRequestId(), key, source: 'juggler', session: sessionId, requestId: key,
        url: clip(redactURL(params.url), L.storedURL),
        m: clip(params.method || 'GET', 20),
        modifiedBy: params.modifiedBy, replayOf: params.replayOf, fixtureEpoch: params.fixtureEpoch,
        ty: resource,
        st: 'run', t0: now / 1000, wall: now,
        ...(inspectionRegistration.enabled ? { inspectionRequestHeaders: inspectHeaders(params.headers), inspectionBody: inspectRequest(requestMime, params.postData,
          undefined, header(headers, 'content-length'), rawPost !== undefined, schemas?.request, header(headers, 'grpc-encoding')) } : {}),
        reqHeaders: redactHeaders(headers),
        correlation: this.#recording.mergeCorrelation(undefined, 'request', headers),
        body: binaryRequest || rawPost === undefined ? undefined : redactBody(rawPost, L.requestBody),
        ...(binaryRequest ? { binaryRequest } : {}),
        hasBody: rawPost !== undefined,
        in: this.#targets.target(sessionId, params.frameId),
        redirectFrom: redirectedFrom?.id,
        requestMime, requestJson: requestJson(postBytes?.equals(Buffer.from(rawPost)) ? rawPost : undefined, headers, requestMime),
        investigation: {
          ...scope,
          urlKey: typeof params.url === 'string' && params.url.length <= SOURCE_URL_CHARS ? this.#urlKey(params.url) : undefined,
        },
      };
      bindResponseSchema(entry, schemas?.response);
      if (redirectedFrom) redirectedFrom.redirectTo = entry.id;
      this.#recording.pushRequest(entry);
      return;
    }
    if (method === 'Network.responseReceived') {
      const entry = this.#recording.liveRequest(sessionId, params.requestId);
      if (!entry) return;
      const headers = Object.fromEntries((params.headers ?? []).map(h => [h.name, h.value]));
      const ct = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '';
      const mt = ct.split(';')[0].trim();
      const t = params.timing;
      const timing = jugglerTimings(t);
      const tls = params.securityDetails ? compact({
        protocol: params.securityDetails.protocol,
        subject: clip(params.securityDetails.subjectName, 120),
        issuer: clip(params.securityDetails.issuer, 120),
      }) : undefined;
      Object.assign(entry, {
        s: params.status,
        statusText: clip(params.statusText, 100),
        mt: mt || entry.mt,
        fixtureReplayable: entry.fixtureEpoch !== undefined && header(headers, 'x-wb-fixture-data') === 'replayable',
        fixtureAllowsHead: entry.fixtureEpoch !== undefined && (header(headers, 'allow') ?? '').split(',').some(method => method.trim() === 'HEAD'),
        ...(inspectionRegistration.enabled ? { inspectionResponseHeaders: inspectHeaders(params.headers, { status: params.status }) } : {}),
        resHeaders: redactHeaders(headers),
        setCookieAttributes: setCookieAttributes(params.headers),
        correlation: this.#recording.mergeCorrelation(entry.correlation, 'response', headers),
        c: params.fromServiceWorker ? 'sw' : params.fromCache ? 'cache' : entry.c,
        ip: params.remoteIPAddress ? (params.remotePort ? `${params.remoteIPAddress}:${params.remotePort}` : params.remoteIPAddress) : entry.ip,
        timing: timing ?? entry.timing,
        tls: tls && Object.keys(tls).length ? tls : entry.tls,
        jugglerStartUs: t?.startTime,
        exportResponseStartUs: t?.responseStart,
        identityEncoding: !header(headers, 'content-encoding') || header(headers, 'content-encoding').trim().toLowerCase() === 'identity',
      });
      this.#recording.updateRequest(entry);
      return;
    }
    if (method === 'Network.requestFinished') {
      const entry = this.#recording.request(params.requestId);
      if (!entry || !this.#recording.boundary() || (entry.st !== 'run' && entry.st !== 'redirected')) return;
      if (entry.st !== 'redirected') entry.st = entry.redirectTo ? 'redirected' : 'done';
      entry.completedAt = performance.now();
      entry.sz = params.encodedBodySize ?? params.transferSize ?? entry.sz;
      entry.transferSize = params.transferSize;
      entry.exportBodySize = params.encodedBodySize;
      const receiveMs = jugglerDuration(entry.exportResponseStartUs, params.responseEndTime);
      if (receiveMs !== undefined) entry.exportTimings = { ...entry.timing, receiveMs };
      if (params.protocolVersion) entry.proto = params.protocolVersion;
      const elapsed = jugglerDuration(entry.jugglerStartUs, params.responseEndTime);
      if (elapsed !== undefined) {
        entry.ms = Math.round(elapsed);
      } else {
        this.#recording.finishRequest(entry, Date.now() / 1000);
        return;
      }
      this.#recording.finishRequest(entry);
      return;
    }
    if (method === 'Network.requestFailed') {
      const entry = this.#recording.liveRequest(sessionId, params.requestId);
      if (!entry) return;
      if (entry.ty === 'beacon' && typeof entry.s === 'number' && entry.s >= 200 && entry.s < 400) {
        entry.st = 'done';
        entry.exportResponseFailed = true;
        this.#recording.finishRequest(entry, Date.now() / 1000);
        return;
      }
      entry.st = 'fail';
      entry.err = clip(params.errorCode || 'failed', 100);
      this.#recording.finishRequest(entry, Date.now() / 1000);
      return;
    }
    if (method === 'Page.webSocketCreated' || method === 'Page.webSocketOpened' || method === 'Page.webSocketClosed'
      || method === 'Page.webSocketFrameSent' || method === 'Page.webSocketFrameReceived') {
      this.recordWebSocket(method.slice('Page.webSocket'.length).toLowerCase(), params, sessionId);
    }
  }

  recordWebSocket(event, params = {}, sessionId) {
    const wsid = params.wsid;
    if (!wsid) return;
    const key = `ws:${wsid}`;
    const wall = typeof params.timestamp === 'number' && params.timestamp > 1e11 ? params.timestamp
      : typeof params.timestamp === 'number' ? params.timestamp * 1000 : Date.now();
    if (event === 'created') {
      if (this.#recording.isFrozen(key)) { this.#recording.withholdRequest(); return; }
      if (!this.#recording.admitRequest(key, wall, sessionId)) return;
      const entry = {
        id: this.#recording.nextRequestId(), key, source: 'websocket', session: sessionId, wsid,
        url: clip(redactURL(params.requestURL), L.storedURL),
        m: 'WS', ty: 'websocket', st: 'run', t0: wall / 1000, wall,
        in: this.#targets.target(sessionId, params.frameId),
        ws: { sent: 0, recv: 0, sentBytes: 0, recvBytes: 0, dropped: 0, frames: [] },
      };
      this.#websockets.set(wsid, entry);
      this.#recording.pushRequest(entry);
      return;
    }
    const entry = this.#websockets.get(wsid);
    if (!entry) {
      if (this.#recording.isFrozen(key)) this.#recording.withholdRequest();
      return;
    }
    if (!this.#recording.admit('network', wall, sessionId)) {
      this.#recording.freeze(entry);
      return;
    }
    if (event === 'opened') {
      entry.ws.openedAt = wall;
      if (params.effectiveURL) entry.url = clip(redactURL(params.effectiveURL), L.storedURL);
      entry.s = 101;
      entry.statusText = 'Switching Protocols';
      if (params.requestId) {
        const hs = this.#recording.request(params.requestId);
        if (hs) {
          entry.handshakeRequestId = hs.id;
          if (!entry.reqHeaders && hs.reqHeaders) entry.reqHeaders = hs.reqHeaders;
          if (!entry.resHeaders && hs.resHeaders) entry.resHeaders = hs.resHeaders;
          entry.inspectionRequestHeaders = hs.inspectionRequestHeaders;
          entry.inspectionResponseHeaders = hs.inspectionResponseHeaders;
          if (!entry.timing && hs.timing) entry.timing = hs.timing;
          if (!entry.tls && hs.tls) entry.tls = hs.tls;
          if (!entry.ip && hs.ip) entry.ip = hs.ip;
        }
      }
      this.#recording.updateRequest(entry);
      return;
    }
    if (event === 'framesent' || event === 'framereceived') {
      const dir = event === 'framesent' ? 'out' : 'in';
      if (this.#recording.appendSocketFrame(entry, dir, params.opcode, params.data, true)) this.#droppedFrames++;
      this.#recording.updateRequest(entry);
      return;
    }
    if (event === 'closed') {
      entry.ws.closedAt = wall;
      if (params.error) entry.ws.closeError = ['NS_ERROR_NET_RESET', 'NS_ERROR_NET_TIMEOUT', 'NS_ERROR_CONNECTION_REFUSED']
        .includes(params.error) ? params.error : 'engine-error';
      entry.st = params.error ? 'fail' : 'done';
      if (params.error) entry.err = clip(params.error, 100);
      this.#websockets.delete(wsid);
      this.#recording.finishRequest(entry, wall / 1000);
    }
  }

  recordRdp(phase, resourceType, item, targetType = null, networkEpoch) {
    if (!item) return;
    const isShared = targetType === 'service_worker' || targetType === 'shared_worker';
    const wall = typeof item.timeStamp === 'number' ? item.timeStamp
      : typeof item.startedDateTime === 'string' ? Date.parse(item.startedDateTime) || Date.now() : Date.now();
    if (resourceType === 'console-message' && phase === 'available') {
      if (!isShared) return;
      const rdpSession = `rdp:${targetType}`;
      if (!this.#recording.admit('console', wall, rdpSession)) return;
      const args = (item.arguments ?? []).map(a => (typeof a === 'string' ? a : a?.initial ?? a?.class ?? String(a ?? '')));
      this.#recording.recordConsole({
        lv: CONSOLE_LEVELS[item.level] ?? 'log',
        msg: args.join(' '),
        at: item.filename ? location({ url: item.filename, lineNumber: Math.max(0, (item.lineNumber ?? 1) - 1), columnNumber: Math.max(0, (item.columnNumber ?? 1) - 1) }) : undefined,
        in: targetType,
      }, { scope: targetType, shared: true, wall,
        location: firefoxPosition(item.filename, item.lineNumber, item.columnNumber, this.#urlKey) });
      return;
    }
    if (resourceType !== 'network-event') return;
    if (phase === 'available') {
      const actor = item.actor;
      if (!actor) return;
      const resId = item.resourceId;
      const fromWorker = item.innerWindowId === null || targetType === 'worker' || isShared;
      if (!fromWorker) {
        if (inspectionRegistration.enabled && networkEpoch && Number.isSafeInteger(resId) && typeof item.method === 'string'
          && typeof item.url === 'string' && item.url.length <= SOURCE_URL_CHARS && this.#recording.admit('network', wall)) {
          const key = String(resId);
          const previous = this.#rdpHeaderActors.get(key);
          const candidate = { actor, epoch: networkEpoch, method: item.method, urlKey: this.#urlKey(item.url) };
          if (!previous || previous.epoch !== networkEpoch) this.#rdpHeaderActors.set(key, candidate);
          else if (previous.actor !== actor) this.#rdpHeaderActors.set(key, { epoch: networkEpoch });
          if (this.#rdpHeaderActors.size > L.network) this.#rdpHeaderActors.delete(this.#rdpHeaderActors.keys().next().value);
        }
        return;
      }
      const existing = resId === undefined ? undefined : this.#recording.request(String(resId));
      if (existing) {
        if (!existing.rdpActor) existing.rdpActor = actor;
        if (existing.investigation && (existing.investigation.scope !== (isShared ? targetType : 'worker'))) {
          existing.investigation = { scope: isShared ? targetType : 'worker' };
          existing.investigationShared ||= isShared;
          existing.investigationRevision = (existing.investigationRevision ?? 0) + 1;
        }
        return;
      }
      const redactedUrl = clip(redactURL(item.url), L.storedURL);
      const method = clip(item.method || 'GET', 20);
      const dup = this.#recording.findRecentRequest(e => e.source === 'juggler' && e.url === redactedUrl && e.m === method && Math.abs(e.wall - wall) < 2500);
      if (dup) {
        if (!dup.rdpActor) dup.rdpActor = actor;
        return;
      }
      const rdpSession = isShared ? `rdp:${targetType}` : 'rdp:worker:dedicated';
      const key = `rdp:${actor}`;
      if (this.#recording.isFrozen(key)) { this.#recording.withholdRequest(); return; }
      if (!this.#recording.admitRequest(key, wall, rdpSession)) return;
      const entry = {
        id: this.#recording.nextRequestId(), key, source: 'rdp', rdpActor: actor, rdpResourceId: resId, session: rdpSession,
        url: redactedUrl, m: method, ty: String(item.cause?.type || 'other').toLowerCase(),
        rdpHeaderEpoch: networkEpoch,
        st: 'run', t0: wall / 1000, wall,
        in: isShared ? targetType : 'worker',
        shared: isShared || undefined,
      };
      this.#rdpActors.set(actor, entry);
      if (resId !== undefined) this.#rdpByResourceId.set(resId, entry);
      this.#recording.pushRequest(entry);
      return;
    }
    if (phase === 'updated') {
      const entry = (item.actor ? this.#rdpActors.get(item.actor) : null)
        ?? (item.resourceId !== undefined ? this.#rdpByResourceId.get(item.resourceId) : null);
      if (!entry) return;
      if (!this.#recording.admit('network', Date.now(), entry.session)) { this.#recording.freeze(entry); return; }
      const u = item.resourceUpdates ?? item;
      if (u.status !== undefined) entry.s = Number(u.status);
      if (u.statusText !== undefined) entry.statusText = clip(u.statusText, 100);
      if (u.mimeType !== undefined) entry.mt = String(u.mimeType).split(';')[0].trim();
      if (u.httpVersion) entry.proto = u.httpVersion;
      if (u.remoteAddress) entry.ip = u.remotePort ? `${u.remoteAddress}:${u.remotePort}` : u.remoteAddress;
      if (u.contentSize !== undefined) entry.exportContentSize = entry.sz = u.contentSize;
      if (u.transferredSize !== undefined) entry.transferSize = u.transferredSize;
      if (u.totalTime !== undefined) entry.ms = Math.round(u.totalTime);
      if (u.blockedReason) {
        entry.st = 'fail';
        entry.exportResponseFailed = true;
        entry.err = clip(String(u.blockedReason), 100);
        this.#recording.finishRequest(entry);
      } else if (u.eventTimingsAvailable || u.responseContentAvailable || u.responseEndAvailable) {
        entry.st = entry.s >= 300 && entry.s < 400 ? 'redirected' : 'done';
        this.#recording.finishRequest(entry);
      } else {
        this.#recording.updateRequest(entry);
      }
    }
  }

  rdpActorForEnrichment(e) {
    if (e.source === 'rdp' && e.rdpActor && !e.rdpEnriched && e.st !== 'incomplete') return e.rdpActor;
    return null;
  }
  inspectionHeaderActor(entry) {
    if (entry.source === 'rdp' && entry.rdpHeaderEpoch) return { actor: entry.rdpActor, epoch: entry.rdpHeaderEpoch };
    if (entry.source !== 'juggler' || !entry.investigation?.urlKey) return undefined;
    const channel = /^(\d+)(?:-redirect\d+)?$/.exec(entry.requestId)?.[1];
    const actor = this.#rdpHeaderActors.get(channel);
    return actor?.method === entry.m && actor.urlKey === entry.investigation.urlKey ? actor : undefined;
  }
  enrichRdp(e, { reqHeaders, resHeaders, reqBody, setCookieAttributes: cookieAttributes } = {}) {
    if (!e || e.st === 'incomplete') return;
    if (inspectionRegistration.enabled) {
      if (reqHeaders) e.inspectionRequestHeaders = inspectHeaders(reqHeaders);
      if (resHeaders) e.inspectionResponseHeaders = inspectHeaders(resHeaders);
    }
    if (reqHeaders && !e.reqHeaders) e.reqHeaders = redactHeaders(reqHeaders);
    if (resHeaders && !e.resHeaders) e.resHeaders = redactHeaders(resHeaders);
    if (cookieAttributes) e.setCookieAttributes = cookieAttributes;
    if (reqHeaders) e.correlation = this.#recording.mergeCorrelation(e.correlation, 'request', reqHeaders);
    if (resHeaders) e.correlation = this.#recording.mergeCorrelation(e.correlation, 'response', resHeaders);
    if (reqBody !== undefined && e.body === undefined) {
      e.body = redactBody(reqBody, L.requestBody);
      e.hasBody = true;
    }
    e.rdpEnriched = true;
  }
}
