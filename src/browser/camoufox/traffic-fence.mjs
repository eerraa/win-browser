export async function cancelPageInterception(rdp, targetId, responseId = null) {
  const cancelled = await rdp.chromeEval(`(() => {
    const { TargetRegistry } = ChromeUtils.importESModule('resource://gre/modules/juggler/TargetRegistry.js');
    const { PageNetwork } = ChromeUtils.importESModule('resource://gre/modules/juggler/NetworkObserver.js');
    const target = TargetRegistry.instance().targets().find(t => t.id() === ${JSON.stringify(targetId)});
    if (!target) return 'gone';
    const network = PageNetwork.forPageTarget(target);
    const response = network[Symbol.for('win-browser.fixture-response-break')];
    let responseClean = true;
    try { response?.release(); } catch { responseClean = false; }
    const throttle = Symbol.for('win-browser.fixture-download-throttle');
    network[throttle]?.destroy();
    delete network[throttle];
    const pending = network._interceptedRequests;
    if (typeof pending?.keys !== 'function' || !Number.isSafeInteger(pending.size)) return false;
    for (const id of pending.keys()) network.abortInterceptedRequest(id, 'NS_BINDING_ABORTED');
    network.disableRequestInterception();
    if (!responseClean) return false;
    const expected = ${JSON.stringify(responseId)};
    return expected !== null && network[Symbol.for('win-browser.fixture-response-released')] === expected ? 'released' : true;
  })()`);
  if (![true, 'released', 'gone'].includes(cancelled)) throw new Error('Could not confirm pending fixture requests were cancelled');
  return cancelled;
}

export async function watchFixtureResponse(rdp, targetId, requestId, endpoint, expiresAt) {
  const ready = await rdp.chromeEval(`(() => {
    const { TargetRegistry } = ChromeUtils.importESModule('resource://gre/modules/juggler/TargetRegistry.js');
    const { PageNetwork } = ChromeUtils.importESModule('resource://gre/modules/juggler/NetworkObserver.js');
    const registry = TargetRegistry.instance();
    const target = registry.targets().find(t => t.id() === ${JSON.stringify(targetId)});
    if (!target) return false;
    const network = PageNetwork.forPageTarget(target);
    const slot = Symbol.for('win-browser.fixture-response-break');
    const receipt = Symbol.for('win-browser.fixture-response-released');
    const id = ${JSON.stringify(requestId)};
    const request = network._interceptedRequests.get(id);
    const endpoint = ${JSON.stringify(endpoint)};
    if (!request || network[slot] || request.httpChannel.URI.spec !== endpoint || request.httpChannel.requestMethod !== 'GET') return false;
    const timer = Cc['@mozilla.org/timer;1'].createInstance(Ci.nsITimer);
    const topic = 'http-on-examine-response';
    let watching = true;
    function forget() {
      state.held = null;
      registry.off(TargetRegistry.Events.TargetDestroyed, onDestroy);
      delete network[slot];
      timer.cancel();
    }
    const state = { id, held: null, release(terminal = false) {
      if (network[slot] !== state) return;
      if (watching) {
        Services.obs.removeObserver(observe, topic);
        watching = false;
      }
      const held = state.held;
      try {
        if (held && held.isPending()) {
          held.resume();
          network[receipt] = id;
        }
      } catch (error) {
        if (!terminal) throw error;
        try { held.cancel(Cr.NS_BINDING_ABORTED); } finally { forget(); }
        return;
      }
      forget();
    }};
    function onDestroy(_event, closed) {
      if (closed === target) state.release(true);
    }
    function observe(channel) {
      if (channel !== request.httpChannel) return;
      const status = channel.responseStatus;
      if (channel.URI.spec !== endpoint || channel.requestMethod !== 'GET' || status < 200 || (status >= 300 && status < 400) ||
          !['application/json', 'text/plain'].includes(channel.contentType)) return;
      let consent;
      try { consent = channel.getResponseHeader('X-WB-Fixture-Break'); } catch { return; }
      if (consent !== 'response') return;
      channel.suspend();
      state.held = channel;
      Services.obs.removeObserver(observe, topic);
      watching = false;
    }
    Services.obs.addObserver(observe, topic);
    registry.on(TargetRegistry.Events.TargetDestroyed, onDestroy);
    delete network[receipt];
    network[slot] = state;
    try {
      timer.initWithCallback(() => state.release(true), Math.max(1, ${JSON.stringify(expiresAt)} - Date.now()), Ci.nsITimer.TYPE_ONE_SHOT);
      network.resumeInterceptedRequest(id);
    } catch (error) { state.release(); throw error; }
    return true;
  })()`);
  if (ready !== true) throw new Error('Could not attach the response breakpoint to the selected fixture request');
}

export async function fixtureResponseHeld(rdp, targetId, requestId) {
  const held = await rdp.chromeEval(`(() => {
    const { TargetRegistry } = ChromeUtils.importESModule('resource://gre/modules/juggler/TargetRegistry.js');
    const { PageNetwork } = ChromeUtils.importESModule('resource://gre/modules/juggler/NetworkObserver.js');
    const target = TargetRegistry.instance().targets().find(t => t.id() === ${JSON.stringify(targetId)});
    const state = target && PageNetwork.forPageTarget(target)[Symbol.for('win-browser.fixture-response-break')];
    return Boolean(state?.id === ${JSON.stringify(requestId)} && state.held);
  })()`);
  return held === true;
}

export async function throttleFixtureDownload(rdp, targetId, requestId, endpoint, bytesPerSecond) {
  const applied = await rdp.chromeEval(`(() => {
    const { TargetRegistry } = ChromeUtils.importESModule('resource://gre/modules/juggler/TargetRegistry.js');
    const { PageNetwork } = ChromeUtils.importESModule('resource://gre/modules/juggler/NetworkObserver.js');
    const { NetworkThrottleManager } = ChromeUtils.importESModule('resource://devtools/shared/network-observer/NetworkThrottleManager.sys.mjs');
    const target = TargetRegistry.instance().targets().find(t => t.id() === ${JSON.stringify(targetId)});
    if (!target) return false;
    const network = PageNetwork.forPageTarget(target);
    const id = ${JSON.stringify(requestId)};
    const request = network._interceptedRequests.get(id);
    if (!request || request.httpChannel.URI.spec !== ${JSON.stringify(endpoint)} || request.httpChannel.requestMethod !== 'GET') return false;
    const slot = Symbol.for('win-browser.fixture-download-throttle');
    if (network[slot]) return false;
    const rate = ${JSON.stringify(bytesPerSecond)};
    const manager = new NetworkThrottleManager({ latencyMean: 0, latencyMax: 0, downloadBPSMean: rate, downloadBPSMax: rate,
      uploadBPSMean: 0, uploadBPSMax: 0 });
    network[slot] = manager;
    manager.manage(request.httpChannel.QueryInterface(Ci.nsITraceableChannel));
    network.resumeInterceptedRequest(id);
    return true;
  })()`);
  if (applied !== true) throw new Error('Fixture download throttle was not confirmed');
}
