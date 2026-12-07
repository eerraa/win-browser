import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { CaptureHar } from './capture-har.mjs';
import { publishNewFile } from './new-file.mjs';
import { once } from 'node:events';
import { reverseHttpServer } from './reverse-http.mjs';
import { readOperatorFile } from '../browser/common/operator-files.mjs';

async function tlsFile(filename) {
  if (!path.isAbsolute(filename)) throw new Error('TLS material requires an absolute local path');
  const { input } = await readOperatorFile(path.dirname(filename), path.basename(filename), 65536);
  if (!input?.length) throw new Error('TLS file unavailable');
  return input;
}

async function run() {
  const secure = process.argv[2] === '--reverse-https';
  const args = process.argv.slice(secure ? 3 : 2);
  const required = secure ? 5 : 2;
  if (args.length < required || args.length > required + 1 || !args.slice(0, 2).every(value => /^(?:0|[1-9]\d{0,4})$/.test(value) && Number(value) <= 65535)
    || args[1] === '0' || args[0] === args[1]) {
    throw new Error('Usage: bridge --reverse-http <listen-port or 0> <local-upstream-port>');
  }
  const [listenPort, upstreamPort] = args.slice(0, 2).map(Number);
  const output = args[required] && path.resolve(args[required]);
  if (args.length > required && (!output || path.extname(output).toLowerCase() !== '.har')) throw new Error('Invalid HAR output');
  if (output && await lstat(output).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; })) {
    throw new Error('HAR destination already exists');
  }
  let tls;
  if (secure) {
    const [cert, key, ca] = await Promise.all(args.slice(2, 5).map(tlsFile));
    tls = { cert, key, ca };
  }
  const scheme = secure ? 'https' : 'http';
  const archive = output ? new CaptureHar(upstreamPort, scheme) : null;
  let closing = false;
  const sockets = new Set();
  const server = reverseHttpServer(upstreamPort, (row, meta) => {
    if (!closing) archive?.record(row, meta);
    process.stdout.write(JSON.stringify(row) + '\n');
  }, () => !process.stdout.writableNeedDrain, tls);
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  function close() {
    if (closing) return;
    closing = true;
    server.close();
    for (const socket of sockets) socket.destroy();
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
  process.stdout.write(JSON.stringify({ listening: scheme + '://127.0.0.1:' + server.address().port, upstreamPort }) + '\n');
  await closed;
  if (archive) await publishNewFile(output, archive.serialize());
}

run().catch(() => {
  process.stderr.write('Capture or HAR publication failed. Use --reverse-http <listen-port or 0> <local-upstream-port> [new.har]\n'
    + 'or --reverse-https <listen-port or 0> <local-upstream-port> <listener-cert.pem> <listener-key.pem> <upstream-ca.pem> [new.har].\n');
  process.exitCode = 1;
});
