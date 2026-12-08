import { redactBody, redactText } from '../common/redact.mjs';
import { inspectionRegistration } from '../../shared/inspection-policy.mjs';

const invalid = () => { throw new Error('invalid-message'); };
const limited = () => { throw new Error('over-limit'); };
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function reader(bytes) {
  let offset = 0, nodes = 0;
  return {
    get remaining() { return bytes.length - offset; },
    node(depth = 0) { if (++nodes > 128 || depth > 16) limited(); },
    take(count) {
      if (!Number.isSafeInteger(count) || count < 0 || count > bytes.length - offset) invalid();
      const part = bytes.subarray(offset, offset + count);
      offset += count;
      return part;
    },
    uint(count) { return this.take(count).readUIntBE(0, count); },
    varint() {
      let value = 0n;
      for (let i = 0; i < 10; i++) {
        const byte = this.uint(1);
        if (i === 9 && byte > 1) invalid();
        value |= BigInt(byte & 127) << BigInt(i * 7);
        if (!(byte & 128)) return value;
      }
      invalid();
    },
  };
}

function protobuf(bytes) {
  const input = reader(bytes), fields = [];
  while (input.remaining) {
    input.node();
    const tag = Number(input.varint());
    if (!Number.isSafeInteger(tag) || tag < 8 || tag > 0xffffffff) invalid();
    const wire = tag % 8, number = Math.floor(tag / 8);
    let length;
    if (wire === 0) {
      const start = input.remaining;
      input.varint();
      length = start - input.remaining;
    } else {
      length = wire === 2 ? Number(input.varint()) : wire === 1 ? 8 : wire === 5 ? 4 : invalid();
      input.take(length);
    }
    fields.push({ number, wire, length });
  }
  return fields;
}

function grpc(bytes) {
  const input = reader(bytes), messages = [];
  while (input.remaining) {
    if (messages.length >= 64) limited();
    const flag = input.uint(1), length = input.uint(4);
    if (flag > 1) invalid();
    const data = input.take(length);
    messages.push(flag ? { length, status: 'compressed' } : { length, fields: protobuf(data) });
  }
  return messages;
}

function messagePack(bytes) {
  const input = reader(bytes);
  const read = depth => {
    input.node(depth);
    const tag = input.uint(1);
    const series = (type, count) => {
      if (count > 64) limited();
      const items = [];
      for (let i = 0; i < count; i++) items.push(type === 'map' ? [read(depth + 1), read(depth + 1)] : read(depth + 1));
      return { type, items };
    };
    const leaf = (type, length) => {
      const data = input.take(length);
      if (type === 'string') utf8.decode(data);
      return { type, length };
    };
    if (tag < 0x80 || tag >= 0xe0) return { type: 'integer' };
    if (tag < 0x90) return series('map', tag - 0x80);
    if (tag < 0xa0) return series('array', tag - 0x90);
    if (tag < 0xc0) return leaf('string', tag - 0xa0);
    if (tag === 0xc0) return { type: 'null' };
    if (tag === 0xc2 || tag === 0xc3) return { type: 'boolean' };
    if (tag >= 0xc4 && tag <= 0xc9) {
      const length = input.uint(2 ** ((tag - 0xc4) % 3));
      if (tag >= 0xc7) input.take(1);
      return leaf(tag < 0xc7 ? 'binary' : 'extension', length);
    }
    if (tag === 0xca || tag === 0xcb) return leaf('float', tag === 0xca ? 4 : 8);
    if (tag >= 0xcc && tag <= 0xd3) return leaf('integer', 2 ** ((tag - 0xcc) % 4));
    if (tag >= 0xd4 && tag <= 0xd8) { input.take(1); return leaf('extension', 2 ** (tag - 0xd4)); }
    if (tag >= 0xd9 && tag <= 0xdb) return leaf('string', input.uint(2 ** (tag - 0xd9)));
    if (tag >= 0xdc) return series(tag < 0xde ? 'array' : 'map', input.uint(tag % 2 === 0 ? 2 : 4));
    invalid();
  };
  const result = read(0);
  if (input.remaining) invalid();
  return result;
}

function structured(text) {
  JSON.parse(text);
  return JSON.parse(redactBody(text, 32768));
}

function eventStream(text) {
  const events = [];
  let data = [], type = 'message';
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    if (!line) {
      if (data.length) {
        if (events.length >= 64) limited();
        const value = data.join('\n');
        const payload = /^[\s]*[[{]/.test(value) ? structured(value) : redactBody(value, 16384);
        events.push({ type, data: payload });
      }
      data = []; type = 'message';
      continue;
    }
    const split = line.indexOf(':'), key = split < 0 ? line : line.slice(0, split);
    const value = split < 0 ? '' : line.slice(split + 1).replace(/^ /, '');
    if (key === 'data') data.push(value);
    if (key === 'event') type = inspectionRegistration.fields.length ? '[redacted]' : redactText(value);
  }
  if (data.length) invalid();
  return events;
}

function jwt(text) {
  const parts = text.trim().split('.');
  if (parts.length !== 3 || !parts.every(part => /^[\w-]*$/.test(part))) invalid();
  const object = part => {
    const bytes = Buffer.from(part, 'base64url');
    if (bytes.toString('base64url') !== part) invalid();
    const value = JSON.parse(utf8.decode(bytes));
    if (!value || Array.isArray(value) || typeof value !== 'object') invalid();
    return value;
  };
  const head = object(parts[0]), claims = object(parts[1]);
  return { algorithm: inspectionRegistration.masks('alg') ? '[redacted]' :
    typeof head.alg === 'string' && /^(?:none|EdDSA|[HERP]S(?:256|384|512))$/.test(head.alg) ? head.alg : 'other',
    claims: Object.keys(claims).length, verified: false };
}

export function decodeMessage(codec, bytes, text) {
  try {
    let value;
    if (['grpc', 'protobuf', 'messagepack'].includes(codec)) {
      if (!bytes) return { status: 'bytes-unavailable' };
      value = codec === 'grpc' ? grpc(bytes) : codec === 'protobuf' ? protobuf(bytes) : messagePack(bytes);
    } else {
      text ??= utf8.decode(bytes);
      if (codec === 'jwt') value = jwt(text);
      else if (codec === 'sse') value = eventStream(text);
      else if (codec === 'socketio') {
        const packet = /^(?:4)?([2-3])(?:\/[^,\r\n]{0,128},)?\d{0,16}(\[[\s\S]*\])$/.exec(text);
        if (!packet) invalid();
        value = { type: packet[1] === '2' ? 'event' : 'ack', data: structured(packet[2]) };
      } else if (codec === 'signalr') {
        if (!text.endsWith('\x1e')) invalid();
        const messages = text.slice(0, -1).split('\x1e');
        if (messages.length > 64) limited();
        value = messages.map(message => {
          const item = structured(message);
          if (!item || Array.isArray(item) || typeof item !== 'object') invalid();
          return item;
        });
      } else return { status: 'unsupported-codec' };
    }
    if (Buffer.byteLength(JSON.stringify(value)) > 16384) limited();
    return { status: 'complete', value };
  } catch (error) {
    return { status: error.message === 'over-limit' ? 'over-limit' : 'invalid-message' };
  }
}
