import { exportUrl, HTTP_PROTOCOLS } from '../browser/devtools/evidence.mjs';
import { CASE_LIMITS } from '../shared/analysis/contract.mjs';

const ARCHIVE_ENTITY_BYTES = 2 * 1024 * 1024;

export class CaptureHar {
  #entries = [];
  #omitted = 0;
  #remaining = ARCHIVE_ENTITY_BYTES;

  constructor(origin, entities = false) {
    this.origin = origin;
    this.entities = entities;
  }

  record(row, { target, wall, requestVersion, responseVersion, capture, entitiesComplete }) {
    if (this.#entries.length >= CASE_LIMITS.harEntries) { this.#omitted++; return; }
    const url = exportUrl(this.origin + target, HTTP_PROTOCOLS);
    if (!url) { this.#omitted++; return; }
    const headers = { headers: [], cookies: [], headersSize: -1 };
    const entry = { startedDateTime: new Date(wall).toISOString(), time: row.elapsedMs,
      request: { method: row.method, url, httpVersion: 'HTTP/' + requestVersion, queryString: [],
        ...headers, bodySize: row.complete ? row.requestBodyBytes : -1 },
      response: { status: row.status ?? 0, statusText: '', httpVersion: responseVersion ? 'HTTP/' + responseVersion : '',
        ...headers, bodySize: row.complete ? row.responseBodyBytes : -1, redirectURL: '', content: { size: -1, mimeType: '' } },
      cache: {}, timings: { send: -1, wait: -1, receive: -1 },
      _observed: { complete: row.complete, requestBodyBytes: row.requestBodyBytes, responseBodyBytes: row.responseBodyBytes } };
    if (this.entities && capture) {
      const entities = capture.archive(entitiesComplete, this.#remaining);
      if (entities.status === 'saved') this.#remaining -= entities.request.bytes + entities.response.bytes;
      entry._captureEntities = entities;
    }
    this.#entries.push(entry);
  }

  serialize() {
    return JSON.stringify({ log: { version: '1.2', creator: { name: 'win-browser local capture', version: '1' },
      _coverage: { scope: 'outcomes observed before stop', omitted: this.#omitted, headers: 'omitted',
        bodies: this.entities ? 'selected-consented-entities' : 'omitted' },
      entries: this.#entries } }) + '\n';
  }
}
