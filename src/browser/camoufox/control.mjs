import { invalidateInspection } from '../devtools/inspection.mjs';
import { MAX_PERSISTENT_PROFILES } from './profiles.mjs';
import { camoufoxCapabilities } from '../../shared/policy.mjs';
import { saveUserPreferences } from '../../shared/preferences.mjs';
import { HANDOFF_RETURN_GUIDANCE, MAX_TEMPORARY_SESSIONS, RETURN_TIMEOUT_MS } from '../common/host-common.mjs';
import { AutomationMode } from '../common/automation-mode.mjs';
import { restoreBackgroundWindow } from './window-placement.mjs';

export class AutomationControl extends AutomationMode {
  activeTabId = null;

  status() {
    const rdpActive = [...this.connection.profiles.runtimes.values()].some(r => !r.closed && r.rdp?.connected);
    const namedPersistentSupported = Boolean(this.host.persistentProfilesEnabled && this.host.profilesRoot);
    return {
      state: this.connection.closed ? 'closed' : this.connection.revoking ? 'terminating-revocation' : 'connected',
      engine: 'camoufox',
      runtime: `Camoufox ${this.host.camoufoxVersion}`,
      connectionId: this.host.connectionId,
      automationMode: this.automationMode,
      profilePersistence: this.connection.profiles.defaultProfilePersistence,
      tabCount: [...this.connection.registry.pages.values()].filter(p => !p.closed).length,
      pausedCount: [...this.connection.registry.pages.values()].filter(p => !p.closed && p.paused).length,
      capabilities: camoufoxCapabilities({
        policy: this.host.policy,
        automationMode: this.automationMode,
        configuredAutomationMode: this.configuredAutomationMode,
        automationModeSource: this.automationModeSource,
        automationModePinned: this.automationModePinned,
        automationPreferenceReason: this.automationPreferenceReason,
        canElevate: this.canElevate(),
        persistentPreference: Boolean(this.host.dataRoot),
        enableRdp: this.host.enableRdp,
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
      return String(this.host.locale).toLowerCase().startsWith('ko') ? '임시' : 'temp';
    }
    return '';
  }

  syncControlBar(targetRuntime = null) {
    if (this.connection.closed) return;
    const targets = targetRuntime ? [targetRuntime] : [...this.connection.profiles.runtimes.values()];
    const elevated = this.automationMode === 'elevated';
    const canElevate = this.canElevate();
    for (const runtime of targets) {
      if (!runtime || runtime.closed || !runtime.toolbar) continue;
      const tabs = [...this.connection.registry.pages.values()]
        .filter(p => !p.closed && p.runtime === runtime)
        .map(p => p.presentation.barEntry({
          captureStopped: p.paused === 'explicit-stop',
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
          const activePage = runtime.activeTabId ? this.connection.registry.pages.get(runtime.activeTabId) : null;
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

  flashControlBar(tabId = '') {
    const p = tabId ? this.connection.registry.pages.get(tabId) : null;
    if (p && !p.closed && p.runtime?.toolbar) {
      p.runtime.toolbar.flash(tabId);
      return;
    }
    for (const runtime of this.connection.profiles.runtimes.values()) {
      if (!runtime.closed) runtime.toolbar?.flash(tabId);
    }
  }

  triggerControlBarAction(action, tabId = null, mode = null) {
    return this.onControlBarAction(action, tabId, mode, null);
  }

  onControlBarAction(action, tabId, mode = null, sourceRuntime = null) {
    if (this.connection.closed || this.connection.revoking) return false;
    if (action === 'revoke') { this.connection.revoke().catch(() => {}); return true; }
    if (action === 'revert-standard') { return this.#revertToStandard(); }
    if (action === 'set-automation-mode') {
      if (mode === 'standard') return this.#revertToStandard();
      if (mode === 'elevated' && this.canElevate()) {
        this.host.fenceCrashRecovery();
        return this.elevateByPerson();
      }
      return false;
    }
    if (action === 'resume-all') {
      for (const q of this.connection.registry.pages.values()) {
        if (!q.closed && (q.presentation.mode !== 'automation' || q.paused)) {
          this.#resume(q).catch(() => {});
        }
      }
      return true;
    }
    let p = null;
    if (tabId) {
      p = this.connection.registry.pages.get(tabId) ?? null;
      if (!p || p.closed || (sourceRuntime && p.runtime !== sourceRuntime)) return false;
    } else {
      const candidateId = sourceRuntime?.activeTabId ?? this.activeTabId;
      p = candidateId ? this.connection.registry.pages.get(candidateId) : null;
      if (p && (p.closed || (sourceRuntime && p.runtime !== sourceRuntime))) p = null;
    }
    if (!p || p.closed) return false;
    if (action === 'stop-automation') {
      this.pause(p, 'explicit-stop');
      this.connection.registry.signal(p, { kind: 'state', state: 'stopped' });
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
    if (this.connection.closed || this.connection.revoking) return false;
    this.host.fenceCrashRecovery();
    const wasElevated = this.automationMode === 'elevated';
    this.revertedThisConnection = true;
    if (wasElevated) {
      this.automationMode = 'standard';
      this.automationModeSource = 'revoked-by-user';
      for (const q of this.connection.registry.pages.values()) {
        if (q.closed) continue;
        this.connection.registry.signal(q, { kind: 'state', state: 'automation mode reverted to standard by person' });
      }
      this.syncControlBar();
    }
    if (!this.automationModePinned && this.host.dataRoot) {
      return saveUserPreferences(this.host.dataRoot, { automationMode: 'standard' })
        .then(() => true)
        .catch(() => false);
    }
    return true;
  }

  refreshAfterElevation() {
    for (const q of this.connection.registry.pages.values()) {
      if (q.closed) continue;
      this.connection.registry.signal(q, { kind: 'state', state: 'automation mode elevated by person (saved)' });
    }
    this.syncControlBar();
  }

  devtoolsMode(p) {
    p.profile.devtoolsPrivacy.update();
    for (const q of this.connection.registry.pages.values()) {
      if (!q.closed && q.profile === p.profile) {
        q.devtools?.boundary();
        this.connection.analysis.invalidate(q);
      }
    }
    const allow = p.presentation.mode === 'automation';
    if (p.runtime?.rdp?.connected) p.runtime.rdp.setWatching(p.id, allow).catch(() => {});
  }

  #beginPrivate(p) {
    if (p.privateSince === null) p.privateSince = Date.now();
    this.connection.signals.purge(p.owner, p.id);
    this.host.nativeRequests.withdrawPage(p);
  }

  invalidate(p, reason) {
    invalidateInspection(p);
    if (p.paused || !p.connected || !p.visible || p.presentation.mode !== 'automation') {
      p.fixtureEpoch = (p.fixtureEpoch ?? 0) + 1;
      this.connection.traffic.invalidate(p);
    }
    this.connection.analysis.invalidateExport(p);
    p.modelFresh = null;
    if (reason === 'handoff-draining') this.#beginPrivate(p);
    this.devtoolsMode(p);
    if (['Page.frameNavigated', 'Page.frameDetached', 'navigation', 'closed'].includes(reason)) {
      this.host.nativeRequests.withdrawPage(p);
    }
  }

  pause(p, reason) {
    if (p.closed) return;
    this.host.fenceCrashRecovery();
    p.paused = reason;
    const syncedByPresentation = p.presentation.mode === 'automation' && p.presentation.pausedReason !== reason;
    if (syncedByPresentation) {
      p.presentation.pauseInAutomation(reason);
    }
    this.invalidate(p, reason);
    if (!syncedByPresentation) this.syncControlBar(p.runtime);
  }

  async #handoff(p, reason = 'human-handoff', source = 'agent') {
    if (p.closed) return { tabId: p.id, mode: 'closed' };
    if (p.presentation.mode === 'native-handoff') {
      if (source === 'agent') this.flashControlBar(p.id);
      return { tabId: p.id, mode: 'native-handoff', paused: p.paused };
    }
    const gen = p.presentation.beginDrain(reason);
    p.paused = reason;
    this.invalidate(p, 'handoff-draining');
    try {
      await Promise.all([...this.connection.registry.pages.values()].filter(q => q.profile === p.profile && q.trafficRule)
        .map(q => this.connection.traffic.disarm(q)));
      await p.driver.waitForIdle();
      await p.driver.setNativeMode(true);
      p.presentation.enterNative(reason, gen);
      this.devtoolsMode(p);
      this.connection.registry.signal(p, { kind: 'state', state: 'handoff' });
      if (source === 'agent') this.flashControlBar(p.id);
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
      await this.connection.queue.run(p.id, async () => {
        stage = 'cleanup';
        const retired = [...this.connection.registry.pages.values()].filter(q => q.profile === p.profile && q.trafficRule?.retired);
        await Promise.all(retired.map(q => this.connection.traffic.disarm(q)));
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
        this.devtoolsMode(p);
        this.connection.registry.signal(p, { kind: 'state', state: 'returned' });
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

  async requestHandoff(args, caller, signal) {
    const p = this.connection.registry.owned(args.tabId, caller, signal, false);
    const res = await this.#handoff(p, 'human-handoff', 'agent');
    return {
      disposition: res.mode === 'native-handoff' ? 'executed' : 'uncertain',
      action: 'handoff', tabId: p.id,
      text: (res.mode === 'native-handoff'
        ? `mode ${res.mode}; the #nav-bar flashes for the person. Only the person can return control.`
        : `mode ${res.mode}; handoff did not finish entering native control; the person can use Take control or Resume in the #nav-bar.`)
        + '\n' + HANDOFF_RETURN_GUIDANCE,
    };
  }

  async setVisibility(args, caller, signal) {
    const { action } = args;
    const p = this.connection.registry.owned(args.tabId, caller, signal, false);
    if (action === 'show' && this.host.placementHelperPath && !this.host.headless) {
      await restoreBackgroundWindow(p, this.host.placementHelperPath,
        () => this.connection.registry.owned(args.tabId, caller, signal, false));
    }
    p.visible = action === 'show';
    if (action === 'hide') {
      this.connection.traffic.invalidate(p);
      p.presentation.generation++;
      this.connection.refs.retireTab(p.id);
    }
    else this.flashControlBar(p.id);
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
}
