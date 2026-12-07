import { ANALYSIS_LIMITS } from '../../shared/analysis/contract.mjs';
import { maskCompleteJson, redactClip, redactInvestigationText, redactText, sensitiveField, sensitiveHeader } from '../common/redact.mjs';
import { DEVTOOLS_LIMITS } from './limits.mjs';

import { inspectionRegistration } from '../../shared/inspection-policy.mjs';

const L = DEVTOOLS_LIMITS;
const A = ANALYSIS_LIMITS;

export const TEXT_MIME = /^text\/|json|javascript|ecmascript|xml|html|css|svg|x-www-form-urlencoded|graphql|csv/i;

export const header = (headers, name) => Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];

const mime = value => /^[a-z0-9!#$&^_.+-]{1,63}\/[a-z0-9!#$&^_.+-]{1,63}$/.test(value) ? value : '';

export const safeMime = value => mime(String(value ?? '').split(';', 1)[0].trim().toLowerCase());

const isJson = type => type === 'application/json' || /^application\/[^/]+\+json$/.test(type);

export const HTTP_PROTOCOLS = ['http:', 'https:'];

export const SOURCE_URL_CHARS = 8192;

const STACK_CHARS = 32 * 1024;

export function exportUrl(value, protocols) {
  try {
    const url = new URL(value);
    if (!protocols.includes(url.protocol)) return null;
    url.username = url.password = url.search = url.hash = '';
    return redactText(url.href).slice(0, L.storedURL);
  } catch { return null; }
}

export function exportHttp(e, url, bodies, sharedRevision) {
  return {
    id: e.id, rev: e.rev, sharedRevision,
    ...(e.replayOf ? { replayOf: e.replayOf } : {}),
    ...(e.modifiedBy ? { modifiedBy: { ...e.modifiedBy } } : {}),
    url, method: e.m, status: e.s, type: safeMime(e.mt || header(e.resHeaders, 'content-type')),
    protocol: e.proto, wall: e.wall, elapsed: e.ms, timings: { ...(e.exportTimings ?? e.timing) },
    bodySize: e.exportBodySize, transferSize: e.exportTransferSize ?? e.transferSize, contentSize: e.exportContentSize,
    redirectFrom: e.exportRedirectFrom ?? e.redirectFrom, redirectTo: e.exportRedirectTo ?? e.redirectTo,
    requestType: e.requestMime ?? safeMime(header(e.reqHeaders, 'content-type')),
    hasRequestBody: Boolean(e.hasBody || e.body !== undefined || header(e.reqHeaders, 'content-length') > 0),
    requestJson: bodies ? e.requestJson : undefined,
  };
}

export function evidenceHeaders(headers) {
  return Object.fromEntries(['content-type', 'content-encoding', 'cache-control']
    .map(name => [name, inspectionRegistration.masks(name) ? undefined : header(headers, name)]).filter(([, value]) => value !== undefined)
    .map(([name, value]) => [name, redactClip(value, L.header, redactInvestigationText)]));
}

const COOKIE_FLAGS = new Set(['secure', 'httponly', 'partitioned']);
const COOKIE_SCOPES = new Set(['domain', 'path', 'max-age', 'expires']);

export function setCookieAttributes(headers) {
  if (!headers || inspectionRegistration.masks('set-cookie')) return undefined;
  const rows = [];
  let omitted = 0;
  for (const field of headers) {
    if (field.name?.toLowerCase() !== 'set-cookie') continue;
    if (typeof field.value !== 'string' || field.value.length > 8192) { omitted++; continue; }
    for (const line of field.value.split(/\r?\n/)) {
      if (rows.length >= 16 || /,\s*[^;,=\s]+\s*=/.test(line)) { omitted++; continue; }
      const [pair, ...attributes] = line.split(';');
      const equals = pair.indexOf('=');
      if (equals < 1 || inspectionRegistration.masks(pair.slice(0, equals).trim())) { omitted++; continue; }
      const row = {};
      for (const attribute of attributes) {
        const split = attribute.indexOf('=');
        const name = (split < 0 ? attribute : attribute.slice(0, split)).trim().toLowerCase();
        if (inspectionRegistration.masks(name)) continue;
        if (COOKIE_FLAGS.has(name) && split < 0) row[name] = true;
        if (COOKIE_SCOPES.has(name) && split >= 0) row[name] = true;
        if (name === 'samesite' && split >= 0) {
          const value = attribute.slice(split + 1).trim().toLowerCase();
          row.samesite = ['none', 'lax', 'strict'].includes(value) ? value : 'unrecognized';
        }
      }
      rows.push(row);
    }
  }
  return rows.length || omitted ? { rows, omitted } : undefined;
}

const CORRELATION_HEADERS = new Set(['x-request-id', 'x-correlation-id', 'request-id', 'x-amzn-requestid',
  'x-amz-request-id', 'x-amz-cf-id', 'x-amzn-trace-id', 'x-ms-request-id', 'x-cloud-trace-context', 'traceparent', 'b3',
  'x-b3-traceid', 'x-trace-id', 'cf-ray', 'server-timing', 'date', 'retry-after', 'age', 'x-cache', 'cf-cache-status',
  'www-authenticate']);

const CORRELATION_BYTES = 512;

const CODE_PATHS = [['code'], ['status'], ['error'], ['error', 'code'], ['error', 'status'], ['error', 'type'],
  ['error_code'], ['errorCode'], ['type']];

const CODE_VALUE = /^[A-Za-z][A-Za-z0-9_.:-]{0,47}$/;

function challengeOf(raw) {
  const text = String(raw ?? '').slice(0, 1024);
  const scheme = /^\s*([A-Za-z][A-Za-z0-9._~+/-]{0,31})/.exec(text)?.[1];
  const out = scheme ? { scheme } : {};
  for (const match of text.matchAll(/(?:^|[\s,])(error|error_description|realm)\s{0,4}=\s{0,4}(?:"([^"]{0,300})"|([^\s,"]{1,300}))/gi)) {
    if (inspectionRegistration.masks(match[1])) continue;
    out[match[1].toLowerCase()] = redactClip(match[2] ?? match[3], 200, redactInvestigationText);
  }
  return out;
}

