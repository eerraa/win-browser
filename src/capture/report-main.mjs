import { once } from 'node:events';
import { isIP } from 'node:net';
import path from 'node:path';
import { reportServer } from './report-service.mjs';
import { readTlsFile } from './tls-options.mjs';

async function reportOptions(args) {
  if (args.length === 1 && /^(?:0|[1-9]\d{0,4})$/.test(args[0]) && Number(args[0]) <= 65535) {
    return { bind: '127.0.0.1', port: Number(args[0]), origin: new URL('http://127.0.0.1') };
  }
  const [mode, bind, publicOrigin, certFile, keyFile, lifetime] = args;
  const origin = URL.parse(publicOrigin);
  if (mode !== '--serve-reports-https' || (args.length !== 5 && args.length !== 6)
    || (args.length === 6 && lifetime !== '--standalone') || !isIP(bind)
    || origin?.protocol !== 'https:' || origin.href !== origin.origin + '/') throw new Error('Invalid report listener');
  const port = Number(origin.port || 443);
  const [cert, key] = await Promise.all([certFile, keyFile].map(readTlsFile));
  return { bind, port, origin, tls: { cert, key }, standalone: lifetime === '--standalone' };
}

async function run() {
  const root = process.env.WB_DATA_DIR;
  if (!root || !path.isAbsolute(root)) throw new Error('Invalid data root');
  const { bind, port, origin, tls, standalone } = await reportOptions(process.argv.slice(2));
  const server = reportServer(path.resolve(root), { hostname: origin.hostname, tls });
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen({ port, host: bind, ipv6Only: isIP(bind) === 6 });
  await once(server, 'listening');
  const closed = once(server, 'close');
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    server.close();
    for (const socket of sockets) socket.destroy();
    if (!standalone) process.stdin.pause();
  };
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
  process.stdout.on('error', close);
  if (!standalone) {
    process.stdin.once('end', close);
    process.stdin.resume();
  }
  origin.port = String(server.address().port);
  process.stdout.write(JSON.stringify({ listening: origin.origin }) + '\n');
  if (!standalone && process.stdin.readableEnded) close();
  await closed;
}

run().catch(() => {
  process.stderr.write('Set WB_DATA_DIR and run --serve-reports <loopback-port or 0>,\n'
    + 'or --serve-reports-https <bind-ip> <https-origin> <cert.pem> <key.pem> [--standalone].\n');
  process.exitCode = 1;
});
