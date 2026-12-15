import { pause } from '../../shared/async.mjs';

export const SETTLE_BOUNDS = Object.freeze({
  probeMs: 150, navigationMs: 3000, quietMs: 100, capMs: 1000, shortCapMs: 500, requestPollMs: 25,
});

const defaults = { now: () => performance.now(), sleep: pause };

export function armNavigation(subscribe, { now = defaults.now } = {}) {
  const events = [];
  const waiters = new Set();
  const unsubscribe = subscribe(event => {
    events.push({ ...event, at: now() });
    for (const waiter of [...waiters]) waiter();
  });
  const latest = () => events.slice(events.findLastIndex(event => event.kind === 'start') + 1);
  const armed = {
    events,
    started: () => events.some(event => event.kind === 'start'),
    finished: () => latest().some(event => event.kind === 'ready' || event.kind === 'fail'),
    failed: () => latest().find(event => event.kind === 'fail') ?? null,
    until(predicate, ms) {
      if (predicate()) return Promise.resolve(true);
      return new Promise(resolve => {
        const done = value => { clearTimeout(timer); waiters.delete(check); resolve(value); };
        const check = () => { if (predicate()) done(true); };
        const timer = setTimeout(() => done(false), ms);
        waiters.add(check);
      });
    },
    dispose() { unsubscribe?.(); for (const waiter of waiters) waiters.delete(waiter); },
  };
  return armed;
}

export async function settle({ armed, quiet, pendingRequests, interrupt, signal, short = false, bounds = {},
  now = defaults.now, sleep = defaults.sleep } = {}) {
  const b = { ...SETTLE_BOUNDS, ...bounds };
  const start = now();
  const result = { navigated: false, loading: false, failed: false, quiet: false, interrupted: null, ms: 0 };
  const INTERRUPTED = Symbol('interrupted');
  let onAbort = null;
  const stop = new Promise((resolve, reject) => {
    interrupt?.then(reason => { result.interrupted = reason ?? 'interrupted'; resolve(INTERRUPTED); });
    if (signal) {
      if (signal.aborted) { reject(signal.reason); return; }
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  stop.catch(() => {});
  const race = promise => Promise.race([promise, stop]);
  const finish = () => { result.ms = Math.round(now() - start); return result; };
  const awaitDocument = async () => {
    result.navigated = true;
    const ready = await race(armed.until(armed.finished, b.navigationMs));
    if (ready === INTERRUPTED) return false;
    if (!ready) { result.loading = true; return false; }
    if (armed.failed()) { result.failed = true; return false; }
    return true;
  };

  try {
    if (armed) {
      const started = await race(armed.until(armed.started, b.probeMs));
      if (started === INTERRUPTED) return finish();
      if (started && !(await awaitDocument())) return finish();
    }
    const cap = short ? b.shortCapMs : b.capMs;
    let deadline = now() + cap;
    const quietOnce = async () => {
      deadline = now() + cap;
      try {
        const probeElapsed = armed && !result.navigated ? Math.min(b.quietMs, now() - start) : 0;
        const outcome = await race(quiet(b.quietMs, cap, probeElapsed));
        if (outcome === INTERRUPTED) return false;
        result.quiet = !!outcome?.quiet;
      } catch (error) {
        if (signal?.aborted) throw error;
        result.quiet = false;
      }
      return true;
    };
    if (!(await quietOnce())) return finish();
    while (true) {
      if (armed && !result.navigated && armed.started()) {
        if (!(await awaitDocument())) return finish();
        if (!(await quietOnce())) return finish();
      }
      if (!pendingRequests || now() >= deadline || pendingRequests() <= 0) break;
      if ((await race(sleep(b.requestPollMs, signal))) === INTERRUPTED) break;
    }
    return finish();
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}
