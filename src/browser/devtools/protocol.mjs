import { clip, redactURL } from '../common/redact.mjs';
import { DEVTOOLS_LIMITS, compact } from './limits.mjs';

const L = DEVTOOLS_LIMITS;

export const LOG = ['Log.enable', {}];

export const RUNTIME = ['Runtime.enable', {}];

export const PERFORMANCE = ['Performance.enable', {}];

export const CONSOLE_LEVELS = { debug: 'debug', info: 'info', error: 'error', assert: 'error', warning: 'warn' };

export const LOG_LEVELS = { verbose: 'debug', info: 'info', warning: 'warn', error: 'error' };

export function cdpTimings(timing) {
  if (!timing) return undefined;
  const duration = (start, end) => start >= 0 && end >= start ? end - start : undefined;
  return {
    dnsMs: duration(timing.dnsStart, timing.dnsEnd), tcpMs: duration(timing.connectStart, timing.connectEnd),
    tlsMs: duration(timing.sslStart, timing.sslEnd), sendMs: duration(timing.sendStart, timing.sendEnd),
    ttfbMs: duration(timing.sendEnd, timing.receiveHeadersStart ?? timing.receiveHeadersEnd),
  };
}

export function jugglerDuration(start, end) {
  return Number.isFinite(start) && start > 0 && Number.isFinite(end) && end >= start
    ? (end - start) / 1000 : undefined;
}

export function jugglerTimings(timing) {
  if (!timing) return undefined;
  const rounded = (start, end) => {
    const duration = jugglerDuration(start, end);
    return duration === undefined ? undefined : Math.round(duration);
  };
  const { domainLookupStart, domainLookupEnd, connectStart, connectEnd, secureConnectionStart, requestStart, responseStart } = timing;
  const phases = compact({
    dnsMs: rounded(domainLookupStart, domainLookupEnd), tcpMs: rounded(connectStart, connectEnd),
    tlsMs: rounded(secureConnectionStart, connectEnd), ttfbMs: rounded(requestStart, responseStart),
  });
  return Object.keys(phases).length ? phases : undefined;
}

export const location = frame => `${clip(redactURL(frame.url) || '<anonymous>', L.url)}:${(frame.lineNumber ?? 0) + 1}`
  + (frame.columnNumber === undefined ? '' : `:${frame.columnNumber + 1}`);

function previewText(preview) {
  const value = item => item.type === 'string' ? JSON.stringify(item.value ?? '') : item.value ?? item.subtype ?? item.type;
  const items = [
    ...(preview.properties ?? []).map(item => preview.subtype === 'array' ? value(item) : `${item.name}: ${value(item)}`),
    ...(preview.entries ?? []).map(entry => `${entry.key ? `${previewText(entry.key)} => ` : ''}${previewText(entry.value)}`),
  ];
  if (!items.length && !preview.overflow) return preview.description ?? preview.type;
  if (preview.overflow) items.push('…');
  return preview.subtype === 'array' ? `${preview.description} [${items.join(', ')}]` : `${preview.description} {${items.join(', ')}}`;
}

function remoteText(object) {
  if (!object) return '';
  if (typeof object.unserializableValue === 'string') return object.unserializableValue;
  if (object.type === 'undefined') return 'undefined';
  if (object.subtype === 'null' || (object.type === undefined && object.value === null)) return 'null';
  if (object.type !== 'object' && object.type !== 'function'
    && ['string', 'number', 'boolean'].includes(typeof object.value)) return String(object.value);
  if (object.preview) {
    try {
      const preview = previewText(object.preview);
      if (typeof preview === 'string') return preview;
    } catch {}
  }
  return [object.description, object.className, object.type].find(value => typeof value === 'string') ?? 'undefined';
}

export function consoleText(args = []) {
  const part = object => remoteText(object).slice(0, L.message * 2);
  const values = Array.isArray(args) ? args.slice(0, 50) : [];
  const first = values[0];
  const format = first?.type === 'string' && typeof first.value === 'string' ? part(first) : '';
  const parts = [];
  if (/%[sdifoOc]/.test(format)) {
    values.shift();
    parts.push(format.replace(/%([sdifoOc%])/g, (match, kind) => kind === '%' ? '%'
      : !values.length ? match : kind === 'c' ? (values.shift(), '') : part(values.shift())));
  }
  return [...parts, ...values.map(part)].join(' ');
}

export function initiator(value) {
  const frame = value?.stack?.callFrames?.[0];
  if (frame) return `${value.type} ${location(frame)}`;
  if (value?.url) return `${value.type} ${clip(redactURL(value.url), L.url)}${value.lineNumber === undefined ? '' : `:${value.lineNumber + 1}`}`;
  return value?.type;
}

export function mapJugglerCause(cause, internalCause) {
  const c = String(cause || internalCause || '').toUpperCase();
  if (c.includes('SUBDOCUMENT')) return 'iframe';
  if (c.includes('DOCUMENT')) return 'document';
  if (c.includes('FETCH')) return 'fetch';
  if (c.includes('XMLHTTPREQUEST') || c.includes('XHR')) return 'xhr';
  if (c.includes('SCRIPT')) return 'script';
  if (c.includes('STYLESHEET')) return 'stylesheet';
  if (c.includes('IMAGE') || c.includes('IMAGESET')) return 'image';
  if (c.includes('FONT')) return 'font';
  if (c.includes('MEDIA')) return 'media';
  if (c.includes('WEBSOCKET')) return 'ws-handshake';
  if (c.includes('BEACON')) return 'beacon';
  return c.replace(/^TYPE_/, '').toLowerCase() || 'other';
}

export function remoteValue(object, limit) {
  if (object.type === 'string') return { type: 'string', value: clip(object.value, limit) };
  if (object.unserializableValue !== undefined) return { type: object.type, value: clip(object.unserializableValue, limit) };
  if (object.type === 'undefined') return { type: 'undefined' };
  if (object.subtype === 'null') return { type: 'null', value: null };
  if (object.type === 'number' || object.type === 'boolean') return { type: object.type, value: object.value };
  return compact({ type: object.subtype ?? object.type, class: object.className === undefined ? undefined : clip(object.className, limit),
    preview: clip(object.preview ? previewText(object.preview) : object.description, limit) });
}
