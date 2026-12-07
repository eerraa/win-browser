import { once } from 'node:events';
import path from 'node:path';
import { reportServer } from './report-service.mjs';

async function run() {
  const [port] = process.argv.slice(2);
  const root = process.env.WB_DATA_DIR;
  if (!root || !path.isAbsolute(root) || !/^(?:0|[1-9]\d{0,4})$/.test(port) || Number(port) > 65535) {
    throw new Error('Invalid arguments');
  }
  const server = reportServer(root);
  server.listen(Number(port), '127.0.0.1');
  await once(server, 'listening');
  const close = () => { server.close(); server.closeAllConnections(); process.stdin.pause(); };
  process.stdin.once('end', close);
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
  process.stdout.on('error', close);
  process.stdin.resume();
  process.stdout.write(JSON.stringify({ listening: 'http://127.0.0.1:' + server.address().port }) + '\n');
}

run().catch(() => {
  process.stderr.write('Set WB_DATA_DIR and run --serve-reports <loopback-port or 0>.\n');
  process.exitCode = 1;
});
