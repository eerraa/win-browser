import { inspectTraffic } from '../devtools/inspection.mjs';
import { DEVTOOLS_LIMITS } from '../devtools/limits.mjs';
import {
  INSPECT_ELEMENT, inspectNode, pageRead, performanceSnapshot, responseBody, selectElement,
} from '../devtools/reads.mjs';
import { composeModel } from '../perception/model.mjs';
import { quote } from '../perception/render.mjs';
import { fail, matchesTarget } from '../../shared/contract.mjs';
import {
  buildDialogFirst, buildUnobserved, clipText, drainPageSignals, failStaleRef, lookupLiveRef, presentModel,
  resolveFrameRef, retirePerceivedRefs, waitForCondition,
} from '../common/host-common.mjs';

export class PageObservation {
  #snapshotSequence = 0;

  constructor(connection) {
    this.connection = connection;
    this.host = connection.host;
  }

  async devtoolsRead(p, args, caller, signal) {
    if (args.inspection) {
      const inspection = await inspectTraffic(p, args, caller, signal, () => this.connection.registry.owned(p.id, caller, signal));
      return { tabId: p.id, sessionId: p.profile.id, sessionName: p.profile.name, disposition: 'observed', ...inspection };
    }
    if (args.action === 'console' && args.expression === undefined) return { tabId: p.id, ...p.devtools.consoleRows(args) };
    if (args.action === 'network' && args.id === undefined) return { tabId: p.id, ...p.devtools.networkRows(args) };
    if (args.action === 'network' && !args.body) return { tabId: p.id, ...p.devtools.detail(args.id) };
    if (p.dialog) return this.dialogFirst(p, caller, args.action);
    if (!p.connected) fail('DEBUGGER_DISCONNECTED', 'Browser debugger disconnected; observe to reconnect');
    const generation = p.presentation.generation;
    const frameId = args.frame ? this.frameOf(p, args.frame).id : undefined;
    if (args.action === 'console') await this.assertNoSensitive(p, frameId ? p.driver.frames.get(frameId) : await this.rootFrame(p));
    let result;
    if (args.action === 'network') {
      const limit = args.limit ?? DEVTOOLS_LIMITS.chars;
      result = p.devtools.detail(args.id).ty === 'websocket' ? p.devtools.wsFrames(args.id, limit)
        : await responseBody(p.driver, p.devtools.bodyTarget(args.id), limit, signal);
    } else if (args.action === 'console') {
      result = await pageRead(p.driver, { expression: args.expression, frameId, limit: args.limit }, signal);
    } else {
      result = await performanceSnapshot(p.driver, signal);
    }
    this.connection.registry.owned(p.id, caller, signal);
    p.presentation.assertObservable();
    if (p.presentation.generation !== generation) fail('PRESENTATION_CHANGED', 'Presentation changed during the DevTools read; read again');
    return { tabId: p.id, ...result };
  }

  async assertNoSensitive(p, frame) {
    if (!frame) fail('STALE_FRAME', 'The frame is not available; observe again');
    const refuse = reason => fail('SENSITIVE_PRESENT', reason, { requestedInputDispatched: false });
    const pages = [...this.connection.registry.pages.values()].filter(q => !q.closed && q.profile === p.profile);
    if (pages.some(q => (q.presentation?.mode ?? 'automation') !== 'automation')) {
      refuse('A window of this profile is under the person\'s control; page code is not run until control returns');
    }
    for (const q of pages) {
      if (q.driver && await q.driver.sensitivePresent(frame.origin, q === p)) {
        refuse('A filled sensitive field is in a same-origin frame or window; page code is not run until it is submitted or cleared');
      }
    }
  }

