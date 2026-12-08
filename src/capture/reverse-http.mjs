import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { boundOrigin, portOf, REVERSE_METHODS } from './reverse-options.mjs';
import { CaptureEntities, ENTITY_CONSENT_HEADER } from './entity-archive.mjs';

const hopHeaders = ['connection', 'content-length', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
function endToEnd(headers) {
  const omit = new Set(hopHeaders);
  for (const name of (headers.connection ?? []).join(',').split(',')) omit.add(name.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !omit.has(name)));
}

function entityFrame(headers) {
  const [encoding, duplicateEncoding] = headers['transfer-encoding'] ?? [];
  const [length, duplicateLength] = headers['content-length'] ?? [];
  if (duplicateEncoding !== undefined || duplicateLength !== undefined) return null;
  if (encoding !== undefined) {
    return length === undefined && encoding.trim().toLowerCase() === 'chunked' ? { 'transfer-encoding': 'chunked' } : null;
  }
  if (length === undefined) return {};
  return /^\d+$/.test(length) ? { 'content-length': length } : null;
}

function matchesOrigin(value, expected) {
  const address = URL.parse(value);
  return address && address.origin === expected && address.href === address.origin + '/';
}

function requestTarget(request, listening, port, explicitDestination) {
  const [host, duplicate] = request.headersDistinct.host ?? [];
  const authority = host?.toLowerCase();
  if (!port || !authority || duplicate !== undefined) return {};
  if (authority === listening.host || authority === listening.hostname + ':' + port) {
    return { target: request.url, origin: listening.origin };
  }
  if (explicitDestination) {
    const destination = new URL(explicitDestination);
    const prefix = 'http://' + authority;
    if ((prefix === explicitDestination || prefix === destination.origin) && request.url.startsWith(prefix + '/')) {
      return { target: request.url.slice(prefix.length), origin: destination.origin };
    }
  }
  return {};
}

export function reverseHttpServer({ listener, upstream, local, entities }, record, canRecord = () => true) {
  const { origin } = upstream;
  const upstreamPort = portOf(origin);
  const secureUpstream = origin.protocol === 'https:';
  const transport = secureUpstream ? https : http;
  const destination = local ? '127.0.0.1:' + upstreamPort : origin.host;
  const explicitDestination = local && !listener.tls ? 'http://' + destination : null;
  const identity = origin.hostname.replace(/^\[|\]$/g, '');
  const tls = secureUpstream ? { ca: upstream.ca, rejectUnauthorized: true, minVersion: 'TLSv1.2',
    servername: isIP(identity) ? '' : identity, checkServerIdentity: (_name, cert) => checkServerIdentity(identity, cert) } : {};
  const capacity = 64;
  let active = 0;
  let listening;
  function forward(request, response) {
    const { target, origin: acceptedOrigin } = requestTarget(request, listening, server.address()?.port, explicitDestination);
    const origins = request.headersDistinct.origin ?? [];
    if (!REVERSE_METHODS.has(request.method) || !target?.startsWith('/') || target.startsWith('//') || target.includes('#')
      || (!local && target.includes('\\')) || request.headersDistinct['sec-fetch-site']?.includes('cross-site')
      || origins.length > 1 || (origins.length === 1 && !matchesOrigin(origins[0], acceptedOrigin))) {
      response.writeHead(403, { connection: 'close' }).end();
      return;
    }
    const framing = entityFrame(request.headersDistinct);
    if (!framing) {
      response.writeHead(400, { connection: 'close' }).end();
      return;
    }
    if ((!local && active >= capacity) || !canRecord()) {
      response.writeHead(503, { connection: 'close' }).end();
      return;
    }
    const start = performance.now(), wall = Date.now();
    let responseVersion = null;
    let sent = 0, received = 0, status = null;
    const headers = endToEnd(request.headersDistinct);
    if (!local) {
      for (const name of Object.keys(headers)) {
        if (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-')) delete headers[name];
      }
    }
    if (entities) delete headers[ENTITY_CONSENT_HEADER];
    let capture = entities?.has(request.method + ' ' + target.split('?', 1)[0]) ? new CaptureEntities() : undefined;
    let exchange, upstreamReply;
    function failed() {
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) response.destroy();
      else response.writeHead(502, { connection: 'close' }).end();
    }
    request.on('error', () => exchange?.destroy());
    response.on('close', () => {
      const complete = request.complete && response.writableFinished && status !== null;
      const row = { method: request.method, status, complete, requestBodyBytes: sent, responseBodyBytes: received,
        elapsedMs: Math.round(performance.now() - start) };
      try {
        record(row, { target, wall, requestVersion: request.httpVersion, responseVersion,
          ...(capture ? { capture, entitiesComplete: complete && request.readableEnded && exchange?.writableFinished
            && upstreamReply?.complete && upstreamReply.readableEnded } : {}) });
      } finally {
        capture?.clear();
        capture = undefined;
        exchange?.destroy();
      }
    });
    try {
      exchange = transport.request({ hostname: upstream.address, port: upstreamPort, method: request.method,
        ...tls, path: target, agent: false, headers: { ...headers, ...framing, host: destination } });
    } catch {
      failed();
      return;
    }
    if (entities) exchange.maxHeadersCount = 0;
    exchange.on('error', failed);
    exchange.setTimeout(30000, () => exchange.destroy(new Error('Upstream idle')));
    if (!local) {
      active++;
      let openEnds = 2;
      const retired = () => { if (--openEnds === 0) active--; };
      const deadline = setTimeout(() => exchange.destroy(new Error('Upstream connection timed out')), 10000).unref();
      const connected = () => clearTimeout(deadline);
      exchange.once('socket', socket => socket.once(secureUpstream ? 'secureConnect' : 'connect', connected));
      exchange.once('close', () => { connected(); retired(); });
      response.once('close', retired);
    }
    exchange.on('response', reply => {
      reply.on('error', failed);
      const frame = entityFrame(reply.headersDistinct);
      if (!frame) {
        reply.destroy();
        failed();
        return;
      }
      status = reply.statusCode;
      responseVersion = reply.httpVersion;
      upstreamReply = reply;
      const responseHeaders = endToEnd(reply.headersDistinct);
      capture?.accept(responseHeaders[ENTITY_CONSENT_HEADER]);
      if (entities) delete responseHeaders[ENTITY_CONSENT_HEADER];
      if (frame['content-length'] !== undefined) responseHeaders['content-length'] = frame['content-length'];
      response.writeHead(status, responseHeaders);
      reply.on('data', bytes => { received += bytes.length; capture?.response(bytes); });
      reply.pipe(response);
    });
    request.on('data', bytes => { sent += bytes.length; capture?.request(bytes); });
    request.pipe(exchange);
  }
  const server = listener.tls ? https.createServer({ ...listener.tls, minVersion: 'TLSv1.2', handshakeTimeout: 10000 }, forward)
    : http.createServer(forward);
  server.once('listening', () => { listening = boundOrigin(listener.origin, server.address().port); });
  server.maxHeadersCount = 0;
  server.maxConnections = capacity;
  if (!local) server.setTimeout(30000);
  server.on('connect', (_request, socket) => socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n'));
  server.on('upgrade', (_request, socket) => socket.end('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\n\r\n'));
  return server;
}
