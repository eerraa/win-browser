import { fail } from '../../shared/contract.mjs';
import { CASE_LIMITS } from '../../shared/analysis/contract.mjs';
import { exportUrl, HTTP_PROTOCOLS } from '../devtools/evidence.mjs';

const size = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function importHar(text) {
  let log;
  try { log = JSON.parse(text)?.log; } catch {}
  if (log?.version !== '1.2' || !Array.isArray(log.entries)) {
    fail('OPERATOR_FILE_INVALID', 'Expected a HAR 1.2 log with an entries array');
  }
  if (log.entries.length > CASE_LIMITS.harEntries) fail('ANALYSIS_LIMIT', 'Too many HAR entries');
  return log.entries.map((entry, index) => {
    const request = entry?.request, response = entry?.response;
    const url = typeof request?.url === 'string' && exportUrl(request.url, HTTP_PROTOCOLS);
    if (!url || typeof request.method !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,32}$/.test(request.method) || !response
      || !Number.isInteger(response.status) || (response.status !== 0 && (response.status < 100 || response.status > 599))) {
      fail('OPERATOR_FILE_INVALID', 'Invalid HTTP entry at HAR index ' + index);
    }
    return { index, fields: { method: request.method, url, status: response.status || null,
      harTimeMs: Number.isFinite(entry.time) && entry.time >= 0 ? entry.time : null,
      requestBodyBytes: size(request.bodySize), responseBodyBytes: size(response.bodySize),
      contentBytes: size(response.content?.size) } };
  });
}
