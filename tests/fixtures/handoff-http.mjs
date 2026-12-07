import { once } from 'node:events';
import { createServer } from 'node:http';

export async function handoffHttpFixture() {
  const gates = new Map();
  const seen = new Set();
  const server = createServer((req, res) => {
    if (req.url.startsWith('/gate-')) {
      gates.set(req.url, () => res.end());
      return;
    }
    if (req.url.startsWith('/PRIVATE-')) {
      seen.add(req.url);
      if (req.url.endsWith('first')) {
        res.writeHead(303, { location: '/PRIVATE-first-final' }).end();
        return;
      }
      res.writeHead(req.url.endsWith('final') ? 418 : 409).end();
      return;
    }
    if (req.url === '/end-observed') {
      seen.add(req.url);
      res.writeHead(204).end();
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><title>Handoff fixture</title><script>
      for (const stage of ['first','second']) fetch('/gate-' + stage)
        .then(() => fetch('/PRIVATE-' + stage, {method:'POST'}))
        .then(response => response.arrayBuffer())
        .then(() => { if (stage === 'first') return fetch('/end-observed'); });
    </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    gates, seen, url: 'http://127.0.0.1:' + server.address().port + '/',
    close() { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); },
  };
}