function correlationOf(headers, extra) {
  const out = {};
  let budget = CORRELATION_BYTES;
  const entries = Object.entries(headers ?? {});
  if (extra?.size) entries.sort(([a], [b]) => Number(CORRELATION_HEADERS.has(b.toLowerCase())) - Number(CORRELATION_HEADERS.has(a.toLowerCase())));
  for (const [rawName, raw] of entries) {
    const name = rawName.toLowerCase();
    const builtin = CORRELATION_HEADERS.has(name);
    if ((!builtin && !extra?.has(name)) || Object.hasOwn(out, name)) continue;
    let value;
    if (inspectionRegistration.masks(name) || (!builtin && (sensitiveHeader(name) || sensitiveField(name)))) value = { status: 'masked' };
    else if (builtin) value = name === 'www-authenticate' ? challengeOf(raw) : redactClip(raw, 256, redactInvestigationText);
    else if (typeof raw === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(raw) && redactText(raw) === raw) value = { identifier: raw };
    else value = { status: 'unavailable' };
    const size = name.length + JSON.stringify(value).length;
    if (size > budget) continue;
    budget -= size;
    out[name] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

export function mergeCorrelation(current, side, headers, extra) {
  const found = correlationOf(headers, extra);
  return found ? { ...current, [side]: found } : current;
}

export function oauthOf(...values) {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    let parsed;
    try { parsed = new URL(value, 'http://relative.invalid'); }
    catch { continue; }
    const params = new URLSearchParams(parsed.search);
    for (const [key, item] of new URLSearchParams(parsed.hash.slice(1))) params.append(key, item);
    if (!params.has('error')) continue;
    const out = {};
    for (const name of ['error', 'error_description', 'error_uri']) {
      if (!inspectionRegistration.masks(name) && params.has(name)) out[name] = redactClip(params.get(name), 200, redactInvestigationText);
    }
    return out;
  }
  return undefined;
}

export function errorCodesOf(text) {
  let value;
  try { value = JSON.parse(text); }
  catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const codes = [];
  const take = (path, item) => {
    if (path.some(inspectionRegistration.masks)) return;
    if ((Number.isInteger(item) && item >= 0 && item <= 99999) || (typeof item === 'string' && CODE_VALUE.test(item))) {
      codes.push({ path: '/' + path.join('/'), value: item });
    }
  };
  for (const path of CODE_PATHS) {
    let item = value;
    for (const key of path) item = item && typeof item === 'object' && !Array.isArray(item) ? item[key] : undefined;
    take(path, item);
  }
  if (Array.isArray(value.errors)) value.errors.slice(0, 5).forEach((item, index) => take(['errors', String(index), 'code'], item?.code));
  return codes.length ? codes : undefined;
}

export function textExcerpt(raw, max) {
  if (inspectionRegistration.fields.length) return '';
  const input = String(raw ?? '').slice(0, 65536);
  const lower = input.toLowerCase();
  let text = '';
  let inTag = false;
  let skip = null;
  for (let i = 0; i < input.length && text.length < max * 4; i++) {
    if (skip) {
      if (lower.startsWith('</' + skip, i)) { skip = null; inTag = true; }
      continue;
    }
    if (inTag) {
      if (input[i] === '>') { inTag = false; text += ' '; }
      continue;
    }
    if (input[i] === '<') {
      inTag = true;
      skip = lower.startsWith('<script', i) ? 'script' : lower.startsWith('<style', i) ? 'style' : null;
      continue;
    }
    text += input[i];
  }
  return redactClip(text.replace(/\s+/g, ' ').trim(), max, redactInvestigationText);
}

export function firefoxPosition(url, line, column, digest) {
  if (typeof url !== 'string' || url.length > SOURCE_URL_CHARS || !url
    || !Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1) return undefined;
  const httpUrl = !url.includes(' > ') && exportUrl(url, HTTP_PROTOCOLS);
  const scheme = /^[a-z][a-z0-9+.-]{0,20}:/i.exec(url)?.[0];
  return { url: httpUrl || scheme || '<anonymous>', line, column, urlKey: httpUrl ? digest(url) : undefined };
}

export function firefoxStack(stack, digest) {
  const prefix = String(stack ?? '').slice(0, STACK_CHARS + 1);
  const lines = prefix.split('\n');
  if (prefix.length > STACK_CHARS) lines.pop();
  const frames = [];
  for (const raw of lines) {
    if (frames.length === 8) break;
    const line = raw.trim();
    const at = line.indexOf('@');
    if (at < 0) continue;
    const column = line.lastIndexOf(':');
    const row = line.lastIndexOf(':', column - 1);
    if (row <= at || column <= row || !/^\d{1,10}$/.test(line.slice(row + 1, column))
      || !/^\d{1,10}$/.test(line.slice(column + 1))) continue;
    const position = firefoxPosition(line.slice(at + 1, row), Number(line.slice(row + 1, column)), Number(line.slice(column + 1)), digest);
    if (position) frames.push({ ...position, functionName: redactClip(line.slice(0, at), 100, redactInvestigationText) || undefined });
  }
  return frames;
}

export function requestJson(text, headers, type, postDataEntries) {
  if (!isJson(type) || typeof text !== 'string') return { omitted: 'unavailable' };
  if (text.length > L.requestBody || Buffer.byteLength(text) > A.bodyBytes) return { omitted: 'too-large' };
  const length = String(header(headers, 'content-length') ?? '').trim();
  const bytes = Buffer.from(text);
  if (length) {
    if (!/^\d+$/.test(length) || Number(length) !== bytes.length) return { omitted: 'unavailable' };
  } else {
    if (!postDataEntries?.length) return { omitted: 'unavailable' };
    let offset = 0;
    for (const entry of postDataEntries) {
      if (typeof entry.bytes !== 'string' || entry.bytes.length > A.bodyBytes * 2) return { omitted: 'unavailable' };
      const part = Buffer.from(entry.bytes, 'base64');
      if (part.toString('base64') !== entry.bytes || !part.equals(bytes.subarray(offset, offset + part.length))) {
        return { omitted: 'unavailable' };
      }
      offset += part.length;
    }
    if (offset !== bytes.length) return { omitted: 'unavailable' };
  }
  const result = maskCompleteJson(text, A.bodyBytes);
  return result.body?.length > L.requestBody ? { omitted: 'too-large' } : result;
}
