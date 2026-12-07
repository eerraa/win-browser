import http from 'node:http';
import { once } from 'node:events';

export async function trafficFixture() {
  let received = 0, deliveries = 0, lastRead;
  let lastLanguage, sendUnrelatedCookie = false;
  let allowHead = false;
  let responseBreakStatus, editable = false, fixedLength = false;
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/sample/check' && req.method === 'GET') {
      const sampleCookie = req.headers.cookie === 'wb_fixture_sample=alternate' ? 'alternate'
        : req.headers.cookie === 'wb_fixture_sample=baseline' ? 'baseline' : 'absent';
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end(sampleCookie);
      return;
    }
    if (req.url === '/sample-delivered' && req.method === 'POST') {
      deliveries++;
      res.writeHead(204).end();
      return;
    }
    if (req.url === '/payload' || req.url === '/other-payload') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(Buffer.alloc(128 * 1024, 65));
      return;
    }
    if (req.url === '/sample') {
      received++;
      lastLanguage = req.headers['accept-language'];
      lastRead = { method: req.method, accept: req.headers.accept, hasCookie: Object.hasOwn(req.headers, 'cookie') };
      if (editable) {
        res.setHeader('X-WB-Fixture-Edit', 'data-v1');
        res.setHeader('X-WB-Fixture-Label', 'original');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Set-Cookie', sendUnrelatedCookie ? 'wb_other=canary; Path=/sample; HttpOnly'
          : 'wb_fixture_sample=baseline; Path=/sample; SameSite=Strict; HttpOnly');
        if (fixedLength) res.setHeader('Content-Length', String(Buffer.byteLength('original sample')));
        else res.setHeader('Transfer-Encoding', 'chunked');
      }
      if (allowHead) res.setHeader('Allow', 'GET, HEAD');
      if (responseBreakStatus) res.setHeader('X-WB-Fixture-Break', 'response');
      res.writeHead(responseBreakStatus ?? 200, { 'Content-Type': 'text/plain', 'X-WB-Fixture-Data': 'replayable' }).end('original sample');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(
      `<button onclick="readSample()">Read sample</button><p>ready</p><script>
      async function readSample() {
        const output = document.querySelector('p');
        output.textContent = 'waiting for headers';
        try {
          const response = await fetch('/sample');
          output.textContent = 'reading body';
          const body = await response.text();
          if (response.headers.has('X-WB-Fixture-Edit')) {
            const cookie = await (await fetch('/sample/check')).text();
            output.textContent = [response.status, response.headers.get('X-WB-Fixture-Label'), body, cookie].join(' / ');
          } else output.textContent = body;
          if (response.headers.get('X-WB-Fixture-Break') === 'response') navigator.sendBeacon('/sample-delivered');
        } catch { output.textContent = 'cancelled'; }
      }
      </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { origin, endpoint: new URL('/sample', origin), get received() { return received; }, get deliveries() { return deliveries; },
    get lastLanguage() { return lastLanguage; },
    get lastRead() { return lastRead; },
    useUnrelatedCookie(enabled) { sendUnrelatedCookie = enabled; },
    enableHead() { allowHead = true; },
    enableEdit(fixed = false) { editable = true; fixedLength = fixed; },
    enableResponseBreak(status = 200) { responseBreakStatus = status; },
    close: () => new Promise(resolve => server.close(resolve)) };
}
