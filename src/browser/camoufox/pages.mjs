import { captureInspectionResponse } from '../devtools/inspection.mjs';
import { handoffHttpMode } from '../devtools/handoff-http.mjs';
import { handoffHttpEnabled, inspectionRegistration } from '../../shared/inspection-policy.mjs';
import path from 'node:path';
import { bounded, pause } from '../../shared/async.mjs';
import { DevToolsRecorder } from '../devtools/recorder.mjs';
import { CONTROL_SIGNALS } from '../common/signals.mjs';
import { BrowserHostError, fail, pageURL } from '../../shared/contract.mjs';
import {
  assertLiveCaller, MAX_SESSION_TABS, ownerPages, releaseClosedPage, validateUploadFiles,
} from '../common/host-common.mjs';
import { fixtureSource } from './fixture-replay.mjs';
import { CamoufoxFrameDriver } from './driver.mjs';
import { CamoufoxPresentation } from './presentation.mjs';

export class PageRegistry {
  pages = new Map();
  #nextTab;
  #firstWindowCued = false;

  constructor(connection) {
    this.#nextTab = connection.newHandleSequence();
    this.connection = connection;
    this.host = connection.host;
  }

  assertCaller(caller, signal) {
    assertLiveCaller(caller, signal, this.connection.closed || this.connection.revoking);
  }

  owned(tabId, caller, signal, input = false, allowDisconnected = false, dialogCleanup = false) {
    this.assertCaller(caller, signal);
    const p = this.pages.get(tabId);
    if (!p || p.closed) fail('CLOSED_TAB', 'Unknown or closed tab');
    if (p.owner !== caller.sessionId) fail('FOREIGN_TAB', 'Tab is owned by another session');
    if (p.profile.state !== 'open') fail('CLOSED_SESSION', 'Browser session is closing or closed');
    if (input && p.paused) fail('AUTOMATION_PAUSED', `Automation paused: ${p.paused}; only the person can resume it from the #nav-bar`, { paused: p.paused });
    if (input && !p.visible) fail('PAGE_HIDDEN', 'Page is hidden; show and observe before input');
    if (input && !p.connected && !allowDisconnected) fail('DEBUGGER_DISCONNECTED', 'Browser disconnected; observe or explicitly navigate before new input');
    if (input && !dialogCleanup) p.driver.assertNoDialogCleanup();
    if (input) p.presentation.assertAutomation(p.actorGeneration ?? p.presentation.generation);
    return p;
  }

  signal(p, event) {
    if (p.closed) return;
    if (p.presentation.mode !== 'automation' && !CONTROL_SIGNALS.has(event.kind)) return;
    this.connection.signals.push(p.owner, { tabId: p.id, ...event });
  }

  ownerPages(owner) { return ownerPages(this.pages, owner); }

