// Modified from Mixdog 1.3.4 (968ee089, Apache-2.0) by win-browser; changes: THIRD_PARTY_NOTICES.md.

import { pause } from '../../shared/async.mjs';

export class BrowserActionabilityError extends Error {
  constructor(message, reason) {
    super(message);
    this.reason = reason;
    this.name = 'BrowserActionabilityError';
  }
}

export async function waitForBrowserActionable(probe, signal, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const result = await probe();
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof BrowserActionabilityError)) throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw error;
      await pause(Math.min(100, remaining), signal);
    }
  }
}
