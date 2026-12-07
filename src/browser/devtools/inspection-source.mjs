import { createHmac, randomBytes } from 'node:crypto';

const evidence = new WeakMap();
let key;
export const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
export const HEADER_SOURCE_LIMITS = Object.freeze({ rows: 128, bytes: 65536 });

function digest(value, encoding) {
  key ??= randomBytes(32);
  return createHmac('sha256', key).update(value, encoding).digest('hex');
}

export function retainSource(projection, source) {
  if (source) evidence.set(projection, source);
  return projection;
}

export const sourceOf = projection => evidence.get(projection);

export function entitySource(entity, limit, projection, basis) {
  if (entity.status === 'no-body') return { basis: 'no-body' };
  if (entity.complete === false || entity.status) return undefined;
  let source;
  if (Buffer.isBuffer(entity.bytes) && entity.bytes.length <= limit) {
    source = { basis: basis ?? 'entity-bytes', digest: digest(entity.bytes) };
    if (projection?.representation === 'entity-bytes' && !projection.masked && typeof projection.text === 'string'
      && Buffer.from(projection.text).equals(entity.bytes)) source.original = entity.bytes;
  } else if (typeof entity.text === 'string' && Buffer.byteLength(entity.text) <= limit) {
    source = { basis: basis ?? 'decoded-text', digest: digest(entity.text, 'utf16le') };
    if (projection?.masked === 0 && projection.text === entity.text) source.original = entity.text;
  }
  if (source && source.original === undefined) source.viewStatus = projection?.masked ? 'masked'
    : projection?.status === 'complete' ? 'structure-only' : projection?.status;
  return source;
}

export function originalView(source, hex, fallback) {
  if (!source) return { status: fallback && fallback !== 'complete' ? fallback : 'unavailable' };
  if (source.basis === 'no-body') return { status: 'no-body' };
  if (source.original === undefined) return { status: source.viewStatus ?? 'unavailable', basis: source.basis };
  if (hex && source.basis !== 'entity-bytes') return { status: 'bytes-unavailable', basis: source.basis };
  if (hex) return { status: 'complete', representation: source.basis, hex: source.original.toString('hex') };
  return { status: 'complete', representation: source.basis, text: source.original.toString() };
}

export function headerSource(input, { basis, ordered = Array.isArray(input) } = {}) {
  const list = Array.isArray(input);
  const rows = list ? input : Object.entries(input);
  if (rows.length > HEADER_SOURCE_LIMITS.rows) return undefined;
  const groups = new Map(), order = [];
  let size = 0;
  for (const row of rows) {
    const [name, value] = Array.isArray(row) ? row : [row.name, row.value];
    if (typeof name !== 'string' || typeof value !== 'string' || !HEADER_NAME.test(name)) return undefined;
    size += Buffer.byteLength(name) + Buffer.byteLength(value);
    if (size > HEADER_SOURCE_LIMITS.bytes) return undefined;
    order.push(name);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(value);
  }
  return { basis: basis ?? (list ? 'engine-header-list' : 'engine-header-object'), order: ordered ? order : undefined,
    fields: new Map([...groups].map(([name, values]) => [name, digest(JSON.stringify(values), 'utf16le')])) };
}

function compareHeaders(a, b) {
  if (!a || !b || a.basis !== b.basis) return { verdict: 'indeterminate' };
  const names = new Set([...a.fields.keys(), ...b.fields.keys()]);
  const changedNames = [...names].filter(name => a.fields.get(name) !== b.fields.get(name));
  const orderChanged = a.order && JSON.stringify(a.order) !== JSON.stringify(b.order);
  return { basis: a.basis, method: 'keyed-sha256', verdict: changedNames.length || orderChanged ? 'different' : 'equal', changedNames, orderChanged };
}

function compareBodies(a, b) {
  if (!a || !b) return { verdict: 'indeterminate' };
  if (a.basis === 'no-body' && b.basis === 'no-body') return { basis: 'no-body', verdict: 'equal' };
  if (a.basis !== b.basis) return { verdict: a.basis === 'no-body' || b.basis === 'no-body' ? 'different' : 'indeterminate', leftBasis: a.basis, rightBasis: b.basis };
  const direct = a.original !== undefined && b.original !== undefined;
  const equal = !direct ? a.digest === b.digest
    : Buffer.isBuffer(a.original) ? a.original.equals(b.original) : a.original === b.original;
  const result = { basis: a.basis, method: direct ? 'direct' : 'keyed-sha256', verdict: equal ? 'equal' : 'different' };
  if (result.verdict === 'different' && Buffer.isBuffer(a.original) && Buffer.isBuffer(b.original)) {
    let i = 0;
    while (i < a.original.length && i < b.original.length && a.original[i] === b.original[i]) i++;
    result.firstByte = i;
  }
  return result;
}

export function compareSources(left, right) {
  const headers = compareHeaders(sourceOf(left.headers), sourceOf(right.headers));
  const body = compareBodies(left.bodySource, right.bodySource);
  const verdict = headers.verdict === 'different' || body.verdict === 'different' ? 'different'
    : headers.verdict === 'equal' && body.verdict === 'equal' ? 'equal' : 'indeterminate';
  return { verdict, headers, body };
}
