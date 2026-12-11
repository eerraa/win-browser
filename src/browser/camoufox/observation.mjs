import { inspectTraffic } from '../devtools/inspection.mjs';
import { DEVTOOLS_LIMITS } from '../devtools/limits.mjs';
import { responseBody } from '../devtools/reads.mjs';
import { composeModel } from '../perception/model.mjs';
import { quote } from '../perception/render.mjs';
import { fail, matchesTarget } from '../../shared/contract.mjs';
import {
  assertDescribedRef, buildDialogFirst, buildUnobserved, clipText, drainPageSignals, failStaleRef,
  lookupLiveRef, presentModel, resolveFrameRef, retirePerceivedRefs, waitForCondition,
} from '../common/host-common.mjs';

const L = DEVTOOLS_LIMITS;

export class PageObservation {
  #nextSnapshot;

  constructor(connection) {
    this.#nextSnapshot = connection.newHandleSequence();
    this.connection = connection;
    this.host = connection.host;
  }

  async perceive(p, caller, signal, returning = false) {
    if (caller) this.connection.registry.owned(p.id, caller, signal);
    else if (p.closed || this.connection.closed || this.connection.revoking) fail('CONNECTION_CLOSED', 'Page closed during trusted return');
    signal?.throwIfAborted();
    p.presentation.assertObservable(returning);
    const generation = p.presentation.generation;
    const frames = await p.driver.snapshot({}, signal);
    let model;
    try { model = composeModel(frames); } catch (error) {
      fail(error.code ?? 'ROOT_UNAVAILABLE', 'The page root document could not be read; observe again (no input was replayed)');
    }
    if (caller) this.connection.registry.owned(p.id, caller, signal);
    signal?.throwIfAborted();
    p.presentation.assertObservable(returning);
    if (p.presentation.generation !== generation) fail('PRESENTATION_CHANGED', 'Presentation changed during observation');
    retirePerceivedRefs(p, model, generation, { refs: this.connection.refs });
    p.model = model;
    const prevUrl = p.currentUrl, prevTitle = p.currentTitle;
    p.currentUrl = model.url || p.currentUrl;
    p.currentTitle = model.title || p.currentTitle;
    p.modelFresh = { generation, url: p.currentUrl, at: Date.now() };
    if (p.currentUrl !== prevUrl || p.currentTitle !== prevTitle) this.connection.control.syncControlBar(p.runtime);
    return model;
  }

