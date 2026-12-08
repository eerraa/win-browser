const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const REDIRECT = new Set([301, 302, 303, 307, 308]);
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
  #redirects = new Map();
  #rows = [];
  #nextChain = 0;
  #generation;
  #stopped = false;
  #discarded = 0;

  constructor(state) { this.state = state; }

  retire() {
    this.#discarded += this.#pending.size;
    this.#pending.clear();
    this.#redirects.clear();
  }

  boundary() {
    const state = this.state();
    if (state === 'stopped') this.#stopped = true;
    if (state === 'readable') this.#stopped = false;
    if (this.#generation !== state) {
      this.retire();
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
      const previous = this.#pending.get(id);
      const redirect = engine === 'cdp' ? params.redirectResponse?.status : undefined;
      const from = engine === 'juggler' ? params.redirectedFrom : REDIRECT.has(redirect) ? id : undefined;
      const completed = this.#redirects.get(from);
      let chain = completed && (engine === 'juggler' || completed.status === redirect) ? completed.chain : undefined;
      this.#redirects.delete(from);
      this.#redirects.delete(id);
      if (this.#pending.delete(id)) {
        if (REDIRECT.has(redirect)) {
          chain = previous.chain;
          this.#append(chain, { method: previous.method, status: redirect });
        } else this.#discarded++;
      }
      if (engine === 'juggler' && /worker/i.test(params.internalCause ?? '')) return;
      if (typeof request?.url !== 'string' || !/^https?:\/\//i.test(request.url)) return;
      if (this.#pending.size >= LIMIT) {
        this.#pending.delete(this.#pending.keys().next().value);
        this.#discarded++;
      }
      this.#pending.set(id, { method: METHODS.has(request.method) ? request.method : 'other', chain: chain ?? ++this.#nextChain });
      return;
    }
    const pending = this.#pending.get(id);
    if (!pending) return;
    const { method, chain } = pending;
    let record;
    if (event === 'Network.responseReceived') {
      const status = engine === 'cdp' ? params.response?.status : params.status;
      if (Number.isInteger(status) && status >= 100 && status < 600) record = { method, status };
    } else if (event === 'Network.loadingFailed' || event === 'Network.requestFailed') record = { method, failed: true };
    else return;
    this.#pending.delete(id);
    if (!record) { this.#discarded++; return; }
    this.#append(chain, record);
    if (REDIRECT.has(record.status)) {
      this.#redirects.set(id, { status: record.status, chain });
      if (this.#redirects.size > LIMIT) this.#redirects.delete(this.#redirects.keys().next().value);
    }
  }

  #append(chain, record) {
    this.#rows.push({ chain, record });
    if (this.#rows.length > LIMIT) { this.#rows.shift(); this.#discarded++; }
  }

  view() {
    this.boundary();
    if (this.#generation !== 'readable') return undefined;
    const chains = new Map();
    const rows = this.#rows.map(({ chain, record }, index) => {
      const list = chains.get(chain) ?? [];
      list.push(index);
      chains.set(chain, list);
      return { ...record };
    });
    const redirectChains = [...chains.values()].filter(indices => indices.length > 1);
    return { scope: 'main-session HTTP events observed during handoff', rows, discarded: this.#discarded,
      ...(redirectChains.length ? { redirectChains } : {}) };
  }
}
