import { createHash } from 'node:crypto';
import { constants, deflateRawSync } from 'node:zlib';

export function attachWebSocketEcho(server, prefix = 'echo:', { compressRoute } = {}) {
  const sockets = new Map();
  function sendFrame(socket, opcode, payload, fin = true, compressed = false) {
    const first = (fin ? 128 : 0) | (compressed ? 64 : 0) | opcode;
    let header;
    if (payload.length < 126) header = Buffer.from([first, payload.length]);
    else if (payload.length <= 65535) {
      header = Buffer.from([first, 126, 0, 0]);
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.from([first, 127, 0, 0, 0, 0, 0, 0, 0, 0]);
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    if (!socket.destroyed) socket.write(Buffer.concat([header, payload]));
  }
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    const compressed = req.url === compressRoute && req.headers['sec-websocket-extensions']?.includes('permessage-deflate');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n`
      + (compressed ? 'Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover\r\n' : '')
      + '\r\n',
    );
    sockets.set(socket, { url: req.url, compressed });
    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const maskLen = masked ? 4 : 0;
        if (buf.length < off + maskLen + len) return;
        const mask = masked ? buf.subarray(off, off + 4) : null;
        const data = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
        buf = buf.subarray(off + maskLen + len);
        if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
        if (opcode === 8) { socket.end(); return; }
        if (opcode === 1) sendFrame(socket, 1, Buffer.from(prefix + data.toString('utf8')));
        if (opcode === 2) sendFrame(socket, 2, data);
      }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });
  return {
    sendBinary(route, bytes, { splitAt, compress = false } = {}) {
      let sent = 0;
      for (const [socket, connection] of sockets) {
        if (connection.url !== route || socket.destroyed || (compress && !connection.compressed)) continue;
        if (compress) {
          const compressed = deflateRawSync(bytes, { finishFlush: constants.Z_SYNC_FLUSH });
          sendFrame(socket, 2, compressed.subarray(0, -4), true, true);
        } else if (splitAt === undefined) sendFrame(socket, 2, bytes);
        else {
          sendFrame(socket, 2, bytes.subarray(0, splitAt), false);
          sendFrame(socket, 9, Buffer.from([1]));
          setTimeout(() => sendFrame(socket, 0, bytes.subarray(splitAt)), 15);
        }
        sent++;
      }
      return sent;
    },
    closeAll() { for (const socket of sockets.keys()) socket.destroy(); sockets.clear(); },
  };
}
