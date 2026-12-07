export async function cancelPageInterception(rdp, targetId) {
  const cancelled = await rdp.chromeEval(`(() => {
    const { TargetRegistry } = ChromeUtils.importESModule('resource://gre/modules/juggler/TargetRegistry.js');
    const { PageNetwork } = ChromeUtils.importESModule('resource://gre/modules/juggler/NetworkObserver.js');
    const target = TargetRegistry.instance().targets().find(t => t.id() === ${JSON.stringify(targetId)});
    if (!target) return true;
    const network = PageNetwork.forPageTarget(target);
    const throttle = Symbol.for('win-browser.fixture-download-throttle');
    network[throttle]?.destroy();
    delete network[throttle];
    const pending = network._interceptedRequests;
    if (typeof pending?.keys !== 'function' || !Number.isSafeInteger(pending.size)) return false;
    for (const id of pending.keys()) network.abortInterceptedRequest(id, 'NS_BINDING_ABORTED');
    network.disableRequestInterception();
    return true;
  })()`);
  if (cancelled !== true) throw new Error('Could not confirm pending fixture requests were cancelled');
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
