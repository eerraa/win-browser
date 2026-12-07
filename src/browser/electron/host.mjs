import { session } from 'electron';
import path from 'node:path';
import { FenceQueue } from '../common/queue.mjs';
import { bounded } from '../../shared/async.mjs';
import { BrowserPermissions } from './permissions.mjs';
import { BrowserPolicy } from '../../shared/policy.mjs';
import { BrowserRequests } from '../common/requests.mjs';
import { BrowserDialogs } from './dialogs.mjs';
import { AnalysisExporter } from '../analysis/export.mjs';
import { DEVTOOLS_LIMITS } from '../devtools/limits.mjs';
import {
  INSPECT_ELEMENT, inspectNode, pageRead, performanceSnapshot, responseBody, selectElement,
} from '../devtools/reads.mjs';
import { composeModel } from '../perception/model.mjs';
import { RefRegistry } from '../perception/refs.mjs';
import { displayURL, quote } from '../perception/render.mjs';
import { armNavigation, settle } from '../common/settle.mjs';
import { SignalQueue } from '../common/signals.mjs';
import { runScript } from '../runner/run.mjs';
import { createRunnerSandbox } from './runner-sandbox.mjs';
import {
  BrowserHostError, devtoolsActions, fail, freshId, inputActions, keys, matchesTarget, pageURL, RUN_BOUNDS,
  validateArgs,
} from '../../shared/contract.mjs';
import {
  assertDescribedRef, buildDialogFirst, buildPendingUncertain, buildUnobserved, classifyRunError, clipText,
  drainPageSignals, failStaleRef, hostOf, lookupLiveRef, MAX_TEMPORARY_SESSIONS, MIN_POINT_OPACITY,
  NATIVE_REQUEST_ACK_GRACE_MS, presentModel, resolveFrameRef, retirePerceivedRefs,
  SHORT_PROBE_ACTIONS, SHORT_SETTLE, tagNotDispatchedError, TILE, waitForCondition,
} from '../common/host-common.mjs';
import { ProfileSessions } from './profiles.mjs';
import { AutomationControl } from './control.mjs';
import { PageRegistry } from './pages.mjs';

