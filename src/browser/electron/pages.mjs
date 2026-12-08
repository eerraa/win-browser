import { captureInspectionResponse } from '../devtools/inspection.mjs';
import { handoffHttpMode } from '../devtools/handoff-http.mjs';
import { handoffHttpEnabled, inspectionRegistration } from '../../shared/inspection-policy.mjs';
import { WebContentsView } from 'electron';
import { bounded } from '../../shared/async.mjs';
import { FrameDriver } from './frames.mjs';
import { installPageMenu } from './consent.mjs';
import { PagePresentation, TOOLBAR_HEIGHT } from './presentation.mjs';
import { DevToolsRecorder } from '../devtools/recorder.mjs';
import { PrivacyWindows } from '../devtools/privacy.mjs';
import { CONTROL_SIGNALS } from '../common/signals.mjs';
import { BrowserHostError, fail, pageURL } from '../../shared/contract.mjs';
import {
  assertLiveCaller, MAX_SESSION_TABS, ownerPages, releaseClosedPage, validateUploadFiles,
} from '../common/host-common.mjs';

export class PageRegistry {
  pages = new Map();
  #tabSequence = 0;
  #firstTopLevelCued = false;

  constructor(connection) {
    this.connection = connection;
    this.host = connection.host;
  }

  assertCaller(caller, signal) {
    assertLiveCaller(caller, signal, this.connection.closed || this.connection.revoking);
  }

