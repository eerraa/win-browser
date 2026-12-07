import http from 'node:http';
import https from 'node:https';

const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

function endToEnd(headers) {
  const omit = new Set(hopHeaders);
  for (const name of (headers.connection ?? []).join(',').split(',')) omit.add(name.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !omit.has(name)));
}

export function reverseHttpServer(upstreamPort, record, canRecord = () => true, tls) {
  const scheme = tls ? 'https' : 'http';
  const transport = tls ? https : http;
  function forward(request, response) {
    const listenPort = server.address().port;
    const listener = '127.0.0.1:' + listenPort;
    const destination = '127.0.0.1:' + upstreamPort;
    const host = request.headers.host;
    let target = request.url;
    if (host !== listener && !(listenPort === (tls ? 443 : 80) && host === '127.0.0.1')) {
      const allowed = !tls && (host === destination || (upstreamPort === 80 && host === '127.0.0.1'));
      const prefix = 'http://' + host;
      if (!allowed || !target.startsWith(prefix + '/')) target = '';
      else target = target.slice(prefix.length);
    }
    if (!methods.has(request.method) || !target.startsWith('/') || target.startsWith('//') || target.includes('#')
      || request.headers['sec-fetch-site'] === 'cross-site'
      || (request.headers.origin && request.headers.origin !== scheme + '://' + host)) {
      response.writeHead(403, { connection: 'close' }).end();
      return;
    }
    if (!canRecord()) {
      response.writeHead(503, { connection: 'close' }).end();
      return;
    }
    const start = performance.now(), wall = Date.now();
    let responseVersion = null;
    let sent = 0, received = 0, status = null;
    const upstream = transport.request({ hostname: '127.0.0.1', port: upstreamPort, method: request.method,
      ...(tls ? { ca: tls.ca, rejectUnauthorized: true, minVersion: 'TLSv1.2' } : {}),
      path: target, agent: false, headers: { ...endToEnd(request.headersDistinct), host: destination } });
    function failed() {
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) response.destroy();
      else response.writeHead(502, { connection: 'close' }).end();
    }
    upstream.on('error', failed);
    upstream.setTimeout(30000, () => upstream.destroy(new Error('Upstream idle')));
    request.on('error', () => upstream.destroy());
    response.on('close', () => {
      upstream.destroy();
      record({ method: request.method, status, complete: request.complete && response.writableFinished && status !== null,
        requestBodyBytes: sent, responseBodyBytes: received, elapsedMs: Math.round(performance.now() - start) }, { target, wall, requestVersion: request.httpVersion, responseVersion });
    });
    upstream.on('response', reply => {
      status = reply.statusCode;
      responseVersion = reply.httpVersion;
      response.writeHead(status, endToEnd(reply.headersDistinct));
      reply.on('error', failed);
      reply.on('data', bytes => { received += bytes.length; });
      reply.pipe(response);
    });
    request.on('data', bytes => { sent += bytes.length; });
    request.pipe(upstream);
  }
  const server = tls ? https.createServer({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' }, forward)
    : http.createServer(forward);
  server.maxConnections = 64;
  server.on('connect', (_request, socket) => socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n'));
  server.on('upgrade', (_request, socket) => socket.end('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\n\r\n'));
  return server;
}
