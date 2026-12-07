import path from 'node:path';
import { FenceQueue } from '../common/queue.mjs';
import { bounded, pause } from '../../shared/async.mjs';
import { BrowserPolicy, camoufoxCapabilities } from '../../shared/policy.mjs';
import { BrowserRequests } from '../common/requests.mjs';
import { DEVTOOLS_LIMITS } from '../devtools/limits.mjs';
import { DevToolsRecorder } from '../devtools/recorder.mjs';
import { responseBody } from '../devtools/reads.mjs';
import { AnalysisExporter } from '../analysis/export.mjs';
import { Cases } from '../analysis/cases.mjs';
import { Investigation } from '../analysis/investigation.mjs';
import { validateAnalysisArgs } from '../../shared/analysis/contract.mjs';
import { composeModel } from '../perception/model.mjs';
import { RefRegistry } from '../perception/refs.mjs';
import { quote } from '../perception/render.mjs';
import { armNavigation, settle } from '../common/settle.mjs';
import { CONTROL_SIGNALS, SignalQueue } from '../common/signals.mjs';
import { runScript } from '../runner/run.mjs';
import {
  BrowserHostError, devtoolsActions, fail, freshId, inputActions, keys, matchesTarget, pageURL, RUN_BOUNDS,
  validateArgs,
} from '../../shared/contract.mjs';
import { saveUserPreferences } from '../../shared/preferences.mjs';
import { inspectProfiles, slugFromDirName } from '../../shared/profile-lock.mjs';
import {
  assertDescribedRef, assertLiveCaller, buildDialogFirst, buildPendingUncertain, buildUnobserved,
  canElevate, classifyRunError, clipText, drainPageSignals, failStaleRef, hostOf, lookupLiveRef,
  MAX_SESSION_TABS, MAX_TEMPORARY_SESSIONS, MIN_POINT_OPACITY, NATIVE_REQUEST_ACK_GRACE_MS, ownerPages,
  presentModel, releaseClosedPage, resolveFrameRef, retirePerceivedRefs, RETURN_TIMEOUT_MS,
  SHORT_PROBE_ACTIONS, SHORT_SETTLE, tagNotDispatchedError, TILE, validateUploadFiles, waitForCondition,
} from '../common/host-common.mjs';
import { CamoufoxFrameDriver } from './driver.mjs';
import { decodePngPixels, pngClipMatchesTile } from './png.mjs';
import { CamoufoxPresentation } from './presentation.mjs';
import { createCamoufoxRunnerSandboxFactory } from './runner-sandbox.mjs';
import { MAX_PERSISTENT_PROFILES, DEFAULT_IDLE_PROFILE_TIMEOUT_MS, ProfileSessions } from './profiles.mjs';

const L = DEVTOOLS_LIMITS;

