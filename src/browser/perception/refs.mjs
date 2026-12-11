export const REF_PATTERN = /^e[1-9]\d*$/;
const DEFAULT_CAP = 50000;

export class RefRegistry {
  #next = 1;
  #byRef = new Map();
  #byKey = new Map();
  #byTab = new Map();
  #dead = new Set();
  #cap;

  constructor({ cap = DEFAULT_CAP, nextNumber = () => this.#next++ } = {}) {
    this.#cap = cap;
    this.nextNumber = nextNumber;
  }

  #frame(tabId, frameId) {
    if (!this.#byTab.has(tabId)) this.#byTab.set(tabId, new Map());
    const frames = this.#byTab.get(tabId);
    if (!frames.has(frameId)) frames.set(frameId, new Set());
    return frames.get(frameId);
  }
  *#iterEntries(tabId, frameId) {
    const frames = this.#byTab.get(tabId);
    if (!frames) return;
    if (frameId !== undefined) {
      const set = frames.get(frameId);
      if (set) yield* set;
      return;
    }
    for (const set of frames.values()) yield* set;
  }
  #setState(entry, state) {
    entry.state = state;
    if (state !== 'live') this.#dead.add(entry);
  }

  ref({ tabId, frameId, documentId, id, role, name, generation }) {
    const key = `${tabId}\n${frameId}\n${documentId}\n${id}`;
    const existing = this.#byKey.get(key);
    if (existing && existing.state === 'live' && existing.generation === generation) return existing.ref;
    const entry = { ref: `e${this.nextNumber()}`, key, tabId, frameId, documentId, id, role, name, generation, state: 'live' };
    this.#byRef.set(entry.ref, entry);
    this.#byKey.set(key, entry);
    this.#frame(tabId, frameId).add(entry);
    this.#evict(tabId);
    return entry.ref;
  }
  lookup(ref) {
    return this.#byRef.get(ref) ?? null;
  }
  existing({ tabId, frameId, documentId, id, generation }) {
    const entry = this.#byKey.get(`${tabId}\n${frameId}\n${documentId}\n${id}`);
    return entry?.state === 'live' && entry.generation === generation ? entry.ref : null;
  }
  #retire(entries, predicate, state) {
    for (const entry of entries) if (entry.state === 'live' && predicate(entry)) this.#setState(entry, state);
  }
  gone(tabId, frameId, documentId, ids, renamed = []) {
    if (!ids?.length && !renamed?.length) return;
    const removed = new Set(ids);
    const next = new Map(renamed);
    for (const entry of this.#iterEntries(tabId, frameId)) {
      if (entry.state !== 'live' || entry.documentId !== documentId) continue;
      if (next.has(entry.id)) { entry.successorId = next.get(entry.id); this.#setState(entry, 'renamed'); }
      else if (removed.has(entry.id)) this.#setState(entry, 'removed');
    }
  }
  retireDocument(tabId, frameId, keepDocumentId = null) {
    this.#retire(this.#iterEntries(tabId, frameId), entry => entry.documentId !== keepDocumentId, 'replaced');
  }
  retireGeneration(tabId, keepGeneration) {
    this.#retire(this.#iterEntries(tabId), entry => entry.generation !== keepGeneration, 'retired');
  }
  retireTab(tabId) {
    this.#retire(this.#iterEntries(tabId), () => true, 'retired');
  }
  live(tabId) {
    const out = [];
    for (const entry of this.#iterEntries(tabId)) if (entry.state === 'live') out.push(entry);
    return out;
  }
  get size() { return this.#byRef.size; }
  #forget(entry) {
    this.#byRef.delete(entry.ref);
    this.#dead.delete(entry);
    if (this.#byKey.get(entry.key) === entry) this.#byKey.delete(entry.key);
    const frames = this.#byTab.get(entry.tabId);
    const set = frames?.get(entry.frameId);
    set?.delete(entry);
    if (set && !set.size) frames.delete(entry.frameId);
    if (frames && !frames.size) this.#byTab.delete(entry.tabId);
  }
  #evict(tabId) {
    for (const entry of this.#dead) {
      if (this.#byRef.size <= this.#cap) return;
      this.#forget(entry);
    }
    if (this.#byRef.size <= this.#cap) return;
    for (const set of this.#byTab.get(tabId)?.values() ?? []) {
      for (const entry of set) {
        if (this.#byRef.size <= this.#cap) return;
        this.#forget(entry);
      }
    }
  }
}