  #ownerPages(owner) {
    return ownerPages(this.pages, owner);
  }

  owned(tabId, caller, signal, input = false, allowDisconnected = false, dialogCleanup = false) {
    this.assertCaller(caller, signal);
    const p = this.pages.get(tabId);
    if (!p || p.closed || p.contents.isDestroyed()) fail('CLOSED_TAB', 'Unknown or closed tab');
    if (p.owner !== caller.sessionId) fail('FOREIGN_TAB', 'Tab is owned by another session');
    if (p.profile.state !== 'open') fail('CLOSED_SESSION', 'Browser session is closing or closed');
    if (input && p.paused) fail('AUTOMATION_PAUSED', `Automation paused: ${p.paused}; only the person can resume it from the browser window`, { paused: p.paused });
    if (input && !p.visible) fail('PAGE_HIDDEN', 'Page is hidden; show and observe before input');
    if (input && !p.connected && !allowDisconnected) fail('DEBUGGER_DISCONNECTED', 'Browser disconnected; observe or explicitly navigate before new input');
    if (input && !dialogCleanup) p.driver.assertNoDialogCleanup();
    if (input) p.presentation.assertAutomation(p.actorGeneration ?? p.presentation.generation);
    return p;
  }

  signal(p, signal) {
    if (p.closed && signal.kind !== 'closed') return;
    if (!CONTROL_SIGNALS.has(signal.kind) && p.presentation?.mode !== 'automation') return;
    this.connection.signals.push(p.owner, { tabId: p.id, ...signal });
  }

  endSession(sessionId) {
    this.connection.signals.end(sessionId);
  }

  profilePages(p) {
    return [...this.pages.values()].filter(q => q.profile === p.profile && !q.closed);
  }

  async #humanDialog(p, accept) {
    if (p.closed || this.connection.closed || this.connection.revoking || !p.dialog || p.dialog.attempted) return;
    const record = p.dialog;
    if (p.presentation.mode !== 'native-handoff' && !this.host.dialogs.ready(p, record)) return;
    record.attempted = true;
    try {
      await bounded(p.presentation.mode === 'native-handoff'
        ? p.driver.send('Page.handleJavaScriptDialog', { accept }, record.sessionId, null)
        : this.host.dialogs.answer(p, record, accept), 15000, 'Trusted dialog response');
      if (p.dialog === record) p.dialog = null;
      this.connection.control.invalidate(p, 'human-dialog-response');
    } catch {
      p.presentation.clear('dialogUncertain');
    }
  }

  nativeDialog(p, dialogRecord) {
    const actor = this.host.permissions.actor(p);
    if (!actor || p.paused || p.presentation.mode !== 'automation') return;
    const generation = p.presentation.generation;
    let record;
    record = this.host.nativeRequests.create({
      page: p, caller: actor.caller, signal: actor.signal, kind: 'javascript-dialog',
      context: { type: dialogRecord.type, message: dialogRecord.message },
      options: [
        { label: 'Accept', metadata: { accept: true }, value: true },
        { label: 'Dismiss', metadata: { accept: false }, value: false },
      ],
      isCurrent: () => !p.closed && p.connected && !p.paused
        && (p.dialog === dialogRecord || record?.state === 'responding')
        && (!dialogRecord.attempted || record?.state === 'responding')
        && (record?.state === 'responding' || this.host.dialogs.ready(p, dialogRecord))
        && p.presentation.mode === 'automation' && p.presentation.generation === generation,
      validate: (response, accept) => {
        if (response.files !== undefined || (response.text !== undefined && dialogRecord.type !== 'prompt')) {
          fail('INVALID_NATIVE_RESPONSE', 'Dialog accepts an offered decision; text is only valid for prompts');
        }
        if (response.cancel) return { accept: false };
        if (typeof accept !== 'boolean') fail('INVALID_NATIVE_RESPONSE', 'Choose a current dialog option');
        return { accept, promptText: response.text ?? '' };
      },
      respond: async (response, caller, signal) => {
        this.owned(p.id, caller, signal, true, false, true);
        if (p.dialog !== dialogRecord || dialogRecord.attempted) fail('DIALOG_UNCERTAIN', 'Dialog response already dispatched or closed');
        dialogRecord.attempted = true;
        await bounded(this.host.dialogs.answer(p, dialogRecord, response.accept),
          15000, 'Dialog response', signal);
        await this.connection.queue.run(p.id, () => p.driver.waitForIdle(signal), signal);
        if (p.dialog === dialogRecord) p.dialog = null;
        this.connection.control.invalidate(p, 'dialog-handled');
        return { requestRef: record.requestRef, kind: record.kind, resolution: 'resolved' };
      },
      withdraw: () => this.host.dialogs.withdraw(p),
    });
    dialogRecord.nativeRequest = record;
    return record;
  }

  #nativeFilePicker(p, params, sessionId) {
    const actor = this.host.permissions.actor(p);
    const frame = p.driver.frames.get(params.frameId);
    if (!actor || p.paused || p.presentation.mode !== 'automation' || !frame
      || frame.sessionId !== sessionId || !Number.isInteger(params.backendNodeId)
      || !['selectSingle', 'selectMultiple'].includes(params.mode)) {
      this.host.permissions.note('file-picker', 'Intercepted picker lacks a current owned document/input', p);
      return;
    }
    const generation = p.presentation.generation;
    const documentId = this.host.permissions.document(p, p.contents.mainFrame);
    let record;
    const current = () => !p.closed && p.connected && !p.paused && p.visible
      && p.presentation.mode === 'automation' && p.presentation.generation === generation
      && p.driver.frames.get(frame.id)?.documentId === frame.documentId
      && p.permissionDocuments.get(`${p.contents.mainFrame.processId}:${p.contents.mainFrame.routingId}`) === documentId;
    record = this.host.nativeRequests.create({
      page: p, caller: actor.caller, signal: actor.signal, kind: 'file-picker',
      context: { frameId: frame.id, mode: params.mode, disclosure: 'Selecting files exposes their contents to this website' },
      options: [],
      isCurrent: current,
      validate: async response => {
        if (response.optionRef !== undefined || response.text !== undefined) fail('INVALID_NATIVE_RESPONSE', 'File picker accepts explicit file paths or cancel');
        if (response.cancel) return [];
        return this.validateFiles(response.files, params.mode === 'selectMultiple');
      },
      respond: async (files, caller, signal) => {
        if (!files.length) return { requestRef: record.requestRef, kind: record.kind, resolution: 'cancelled' };
        const guard = () => this.owned(p.id, caller, signal, true);
        const resolved = await p.driver.nativeResponse('DOM.resolveNode', {
          backendNodeId: params.backendNodeId, executionContextId: frame.contextId,
        }, sessionId, guard);
        const objectId = resolved.object?.objectId;
        if (!objectId) fail('STALE_NATIVE_REQUEST', 'Original file input no longer exists');
        try {
          const checked = await p.driver.nativeResponse('Runtime.callFunctionOn', {
            objectId, functionDeclaration: 'function(){return this.isConnected&&!this.disabled&&this.tagName==="INPUT"&&this.type==="file"}',
            returnByValue: true,
          }, sessionId, guard);
          if (checked.exceptionDetails || checked.result?.value !== true || !current()
            || !this.host.nativeRequests.isResponding(record)) fail('STALE_NATIVE_REQUEST', 'Original file input/document changed');
          this.owned(p.id, caller, signal, true);
          await bounded(p.driver.nativeResponse('DOM.setFileInputFiles', { files, objectId }, sessionId,
            () => this.owned(p.id, caller, signal, true)), 15000, 'File picker response', signal);
          this.connection.control.invalidate(p, 'file-picker-responded');
          return { requestRef: record.requestRef, kind: record.kind, resolution: files.length ? 'selected' : 'cancelled' };
        } finally { await p.driver.release(frame, objectId); }
      },
      withdraw: () => {},
    });
  }

  validateFiles(files, multiple) {
    return validateUploadFiles(files, multiple, { dataRoot: this.host.dataRoot, connectionDataDir: this.host.dataDir });
  }

  async createPage(caller, signal, sessionId) {
    await this.connection.inspectionSchemas.ready;
    const owner = caller.sessionId;
    const profile = await this.connection.profiles.profile(owner, sessionId);
    this.assertCaller(caller, signal);
    if (profile.state !== 'open') fail('CLOSED_SESSION', 'Browser session closed before page creation');
    if (profile.temporary) this.connection.profiles.assertSessionCreation(caller, signal);
    if (this.#ownerPages(owner).length >= MAX_SESSION_TABS) {
      fail('TAB_LIMIT', `A caller has at most ${MAX_SESSION_TABS} open tabs across all browser sessions`);
    }
    const view = new WebContentsView({ webPreferences: this.#guestPreferences(profile) });
    const p = this.#registerPage(owner, profile, view, null, { width: 1120, height: 820 });
    try {
      await bounded(p.ready, 20000, 'Browser page startup', signal);
      this.owned(p.id, caller, signal);
      if (profile.temporary) this.connection.profiles.assertSessionCreation(caller, signal);
      return p;
    } catch (error) {
      if (!p.frame.isDestroyed()) p.frame.destroy();
      throw error;
    }
  }

  #guestPreferences(profile) {
    return {
      session: profile.browserSession, nodeIntegration: false, nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false, contextIsolation: true, sandbox: true, webSecurity: true,
      allowRunningInsecureContent: false, navigateOnDragDrop: false, webviewTag: false,
      backgroundThrottling: false, focusOnNavigation: false, preload: undefined,
    };
  }

  #registerPage(owner, profile, view, parent, size) {
    const p = {
      id: `t${++this.#tabSequence}`, owner, profile, view, contents: view.webContents, closed: false, connected: true, visible: false,
      paused: parent?.paused ?? null, model: null, base: null, shot: null, cursor: null,
      dialog: null, downloads: [], permissionDocuments: new Map(), returnAttempt: 0, returnFailure: null, detachedWhilePrivate: false,
    };
    profile.devtoolsPrivacy ??= new PrivacyWindows(() => [...this.pages.values()]
      .every(q => q.closed || q.profile !== profile || ((q.presentation?.mode ?? 'automation') === 'automation' && !(inspectionRegistration.enabled && q.paused))));
    p.devtools = new DevToolsRecorder(() => inspectionRegistration.enabled && p.paused ? 'paused' : p.presentation?.mode ?? 'automation',
      sessionId => p.driver?.targets.get(sessionId)?.type, profile.devtoolsPrivacy,
      inspectionRegistration.enabled ? entry => captureInspectionResponse(p, entry) : undefined, this.host.policy.correlationHeaders,
      handoffHttpEnabled ? () => handoffHttpMode(p, p.presentation?.toolbarReady && p.frame && !p.frame.isDestroyed() && p.frame.isVisible()) : undefined,
      this.connection.inspectionSchemas);
    this.pages.set(p.id, p);
    const inheritedActor = parent && this.host.permissions.actor(parent);
    if (inheritedActor) this.host.permissions.bindActor(p, inheritedActor.caller, inheritedActor.signal);
    const wc = p.contents;
    const humanActions = {
      stop: () => this.connection.control.pause(p, 'explicit-stop'),
      resume: () => this.connection.control.resume(p),
      resumeAll: () => this.connection.control.resumeAll(p.owner),
      resumeTab: targetId => this.connection.control.resumeTabById(p.owner, targetId),
      handoff: () => this.connection.control.handoff(p, 'human-handoff', { source: 'human' }),
      elevate: () => this.connection.control.setAutomationModeFromToolbar('elevated'),
      revertStandard: () => this.connection.control.revertToStandard(),
      acceptDialog: () => this.#humanDialog(p, true),
      dismissDialog: () => this.#humanDialog(p, false),
      confirmRevoke: () => this.connection.control.confirmAndRevoke(p),
      revoke: () => { this.connection.revoke().catch(() => {}); },
      openDevTools: () => this.connection.control.openDevTools(p),
    };
    p.presentation = new PagePresentation(view, {
      interrupt: reason => this.connection.control.pause(p, reason),
      handoff: reason => { void this.connection.control.handoff(p, reason, { source: 'shield' }); },
      invalidate: reason => this.connection.control.invalidate(p, reason),
      guardNativeInput: () => p.driver.assertNoDialogCleanup(),
      paused: () => p.paused,
      elevated: () => this.connection.control.automationMode === 'elevated',
      canElevate: () => this.connection.control.canElevate(),
      pendingReturns: () => this.connection.control.pendingReturnsFor(p),
      returnFailure: () => p.returnFailure,
      visibility: visible => {
        if (p.visible !== visible) { p.visible = visible; this.connection.control.invalidate(p, 'logical-visibility'); }
      },
    }, { placementHelperPath: this.host.placementHelperPath, preloadPath: this.host.toolbarPreloadPath, actions: humanActions,
      browserSession: { id: profile.id, name: profile.name, temporary: profile.temporary }, ...size });
    p.frame = p.presentation.frame;
    const inheritedManual = parent && parent.presentation.mode !== 'automation';
    if (inheritedManual) { p.paused ||= 'inherited-native-handoff'; p.presentation.beginDrain(); }
    const pageMenu = installPageMenu(p.frame, humanActions);
    p.devtoolsMenuItem = pageMenu.items.find(item => item.id === 'open-devtools');
    p.elevateMenuItem = pageMenu.items.find(item => item.id === 'elevate-automation');
    p.revertStandardMenuItem = pageMenu.items.find(item => item.id === 'revert-standard');
    if (p.elevateMenuItem) p.elevateMenuItem.enabled = this.connection.control.canElevate();
    if (p.revertStandardMenuItem) p.revertStandardMenuItem.enabled = this.connection.control.automationMode === 'elevated';
    wc.on('devtools-opened', () => {
      p.devtoolsShown = true;
      const requested = p.devtoolsRequested;
      p.devtoolsRequested = false;
      if (p.presentation.mode === 'native-handoff') return;
      wc.closeDevTools();
      if (p.presentation.mode === 'automation' && !requested) p.presentation.failClosed('devtools-outside-handoff');
    });
    p.frame.on('closed', () => {
      if (!p.closed && !p.closedByAgent) this.signal(p, { kind: 'closed' });
      p.closed = true;
      this.connection.refs.retireTab(p.id);
      if (!wc.isDestroyed() && wc.isDevToolsOpened()) wc.closeDevTools();
      p.presentation.close();
      this.host.permissions.withdraw(p);
      this.host.dialogs.destroyed(p);
      this.connection.control.invalidate(p, 'closed');
      this.connection.queue.abort(p.id, new BrowserHostError('CLOSED_TAB', 'Tab closed'));
      releaseClosedPage(p);
      this.connection.control.refreshAllToolbars();
    });
    wc.on('render-process-gone', () => {
      p.connected = false;
      this.host.permissions.withdraw(p);
      this.host.dialogs.destroyed(p);
      this.connection.control.invalidate(p, 'renderer-disconnected');
      this.connection.queue.abort(p.id, new BrowserHostError('RENDERER_GONE', 'Renderer disconnected; input disposition may be uncertain'));
    });
    wc.on('did-start-navigation', details => {
      this.connection.control.invalidate(p, details.isSameDocument ? 'same-document-navigation' : 'navigation');
      if (!details.isSameDocument) {
        if (details.isMainFrame) this.host.permissions.withdraw(p);
        else if (details.frame) this.host.permissions.withdraw(p, details.frame.processId, details.frame.routingId);
        else this.host.permissions.prune(p);
      }
    });
    wc.on('did-navigate', (_event, url) => this.signal(p, { kind: 'navigated', url: url ?? wc.getURL(), title: wc.getTitle() }));
    wc.on('will-frame-navigate', event => {
      try { if (event.url !== 'about:blank') pageURL(event.url); } catch { event.preventDefault(); this.connection.control.invalidate(p, 'unsafe-navigation-blocked'); }
    });
    wc.on('will-attach-webview', event => event.preventDefault());
    wc.on('select-bluetooth-device', (event, _devices, callback) => {
      event.preventDefault();
      this.host.permissions.note('bluetooth', 'Unverifiable requester frame; Bluetooth is unsupported', p);
      callback('');
    });
    wc.setWindowOpenHandler(details => {
      try { if (details.url !== 'about:blank') pageURL(details.url); } catch { return { action: 'deny' }; }
      if (p.closed || profile.state !== 'open' || this.connection.closed || this.connection.revoking) return { action: 'deny' };
      return { action: 'allow', outlivesOpener: false, createWindow: options => {
        if (p.closed || profile.state !== 'open' || this.connection.closed || this.connection.revoking) throw new Error('Popup owner closed before creation');
        const popupView = new WebContentsView({ webContents: options.webContents });
        popupView.webContents.setBackgroundThrottling(false);
        const popup = this.#registerPage(owner, profile, popupView, p, {
          width: options.width,
          height: Number.isFinite(options.height) ? options.height + TOOLBAR_HEIGHT : undefined,
          useContentSize: true,
        });
        popup.ready.catch(() => this.connection.control.invalidate(p, 'popup-failed'));
        this.signal(p, { kind: 'popup', popupTabId: popup.id, title: '', url: details.url });
        p.settleInterrupt?.('popup');
        return popup.contents;
      } };
    });
    p.driver = new FrameDriver(p, reason => this.connection.control.invalidate(p, reason));
    p.onNativePicker = (params, sessionId) => this.#nativeFilePicker(p, params, sessionId);
    p.onNativeDialog = record => {
      this.connection.analysis.invalidateExport(p);
      this.signal(p, { kind: 'dialog', type: record.type, message: record.message });
      p.settleInterrupt?.('dialog');
      return this.host.dialogs.opened(p, record);
    };
    p.onTrustedInput = () => {
      if (p.closed || p.presentation.mode !== 'automation') return;
      p.presentation.failClosed('unexpected-page-input');
    };
    p.onNativeDialogClosed = record => {
      this.host.dialogs.closed(p, record);
      if (record?.nativeRequest?.state === 'pending') this.host.nativeRequests.withdraw(record.nativeRequest, 'Native dialog closed');
    };
    p.ready = (async () => {
      if (!parent) await wc.loadURL('about:blank');
      await p.driver.start();
      if (p.closed || parent?.closed || profile.state !== 'open') fail('CLOSED_TAB', 'Tab or browser session closed during startup');
      if (this.connection.closed || this.connection.revoking) fail('CONNECTION_CLOSED', 'Connection closed during startup');
      const shouldCue = !parent && !this.#firstTopLevelCued;
      if (shouldCue) this.#firstTopLevelCued = true;
      await p.presentation.start({ cueTaskbar: shouldCue });
      if (parent?.closed || profile.state !== 'open' || this.connection.closed || this.connection.revoking) { p.frame.destroy(); return; }
    })().catch(error => { if (!p.frame.isDestroyed()) p.frame.destroy(); throw error; });
    if (parent) {
      p.ready.then(async () => {
        if (!inheritedManual && parent.presentation.mode === 'automation') return;
        await parent.manualFlight;
        await this.connection.control.handoff(p, parent.paused || 'inherited-native-handoff', { source: 'inherited' });
      }).catch(() => {});
    }
    return p;
  }

  listTabs(caller) {
    return {
      tabs: this.#ownerPages(caller.sessionId).map(p => ({
        tabId: p.id, sessionId: p.profile.id, sessionName: p.profile.name,
        automationMode: this.connection.control.automationMode,
        url: p.presentation.mode === 'automation' ? p.contents.getURL() : null,
        title: p.presentation.mode === 'automation' ? p.contents.getTitle() : null,
        mode: p.presentation.mode, generation: p.presentation.generation,
        paused: p.paused, visible: p.presentation.logicalVisible(), connected: p.connected, busy: this.connection.queue.isBusy(p.id),
        returnFailure: p.returnFailure,
      })),
    };
  }

  closeTab(p, args) {
    p.closedByAgent = true;
    p.frame.destroy();
    return this.connection.observation.plain(p, args.action, 'tab closed');
  }

  async respond(p, args, caller, signal) {
    let dispatched = false;
    try {
      const request = await bounded(this.host.nativeRequests.respond(p, caller, args.requestRef, args.response, () => {
        this.owned(p.id, caller, signal, true, false, true);
        dispatched = true;
      }, signal), 15000, 'Native response', signal);
      return { tabId: p.id, disposition: 'executed', request, pendingRequests: this.host.nativeRequests.list(p, caller?.requestOwner?.caller ?? caller) };
    } catch (error) {
      if (!dispatched) throw error;
      return { tabId: p.id, disposition: 'uncertain', replaySafe: false, reason: 'Native response or result failed; do not replay' };
    }
  }

  async handleDialog(p, args, caller, signal) {
    if (!p.dialog) fail('NO_DIALOG', 'No pending dialog');
    if (p.dialog.attempted) fail('DIALOG_UNCERTAIN', 'Dialog response was already dispatched; never replay an uncertain response');
    this.owned(p.id, caller, signal, true, false, true);
    if (!this.host.dialogs.ready(p, p.dialog)) fail('NATIVE_DIALOG_NOT_READY', 'Native dialog association is not ready; inspect requests');
    const dialogRecord = p.dialog;
    dialogRecord.attempted = true;
    try {
      await bounded(this.host.dialogs.answer(p, dialogRecord, args.accept),
        15000, 'Dialog response', signal);
    } catch {
      return { action: args.action, tabId: p.id, disposition: 'uncertain', replaySafe: false, code: 'DIALOG_UNCERTAIN',
        text: 'note the dialog response may have been delivered; never repeat it; observe first' };
    }
    if (p.dialog === dialogRecord) p.dialog = null;
    this.connection.control.invalidate(p, 'dialog-handled');
    try {
      return await this.connection.actions.run(p, { action: 'observe', tabId: p.id, after: args.action }, caller, signal);
    } catch (error) {
      return this.connection.observation.unobserved(p, { action: args.action }, error.code ?? 'OBSERVE_FAILED');
    }
  }
}
