import { inspectionRegistration } from '../../shared/inspection-policy.mjs';
import { redactBody, redactHeaders, redactText, sensitiveField } from '../common/redact.mjs';
import { header } from './evidence.mjs';
import { DEVTOOLS_LIMITS as L } from './limits.mjs';
import { entitySource, HEADER_NAME, headerSource, retainSource } from './inspection-source.mjs';
import { decodeMessage } from './message-codecs.mjs';
import { projectProtobuf } from './protobuf-projection.mjs';
import { responseSchema } from './inspection-schemas.mjs';

export const ENTITY_LIMIT = 16384;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const codecs = new Map([
  ['text/event-stream', 'sse'], ['application/grpc', 'grpc'], ['application/grpc+proto', 'grpc'],
  ['application/protobuf', 'protobuf'], ['application/x-protobuf', 'protobuf'], ['application/vnd.google.protobuf', 'protobuf'],
  ['application/msgpack', 'messagepack'], ['application/x-msgpack', 'messagepack'], ['application/jwt', 'jwt'],
]);

export const matchingSchema = (type, schema) => Boolean(schema && codecs.get(type) === schema.codec);

function maskedJson(text) {
  JSON.parse(text);
  const tokens = /"(?:\\[\s\S]|[^"\\])*"|[{}[\],:]|[^\s{}[\],:"]+/g;
  let token = tokens.exec(text), nodes = 0;
  const patches = [];
  const advance = () => { token = tokens.exec(text); };
  function visit(depth, hide, ancestorHidden) {
    if (++nodes > 2048 || depth > 32) throw new RangeError();
    const start = token.index, raw = token[0];
    const muted = hide || ancestorHidden;
    let end = start + raw.length;
    if (raw === '{' || raw === '[') {
      advance();
      while (token[0] !== '}' && token[0] !== ']') {
        let field = false;
        if (raw === '{') {
          field = sensitiveField(JSON.parse(token[0]));
          advance();
          advance();
        }
        visit(depth + 1, field, muted);
        if (token[0] === ',') advance();
      }
      end = token.index + 1;
    } else if (!muted && raw.startsWith('"')) {
      const value = JSON.parse(raw), safe = redactText(value);
      if (safe !== value) patches.push([start, end, JSON.stringify(safe)]);
    }
    if (hide && !ancestorHidden) patches.push([start, end, '"[redacted]"']);
    advance();
  }
  visit(0, false, false);
  let out = '', cursor = 0;
  for (const [start, end, value] of patches) { out += text.slice(cursor, start) + value; cursor = end; }
  return { text: out + text.slice(cursor), masked: patches.length };
}

