import { once } from 'node:events';
import { reverseHttpServer } from './reverse-http.mjs';

async function run() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || !args.every(value => /^(?:0|[1-9]\d{0,4})$/.test(value) && Number(value) <= 65535)
    || args[1] === '0' || args[0] === args[1]) {
    throw new Error('Usage: bridge --reverse-http <listen-port or 0> <local-upstream-port>');
  }
  const [listenPort, upstreamPort] = args.map(Number);
  const server = reverseHttpServer(upstreamPort, row => {
    process.stdout.write(JSON.stringify(row) + '\n');
  }, () => !process.stdout.writableNeedDrain);
  function close() {
    server.close();
    server.closeAllConnections();
    process.stdin.pause();
  }
  server.listen(listenPort, '127.0.0.1');
  await once(server, 'listening');
  if (server.address().port === upstreamPort) {
    close();
    throw new Error('Listener and upstream ports must differ');
  }
  process.stdout.on('error', close);
  process.stdin.once('end', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  process.stdin.resume();
  process.stdout.write(JSON.stringify({ listening: 'http://127.0.0.1:' + server.address().port, upstreamPort }) + '\n');
}

run().catch(() => {
  process.stderr.write('Could not start HTTP capture. Use --reverse-http <listen-port or 0> <local-upstream-port> with distinct available ports.\n');
  process.exitCode = 1;
});
