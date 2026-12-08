import { inspectionRegistration } from '../../shared/inspection-policy.mjs';
import { CdpHeaderChains } from './cdp-header-chains.mjs';
import { CdpBodyStreams } from './cdp-body-streams.mjs';
import { inspectHeaders, inspectRequest, matchingSchema } from './inspection-entity.mjs';
import { bindResponseSchema } from './inspection-schemas.mjs';
import { clip, redactBody, redactHeaders, redactURL } from '../common/redact.mjs';
import { header, requestJson, safeMime } from './evidence.mjs';
import { DEVTOOLS_LIMITS as L, firstLine, sessionKey } from './limits.mjs';
import { LOG, RUNTIME, PERFORMANCE, CONSOLE_LEVELS, LOG_LEVELS, cdpTimings, consoleText, location, initiator } from './protocol.mjs';

export class CdpRecorder {
  #recording;
  #targets;
  #styles;
  #cutoffs = new Map();
  #buffers = new Map();
  #attachmentIds = new Map();
  #nextAttachment = 0;
  #attached = false;
  #headerChains;
  #bodyStreams;

  constructor(recording, targets, styles) {
    this.#recording = recording;
    this.#targets = targets;
    this.#styles = styles;
    this.#headerChains = new CdpHeaderChains(recording);
    this.#bodyStreams = new CdpBodyStreams(recording.isCurrentInspectionEntity);
  }

