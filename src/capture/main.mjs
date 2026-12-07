import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { CaptureHar } from './capture-har.mjs';
import { publishNewFile } from './new-file.mjs';
import { once } from 'node:events';
import { reverseHttpServer } from './reverse-http.mjs';
import { readOperatorFile } from '../browser/common/operator-files.mjs';
import { sealSessionBytes } from './archive.mjs';

async function tlsFile(filename) {
  if (!path.isAbsolute(filename)) throw new Error('TLS material requires an absolute local path');
  const { input } = await readOperatorFile(path.dirname(filename), path.basename(filename), 65536);
  if (!input?.length) throw new Error('TLS file unavailable');
  return input;
}

async function capturePassword(input) {
  if (input.isTTY) throw new Error('Expected a password line from a pipe');
  const secret = Buffer.alloc(1025);
  let received = 0;
  try {
    for await (const chunk of input.iterator({ destroyOnReturn: false })) {
      const newline = chunk.indexOf(10);
      const length = newline < 0 ? chunk.length : newline;
      try {
        if (received + length > secret.length || (newline >= 0 && newline !== chunk.length - 1)) {
          throw new Error('Expected one password line');
        }
        chunk.copy(secret, received, 0, length);
        received += length;
      } finally { chunk.fill(0); }
      if (newline < 0) continue;
      const end = received - Number(secret[received - 1] === 13);
      const password = secret.subarray(0, end);
      if (end < 1 || end > 1024 || password.includes(13)) throw new Error('Invalid capture password');
      return password;
    }
    throw new Error('Expected one password line before capture');
  } catch (error) {
    secret.fill(0);
    throw error;
  }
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
  const extension = output && path.extname(output).toLowerCase();
  if (args.length > required && !['.har', '.zip'].includes(extension)) throw new Error('Invalid capture output');
  if (output && await lstat(output).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; })) {
    throw new Error('Capture destination already exists');
  }
  let tls;
  if (secure) {
    const [cert, key, ca] = await Promise.all(args.slice(2, 5).map(tlsFile));
    tls = { cert, key, ca };
  }
  const password = extension === '.zip' ? await capturePassword(process.stdin) : undefined;
  try {
    await capture(listenPort, upstreamPort, output, tls, password);
  } finally { password?.fill(0); }
}

async function capture(listenPort, upstreamPort, output, tls, password) {
  const scheme = tls ? 'https' : 'http';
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
  if (process.stdin.readableEnded) close();
  await closed;
  if (archive) {
    const har = Buffer.from(archive.serialize());
    const bytes = password ? await sealSessionBytes(har, '.har', password) : har;
    await publishNewFile(output, bytes);
  }
}

run().catch(() => {
  process.stderr.write('Capture failed. Use --reverse-http <listen-port or 0> <local-upstream-port> [new.har|new.zip]\n'
    + 'or --reverse-https <listen-port or 0> <local-upstream-port> <listener-cert.pem> <listener-key.pem> <upstream-ca.pem> [new.har|new.zip].\n'
    + 'ZIP output requires one password line on piped stdin before capture.\n');
  process.exitCode = 1;
});
