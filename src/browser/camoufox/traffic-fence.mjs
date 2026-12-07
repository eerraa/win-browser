export async function cancelPageInterception(rdp, targetId) {
  const cancelled = await rdp.chromeEval(`(() => {
    const { TargetRegistry } = ChromeUtils.importESModule('resource://gre/modules/juggler/TargetRegistry.js');
    const { PageNetwork } = ChromeUtils.importESModule('resource://gre/modules/juggler/NetworkObserver.js');
    const target = TargetRegistry.instance().targets().find(t => t.id() === ${JSON.stringify(targetId)});
    if (!target) return true;
    const network = PageNetwork.forPageTarget(target);
    const pending = network._interceptedRequests;
    if (typeof pending?.keys !== 'function' || !Number.isSafeInteger(pending.size)) return false;
    for (const id of pending.keys()) network.abortInterceptedRequest(id, 'NS_BINDING_ABORTED');
    network.disableRequestInterception();
    return true;
  })()`);
  if (cancelled !== true) throw new Error('Could not confirm pending fixture requests were cancelled');
}
