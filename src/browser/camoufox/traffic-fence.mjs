function editFixtureResponse(channel, endpoint, edit) {
  const header = name => {
    try { return channel.getResponseHeader(name); } catch { return ''; }
  };
  const requestHeader = name => {
    try { return channel.getRequestHeader(name); } catch { return ''; }
  };
  const requestCookie = requestHeader('Cookie');
  if (requestHeader('Authorization') || requestHeader('Proxy-Authorization') || requestHeader('X-Api-Key')
    || (requestCookie && !['wb_fixture_sample=baseline', 'wb_fixture_sample=alternate'].includes(requestCookie))) return false;
  const path = new URL(endpoint).pathname;
  const sample = value => 'wb_fixture_sample=' + value + '; Path=' + path + '; SameSite=Strict; HttpOnly';
  const cookie = header('Set-Cookie');
  if (channel.URI.spec !== endpoint || !channel.isPending() || header('X-WB-Fixture-Edit') !== 'data-v1'
    || header('Cache-Control').toLowerCase() !== 'no-store' || header('X-Content-Type-Options').toLowerCase() !== 'nosniff'
    || [204, 205, 206].includes(channel.responseStatus) || header('Content-Range') || header('Content-Disposition')
    || !['text/plain', 'application/json'].includes(channel.contentType)
    || (edit.sampleCookie && !/^\/[a-z0-9/_-]+$/i.test(path))
    || (cookie && cookie !== sample('baseline')) || (edit.sampleCookie && cookie !== sample('baseline'))) return false;
  const replacement = edit.body === undefined ? null : new TextEncoder().encode(edit.body);
  if (replacement) {
    if (header('Content-Encoding') || !['', 'utf-8'].includes(channel.contentCharset.toLowerCase())
      || (channel.contentLength >= 0 && channel.contentLength !== replacement.length)) return false;
    if (channel.contentType === 'application/json') {
      try { JSON.parse(edit.body); } catch { return false; }
    }

    const listener = {
      QueryInterface: ChromeUtils.generateQI(['nsIStreamListener']),
      onStartRequest(request) { original.onStartRequest(request); },
      onDataAvailable(_request, input, _offset, count) {
        const stream = Cc['@mozilla.org/binaryinputstream;1'].createInstance(Ci.nsIBinaryInputStream);
        stream.setInputStream(input);
        while (count > 0) {
          const size = Math.min(count, 8192);
          stream.readBytes(size);
          count -= size;
        }
      },
      onStopRequest(request, status) {
        try {
          if (Components.isSuccessCode(status) && replacement.length) {
            const input = Cc['@mozilla.org/io/arraybuffer-input-stream;1'].createInstance(Ci.nsIArrayBufferInputStream);
            input.setData(replacement.buffer, 0, replacement.length);
            original.onDataAvailable(request, input, 0, replacement.length);
          }
        } catch { status = Cr.NS_ERROR_FAILURE; }
        original.onStopRequest(request, status);
      },
    };
    const original = channel.QueryInterface(Ci.nsITraceableChannel).setNewListener(listener);
  }
  if (edit.status !== undefined) {
    const reason = { 200: 'OK', 202: 'Accepted', 400: 'Bad Request', 404: 'Not Found', 422: 'Unprocessable Content',
      500: 'Internal Server Error', 503: 'Service Unavailable' };
    channel.setResponseStatus(edit.status, reason[edit.status]);
  }
  if (edit.label) channel.setResponseHeader('X-WB-Fixture-Label', edit.label, false);
  if (edit.sampleCookie) channel.setResponseHeader('Set-Cookie', sample(edit.sampleCookie), false);
  return true;
}

export async function cancelPageInterception(rdp, targetId, responseId = null, edit = null) {
  const cancelled = await rdp.chromeEval(`(() => {
    const { TargetRegistry } = ChromeUtils.importESModule('resource://gre/modules/juggler/TargetRegistry.js');
    const { PageNetwork } = ChromeUtils.importESModule('resource://gre/modules/juggler/NetworkObserver.js');
    const target = TargetRegistry.instance().targets().find(t => t.id() === ${JSON.stringify(targetId)});
    if (!target) return 'gone';
    const network = PageNetwork.forPageTarget(target);
    const response = network[Symbol.for('win-browser.fixture-response-break')];
    let responseClean = true;
    const expected = ${JSON.stringify(responseId)};
    const edit = ${JSON.stringify(edit)};
    if (edit && response?.id === expected && response.held && Date.now() < response.expiresAt) {
      response.disposition = 'uncertain';
      try {
        response.disposition = response.edit(edit) ? 'edited' : 'declined';
      } catch {
        response.cancelBeforeRelease = true;
      }
    }
    try { response?.release(); } catch { responseClean = false; }
    const throttle = Symbol.for('win-browser.fixture-download-throttle');
    network[throttle]?.destroy();
    delete network[throttle];
    const pending = network._interceptedRequests;
    if (typeof pending?.keys !== 'function' || !Number.isSafeInteger(pending.size)) return false;
    for (const id of pending.keys()) network.abortInterceptedRequest(id, 'NS_BINDING_ABORTED');
    network.disableRequestInterception();
    if (!responseClean) return false;
    if (expected !== null && network[Symbol.for('win-browser.fixture-response-released')] === expected) {
      return network[Symbol.for('win-browser.fixture-response-disposition')] ?? 'released';
    }
    return true;
  })()`);
  if (![true, 'released', 'gone', 'edited', 'declined', 'uncertain'].includes(cancelled)) throw new Error('Could not confirm pending fixture requests were cancelled');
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
    const state = { id, held: null, expiresAt: ${JSON.stringify(expiresAt)},
      edit(args) { return (${editFixtureResponse.toString()})(state.held, endpoint, args); },
      release(terminal = false) {
        if (network[slot] !== state) return;
        if (watching) {
          Services.obs.removeObserver(observe, topic);
          watching = false;
        }
        const held = state.held;
        try {
          if (held && held.isPending()) {
            if (state.cancelBeforeRelease) held.cancel(Cr.NS_BINDING_ABORTED);
            held.resume();
            network[receipt] = id;
            network[Symbol.for('win-browser.fixture-response-disposition')] = state.disposition;
          }
        } catch (error) {
          if (!terminal) throw error;
          try { held.cancel(Cr.NS_BINDING_ABORTED); } finally { forget(); }
          return;
        }
        forget();
      },
    };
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
