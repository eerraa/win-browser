// Modified from Mixdog 1.3.4 (968ee089, Apache-2.0) by win-browser; changes: THIRD_PARTY_NOTICES.md.

const CDP_REQUEST_TIMEOUT_MS = 15_000;

const EXECUTION_METHODS = new Set(['Runtime.evaluate', 'Runtime.callFunctionOn']);
const CLEANUP_METHODS = new Set([
  'Runtime.terminateExecution',
  'Runtime.releaseObject',
  'Runtime.releaseObjectGroup',
  'Page.handleJavaScriptDialog',
  'Fetch.fulfillRequest',
  'Fetch.failRequest',
  'Fetch.continueRequest',
  'Fetch.continueResponse',
]);
const CLEANUP_TIMEOUT_MS = 2_000;

export function createBrowserCdpExecution(host) {
  const settling = new WeakMap();
  const inFlight = new WeakMap();

  function endSession(guest, sessionId) {
    const sessions = inFlight.get(guest);
    const pending = sessions?.get(sessionId);
    if (!sessions || !pending) return;
    sessions.delete(sessionId);
    for (const end of pending) end(new Error('Inspected target navigated or closed (frame target detached)'));
  }

  function send(guest, cdp, method, params, sessionId) {
    const sent = cdp.sendCommand(method, params, sessionId);
    if (!sessionId) return sent;
    let sessions = inFlight.get(guest);
    if (!sessions) {
      sessions = new Map();
      inFlight.set(guest, sessions);
    }
    let pending = sessions.get(sessionId);
    if (!pending) {
      pending = new Set();
      sessions.set(sessionId, pending);
    }
    const owners = sessions;
    const group = pending;
    let end;
    const ended = new Promise((_resolve, reject) => {
      end = reject;
    });
    group.add(end);
    return Promise.race([sent, ended]).finally(() => {
      group.delete(end);
      if (!group.size && owners.get(sessionId) === group) owners.delete(sessionId);
    });
  }

  async function waitForIdle(guest, signal) {
    signal?.throwIfAborted();
    for (;;) {
      const barrier = settling.get(guest);
      if (!barrier) return;
      await host.bounded(
        barrier,
        CLEANUP_TIMEOUT_MS,
        'browser execution cleanup is pending; wait or reload the page before retrying',
        signal
      );
      signal?.throwIfAborted();
    }
  }

  async function sendCdp(
    guest,
    cdp,
    method,
    params = {},
    timeoutMs = CDP_REQUEST_TIMEOUT_MS,
    signal,
    sessionId,
    beforeDispatch
  ) {
    signal?.throwIfAborted();
    if (!CLEANUP_METHODS.has(method)) {
      while (settling.has(guest)) await waitForIdle(guest, signal);
    }
    signal?.throwIfAborted();
    beforeDispatch?.();
    const dispatch = send(guest, cdp, method, params, sessionId);
    let interrupted = false;
    const interrupt = () => {
      if (interrupted) return;
      interrupted = true;
      const previous = settling.get(guest);
      const terminate =
        EXECUTION_METHODS.has(method) && !host.awaitingDialog?.(guest)
          ? Promise.resolve()
              .then(() =>
                host.bounded(
                  send(guest, cdp, 'Runtime.terminateExecution', {}, sessionId),
                  CLEANUP_TIMEOUT_MS,
                  'browser execution termination'
                )
              )
              .catch((error) => {
                host.diagnostic(guest, `CDP execution cleanup: ${String(error)}`);
              })
          : Promise.resolve();
      const barrier = Promise.allSettled([previous, dispatch, terminate]).then(() => undefined);
      settling.set(guest, barrier);
      void barrier.then(() => {
        if (settling.get(guest) === barrier) settling.delete(guest);
      });
    };
    signal?.addEventListener('abort', interrupt, { once: true });
    if (signal?.aborted) interrupt();
    try {
      return await host.bounded(dispatch, timeoutMs, `CDP ${method}`, signal, () => {
        interrupt();
        host.diagnostic(guest, `CDP ${method} timed out`);
      });
    } finally {
      signal?.removeEventListener('abort', interrupt);
    }
  }

  return { sendCdp, waitForIdle, endSession };
}
