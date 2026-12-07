import { BrowserActionabilityError, waitForBrowserActionable } from '../common/actionability.mjs';
import { createBrowserCdpExecution } from './cdp-execution.mjs';
import { ELEMENT_SEMANTICS } from '../perception/semantics.mjs';
import { browserRefPointExpression, BROWSER_STABLE_RECT } from '../perception/target-point.mjs';
import { bounded, pause } from '../../shared/async.mjs';
import { fail, freshId } from '../../shared/contract.mjs';
import { DEVTOOLS_LIMITS } from '../devtools/limits.mjs';
import { OWNER_STABLE, paintHoldingExpression } from '../common/host-common.mjs';
import { quote as quoteText } from '../perception/render.mjs';
import {
  actionTargetExpression, armGuardExpression, coveringExpression, describeExpression, disarmGuardExpression, hitExpression,
  inViewExpression, inspectTargetExpression, privatizeExpression,
  quietExpression, resolveExpression, sensitivePresentExpression, snapshotExpression, targetPointExpression,
  textIncludesExpression, viewportExpression, walkerInstallSource,
} from '../perception/walker.mjs';

const TARGET_TYPES = ['iframe', 'worker', 'shared_worker', 'service_worker'];
const PRESENT_TIMEOUT_MS = 3000;
const ACTIONABLE_MS = 2000;
const PAINT_HOLDING_MS = 700;
const PAINT_HOLDING_EXPRESSION = paintHoldingExpression(PAINT_HOLDING_MS);
export const FRAME_CAP = 50;
export const INPUT_CREDIT_MS = 500;
export const INPUT_BINDING = '__wbTrustedInput';
const WALKER_SOURCE = walkerInstallSource(ELEMENT_SEMANTICS);
const TREE_EVENTS = new Set(['Page.frameAttached', 'Page.frameNavigated', 'Page.frameDetached',
  'Runtime.executionContextsCleared', 'Target.attachedToTarget', 'Target.detachedFromTarget']);

export class FrameDriver {
  #dialogCleanup = new Set();
  #startupCleanup = new Map();
  #consoleEvents = new Map();
  #refreshFlight = null;
  #inputReady = new Set();
  #attachmentGeneration = 0;

  constructor(page, invalidate) {
    this.page = page;
    this.wc = page.contents;
    this.worldName = `independent-browser-${freshId()}`;
    this.evaluationWorldName = `independent-browser-evaluate-${freshId()}`;
    this.devtoolsWorldName = `independent-browser-devtools-${freshId()}`;
    this.pageWorlds = new Map();
    this.treeDirty = true;
    this.inputCredits = [];
    this.owners = new Map();
    this.frames = new Map();
    this.sessions = new Map();
    this.targets = new Map();
    this.pending = new Set();
    this.invalidate = invalidate;
    this.cdp = createBrowserCdpExecution({
      bounded, diagnostic: () => {}, awaitingDialog: () => !!page.dialog,
    });
    this.message = (_event, method, params, sessionId) => this.onMessage(method, params, sessionId);
    this.detached = () => {
      this.#attachmentGeneration++;
      this.#retireTargets(true);
      this.page.connected = false;
      this.invalidate('debugger-disconnected');
    };
  }

  isAttached() {
    return typeof this.wc.debugger.isAttached === 'function' ? this.wc.debugger.isAttached() : !!this.page.connected;
  }
  hasPendingCleanup() {
    return this.#dialogCleanup.size > 0 || this.pending.size > 0 || this.#startupCleanup.size > 0;
  }
  async start() {
    this.#attachmentGeneration++;
    this.wc.debugger.attach('1.3');
    this.wc.debugger.on('message', this.message);
    this.wc.debugger.on('detach', this.detached);
    await this.enable();
  }
  async reconnect(force = false) {
    this.assertNoDialogCleanup();
    if (force && typeof this.wc.debugger.isAttached === 'function' && this.wc.debugger.isAttached()
      && typeof this.wc.debugger.detach === 'function') {
      this.wc.debugger.detach();
    }
    this.#attachmentGeneration++;
    if (typeof this.wc.debugger.isAttached !== 'function' || !this.wc.debugger.isAttached()) this.wc.debugger.attach('1.3');
    this.#retireTargets(true);
    this.pageWorlds.clear();
    this.page.frameFailure = null;
    this.treeDirty = true;
    await this.enable();
  }
  detachForRecovery() {
    this.assertNoDialogCleanup();
    this.nativeMode = true;
    this.#attachmentGeneration++;
    if (typeof this.wc.debugger.isAttached === 'function' && this.wc.debugger.isAttached()
      && typeof this.wc.debugger.detach === 'function') {
      this.wc.debugger.detach();
    }
    this.#retireTargets(true);
    this.page.connected = false;
  }

