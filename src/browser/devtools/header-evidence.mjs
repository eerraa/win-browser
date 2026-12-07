import { inspectHeaders } from './inspection-entity.mjs';
import { HEADER_NAME, HEADER_SOURCE_LIMITS } from './inspection-source.mjs';

function trimOws(value) {
  let start = 0, end = value.length;
  while (start < end && (value[start] === ' ' || value[start] === '\t')) start++;
  while (end > start && (value[end - 1] === ' ' || value[end - 1] === '\t')) end--;
  return value.slice(start, end);
}

function prepareRows(input, splitValues) {
  const pairs = Array.isArray(input) ? input.map(row => [row?.name, row?.value]) : Object.entries(input ?? {});
  if (pairs.length > HEADER_SOURCE_LIMITS.rows) return undefined;
  const rows = [];
  let size = 0, omitted = 0;
  for (const [name, value] of pairs) {
    if (typeof name !== 'string' || typeof value !== 'string') return undefined;
    size += Buffer.byteLength(name) + Buffer.byteLength(value);
    if (size > HEADER_SOURCE_LIMITS.bytes || /[\0-\x08\x0b-\x1f\x7f\u0085\u2028\u2029]/.test(value)) return undefined;
    if (/^:(?:authority|method|path|scheme|status|protocol)$/.test(name)) { omitted++; continue; }
    if (!HEADER_NAME.test(name) || (!splitValues && value.includes('\n'))) return undefined;
    for (const field of splitValues ? value.split('\n') : [value]) {
      if (rows.length >= HEADER_SOURCE_LIMITS.rows) return undefined;
      rows.push([name, trimOws(field)]);
    }
  }
  return { rows, omitted };
}

function headerCounts(rows) {
  const counts = new Map();
  for (const [name, value] of rows) {
    const key = name.toLowerCase() + '\0' + trimOws(value);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function originalRows(text, canonical, status) {
  if (typeof text !== 'string' || text.length > HEADER_SOURCE_LIMITS.bytes
    || /[^\t\r\n\x20-\x7e]/.test(text) || !text.endsWith('\r\n\r\n')) return undefined;
  const [start, ...lines] = text.slice(0, -4).split('\r\n');
  const response = /^HTTP\/1\.[01] ([1-5]\d\d)(?: [\x20-\x7e]*)?$/.exec(start);
  if (status === undefined ? !/^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+ [\x21-\x7e]+ HTTP\/1\.[01]$/.test(start)
    : Number(response?.[1]) !== status) return undefined;
  if (lines.length !== canonical.length) return undefined;
  const rows = [];
  for (const line of lines) {
    const colon = line.indexOf(':');
    const name = colon > 0 ? line.slice(0, colon) : '';
    if (!HEADER_NAME.test(name) || /[\r\n]/.test(line)) return undefined;
    rows.push([name, line.slice(colon + 1)]);
  }
  const expected = headerCounts(canonical);
  const observed = headerCounts(rows);
  return expected.size === observed.size && [...expected].every(([key, count]) => observed.get(key) === count) ? rows : undefined;
}

export function inspectNetworkHeaders(input, { text, status, engine }) {
  if (!input || typeof input !== 'object') return undefined;
  const cdp = engine === 'cdp';
  const prepared = prepareRows(input, cdp);
  if (!prepared) return undefined;
  const { rows, omitted } = prepared;
  const ordered = !omitted && originalRows(text, rows, status);
  if (ordered) {
    return inspectHeaders(ordered.map(([name, value]) => [name, trimOws(value)]), {
      sourceRows: ordered, ordered: true, basis: 'engine-http1-header-text', scope: 'validated-http1-header-text', status,
    });
  }
  return inspectHeaders(rows, {
    ordered: !cdp, basis: cdp ? 'cdp-extra-header-object' : 'rdp-header-list',
    scope: cdp ? 'cdp-extra-info' : 'rdp-header-list', status, omitted,
  });
}