export class CamoufoxHost {
  #connection = {
    host: this,
    pages: new Map(),
    closed: false,
    revoking: false,
    closePageRecord: (...args) => this.#closePageRecord(...args),
    onControlBarAction: (...args) => this.#onControlBarAction(...args),
    onJugglerMessage: (...args) => this.#onJugglerMessage(...args),
    ownerPages: (...args) => this.#ownerPages(...args),
    pause: (...args) => this.#pause(...args),
  };
  #queue = new FenceQueue();
  #analysis;
  #investigation;
  #cases;
  #revokeFlight;
  #automationMode = 'standard';
  #configuredAutomationMode = 'standard';
  #automationModeSource = 'default';
  #automationModePinned = false;
  #automationPreferenceReason = null;
  #revertedThisConnection = false;
  #refs = new RefRegistry();
  #signals = new SignalQueue();
  #tabSequence = 0;
  #snapshotSequence = 0;
  #activeTabId = null;
  #firstWindowCued = false;

  constructor({
    dataDir, dataRoot = null, channel = null, connectionId = null, profilesRoot = null, persistentProfileDir = null,
    persistentProfilesEnabled = undefined,
    executablePath, camoufoxVersion = '158.0.1-beta.41',
    onRevokeConnection, policy = new BrowserPolicy(),
    automationMode = policy.automationMode ?? 'standard',
    automationModeSource = policy.explicitAutomationMode ? 'policy' : 'default',
    automationModePinned = undefined,
    automationPreferenceReason = null,
    headless = false, enableRdp = true, locale = 'ko-KR',
    idleProfileTimeoutMs = undefined,
    createProcess = null, createRdp = null, createRunnerSandbox = null,
  }) {
    this.#connection.profiles = new ProfileSessions(this.#connection);
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || typeof onRevokeConnection !== 'function') {
      throw new TypeError('Absolute dataDir and onRevokeConnection are required');
    }
    if (automationMode !== 'standard' && automationMode !== 'elevated') {
      throw new TypeError('automationMode must be standard or elevated');
    }
    this.dataDir = path.resolve(dataDir);
    this.dataRoot = typeof dataRoot === 'string' && path.isAbsolute(dataRoot) ? path.resolve(dataRoot) : null;
    this.#analysis = new AnalysisExporter({ dataRoot: this.dataRoot, channel, engine: 'camoufox' });
    this.#investigation = new Investigation(this.dataRoot);
    this.#cases = new Cases({ dataRoot: this.dataRoot, investigation: this.#investigation });
    this.#investigation.onDisposed = id => this.#cases.onSnapshotDisposed(id);
    this.defaultProfileSlug = 'default';
    if (typeof profilesRoot === 'string' && path.isAbsolute(profilesRoot)) {
      this.profilesRoot = path.resolve(profilesRoot);
      this.persistentProfilesEnabled = persistentProfilesEnabled !== false;
    } else if (typeof persistentProfileDir === 'string' && path.isAbsolute(persistentProfileDir)) {
      const resolved = path.resolve(persistentProfileDir);
      this.profilesRoot = path.dirname(resolved);
      this.defaultProfileSlug = slugFromDirName(path.basename(resolved)) ?? 'default';
      this.persistentProfilesEnabled = persistentProfilesEnabled !== false;
    } else {
      this.profilesRoot = null;
      this.persistentProfilesEnabled = false;
    }
    this.#connection.profiles.defaultProfilePersistence = this.persistentProfilesEnabled ? 'persistent-pending' : 'ephemeral';
    this.executablePath = executablePath;
    this.camoufoxVersion = camoufoxVersion;
    this.headless = headless;
    this.enableRdp = enableRdp;
    this.locale = locale;
    const envIdle = process.env.WB_PROFILE_IDLE_MS !== undefined ? Number(process.env.WB_PROFILE_IDLE_MS) : NaN;
    const configuredIdle = idleProfileTimeoutMs !== undefined ? Number(idleProfileTimeoutMs)
      : Number.isFinite(envIdle) && envIdle >= 0 ? envIdle : DEFAULT_IDLE_PROFILE_TIMEOUT_MS;
    this.idleProfileTimeoutMs = Number.isFinite(configuredIdle) && configuredIdle >= 0 ? configuredIdle : DEFAULT_IDLE_PROFILE_TIMEOUT_MS;
    this.connectionId = typeof connectionId === 'string' && connectionId ? connectionId : freshId();
    this.onRevokeConnection = onRevokeConnection;
    this.policy = policy;
    this.#automationMode = automationMode;
    this.#configuredAutomationMode = automationMode;
    this.#automationModeSource = automationModeSource;
    this.#automationModePinned = automationModePinned ?? ['env', 'policy', 'policy-invalid'].includes(automationModeSource);
    this.#automationPreferenceReason = automationPreferenceReason;
    this.nativeRequests = new BrowserRequests();
    this.createProcess = createProcess;
    this.createRdp = createRdp;
    this.createRunnerSandbox = createRunnerSandbox ?? (executablePath ? createCamoufoxRunnerSandboxFactory({ executablePath }) : null);
  }

  #canElevate() {
    return canElevate({
      closed: this.#connection.closed,
      revoking: this.#connection.revoking,
      automationMode: this.#automationMode,
      pinned: this.#automationModePinned,
      reverted: this.#revertedThisConnection,
      dataRoot: this.dataRoot,
    });
  }

  status() {
    const rdpActive = [...this.#connection.profiles.runtimes.values()].some(r => !r.closed && r.rdp?.connected);
    const namedPersistentSupported = Boolean(this.persistentProfilesEnabled && this.profilesRoot);
    return {
      state: this.#connection.closed ? 'closed' : this.#connection.revoking ? 'terminating-revocation' : 'connected',
      engine: 'camoufox',
      runtime: `Camoufox ${this.camoufoxVersion}`,
      connectionId: this.connectionId,
      automationMode: this.#automationMode,
      profilePersistence: this.#connection.profiles.defaultProfilePersistence,
      tabCount: [...this.#connection.pages.values()].filter(p => !p.closed).length,
      pausedCount: [...this.#connection.pages.values()].filter(p => !p.closed && p.paused).length,
      capabilities: camoufoxCapabilities({
        policy: this.policy,
        automationMode: this.#automationMode,
        configuredAutomationMode: this.#configuredAutomationMode,
        automationModeSource: this.#automationModeSource,
        automationModePinned: this.#automationModePinned,
        automationPreferenceReason: this.#automationPreferenceReason,
        canElevate: this.#canElevate(),
        persistentPreference: Boolean(this.dataRoot),
        enableRdp: this.enableRdp,
        rdpConnected: rdpActive,
        namedPersistentProfiles: namedPersistentSupported,
        maxTemporarySessions: MAX_TEMPORARY_SESSIONS,
        maxActivePersistentProfiles: MAX_PERSISTENT_PROFILES,
      }),
    };
  }

  #profileBadgeLabel(runtime) {
    if (runtime.profileSlug) return runtime.profileSlug;
    if (runtime.persistence === 'ephemeral-busy') {
      return String(this.locale).toLowerCase().startsWith('ko') ? '임시' : 'temp';
    }
    return '';
  }

  #syncControlBar(targetRuntime = null) {
    if (this.#connection.closed) return;
    const targets = targetRuntime ? [targetRuntime] : [...this.#connection.profiles.runtimes.values()];
    const elevated = this.#automationMode === 'elevated';
    const canElevate = this.#canElevate();
    for (const runtime of targets) {
      if (!runtime || runtime.closed || !runtime.toolbar) continue;
      const tabs = [...this.#connection.pages.values()]
        .filter(p => !p.closed && p.runtime === runtime)
        .map(p => p.presentation.barEntry({
          title: p.currentTitle,
          url: p.currentUrl,
          browsingContextId: runtime.rdp?.browsingContextId?.(p.id) ?? null,
        }));
      const browserPid = runtime.proc?.pid ?? 0;
      const profileLabel = this.#profileBadgeLabel(runtime);
      const profilePersistent = runtime.persistence === 'persistent';
      const payload = !tabs.length
        ? { elevated, canElevate, profileLabel, profilePersistent, activeId: '', tabs: [], visible: false, browserPid }
        : (() => {
          const activePage = runtime.activeTabId ? this.#connection.pages.get(runtime.activeTabId) : null;
          if (!activePage || activePage.closed || activePage.runtime !== runtime) {
            runtime.activeTabId = tabs.at(-1).id;
          }
          return {
            elevated,
            canElevate,
            profileLabel,
            profilePersistent,
            activeId: runtime.activeTabId,
            tabs,
            visible: true,
            browserPid,
          };
        })();
      runtime.toolbar.sync(payload);
    }
  }

  #flashControlBar(tabId = '') {
    const p = tabId ? this.#connection.pages.get(tabId) : null;
    if (p && !p.closed && p.runtime?.toolbar) {
      p.runtime.toolbar.flash(tabId);
      return;
    }
    for (const runtime of this.#connection.profiles.runtimes.values()) {
      if (!runtime.closed) runtime.toolbar?.flash(tabId);
    }
  }

  triggerControlBarAction(action, tabId = null, mode = null) {
    return this.#onControlBarAction(action, tabId, mode, null);
  }

  #onControlBarAction(action, tabId, mode = null, sourceRuntime = null) {
    if (this.#connection.closed || this.#connection.revoking) return false;
    if (action === 'revoke') { this.#revoke().catch(() => {}); return true; }
    if (action === 'revert-standard') { return this.#revertToStandard(); }
    if (action === 'set-automation-mode') {
      if (mode === 'standard') return this.#revertToStandard();
      if (mode === 'elevated') return this.#elevateByPerson();
      return false;
    }
    if (action === 'resume-all') {
      for (const q of this.#connection.pages.values()) {
        if (!q.closed && (q.presentation.mode !== 'automation' || q.paused)) {
          this.#resume(q).catch(() => {});
        }
      }
      return true;
    }
    let p = null;
    if (tabId) {
      p = this.#connection.pages.get(tabId) ?? null;
      if (!p || p.closed || (sourceRuntime && p.runtime !== sourceRuntime)) return false;
    } else {
      const candidateId = sourceRuntime?.activeTabId ?? this.#activeTabId;
      p = candidateId ? this.#connection.pages.get(candidateId) : null;
      if (p && (p.closed || (sourceRuntime && p.runtime !== sourceRuntime))) p = null;
    }
    if (!p || p.closed) return false;
    if (action === 'stop-automation') {
      this.#pause(p, 'explicit-stop');
      this.#signal(p, { kind: 'state', state: 'stopped' });
      return true;
    }
    if (action === 'take-control') {
      this.#handoff(p, 'human-handoff', 'human').catch(() => {});
      return true;
    }
    if (action === 'resume') {
      this.#resume(p).catch(() => {});
      return true;
    }
    return false;
  }

  #revertToStandard() {
    if (this.#connection.closed || this.#connection.revoking) return false;
    const wasElevated = this.#automationMode === 'elevated';
    this.#revertedThisConnection = true;
    if (wasElevated) {
      this.#automationMode = 'standard';
      this.#automationModeSource = 'revoked-by-user';
      for (const q of this.#connection.pages.values()) {
        if (q.closed) continue;
        this.#signal(q, { kind: 'state', state: 'automation mode reverted to standard by person' });
      }
      this.#syncControlBar();
    }
    if (!this.#automationModePinned && this.dataRoot) {
      return saveUserPreferences(this.dataRoot, { automationMode: 'standard' })
        .then(() => true)
        .catch(() => false);
    }
    return true;
  }

  async #elevateByPerson() {
    if (!this.#canElevate()) return false;
    try {
      await saveUserPreferences(this.dataRoot, { automationMode: 'elevated' });
    } catch {
      return false;
    }
    if (!this.#canElevate()) return false;
    this.#automationMode = 'elevated';
    this.#automationModeSource = 'user-preference';
    this.#automationPreferenceReason = null;
    for (const q of this.#connection.pages.values()) {
      if (q.closed) continue;
      this.#signal(q, { kind: 'state', state: 'automation mode elevated by person (saved)' });
    }
    this.#syncControlBar();
    return true;
  }

  #assertCaller(caller, signal) {
    assertLiveCaller(caller, signal, this.#connection.closed || this.#connection.revoking);
  }

  #owned(tabId, caller, signal, input = false, allowDisconnected = false, dialogCleanup = false) {
    this.#assertCaller(caller, signal);
    const p = this.#connection.pages.get(tabId);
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

  #signal(p, event) {
    if (p.closed) return;
    if (p.presentation.mode !== 'automation' && !CONTROL_SIGNALS.has(event.kind)) return;
    this.#signals.push(p.owner, { tabId: p.id, ...event });
  }

  #devtoolsMode(p) {
    p.profile.devtoolsPrivacy.update();
    for (const q of this.#connection.pages.values()) {
      if (!q.closed && q.profile === p.profile) {
        q.devtools?.boundary();
        this.#investigation.invalidate(q);
        this.#analysis.invalidate(q);
      }
    }
    const allow = p.presentation.mode === 'automation';
    if (p.runtime?.rdp?.connected) p.runtime.rdp.setWatching(p.id, allow).catch(() => {});
  }

  #beginPrivate(p) {
    if (p.privateSince === null) p.privateSince = Date.now();
    this.#signals.purge(p.owner, p.id);
    this.nativeRequests.withdrawPage(p);
  }

  #invalidate(p, reason) {
    this.#analysis.invalidate(p);
    p.modelFresh = null;
    if (reason === 'handoff-draining') this.#beginPrivate(p);
    this.#devtoolsMode(p);
    if (['Page.frameNavigated', 'Page.frameDetached', 'navigation', 'closed'].includes(reason)) {
      this.nativeRequests.withdrawPage(p);
    }
  }

  #pause(p, reason) {
    if (p.closed) return;
    p.paused = reason;
    const syncedByPresentation = p.presentation.mode === 'automation' && p.presentation.pausedReason !== reason;
    if (syncedByPresentation) {
      p.presentation.pauseInAutomation(reason);
    }
    this.#invalidate(p, reason);
    if (!syncedByPresentation) this.#syncControlBar(p.runtime);
  }

  #ownerPages(owner) { return ownerPages(this.#connection.pages, owner); }

  #onJugglerMessage(runtime, method, params, sessionId) {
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
          this.#devtoolsMode(popup);
        } else {
          this.#signal(opener, { kind: 'popup', popupTabId: popup.id, title: '', url: '' });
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
      if (p && !p.closed) this.#closePageRecord(p);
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
        this.#signal(p, { kind: 'download', id: item.id, name: safeName, state: 'started', bytes: 0 });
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
        this.#signal(p, { kind: 'download', id: item.id, name: item.filename, state: item.state, bytes: item.receivedBytes });
      }
      this.#connection.profiles.scheduleProfileIdle(p.profile);
      return;
    }
    if (sessionId) {
      const p = runtime.bySessionId.get(sessionId);
      if (p && !p.closed) p.driver.onMessage(method, params);
      else if (!p) {
        let queue = runtime.earlyMessages.get(sessionId);
        if (!queue) { queue = []; runtime.earlyMessages.set(sessionId, queue); }
        if (queue.length < 256) queue.push({ method, params });
      }
    }
  }

  #registerPage({ owner, profile, runtime, sessionId, targetId, actor = null }) {
    const id = `t${++this.#tabSequence}`;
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
      locale: this.locale,
      isElevated: () => this.#automationMode === 'elevated',
      onSync: () => this.#syncControlBar(runtime),
    });
    p.devtools = new DevToolsRecorder(
      () => p.presentation.mode,
      sid => (typeof sid === 'string' && sid.startsWith('rdp:service_worker') ? 'service_worker'
        : typeof sid === 'string' && sid.startsWith('rdp:shared_worker') ? 'shared_worker'
          : typeof sid === 'string' && (sid.startsWith('worker:') || sid.startsWith('rdp:worker')) ? 'worker' : 'iframe'),
      profile.devtoolsPrivacy,
    );
    p.driver = new CamoufoxFrameDriver({
      page: p, process: runtime.proc, sessionId, rdp: runtime.rdp,
      invalidate: reason => this.#invalidate(p, reason),
    });
    p.onInvestigationNavigation = () => {
      this.#investigation.invalidate(p, { navigation: true });
      this.#analysis.invalidate(p);
    };
    p.onNavigated = url => {
      if (!p.closed && p.presentation.mode === 'automation') {
        this.#signal(p, { kind: 'navigated', url, title: p.currentTitle });
      }
    };
    p.onTrustedInput = kind => {
      if (p.closed || p.presentation.mode !== 'automation') return;
      p.paused = 'unexpected-page-input';
      p.presentation.failClosed('unexpected-page-input');
      this.#invalidate(p, 'unexpected-page-input');
      this.#signal(p, { kind: 'state', state: `paused (${kind}: unexpected-page-input)` });
    };
    p.onDialogOpened = evt => {
      if (p.closed) return;
      p.dialog = { ...evt, attempted: false };
      this.#investigation.invalidate(p);
      this.#analysis.invalidate(p);
      if (p.presentation.mode !== 'automation') return;
      const req = this.#nativeDialog(p, p.dialog);
      this.#signal(p, { kind: 'dialog', type: evt.type, message: evt.message, requestRef: req?.requestRef });
      p.settleInterrupt?.('dialog');
      p.dialogOpened?.();
    };
    p.onDialogClosed = () => {
      if (p.dialog?.nativeRequest) this.nativeRequests.withdraw(p.dialog.nativeRequest, 'Dialog closed');
      p.dialog = null;
    };
    p.onFileChooserOpened = evt => {
      if (p.closed || p.presentation.mode !== 'automation') return;
      this.#nativeFilePicker(p, evt);
    };
    this.#connection.pages.set(id, p);
    runtime.bySessionId.set(sessionId, p);
    runtime.byTargetId.set(targetId, p);
    const early = runtime.earlyMessages.get(sessionId);
    if (early) {
      runtime.earlyMessages.delete(sessionId);
      for (const msg of early) p.driver.onMessage(msg.method, msg.params);
    }
    runtime.activeTabId = id;
    this.#activeTabId = id;
    this.#syncControlBar(runtime);
    return p;
  }

  #nativeDialog(p, dialogRecord) {
    const actor = p.actor;
    if (!actor || p.paused || p.presentation.mode !== 'automation') return null;
    const generation = p.presentation.generation;
    let record;
    try {
      record = this.nativeRequests.create({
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
          this.#owned(p.id, caller, signal, true, false, true);
          if (p.dialog !== dialogRecord || dialogRecord.attempted) {
            fail('DIALOG_UNCERTAIN', 'Dialog response already dispatched or closed');
          }
          dialogRecord.attempted = true;
          await bounded(p.driver.handleDialog(dialogRecord.dialogId, response.accept, response.promptText),
            15000, 'Dialog response', signal);
          await p.driver.waitForIdle(signal);
          if (p.dialog === dialogRecord) p.dialog = null;
          this.#invalidate(p, 'dialog-handled');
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
      record = this.nativeRequests.create({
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
          return this.#validateFiles(response.files, multiple);
        },
        respond: async (files, caller, signal) => {
          if (!files.length) return { requestRef: record.requestRef, kind: record.kind, resolution: 'cancelled' };
          this.#owned(p.id, caller, signal, true);
          await bounded(p.driver.setFileInputFiles(frameId, evt.element.objectId, files, { signal }),
            15000, 'File picker response', signal);
          this.#invalidate(p, 'file-picker-responded');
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

  #closePageRecord(p) {
    if (p.closed) return;
    if (!p.closedByAgent) this.#signal(p, { kind: 'closed', closedTabId: p.id });
    p.closed = true;
    p.connected = false;
    this.#investigation.invalidate(p);
    this.#analysis.invalidate(p);
    p.runtime?.rdp?.detachTab(p.id);
    this.nativeRequests.withdrawPage(p);
    this.#refs.retireTab(p.id);
    p.runtime?.bySessionId.delete(p.sessionId);
    p.runtime?.byTargetId.delete(p.targetId);
    this.#queue.abort(p.id, new BrowserHostError('CLOSED_TAB', 'Tab closed'));
    p.presentation.destroy();
    releaseClosedPage(p);
    this.#connection.profiles.scheduleProfileIdle(p.profile);
  }

  #validateFiles(files, multiple) {
    return validateUploadFiles(files, multiple, { dataRoot: this.dataRoot, connectionDataDir: this.dataDir });
  }

  async #createPage(caller, profile, url, signal) {
    const owner = caller.sessionId;
    if (this.#ownerPages(owner).length >= MAX_SESSION_TABS) {
      fail('TAB_LIMIT', `At most ${MAX_SESSION_TABS} open tabs are allowed per caller`);
    }
    return this.#connection.profiles.withProfileRuntime(profile, async runtime => {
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
      if (profile.state !== 'open' || runtime.closed || this.#connection.closed || this.#connection.revoking) {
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
          onResource: (phase, rtype, item, _from, target) => {
            p.devtools?.recordRdp(phase, rtype, item, target?.targetType || null);
          },
          watchResources: p.presentation.mode === 'automation',
        }).catch(() => {});
        this.#syncControlBar(runtime);
      }
      await this.#navigatePage(p, url, signal);
      return p;
    });
  }

  async #navigatePage(p, url, signal, { settleFollows = false } = {}) {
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
        onResource: (phase, rtype, item, _from, target) => {
          p.devtools?.recordRdp(phase, rtype, item, target?.targetType || null);
        },
        watchResources: p.presentation.mode === 'automation',
      }).then(() => this.#syncControlBar(p.runtime)).catch(() => {});
    }
  }

  async #perceive(p, caller, signal, returning = false) {
    if (caller) this.#owned(p.id, caller, signal);
    else if (p.closed || this.#connection.closed || this.#connection.revoking) fail('CONNECTION_CLOSED', 'Page closed during trusted return');
    signal?.throwIfAborted();
    p.presentation.assertObservable(returning);
    const generation = p.presentation.generation;
    const frames = await p.driver.snapshot({}, signal);
    let model;
    try { model = composeModel(frames); } catch (error) {
      fail(error.code ?? 'ROOT_UNAVAILABLE', 'The page root document could not be read; observe again (no input was replayed)');
    }
    if (caller) this.#owned(p.id, caller, signal);
    signal?.throwIfAborted();
    p.presentation.assertObservable(returning);
    if (p.presentation.generation !== generation) fail('PRESENTATION_CHANGED', 'Presentation changed during observation');
    retirePerceivedRefs(p, model, generation, { refs: this.#refs });
    p.model = model;
    const prevUrl = p.currentUrl, prevTitle = p.currentTitle;
    p.currentUrl = model.url || p.currentUrl;
    p.currentTitle = model.title || p.currentTitle;
    p.modelFresh = { generation, url: p.currentUrl, at: Date.now() };
    if (p.currentUrl !== prevUrl || p.currentTitle !== prevTitle) this.#syncControlBar(p.runtime);
    return model;
  }

  #drainSignals(p, caller, header = false) {
    return drainPageSignals(p, caller, { signals: this.#signals, nativeRequests: this.nativeRequests, header });
  }

  #present(p, model, caller, result, opts = {}) {
    return presentModel(p, model, caller, result, opts, {
      refs: this.#refs,
      signals: this.#signals,
      nativeRequests: this.nativeRequests,
      pages: this.#connection.pages,
      nextSnapshotId: () => `s${++this.#snapshotSequence}`,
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

  #liveRef(p, ref) {
    return lookupLiveRef(p, ref, { refs: this.#refs, pages: this.#connection.pages });
  }

  #staleRef(p, entry, reason) {
    failStaleRef(p, entry, reason, { refs: this.#refs });
  }

  #frameOf(p, ref) {
    return resolveFrameRef(p, ref, { refs: this.#refs, pages: this.#connection.pages });
  }

  async #targetEntry(p, target, caller, signal) {
    const model = await this.#perceive(p, caller, signal);
    const frameId = target.frame ? this.#frameOf(p, target.frame).frameId : undefined;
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
    const refFor = item => this.#refs.ref({
      tabId: p.id, frameId: item.frameId, documentId: item.documentId, id: item.id,
      role: item.role, name: item.name, generation,
    });
    if (matches.length !== 1) {
      const shown = matches.slice(0, 10);
      fail(matches.length ? 'AMBIGUOUS_TARGET' : 'TARGET_NOT_FOUND',
        matches.length ? `${matches.length} elements match; act on one ref` : 'No element matches; observe or use find',
        { candidates: shown.map(item => `${refFor(item)} ${item.role}${item.name ? ` ${quote(clipText(item.name, 60))}` : ''}`) });
    }
    return this.#refs.lookup(refFor(matches[0]));
  }

  async #assertNoSensitive(p, frameId, signal) {
    const privateWin = this.#ownerPages(p.owner).find(q => q.profile === p.profile && q.presentation.mode !== 'automation');
    if (privateWin) {
      fail('SENSITIVE_PRESENT', `Page code is refused while ${privateWin.id} of this profile is under human control`, { requestedInputDispatched: false });
    }
    const frame = frameId ? p.driver.frames.get(frameId) : p.driver.rootFrame();
    if (!frame) fail('STALE_FRAME', 'The frame is not available; observe again');
    const origin = frame.origin || '';
    for (const q of this.#ownerPages(p.owner)) {
      if (q.profile !== p.profile) continue;
      if (!q.connected) fail('SENSITIVE_PRESENT', 'Cannot verify sibling window sensitive fields while disconnected', { requestedInputDispatched: false });
      const present = await q.driver.sensitivePresent(origin, signal);
      if (present) {
        fail('SENSITIVE_PRESENT', 'A sensitive field holds a value in a reachable same-origin document; clear it with fill text:"" or use ordinary actions', { requestedInputDispatched: false });
      }
    }
  }

  #dialogFirst(p, caller, action) {
    return buildDialogFirst(p, caller, action, { nativeRequests: this.nativeRequests });
  }

  #pendingUncertain(p, args, state, caller, code = 'DIALOG_OPEN') {
    return buildPendingUncertain(p, args, state, caller, { signals: this.#signals, nativeRequests: this.nativeRequests, code });
  }

  #unobserved(p, args, cause, state = {}, caller = null) {
    return buildUnobserved(p, args, cause, state, caller, { signals: this.#signals, nativeRequests: this.nativeRequests });
  }

  #arm(p) {
    return armNavigation(listener => {
      p.navListeners.add(listener);
      return () => { p.navListeners.delete(listener); };
    });
  }

  async #validatePoint(p, args, caller, signal) {
    this.#owned(p.id, caller, signal, true);
    const shot = p.shot;
    const { x, y, snapshotId } = args.point;
    if (!shot) fail('POINTS_UNAVAILABLE', 'Points need the latest snapshot taken with screenshot:true (with points in its view line)');
    if (snapshotId !== shot.snapshotId) fail('STALE_COORDINATES', `Points come only from the tab's latest screenshot (${shot.snapshotId})`);
    if (shot.generation !== p.presentation.generation) fail('STALE_COORDINATES', 'The presentation changed since the screenshot');
    if (!(x >= 0 && y >= 0 && x < shot.w && y < shot.h)) fail('INVALID_COORDINATES', 'Coordinates are outside the screenshot viewport');
    const root = p.driver.rootFrame();
    if (!root) fail('STALE_FRAME', 'The root frame is not available; observe again');
    await p.driver.inputReady(root.frameId, signal);
    const now = await p.driver.viewport(root, signal);
    if (now?.documentId !== shot.documentId || now.w !== shot.w || now.h !== shot.h || now.x !== shot.x || now.y !== shot.y) {
      fail('STALE_COORDINATES', 'The document, viewport or scroll changed since the screenshot');
    }
    const left = Math.max(0, Math.min(shot.w - TILE, Math.floor(x - TILE / 2)));
    const top = Math.max(0, Math.min(shot.h - TILE, Math.floor(y - TILE / 2)));
    const tileW = Math.max(1, Math.min(TILE, shot.w - left));
    const tileH = Math.max(1, Math.min(TILE, shot.h - top));
    const current = typeof p.driver.screenshotClip === 'function'
      ? await p.driver.screenshotClip({ x: now.x + left, y: now.y + top, width: tileW, height: tileH }, signal)
      : await p.driver.screenshot(signal);
    shot.decoded ??= decodePngPixels(shot.buffer);
    if (!pngClipMatchesTile(shot.buffer, current.buffer, shot.w, shot.h, left, top, tileW, tileH, shot.decoded)) {
      fail('STALE_COORDINATES', 'The pixels around the point changed since the screenshot');
    }
    const chain = await p.driver.hitChain({ x, y }, signal);
    const last = chain.hops.at(-1);
    const where = hop => `${hop.role}${hop.name ? ` ${quote(hop.name)}` : ''}${hop.src ? ` from ${quote(hostOf(hop.src))}` : ''}`
      + ` in ${quote(hostOf(hop.document?.url))}`;
    if (chain.unverified) fail('POINT_UNVERIFIED', `The point cannot be verified through its frames: ${chain.unverified}`);
    if (!last || chain.opacity < MIN_POINT_OPACITY || !last.visible) {
      fail('POINT_HIDDEN_TARGET', `The point hits ${last ? where(last) : 'nothing'}, which is transparent or hidden; act on a ref instead`);
    }
    this.#owned(p.id, caller, signal, true);
    return { frame: root, point: { x, y } };
  }

  async #handoff(p, reason = 'human-handoff', source = 'agent') {
    if (p.closed) return { tabId: p.id, mode: 'closed' };
    if (p.presentation.mode === 'native-handoff') {
      if (source === 'agent') this.#flashControlBar(p.id);
      return { tabId: p.id, mode: 'native-handoff', paused: p.paused };
    }
    const gen = p.presentation.beginDrain(reason);
    p.paused = reason;
    this.#invalidate(p, 'handoff-draining');
    try {
      await p.driver.waitForIdle();
      await p.driver.setNativeMode(true);
      p.presentation.enterNative(reason, gen);
      this.#devtoolsMode(p);
      this.#signal(p, { kind: 'state', state: 'handoff' });
      if (source === 'agent') this.#flashControlBar(p.id);
    } catch {
      p.presentation.failClosed(reason);
    }
    return { tabId: p.id, mode: p.presentation.mode, paused: p.paused };
  }

  async #resume(p) {
    if (p.closed) return;
    if (p.dialog) {
      p.returnAttempt++;
      p.returnFailure = { attempt: p.returnAttempt, stage: 'withdraw-requests', code: 'DIALOG_OPEN', retry: 'human-only' };
      p.presentation.failReturn(p.returnFailure);
      return;
    }
    const attempt = ++p.returnAttempt;
    const gen = p.presentation.beginReturn();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Return timed out')), RETURN_TIMEOUT_MS);
    let stage = 'queue';
    try {
      await this.#queue.run(p.id, async () => {
        stage = 'cleanup';
        await p.driver.waitForIdle(controller.signal);
        stage = 'automation-mode';
        await p.driver.setNativeMode(false);
        stage = 'privacy';
        const since = p.privateSince ?? 0;
        await p.driver.privatize(since, false, controller.signal);
        stage = 'observation';
        await p.driver.snapshot({}, controller.signal);
        stage = 'devtools-flush';
        p.devtools.boundary();
        stage = 'commit';
        if (p.presentation.generation !== gen || (p.paused === 'explicit-stop' && p.presentation.mode !== 'returning')) {
          throw new Error('Return superseded by newer pause');
        }
        p.privateSince = null;
        p.paused = null;
        p.returnFailure = null;
        p.presentation.finishReturn(gen);
        this.#devtoolsMode(p);
        this.#signal(p, { kind: 'state', state: 'returned' });
      }, controller.signal);
    } catch (error) {
      p.returnFailure = {
        attempt, stage,
        code: error?.code ?? (controller.signal.aborted ? 'RETURN_TIMEOUT' : 'RETURN_FAILED'),
        retry: 'human-only',
      };
      p.paused = 'return-failed';
      p.presentation.failReturn(p.returnFailure);
    } finally {
      clearTimeout(timer);
    }
  }

  async #revoke() {
    if (this.#revokeFlight) return this.#revokeFlight;
    this.#connection.revoking = true;
    this.#investigation.close();
    this.#cases.close();
    this.#analysis.close();
    for (const p of this.#connection.pages.values()) {
      if (!p.closed) this.#pause(p, 'permission-revocation');
    }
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

  async execute(unchecked, caller, signal) {
    try {
      const result = await this.#execute(validateArgs(unchecked), caller, signal);
      const p = this.#connection.pages.get(result?.tabId ?? unchecked?.tabId);
      return p && result && typeof result === 'object' ? { ...result, sessionId: p.profile.id, sessionName: p.profile.name } : result;
    } catch (error) {
      tagNotDispatchedError(error, unchecked);
      throw error;
    }
  }

  async analyze(unchecked, caller, signal) {
    try {
      this.#assertCaller(caller, signal);
      const args = validateAnalysisArgs(unchecked);
      const owned = tabId => this.#owned(tabId, caller, signal);
      if (args.action === 'report') {
        if (args.op === 'publish') {
          return await this.#analysis.publishCase(args, caller, signal, report => this.#cases.publication(report, owned, caller.sessionId));
        }
        return await this.#analysis.export(args, caller, signal, owned,
          report => this.#investigation.selection(report, owned, caller.sessionId));
      }
      if (args.action === 'snapshot') return await this.#cases.snapshot(args, owned, caller, signal);
      if (args.action === 'case') return this.#cases.caseOp(args, caller.sessionId);
      if (args.action === 'attach') return await this.#cases.attach(args, owned, caller.sessionId);
      if (args.action === 'correlate') return this.#cases.correlate(args, owned, caller.sessionId);
      if (args.action === 'reproduce') return this.#cases.reproduce(args, owned, caller.sessionId);
      if (args.caseId && (args.action === 'compare' || args.action === 'get')) {
        return this.#cases[args.action](args, owned, caller.sessionId);
      }
      if (args.action === 'help' || args.action === 'status') fail('INVALID_ARGUMENT', 'Discovery is handled by the MCP gateway');
      return this.#investigation.read(args, owned, caller.sessionId);
    } catch (error) {
      if (error instanceof BrowserHostError) error.requestedInputDispatched = false;
      throw error;
    }
  }

  async #execute(args, caller, requestSignal) {
    this.#assertCaller(caller, requestSignal);
    const signal = requestSignal ? AbortSignal.any([caller.signal, requestSignal]) : caller.signal;
    const { action } = args;

    if (action === 'status') return this.status();
    if (action === 'revoke') return this.#revoke();

    if (action === 'list_profiles') {
      const activeBySlug = new Map();
      for (const s of this.#connection.profiles.sessions.values()) {
        if (s.state !== 'open' || s.persistence !== 'persistent' || !s.profileSlug) continue;
        if (s.owner === caller.sessionId) {
          activeBySlug.set(s.profileSlug, {
            sessionId: s.id,
            sessionName: s.name,
            runtimeState: s.runtime && !s.runtime.closed ? 'running' : 'dormant',
            tabCount: this.#ownerPages(caller.sessionId).filter(p => p.profile === s).length,
          });
        }
      }
      const profiles = await inspectProfiles(this.profilesRoot, {
        activeBySlug,
        persistenceEnabled: Boolean(this.persistentProfilesEnabled && this.profilesRoot),
      });
      for (const s of this.#connection.profiles.sessions.values()) {
        if (s.state !== 'open' || s.persistence !== 'persistent' || !s.profileSlug || s.owner === caller.sessionId) continue;
        const entry = profiles.find(row => row.profile === s.profileSlug);
        if (entry) entry.state = 'in-use-other';
      }
      for (const [slug, coord] of this.#connection.profiles.slugCoords) {
        if (coord.owner === caller.sessionId) continue;
        const entry = profiles.find(row => row.profile === slug);
        if (entry) entry.state = 'in-use-other';
      }
      return {
        supported: true,
        engine: 'camoufox',
        persistenceEnabled: Boolean(this.persistentProfilesEnabled && this.profilesRoot),
        profiles,
      };
    }

    if (action === 'create_session') {
      this.#connection.profiles.assertSessionMutationAllowed(caller.sessionId);
      const profile = args.profile !== undefined
        ? await this.#connection.profiles.bindPersistentProfile(caller.sessionId, args.profile, args.name)
        : await this.#connection.profiles.newProfile(caller.sessionId, { name: args.name, temporary: true });
      return { disposition: 'executed', ...this.#connection.profiles.sessionInfo(profile) };
    }
    if (action === 'list_sessions') {
      await this.#connection.profiles.defaultProfile(caller.sessionId);
      const sessions = [...this.#connection.profiles.sessions.values()]
        .filter(s => s.owner === caller.sessionId && s.state !== 'closed')
        .map(s => this.#connection.profiles.sessionInfo(s));
      return { sessions };
    }
    if (action === 'close_session') {
      const profile = this.#connection.profiles.sessions.get(args.sessionId);
      if (!profile) fail('CLOSED_SESSION', `Unknown browser session ${args.sessionId}`);
      if (profile.owner !== caller.sessionId) fail('FOREIGN_SESSION', `Browser session ${args.sessionId} belongs to another caller`);
      if (profile.isDefault) fail('DEFAULT_SESSION', 'The default browser session cannot be closed');
      return this.#connection.profiles.closeProfileSession(caller, profile);
    }

    if (action === 'list_tabs') {
      const tabs = this.#ownerPages(caller.sessionId).map(p => {
        const priv = p.presentation.mode !== 'automation';
        return {
          tabId: p.id, sessionId: p.profile.id, sessionName: p.profile.name,
          profile: p.profile.profileSlug ?? null,
          persistent: p.profile.persistence === 'persistent',
          url: priv ? null : p.currentUrl, title: priv ? null : p.currentTitle,
          mode: p.presentation.mode, generation: p.presentation.generation,
          paused: p.paused, visible: p.visible, connected: p.connected, busy: this.#queue.isBusy(p.id),
          automationMode: this.#automationMode,
          returnFailure: p.returnFailure,
        };
      });
      return { automationMode: this.#automationMode, engine: 'camoufox', tabs };
    }

    if (action === 'open') {
      if (args.sessionId) this.#connection.profiles.assertSessionMutationAllowed(caller.sessionId);
      const profile = await this.#connection.profiles.selectedSession(caller.sessionId, args.sessionId);
      const url = pageURL(args.url);
      const p = await this.#createPage(caller, profile, url, signal);
      if (!this.#firstWindowCued) {
        this.#firstWindowCued = true;
        this.#flashControlBar(p.id);
      }
      const model = await this.#perceive(p, caller, signal);
      return this.#present(p, model, caller, { action: 'open', disposition: 'executed', tabId: p.id }, {
        snapshot: args.snapshot ?? 'full', screenshot: args.screenshot === true,
      });
    }

    if (action === 'run') {
      const initialTab = args.tabId ? this.#owned(args.tabId, caller, signal, true) : null;
      const runCaller = {
        sessionId: caller.sessionId, callId: caller.callId, signal,
        assertLive: () => caller.assertLive(),
        requestOwner: { caller, signal },
      };
      return runScript({
        script: args.script,
        tabId: initialTab?.id,
        timeoutMs: args.timeoutMs ?? RUN_BOUNDS.defaultMs,
        caller: runCaller,
        execute: (opArgs, opCaller) => this.execute(opArgs, opCaller, opCaller.signal),
        createSandbox: this.createRunnerSandbox,
        tabState: id => {
          const t = this.#connection.pages.get(id);
          return t && !t.closed && t.owner === caller.sessionId ? { paused: t.paused, mode: t.presentation.mode } : null;
        },
        finalView: async (id, viewSignal) => {
          const both = AbortSignal.any([signal, viewSignal]);
          const t = this.#owned(id, caller, both);
          if (t.dialog) return this.#dialogFirst(t, caller, 'observe').text;
          const res = await this.#queue.run(t.id, async laneSignal => {
            this.#owned(t.id, caller, laneSignal);
            t.presentation.assertObservable();
            const liveUrl = t.driver.rootFrame()?.url || t.currentUrl;
            const fresh = t.model && t.modelFresh
              && t.modelFresh.generation === t.presentation.generation
              && t.modelFresh.url === liveUrl
              && (Date.now() - t.modelFresh.at) <= 100
              && t.connected && t.presentation.mode === 'automation';
            const model = fresh ? t.model : await this.#perceive(t, caller, laneSignal);
            return this.#present(t, model, caller, { action: 'run', disposition: 'executed', tabId: t.id }, { snapshot: 'diff' });
          }, both);
          return res.text;
        },
      });
    }

    if (devtoolsActions.has(action) && action !== 'inspect') {
      const p = this.#owned(args.tabId, caller, signal, false);
      p.presentation.assertObservable();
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
      if (p.dialog) return this.#dialogFirst(p, caller, action);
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
        const frameId = args.frame ? this.#frameOf(p, args.frame).frameId : undefined;
        await this.#assertNoSensitive(p, frameId, signal);
        result = await p.driver.pageRead({ expression: args.expression, frameId, limit: args.limit ?? L.chars }, signal);
      } else {
        result = await p.driver.performanceSnapshot(signal);
      }
      this.#owned(p.id, caller, signal);
      p.presentation.assertObservable();
      if (p.presentation.generation !== generation) fail('PRESENTATION_CHANGED', 'Presentation changed during the DevTools read; read again');
      return { disposition: 'observed', tabId: p.id, sessionId: p.profile.id, sessionName: p.profile.name, ...result };
    }

    if (action === 'requests') {
      const p = this.#owned(args.tabId, caller, signal, false);
      p.presentation.assertObservable();
      return {
        tabId: p.id,
        pending: this.nativeRequests.list(p, caller?.requestOwner?.caller ?? caller),
        capabilities: this.status().capabilities,
      };
    }
    if (action === 'respond') {
      const p = this.#owned(args.tabId, caller, signal, true, false, true);
      let dispatched = false;
      try {
        const request = await bounded(this.nativeRequests.respond(
          p, caller?.requestOwner?.caller ?? caller, args.requestRef, args.response,
          () => { this.#owned(p.id, caller, signal, true, false, true); dispatched = true; }, signal,
        ), 15000, 'Native response', signal);
        return {
          tabId: p.id, disposition: 'executed', request,
          pendingRequests: this.nativeRequests.list(p, caller?.requestOwner?.caller ?? caller),
        };
      } catch (error) {
        if (!dispatched) throw error;
        return { tabId: p.id, disposition: 'uncertain', replaySafe: false, reason: 'Native response or result failed; do not replay' };
      }
    }
    if (action === 'handle_dialog') {
      const p = this.#owned(args.tabId, caller, signal, true, false, true);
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
      if (dlg.nativeRequest) this.nativeRequests.withdraw(dlg.nativeRequest, 'Handled via handle_dialog');
      this.#invalidate(p, 'dialog-handled');
      try {
        return await this.#queue.run(p.id, async laneSignal => {
          const model = await this.#perceive(p, caller, laneSignal);
          return this.#present(p, model, caller, { action: 'handle_dialog', disposition: 'executed', tabId: p.id }, { snapshot: 'diff' });
        }, signal);
      } catch (error) {
        return this.#unobserved(p, { action: 'handle_dialog' }, error.code ?? 'OBSERVE_FAILED');
      }
    }
    if (action === 'permissions') {
      const p = this.#owned(args.tabId, caller, signal, false);
      const prefix = `${p.owner}\0${p.profile.id}\0`;
      const defaultPrefix = `${p.owner}\0default\0`;
      const grants = [];
      for (const [k, state] of this.#connection.profiles.permissionGrants.entries()) {
        const matchedPrefix = k.startsWith(prefix) ? prefix : (p.profile.isDefault && k.startsWith(defaultPrefix) ? defaultPrefix : null);
        if (!matchedPrefix) continue;
        const rest = k.slice(matchedPrefix.length);
        const sep = rest.lastIndexOf('\0');
        if (sep < 0) continue;
        grants.push({ origin: rest.slice(0, sep), kind: rest.slice(sep + 1), state });
      }
      return { tabId: p.id, policy: this.policy.describe(), grants };
    }
    if (action === 'downloads') {
      const p = this.#owned(args.tabId, caller, signal, false);
      p.presentation.assertObservable();
      return { items: structuredClone(p.downloads.filter(d => !d.private)) };
    }
    if (action === 'handoff') {
      const p = this.#owned(args.tabId, caller, signal, false);
      const res = await this.#handoff(p, 'human-handoff', 'agent');
      return {
        disposition: res.mode === 'native-handoff' ? 'executed' : 'uncertain',
        action: 'handoff', tabId: p.id,
        text: res.mode === 'native-handoff'
          ? `mode ${res.mode}; the #nav-bar flashes for the person. Only the person can return control; no tool can resume`
          : `mode ${res.mode}; handoff did not finish entering native control; the person can use Take control or Resume in the #nav-bar`,
      };
    }
    if (action === 'hide' || action === 'show') {
      const p = this.#owned(args.tabId, caller, signal, false);
      p.visible = action === 'show';
      if (action === 'hide') { p.presentation.generation++; this.#refs.retireTab(p.id); }
      else this.#flashControlBar(p.id);
      const title = action === 'show' && p.presentation.mode === 'automation' ? p.currentTitle : '';
      return {
        disposition: 'executed', action, tabId: p.id,
        text: `window ${p.visible ? 'visible' : 'hidden'}`
          + (action === 'show' && p.visible ? ' (taskbar highlighted without taking focus)' : '')
          + (title ? `; title ${JSON.stringify(title)}` : '')
          + `${p.paused ? `; paused: ${p.paused}` : ''}`
          + (action === 'hide' ? '; earlier refs and points of this tab are void (observe again after show)' : '; observe before acting'),
      };
    }
    if (action === 'close_tab') {
      const p = this.#owned(args.tabId, caller, signal, false);
      p.closedByAgent = true;
      await p.runtime?.proc?.send('Page.close', {}, p.sessionId, { timeoutMs: 5000 }).catch(() => {});
      this.#closePageRecord(p);
      return { disposition: 'executed', action: 'close_tab', tabId: p.id, text: 'tab closed' };
    }

    const p = this.#owned(args.tabId, caller, signal, false);
    if (p.dialog) return this.#dialogFirst(p, caller, action);
    return this.#run(p, args, caller, signal);
  }

  async #run(p, args, caller, requestSignal) {
    const timeout = new AbortController();
    const signal = AbortSignal.any([requestSignal, timeout.signal]);
    const state = { sent: false, acked: false, delivered: false, preparation: 'none', ref: args.ref };
    let dialogListener;
    const mutation = inputActions.has(args.action);
    const markSent = () => { state.sent = true; p.modelFresh = null; };

    const decide = () => {
      if (!state.sent || state.delivered) return;
      const result = state.acked ? this.#unobserved(p, args, 'DIALOG_OPEN', state, caller) : this.#pendingUncertain(p, args, state, caller);
      state.delivered = true;
      dialogListener?.(result);
    };
    const parked = () => decide();
    const requested = () => {
      if (!state.sent || state.delivered) return;
      if (state.acked || p.dialog) decide(); else setTimeout(decide, NATIVE_REQUEST_ACK_GRACE_MS);
    };

    const actual = this.#queue.run(p.id, async laneSignal => {
      this.#owned(p.id, caller, laneSignal, mutation, args.action === 'navigate');
      await p.driver.waitForIdle(laneSignal);
      p.actor = caller.requestOwner ?? { caller, signal };
      p.actorGeneration = p.presentation.generation;
      p.driver.actorSignal = laneSignal;
      p.driver.beforeInputDispatch = () => this.#owned(p.id, caller, laneSignal, true);
      p.driver.beforeCleanupDispatch = () => {};
      let armed;
      try {
        if (!mutation) {
          return await this.#readLane(p, args, caller, laneSignal);
        }
        p.dialogOpened = parked;
        p.nativeRequestOpened = requested;
        state.wall = Date.now();

        if (args.action === 'navigate') {
          this.#owned(p.id, caller, laneSignal, true, true);
          armed = this.#arm(p);
          markSent();
          await this.#navigatePage(p, pageURL(args.url), laneSignal, { settleFollows: true });
          state.acked = true;
        } else if (args.action === 'evaluate') {
          const frameId = args.frame ? this.#frameOf(p, args.frame).frameId : undefined;
          const { frame, contextId } = await p.driver.evaluationContext(frameId, args.world ?? 'isolated', laneSignal);
          await this.#assertNoSensitive(p, frame.frameId, laneSignal);
          this.#owned(p.id, caller, laneSignal, true);
          state.frameId = frame.frameId;
          armed = this.#arm(p);
          try {
            state.value = await p.driver.evaluateUser(frame, contextId, args.expression, args.world ?? 'isolated', markSent, laneSignal);
          } catch (error) {
            if (!['PAGE_SCRIPT_ERROR', 'NON_JSON_RESULT'].includes(error?.code)) throw error;
            state.code = error.code;
          }
          state.acked = true;
        } else if (args.action === 'scroll' && !args.ref && !args.target && !args.point) {
          const root = p.driver.rootFrame();
          if (!root) fail('STALE_FRAME', 'The root frame is not available; observe again');
          await p.driver.inputReady(root.frameId, laneSignal);
          this.#owned(p.id, caller, laneSignal, true);
          state.frameId = root.frameId;
          armed = this.#arm(p);
          const dx = args.deltaX ?? 0, dy = args.deltaY ?? 0;
          await p.driver.evaluate(root, `(() => {
            const scroller = document.scrollingElement || document.documentElement;
            if (!scroller) throw new Error('No document scroller');
            scroller.scrollBy({ left: ${dx}, top: ${dy}, behavior: 'instant' });
            return { x: scroller.scrollLeft, y: scroller.scrollTop };
          })()`, true, laneSignal, () => { this.#owned(p.id, caller, laneSignal, true); markSent(); });
          state.acked = true;
        } else {
          const target = args.point
            ? await this.#validatePoint(p, args, caller, laneSignal)
            : await this.#validateTarget(p, args, caller, laneSignal, phase => { state.preparation = phase; });
          state.ref = target.ref ?? state.ref;
          state.frameId = target.frame?.frameId;
          armed = this.#arm(p);
          try {
            await this.#perform(p, target, args, caller, laneSignal, markSent, state);
          } finally {
            if (target.objectId) p.driver.disposeObject(target.frame, target.objectId);
          }
          state.acked = true;
        }

        const interrupt = new Promise(resolve => { p.settleInterrupt = resolve; });
        await settle({
          armed, signal: laneSignal, interrupt, short: SHORT_SETTLE.has(args.action),
          bounds: SHORT_PROBE_ACTIONS.has(args.action) ? { probeMs: 20 } : undefined,
          quiet: (ms, cap) => p.driver.quiet(state.frameId ? [state.frameId] : [], ms, cap, laneSignal),
          pendingRequests: () => p.devtools?.running(state.wall) ?? 0,
        }).catch(err => { if (laneSignal.aborted) throw err; });

        if (state.delivered) return null;
        if (p.dialog) return this.#unobserved(p, args, 'DIALOG_OPEN', state, caller);

        const result = {
          action: args.action, disposition: 'executed', tabId: p.id, ref: state.ref,
          ...(state.preparation !== 'none' ? { preparation: state.preparation } : {}),
          ...(state.code ? { code: state.code } : {}),
        };
        let model;
        try { model = await this.#perceive(p, caller, laneSignal); } catch (first) {
          if (laneSignal.aborted) throw first;
          try { model = await this.#perceive(p, caller, laneSignal); } catch (second) {
            if (laneSignal.aborted) throw second;
            return this.#unobserved(p, args, second.code ?? 'OBSERVE_FAILED', state, caller);
          }
        }
        return this.#present(p, model, caller, result, {
          snapshot: args.snapshot ?? 'diff', screenshot: args.screenshot === true, value: state.value, state,
        });
      } finally {
        armed?.dispose();
        p.settleInterrupt = null;
        p.driver.actorSignal = null;
        p.driver.beforeInputDispatch = null;
        p.driver.beforeCleanupDispatch = null;
        p.actorGeneration = null;
      }
    }, signal);

    const dialog = new Promise(resolve => { dialogListener = result => resolve(result); });
    try {
      return await bounded(Promise.race([actual, dialog]), 25000, 'Browser action', signal, () => {
        timeout.abort(new Error('Browser action timed out; dispatch may still be fenced'));
      });
    } catch (error) {
      return classifyRunError(error, {
        p, args, state, caller, mutation, signal, timeoutSignal: timeout.signal,
        signals: this.#signals, nativeRequests: this.nativeRequests,
      });
    } finally {
      state.delivered = true;
      if (p.dialogOpened === parked) p.dialogOpened = null;
      if (p.nativeRequestOpened === requested) p.nativeRequestOpened = null;
    }
  }

  async #readLane(p, args, caller, signal) {
    if (args.action === 'inspect') {
      let info, located;
      if (args.ref) {
        const entry = this.#liveRef(p, args.ref);
        const described = await p.driver.describe(entry.frameId, entry.id, entry.documentId, signal);
        assertDescribedRef(p, entry, described, { refs: this.#refs });
        info = await p.driver.inspectElement({ frameId: entry.frameId, id: entry.id, documentId: entry.documentId, values: args.values ?? [] }, signal);
        located = { ref: args.ref };
      } else {
        const frameId = args.target.frame ? this.#frameOf(p, args.target.frame).frameId : undefined;
        info = await p.driver.inspectElement({ frameId, selector: args.target.selector, values: args.values ?? [] }, signal);
        located = { selector: args.target.selector, frame: args.target.frame };
      }
      this.#owned(p.id, caller, signal);
      return { disposition: 'observed', tabId: p.id, sessionId: p.profile.id, sessionName: p.profile.name, ...located, ...info };
    }
    if (args.action === 'read' && (args.ref || args.target)) {
      const entry = args.ref ? this.#liveRef(p, args.ref) : await this.#targetEntry(p, args.target, caller, signal);
      const described = await p.driver.describe(entry.frameId, entry.id, entry.documentId, signal);
      assertDescribedRef(p, entry, described, { refs: this.#refs });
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
        assertOwned: () => this.#owned(p.id, caller, signal),
        getUrl: () => p.driver.rootFrame()?.url || p.currentUrl,
        textIncludes: needle => p.driver.textIncludes(needle, signal),
      })
      : true;
    const model = await this.#perceive(p, caller, signal);
    return this.#present(p, model, caller, {
      action: args.action, disposition: 'observed', tabId: p.id,
      ...(met ? {} : { code: 'WAIT_TIMEOUT' }),
    }, { observe: args.action === 'read' ? { mode: 'text' } : args, screenshot: args.screenshot === true });
  }

  async #validateTarget(p, args, caller, signal, onPreparation) {
    this.#owned(p.id, caller, signal, true);
    const entry = args.ref ? this.#liveRef(p, args.ref) : await this.#targetEntry(p, args.target, caller, signal);
    const frame = p.driver.frames.get(entry.frameId);
    if (!frame) this.#staleRef(p, entry, 'is in a frame that is gone');
    await p.driver.inputReady(frame.frameId, signal);
    const inspected = await p.driver.inspectTarget(frame.frameId, entry.id, entry.documentId, signal);
    assertDescribedRef(p, entry, inspected, { refs: this.#refs });
    const item = p.model?.byKey.get(`${entry.frameId}:${entry.documentId}:${entry.id}`);
    const now = inspected.view ?? await p.driver.inView(frame.frameId, entry.id, entry.documentId, signal);
    const needsScroll = !now.inView || (frame.parentId && !item?.inView);
    const keepObject = args.action !== 'click';
    let resolved = null;
    if (needsScroll || keepObject) {
      resolved = await p.driver.resolveObject(frame.frameId, entry.id, entry.documentId, signal);
    }
    try {
      if (needsScroll) {
        await p.driver.prepare(frame.frameId, resolved.objectId, () => onPreparation('scrolled'),
          now.proxied ? { id: entry.id, documentId: entry.documentId } : null, signal);
        if (!keepObject) {
          p.driver.disposeObject(resolved.frame, resolved.objectId);
          resolved = null;
        }
      }
      this.#owned(p.id, caller, signal, true);
      const point = await p.driver.pointFor(frame.frameId, entry.id, entry.documentId, signal);
      this.#owned(p.id, caller, signal, true);
      return {
        frame: resolved?.frame ?? frame,
        entry,
        ref: entry.ref,
        objectId: resolved?.objectId ?? null,
        point,
        info: inspected.info ?? null,
      };
    } catch (error) {
      if (resolved?.objectId) p.driver.disposeObject(resolved.frame, resolved.objectId);
      throw error;
    }
  }

  async #perform(p, target, args, caller, signal, markSent, state) {
    const { frame, entry, point, objectId } = target;
    const guarded = async (type, send) => {
      if (!entry) return send();
      const armed = await p.driver.armGuard(frame.frameId, entry.id, type, entry.documentId, signal);
      if (!armed?.armed) fail('STALE_REF', `${entry.ref} was replaced before dispatch`);
      let outcome;
      try { await send(); } finally {
        outcome = await p.driver.disarmGuard(frame.frameId, type !== 'pointerdown').catch(() => null);
      }
      return outcome;
    };
    const missed = outcome => !!entry && !(outcome?.fired && outcome.inside);

    if (args.action === 'click') {
      const outcome = await guarded('pointerdown', () => p.driver.dispatchClick(point.x, point.y, { beforeDown: markSent, signal }));
      if (missed(outcome)) state.code = 'TARGET_MISMATCH';
      return;
    }
    if (args.action === 'scroll') {
      const dx = args.deltaX ?? 0, dy = args.deltaY ?? 0;
      if (!entry) {
        await p.driver.send('Page.dispatchWheelEvent', {
          x: point.x, y: point.y, deltaX: dx, deltaY: dy, deltaZ: 0, modifiers: 0,
        }, signal, () => { this.#owned(p.id, caller, signal, true); markSent(); });
        return;
      }
      await p.driver.callOn(frame, objectId, `function(dx, dy){
        let el = this;
        if (!el || !el.isConnected || el.matches('iframe,frame')) throw new Error('Explicit frame target required');
        while (el && el !== document.scrollingElement) {
          const style = getComputedStyle(el);
          if ((dy !== 0 && el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(style.overflowY))
            || (dx !== 0 && el.scrollWidth > el.clientWidth && /(auto|scroll)/.test(style.overflowX))) break;
          el = el.parentElement || el.getRootNode()?.host;
        }
        (el || document.scrollingElement || document.documentElement).scrollBy({ left: dx, top: dy, behavior: 'instant' });
      }`, [dx, dy], true, signal, () => { this.#owned(p.id, caller, signal, true); markSent(); });
      return;
    }

    const info = target.info ?? await p.driver.callOn(frame, objectId, `function() {
      const s = globalThis.__independentState;
      return { connected: this.isConnected, disabled: !!this.disabled, readOnly: !!this.readOnly,
        tag: this.tagName, type: this.type, multiple: !!this.multiple, editable: this.isContentEditable,
        sensitive: !!(s && s.sensitive(this)) };
    }`, [], true, signal);
    if (!info.connected || info.disabled || info.readOnly) fail('NOT_ACTIONABLE', 'Target is replaced, disabled or readonly');

    if (args.action === 'upload') {
      if (info.tag !== 'INPUT' || info.type !== 'file' || (!info.multiple && args.files.length !== 1)) {
        fail('INVALID_UPLOAD_TARGET', 'Upload requires a matching explicit file input');
      }
      const files = await this.#validateFiles(args.files, info.multiple);
      await p.driver.setFileInputFiles(frame.frameId, objectId, files, { beforeSend: markSent, signal });
      return;
    }
    if (args.action === 'select') {
      if (info.tag !== 'SELECT' || (!info.multiple && args.values.length !== 1)) {
        fail('INVALID_SELECT_TARGET', 'Target must be a select with matching multiplicity');
      }
      const valid = await p.driver.callOn(frame, objectId, 'function(values){return values.every(v=>Array.from(this.options).some(o=>o.value===v&&!o.disabled))}', [args.values], true, signal);
      if (!valid) fail('INVALID_OPTION', 'An exact enabled option is missing');
      await p.driver.callOn(frame, objectId, `function(values){
        if (!this.isConnected || this.disabled) throw new Error('changed');
        for (const option of this.options) option.selected = values.includes(option.value);
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
      }`, [args.values], true, signal, () => { this.#owned(p.id, caller, signal, true); markSent(); });
      return;
    }

    if (['fill', 'type'].includes(args.action) && !info.editable
      && !(info.tag === 'TEXTAREA' || (info.tag === 'INPUT' && !['file', 'button', 'submit', 'reset', 'checkbox', 'radio', 'hidden'].includes(info.type)))) {
      fail('INVALID_TEXT_TARGET', 'Target is not an editable text input');
    }
    const assertSensitiveInputAllowed = () => {
      if (['fill', 'type'].includes(args.action) && info.sensitive && args.text && this.#automationMode !== 'elevated') {
        fail('SENSITIVE_INPUT_REFUSED', 'Typing into sensitive fields (passwords, OTP, verification codes) requires human handoff in standard mode; clear with text:"" or enable elevated mode');
      }
    };
    assertSensitiveInputAllowed();

    const ensureFocused = async () => {
      const stillLive = await p.driver.callOn(frame, objectId, `function(){
        if (!this.isConnected || this.disabled || this.readOnly) return false;
        if (this.getRootNode().activeElement !== this) this.focus({ preventScroll: true });
        return this.isConnected && !this.disabled && !this.readOnly && this.getRootNode().activeElement === this;
      }`, [], true, signal);
      if (!stillLive) {
        await p.driver.dispatchClick(point.x, point.y, { beforeDown: markSent, signal });
      }
      this.#owned(p.id, caller, signal, true);
    };

    if (args.action === 'press') {
      await ensureFocused();
      const outcome = await guarded('keydown', () => p.driver.dispatchKey(keys[args.key], { beforeDown: markSent, signal }));
      if (missed(outcome)) state.code = 'TARGET_MISMATCH';
      return;
    }
    const beforeSensitiveInsert = () => {
      assertSensitiveInputAllowed();
      markSent();
    };
    if (args.action === 'fill') {
      await ensureFocused();
      const clearOutcome = await guarded('keydown', () => p.driver.dispatchSelectAllDelete({
        beforeSend: () => { if (args.text) assertSensitiveInputAllowed(); markSent(); },
        signal,
      }));
      if (missed(clearOutcome)) { state.code = 'TARGET_MISMATCH'; return; }
      if (args.text) {
        assertSensitiveInputAllowed();
        await ensureFocused();
        const insOutcome = await guarded('beforeinput', () => p.driver.dispatchInsertText(args.text, { beforeSend: beforeSensitiveInsert, signal }));
        if (missed(insOutcome)) state.code = 'TARGET_MISMATCH';
      }
      return;
    }
    if (args.action === 'type' && args.text) {
      assertSensitiveInputAllowed();
      await ensureFocused();
      const insOutcome = await guarded('beforeinput', () => p.driver.dispatchInsertText(args.text, { beforeSend: beforeSensitiveInsert, signal }));
      if (missed(insOutcome)) state.code = 'TARGET_MISMATCH';
    }
  }

  grantPermission(owner, origin, kind, targetProfile = null) {
    return this.#connection.profiles.grantPermission(owner, origin, kind, targetProfile);
  }

  endSession(callerSessionId) {
    this.#signals.end(callerSessionId);
    for (const p of this.#connection.pages.values()) {
      if (p.owner === callerSessionId) this.nativeRequests.withdrawPage(p);
    }
  }

  async close() {
    if (this.#connection.closed) return;
    this.#connection.closed = true;
    const analysisClosed = this.#analysis.close();
    const investigationClosed = this.#investigation.close();
    this.#cases.close();
    this.nativeRequests.close();
    this.#connection.profiles.fenceProfiles();
    for (const p of this.#connection.pages.values()) {
      if (!p.closed) { p.closedByAgent = true; this.#closePageRecord(p); }
    }
    await this.#connection.profiles.closeRuntimes(() => [
      analysisClosed, investigationClosed, Promise.resolve(this.createRunnerSandbox?.close?.()),
    ]);
  }
}
