import { RUN_BOUNDS } from '../../shared/contract.mjs';

export function hostRunOptions(args, tabId, caller, signal, pages) {
  return {
    script: args.script,
    tabId,
    timeoutMs: args.timeoutMs ?? RUN_BOUNDS.defaultMs,
    caller: {
      sessionId: caller.sessionId, callId: caller.callId, signal,
      assertLive: () => caller.assertLive(),
      requestOwner: { caller, signal },
    },
    tabState: id => {
      const page = pages.get(id);
      return page && !page.closed && page.owner === caller.sessionId
        ? { paused: page.paused, mode: page.presentation.mode }
        : null;
    },
  };
}