  async #inspect(p, args, caller, signal) {
    let frame, objectId, located;
    if (args.ref) {
      ({ frame, objectId } = await this.connection.actions.validate(p, { action: 'inspect', ref: args.ref }, caller, signal));
      located = { ref: args.ref };
    } else {
      const frameId = args.target.frame ? this.frameOf(p, args.target.frame).id : undefined;
      ({ frame, objectId } = await selectElement(p.driver, { selector: args.target.selector, frameId }));
      located = { selector: args.target.selector, frame: args.target.frame };
    }
    try {
      const node = await p.driver.callOn(frame, objectId, INSPECT_ELEMENT, [args.values ?? []]);
      const css = await inspectNode(p.driver, p.devtools, frame, objectId);
      this.connection.registry.owned(p.id, caller, signal);
      return { tabId: p.id, ...located, ...node, ...css };
    } finally { await p.driver.release(frame, objectId); }
  }

  unobserved(p, args, cause, state = {}, caller = null) {
    return buildUnobserved(p, args, cause, state, caller, { signals: this.connection.signals, nativeRequests: this.host.nativeRequests });
  }

  plain(p, action, text) {
    return { action, disposition: 'executed', tabId: p.id, text };
  }

  dialogFirst(p, caller, action) {
    return buildDialogFirst(p, caller, action, { nativeRequests: this.host.nativeRequests });
  }

  #drainSignals(p, caller, header = false) {
    return drainPageSignals(p, caller, { signals: this.connection.signals, nativeRequests: this.host.nativeRequests, header });
  }

  async read(p, args, caller, signal) {
    if (args.action === 'inspect') return this.#inspect(p, args, caller, signal);
    if (args.action === 'read' && (args.ref || args.target)) {
      const target = await this.connection.actions.validate(p, args, caller, signal);
      try {
        const value = await p.driver.callOn(target.frame, target.objectId, `function() {
          const s = globalThis.__independentState;
          if (!s || s.sensitive(this)) return {text:'', value:null, sensitive:true};
          const read = s.maskedText(this);
          return {text:read.text.slice(0,12000), sensitive:read.masked,
            value:!read.masked && typeof this.value==='string'?this.value.slice(0,12000):null};
        }`);
        const lines = [`text ${quote(value.text)}`];
        if (value.sensitive) lines.push('sensitive (value withheld)');
        else if (value.value !== null) lines.push(`value ${quote(value.value)}`);
        return { action: 'read', disposition: 'observed', tabId: p.id, ref: target.ref,
          text: [...this.#drainSignals(p, caller), ...lines].join('\n') };
      } finally { await p.driver.release(target.frame, target.objectId).catch(() => {}); }
    }
    let met = true;
    if (args.wait) met = await this.#wait(p, args.wait, caller, signal);
    const model = await this.perceive(p, caller, signal);
    if (args.after) {
      return this.present(p, model, caller, { action: args.after, disposition: 'executed', tabId: p.id }, { snapshot: 'diff' });
    }
    return this.present(p, model, caller, {
      action: args.action, disposition: 'observed', tabId: p.id, code: met ? undefined : 'WAIT_TIMEOUT',
    }, { observe: args.action === 'read' ? { mode: 'text' } : args, screenshot: args.screenshot === true });
  }

  #wait(p, wait, caller, signal) {
    return waitForCondition(p, wait, caller, signal, {
      assertOwned: () => this.connection.registry.owned(p.id, caller, signal),
      getUrl: () => p.contents.getURL(),
      textIncludes: query => p.driver.textIncludes(query),
    });
  }

  async perceive(p, caller, signal, returning = false) {
    if (caller) this.connection.registry.owned(p.id, caller, signal);
    else if (p.closed || this.connection.closed || this.connection.revoking) fail('CONNECTION_CLOSED', 'Page closed during trusted return');
    signal?.throwIfAborted();
    p.presentation.assertObservable(returning);
    const generation = p.presentation.generation;
    const frames = await p.driver.snapshot();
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
    p.modelFresh = { generation, url: p.contents.getURL(), at: Date.now() };
    return model;
  }

  present(p, model, caller, result, options = {}) {
    return presentModel(p, model, caller, result, options, {
      refs: this.connection.refs, signals: this.connection.signals, nativeRequests: this.host.nativeRequests, pages: this.connection.registry.pages,
      nextSnapshotId: () => `s${++this.#snapshotSequence}`,
      takeScreenshot: (tab, tabModel, snapId) => this.#screenshot(tab, tabModel, snapId),
    });
  }

  async #screenshot(p, model, snapshotId) {
    const root = await this.rootFrame(p);
    const image = await this.captureImage(p);
    const after = await p.driver.viewport(root);
    const checkpoint = model.frames.get(model.rootId).checkpoint;
    const { w, h } = model.viewport;
    p.shot = after?.documentId === checkpoint.documentId && after.w === w && after.h === h
      && after.x === checkpoint.x && after.y === checkpoint.y
      ? { snapshotId, image, documentId: checkpoint.documentId, w, h, x: checkpoint.x, y: checkpoint.y, generation: p.presentation.generation }
      : null;
    const size = image.getSize();
    const scaled = size.width === w && size.height === h ? image : image.resize({ width: w, height: h, quality: 'good' });
    return { mimeType: 'image/png', data: scaled.toPNG().toString('base64'), width: w, height: h };
  }

  async captureImage(p) {
    await p.driver.presented();
    let image;
    try { image = await p.contents.capturePage(undefined, { stayHidden: true, stayAwake: true }); } catch { image = null; }
    if (!image || image.isEmpty()) fail('CAPTURE_FAILED', 'Browser image capture failed; observe again without replaying input');
    return image;
  }

  async rootFrame(p) {
    const root = (await p.driver.refresh()).find(frame => !frame.parentId);
    if (!root) fail('STALE_FRAME', 'The root frame is not available; observe again');
    return root;
  }

  liveRef(p, ref) {
    return lookupLiveRef(p, ref, { refs: this.connection.refs, pages: this.connection.registry.pages });
  }

  staleRef(p, entry, reason) {
    return failStaleRef(p, entry, reason, { refs: this.connection.refs });
  }

  frameOf(p, ref) {
    return resolveFrameRef(p, ref, { refs: this.connection.refs, pages: this.connection.registry.pages });
  }

  async targetEntry(p, target, caller, signal) {
    const model = await this.perceive(p, caller, signal);
    const frameId = target.frame ? this.frameOf(p, target.frame).id : undefined;
    let matches = model.items.filter(item => item.id !== undefined && ['i', 'c', 'f', 'l', 'm'].includes(item.kind)
      && matchesTarget({ role: item.role, name: item.name, frameId: item.frameId }, { ...target, frameId }));
    if (target.selector) {
      const selected = [];
      for (const item of matches) {
        const frame = p.driver.frames.get(item.frameId);
        if (!frame) continue;
        const objectId = await p.driver.resolveObject(frame, item.id, item.documentId);
        try {
          if (await p.driver.callOn(frame, objectId, 'function(selector){return this.matches(selector)}', [target.selector])) selected.push(item);
        } finally { await p.driver.release(frame, objectId); }
      }
      matches = selected;
    }
    const generation = p.presentation.generation;
    const refFor = item => this.connection.refs.ref({ tabId: p.id, frameId: item.frameId, documentId: item.documentId, id: item.id,
      role: item.role, name: item.name, generation });
    if (matches.length !== 1) {
      const shown = (matches.length ? matches : []).slice(0, 10);
      fail(matches.length ? 'AMBIGUOUS_TARGET' : 'TARGET_NOT_FOUND',
        matches.length ? `${matches.length} elements match; act on one ref` : 'No element matches; observe or use find',
        { candidates: shown.map(item => `${refFor(item)} ${item.role}${item.name ? ` ${quote(clipText(item.name, 60))}` : ''}`) });
    }
    return this.connection.refs.lookup(refFor(matches[0]));
  }
}