export function inspectEntity({ bytes, text, type = '', codec, schema, grpcEncoding, complete = true }, limit = ENTITY_LIMIT) {
  if (!complete) return { status: 'incomplete' };
  if (!bytes && typeof text !== 'string') return { status: 'unavailable' };
  if ((bytes?.length ?? Buffer.byteLength(text)) > limit) return { status: 'over-limit' };
  type = type.toLowerCase().split(';')[0].trim();
  const observed = codecs.get(type);
  const selected = observed ?? codec;
  if (selected) {
    const decoded = matchingSchema(type, schema) ? projectProtobuf(schema, bytes, grpcEncoding, limit)
      : decodeMessage(selected, bytes, text);
    return { codec: selected, representation: 'decoded', ...decoded };
  }
  if (!/^(?:text\/|application\/(?:[\w.+-]*json|xml|x-www-form-urlencoded|javascript)$)/.test(type)) {
    return { status: 'opaque' };
  }
  try {
    text ??= utf8.decode(bytes);
    if (/^[\w-]+\.[\w-]+\.[\w-]*$/.test(text.trim())) {
      const decoded = decodeMessage('jwt', bytes, text);
      if (decoded.status === 'complete') return { codec: 'jwt', representation: 'decoded', ...decoded };
    }
    let projected;
    if (type.endsWith('json') || /^\s*[[{]/.test(text)) projected = maskedJson(text);
    else {
      const safe = redactBody(text, limit);
      projected = { text: safe, masked: Number(safe !== text) };
    }
    if (Buffer.byteLength(projected.text) > limit) return { status: 'over-limit' };
    return { status: 'complete', representation: bytes && !projected.masked ? 'entity-bytes' : 'projected-utf8', ...projected };
  } catch (error) {
    return { status: error instanceof RangeError ? 'over-limit' : 'invalid-message' };
  }
}

export function inspectHeaders(input, { sourceRows = input, ordered, basis, scope = 'browser-exposed', status, omitted: missing = 0 } = {}) {
  if (!input) return undefined;
  const rows = [], pairs = Array.isArray(input) ? input : Object.entries(input);
  let used = 0, omitted = missing, clipped = 0;
  for (const pair of pairs) {
    const [name, raw] = Array.isArray(pair) ? pair : [pair.name, pair.value];
    if (rows.length >= 64 || used >= 4096 || typeof name !== 'string' || !HEADER_NAME.test(name)) { omitted++; continue; }
    const value = redactHeaders({ [name]: raw })[name];
    if (typeof value !== 'string' || used + name.length + value.length > 4096) { omitted++; continue; }
    if (value.includes('…(+')) clipped++;
    used += name.length + value.length;
    const row = { name, value };
    if (name.toLowerCase() === 'authorization' && !inspectionRegistration.masks(name) && typeof raw === 'string' && raw.length <= 2048) {
      const bearer = /^Bearer ([\w-]+\.[\w-]+\.[\w-]*)$/i.exec(raw);
      const metadata = bearer && decodeMessage('jwt', undefined, bearer[1]);
      if (metadata?.status === 'complete') row.jwt = metadata.value;
    }
    rows.push(row);
  }
  const projection = { rows, omitted, clipped, scope, ...(status === undefined ? {} : { status }) };
  return retainSource(projection, missing ? undefined : headerSource(sourceRows, { basis, ordered }));
}

export function base64Entity(value, limit) {
  if (typeof value !== 'string') return { status: 'unavailable' };
  if (value.length > Math.ceil(limit / 3) * 4) return { status: 'over-limit' };
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > limit) return { status: 'over-limit' };
  return bytes.toString('base64') === value ? { bytes } : { status: 'unavailable' };
}

export function inspectRequest(type, encoded, text, expected, hasBody, schema, grpcEncoding) {
  if (encoded === undefined && text === undefined) {
    const empty = { status: hasBody || Number(expected) > 0 ? 'unavailable' : 'no-body' };
    return retainSource(empty, entitySource(empty, L.postData));
  }
  let entity;
  if (Array.isArray(encoded)) {
    const parts = [];
    let available = L.postData;
    for (const part of encoded) {
      const result = base64Entity(part.bytes, available);
      if (result.status) return result;
      parts.push(result.bytes);
      available -= result.bytes.length;
    }
    entity = { bytes: Buffer.concat(parts) };
  } else entity = encoded === undefined ? { text } : base64Entity(encoded, L.postData);
  if (entity.status) return entity;
  const length = entity.bytes?.length ?? Buffer.byteLength(text);
  if ((expected !== undefined && (!/^\d+$/.test(expected) || Number(expected) !== length))
    || (!entity.bytes && expected === undefined)) return { status: 'incomplete' };
  const projection = inspectEntity({ ...entity, type, schema, grpcEncoding }, L.requestBody);
  return retainSource(projection, entitySource(entity, L.postData, projection));
}

export function responseEntityLength(headers) {
  const encoding = header(headers, 'content-encoding');
  const length = header(headers, 'content-length');
  return (!encoding || /^identity$/i.test(encoding)) && /^\d+$/.test(length ?? '') ? Number(length) : undefined;
}

export async function responseEntity(driver, entry, limit, signal) {
  if (entry.modifiedBy?.edits?.split(',').includes('body') && !['declined', 'released'].includes(entry.modifiedBy.outcome)) {
    return { status: 'fixture-body-edit' };
  }
  if (entry.m === 'HEAD' || [204, 205, 304].includes(entry.s)) return { status: 'no-body' };
  if (entry.s === 206) return { status: 'partial-content' };
  let reply, data, encoded, complete, type = entry.mt;
  if (entry.source === 'juggler') {
    reply = await driver.jugglerResponseBody(entry.requestId, signal);
    data = reply.base64body; encoded = true; complete = !reply.evicted && !reply.truncated;
  } else if (entry.source === 'rdp') {
    reply = await driver.rdpResponseBody(entry.rdpActor, limit, signal);
    if (reply.base64Encoded) return { status: 'bytes-unverified' };
    data = reply.text; encoded = false; complete = reply.complete === true; type ??= reply.mimeType;
  } else {
    reply = await driver.devtoolsCommand('Network.getResponseBody', { requestId: entry.requestId }, entry.session, signal);
    data = reply.body; encoded = reply.base64Encoded; complete = !reply.truncated;
  }
  if (!complete || typeof data !== 'string') return { status: 'unavailable' };
  if (!encoded && Buffer.byteLength(data) > limit) return { status: 'over-limit' };
  const entity = encoded ? base64Entity(data, limit) : { text: data };
  if (entity.bytes) {
    const length = responseEntityLength(entry.resHeaders);
    if (length !== undefined && length !== entity.bytes.length) {
      return { status: 'incomplete' };
    }
  }
  return { ...entity, type };
}

export async function inspectResponse(driver, entry, codec, signal, compare = false) {
  const limit = compare ? L.resourceBuffer : ENTITY_LIMIT;
  const entity = await responseEntity(driver, entry, limit, signal);
  const projection = entity.status ? { status: entity.status } : inspectResponseEntity(entry, entity, codec);
  return compare ? retainSource(projection, entitySource(entity, limit, projection)) : projection;
}

export function inspectResponseEntity(entry, entity, codec) {
  return inspectEntity({ ...entity, codec, schema: responseSchema(entry), grpcEncoding: header(entry.resHeaders, 'grpc-encoding') });
}
