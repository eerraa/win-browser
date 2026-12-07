import { exportUrl, HTTP_PROTOCOLS } from '../browser/devtools/evidence.mjs';
import { CASE_LIMITS } from '../shared/analysis/contract.mjs';

export class CaptureHar {
  #entries = [];
  #omitted = 0;

  constructor(port, scheme = 'http') { this.origin = scheme + '://127.0.0.1:' + port; }

  record(row, { target, wall, requestVersion, responseVersion }) {
    if (this.#entries.length >= CASE_LIMITS.harEntries) { this.#omitted++; return; }
    const url = exportUrl(this.origin + target, HTTP_PROTOCOLS);
    if (!url) { this.#omitted++; return; }
    const headers = { headers: [], cookies: [], headersSize: -1 };
    this.#entries.push({ startedDateTime: new Date(wall).toISOString(), time: row.elapsedMs,
      request: { method: row.method, url, httpVersion: 'HTTP/' + requestVersion, queryString: [],
        ...headers, bodySize: row.complete ? row.requestBodyBytes : -1 },
      response: { status: row.status ?? 0, statusText: '', httpVersion: responseVersion ? 'HTTP/' + responseVersion : '',
        ...headers, bodySize: row.complete ? row.responseBodyBytes : -1, redirectURL: '', content: { size: -1, mimeType: '' } },
      cache: {}, timings: { send: -1, wait: -1, receive: -1 },
      _observed: { complete: row.complete, requestBodyBytes: row.requestBodyBytes, responseBodyBytes: row.responseBodyBytes } });
  }

  serialize() {
    return JSON.stringify({ log: { version: '1.2', creator: { name: 'win-browser local capture', version: '1' },
      _coverage: { scope: 'outcomes observed before stop', omitted: this.#omitted, headers: 'omitted', bodies: 'omitted' },
      entries: this.#entries } }) + '\n';
  }
}
