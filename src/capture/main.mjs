import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { CaptureHar } from './capture-har.mjs';
import { publishNewFile } from './new-file.mjs';
import { once } from 'node:events';
import { reverseHttpServer } from './reverse-http.mjs';

async function run() {
  const args = process.argv.slice(2);
  if (args.length < 2 || args.length > 3 || !args.slice(0, 2).every(value => /^(?:0|[1-9]\d{0,4})$/.test(value) && Number(value) <= 65535)
    || args[1] === '0' || args[0] === args[1]) {
    throw new Error('Usage: bridge --reverse-http <listen-port or 0> <local-upstream-port>');
  }
  const [listenPort, upstreamPort] = args.slice(0, 2).map(Number);
  const output = args[2] && path.resolve(args[2]);
  if (args.length === 3 && (!output || path.extname(output).toLowerCase() !== '.har')) throw new Error('Invalid HAR output');
  if (output && await lstat(output).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; })) {
    throw new Error('HAR destination already exists');
  }
  const archive = output ? new CaptureHar(upstreamPort) : null;
  let closing = false;
  const server = reverseHttpServer(upstreamPort, (row, meta) => {
    if (!closing) archive?.record(row, meta);
    process.stdout.write(JSON.stringify(row) + '\n');
  }, () => !process.stdout.writableNeedDrain);
  function close() {
    if (closing) return;
    closing = true;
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
  const closed = once(server, 'close');
  process.stdout.on('error', close);
  process.stdin.once('end', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  process.stdin.resume();
  process.stdout.write(JSON.stringify({ listening: 'http://127.0.0.1:' + server.address().port, upstreamPort }) + '\n');
  await closed;
  if (archive) await publishNewFile(output, archive.serialize());
}

run().catch(() => {
  process.stderr.write('HTTP capture or HAR publication failed. Use --reverse-http <listen-port or 0> <local-upstream-port> [new.har] with distinct available ports and a new output file.\n');
  process.exitCode = 1;
});