  #drainSignals(p, caller, header = false) {
    return drainPageSignals(p, caller, { signals: this.connection.signals, nativeRequests: this.host.nativeRequests, header });
  }

  present(p, model, caller, result, opts = {}) {
    return presentModel(p, model, caller, result, opts, {
      refs: this.connection.refs,
      signals: this.connection.signals,
      nativeRequests: this.host.nativeRequests,
      pages: this.connection.registry.pages,
      nextSnapshotId: () => `s${this.#nextSnapshot()}`,
      takeScreenshot: (page, m, sid) => this.#screenshot(page, m, sid),
    });
  }

  async #screenshot(p, model, snapshotId) {
    const checkpoint = model.frames.get(model.rootId).checkpoint;
    const shot = await p.driver.screenshot(undefined, checkpoint);
    const after = await p.driver.viewport();
    const { w, h } = model.viewport;
    p.shot = after?.documentId === checkpoint.documentId && after.w === w && after.h === h
      && after.x === checkpoint.x && after.y === checkpoint.y
      ? { snapshotId, buffer: shot.buffer, documentId: checkpoint.documentId, w, h, x: checkpoint.x, y: checkpoint.y, generation: p.presentation.generation }
      : null;
    return { mimeType: 'image/png', data: shot.data, width: w, height: h };
  }

  liveRef(p, ref) {
    return lookupLiveRef(p, ref, { refs: this.connection.refs, pages: this.connection.registry.pages });
  }

  staleRef(p, entry, reason) {
    failStaleRef(p, entry, reason, { refs: this.connection.refs });
  }

  frameOf(p, ref) {
    return resolveFrameRef(p, ref, { refs: this.connection.refs, pages: this.connection.registry.pages });
  }

  async targetEntry(p, target, caller, signal) {
    const model = await this.perceive(p, caller, signal);
    const frameId = target.frame ? this.frameOf(p, target.frame).frameId : undefined;
    let matches = model.items.filter(item => item.id !== undefined && ['i', 'c', 'f', 'l', 'm'].includes(item.kind)
      && matchesTarget({ role: item.role, name: item.name, frameId: item.frameId }, { ...target, frameId }));
    if (target.selector) {
      const selected = [];
      for (const item of matches) {
        const frame = p.driver.frames.get(item.frameId);
        if (!frame) continue;
        const resolved = await p.driver.resolveObject(frame.frameId, item.id, item.documentId, signal).catch(() => null);
        if (!resolved) continue;
        try {
          if (await p.driver.callOn(resolved.frame, resolved.objectId, 'function(selector){return this.matches(selector)}', [target.selector], true, signal)) {
            selected.push(item);
          }
        } finally {
          p.driver.disposeObject(resolved.frame, resolved.objectId);
        }
      }
      matches = selected;
    }
    const generation = p.presentation.generation;
    const refFor = item => this.connection.refs.ref({
      tabId: p.id, frameId: item.frameId, documentId: item.documentId, id: item.id,
      role: item.role, name: item.name, generation,
    });
    if (matches.length !== 1) {
      const shown = matches.slice(0, 10);
      fail(matches.length ? 'AMBIGUOUS_TARGET' : 'TARGET_NOT_FOUND',
        matches.length ? `${matches.length} elements match; act on one ref` : 'No element matches; observe or use find',
        { candidates: shown.map(item => `${refFor(item)} ${item.role}${item.name ? ` ${quote(clipText(item.name, 60))}` : ''}`) });
    }
    return this.connection.refs.lookup(refFor(matches[0]));
  }

  async assertNoSensitive(p, frameId, signal) {
    const privateWin = this.connection.registry.ownerPages(p.owner).find(q => q.profile === p.profile && q.presentation.mode !== 'automation');
    if (privateWin) {
      fail('SENSITIVE_PRESENT', `Page code is refused while ${privateWin.id} of this profile is under human control`, { requestedInputDispatched: false });
    }
    const frame = frameId ? p.driver.frames.get(frameId) : p.driver.rootFrame();
    if (!frame) fail('STALE_FRAME', 'The frame is not available; observe again');
    const origin = frame.origin || '';
    for (const q of this.connection.registry.ownerPages(p.owner)) {
      if (q.profile !== p.profile) continue;
      if (!q.connected) fail('SENSITIVE_PRESENT', 'Cannot verify sibling window sensitive fields while disconnected', { requestedInputDispatched: false });
      const present = await q.driver.sensitivePresent(origin, signal);
      if (present) {
        fail('SENSITIVE_PRESENT', 'A sensitive field holds a value in a reachable same-origin document; clear it with fill text:"" or use ordinary actions', { requestedInputDispatched: false });
      }
    }
  }

  dialogFirst(p, caller, action) {
    return buildDialogFirst(p, caller, action, { nativeRequests: this.host.nativeRequests });
  }

  unobserved(p, args, cause, state = {}, caller = null) {
    return buildUnobserved(p, args, cause, state, caller, { signals: this.connection.signals, nativeRequests: this.host.nativeRequests });
  }

  async readLane(p, args, caller, signal) {
    if (args.action === 'inspect') {
      let info, located;
      if (args.ref) {
        const entry = this.liveRef(p, args.ref);
        const described = await p.driver.describe(entry.frameId, entry.id, entry.documentId, signal);
        assertDescribedRef(p, entry, described, { refs: this.connection.refs });
        info = await p.driver.inspectElement({ frameId: entry.frameId, id: entry.id, documentId: entry.documentId, values: args.values ?? [] }, signal);
        located = { ref: args.ref };
      } else {
        const frameId = args.target.frame ? this.frameOf(p, args.target.frame).frameId : undefined;
        info = await p.driver.inspectElement({ frameId, selector: args.target.selector, values: args.values ?? [] }, signal);
        located = { selector: args.target.selector, frame: args.target.frame };
      }
      this.connection.registry.owned(p.id, caller, signal);
      return { disposition: 'observed', tabId: p.id, sessionId: p.profile.id, sessionName: p.profile.name, ...located, ...info };
    }
    if (args.action === 'read' && (args.ref || args.target)) {
      const entry = args.ref ? this.liveRef(p, args.ref) : await this.targetEntry(p, args.target, caller, signal);
      const described = await p.driver.describe(entry.frameId, entry.id, entry.documentId, signal);
      assertDescribedRef(p, entry, described, { refs: this.connection.refs });
      const resolved = await p.driver.resolveObject(entry.frameId, entry.id, entry.documentId, signal);
      try {
        const value = await p.driver.callOn(resolved.frame, resolved.objectId, `function() {
          const s = globalThis.__independentState;
          if (!s || s.sensitive(this)) return { text: '', value: null, sensitive: true };
          const read = s.maskedText(this);
          return { text: read.text.slice(0, 12000), sensitive: read.masked,
            value: !read.masked && typeof this.value === 'string' ? this.value.slice(0, 12000) : null };
        }`, [], true, signal);
        const lines = [`text ${quote(value.text)}`];
        if (value.sensitive) lines.push('sensitive (value withheld)');
        else if (value.value !== null) lines.push(`value ${quote(value.value)}`);
        return {
          action: 'read', disposition: 'observed', tabId: p.id, ref: entry.ref,
          sessionId: p.profile.id, sessionName: p.profile.name,
          text: [...this.#drainSignals(p, caller), ...lines].join('\n'),
        };
      } finally {
        p.driver.disposeObject(resolved.frame, resolved.objectId);
      }
    }
    const met = args.wait
      ? await waitForCondition(p, args.wait, caller, signal, {
        assertOwned: () => this.connection.registry.owned(p.id, caller, signal),
        getUrl: () => p.driver.rootFrame()?.url || p.currentUrl,
        textIncludes: needle => p.driver.textIncludes(needle, signal),
      })
      : true;
    const model = await this.perceive(p, caller, signal);
    return this.present(p, model, caller, {
      action: args.action, disposition: 'observed', tabId: p.id,
      ...(met ? {} : { code: 'WAIT_TIMEOUT' }),
    }, { observe: args.action === 'read' ? { mode: 'text' } : args, screenshot: args.screenshot === true });
  }

  async devtoolsRead(args, caller, signal) {
    const { action } = args;
    const p = this.connection.registry.owned(args.tabId, caller, signal, false);
    p.presentation.assertObservable();
    if (args.inspection) {
      const inspection = await inspectTraffic(p, args, caller, signal, () => this.connection.registry.owned(p.id, caller, signal),
        (actor, side, status, active) => p.runtime?.rdp?.inspectNetworkHeaders?.(p.id, actor, side, status, active));
      return { tabId: p.id, sessionId: p.profile.id, sessionName: p.profile.name, disposition: 'observed', ...inspection };
    }
    if (action === 'console' && args.expression === undefined) {
      return { disposition: 'observed', tabId: p.id, sessionId: p.profile.id, sessionName: p.profile.name, ...p.devtools.consoleRows(args) };
    }
    if (action === 'network' && args.id === undefined) {
      return { disposition: 'observed', tabId: p.id, sessionId: p.profile.id, sessionName: p.profile.name, ...p.devtools.networkRows(args) };
    }
    if (action === 'network' && !args.body) {
      const rdpActor = p.devtools.rdpActorForEnrichment(args.id);
      const rdp = p.runtime?.rdp;
      if (rdpActor && rdp?.connected) {
        const [hdrs, reqBody] = await Promise.all([
          rdp.getNetworkHeaders(rdpActor, signal).catch(() => ({})),
          rdp.getNetworkPostData(rdpActor, signal).catch(() => undefined),
        ]);
        p.devtools.enrichRdp(args.id, { ...hdrs, reqBody });
      }
      return { disposition: 'observed', tabId: p.id, sessionId: p.profile.id, sessionName: p.profile.name, ...p.devtools.detail(args.id) };
    }
    if (p.dialog) return this.dialogFirst(p, caller, action);
    if (!p.connected) fail('DEBUGGER_DISCONNECTED', 'Browser disconnected; observe again');
    const generation = p.presentation.generation;
    let result;
    if (action === 'network') {
      const detail = p.devtools.detail(args.id);
      if (detail.ty === 'websocket') {
        result = p.devtools.wsFrames(args.id, args.limit ?? L.chars);
      } else {
        result = await responseBody(p.driver, p.devtools.bodyTarget(args.id), args.limit ?? L.chars, signal);
      }
    } else if (action === 'console') {
      if (p.paused) fail('AUTOMATION_PAUSED', `Automation paused: ${p.paused}`, { requestedInputDispatched: false });
      const frameId = args.frame ? this.frameOf(p, args.frame).frameId : undefined;
      await this.assertNoSensitive(p, frameId, signal);
      result = await p.driver.pageRead({ expression: args.expression, frameId, limit: args.limit ?? L.chars }, signal);
    } else {
      result = await p.driver.performanceSnapshot(signal);
    }
    this.connection.registry.owned(p.id, caller, signal);
    p.presentation.assertObservable();
    if (p.presentation.generation !== generation) fail('PRESENTATION_CHANGED', 'Presentation changed during the DevTools read; read again');
    return { disposition: 'observed', tabId: p.id, sessionId: p.profile.id, sessionName: p.profile.name, ...result };
  }
}
