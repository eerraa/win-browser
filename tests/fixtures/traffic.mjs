import http from 'node:http';
import { once } from 'node:events';

export async function trafficFixture() {
  let received = 0, lastRead;
  let allowHead = false;
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/payload' || req.url === '/other-payload') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(Buffer.alloc(128 * 1024, 65));
      return;
    }
    if (req.url === '/sample') {
      received++;
      lastRead = { method: req.method, accept: req.headers.accept, hasCookie: Object.hasOwn(req.headers, 'cookie') };
      if (allowHead) res.setHeader('Allow', 'GET, HEAD');
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-WB-Fixture-Data': 'replayable' }).end('original sample');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(
      '<button onclick="fetch(\'/sample\').then(r=>r.text()).then(t=>document.querySelector(\'p\').textContent=t).catch(()=>document.querySelector(\'p\').textContent=\'cancelled\')">Read sample</button><p>ready</p>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { origin, endpoint: new URL('/sample', origin), get received() { return received; }, get lastRead() { return lastRead; },
    enableHead() { allowHead = true; },
    close: () => new Promise(resolve => server.close(resolve)) };
}
