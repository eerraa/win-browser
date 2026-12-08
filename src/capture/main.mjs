import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { CaptureHar } from './capture-har.mjs';
import { publishNewFile } from './new-file.mjs';
import { once } from 'node:events';
import { reverseHttpServer } from './reverse-http.mjs';
import { sealSessionBytes } from './archive.mjs';
import { readTlsFile } from './tls-options.mjs';
import { boundOrigin, isSelfRoute, loopbackReverseOptions, portOf, readReverseOptions } from './reverse-options.mjs';
import { isIP } from 'node:net';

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

async function localOptions(args, secure) {
  if (!args.slice(0, 2).every(value => /^(?:0|[1-9]\d{0,4})$/.test(value) && Number(value) <= 65535)
    || args[1] === '0' || args[0] === args[1]) {
    throw new Error('Invalid loopback ports');
  }
  const [listenPort, upstreamPort] = args.slice(0, 2).map(Number);
  let tls;
  if (secure) {
    const [cert, key, ca] = await Promise.all(args.slice(2, 5).map(readTlsFile));
    tls = { cert, key, ca };
  }
  return loopbackReverseOptions(listenPort, upstreamPort, tls);
}

async function run() {
  const configured = process.argv[2] === '--reverse-app';
  const secure = process.argv[2] === '--reverse-https';
  const args = process.argv.slice(configured || secure ? 3 : 2);
  const required = configured ? 1 : secure ? 5 : 2;
  if (args.length < required || args.length > required + 1) throw new Error('Invalid capture arguments');
  const output = args[required] && path.resolve(args[required]);
  const extension = output && path.extname(output).toLowerCase();
  if (args.length > required && !['.har', '.zip'].includes(extension)) throw new Error('Invalid capture output');
  if (output && await lstat(output).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; })) {
    throw new Error('Capture destination already exists');
  }
  const options = configured ? await readReverseOptions(args[0]) : await localOptions(args, secure);
  if (options.entities && extension !== '.zip') throw new Error('Entity capture requires encrypted ZIP output');
  if (isSelfRoute(options, portOf(options.listener.origin))) throw new Error('Capture targets its own listener');
  const password = extension === '.zip' ? await capturePassword(process.stdin) : undefined;
  try {
    await capture(options, output, password);
  } finally { password?.fill(0); }
}

async function capture(options, output, password) {
  const { listener, upstream } = options;
  const archive = output ? new CaptureHar(upstream.origin.origin, Boolean(options.entities)) : null;
  let closing = false;
  const sockets = new Set();
  const server = reverseHttpServer(options, (row, meta) => {
    if (!closing) archive?.record(row, meta);
    process.stdout.write(JSON.stringify(row) + '\n');
  }, () => !process.stdout.writableNeedDrain);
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
  server.listen({ port: portOf(listener.origin), host: listener.address, ipv6Only: isIP(listener.address) === 6 });
  await once(server, 'listening');
  if (isSelfRoute(options, server.address().port)) {
    close();
    throw new Error('Capture targets its own listener');
  }
  const closed = once(server, 'close');
  process.stdout.on('error', close);
  process.stdin.once('end', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  process.stdin.resume();
  const boundPort = server.address().port;
  const listening = options.local ? listener.origin.protocol + '//127.0.0.1:' + boundPort
    : boundOrigin(listener.origin, boundPort).origin;
  process.stdout.write(JSON.stringify({ listening, upstreamPort: portOf(upstream.origin) }) + '\n');
  if (process.stdin.readableEnded) close();
  await closed;
  if (archive) {
    const har = Buffer.from(archive.serialize());
    try {
      const bytes = password ? await sealSessionBytes(har, '.har', password) : har;
      await publishNewFile(output, bytes);
    } finally { har.fill(0); }
  }
}

run().catch(() => {
  process.stderr.write('Capture failed. Use --reverse-http <listen-port or 0> <local-upstream-port> [new.har|new.zip]\n'
    + 'or --reverse-https <listen-port or 0> <local-upstream-port> <listener-cert.pem> <listener-key.pem> <upstream-ca.pem> [new.har|new.zip].\n'
    + 'For an explicitly configured application use --reverse-app <absolute-config.json> [new.har|new.zip].\n'
    + 'Entity capture requires ZIP output. ZIP output requires one password line on piped stdin before capture.\n');
  process.exitCode = 1;
});
