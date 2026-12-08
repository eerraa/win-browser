import { inspectionRegistration } from '../../shared/inspection-policy.mjs';
import { redactBody } from '../common/redact.mjs';
import { base64Entity, ENTITY_LIMIT, inspectEntity } from './inspection-entity.mjs';
import { entitySource, retainSource, sourceOf } from './inspection-source.mjs';
import { DEVTOOLS_LIMITS as L, compact } from './limits.mjs';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const inspections = new WeakMap();
const binaryCodecs = new Set(['messagepack', 'protobuf']);

function textMessage(raw, byteString) {
  if (!byteString) return { text: raw, size: Buffer.byteLength(raw) };
  for (let index = 0; index < raw.length; index++) {
    if (raw.charCodeAt(index) > 255) return { status: 'bytes-unavailable' };
  }
  try { return { text: utf8.decode(Buffer.from(raw, 'latin1')), size: raw.length }; }
  catch { return { status: 'bytes-unavailable' }; }
}

function message(opcode, raw, byteString) {
  if ((opcode !== 1 && opcode !== 2) || typeof raw !== 'string') return { status: 'bytes-unavailable' };
  if (opcode === 1) return raw.length <= ENTITY_LIMIT ? textMessage(raw, byteString) : { status: 'over-limit' };
  const result = base64Entity(raw, ENTITY_LIMIT);
  return result.bytes ? { bytes: result.bytes, size: result.bytes.length }
    : { status: result.status === 'over-limit' ? result.status : 'bytes-unavailable' };
}

function binaryProjection(bytes, codec) {
  const result = inspectEntity({ bytes, codec }, L.wsFrameChars);
  if (codec === 'protobuf' && result.status === 'complete') {
    return { ...result, value: { fieldLengths: result.value.map(field => field.length) } };
  }
  return result;
}

function inspectMessage(input, opcode) {
  if (input.status) return { body: { status: input.status } };
  if (opcode === 2) {
    const body = { status: 'opaque' };
    const formats = new Map();
    if (!inspectionRegistration.fields.length) {
      for (const codec of binaryCodecs) formats.set(codec, binaryProjection(input.bytes, codec));
    }
    return { body: retainSource(body, entitySource(input, ENTITY_LIMIT, body, 'websocket-message-bytes')), formats };
  }
  const { text } = input;
  const codec = text.endsWith('\x1e') ? 'signalr' : /^(?:4)?[23](?:\/|\d|\[)/.test(text) ? 'socketio' : undefined;
  const body = inspectEntity({ text, type: 'text/plain', codec }, L.wsFrameChars);
  return { body: retainSource(body, entitySource(input, ENTITY_LIMIT, body, 'websocket-decoded-text')) };
}

export class SocketFrames {
  #started = 0;
  #events = 0;
  #units = 0;

  #accept(raw) {
    const now = performance.now();
    if (now >= this.#started + 1000) {
      this.#started = now;
      this.#events = 0;
      this.#units = 0;
    }
    const cost = typeof raw === 'string' ? Math.min(raw.length, Math.ceil(ENTITY_LIMIT / 3) * 4) : 0;
    if (this.#events >= 256 || this.#units + cost > 2 * 1024 * 1024) return false;
    this.#events++;
    this.#units += cost;
    return true;
  }

  append(entry, direction, opcode, raw, byteString = false) {
    const socket = entry.ws;
    const input = this.#accept(raw) ? message(opcode, raw, byteString) : { status: 'rate-limited' };
    const frame = compact({ dir: direction, op: opcode, sz: input.size, data: input.text === undefined
      ? opcode === 2 && input.size !== undefined ? `[binary ${input.size} bytes]` : undefined
      : redactBody(input.text, L.wsFrameChars) });
    const count = direction === 'out' ? 'sent' : 'recv';
    const total = count + 'Bytes';
    socket[count]++;
    socket[total] = input.size === undefined || socket[total] === undefined ? undefined : socket[total] + input.size;
    entry.sz = socket.sentBytes === undefined || socket.recvBytes === undefined ? undefined : socket.sentBytes + socket.recvBytes;
    if (inspectionRegistration.enabled) {
      let latest = inspections.get(socket);
      if (!latest) { latest = {}; inspections.set(socket, latest); }
      latest[direction] = { opcode, size: input.size, ...inspectMessage(input, opcode) };
    }
    socket.frames.push(frame);
    if (socket.frames.length <= L.wsFrames) return false;
    socket.frames.shift();
    socket.dropped++;
    return true;
  }
}

export function inspectSocketMessage(socket, side, codec) {
  const latest = inspections.get(socket)?.[side === 'request' ? 'out' : 'in'];
  if (!latest) return { body: { status: 'unavailable' } };
  let body = latest.body;
  if (codec && latest.opcode === 2 && latest.formats) {
    body = !binaryCodecs.has(codec) ? { status: 'unsupported-codec' }
      : latest.formats.get(codec) ?? { status: 'masked' };
  } else if (codec && latest.opcode === 1 && body.text !== undefined) {
    body = inspectEntity({ text: body.text, codec }, L.wsFrameChars);
  }
  return { body, source: sourceOf(latest.body), message: compact({
    scope: 'latest-retained-frame', opcode: latest.opcode, bytes: latest.size, dropped: socket.dropped,
  }) };
}