export class BrowserHost {
  #connection = {
    host: this,
    queue: new FenceQueue(),
    closed: false,
    analysis: undefined,
    revoking: false,
    refs: new RefRegistry(),
    signals: new SignalQueue(),
    perceive: (...args) => this.#perceive(...args),
    revoke: (...args) => this.#revoke(...args),
  };
  #revokeFlight;
  #snapshotSequence = 0;

  constructor({ dataDir, dataRoot = null, channel = null, connectionId = null, consentHelperPath, toolbarPreloadPath, onRevokeConnection, policy = new BrowserPolicy(),
    automationMode = policy.automationMode ?? 'standard',
    automationModeSource = policy.explicitAutomationMode ? 'policy' : 'default',
    automationModePinned = undefined,
    automationPreferenceReason = null,
    runnerPreloadPath, createRunnerSandbox: sandboxFactory = createRunnerSandbox }) {
    this.#connection.profiles = new ProfileSessions(this.#connection);
    this.#connection.registry = new PageRegistry(this.#connection);
    if (![dataDir, consentHelperPath, toolbarPreloadPath].every(value => typeof value === 'string' && path.isAbsolute(value))
      || (runnerPreloadPath !== undefined && !(typeof runnerPreloadPath === 'string' && path.isAbsolute(runnerPreloadPath)))
      || typeof onRevokeConnection !== 'function') {
      throw new TypeError('Absolute plugin dataDir/consentHelperPath/toolbarPreloadPath and onRevokeConnection are required');
    }
    if (automationMode !== 'standard' && automationMode !== 'elevated') {
      throw new TypeError('automationMode must be standard or elevated');
    }
    this.dataDir = dataDir;
    this.dataRoot = typeof dataRoot === 'string' && path.isAbsolute(dataRoot) ? path.resolve(dataRoot) : null;
    this.#connection.analysis = new AnalysisExporter({ dataRoot: this.dataRoot, channel, engine: 'electron' });
    this.toolbarPreloadPath = toolbarPreloadPath;
    this.runnerPreloadPath = runnerPreloadPath;
    this.createRunnerSandbox = sandboxFactory;
    this.connectionId = typeof connectionId === 'string' && connectionId ? connectionId : freshId();
    this.onRevokeConnection = onRevokeConnection;
    this.policy = policy;
    this.#connection.control = new AutomationControl(this.#connection, {
      automationMode, automationModeSource, automationModePinned, automationPreferenceReason,
    });
    this.nativeRequests = new BrowserRequests();
    this.permissions = new BrowserPermissions({
      connectionId: this.connectionId, consentHelperPath, policy, nativeRequests: this.nativeRequests,
      pageFor: wc => [...this.#connection.registry.pages.values()].find(p => !p.closed && p.contents === wc),
      isClosed: () => this.#connection.closed || this.#connection.revoking,
      revoke: () => this.#revoke(),
    });
    this.dialogs = new BrowserDialogs({
      pageForWindow: window => [...this.#connection.registry.pages.values()].find(page => page.frame === window),
      onReady: (page, event) => this.#connection.registry.nativeDialog(page, event),
      note: (page, reason) => this.permissions.note('javascript-dialog', reason, page),
    });
  }

  status() {
    return this.#connection.control.status();
  }

  endSession(sessionId) {
    return this.#connection.registry.endSession(sessionId);
  }

  async execute(unchecked, caller, requestSignal) {
    try {
      const result = await this.#execute(validateArgs(unchecked), caller, requestSignal);
      const p = this.#connection.registry.pages.get(result.tabId ?? unchecked.tabId);
      return p ? { ...result, sessionId: p.profile.id, sessionName: p.profile.name } : result;
    } catch (error) {
      tagNotDispatchedError(error, unchecked);
      throw error;
    }
  }

  analyze(args, caller, signal) {
    return this.#connection.analysis.export(args, caller, signal, tabId => this.#connection.registry.owned(tabId, caller, signal));
  }

  async #execute(args, caller, requestSignal) {
    this.#connection.registry.assertCaller(caller, requestSignal);
    const signal = requestSignal ? AbortSignal.any([caller.signal, requestSignal]) : caller.signal;
    if (args.action === 'status') return this.status();
    if (args.action === 'revoke') return this.#revoke();
    if (args.action === 'list_profiles') {
      return { ...ELECTRON_LIST_PROFILES, profiles: [] };
    }
    if (args.action === 'create_session') {
      if (args.profile !== undefined) {
        fail('UNSUPPORTED_ENGINE_FEATURE', 'Named persistent profiles require the Camoufox engine; Electron cannot bind a persistent profile');
      }
      this.#connection.profiles.assertSessionCreation(caller, signal);
      await this.#connection.profiles.profile(caller.sessionId);
      this.#connection.profiles.assertSessionCreation(caller, signal);
      if ([...this.#connection.profiles.sessions.values()].filter(p => p.owner === caller.sessionId && p.temporary).length >= MAX_TEMPORARY_SESSIONS) {
        fail('SESSION_LIMIT', `At most ${MAX_TEMPORARY_SESSIONS} temporary sessions may be created per caller in this connection`);
      }
      const profile = this.#connection.profiles.newProfile(caller.sessionId, true, args.name);
      try {
        await profile.ready;
        this.#connection.profiles.assertSessionCreation(caller, signal);
      } catch (error) { await this.#connection.profiles.disposeSession(profile); throw error; }
      return { disposition: 'executed', ...this.#connection.profiles.sessionInfo(profile) };
    }
    if (args.action === 'list_sessions') {
      await this.#connection.profiles.profile(caller.sessionId);
      this.#connection.registry.assertCaller(caller, signal);
      return { sessions: [...this.#connection.profiles.sessions.values()].filter(p => p.owner === caller.sessionId && p.state !== 'closed')
        .map(p => this.#connection.profiles.sessionInfo(p)) };
    }
    if (args.action === 'close_session') {
      const profile = this.#connection.profiles.selectedSession(caller.sessionId, args.sessionId);
      if (!profile.temporary) fail('DEFAULT_SESSION', 'The default browser session stays for the connection; close its individual tabs instead');
      if (!profile.closeFlight) {
        const blocked = this.#connection.registry.profilePages({ profile }).find(p => p.paused || p.presentation.mode !== 'automation');
        if (blocked) fail('AUTOMATION_PAUSED', 'Only the person can resume a paused or private tab before its browser session is closed', { tabId: blocked.id });
      }
      return this.#connection.profiles.disposeSession(profile);
    }
    if (args.action === 'list_tabs') return {
      tabs: this.#connection.registry.ownerPages(caller.sessionId).map(p => ({
        tabId: p.id, sessionId: p.profile.id, sessionName: p.profile.name,
        automationMode: this.#connection.control.automationMode,
        url: p.presentation.mode === 'automation' ? p.contents.getURL() : null,
        title: p.presentation.mode === 'automation' ? p.contents.getTitle() : null,
        mode: p.presentation.mode, generation: p.presentation.generation,
        paused: p.paused, visible: p.presentation.logicalVisible(), connected: p.connected, busy: this.#connection.queue.isBusy(p.id),
        returnFailure: p.returnFailure,
      })),
    };
    if (args.action === 'run') return this.#runScript(args, caller, signal);
    let p;
    if (args.action === 'open') {
      p = await this.#connection.registry.createPage(caller, signal, args.sessionId);
      try { this.#connection.registry.owned(p.id, caller, signal); }
      catch (error) { p.frame.destroy(); throw error; }
    } else p = this.#connection.registry.owned(args.tabId, caller, signal, inputActions.has(args.action), args.action === 'navigate',
      ['handle_dialog', 'respond'].includes(args.action));
    if (args.action === 'close_tab') {
      p.closedByAgent = true;
      p.frame.destroy();
      return this.#plain(p, args.action, 'tab closed');
    }
    if (args.action === 'hide' || args.action === 'show') {
      this.#connection.control.invalidate(p, args.action);
      if (args.action === 'hide') p.presentation.hide();
      else p.presentation.show({ cueTaskbar: true });
      const visible = p.presentation.logicalVisible();
      const title = args.action === 'show' && p.presentation.mode === 'automation' ? p.contents.getTitle() : '';
      return this.#plain(p, args.action, `window ${visible ? 'visible' : 'hidden'}`
        + (args.action === 'show' && visible ? ' (taskbar highlighted without taking focus)' : '')
        + (title ? `; title ${JSON.stringify(title)}` : '')
        + `${p.paused ? `; paused: ${p.paused}` : ''}`
        + (args.action === 'hide' ? '; earlier refs and points of this tab are void (observe again after show)' : '; observe before acting'));
    }
    if (args.action === 'handoff') {
      await this.#connection.control.handoff(p, 'human-handoff', { source: 'agent' });
      return this.#plain(p, args.action, p.presentation.mode === 'native-handoff'
        ? `mode ${p.presentation.mode}; the window flashes for the person. Only the person can return control in the browser window; no tool can resume`
        : `mode ${p.presentation.mode}; handoff did not finish entering native control; the person can use Take control or Resume in the browser window`);
    }
    if (['observe', 'read', 'downloads', 'requests'].includes(args.action) || devtoolsActions.has(args.action)) {
      await p.ready;
      this.#connection.registry.owned(p.id, caller, signal);
      p.presentation.assertObservable();
    }
    if (args.action === 'permissions') return this.permissions.status(p);
    if (args.action === 'requests') return {
      tabId: p.id, pending: this.nativeRequests.list(p, caller?.requestOwner?.caller ?? caller), capabilities: this.status().capabilities,
    };
    if (args.action === 'respond') {
      let dispatched = false;
      try {
        const request = await bounded(this.nativeRequests.respond(p, caller, args.requestRef, args.response, () => {
          this.#connection.registry.owned(p.id, caller, signal, true, false, true);
          dispatched = true;
        }, signal), 15000, 'Native response', signal);
        return { tabId: p.id, disposition: 'executed', request, pendingRequests: this.nativeRequests.list(p, caller?.requestOwner?.caller ?? caller) };
      } catch (error) {
        if (!dispatched) throw error;
        return { tabId: p.id, disposition: 'uncertain', replaySafe: false, reason: 'Native response or result failed; do not replay' };
      }
    }
    if (args.action === 'downloads') return { items: structuredClone(p.downloads) };
    if (args.action === 'network' || args.action === 'performance' || (args.action === 'console' && args.expression === undefined)) {
      return this.#devtoolsRead(p, args, caller, signal);
    }
    if (args.action === 'handle_dialog') {
      if (!p.dialog) fail('NO_DIALOG', 'No pending dialog');
      if (p.dialog.attempted) fail('DIALOG_UNCERTAIN', 'Dialog response was already dispatched; never replay an uncertain response');
      this.#connection.registry.owned(p.id, caller, signal, true, false, true);
      if (!this.dialogs.ready(p, p.dialog)) fail('NATIVE_DIALOG_NOT_READY', 'Native dialog association is not ready; inspect requests');
      const dialogRecord = p.dialog;
      dialogRecord.attempted = true;
      try {
        await bounded(this.dialogs.answer(p, dialogRecord, args.accept),
          15000, 'Dialog response', signal);
      } catch {
        return { action: args.action, tabId: p.id, disposition: 'uncertain', replaySafe: false, code: 'DIALOG_UNCERTAIN',
          text: 'note the dialog response may have been delivered; never repeat it; observe first' };
      }
      if (p.dialog === dialogRecord) p.dialog = null;
      this.#connection.control.invalidate(p, 'dialog-handled');
      try {
        return await this.#run(p, { action: 'observe', tabId: p.id, after: args.action }, caller, signal);
      } catch (error) {
        return this.#unobserved(p, { action: args.action }, error.code ?? 'OBSERVE_FAILED');
      }
    }
    if (p.dialog) return this.#dialogFirst(p, caller, args.action);
    if (args.action === 'console') {
      if (p.paused) fail('AUTOMATION_PAUSED', `Automation paused: ${p.paused}; page-world reads wait until the person resumes`, { paused: p.paused });
      return this.#devtoolsRead(p, args, caller, signal);
    }
    return this.#run(p, args, caller, signal);
  }

  async #runScript(args, caller, signal) {
    if (args.tabId !== undefined) await this.#connection.registry.owned(args.tabId, caller, signal, true).ready;
    const runCaller = { sessionId: caller.sessionId, callId: caller.callId, signal, assertLive: () => caller.assertLive(),
      requestOwner: { caller, signal } };
    return runScript({
      script: args.script, tabId: args.tabId, timeoutMs: args.timeoutMs ?? RUN_BOUNDS.defaultMs, caller: runCaller,
      execute: (stepArgs, stepCaller) => this.execute(stepArgs, stepCaller),
      createSandbox: options => this.createRunnerSandbox({ ...options, preloadPath: this.runnerPreloadPath }),
      tabState: tabId => {
        const p = this.#connection.registry.pages.get(tabId);
        return p && !p.closed && p.owner === caller.sessionId ? { paused: p.paused, mode: p.presentation.mode } : null;
      },
      finalView: async (tabId, viewSignal) => {
        const both = AbortSignal.any([signal, viewSignal]);
        const p = this.#connection.registry.owned(tabId, caller, both);
        if (p.dialog) return this.#dialogFirst(p, caller, 'observe').text;
        const canReuse = p.model && p.modelFresh
          && p.modelFresh.generation === p.presentation.generation
          && p.modelFresh.url === p.contents.getURL()
          && (Date.now() - p.modelFresh.at) <= 100
          && p.connected && p.presentation.mode === 'automation';
        if (canReuse) {
          const result = await this.#connection.queue.run(p.id, async laneSignal => {
            this.#connection.registry.owned(p.id, caller, laneSignal);
            p.presentation.assertObservable();
            const stillFresh = p.model && p.modelFresh
              && p.modelFresh.generation === p.presentation.generation
              && p.modelFresh.url === p.contents.getURL()
              && (Date.now() - p.modelFresh.at) <= 100;
            const model = stillFresh ? p.model : await this.#perceive(p, caller, laneSignal);
            return this.#present(p, model, caller, { action: 'run', disposition: 'executed', tabId: p.id }, { snapshot: 'diff' });
          }, both);
          return result.text;
        }
        const result = await this.#run(p, { action: 'observe', tabId, after: 'run' }, caller, both);
        return result.text;
      },
    });
  }

  async #devtoolsRead(p, args, caller, signal) {
    if (args.action === 'console' && args.expression === undefined) return { tabId: p.id, ...p.devtools.consoleRows(args) };
    if (args.action === 'network' && args.id === undefined) return { tabId: p.id, ...p.devtools.networkRows(args) };
    if (args.action === 'network' && !args.body) return { tabId: p.id, ...p.devtools.detail(args.id) };
    if (p.dialog) return this.#dialogFirst(p, caller, args.action);
    if (!p.connected) fail('DEBUGGER_DISCONNECTED', 'Browser debugger disconnected; observe to reconnect');
    const generation = p.presentation.generation;
    const frameId = args.frame ? this.#frameOf(p, args.frame).id : undefined;
    if (args.action === 'console') await this.#assertNoSensitive(p, frameId ? p.driver.frames.get(frameId) : await this.#rootFrame(p));
    const result = args.action === 'network'
      ? await responseBody(p.driver, p.devtools.bodyTarget(args.id), args.limit ?? DEVTOOLS_LIMITS.chars, signal)
      : args.action === 'console' ? await pageRead(p.driver, { expression: args.expression, frameId, limit: args.limit }, signal)
        : await performanceSnapshot(p.driver, signal);
    this.#connection.registry.owned(p.id, caller, signal);
    p.presentation.assertObservable();
    if (p.presentation.generation !== generation) fail('PRESENTATION_CHANGED', 'Presentation changed during the DevTools read; read again');
    return { tabId: p.id, ...result };
  }

  async #assertNoSensitive(p, frame) {
    if (!frame) fail('STALE_FRAME', 'The frame is not available; observe again');
    const refuse = reason => fail('SENSITIVE_PRESENT', reason, { requestedInputDispatched: false });
    const pages = [...this.#connection.registry.pages.values()].filter(q => !q.closed && q.profile === p.profile);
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
      ({ frame, objectId } = await this.#validate(p, { action: 'inspect', ref: args.ref }, caller, signal));
      located = { ref: args.ref };
    } else {
      const frameId = args.target.frame ? this.#frameOf(p, args.target.frame).id : undefined;
      ({ frame, objectId } = await selectElement(p.driver, { selector: args.target.selector, frameId }));
      located = { selector: args.target.selector, frame: args.target.frame };
    }
    try {
      const node = await p.driver.callOn(frame, objectId, INSPECT_ELEMENT, [args.values ?? []]);
      const css = await inspectNode(p.driver, p.devtools, frame, objectId);
      this.#connection.registry.owned(p.id, caller, signal);
      return { tabId: p.id, ...located, ...node, ...css };
    } finally { await p.driver.release(frame, objectId); }
  }

  async #run(p, args, caller, requestSignal) {
    const timeout = new AbortController();
    const signal = AbortSignal.any([requestSignal, timeout.signal]);
    const state = { sent: false, acked: false, delivered: false, preparation: 'none', ref: args.ref };
    let dialogListener;
    const mutation = args.action === 'open' || inputActions.has(args.action);
    const markSent = () => { state.sent = true; p.modelFresh = null; };
    const decide = () => {
      if (!state.sent || state.delivered) return;
      const result = state.acked ? this.#unobserved(p, args, 'DIALOG_OPEN', state, caller) : this.#pendingUncertain(p, args, state, caller);
      state.delivered = true;
      dialogListener(result);
    };
    const parked = () => decide();
    const requested = () => {
      if (!state.sent || state.delivered) return;
      if (state.acked || p.dialog) decide(); else setTimeout(decide, NATIVE_REQUEST_ACK_GRACE_MS);
    };
    const actual = this.#connection.queue.run(p.id, async laneSignal => {
      await p.ready;
      this.#connection.registry.owned(p.id, caller, laneSignal, mutation, args.action === 'navigate');
      await p.driver.waitForIdle(laneSignal);
      p.actorGeneration = p.presentation.generation;
      p.driver.actorSignal = laneSignal;
      p.driver.beforeInputDispatch = () => this.#connection.registry.owned(p.id, caller, laneSignal, true);
      p.driver.beforeCleanupDispatch = () => p.presentation.assertShielded();
      this.permissions.bindActor(p, caller.requestOwner?.caller ?? caller, caller.requestOwner?.signal ?? signal);
      let armed;
      try {
        if (!p.connected && args.action !== 'navigate') {
          if (mutation) fail('DEBUGGER_DISCONNECTED', 'Browser disconnected before dispatch; observe again');
          await p.driver.reconnect();
          p.connected = true;
        }
        if (!mutation) return await this.#read(p, args, caller, laneSignal);
        p.dialogOpened = parked;
        p.nativeRequestOpened = requested;
        state.wall = Date.now();
        if (args.action === 'open' || args.action === 'navigate') {
          this.#connection.registry.owned(p.id, caller, laneSignal, true, args.action === 'navigate');
          armed = this.#arm(p);
          markSent();
          state.load = p.contents.loadURL(pageURL(args.url)).then(() => null, error => error);
          state.acked = true;
        } else if (args.action === 'evaluate') {
          const frame = args.frame ? this.#frameOf(p, args.frame) : await this.#rootFrame(p);
          const contextId = await p.driver.evaluationContext(frame, args.world);
          await this.#assertNoSensitive(p, frame);
          this.#connection.registry.owned(p.id, caller, laneSignal, true);
          state.frameId = frame.id;
          armed = this.#arm(p);
          try {
            state.value = await p.driver.evaluateUser(frame, args.expression, args.world, contextId, markSent);
          } catch (error) {
            if (!['PAGE_SCRIPT_ERROR', 'NON_JSON_RESULT'].includes(error?.code)) throw error;
            state.code = error.code;
          }
          state.acked = true;
        } else if (args.action === 'scroll' && !args.ref && !args.target && !args.point) {
          const frame = await this.#rootFrame(p);
          await p.driver.inputReady(frame, laneSignal);
          this.#connection.registry.owned(p.id, caller, laneSignal, true);
          state.frameId = frame.id;
          armed = this.#arm(p);
          const dx = args.deltaX ?? 0, dy = args.deltaY ?? 0;
          const scroller = await p.driver.evaluate(frame, 'document.scrollingElement || document.documentElement', false);
          if (!scroller.objectId) fail('INVALID_SCROLL_TARGET', 'No connected native scrolling container');
          try {
            this.#connection.registry.owned(p.id, caller, laneSignal, true);
            await p.driver.callOn(frame, scroller.objectId, `function(x,y){
              if(!this.isConnected)throw new Error('Scroller replaced');
              this.scrollBy({left:x,top:y,behavior:'instant'});
              return {x:this.scrollLeft,y:this.scrollTop};
            }`, [dx, dy], true, markSent);
          } finally { await p.driver.release(frame, scroller.objectId); }
          state.acked = true;
        } else {
          const target = args.point ? await this.#validatePoint(p, args, caller, laneSignal)
            : await this.#validate(p, args, caller, laneSignal, phase => { state.preparation = phase; });
          state.ref = target.ref ?? state.ref;
          state.frameId = target.frame?.id;
          armed = this.#arm(p);
          try {
            await this.#perform(p, target, args, caller, laneSignal, markSent, state);
          } finally {
            if (target.objectId) await p.driver.release(target.frame, target.objectId).catch(() => {});
          }
          state.acked = true;
        }
        return await this.#afterDispatch(p, args, caller, laneSignal, armed, state);
      } finally {
        armed?.dispose();
        p.driver.actorSignal = undefined;
        p.driver.beforeInputDispatch = undefined;
        p.driver.beforeCleanupDispatch = undefined;
        p.actorGeneration = undefined;
      }
    }, signal);
    const dialog = new Promise(resolve => {
      dialogListener = result => resolve(result);
    });
    try {
      return await bounded(Promise.race([actual, dialog]), 25000, 'Browser action', signal, () => {
        timeout.abort(new Error('Browser action timed out; dispatch may still be fenced'));
      });
    } catch (error) {
      return classifyRunError(error, {
        p, args, state, caller, mutation, signal, timeoutSignal: timeout.signal,
        signals: this.#connection.signals, nativeRequests: this.nativeRequests,
      });
    } finally {
      state.delivered = true;
      if (p.dialogOpened === parked) p.dialogOpened = null;
      if (p.nativeRequestOpened === requested) p.nativeRequestOpened = null;
    }
  }

  #pendingUncertain(p, args, state, caller, code = 'DIALOG_OPEN') {
    return buildPendingUncertain(p, args, state, caller, { signals: this.#connection.signals, nativeRequests: this.nativeRequests, code });
  }

  #arm(p) {
    const wc = p.contents;
    return armNavigation(listener => {
      const start = details => { if (details.isMainFrame && !details.isSameDocument) listener({ kind: 'start' }); };
      const ready = () => listener({ kind: 'ready' });
      const failed = (_event, code, _description, _url, isMainFrame) => { if (isMainFrame && code !== -3) listener({ kind: 'fail', code }); };
      wc.on('did-start-navigation', start);
      wc.on('dom-ready', ready);
      wc.on('did-fail-load', failed);
      return () => {
        wc.removeListener('did-start-navigation', start);
        wc.removeListener('dom-ready', ready);
        wc.removeListener('did-fail-load', failed);
      };
    });
  }

  async #afterDispatch(p, args, caller, signal, armed, state) {
    const interrupt = new Promise(resolve => { p.settleInterrupt = resolve; });
    let settled;
    try {
      settled = await settle({
        armed, signal, interrupt, short: SHORT_SETTLE.has(args.action),
        bounds: SHORT_PROBE_ACTIONS.has(args.action) ? { probeMs: 20 } : undefined,
        quiet: (ms, cap) => {
          let timer;
          const capped = new Promise(resolve => { timer = setTimeout(() => resolve({ quiet: false }), cap + 100); });
          return Promise.race([p.driver.quiet(state.frameId ? [state.frameId] : [], ms, cap), capped]).finally(() => clearTimeout(timer));
        },
        pendingRequests: () => p.devtools?.running(state.wall) ?? 0,
      });
    } finally {
      p.settleInterrupt = null;
    }
    if (state.delivered) return null;
    if (!p.connected) {
      await p.driver.reconnect();
      p.connected = true;
    }
    if (p.dialog) return this.#unobserved(p, args, 'DIALOG_OPEN', state, caller);
    const loadError = state.load && await Promise.race([state.load, Promise.resolve(null)]);
    const result = { action: args.action, disposition: 'executed', tabId: p.id, ref: state.ref,
      code: state.code ?? (loadError && loadError.code !== 'ERR_ABORTED' ? 'NAVIGATION_FAILED' : undefined) };
    const lines = [];
    if (settled.loading) lines.push(`signal loading ${quote(displayURL(p.contents.getURL()))} (observe again for the finished page)`);
    let model;
    try { model = await this.#perceive(p, caller, signal); } catch (first) {
      if (signal.aborted) throw first;
      try { model = await this.#perceive(p, caller, signal); } catch (second) {
        if (signal.aborted) throw second;
        return this.#unobserved(p, args, second.code ?? 'OBSERVE_FAILED', state, caller);
      }
    }
    return this.#present(p, model, caller, result, {
      snapshot: args.snapshot ?? 'diff', screenshot: args.screenshot === true, lines, value: state.value, state,
    });
  }

  #unobserved(p, args, cause, state = {}, caller = null) {
    return buildUnobserved(p, args, cause, state, caller, { signals: this.#connection.signals, nativeRequests: this.nativeRequests });
  }

  #plain(p, action, text) {
    return { action, disposition: 'executed', tabId: p.id, text };
  }

  #dialogFirst(p, caller, action) {
    return buildDialogFirst(p, caller, action, { nativeRequests: this.nativeRequests });
  }

  #drainSignals(p, caller, header = false) {
    return drainPageSignals(p, caller, { signals: this.#connection.signals, nativeRequests: this.nativeRequests, header });
  }

  async #read(p, args, caller, signal) {
    if (args.action === 'inspect') return this.#inspect(p, args, caller, signal);
    if (args.action === 'read' && (args.ref || args.target)) {
      const target = await this.#validate(p, args, caller, signal);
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
    const model = await this.#perceive(p, caller, signal);
    if (args.after) {
      return this.#present(p, model, caller, { action: args.after, disposition: 'executed', tabId: p.id }, { snapshot: 'diff' });
    }
    return this.#present(p, model, caller, {
      action: args.action, disposition: 'observed', tabId: p.id, code: met ? undefined : 'WAIT_TIMEOUT',
    }, { observe: args.action === 'read' ? { mode: 'text' } : args, screenshot: args.screenshot === true });
  }

  #wait(p, wait, caller, signal) {
    return waitForCondition(p, wait, caller, signal, {
      assertOwned: () => this.#connection.registry.owned(p.id, caller, signal),
      getUrl: () => p.contents.getURL(),
      textIncludes: query => p.driver.textIncludes(query),
    });
  }

  async #perceive(p, caller, signal, returning = false) {
    if (caller) this.#connection.registry.owned(p.id, caller, signal);
    else if (p.closed || this.#connection.closed || this.#connection.revoking) fail('CONNECTION_CLOSED', 'Page closed during trusted return');
    signal?.throwIfAborted();
    p.presentation.assertObservable(returning);
    const generation = p.presentation.generation;
    const frames = await p.driver.snapshot();
    let model;
    try { model = composeModel(frames); } catch (error) {
      fail(error.code ?? 'ROOT_UNAVAILABLE', 'The page root document could not be read; observe again (no input was replayed)');
    }
    if (caller) this.#connection.registry.owned(p.id, caller, signal);
    signal?.throwIfAborted();
    p.presentation.assertObservable(returning);
    if (p.presentation.generation !== generation) fail('PRESENTATION_CHANGED', 'Presentation changed during observation');
    retirePerceivedRefs(p, model, generation, { refs: this.#connection.refs });
    p.model = model;
    p.modelFresh = { generation, url: p.contents.getURL(), at: Date.now() };
    return model;
  }

  #present(p, model, caller, result, options = {}) {
    return presentModel(p, model, caller, result, options, {
      refs: this.#connection.refs, signals: this.#connection.signals, nativeRequests: this.nativeRequests, pages: this.#connection.registry.pages,
      nextSnapshotId: () => `s${++this.#snapshotSequence}`,
      takeScreenshot: (tab, tabModel, snapId) => this.#screenshot(tab, tabModel, snapId),
    });
  }

  async #screenshot(p, model, snapshotId) {
    const root = await this.#rootFrame(p);
    const image = await this.#captureImage(p);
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

  async #captureImage(p) {
    await p.driver.presented();
    let image;
    try { image = await p.contents.capturePage(undefined, { stayHidden: true, stayAwake: true }); } catch { image = null; }
    if (!image || image.isEmpty()) fail('CAPTURE_FAILED', 'Browser image capture failed; observe again without replaying input');
    return image;
  }

  async #rootFrame(p) {
    const root = (await p.driver.refresh()).find(frame => !frame.parentId);
    if (!root) fail('STALE_FRAME', 'The root frame is not available; observe again');
    return root;
  }

  #liveRef(p, ref) {
    return lookupLiveRef(p, ref, { refs: this.#connection.refs, pages: this.#connection.registry.pages });
  }

  #staleRef(p, entry, reason) {
    return failStaleRef(p, entry, reason, { refs: this.#connection.refs });
  }

  #frameOf(p, ref) {
    return resolveFrameRef(p, ref, { refs: this.#connection.refs, pages: this.#connection.registry.pages });
  }

  async #targetEntry(p, target, caller, signal) {
    const model = await this.#perceive(p, caller, signal);
    const frameId = target.frame ? this.#frameOf(p, target.frame).id : undefined;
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
    const refFor = item => this.#connection.refs.ref({ tabId: p.id, frameId: item.frameId, documentId: item.documentId, id: item.id,
      role: item.role, name: item.name, generation });
    if (matches.length !== 1) {
      const shown = (matches.length ? matches : []).slice(0, 10);
      fail(matches.length ? 'AMBIGUOUS_TARGET' : 'TARGET_NOT_FOUND',
        matches.length ? `${matches.length} elements match; act on one ref` : 'No element matches; observe or use find',
        { candidates: shown.map(item => `${refFor(item)} ${item.role}${item.name ? ` ${quote(clipText(item.name, 60))}` : ''}`) });
    }
    return this.#connection.refs.lookup(refFor(matches[0]));
  }

  async #validate(p, args, caller, signal, onPreparation = () => {}) {
    const input = !['read', 'inspect'].includes(args.action);
    this.#connection.registry.owned(p.id, caller, signal, input);
    const entry = args.ref ? this.#liveRef(p, args.ref) : await this.#targetEntry(p, args.target, caller, signal);
    await p.driver.refresh();
    const frame = p.driver.frames.get(entry.frameId);
    if (!frame) this.#staleRef(p, entry, 'is in a frame that is gone');
    if (input) await p.driver.inputReady(frame, signal);
    if (!input) {
      const described = await p.driver.describe(frame, entry.id, entry.documentId);
      assertDescribedRef(p, entry, described, { refs: this.#connection.refs });
      const objectId = await p.driver.resolveObject(frame, entry.id, entry.documentId);
      return { frame, entry, ref: entry.ref, objectId };
    }
    const inspected = await p.driver.inspectTarget(frame, entry.id, entry.documentId);
    assertDescribedRef(p, entry, inspected, { refs: this.#connection.refs });
    const item = p.model?.byKey.get(`${entry.frameId}:${entry.documentId}:${entry.id}`);
    const now = inspected.view ?? await p.driver.inView(frame, entry.id, entry.documentId);
    const needsScroll = !now.inView || (frame.parentId && !item?.inView);
    const keepObject = args.action !== 'click' && args.action !== 'scroll';
    let objectId = null;
    if (needsScroll || keepObject) {
      objectId = await p.driver.resolveObject(frame, entry.id, entry.documentId);
    }
    try {
      if (needsScroll) {
        await p.driver.prepare(frame, objectId, () => onPreparation('scrolled'),
          now.proxied ? { id: entry.id, documentId: entry.documentId } : null);
        if (!keepObject) {
          await p.driver.release(frame, objectId).catch(() => {});
          objectId = null;
        }
      }
      this.#connection.registry.owned(p.id, caller, signal, true);
      const point = await p.driver.pointFor(frame, entry.id, entry.documentId, signal);
      this.#connection.registry.owned(p.id, caller, signal, true);
      return { frame, entry, ref: entry.ref, objectId, point, info: inspected.info ?? null };
    } catch (error) {
      if (objectId) await p.driver.release(frame, objectId).catch(() => {});
      throw error;
    }
  }

  async #validatePoint(p, args, caller, signal) {
    this.#connection.registry.owned(p.id, caller, signal, true);
    const shot = p.shot;
    const { x, y, snapshotId } = args.point;
    if (!shot) fail('POINTS_UNAVAILABLE', 'Points need the latest snapshot taken with screenshot:true (with points in its view line)');
    if (snapshotId !== shot.snapshotId) fail('STALE_COORDINATES', `Points come only from the tab's latest screenshot (${shot.snapshotId})`);
    if (shot.generation !== p.presentation.generation) fail('STALE_COORDINATES', 'The presentation changed since the screenshot');
    if (!(x >= 0 && y >= 0 && x < shot.w && y < shot.h)) fail('INVALID_COORDINATES', 'Coordinates are outside the screenshot viewport');
    const root = await this.#rootFrame(p);
    await p.driver.inputReady(root, signal);
    const now = await p.driver.viewport(root);
    if (now?.documentId !== shot.documentId || now.w !== shot.w || now.h !== shot.h || now.x !== shot.x || now.y !== shot.y) {
      fail('STALE_COORDINATES', 'The document, viewport or scroll changed since the screenshot');
    }
    const image = await this.#captureImage(p);
    const size = shot.image.getSize(), current = image.getSize();
    const sx = size.width / shot.w, sy = size.height / shot.h;
    const left = Math.max(0, Math.min(shot.w - TILE, x - TILE / 2)), top = Math.max(0, Math.min(shot.h - TILE, y - TILE / 2));
    const tile = { x: Math.floor(left * sx), y: Math.floor(top * sy), width: Math.ceil(TILE * sx), height: Math.ceil(TILE * sy) };
    if (current.width !== size.width || current.height !== size.height
      || !shot.image.crop(tile).toBitmap().equals(image.crop(tile).toBitmap())) {
      fail('STALE_COORDINATES', 'The pixels around the point changed since the screenshot');
    }
    const chain = await p.driver.hitChain({ x, y });
    const last = chain.hops.at(-1);
    const where = hop => `${hop.role}${hop.name ? ` ${quote(hop.name)}` : ''}${hop.src ? ` from ${quote(hostOf(hop.src))}` : ''}`
      + ` in ${quote(hostOf(hop.document.url))}`;
    if (chain.unverified) fail('POINT_UNVERIFIED', `The point cannot be verified through its frames: ${chain.unverified}`);
    if (!last || chain.opacity < MIN_POINT_OPACITY || !last.visible) {
      fail('POINT_HIDDEN_TARGET', `The point hits ${last ? where(last) : 'nothing'}, which is transparent or hidden; act on a ref instead`);
    }
    this.#connection.registry.owned(p.id, caller, signal, true);
    return { frame: root, point: { x, y } };
  }

  async #perform(p, target, args, caller, signal, markSent, state) {
    const { frame, entry, point, objectId } = target;
    const dispatch = async (method, params, sessionId, onDispatch = () => {}) => {
      const expected = method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' ? 'pointerdown'
        : method === 'Input.dispatchKeyEvent' && ['rawKeyDown', 'keyDown'].includes(params.type) ? 'keydown' : null;
      const credits = [];
      try {
        return await p.driver.send(method, params, sessionId, undefined, () => {
          this.#connection.registry.owned(p.id, caller, signal, true);
          onDispatch();
          markSent();
          credits.push(p.driver.expectInput('value'));
          if (expected) credits.push(p.driver.expectInput(expected));
        });
      } finally { for (const credit of credits) p.driver.settleCredit(credit); }
    };
    const guarded = async (type, send) => {
      if (!entry) return send();
      const others = type === 'pointerdown' ? []
        : [...p.driver.frames.values()].filter(other => other.id !== frame.id && other.contextId !== undefined);
      const armed = await p.driver.armGuard(frame, entry.id, type, entry.documentId);
      if (!armed?.armed) fail('STALE_REF', `${entry.ref} was replaced before dispatch`);
      await Promise.all(others.map(other => p.driver.armGuard(other, 0, type).catch(() => null)));
      let outcome;
      try { await send(); } finally {
        outcome = await p.driver.disarmGuard(frame).catch(() => null);
        const strays = await Promise.all(others.map(other => p.driver.disarmGuard(other).catch(() => null)));
        if (outcome && strays.some(stray => stray?.fired)) outcome = { ...outcome, inside: false };
      }
      return outcome;
    };
    const missed = outcome => !!entry && !(outcome?.fired && outcome.inside);
    if (args.action === 'click') {
      let pressed = false;
      let mismatch = false;
      try {
        const outcome = await guarded('pointerdown', () => dispatch('Input.dispatchMouseEvent',
          { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 }, undefined, () => { pressed = true; }));
        mismatch = missed(outcome);
      } finally {
        if (pressed) {
          const at = mismatch ? { x: -100000, y: -100000 } : point;
          await p.driver.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 });
        }
      }
      if (mismatch) state.code = 'TARGET_MISMATCH';
      return;
    }
    if (args.action === 'scroll') {
      const dx = args.deltaX ?? 0, dy = args.deltaY ?? 0;
      const scrollFrame = frame;
      const start = entry
        ? `(()=>{const s=globalThis.__independentState;return s&&s.documentId===${JSON.stringify(entry.documentId)}?s.resolve(${Number(entry.id)}):null})()`
        : `document.elementFromPoint(${point.x},${point.y})`;
      const scroller = await p.driver.evaluate(scrollFrame, `(()=>{
        let el=${start};
        if(!el||!el.isConnected||el.matches('iframe,frame'))throw new Error('Explicit frame target required');
        while(el && el!==document.scrollingElement){
          const style=getComputedStyle(el);
          if((${dy}!==0 && el.scrollHeight>el.clientHeight && /(auto|scroll)/.test(style.overflowY))
            ||(${dx}!==0 && el.scrollWidth>el.clientWidth && /(auto|scroll)/.test(style.overflowX)))return el;
          el=el.parentElement||el.getRootNode()?.host;
        }
        return document.scrollingElement;
      })()`, false);
      if (!scroller.objectId) fail('INVALID_SCROLL_TARGET', 'No connected native scrolling container');
      try {
        this.#connection.registry.owned(p.id, caller, signal, true);
        await p.driver.callOn(scrollFrame, scroller.objectId, `function(x,y){
          if(!this.isConnected)throw new Error('Scroller replaced');
          this.scrollBy({left:x,top:y,behavior:'instant'});
          return {x:this.scrollLeft,y:this.scrollTop};
        }`, [dx, dy], true, markSent);
      } finally { await p.driver.release(scrollFrame, scroller.objectId); }
      return;
    }
    {
      const info = target.info ?? await p.driver.callOn(frame, objectId, `function() {
        const s = globalThis.__independentState;
        return {connected:this.isConnected,disabled:!!this.disabled,readOnly:!!this.readOnly,
          tag:this.tagName,type:this.type,multiple:!!this.multiple,editable:this.isContentEditable,
          sensitive:!!(s && s.sensitive(this))};
      }`);
      if (!info.connected || info.disabled || info.readOnly) fail('NOT_ACTIONABLE', 'Target is replaced, disabled or readonly');
      if (args.action === 'upload') {
        if (info.tag !== 'INPUT' || info.type !== 'file' || (!info.multiple && args.files.length !== 1)) fail('INVALID_UPLOAD_TARGET', 'Upload requires a matching explicit file input');
        const files = await this.#connection.registry.validateFiles(args.files, info.multiple);
        this.#connection.registry.owned(p.id, caller, signal, true);
        await dispatch('DOM.setFileInputFiles', { files, objectId }, frame.sessionId);
      } else if (args.action === 'select') {
        if (info.tag !== 'SELECT' || (!info.multiple && args.values.length !== 1)) fail('INVALID_SELECT_TARGET', 'Target must be a select with matching multiplicity');
        const valid = await p.driver.callOn(frame, objectId, 'function(values){return values.every(v=>Array.from(this.options).some(o=>o.value===v&&!o.disabled))}', [args.values]);
        if (!valid) fail('INVALID_OPTION', 'An exact enabled option is missing');
        this.#connection.registry.owned(p.id, caller, signal, true);
        await p.driver.callOn(frame, objectId, `function(values){
          if(!this.isConnected||this.disabled)throw new Error('changed');
          for(const option of this.options)option.selected=values.includes(option.value);
          this.dispatchEvent(new Event('input',{bubbles:true}));
          this.dispatchEvent(new Event('change',{bubbles:true}));
        }`, [args.values], true, markSent);
      } else {
        if (['fill', 'type'].includes(args.action) && !info.editable
          && !(info.tag === 'TEXTAREA' || (info.tag === 'INPUT' && !['file', 'button', 'submit', 'reset', 'checkbox', 'radio', 'hidden'].includes(info.type)))) {
          fail('INVALID_TEXT_TARGET', 'Target is not an editable text input');
        }
        const assertSensitiveInputAllowed = () => {
          if (['fill', 'type'].includes(args.action) && info.sensitive && args.text && this.#connection.control.automationMode !== 'elevated') {
            fail('SENSITIVE_INPUT_REFUSED', 'Typing into sensitive fields (passwords, OTP, verification codes) requires human handoff in standard mode; clear with text:"" or opt in with WB_AUTOMATION_MODE=elevated');
          }
        };
        assertSensitiveInputAllowed();
        await dispatch('DOM.focus', { objectId }, frame.sessionId);
        const ensureEditable = async () => {
          await p.driver.refresh();
          if (p.driver.frames.get(frame.id)?.documentId !== frame.documentId) fail('STALE_FRAME', 'Document changed after focus');
          const stillLive = await p.driver.callOn(frame, objectId, 'function(){return this.isConnected&&!this.disabled&&!this.readOnly'
            + '&&this.getRootNode().activeElement===this&&this.ownerDocument.hasFocus()}');
          if (!stillLive) fail('TARGET_CHANGED', 'Target changed or lost focus after focus; no text was replayed');
          this.#connection.registry.owned(p.id, caller, signal, true);
        };
        const key = async ({ text, ...data }) => {
          await ensureEditable();
          let pressed = false;
          const down = text ? { type: 'keyDown', ...data, text, unmodifiedText: text } : { type: 'rawKeyDown', ...data };
          try {
            const outcome = await guarded('keydown', () => dispatch('Input.dispatchKeyEvent', down,
              undefined, () => { pressed = true; }));
            if (missed(outcome)) state.code = 'TARGET_MISMATCH';
          } finally {
            if (pressed) await p.driver.send('Input.dispatchKeyEvent', { type: 'keyUp', ...data });
          }
          return state.code !== 'TARGET_MISMATCH';
        };
        const insert = async () => {
          assertSensitiveInputAllowed();
          await ensureEditable();
          const outcome = await guarded('beforeinput', () => dispatch('Input.insertText', { text: args.text }, undefined, assertSensitiveInputAllowed));
          if (missed(outcome)) state.code = 'TARGET_MISMATCH';
        };
        if (args.action === 'fill') {
          if (await key({ key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }) && await key(keys.Backspace) && args.text) await insert();
        } else if (args.action === 'type') {
          if (args.text) await insert();
        } else if (args.action === 'press') await key(keys[args.key]);
      }
    }
  }

  #revoke() {
    if (this.#revokeFlight) return this.#revokeFlight;
    this.#connection.revoking = true;
    this.#connection.analysis.close();
    for (const p of this.#connection.registry.pages.values()) this.#connection.control.pause(p, 'permission-revocation');
    this.permissions.close();
    const disposition = {
      connectionId: this.connectionId, disposition: 'terminating-revocation',
      confirmed: false, closesConnection: true,
    };
    this.#revokeFlight = Promise.resolve().then(() => this.onRevokeConnection(disposition)).then(
      () => ({ ...disposition, reason: 'Gateway must confirm companion process exit; this process cannot confirm its own termination' }),
      () => ({ ...disposition, reason: 'Companion termination was not confirmed; automation remains blocked' }),
    );
    return this.#revokeFlight;
  }

  async close() {
    if (this.#connection.closed) return;
    this.#connection.closed = true;
    const analysisClosed = this.#connection.analysis.close();
    this.permissions.close();
    for (const p of this.#connection.registry.pages.values()) {
      this.#connection.queue.abort(p.id, new BrowserHostError('CONNECTION_CLOSED', 'Browser connection closed'));
      if (!p.frame.isDestroyed()) p.frame.destroy();
    }
    this.dialogs.close();
    await this.#connection.profiles.closeTemporarySessions();
    await analysisClosed;
  }
}
