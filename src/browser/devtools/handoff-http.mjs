const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const LIMIT = 32;

export function handoffHttpMode(page, toolbarReady) {
  if (page.paused === 'explicit-stop') return 'stopped';
  if (!page.closed && page.connected && !page.paused && page.presentation?.mode === 'automation') return 'readable';
  if (!page.closed && page.connected && toolbarReady && page.presentation?.mode === 'native-handoff'
    && !page.returnFailure) return page.presentation.generation;
  return null;
}

export class HandoffHttp {
  #pending = new Map();
  #rows = [];
  #generation;
  #stopped = false;
  #discarded = 0;

  constructor(state) { this.state = state; }

  boundary() {
    const state = this.state();
    if (state === 'stopped') this.#stopped = true;
    if (state === 'readable') this.#stopped = false;
    if (this.#generation !== state) {
      this.#discarded += this.#pending.size;
      this.#pending.clear();
      this.#generation = state;
    }
    return !this.#stopped && Number.isInteger(state);
  }

  record(event, params, childSession, engine) {
    if (childSession !== undefined || !this.boundary()) return;
    const id = params.requestId;
    if (typeof id !== 'string' || id.length > 256) return;
    if (event === 'Network.requestWillBeSent') {
      const request = engine === 'cdp' ? params.request : params;
      if (this.#pending.delete(id)) this.#discarded++;
      if (engine === 'juggler' && /worker/i.test(params.internalCause ?? '')) return;
      if (typeof request?.url !== 'string' || !/^https?:\/\//i.test(request.url)) return;
      if (this.#pending.size >= LIMIT) {
        this.#pending.delete(this.#pending.keys().next().value);
        this.#discarded++;
      }
      this.#pending.set(id, METHODS.has(request.method) ? request.method : 'other');
      return;
    }
    const method = this.#pending.get(id);
    if (!method) return;
    let record;
    if (event === 'Network.responseReceived') {
      const status = engine === 'cdp' ? params.response?.status : params.status;
      if (Number.isInteger(status) && status >= 100 && status < 600) record = { method, status };
    } else if (event === 'Network.loadingFailed' || event === 'Network.requestFailed') record = { method, failed: true };
    else return;
    this.#pending.delete(id);
    if (!record) { this.#discarded++; return; }
    this.#rows.push(record);
    if (this.#rows.length > LIMIT) { this.#rows.shift(); this.#discarded++; }
  }

  view() {
    this.boundary();
    if (this.#generation !== 'readable') return undefined;
    return { scope: 'main-session HTTP events observed during handoff', rows: this.#rows.map(row => ({ ...row })),
      discarded: this.#discarded };
  }
}
