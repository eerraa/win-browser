import { inspectNetworkHeaders } from './header-evidence.mjs';

const MAX_CHAINS = 128;
const MAX_HOPS = 16;
const MAX_EVENTS = 256;
const keyOf = (attachment, requestId) => `${attachment}:${requestId}`;

export class CdpHeaderChains {
  #chains = new Map();
  #events = 0;
  #recording;

  constructor(recording) {
    this.#recording = recording;
  }

  #create(key, attachment, shared) {
    const chain = { attachment, shared, hops: [], request: [], response: [], terminal: false };
    this.#chains.set(key, chain);
    this.#trim();
    return chain;
  }

  #drop(key) {
    const chain = this.#chains.get(key);
    if (!chain) return;
    this.#events -= chain.request.length + chain.response.length;
    this.#chains.delete(key);
  }

  #trim() {
    while (this.#chains.size > MAX_CHAINS || this.#events > MAX_EVENTS) this.#drop(this.#chains.keys().next().value);
  }

  start(entry, previous, redirect, expected) {
    if (entry.attachmentId === undefined) return;
    const key = keyOf(entry.attachmentId, entry.requestId);
    let chain = this.#chains.get(key);
    const latest = chain?.hops.at(-1);
    if (redirect) {
      if (!latest || latest.entry !== previous || chain.hops.length >= MAX_HOPS || typeof expected !== 'boolean') {
        this.#drop(key);
        return;
      }
      latest.expected = expected;
    } else {
      if (previous || latest) {
        this.#drop(key);
        return;
      }
      chain ??= this.#create(key, entry.attachmentId, entry.shared);
    }
    chain.hops.push({ entry });
  }

  response(entry, expected) {
    const key = keyOf(entry.attachmentId, entry.requestId);
    const hop = this.#chains.get(key)?.hops.at(-1);
    if (hop?.entry !== entry) return;
    if (typeof expected === 'boolean') hop.expected = expected;
    else this.#drop(key);
  }

  finish(entry) {
    const key = keyOf(entry.attachmentId, entry.requestId);
    const chain = this.#chains.get(key);
    if (chain?.hops.at(-1)?.entry !== entry) return;
    chain.terminal = true;
    this.#publish(key, chain);
  }

  event(attachment, session, previous, requestId, shared, side, params) {
    if (attachment === undefined || typeof requestId !== 'string') return;
    if (this.#recording.isFrozen(requestId)) { this.#recording.withholdRequest(); return; }
    if (!this.#recording.admit('network', undefined, session) || this.#recording.isFrozen(requestId)) return;
    const key = keyOf(attachment, requestId);
    let chain = this.#chains.get(key);
    if (!chain) {
      if (previous) return;
      chain = this.#create(key, attachment, shared);
    }
    const events = chain[side];
    if (events.length >= MAX_HOPS) { this.#drop(key); return; }
    const status = side === 'response' ? params.statusCode : undefined;
    if (side === 'response' && (!Number.isInteger(status) || status < 100 || status > 599)) { this.#drop(key); return; }
    const projection = inspectNetworkHeaders(params.headers, { text: params.headersText, status, engine: 'cdp' });
    events.push(side === 'response' ? { status, projection } : projection);
    this.#events++;
    this.#trim();
    if (this.#chains.has(key)) this.#publish(key, chain);
  }

  #publish(key, chain) {
    if (!chain.terminal) return;
    const announced = chain.hops.filter(hop => hop.expected);
    const count = announced.length;
    if (chain.hops.some(hop => hop.expected === undefined) || chain.request.length > count || chain.response.length > count) {
      this.#drop(key);
      return;
    }
    if (chain.request.length < count || chain.response.length < count) return;
    this.#drop(key);
    for (const [index, { entry }] of announced.entries()) {
      const response = chain.response[index];
      if (!this.#recording.hasInspectionHeaderEntry(entry) || (response.status !== entry.s
        && !(response.status === 304 && entry.s === 200))) return;
    }
    for (const [index, { entry }] of announced.entries()) {
      const request = chain.request[index], response = chain.response[index].projection;
      if (!request && !response) continue;
      if (request) entry.inspectionRequestHeaders = request;
      if (response) entry.inspectionResponseHeaders = response;
      this.#recording.updateRequest(entry);
    }
  }

  discard(attachment, sharedOnly = false) {
    for (const [key, chain] of this.#chains) {
      if ((attachment === undefined || chain.attachment === attachment) && (!sharedOnly || chain.shared)) this.#drop(key);
    }
  }
}