  send(method, params = {}, sessionId, signal = this.actorSignal, beforeDispatch) {
    if (method === 'Page.handleJavaScriptDialog') {
      return this.nativeResponse(method, params, sessionId);
    }
    const release = (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased')
      || (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp');
    if (release) {
      this.beforeCleanupDispatch?.();
      return this.wc.debugger.sendCommand(method, params, sessionId);
    }
    const cleanup = ['Runtime.releaseObject', 'Runtime.releaseObjectGroup', 'Runtime.runIfWaitingForDebugger'].includes(method);
    const input = /^Input\./.test(method) || ['DOM.focus', 'DOM.setFileInputFiles', 'DOM.scrollIntoViewIfNeeded'].includes(method);
    const guard = beforeDispatch ?? (input ? this.beforeInputDispatch : undefined);
    return this.cdp.sendCdp(this.wc, this.wc.debugger, method, params, 15000,
      cleanup ? undefined : signal ?? undefined, sessionId,
      input || beforeDispatch ? () => { this.assertNoDialogCleanup(); guard?.(); } : undefined);
  }
  nativeResponse(method, params, sessionId, beforeDispatch) {
    beforeDispatch?.();
    return this.trackNativeResponse(this.wc.debugger.sendCommand(method, params, sessionId));
  }
  trackNativeResponse(actual) {
    this.#dialogCleanup.add(actual);
    const settled = () => this.#dialogCleanup.delete(actual);
    actual.then(settled, settled);
    return actual;
  }
  assertNoDialogCleanup() {
    if (this.#dialogCleanup.size) fail('DIALOG_CLEANUP_PENDING', 'A dispatched dialog response is still settling; do not replay it or start new input');
    if (this.pending.size || this.#startupCleanup.size) {
      fail('TARGET_STARTUP_PENDING', 'Owned target startup is still settling; input, native reveal and reconnection remain fenced');
    }
  }
  async waitForIdle(signal) {
    for (;;) {
      signal?.throwIfAborted();
      await this.cdp.waitForIdle(this.wc, signal);
      const actual = [...this.#dialogCleanup, ...this.pending, ...this.#startupCleanup.keys()];
      if (!actual.length) return;
      await bounded(Promise.allSettled(actual), 2000, 'Actual browser dialog or target startup cleanup is pending', signal);
    }
  }
  async enable(sessionId, replays = false) {
    const recording = this.#record(sessionId, sessionId === undefined ? 'page' : 'iframe', replays);
    await this.send('Page.enable', {}, sessionId, null);
    await this.send('Runtime.enable', {}, sessionId, null);
    await this.send('DOM.enable', {}, sessionId, null);
    await this.send('Page.setInterceptFileChooserDialog', { enabled: !this.nativeMode }, sessionId, null);
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: WALKER_SOURCE, worldName: this.worldName }, sessionId, null)
      .catch(() => {});
    await this.send('Runtime.addBinding', { name: INPUT_BINDING, executionContextName: this.worldName }, sessionId, null)
      .catch(() => {});
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: !this.nativeMode }, sessionId, null)
      .catch(error => { if (sessionId === undefined) throw error; });
    await this.#autoAttach(sessionId);
    await recording;
  }
  #record(sessionId, type, replays) {
    const recorder = this.page.devtools;
    if (!recorder) return Promise.resolve();
    const openInspectionStream = requestId => this.devtoolsCommand('Network.streamResourceContent', { requestId }, sessionId);
    return Promise.allSettled(recorder.attach(sessionId, type, replays, openInspectionStream).map(([method, params]) =>
      this.devtoolsCommand(method, params, sessionId, undefined, DEVTOOLS_LIMITS.enableMs)));
  }
  devtoolsFlush() {
    const generation = this.#attachmentGeneration;
    const targets = [...this.targets.entries()];
    return Promise.allSettled([
      this.devtoolsCommand('Runtime.getIsolateId', {}, undefined, undefined, DEVTOOLS_LIMITS.flushMs),
      ...targets.map(([sessionId, target]) =>
        this.devtoolsCommand('Runtime.getIsolateId', {}, sessionId, undefined, DEVTOOLS_LIMITS.flushMs)
          .catch(error => { this.#retireIfDead(sessionId, target, generation, error); throw error; })),
    ]);
  }
  devtoolsCommand(method, params = {}, sessionId, signal, timeoutMs = DEVTOOLS_LIMITS.commandMs) {
    signal?.throwIfAborted();
    let actual;
    try { actual = this.wc.debugger.sendCommand(method, params, sessionId); } catch (error) { actual = Promise.reject(error); }
    return bounded(actual, timeoutMs, `DevTools ${method}`, signal);
  }
  pageContext(frameId) {
    return this.pageWorlds.get(frameId);
  }
  #attachmentPolicy() {
    return {
      autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
      filter: [...TARGET_TYPES.map(type => ({ type, exclude: false })), { exclude: true }],
    };
  }
  async #autoAttach(sessionId) {
    await this.send('Target.setAutoAttach', this.#attachmentPolicy(), sessionId, null);
  }
  #currentTarget(target) {
    return !this.page.closed && this.targets.get(target.sessionId) === target;
  }
  #workerControl(target, method) {
    if (!this.#currentTarget(target) || target.type === 'iframe'
      || !['Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger'].includes(method)) {
      fail('TARGET_SESSION_ENDED', 'Worker startup control requires its current owned session');
    }
    const params = method === 'Target.setAutoAttach' ? this.#attachmentPolicy() : {};
    let resolve, reject, end;
    const actual = new Promise((yes, no) => { resolve = yes; reject = no; });
    const ended = new Promise((_yes, no) => { end = no; });
    const fence = Promise.race([actual, ended]);
    this.#startupCleanup.set(fence, { sessionId: target.sessionId, end });
    const settled = () => this.#startupCleanup.delete(fence);
    fence.then(settled, settled);
    try {
      this.wc.debugger.sendCommand(method, params, target.sessionId).then(resolve, reject);
    } catch (error) { reject(error); }
    return fence;
  }
  #endStartup(sessionId) {
    for (const [fence, owner] of this.#startupCleanup) {
      if (sessionId !== undefined && owner.sessionId !== sessionId) continue;
      this.#startupCleanup.delete(fence);
      owner.end(new Error('Inspected worker session ended'));
    }
  }
  async #initializeTarget(target) {
    if (!this.#currentTarget(target)) return;
    let setupError;
    try {
      if (target.type === 'iframe') await this.enable(target.sessionId, !target.waitingForDebugger);
      else await this.#workerControl(target, 'Target.setAutoAttach');
    } catch (error) {
      if (!this.#currentTarget(target)) return;
      if (target.type === 'iframe') throw error;
      setupError = error;
    }
    if (!this.#currentTarget(target)) return;
    try {
      if (target.type === 'iframe' || target.waitingForDebugger) {
        if (target.type === 'iframe') {
          await this.send('Runtime.runIfWaitingForDebugger', {}, target.sessionId, null);
        } else {
          const release = this.#workerControl(target, 'Runtime.runIfWaitingForDebugger');
          if (!setupError && this.#currentTarget(target)) void this.#record(target.sessionId, target.type, false);
          await release;
        }
      }
    } catch (error) {
      if (setupError) throw new AggregateError([setupError, error], 'Worker setup and startup release failed');
      throw error;
    }
    if (setupError) throw setupError;
    if (target.type !== 'iframe' && !target.waitingForDebugger && this.#currentTarget(target)) {
      void this.#record(target.sessionId, target.type, true);
    }
  }
  #isSessionGoneError(error) {
    const message = String(error?.message ?? error ?? '');
    return /Session with given id not found|No target with given id|Target closed|Inspected target navigated or closed|Not attached to an active page/i.test(message);
  }
  #retireIfDead(sessionId, target, generation, error) {
    if (!sessionId || generation !== this.#attachmentGeneration || !this.#isSessionGoneError(error)) return false;
    if (this.targets.get(sessionId) !== target) return false;
    const wasFrame = this.sessions.has(sessionId);
    this.#retireTarget(sessionId, true);
    this.treeDirty = true;
    if (wasFrame) this.invalidate('frame-detached');
    this.#probeDescendants(sessionId);
    return true;
  }
  #probeTarget(childSessionId, childTarget, generation, retries = 1) {
    if (!childSessionId || this.page.closed || !this.isAttached()) return;
    if (generation !== this.#attachmentGeneration || this.targets.get(childSessionId) !== childTarget) return;
    this.devtoolsCommand('Runtime.getIsolateId', {}, childSessionId, undefined, 500)
      .catch(error => {
        if (this.#retireIfDead(childSessionId, childTarget, generation, error)) return;
        if (retries > 0 && /timed out/i.test(String(error?.message ?? ''))) {
          this.#probeTarget(childSessionId, childTarget, generation, retries - 1);
        }
      });
  }
  #probeDescendants(parentSessionId) {
    if (!parentSessionId || this.page.closed || !this.isAttached()) return;
    const generation = this.#attachmentGeneration;
    const children = [...this.targets.entries()].filter(([, target]) => target.parentSessionId === parentSessionId);
    for (const [childSessionId, childTarget] of children) {
      this.#probeTarget(childSessionId, childTarget, generation, 1);
    }
  }
  #probeOrphans() {
    if (this.page.closed || !this.isAttached()) return;
    const generation = this.#attachmentGeneration;
    for (const [childSessionId, childTarget] of [...this.targets.entries()]) {
      if (childTarget.parentSessionId && !this.targets.has(childTarget.parentSessionId)) {
        this.#probeTarget(childSessionId, childTarget, generation, 0);
      }
    }
  }
  #retireTarget(sessionId, nativeEnded = false) {
    const target = this.targets.get(sessionId);
    this.targets.delete(sessionId);
    if (target) this.pending.delete(target.task);
    this.cdp.endSession(this.wc, sessionId);
    this.sessions.delete(sessionId);
    for (const [id, frame] of this.frames) if (frame.sessionId === sessionId) this.frames.delete(id);
    for (const [id, world] of this.pageWorlds) if (world.sessionId === sessionId) this.pageWorlds.delete(id);
    this.page.devtools?.detach(sessionId);
    this.#consoleEvents.delete(sessionId);
    if (nativeEnded) this.#endStartup(sessionId);
  }
  #retireTargets(nativeEnded = false) {
    for (const sessionId of this.targets.keys()) this.#retireTarget(sessionId, nativeEnded);
    for (const sessionId of this.sessions.keys()) this.#retireTarget(sessionId, nativeEnded);
    this.frames.clear();
    if (nativeEnded) this.#endStartup();
  }
  async setNativeMode(native) {
    this.nativeMode = native;
    const generation = this.#attachmentGeneration;
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: !native }, undefined, null);
    await this.send('Page.setInterceptFileChooserDialog', { enabled: !native }, undefined, null);
    for (const sessionId of [...this.sessions.keys()]) {
      const target = this.targets.get(sessionId);
      if (!target || target.failure || !this.sessions.has(sessionId)) continue;
      let dead = false;
      await this.send('Emulation.setFocusEmulationEnabled', { enabled: !native }, sessionId, null)
        .catch(error => { dead = this.#retireIfDead(sessionId, target, generation, error); });
      if (dead || this.targets.get(sessionId) !== target || !this.sessions.has(sessionId)) continue;
      try {
        await this.send('Page.setInterceptFileChooserDialog', { enabled: !native }, sessionId, null);
      } catch (error) {
        if (this.#retireIfDead(sessionId, target, generation, error)) continue;
        if (this.targets.get(sessionId) !== target || !this.sessions.has(sessionId)) continue;
        throw error;
      }
    }
  }

  onMessage(method, params, sessionId) {
    sessionId = sessionId || undefined;
    this.page.devtools?.record(method, params, sessionId);
    if (TREE_EVENTS.has(method) || (method === 'Runtime.executionContextCreated' && params.context?.name === this.worldName)) {
      this.treeDirty = true;
    }
    if (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown') {
      const count = (this.#consoleEvents.get(sessionId) ?? 0) + 1;
      this.#consoleEvents.set(sessionId, count % DEVTOOLS_LIMITS.discardEvery);
      if (count >= DEVTOOLS_LIMITS.discardEvery) this.devtoolsCommand('Runtime.discardConsoleEntries', {}, sessionId).catch(() => {});
    }
    if (method === 'Runtime.bindingCalled' && params.name === INPUT_BINDING) {
      const type = String(params.payload);
      if (!this.claimInput(type)) this.page.onTrustedInput?.(type);
      return;
    }
    if (method.startsWith('Runtime.')) {
      this.#trackPageWorld(method, params, sessionId);
      if (sessionId !== undefined && this.targets.has(sessionId) && this.targets.get(sessionId).type !== 'iframe') return;
    }
    if (method === 'Target.attachedToTarget') {
      if (sessionId && !this.targets.has(sessionId)) return;
      const child = params.sessionId;
      const type = params.targetInfo.type;
      if (!TARGET_TYPES.includes(type)) {
        this.page.frameFailure = 'Unsupported child target type';
        this.invalidate('unsupported-target');
        return;
      }
      const target = {
        sessionId: child, type, parentSessionId: sessionId,
        waitingForDebugger: params.waitingForDebugger,
      };
      this.targets.set(child, target);
      if (type === 'iframe') this.sessions.set(child, params.targetInfo.targetId);
      const task = Promise.resolve().then(() => this.#initializeTarget(target)).catch(error => {
        if (!this.#currentTarget(target)) return;
        target.failure = error;
        if (type === 'iframe') this.treeDirty = true;
        else this.page.frameFailure = 'Worker target initialization failed';
        this.invalidate(type === 'iframe' ? 'frame-attach-failed' : 'worker-attach-failed');
      }).finally(() => this.pending.delete(task));
      target.task = task;
      this.pending.add(task);
      if (type === 'iframe') this.invalidate('frame-attached');
    } else if (method === 'Target.detachedFromTarget') {
      const frame = this.sessions.has(params.sessionId);
      this.#retireTarget(params.sessionId, true);
      if (frame) this.invalidate('frame-detached');
      this.#probeDescendants(params.sessionId);
    } else if (['Page.frameNavigated', 'Page.frameDetached', 'Page.navigatedWithinDocument', 'Runtime.executionContextsCleared'].includes(method)) {
      if (method === 'Runtime.executionContextsCleared') {
        for (const [id, frame] of this.frames) if (frame.sessionId === sessionId) this.frames.delete(id);
      } else if (method !== 'Page.navigatedWithinDocument' && (params.frame?.id || params.frameId)) {
        this.frames.delete(params.frame?.id || params.frameId);
      }
      if (method === 'Page.frameNavigated' && !sessionId && !params.frame?.parentId) this.#probeOrphans();
      this.invalidate(method);
    } else if (method === 'Page.javascriptDialogOpening') {
      this.page.dialog = { type: params.type, message: params.message ?? '', sessionId };
      const managed = this.page.onNativeDialog?.(this.page.dialog);
      if (!managed) this.page.dialogOpened?.({ disposition: 'executed', tabId: this.page.id, dialog: { type: params.type } });
    } else if (method === 'Page.javascriptDialogClosed') {
      this.page.onNativeDialogClosed?.(this.page.dialog);
      this.page.dialog = null;
    } else if (method === 'Page.fileChooserOpened') {
      this.page.onNativePicker?.(params, sessionId);
    }
  }

  async refresh() {
    for (;;) {
      while (this.pending.size) await Promise.all([...this.pending]);
      if (this.page.frameFailure) fail('FRAME_UNAVAILABLE', this.page.frameFailure);
      if (this.#refreshFlight) { await this.#refreshFlight; continue; }
      if (!this.treeDirty) return [...this.frames.values()];
      this.treeDirty = false;
      this.#refreshFlight = this.#rebuild().catch(error => { this.treeDirty = true; throw error; })
        .finally(() => { this.#refreshFlight = null; });
      await this.#refreshFlight;
    }
  }
  async #rebuild() {
    const tree = new Map();
    const add = (node, sessionId, inheritedParent) => {
      const id = node.frame.id;
      const existing = tree.get(id);
      if (!existing || sessionId) tree.set(id, {
        id, parentId: node.frame.parentId || inheritedParent || existing?.parentId,
        url: node.frame.url, origin: node.frame.securityOrigin, sessionId,
      });
      for (const child of node.childFrames || []) add(child, sessionId, id);
    };
    add((await this.send('Page.getFrameTree')).frameTree, undefined);
    const generation = this.#attachmentGeneration;
    for (const [sessionId, targetId] of [...this.sessions]) {
      const parent = tree.get(targetId)?.parentId;
      const target = this.targets.get(sessionId);
      const failed = target?.failure;
      let subtree = null;
      if (!failed) {
        try { subtree = (await this.send('Page.getFrameTree', {}, sessionId)).frameTree; } catch (error) {
          this.actorSignal?.throwIfAborted();
          if (this.#retireIfDead(sessionId, target, generation, error)) continue;
        }
      }
      if (subtree) add(subtree, sessionId, parent);
      else if (tree.has(targetId)) {
        const known = tree.get(targetId);
        tree.set(targetId, { id: targetId, parentId: parent, url: known.url, origin: known.origin, sessionId, unavailable: true });
      }
    }
    for (const id of this.frames.keys()) if (!tree.has(id)) { this.frames.delete(id); this.owners.delete(id); }
    const roots = [], children = [];
    for (const pair of tree) (pair[1].parentId ? children : roots).push(pair);
    const ordered = [...roots, ...children];
    for (const [id, frame] of ordered.slice(FRAME_CAP)) this.frames.set(id, { ...frame, contextId: undefined, capped: true });
    await Promise.all(ordered.slice(0, FRAME_CAP).map(async ([id, frame]) => {
      if (frame.unavailable) { this.frames.set(id, frame); return; }
      const old = this.frames.get(id);
      try {
        const result = await this.send('Page.createIsolatedWorld', {
          frameId: id, worldName: this.worldName, grantUniveralAccess: false,
        }, frame.sessionId);
        frame.contextId = result.executionContextId;
        frame.documentId = old?.contextId === frame.contextId && old?.sessionId === frame.sessionId ? old.documentId : freshId();
        this.frames.set(id, frame);
        await this.evaluate(frame, WALKER_SOURCE);
      } catch (error) {
        if (!frame.parentId) throw error;
        this.actorSignal?.throwIfAborted();
        this.frames.set(id, { ...frame, contextId: undefined, unavailable: true });
      }
    }));
  }
  async snapshot() {
    const capture = all => all.filter(frame => !frame.capped);
    let all = await this.refresh();
    let frames = capture(all);
    let results = await Promise.all(frames.map(frame => this.#snapshotFrame(frame)));
    if (results.some(result => !result.snapshot) && this.treeDirty) {
      all = await this.refresh();
      frames = capture(all);
      const failed = new Set(results.filter(result => !result.snapshot).map(result => result.frameId));
      const kept = new Map(results.filter(result => result.snapshot).map(result => [result.frameId, result]));
      results = await Promise.all(frames.map(frame => (kept.has(frame.id) && !failed.has(frame.id)
        ? kept.get(frame.id) : this.#snapshotFrame(frame))));
    }
    const byId = new Map(results.map(result => [result.frameId, result]));
    const emittedByParent = new Map();
    const emittedFor = parentResult => {
      if (!parentResult?.snapshot) return null;
      let set = emittedByParent.get(parentResult.frameId);
      if (!set) {
        set = new Set();
        for (const node of parentResult.snapshot.nodes) if (node.k === 'f') set.add(node.id);
        emittedByParent.set(parentResult.frameId, set);
      }
      return set;
    };
    await Promise.all(results.filter(result => result.parentId).map(async result => {
      const parentResult = byId.get(result.parentId);
      result.ownerId = await this.#ownerId(result, parentResult, emittedFor(parentResult));
    }));
    if (all.some(frame => frame.unavailable)) this.treeDirty = true;
    const captured = new Set(frames.map(frame => frame.id));
    return [...results, ...all.filter(frame => !captured.has(frame.id)).map(frame => ({
      frameId: frame.id, parentId: frame.parentId ?? null, url: frame.url, snapshot: null, ownerId: null, capped: true,
    }))];
  }
  async #snapshotFrame(frame) {
    const entry = { frameId: frame.id, parentId: frame.parentId ?? null, url: frame.url, snapshot: null, ownerId: null };
    if (frame.unavailable) return { ...entry, error: 'FRAME_UNAVAILABLE' };
    try {
      let snapshot = await this.evaluate(frame, snapshotExpression());
      if (snapshot?.missing) {
        await this.evaluate(frame, WALKER_SOURCE);
        snapshot = await this.evaluate(frame, snapshotExpression());
      }
      if (!snapshot?.checkpoint) return { ...entry, error: 'WALKER_UNAVAILABLE' };
      return { ...entry, snapshot };
    } catch (error) {
      this.actorSignal?.throwIfAborted();
      return { ...entry, error: error.code ?? 'FRAME_SNAPSHOT_FAILED' };
    }
  }
  async #ownerId(child, parentResult, emitted) {
    const parent = this.frames.get(child.parentId);
    if (!parent || !parentResult?.snapshot || !emitted) return null;
    const cached = this.owners.get(child.frameId);
    if (cached && cached.contextId === parent.contextId && emitted.has(cached.id)) return cached.id;
    try {
      const { backendNodeId } = await this.send('DOM.getFrameOwner', { frameId: child.frameId }, parent.sessionId);
      const { object } = await this.send('DOM.resolveNode', { backendNodeId, executionContextId: parent.contextId }, parent.sessionId);
      try {
        const id = await this.callOn(parent, object.objectId, 'function(){return globalThis.__independentState?.idOf(this)||0}');
        if (!id || !emitted.has(id)) return -1;
        this.owners.set(child.frameId, { id, contextId: parent.contextId });
        return id;
      } finally { await this.release(parent, object.objectId); }
    } catch (error) {
      this.actorSignal?.throwIfAborted();
      return null;
    }
  }
  async quiet(frameIds, ms, cap) {
    const frames = (await this.refresh()).filter(frame => frame.contextId !== undefined && (!frame.parentId || frameIds.includes(frame.id)));
    const results = await Promise.all(frames.map(async frame => {
      try {
        const reply = await this.devtoolsCommand('Runtime.evaluate', {
          expression: quietExpression(ms, cap), contextId: frame.contextId, returnByValue: true, awaitPromise: true,
        }, frame.sessionId, this.actorSignal ?? undefined, cap + 100);
        return reply.exceptionDetails ? { quiet: false } : reply.result?.value;
      } catch (error) {
        this.actorSignal?.throwIfAborted();
        return { quiet: false, error: error.code };
      }
    }));
    return { quiet: results.every(result => result?.quiet !== false) };
  }
  async textIncludes(text) {
    const frames = await this.refresh();
    const results = await Promise.all(frames.map(frame => this.evaluate(frame, textIncludesExpression(text)).catch(error => {
      this.actorSignal?.throwIfAborted();
      return null;
    })));
    return results.some(result => result?.found);
  }
  async resolveObject(frame, id, documentId) {
    const result = await this.evaluate(frame, resolveExpression(id, documentId), false);
    if (!result.objectId || result.subtype === 'null') fail('STALE_REF', 'Stale ref: its node was removed or its document replaced');
    return result.objectId;
  }
  describe(frame, id, documentId) {
    return this.evaluate(frame, describeExpression(id, documentId));
  }
  inspectTarget(frame, id, documentId) {
    return this.evaluate(frame, inspectTargetExpression(id, documentId));
  }
  viewport(frame) {
    return this.evaluate(frame, viewportExpression());
  }
  async inView(frame, id, documentId) {
    const result = await this.evaluate(frame, inViewExpression(id, documentId));
    if (result?.stale || !result?.view) fail('STALE_REF', 'Stale ref: its node was removed or its document replaced');
    return result.view;
  }
  async pointFor(frame, id, documentId, signal = this.actorSignal) {
    try {
      return await waitForBrowserActionable(async () => {
        const point = await this.evaluate(frame, targetPointExpression(id, browserRefPointExpression('t'), documentId));
        if (point?.error === 'moving') throw new BrowserActionabilityError('Target kept moving', 'moving');
        if (point?.error === 'covered') {
          const covering = (await this.evaluate(frame, coveringExpression(id, documentId)).catch(() => null))?.covering;
          throw new BrowserActionabilityError(`Target is covered by ${covering
            ? `${covering.role}${covering.name ? ` ${quoteText(covering.name)}` : ''}` : 'another element'}`, 'covered');
        }
        if (point?.error === 'stale' || point?.stale) fail('STALE_REF', 'Stale ref: its node was removed or its document replaced');
        if (point?.error || !Number.isFinite(point?.x)) fail('NOT_ACTIONABLE', `Target is not actionable: ${String(point?.error ?? 'no point').slice(0, 40)}`);
        try {
          await this.#ownersStable(frame);
          return await this.toRoot(frame, point);
        } catch (error) {
          if (error.code === 'FRAME_OCCLUDED') throw new BrowserActionabilityError(error.message, 'frame-occluded');
          throw error;
        }
      }, signal ?? undefined, ACTIONABLE_MS);
    } catch (error) {
      if (!(error instanceof BrowserActionabilityError)) throw error;
      fail(error.reason === 'frame-occluded' ? 'FRAME_OCCLUDED' : 'NOT_ACTIONABLE', error.message);
    }
  }

  async presented() {
    const root = (await this.refresh()).find(frame => !frame.parentId);
    if (!root) fail('STALE_FRAME', 'The root frame is not observed');
    const presented = await this.evaluate(root, `new Promise(resolve=>{setTimeout(()=>resolve(false),${PRESENT_TIMEOUT_MS});`
      + 'requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))})');
    if (presented !== true) fail('CAPTURE_FAILED', 'The page presented no frame; observe again without replaying input');
  }
  async inputReady(target, signal = this.actorSignal) {
    const all = await this.refresh();
    const chain = [];
    for (let frame = target ? this.frames.get(target.id) ?? target : null; frame; frame = frame.parentId ? this.frames.get(frame.parentId) : null) {
      const parent = frame.parentId ? this.frames.get(frame.parentId) : null;
      if (!parent || parent.sessionId !== frame.sessionId) chain.push(frame);
    }
    const root = all.find(frame => !frame.parentId);
    const frames = [...new Set([root, ...chain])].filter(frame => frame && !this.#inputReady.has(frame.documentId));
    if (!frames.length) return;
    const waits = await Promise.all(frames.map(frame => this.evaluate(frame, PAINT_HOLDING_EXPRESSION)));
    const wait = Math.max(...waits.map(value => Number(value) || 0));
    if (wait > 0) await pause(Math.min(wait, PAINT_HOLDING_MS), signal ?? undefined);
    if (this.#inputReady.size > 1000) this.#inputReady.clear();
    for (const frame of frames) this.#inputReady.add(frame.documentId);
  }
  async #ownersStable(frame) {
    for (let current = frame; current.parentId;) {
      const parent = this.frames.get(current.parentId);
      if (!parent) fail('STALE_FRAME', 'Ancestor frame was replaced');
      const { backendNodeId } = await this.send('DOM.getFrameOwner', { frameId: current.id }, parent.sessionId);
      const { object } = await this.send('DOM.resolveNode', { backendNodeId, executionContextId: parent.contextId }, parent.sessionId);
      try {
        if (!await this.callOn(parent, object.objectId, OWNER_STABLE)) throw new BrowserActionabilityError('Target frame kept moving', 'moving');
      } finally { await this.release(parent, object.objectId); }
      current = parent;
    }
  }
  expectInput(type) {
    const credit = { type, until: Infinity };
    this.inputCredits.push(credit);
    return credit;
  }
  settleCredit(credit) { credit.until = Date.now() + INPUT_CREDIT_MS; }
  claimInput(type) {
    const now = Date.now();
    this.inputCredits = this.inputCredits.filter(credit => credit.until >= now);
    if (type === 'value') return this.inputCredits.some(credit => credit.type === 'value');
    const at = this.inputCredits.findIndex(credit => credit.type === type);
    if (at < 0) return false;
    this.inputCredits.splice(at, 1);
    return true;
  }
  async privatize(since, allNonEmpty = false) {
    const frames = await this.refresh();
    await Promise.all(frames.map(frame => this.evaluate(frame, privatizeExpression(since, allNonEmpty)).catch(() => null)));
  }
  async sensitivePresent(origin, refresh = true) {
    let frames;
    if (refresh || !this.frames.size) {
      if (!this.page.connected) return true;
      try { frames = await this.refresh(); } catch { return true; }
    } else frames = [...this.frames.values()];
    if (!frames.length) return true;
    const reachable = frames.filter(frame => !origin || !frame.origin || frame.origin === origin);
    const present = await Promise.all(reachable.map(frame => (frame.contextId === undefined ? true
      : this.evaluate(frame, sensitivePresentExpression()).then(result => result?.present !== false, () => true))));
    return present.some(Boolean);
  }
  armGuard(frame, id, type, documentId) {
    return this.evaluate(frame, armGuardExpression(id, type, documentId));
  }
  async disarmGuard(frame) {
    return (await this.evaluate(frame, disarmGuardExpression()))?.guard ?? null;
  }
  async hitChain(point) {
    const frames = await this.refresh();
    let frame = frames.find(candidate => !candidate.parentId);
    let { x, y } = point;
    let opacity = 1;
    const hops = [];
    for (let depth = 0; frame && depth < 16; depth++) {
      const hit = (await this.evaluate(frame, hitExpression(x, y)))?.hit;
      if (!hit) return { hops, opacity, unverified: 'no element at the point' };
      opacity *= hit.opacity;
      hops.push({ ...hit, opacity, document: frame });
      if (!hit.visible) return { hops, opacity };
      if (!hit.frame) return { hops, opacity };
      let child = null;
      const children = frames.filter(entry => entry.parentId === frame.id);
      for (const candidate of children) {
        const cached = this.owners.get(candidate.id);
        if (cached && cached.contextId === frame.contextId && cached.id === hit.frame.id) {
          child = candidate;
          break;
        }
      }
      if (!child) {
        for (const candidate of children) {
          try {
            const { backendNodeId } = await this.send('DOM.getFrameOwner', { frameId: candidate.id }, frame.sessionId);
            const { object } = await this.send('DOM.resolveNode', { backendNodeId, executionContextId: frame.contextId }, frame.sessionId);
            try {
              const id = await this.callOn(frame, object.objectId, 'function(){return globalThis.__independentState?.idOf(this)||0}');
              if (id) this.owners.set(candidate.id, { id, contextId: frame.contextId });
              if (id === hit.frame.id) child = candidate;
            } finally { await this.release(frame, object.objectId); }
          } catch {}
          if (child) break;
        }
      }
      if (!child || child.contextId === undefined) return { hops, opacity, unverified: 'frame under the point is not observed' };
      const viewport = await this.viewport(child);
      if (!(viewport?.w > 0 && viewport?.h > 0 && hit.frame.width > 0 && hit.frame.height > 0)) return { hops, opacity, unverified: 'empty frame' };
      x = (x - hit.frame.left) * viewport.w / hit.frame.width;
      y = (y - hit.frame.top) * viewport.h / hit.frame.height;
      frame = child;
    }
    return { hops, opacity };
  }
  #guard(mutation) {
    if (typeof mutation === 'function') return () => { this.beforeInputDispatch?.(); mutation(); };
    return mutation ? this.beforeInputDispatch : undefined;
  }
  async evaluate(frame, expression, byValue = true, mutation = false) {
    if (frame.unavailable || frame.capped || frame.contextId === undefined) fail('FRAME_UNAVAILABLE', 'The frame is unavailable; observe again');
    const result = await this.send('Runtime.evaluate', {
      expression, contextId: frame.contextId, returnByValue: byValue, awaitPromise: true,
    }, frame.sessionId, this.actorSignal, this.#guard(mutation));
    if (result.exceptionDetails) fail('PAGE_SCRIPT_ERROR', 'Page script failed (details withheld to avoid exposing secrets)');
    if (byValue && result.result.unserializableValue !== undefined) fail('NON_JSON_RESULT', 'Expression must return JSON-serializable data');
    return byValue ? result.result.value ?? null : result.result;
  }
  #trackPageWorld(method, params, sessionId) {
    if (method === 'Runtime.executionContextCreated') {
      const { id, auxData } = params.context;
      if (auxData?.isDefault && auxData.frameId) this.pageWorlds.set(auxData.frameId, { contextId: id, sessionId });
    } else if (method === 'Runtime.executionContextDestroyed' || method === 'Runtime.executionContextsCleared') {
      for (const [frameId, world] of this.pageWorlds) {
        if (world.sessionId === sessionId && (method === 'Runtime.executionContextsCleared'
          || world.contextId === params.executionContextId)) this.pageWorlds.delete(frameId);
      }
    }
  }
  async evaluationContext(frame, world = 'isolated') {
    if (world === 'page') {
      const context = this.pageWorlds.get(frame.id);
      if (!context || context.sessionId !== frame.sessionId) fail('STALE_FRAME', 'The frame has no current page world; observe again');
      return context.contextId;
    }
    const { executionContextId } = await this.send('Page.createIsolatedWorld', {
      frameId: frame.id, worldName: this.evaluationWorldName, grantUniveralAccess: false,
    }, frame.sessionId);
    return executionContextId;
  }
  evaluateUser(frame, expression, _world, contextId, beforeDispatch = true) {
    return this.evaluate({ ...frame, contextId }, expression, true, beforeDispatch);
  }
  async callOn(frame, objectId, functionDeclaration, values = [], byValue = true, mutation = false) {
    const result = await this.send('Runtime.callFunctionOn', {
      objectId, functionDeclaration, arguments: values.map(value => ({ value })),
      returnByValue: byValue, awaitPromise: true,
    }, frame.sessionId, this.actorSignal, this.#guard(mutation));
    if (result.exceptionDetails) fail('TARGET_CHANGED', 'Target verification or operation failed');
    return result.result.value;
  }
  async prepare(frame, elementObjectId, beforeDispatch, proxy = null) {
    if (proxy) {
      const target = await this.evaluate(frame, actionTargetExpression(proxy.id, proxy.documentId), false);
      if (!target.objectId || target.subtype === 'null') fail('STALE_REF', 'Stale ref: its node was removed or its document replaced');
      try { return await this.prepare(frame, target.objectId, beforeDispatch); } finally { await this.release(frame, target.objectId); }
    }
    const objectId = elementObjectId;
    const guard = () => { this.beforeInputDispatch?.(); beforeDispatch(); };
    await this.send('DOM.scrollIntoViewIfNeeded', { objectId }, frame.sessionId, this.actorSignal, guard);
    let current = frame;
    while (current.parentId) {
      const parent = this.frames.get(current.parentId);
      if (!parent) fail('STALE_FRAME', 'Ancestor frame was replaced during preparation');
      const { backendNodeId } = await this.#frameOwner(current, parent);
      await this.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }, parent.sessionId, this.actorSignal, guard);
      current = parent;
    }
    const stable = await this.callOn(frame, objectId, `async function() {
      if(!this.isConnected)return false;
      const rect=await (${BROWSER_STABLE_RECT})(this);
      return !!rect&&this.isConnected;
    }`);
    if (!stable) fail('TARGET_CHANGED', 'Target was replaced or moved during preparation');
  }
  async toRoot(frame, point) {
    let current = frame;
    let p = point;
    while (current.parentId) {
      const parent = this.frames.get(current.parentId);
      if (!parent) fail('STALE_FRAME', 'Parent frame was replaced');
      const owner = await this.#frameOwner(current, parent);
      const backendNodeId = owner.backendNodeId;
      let q = owner.quad;
      const grandparent = parent.parentId ? this.frames.get(parent.parentId) : null;
      if (parent.parentId && !grandparent) fail('STALE_FRAME', 'Ancestor frame was replaced');
      if (grandparent && grandparent.sessionId === parent.sessionId) {
        const box = (await this.#frameOwner(parent, grandparent)).quad;
        const viewport = await this.viewport(parent);
        if (!(viewport?.w > 0 && viewport?.h > 0)) fail('NOT_ACTIONABLE', 'Parent frame has an empty viewport');
        q = q.map((value, index) => index % 2
          ? (value - box[1]) * viewport.h / (box[5] - box[1])
          : (value - box[0]) * viewport.w / (box[2] - box[0]));
      }
      const childState = await this.viewport(current);
      if (!(childState?.w > 0 && childState?.h > 0)) fail('NOT_ACTIONABLE', 'Child frame has an empty viewport');
      p = { x: q[0] + p.x * (q[2] - q[0]) / childState.w,
        y: q[1] + p.y * (q[5] - q[1]) / childState.h };
      const { object } = await this.send('DOM.resolveNode', { backendNodeId, executionContextId: parent.contextId }, parent.sessionId);
      try {
        const hit = await this.callOn(parent, object.objectId, `function(x,y) {
          let hit=document.elementFromPoint(x,y);
          while(hit?.shadowRoot) { const next=hit.shadowRoot.elementFromPoint(x,y); if(!next||next===hit)break;hit=next; }
          return hit===this;
        }`, [p.x, p.y]);
        if (!hit) fail('FRAME_OCCLUDED', 'Parent frame is clipped or occluded');
      } finally {
        await this.send('Runtime.releaseObject', { objectId: object.objectId }, parent.sessionId);
      }
      current = parent;
    }
    const rootState = await this.viewport(current);
    if (!(p.x >= 0 && p.y >= 0 && p.x < rootState?.w && p.y < rootState?.h)) fail('NOT_ACTIONABLE', 'Target is outside the root viewport');
    return p;
  }
  async #frameOwner(frame, parent) {
    const { backendNodeId } = await this.send('DOM.getFrameOwner', { frameId: frame.id }, parent.sessionId);
    const { model } = await this.send('DOM.getBoxModel', { backendNodeId }, parent.sessionId);
    const q = model.content;
    const epsilon = Number.EPSILON * Math.max(1, ...q.map(Math.abs));
    if (!q.every(Number.isFinite) || Math.abs(q[1] - q[3]) > epsilon || Math.abs(q[5] - q[7]) > epsilon
      || Math.abs(q[0] - q[6]) > epsilon || Math.abs(q[2] - q[4]) > epsilon || q[2] <= q[0] || q[5] <= q[1]) {
      fail('UNSUPPORTED_FRAME_GEOMETRY', 'Rotated/skewed frame targeting is not supported');
    }
    return { backendNodeId, quad: q };
  }
  async release(frame, objectId) {
    await this.send('Runtime.releaseObject', { objectId }, frame.sessionId);
  }
}