  attach(sessionId, type, replays = false, openInspectionStream) {
    const key = sessionKey(sessionId);
    const previous = this.#attachmentIds.get(key);
    this.#recording.retireInspectionSockets(previous);
    if (previous !== undefined) {
      this.#headerChains.discard(previous);
      this.#bodyStreams.detach(previous);
    }
    const attachment = ++this.#nextAttachment;
    this.#attachmentIds.set(key, attachment);
    if (inspectionRegistration.enabled) this.#bodyStreams.attach(attachment, openInspectionStream);
    if (sessionId === undefined) { replays ||= this.#attached; this.#attached = true; }
    if (replays) this.#cutoffs.set(key, Date.now()); else this.#cutoffs.delete(key);
    this.#styles.css.delete(key);
    this.#buffers.delete(key);
    let used = 0;
    for (const size of this.#buffers.values()) used += size;
    const total = Math.max(0, Math.min(sessionId === undefined ? L.mainBuffer : L.sessionBuffer, L.totalBuffer - used));
    this.#buffers.set(key, total);
    const network = ['Network.enable', {
      maxTotalBufferSize: total, maxResourceBufferSize: Math.min(L.resourceBuffer, total), maxPostDataSize: L.postData,
    }];
    return type === 'page' ? [network, LOG, PERFORMANCE] : type === 'iframe' ? [network, LOG] : [RUNTIME, network, LOG];
  }
  detach(sessionId) {
    const key = sessionKey(sessionId);
    const retiring = this.#attachmentIds.get(key);
    this.#recording.retireInspectionSockets(retiring);
    if (retiring !== undefined) {
      this.#headerChains.discard(retiring);
      this.#bodyStreams.detach(retiring);
    }
    this.#attachmentIds.delete(key);
    this.#buffers.delete(key);
    this.#cutoffs.delete(key);
    this.#styles.css.delete(key);
    this.#targets.clearContexts(sessionId);
    for (const sheet of this.#styles.sheets.keys()) if (sheet.startsWith(`${key}:`)) this.#styles.sheets.delete(sheet);
  }

  attachmentId(sessionId) {
    return this.#attachmentIds.get(sessionKey(sessionId));
  }

  isReplay(sessionId, time) {
    return time !== undefined && time < (this.#cutoffs.get(sessionKey(sessionId)) ?? -Infinity);
  }

  discardInspection(sharedOnly = false) {
    this.#headerChains.discard(undefined, sharedOnly);
    this.#bodyStreams.discard(sharedOnly);
  }

  retireInspectionBody(entry) {
    this.#bodyStreams.retire(entry);
  }

  record(method, params, sessionId) {
    if (method.startsWith('Network.webSocket')) {
      if (inspectionRegistration.enabled) this.#recordSocket(method, params, sessionId);
    } else if (inspectionRegistration.enabled
      && (method === 'Network.requestWillBeSentExtraInfo' || method === 'Network.responseReceivedExtraInfo')) {
      const side = method === 'Network.requestWillBeSentExtraInfo' ? 'request' : 'response';
      this.#headerChains.event(this.attachmentId(sessionId), sessionId, this.#recording.request(params.requestId),
        params.requestId, this.#targets.isShared(sessionId), side, params);
    } else if (method === 'Runtime.executionContextCreated') {
      if (params.context?.auxData?.isDefault) this.#targets.recordContext(sessionId, params.context.id, params.context.auxData.frameId);
    } else if (method === 'Runtime.executionContextDestroyed') {
      this.#targets.removeContext(sessionId, params.executionContextId);
    } else if (method === 'Runtime.executionContextsCleared') {
      this.#targets.clearContexts(sessionId);
    } else if (sessionId === undefined && (method === 'Page.frameAttached' || method === 'Page.frameDetached')) {
      this.#targets.trackFrame(params.frameId, method === 'Page.frameAttached' && params.parentFrameId);
    } else if (method === 'Runtime.consoleAPICalled') {
      const frame = params.stackTrace?.callFrames?.[0];
      if (params.type === 'endGroup' || frame?.url?.startsWith('node:electron/')) return;
      if (!this.#targets.isPageWorld(sessionId, params.executionContextId) || !this.#recording.admit('console', params.timestamp, sessionId)) return;
      this.#recording.recordConsole({ lv: CONSOLE_LEVELS[params.type] ?? 'log', msg: consoleText(params.args),
        at: frame && location(frame), in: this.#targets.target(sessionId, this.#targets.contextFrame(sessionId, params.executionContextId)) });
    } else if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails;
      if (!this.#targets.isPageWorld(sessionId, details.executionContextId) || !this.#recording.admit('console', params.timestamp, sessionId)) return;
      const frames = details.stackTrace?.callFrames ?? [];
      const thrown = details.exception?.description ?? details.exception?.value;
      this.#recording.recordConsole({ lv: 'error', k: 'exception',
        msg: thrown === undefined ? details.text : `${details.text} ${firstLine(String(thrown).slice(0, L.message * 2))}`.trim(),
        at: details.url ? location(details) : frames[0] && location(frames[0]),
        stack: frames.length > 1 ? frames.slice(0, L.stack).map(f => `${String(f.functionName || '(anonymous)').slice(0, 100)}@${location(f)}`) : undefined,
        in: this.#targets.target(sessionId, this.#targets.contextFrame(sessionId, details.executionContextId)) });
    } else if (method === 'Log.entryAdded') {
      const entry = params.entry;
      if (entry.source === 'worker' || !this.#recording.admit('console', entry.timestamp, sessionId)) return;
      this.#recording.recordConsole({ lv: LOG_LEVELS[entry.level] ?? 'log', k: entry.source, msg: entry.text,
        at: entry.url && location({ url: entry.url, lineNumber: entry.lineNumber }),
        req: entry.networkRequestId && this.#recording.request(entry.networkRequestId)?.id,
        in: this.#targets.target(sessionId) });
    } else if (method === 'Network.requestWillBeSent') {
      const key = params.requestId;
      const previous = this.#recording.request(key);
      let redirect;
      if (params.redirectResponse && previous?.st === 'run') {
        this.#bodyStreams.finish(this.attachmentId(sessionId), key);
        const hop = this.#recording.liveRequest(sessionId, key);
        if (hop) {
          this.#respond(hop, params.redirectResponse);
          hop.st = 'redirected';
          this.#recording.finishRequest(hop, params.timestamp);
          redirect = hop;
        }
      } else if (previous?.st === 'run' && previous.session !== sessionId
        && previous.url === clip(redactURL(params.request.url), L.storedURL)) {
        const entry = this.#recording.liveRequest(sessionId, key);
        if (entry) { entry.in = this.#targets.target(sessionId, params.frameId) ?? entry.in; this.#recording.updateRequest(entry); }
        return;
      } else if (previous?.st === 'run') {
        this.#bodyStreams.retire(previous);
        previous.st = 'incomplete';
        this.#recording.finishRequest(previous);
      }
      if (this.#recording.isFrozen(key)) { this.#recording.withholdRequest(); return; }
      if (!this.#recording.admitRequest(key, params.wallTime === undefined ? undefined : params.wallTime * 1000, sessionId)) return;
      const request = params.request;
      const schemas = this.#recording.matchInspectionSchema(request.url, request.method);
      const requestMime = safeMime(header(request.headers, 'content-type'));
      const binaryRequest = matchingSchema(requestMime, schemas?.request);
      const entry = {
        id: this.#recording.nextRequestId(), key, session: sessionId, requestId: params.requestId,
        url: clip(redactURL(request.url), L.storedURL), m: clip(request.method, 20), ty: params.type?.toLowerCase(),
        st: 'run', t0: params.timestamp, wall: params.wallTime === undefined ? Date.now() : params.wallTime * 1000,
        ...(inspectionRegistration.enabled ? { inspectionRequestHeaders: inspectHeaders(request.headers), inspectionBody: inspectRequest(requestMime,
          request.postDataEntries?.length ? request.postDataEntries : undefined,
          request.postData, header(request.headers, 'content-length'), request.hasPostData, schemas?.request,
          header(request.headers, 'grpc-encoding')) } : {}),
        reqHeaders: redactHeaders(request.headers),
        correlation: this.#recording.mergeCorrelation(undefined, 'request', request.headers),
        body: binaryRequest || request.postData === undefined ? undefined : redactBody(request.postData, L.requestBody),
        ...(binaryRequest ? { binaryRequest } : {}),
        hasBody: request.hasPostData, init: initiator(params.initiator), in: this.#targets.target(sessionId, params.frameId),
        shared: this.#targets.isShared(sessionId) || undefined,
        attachmentId: this.attachmentId(sessionId),
        requestMime, requestJson: requestJson(request.postData, request.headers, requestMime, request.postDataEntries),
        exportRedirectFrom: redirect?.id,
      };
      bindResponseSchema(entry, schemas?.response);
      if (redirect) redirect.exportRedirectTo = entry.id;
      this.#recording.pushRequest(entry);
      if (inspectionRegistration.enabled && !this.isReplay(sessionId, entry.wall)) {
        this.#headerChains.start(entry, previous, !!params.redirectResponse, params.redirectHasExtraInfo);
      }
    } else if (method === 'Network.requestServedFromCache') {
      const entry = this.#recording.liveRequest(sessionId, params.requestId);
      if (entry) {
        entry.c = 'memory';
        this.#bodyStreams.retire(entry);
        this.#recording.updateRequest(entry);
      }
    } else if (method === 'Network.responseReceived') {
      const entry = this.#recording.liveRequest(sessionId, params.requestId);
      if (!entry) return;
      this.#respond(entry, params.response);
      entry.ty = params.type?.toLowerCase() ?? entry.ty;
      if (inspectionRegistration.enabled) this.#headerChains.response(entry, params.hasExtraInfo);
      this.#recording.updateRequest(entry);
      if (inspectionRegistration.enabled) this.#bodyStreams.open(entry, this.attachmentId(sessionId));
    } else if (inspectionRegistration.enabled && method === 'Network.dataReceived') {
      this.#bodyStreams.data(this.#recording.request(params.requestId), this.attachmentId(sessionId), params);
    } else if (method === 'Network.loadingFinished') {
      const entry = this.#recording.liveRequest(sessionId, params.requestId);
      if (!entry) {
        this.#bodyStreams.finish(this.attachmentId(sessionId), params.requestId);
        return;
      }
      entry.st = 'done';
      entry.sz = params.encodedDataLength;
      entry.exportTransferSize = params.encodedDataLength;
      if (entry.exportTimings && params.timestamp >= entry.exportHeadersEnd) {
        entry.exportTimings.receiveMs = (params.timestamp - entry.exportHeadersEnd) * 1000;
      }
      if (inspectionRegistration.enabled) this.#headerChains.finish(entry);
      this.#bodyStreams.finish(this.attachmentId(sessionId), params.requestId, entry);
      this.#recording.finishRequest(entry, params.timestamp);
    } else if (method === 'Network.loadingFailed') {
      this.#bodyStreams.finish(this.attachmentId(sessionId), params.requestId);
      const entry = this.#recording.liveRequest(sessionId, params.requestId);
      if (!entry) return;
      entry.st = 'fail';
      entry.err = clip(params.blockedReason ? `blocked:${params.blockedReason}`
        : params.corsErrorStatus ? `cors:${params.corsErrorStatus.corsError}` : params.canceled ? 'canceled' : params.errorText, 100);
      if (inspectionRegistration.enabled) this.#headerChains.finish(entry);
      this.#recording.finishRequest(entry, params.timestamp);
    } else if (method === 'CSS.styleSheetAdded') {
      const header = params.header;
      this.#styles.sheets.set(`${sessionKey(sessionId)}:${header.styleSheetId}`, {
        url: header.sourceURL, line: header.startLine ?? 0, frameId: header.frameId,
      });
      if (this.#styles.sheets.size > L.styleSheets) this.#styles.sheets.delete(this.#styles.sheets.keys().next().value);
    } else if (method === 'CSS.styleSheetRemoved') {
      this.#styles.sheets.delete(`${sessionKey(sessionId)}:${params.styleSheetId}`);
    } else if (method === 'Page.frameNavigated') {
      if (sessionId === undefined && params.frame?.parentId) this.#targets.trackFrame(params.frame.id, true);
      const prefix = `${sessionKey(sessionId)}:`;
      for (const [key, sheet] of this.#styles.sheets) if (key.startsWith(prefix) && sheet.frameId === params.frame?.id) this.#styles.sheets.delete(key);
    }
  }

  #recordSocket(method, params, session) {
    const attachmentId = this.attachmentId(session);
    if (attachmentId === undefined || typeof params.requestId !== 'string') return;
    const key = `cdp-socket:${attachmentId}:${params.requestId}`;
    const previous = this.#recording.request(key);
    const receipt = Date.now();
    if (method === 'Network.webSocketCreated') {
      if (previous || typeof params.url !== 'string' || !/^wss?:\/\//i.test(params.url)
        || !this.#recording.admitInspectionSocket(key, receipt, session)) return;
      this.#recording.pushRequest({
        id: this.#recording.nextRequestId(), key, source: 'cdp-socket', attachmentId, session,
        url: clip(redactURL(params.url), L.storedURL), m: 'WS', ty: 'websocket', st: 'run',
        t0: receipt / 1000, wall: receipt, in: this.#targets.target(session),
        shared: this.#targets.isShared(session) || undefined,
        ws: { sent: 0, recv: 0, sentBytes: 0, recvBytes: 0, dropped: 0, frames: [] },
      });
      return;
    }
    if (!previous || previous.st !== 'run' || previous.session !== session || previous.attachmentId !== attachmentId) {
      this.#recording.withholdInspectionSocket();
      return;
    }
    const socket = previous.ws;
    const handshake = method === 'Network.webSocketWillSendHandshakeRequest';
    const offset = handshake && Number.isFinite(params.wallTime) && Number.isFinite(params.timestamp)
      ? params.wallTime - params.timestamp : socket.wallOffset;
    const wall = offset !== undefined && Number.isFinite(params.timestamp)
      ? Math.min(receipt, (offset + params.timestamp) * 1000) : receipt;
    if (!this.#recording.admitInspectionSocketEvent(wall, session)) {
      if (previous.st === 'run') this.#recording.freeze(previous);
      return;
    }
    if (handshake) {
      if (socket.handshake) return;
      socket.handshake = true;
      socket.wallOffset = offset;
      previous.t0 = wall / 1000;
      previous.inspectionRequestHeaders = inspectHeaders(params.request?.headers);
    } else if (method === 'Network.webSocketHandshakeResponseReceived' && socket.handshake) {
      previous.s = params.response?.status;
      previous.inspectionResponseHeaders = inspectHeaders(params.response?.headers);
      if (previous.s === 101) socket.openedAt = wall;
    } else if (method === 'Network.webSocketClosed') {
      socket.closedAt = wall;
      previous.st = socket.closeError ? 'fail' : 'done';
      this.#recording.finishRequest(previous, Math.max(previous.t0, wall / 1000));
      return;
    } else if (method === 'Network.webSocketFrameError') {
      socket.closeError = 'engine-error';
    } else if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
      if (socket.openedAt === undefined) { this.#recording.withholdInspectionSocket(); return; }
      const frame = params.response;
      if (frame?.opcode !== 1 && frame?.opcode !== 2) return;
      const direction = method === 'Network.webSocketFrameSent' ? 'out' : 'in';
      this.#recording.appendSocketFrame(previous, direction, frame.opcode, frame.payloadData);
    } else return;
    this.#recording.updateRequest(previous);
  }

  #respond(entry, response) {
    Object.assign(entry, {
      s: response.status, statusText: clip(response.statusText, 100), mt: response.mimeType,
      ...(inspectionRegistration.enabled ? { inspectionResponseHeaders: inspectHeaders(response.headers, { status: response.status }),
        inspectionCharset: response.charset } : {}),
      resHeaders: redactHeaders(response.headers),
      correlation: this.#recording.mergeCorrelation(entry.correlation, 'response', response.headers),
      c: response.fromDiskCache ? 'disk' : response.fromServiceWorker ? 'sw' : response.fromPrefetchCache ? 'prefetch' : entry.c,
      proto: response.protocol, ip: response.remoteIPAddress,
      exportTimings: cdpTimings(response.timing),
      exportHeadersEnd: response.timing?.receiveHeadersEnd >= 0 && response.timing?.requestTime >= 0
        ? response.timing.requestTime + response.timing.receiveHeadersEnd / 1000 : undefined,
    });
  }
}
