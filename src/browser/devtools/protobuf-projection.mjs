import { gunzipSync } from 'node:zlib';
import { fromBinary, ScalarType as S } from '@bufbuild/protobuf';
import { reflect } from '@bufbuild/protobuf/reflect';
import { BinaryReader } from '@bufbuild/protobuf/wire';
import { redactText, sensitiveField } from '../common/redact.mjs';

const DEPTH = 16;
const ITEMS = 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const invalid = () => { throw new Error('invalid-message'); };
const limited = () => { throw new Error('over-limit'); };

function scalarWire(type) {
  if (type === S.STRING || type === S.BYTES) return 2;
  if ([S.DOUBLE, S.FIXED64, S.SFIXED64].includes(type)) return 1;
  if ([S.FLOAT, S.FIXED32, S.SFIXED32].includes(type)) return 5;
  return 0;
}

function varintSize(input, max, last) {
  const start = input.pos;
  for (let i = 0; i < max; i++) {
    const byte = input.buf[start + i];
    if (byte === undefined || (i === max - 1 && byte > last)) invalid();
    if (byte < 128) return i + 1;
  }
  invalid();
}

function lengthDelimited(input) {
  varintSize(input, 5, 15);
  return input.bytes();
}

function skipValue(input, wire) {
  if (wire === 0) input.pos += varintSize(input, 10, 1);
  else if (wire === 2) lengthDelimited(input);
  else input.skip(wire);
}

function validateFields(input, type, budget, depth = 1, endGroup) {
  if (depth > DEPTH) limited();
  while (input.pos < input.len) {
    if (--budget.items < 0) limited();
    varintSize(input, 5, 15);
    const [number, wire] = input.tag();
    if (wire === 4) {
      if (number !== endGroup) invalid();
      return;
    }

    let field = type?.fields?.find(item => item.number === number);
    if (type?.fieldKind === 'map') {
      if (number === 1) field = { fieldKind: 'scalar', scalar: type.mapKey };
      else if (number === 2) field = { fieldKind: type.mapKind, scalar: type.scalar, message: type.message };
    }
    if (!field) {
      if (wire === 3) validateFields(input, undefined, budget, depth + 1, number);
      else skipValue(input, wire);
      continue;
    }
    const kind = field.listKind ?? field.fieldKind;
    if (kind === 'message' || kind === 'map') {
      if (field.delimitedEncoding) {
        if (wire !== 3) invalid();
        validateFields(input, field.message, budget, depth + 1, number);
      } else {
        if (wire !== 2) invalid();
        validateFields(new BinaryReader(lengthDelimited(input)), kind === 'map' ? field : field.message, budget, depth + 1);
      }
      continue;
    }
    const expected = kind === 'enum' ? 0 : scalarWire(field.scalar);
    if (wire === 2 && expected !== 2 && field.fieldKind === 'list') {
      const packed = new BinaryReader(lengthDelimited(input));
      while (packed.pos < packed.len) {
        if (--budget.items < 0) limited();
        skipValue(packed, expected);
      }
    } else if (wire !== expected) invalid();
    else if (field.scalar === S.STRING) utf8.decode(lengthDelimited(input));
    else skipValue(input, wire);
  }
  if (endGroup !== undefined) invalid();
}

function scalarValue(value) {
  if (value instanceof Uint8Array) return { type: 'bytes' };
  if (typeof value === 'bigint' || typeof value === 'number' && !Number.isFinite(value)) return String(value);
  return typeof value === 'string' ? redactText(value) : value;
}

function visibleMessage(message) {
  const result = Object.create(null);
  for (const field of message.desc.fields) {
    if (!message.isSet(field)) continue;
    const masked = [field.name, field.jsonName, field.localName].some(sensitiveField);
    const kind = field.listKind ?? field.mapKind ?? field.fieldKind;
    const display = kind === 'message' ? visibleMessage : scalarValue;
    let value;
    if (masked) value = '[redacted]';
    else if (field.fieldKind === 'list') value = Array.from(message.get(field), display);
    else if (field.fieldKind === 'map') {
      value = Array.from(message.get(field), ([key, item]) => ({
        key: scalarValue(key), value: sensitiveField(String(key)) ? '[redacted]' : display(item),
      })).sort((a, b) => String(a.key) < String(b.key) ? -1 : String(a.key) > String(b.key) ? 1 : 0);
    } else value = display(message.get(field));
    result[field.name] = value;
  }
  return result;
}

function message(type, bytes, budget) {
  validateFields(new BinaryReader(bytes), type, budget);
  return visibleMessage(reflect(type, fromBinary(type, bytes, { recursionLimit: DEPTH, readUnknownFields: false })));
}

function grpc(type, bytes, encoding, limit, budget) {
  const messages = [];
  let available = limit;
  for (let offset = 0; offset < bytes.length;) {
    if (messages.length >= 64) limited();
    if (offset + 5 > bytes.length || bytes[offset] > 1) invalid();
    const compressed = bytes[offset] === 1;
    const length = bytes.readUInt32BE(offset + 1);
    offset += 5;
    if (length > bytes.length - offset) invalid();
    let part = bytes.subarray(offset, offset + length);
    offset += length;
    if (compressed) {
      if (encoding?.trim().toLowerCase() !== 'gzip') throw new Error('unsupported-compression');
      if (!available) limited();
      part = gunzipSync(part, { maxOutputLength: available });
    }
    available -= part.length;
    if (available < 0) limited();
    messages.push(message(type, part, budget));
  }
  return messages;
}

export function projectProtobuf(schema, bytes, encoding, limit) {
  const { codec, type, descriptor } = schema;
  const description = { descriptor, message: type.typeName };
  if (!bytes) return { status: 'bytes-unavailable', schema: description };
  try {
    const budget = { items: ITEMS };
    const value = codec === 'grpc' ? grpc(type, bytes, encoding, limit, budget) : message(type, bytes, budget);
    if (Buffer.byteLength(JSON.stringify(value)) > 16384) limited();
    return { status: 'complete', schema: description, value };
  } catch (error) {
    const status = error.code === 'ERR_BUFFER_TOO_LARGE' || error.message === 'over-limit' ? 'over-limit'
      : error.message === 'unsupported-compression' ? 'unsupported-compression' : 'invalid-message';
    return { status, schema: description };
  }
}