  onJugglerMessage(runtime, method, params, sessionId) {
    if (method === 'Browser.attachedToTarget') {
      const info = params.targetInfo ?? {};
      const targetId = info.targetId;
      if (runtime.bySessionId.has(params.sessionId)) return;
      const opener = info.openerId ? runtime.byTargetId.get(info.openerId) : null;
      if (opener && !opener.closed && opener.profile.state === 'open') {
        const popup = this.#registerPage({
          owner: opener.owner, profile: opener.profile, runtime,
          sessionId: params.sessionId, targetId,
          actor: opener.actor,
        });
        if (opener.presentation.mode !== 'automation' || opener.paused) {
          popup.paused = opener.paused ?? 'inherited-native-handoff';
          popup.presentation.beginDrain('inherited-native-handoff');
          popup.presentation.enterNative('inherited-native-handoff');
          this.connection.control.devtoolsMode(popup);
        } else {
          this.signal(opener, { kind: 'popup', popupTabId: popup.id, title: '', url: '' });
          opener.settleInterrupt?.('popup');
        }
        popup.driver.start().catch(() => {});
        return;
      }
      if (targetId) {
        const waiter = runtime.attachWaiters.get(targetId);
        if (waiter) {
          runtime.attachWaiters.delete(targetId);
          waiter(params);
        } else {
          runtime.bufferedAttaches.set(targetId, params);
        }
      }
      return;
    }
    if (method === 'Browser.detachedFromTarget') {
      if (params.sessionId) runtime.earlyMessages.delete(params.sessionId);
      if (params.targetId) runtime.bufferedAttaches.delete(params.targetId);
      const p = runtime.bySessionId.get(params.sessionId) ?? runtime.byTargetId.get(params.targetId);
      if (p && !p.closed) {
        if (p.paused || p.dialog || p.presentation.mode !== 'automation') runtime.lostProtectedPage = true;
        this.closePageRecord(p);
      }
      return;
    }
    if (method === 'Browser.downloadCreated') {
      const p = runtime.byTargetId.get(params.pageTargetId);
      if (!p || p.closed) return;
      const isPrivate = p.presentation.mode !== 'automation';
      const safeName = path.basename(String(params.suggestedFileName || 'download')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120) || 'download';
      const item = {
        id: params.uuid, tabId: p.id, url: params.url,
        filename: safeName,
        path: path.join(p.profile.downloadDir, params.uuid),
        state: 'progressing', receivedBytes: 0, totalBytes: 0, private: isPrivate,
      };
      runtime.downloadsByUuid.set(params.uuid, { item, page: p });
      p.profile.activeDownloads.add(item);
      if (!isPrivate) {
        p.downloads.push(item);
        this.signal(p, { kind: 'download', id: item.id, name: safeName, state: 'started', bytes: 0 });
      }
      return;
    }
    if (method === 'Browser.downloadFinished') {
      const record = runtime.downloadsByUuid.get(params.uuid);
      if (!record) return;
      runtime.downloadsByUuid.delete(params.uuid);
      const { item, page: p } = record;
      p.profile.activeDownloads.delete(item);
      item.state = params.canceled ? 'cancelled' : params.error ? 'interrupted' : 'completed';
      if (params.error) item.error = params.error;
      if (!item.private && !p.closed) {
        this.signal(p, { kind: 'download', id: item.id, name: item.filename, state: item.state, bytes: item.receivedBytes });
      }
      this.connection.profiles.scheduleProfileIdle(p.profile);
      return;
    }
    if (sessionId) {
      const p = runtime.bySessionId.get(sessionId);
      if (p && !p.closed) {
        if (method === 'Page.workerCreated') {
          p.trafficWorkerSeen = true;
          this.connection.traffic.invalidate(p);
        }
        if ((method === 'Network.requestFinished' || method === 'Network.requestFailed') && p.trafficRule?.throttled === params.requestId) {
          this.connection.traffic.invalidate(p);
        }
        const modifiedBy = method === 'Network.requestWillBeSent' ? this.connection.traffic.request(p, params) : undefined;
        if (method === 'Network.responseReceived' && p.trafficRule?.responseId === params.requestId) {
          this.connection.traffic.response(p, params.requestId);
        }
        if (method === 'Network.requestFailed' && p.trafficRule?.responseId === params.requestId) this.connection.traffic.invalidate(p);
        const source = method === 'Network.requestWillBeSent' && fixtureSource(p, params, this.connection.traffic.endpoint);
        p.driver.onMessage(method, modifiedBy || source ? { ...params, ...source, modifiedBy } : params);
      }
      else if (!p) {
        let queue = runtime.earlyMessages.get(sessionId);
        if (!queue) { queue = []; runtime.earlyMessages.set(sessionId, queue); }
        if (queue.length < 256) queue.push({ method, params });
      }
    }
  }

  #registerPage({ owner, profile, runtime, sessionId, targetId, actor = null }) {
    const id = `t${this.#nextTab()}`;
    const navListeners = new Set();
    const p = {
      id, owner, profile, runtime, sessionId, targetId, actor,
      currentUrl: 'about:blank', currentTitle: '',
      visible: true, connected: true, closed: false, closedByAgent: false,
      paused: null, actorGeneration: null, privateSince: null,
      model: null, base: null, shot: null, cursor: null,
      dialog: null, downloads: [], returnAttempt: 0, returnFailure: null,
      onDomContentLoaded: null, dialogOpened: null, nativeRequestOpened: null, settleInterrupt: null,
      navListeners,
      emitNavigation: event => { for (const fn of navListeners) fn(event); },
    };
    p.presentation = new CamoufoxPresentation({
      id,
      sessionLabel: `${profile.name} (${profile.id})`,
      locale: this.host.locale,
      isElevated: () => this.connection.control.automationMode === 'elevated',
      onSync: () => this.connection.control.syncControlBar(runtime),
      onProtect: this.host.fenceCrashRecovery,
    });
    p.devtools = new DevToolsRecorder(
      () => inspectionRegistration.enabled && p.paused ? 'paused' : p.presentation.mode,
      sid => (typeof sid === 'string' && sid.startsWith('rdp:service_worker') ? 'service_worker'
        : typeof sid === 'string' && sid.startsWith('rdp:shared_worker') ? 'shared_worker'
          : typeof sid === 'string' && (sid.startsWith('worker:') || sid.startsWith('rdp:worker')) ? 'worker' : 'iframe'),
      profile.devtoolsPrivacy, inspectionRegistration.enabled ? entry => captureInspectionResponse(p, entry) : undefined, this.host.policy.correlationHeaders,
      handoffHttpEnabled ? () => handoffHttpMode(p, p.visible && runtime.activeTabId === p.id && runtime.toolbar?.mounted) : undefined,
      this.connection.inspectionSchemas,
    );
    p.driver = new CamoufoxFrameDriver({
      page: p, process: runtime.proc, sessionId, rdp: runtime.rdp,
      invalidate: reason => this.connection.control.invalidate(p, reason),
    });
    p.onInvestigationNavigation = () => {
      p.fixtureEpoch = (p.fixtureEpoch ?? 0) + 1;
      this.connection.traffic.invalidate(p);
      this.connection.analysis.invalidate(p, { navigation: true });
    };
    p.onNavigated = url => {
      if (!p.closed && p.presentation.mode === 'automation') {
        this.signal(p, { kind: 'navigated', url, title: p.currentTitle });
      }
    };
    p.onTrustedInput = kind => {
      if (p.closed || p.presentation.mode !== 'automation') return;
      this.host.fenceCrashRecovery();
      p.paused = 'unexpected-page-input';
      p.presentation.failClosed('unexpected-page-input');
      this.connection.control.invalidate(p, 'unexpected-page-input');
      this.signal(p, { kind: 'state', state: `paused (${kind}: unexpected-page-input)` });
    };
    p.onDialogOpened = evt => {
      if (p.closed) return;
      this.host.fenceCrashRecovery();
      p.dialog = { ...evt, attempted: false };
      this.connection.analysis.invalidate(p);
      if (p.presentation.mode !== 'automation') return;
      const req = this.#nativeDialog(p, p.dialog);
      this.signal(p, { kind: 'dialog', type: evt.type, message: evt.message, requestRef: req?.requestRef });
      p.settleInterrupt?.('dialog');
      p.dialogOpened?.();
    };
    p.onDialogClosed = () => {
      if (p.dialog?.nativeRequest) this.host.nativeRequests.withdraw(p.dialog.nativeRequest, 'Dialog closed');
      p.dialog = null;
    };
    p.onFileChooserOpened = evt => {
      if (p.closed || p.presentation.mode !== 'automation') return;
      this.host.fenceCrashRecovery();
      this.#nativeFilePicker(p, evt);
    };
    this.pages.set(id, p);
    runtime.bySessionId.set(sessionId, p);
    runtime.byTargetId.set(targetId, p);
    const early = runtime.earlyMessages.get(sessionId);
    if (early) {
      runtime.earlyMessages.delete(sessionId);
      for (const msg of early) p.driver.onMessage(msg.method, msg.params);
    }
    runtime.activeTabId = id;
    this.connection.control.activeTabId = id;
    this.connection.control.syncControlBar(runtime);
    return p;
  }

  #nativeDialog(p, dialogRecord) {
    const actor = p.actor;
    if (!actor || p.paused || p.presentation.mode !== 'automation') return null;
    const generation = p.presentation.generation;
    let record;
    try {
      record = this.host.nativeRequests.create({
        page: p, caller: actor.caller, signal: actor.signal, kind: 'javascript-dialog',
        context: {
          type: dialogRecord.type,
          message: String(dialogRecord.message ?? ''),
          ...(dialogRecord.type === 'prompt' ? { defaultValue: String(dialogRecord.defaultValue ?? '') } : {}),
        },
        options: [
          { label: 'Accept', metadata: { accept: true }, value: true },
          { label: 'Dismiss', metadata: { accept: false }, value: false },
        ],
        isCurrent: () => !p.closed && p.connected && !p.paused
          && (p.dialog === dialogRecord || record?.state === 'responding')
          && (!dialogRecord.attempted || record?.state === 'responding')
          && p.presentation.mode === 'automation' && p.presentation.generation === generation,
        validate: (response, accept) => {
          if (response.files !== undefined || (response.text !== undefined && dialogRecord.type !== 'prompt')) {
            fail('INVALID_NATIVE_RESPONSE', 'Dialog accepts an offered decision; text is only valid for prompts');
          }
          if (response.cancel) return { accept: false };
          if (typeof accept !== 'boolean') fail('INVALID_NATIVE_RESPONSE', 'Choose a current dialog option');
          return {
            accept,
            promptText: accept && dialogRecord.type === 'prompt'
              ? String(response.text ?? dialogRecord.defaultValue ?? '')
              : undefined,
          };
        },
        respond: async (response, caller, signal) => {
          this.owned(p.id, caller, signal, true, false, true);
          if (p.dialog !== dialogRecord || dialogRecord.attempted) {
            fail('DIALOG_UNCERTAIN', 'Dialog response already dispatched or closed');
          }
          dialogRecord.attempted = true;
          await bounded(p.driver.handleDialog(dialogRecord.dialogId, response.accept, response.promptText),
            15000, 'Dialog response', signal);
          await p.driver.waitForIdle(signal);
          if (p.dialog === dialogRecord) p.dialog = null;
          this.connection.control.invalidate(p, 'dialog-handled');
          return { requestRef: record.requestRef, kind: record.kind, resolution: 'resolved' };
        },
        withdraw: () => {},
      });
      dialogRecord.nativeRequest = record;
      return record;
    } catch {
      return null;
    }
  }

  #nativeFilePicker(p, evt) {
    const actor = p.actor;
    const root = p.driver.rootFrame();
    if (!actor || p.paused || p.presentation.mode !== 'automation' || !root || !evt?.element?.objectId) return null;
    const generation = p.presentation.generation;
    const multiple = Boolean(evt.multiple);
    const frameId = evt.frameId || root.frameId;
    let record;
    const current = () => !p.closed && p.connected && !p.paused && p.visible
      && p.presentation.mode === 'automation' && p.presentation.generation === generation;
    try {
      record = this.host.nativeRequests.create({
        page: p, caller: actor.caller, signal: actor.signal, kind: 'file-picker',
        context: {
          frameId,
          mode: multiple ? 'selectMultiple' : 'selectSingle',
          disclosure: 'Selecting files exposes their contents to this website',
        },
        options: [],
        isCurrent: current,
        validate: async response => {
          if (response.optionRef !== undefined || response.text !== undefined) {
            fail('INVALID_NATIVE_RESPONSE', 'File picker accepts explicit file paths or cancel');
          }
          if (response.cancel) return [];
          return this.validateFiles(response.files, multiple);
        },
        respond: async (files, caller, signal) => {
          if (!files.length) return { requestRef: record.requestRef, kind: record.kind, resolution: 'cancelled' };
          this.owned(p.id, caller, signal, true);
          await bounded(p.driver.setFileInputFiles(frameId, evt.element.objectId, files, { signal }),
            15000, 'File picker response', signal);
          this.connection.control.invalidate(p, 'file-picker-responded');
          return { requestRef: record.requestRef, kind: record.kind, resolution: 'selected' };
        },
        withdraw: () => {
          const f = p.driver.frames.get(frameId) ?? root;
          if (f && evt.element?.objectId) p.driver.disposeObject(f, evt.element.objectId);
        },
      });
      return record;
    } catch {
      return null;
    }
  }

  closePageRecord(p) {
    if (p.closed) return;
    if (!p.closedByAgent) this.signal(p, { kind: 'closed', closedTabId: p.id });
    p.closed = true;
    this.connection.traffic.invalidate(p);
    p.connected = false;
    this.connection.analysis.invalidate(p);
    p.runtime?.rdp?.detachTab(p.id);
    this.host.nativeRequests.withdrawPage(p);
    this.connection.refs.retireTab(p.id);
    p.runtime?.bySessionId.delete(p.sessionId);
    p.runtime?.byTargetId.delete(p.targetId);
    this.connection.queue.abort(p.id, new BrowserHostError('CLOSED_TAB', 'Tab closed'));
    p.presentation.destroy();
    releaseClosedPage(p);
    this.connection.profiles.scheduleProfileIdle(p.profile);
  }

  validateFiles(files, multiple) {
    return validateUploadFiles(files, multiple, { dataRoot: this.host.dataRoot, connectionDataDir: this.host.dataDir });
  }

  async #createPage(caller, profile, url, signal) {
    const owner = caller.sessionId;
    if (this.ownerPages(owner).length >= MAX_SESSION_TABS) {
      fail('TAB_LIMIT', `At most ${MAX_SESSION_TABS} open tabs are allowed per caller`);
    }
    return this.connection.profiles.withProfileRuntime(profile, async runtime => {
      if (!runtime || runtime.closed || !runtime.proc || runtime.proc.closed) {
        fail('CLOSED_SESSION', `Browser runtime for session ${profile.id} is closed`);
      }
      const res = await runtime.proc.send('Browser.newPage', profile.browserContextId ? { browserContextId: profile.browserContextId } : {}, undefined, { signal });
      const targetId = res.targetId;
      if (!targetId) fail('BROWSER_ERROR', 'Camoufox did not return a targetId for Browser.newPage');

      let attachedInfo = runtime.bufferedAttaches.get(targetId) ?? null;
      if (attachedInfo) {
        runtime.bufferedAttaches.delete(targetId);
      } else {
        const waitAttach = new Promise(resolve => { runtime.attachWaiters.set(targetId, resolve); });
        try {
          attachedInfo = await bounded(waitAttach, 10000, 'Camoufox page attach', signal);
        } finally {
          runtime.attachWaiters.delete(targetId);
        }
      }
      if (profile.state !== 'open' || runtime.closed || this.connection.closed || this.connection.revoking) {
        await runtime.proc.send('Page.close', {}, attachedInfo.sessionId, { timeoutMs: 3000 }).catch(() => {});
        fail('CLOSED_SESSION', 'Browser session closed during page creation');
      }
      const p = this.#registerPage({
        owner, profile, runtime, sessionId: attachedInfo.sessionId, targetId,
        actor: caller.requestOwner ?? { caller, signal },
      });
      await p.driver.start();
      const root = await p.driver.waitForRootFrame(2000, signal);
      if (!root) fail('ROOT_UNAVAILABLE', 'Camoufox root frame failed to initialize');
      if (runtime.rdp) {
        await runtime.rdp.attachTab(p.id, {
          matchTab: t => t.url === 'about:blank' || t.url === url,
          onResource: (phase, rtype, item, _from, target, networkEpoch) => {
            p.devtools?.recordRdp(phase, rtype, item, target?.targetType || null, networkEpoch);
          },
          watchResources: p.presentation.mode === 'automation',
        }).catch(() => {});
        this.connection.control.syncControlBar(runtime);
      }
      await this.navigatePage(p, url, signal);
      return p;
    });
  }

  async navigatePage(p, url, signal, { settleFollows = false } = {}) {
    const root = p.driver.rootFrame();
    if (!root) fail('ROOT_UNAVAILABLE', 'Root frame unavailable');
    let dclResolve;
    const dclPromise = new Promise(resolve => { dclResolve = resolve; });
    p.onDomContentLoaded = fid => { if (fid === root.frameId) dclResolve?.(); };
    try {
      await p.driver.send('Page.navigate', { frameId: root.frameId, url }, signal);
      await bounded(dclPromise, 15000, 'Page navigation', signal).catch(() => {});
      if (!settleFollows) await pause(80, signal);
    } finally {
      p.onDomContentLoaded = null;
    }
    p.currentUrl = p.driver.rootFrame()?.url || url;
    if (p.runtime?.rdp && !p.runtime.rdp.hasTab?.(p.id)) {
      p.runtime.rdp.attachTab(p.id, {
        matchTab: t => t.url === p.currentUrl,
        onResource: (phase, rtype, item, _from, target, networkEpoch) => {
          p.devtools?.recordRdp(phase, rtype, item, target?.targetType || null, networkEpoch);
        },
        watchResources: p.presentation.mode === 'automation',
      }).then(() => this.connection.control.syncControlBar(p.runtime)).catch(() => {});
    }
  }

  endSession(callerSessionId) {
    this.connection.signals.end(callerSessionId);
    for (const p of this.pages.values()) {
      if (p.owner === callerSessionId) {
        this.connection.traffic.invalidate(p);
        this.host.nativeRequests.withdrawPage(p);
      }
    }
  }

  listTabs(caller) {
    const tabs = this.ownerPages(caller.sessionId).map(p => {
      const priv = p.presentation.mode !== 'automation';
      return {
        tabId: p.id, sessionId: p.profile.id, sessionName: p.profile.name,
        profile: p.profile.profileSlug ?? null,
        persistent: p.profile.persistence === 'persistent',
        url: priv ? null : p.currentUrl, title: priv ? null : p.currentTitle,
        mode: p.presentation.mode, generation: p.presentation.generation,
        paused: p.paused, visible: p.visible, connected: p.connected, busy: this.connection.queue.isBusy(p.id),
        automationMode: this.connection.control.automationMode,
        returnFailure: p.returnFailure,
      };
    });
    return { automationMode: this.connection.control.automationMode, engine: 'camoufox', tabs };
  }

  async openTab(args, caller, signal) {
    await this.connection.inspectionSchemas.ready;
    if (args.sessionId) this.connection.profiles.assertSessionMutationAllowed(caller.sessionId);
    const profile = await this.connection.profiles.selectedSession(caller.sessionId, args.sessionId);
    const url = pageURL(args.url);
    const p = await this.#createPage(caller, profile, url, signal);
    if (!this.#firstWindowCued) {
      this.#firstWindowCued = true;
      this.connection.control.flashControlBar(p.id);
    }
    const model = await this.connection.observation.perceive(p, caller, signal);
    return this.connection.observation.present(p, model, caller, { action: 'open', disposition: 'executed', tabId: p.id }, {
      snapshot: args.snapshot ?? 'diff', screenshot: args.screenshot === true,
    });
  }

  requests(args, caller, signal) {
    const p = this.owned(args.tabId, caller, signal, false);
    p.presentation.assertObservable();
    return {
      tabId: p.id,
      pending: this.host.nativeRequests.list(p, caller?.requestOwner?.caller ?? caller),
    };
  }

  listDownloads(args, caller, signal) {
    const p = this.owned(args.tabId, caller, signal, false);
    p.presentation.assertObservable();
    return { items: structuredClone(p.downloads.filter(d => !d.private)) };
  }

  async closeTab(args, caller, signal) {
    const p = this.owned(args.tabId, caller, signal, false);
    p.closedByAgent = true;
    await p.runtime?.proc?.send('Page.close', {}, p.sessionId, { timeoutMs: 5000 }).catch(() => {});
    this.closePageRecord(p);
    return { disposition: 'executed', action: 'close_tab', tabId: p.id, text: 'tab closed' };
  }

  async respond(args, caller, signal) {
    const p = this.owned(args.tabId, caller, signal, true, false, true);
    let dispatched = false;
    try {
      const request = await bounded(this.host.nativeRequests.respond(
        p, caller?.requestOwner?.caller ?? caller, args.requestRef, args.response,
        () => { this.owned(p.id, caller, signal, true, false, true); dispatched = true; }, signal,
      ), 15000, 'Native response', signal);
      return {
        tabId: p.id, disposition: 'executed', request,
        pendingRequests: this.host.nativeRequests.list(p, caller?.requestOwner?.caller ?? caller),
      };
    } catch (error) {
      if (!dispatched) throw error;
      return { tabId: p.id, disposition: 'uncertain', replaySafe: false, reason: 'Native response or result failed; do not replay' };
    }
  }

  async handleDialog(args, caller, signal) {
    const p = this.owned(args.tabId, caller, signal, true, false, true);
    if (!p.dialog) fail('NO_DIALOG', 'No page JavaScript dialog is open');
    const dlg = p.dialog;
    if (dlg.attempted) fail('DIALOG_UNCERTAIN', 'Dialog response already dispatched; never replay an uncertain response');
    dlg.attempted = true;
    const promptText = args.accept && dlg.type === 'prompt' ? String(args.promptText ?? dlg.defaultValue ?? '') : undefined;
    try {
      await bounded(p.driver.handleDialog(dlg.dialogId, args.accept, promptText), 15000, 'Dialog response', signal);
    } catch {
      return {
        action: 'handle_dialog', tabId: p.id, disposition: 'uncertain', replaySafe: false, code: 'DIALOG_UNCERTAIN',
        text: 'note the dialog response may have been delivered; never repeat it; observe first',
      };
    }
    if (p.dialog === dlg) p.dialog = null;
    if (dlg.nativeRequest) this.host.nativeRequests.withdraw(dlg.nativeRequest, 'Handled via handle_dialog');
    this.connection.control.invalidate(p, 'dialog-handled');
    try {
      return await this.connection.queue.run(p.id, async laneSignal => {
        const model = await this.connection.observation.perceive(p, caller, laneSignal);
        return this.connection.observation.present(p, model, caller, { action: 'handle_dialog', disposition: 'executed', tabId: p.id }, { snapshot: 'diff' });
      }, signal);
    } catch (error) {
      return this.connection.observation.unobserved(p, { action: 'handle_dialog' }, error.code ?? 'OBSERVE_FAILED');
    }
  }
}
