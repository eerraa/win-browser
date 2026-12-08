import { invalidateInspection } from '../devtools/inspection.mjs';
import { bounded } from '../../shared/async.mjs';
import { electronCapabilities } from '../../shared/policy.mjs';
import { confirmDisconnectDialog } from './consent.mjs';
import { DEVTOOLS_LIMITS } from '../devtools/limits.mjs';
import { BrowserHostError } from '../../shared/contract.mjs';
import { saveUserPreferences } from '../../shared/preferences.mjs';
import { HANDOFF_RETURN_GUIDANCE, MAX_TEMPORARY_SESSIONS, RETURN_TIMEOUT_MS } from '../common/host-common.mjs';
import { AutomationMode } from '../common/automation-mode.mjs';

export class AutomationControl extends AutomationMode {
  #disconnectPrompting = new WeakSet();

  status() {
    return {
      state: this.connection.closed ? 'closed' : this.connection.revoking ? 'terminating-revocation' : 'connected',
      engine: 'electron',
      connectionId: this.host.connectionId,
      automationMode: this.automationMode,
      tabCount: [...this.connection.registry.pages.values()].filter(p => !p.closed).length,
      pausedCount: [...this.connection.registry.pages.values()].filter(p => !p.closed && p.paused).length,
      capabilities: electronCapabilities({
        policy: this.host.policy,
        automationMode: this.automationMode,
        configuredAutomationMode: this.configuredAutomationMode,
        automationModeSource: this.automationModeSource,
        automationModePinned: this.automationModePinned,
        automationPreferenceReason: this.automationPreferenceReason,
        canElevate: this.canElevate(),
        persistentPreference: Boolean(this.host.dataRoot),
        maxTemporarySessions: MAX_TEMPORARY_SESSIONS,
      }),
    };
  }

  refreshAllToolbars() {
    for (const q of this.connection.registry.pages.values()) {
      if (q.closed) continue;
      if (q.elevateMenuItem) q.elevateMenuItem.enabled = this.canElevate();
      if (q.revertStandardMenuItem) q.revertStandardMenuItem.enabled = this.automationMode === 'elevated';
      q.presentation?.refresh();
    }
  }

  async setAutomationModeFromToolbar(mode) {
    return mode === 'elevated' && this.elevateByPerson();
  }

  refreshAfterElevation() {
    this.refreshAllToolbars();
    for (const q of this.connection.registry.pages.values()) {
      if (!q.closed) this.connection.registry.signal(q, { kind: 'state', state: 'automation mode elevated by person' });
    }
  }

  revertToStandard() {
    if (this.connection.closed || this.connection.revoking) return;
    this.revertedThisConnection = true;
    const wasElevated = this.automationMode === 'elevated';
    if (!wasElevated) {
      this.refreshAllToolbars();
      return;
    }
    this.automationMode = 'standard';
    this.automationModeSource = 'revoked-by-user';
    if (!this.automationModePinned && this.host.dataRoot) {
      saveUserPreferences(this.host.dataRoot, { automationMode: 'standard' }).catch(() => {});
    }
    this.refreshAllToolbars();
    for (const q of this.connection.registry.pages.values()) {
      if (!q.closed) this.connection.registry.signal(q, { kind: 'state', state: 'automation mode reverted to standard by person' });
    }
  }

  pendingReturnsFor(page) {
    const out = [];
    for (const q of this.connection.registry.pages.values()) {
      if (q.closed || q.owner !== page.owner) continue;
      if (q.presentation?.mode === 'native-handoff' || Boolean(q.returnFailure)) {
        out.push({ id: q.id, self: q.id === page.id });
      }
    }
    return out;
  }

  async resumeAll(owner) {
    const targets = [...this.connection.registry.pages.values()].filter(
      q => !q.closed && q.owner === owner && (q.presentation?.mode === 'native-handoff' || Boolean(q.returnFailure)),
    );
    await Promise.all(targets.map(q => this.resume(q)));
  }

  async resumeTabById(owner, tabId) {
    const q = this.connection.registry.pages.get(tabId);
    if (!q || q.closed || q.owner !== owner) return;
    await this.resume(q);
  }

  async confirmAndRevoke(p) {
    if (this.connection.closed || this.connection.revoking || !p?.frame || p.frame.isDestroyed()) return;
    if (this.#disconnectPrompting.has(p.frame)) return;
    this.#disconnectPrompting.add(p.frame);
    try {
      if (await confirmDisconnectDialog(p.frame)) {
        this.connection.revoke().catch(() => {});
      }
    } finally {
      this.#disconnectPrompting.delete(p.frame);
    }
  }

  invalidate(p, reason) {
    invalidateInspection(p);
    this.connection.analysis.invalidateExport(p);
    p.modelFresh = null;
    if (reason === 'handoff-draining') this.#beginPrivate(p);
    if (reason === 'debugger-disconnected' && p.presentation?.mode !== 'automation') p.detachedWhilePrivate = true;
    this.#devtoolsMode(p);
    if (reason === 'Page.frameDetached' || reason === 'frame-detached') this.host.permissions.prune(p);
    if (reason === 'debugger-disconnected' || (reason === 'logical-visibility' && !p.visible)) this.host.permissions.withdraw(p);
    if (['debugger-disconnected', 'navigation', 'frame-detached', 'Page.frameDetached', 'Page.frameNavigated'].includes(reason)
      || (reason === 'logical-visibility' && !p.visible)) this.host.dialogs.withdraw(p);
  }

  pause(p, reason) {
    if (p.closed) return;
    p.paused = reason;
    this.invalidate(p, reason);
    this.host.permissions.withdraw(p);
    this.host.dialogs.withdraw(p);
    p.returnController?.abort(new BrowserHostError('AUTOMATION_PAUSED', `Automation paused: ${reason}`, { paused: reason }));
    this.connection.queue.abort(p.id, new BrowserHostError('AUTOMATION_PAUSED', `Automation paused: ${reason}`, { paused: reason }));
    p.presentation.refresh();
    if (p.presentation.mode !== 'automation') this.#beginPrivate(p);
    this.connection.registry.signal(p, { kind: 'state', state: reason === 'explicit-stop' ? 'stopped' : `paused: ${reason} (only the person can resume)` });
  }

  #beginPrivate(p) {
    p.privateSince ??= Date.now();
    this.connection.signals.purge(p.owner, p.id);
  }

  handoff(p, reason, { source = 'shield' } = {}) {
    if (this.connection.closed || this.connection.revoking || p.closed) return Promise.resolve();
    if (p.presentation.mode === 'native-handoff') return Promise.resolve();
    const clearWheel = source !== 'shield';
    const wantsActivate = source === 'human' || source === 'shield';
    const generation = p.presentation.beginDrain(clearWheel);
    if (p.manualFlight) {
      if (source === 'human') { p.manualSource = 'human'; p.manualActivate = true; }
      p.presentation.releaseIfSafe();
      return p.manualFlight;
    }
    p.manualSource = source;
    p.manualActivate = wantsActivate;
    this.pause(p, p.paused === 'explicit-stop' ? p.paused : reason);
    p.manualFlight = this.connection.queue.run(p.id, async signal => {
      await p.ready;
      signal.throwIfAborted();
      await p.driver.waitForIdle(signal);
      await p.presentation.waitForRelease(signal);
      signal.throwIfAborted();
      if (p.closed || this.connection.closed || this.connection.revoking) return;
      if (!p.connected || !p.driver.isAttached()) {
        p.driver.nativeMode = true;
        p.detachedWhilePrivate = true;
      } else {
        try {
          await p.driver.setNativeMode(true);
        } catch (error) {
          if (p.manualSource !== 'human' || signal.aborted) throw error;
          p.driver.detachForRecovery();
          p.detachedWhilePrivate = true;
        }
      }
      for (let pass = 0; pass < 5 && p.driver.hasPendingCleanup(); pass++) {
        signal.throwIfAborted();
        await p.driver.waitForIdle(signal);
      }
      signal.throwIfAborted();
      if (!p.manualActivate) await p.presentation.showInactive(signal);
      p.driver.assertNoDialogCleanup();
      p.presentation.enterNative(generation, { activate: p.manualActivate });
      this.#devtoolsMode(p);
      this.refreshAllToolbars();
      this.connection.registry.signal(p, { kind: 'state', state: 'handoff' });
    }).catch(() => {
      if (!p.closed && !this.connection.closed && !this.connection.revoking && p.paused !== 'explicit-stop' && p.presentation.mode === 'draining') {
        p.presentation.clear('drainFailed');
      }
    }).finally(() => { p.manualFlight = null; p.manualSource = null; p.manualActivate = false; });
    return p.manualFlight;
  }

  async resume(p) {
    if (this.connection.closed || this.connection.revoking || p.closed || p.returnController) return;
    if (p.dialog) {
      p.presentation.clear('dialogBeforeResume');
      return;
    }
    const controller = new AbortController();
    p.returnController = controller;
    const attempt = ++p.returnAttempt;
    const previousFailure = p.returnFailure;
    let stage = 'withdraw-requests';
    p.returnFailure = null;
    p.presentation.clear();
    try {
      this.host.permissions.withdraw(p);
      stage = 'queue';
      const returning = this.connection.queue.run(p.id, async signal => {
        const step = async (name, operation) => {
          signal.throwIfAborted();
          stage = name;
          const value = await operation();
          signal.throwIfAborted();
          return value;
        };
        await step('initialization', () => p.ready);
        await step('cleanup', () => p.driver.waitForIdle(signal));
        const generation = await step('controls', async () => {
          await p.presentation.reconcileNativeControls(() => this.host.permissions.surface.inputIdle(p.presentation.frame, signal), signal);
          signal.throwIfAborted();
          return p.presentation.beginReturn();
        });
        this.invalidate(p, 'trusted-human-resume');
        p.driver.actorSignal = signal;
        try {
          await step('devtools', () => this.#closeDevTools(p));
          if (p.devtoolsShown) {
            p.devtoolsShown = false;
            if (!p.presentation.frame.isDestroyed()) p.presentation.frame.focus();
            p.presentation.toolbar.focus();
          }
          const forceReconnect = previousFailure?.stage === 'automation-mode';
          if (!p.connected || !p.driver.isAttached() || forceReconnect) {
            if (!p.connected || !p.driver.isAttached()) p.detachedWhilePrivate = true;
            await step('reconnect', async () => {
              p.connected = false;
              await p.driver.reconnect(forceReconnect);
              p.connected = true;
            });
          }
          await step('automation-mode', () => p.driver.setNativeMode(false));
          await step('presentation', () => p.driver.presented());
          if (p.privateSince !== undefined) {
            await step('privacy', () => p.driver.privatize(p.privateSince, !!p.detachedWhilePrivate));
          }
          await step('observation', () => this.connection.observation.perceive(p, null, signal, true));
          await step('devtools-flush', () => Promise.all(this.connection.registry.profilePages(p).map(q => q.driver?.devtoolsFlush())));
          stage = 'commit';
          p.presentation.finishReturn(generation);
          p.privateSince = undefined;
          p.detachedWhilePrivate = false;
          p.paused = null;
          this.#devtoolsMode(p);
          this.refreshAllToolbars();
          this.connection.registry.signal(p, { kind: 'state', state: 'returned' });
        } finally { p.driver.actorSignal = undefined; }
      }, controller.signal);
      await bounded(returning, RETURN_TIMEOUT_MS, 'Human return', undefined,
        () => controller.abort(new BrowserHostError('RETURN_TIMEOUT', 'Human return timed out')));
    } catch (error) {
      if (this.connection.closed || this.connection.revoking || p.closed) return;
      const cause = controller.signal.aborted ? controller.signal.reason : error;
      const code = cause instanceof BrowserHostError && /^[A-Z][A-Z0-9_]{0,63}$/.test(cause.code) ? cause.code : 'RETURN_FAILED';
      const interrupted = controller.signal.aborted && cause?.code === 'AUTOMATION_PAUSED';
      p.returnFailure = { attempt, stage, code, retry: 'human-only',
        ...(interrupted ? { interruptedBy: p.paused } : {}) };
      if (!(code === 'CONTROLS_HELD' && p.presentation.mode === 'native-handoff' && !controller.signal.aborted)) {
        p.presentation.failClosed(interrupted ? p.paused : 'return-failed');
      }
      p.presentation.clear('returnFailed', p.returnFailure);
      this.refreshAllToolbars();
    } finally {
      if (p.returnController === controller) p.returnController = null;
    }
  }

  #devtoolsMode(p) {
    for (const q of this.connection.registry.profilePages(p)) q.devtools?.boundary();
    p.devtools?.boundary();
    const handoff = p.presentation?.mode === 'native-handoff';
    if (p.devtoolsMenuItem) p.devtoolsMenuItem.enabled = handoff;
    if (!handoff && (p.devtoolsOpening || (!p.contents.isDestroyed() && p.contents.isDevToolsOpened()))) {
      this.#closeDevTools(p).catch(() => {});
    }
  }

  openDevTools(p) {
    if (p.closed || this.connection.closed || this.connection.revoking || p.contents.isDestroyed()
      || p.presentation.mode !== 'native-handoff' || p.devtoolsOpening || p.contents.isDevToolsOpened()) return;
    let finish;
    p.devtoolsOpening = new Promise(resolve => {
      const timer = setTimeout(() => finish(), DEVTOOLS_LIMITS.commandMs);
      timer.unref?.();
      finish = () => {
        clearTimeout(timer);
        p.contents.removeListener('devtools-opened', finish);
        p.devtoolsOpening = null;
        resolve();
      };
    });
    p.contents.once('devtools-opened', finish);
    p.devtoolsRequested = true;
    p.contents.openDevTools({ mode: 'detach', activate: true });
  }

  async #closeDevTools(p) {
    if (p.contents.isDestroyed() || !p.contents.isDevToolsOpened()) return;
    const closed = new Promise(resolve => p.contents.once('devtools-closed', resolve));
    p.contents.closeDevTools();
    await bounded(closed, 3000, 'Human DevTools close');
  }

  async requestHandoff(p, args) {
    await this.handoff(p, 'human-handoff', { source: 'agent' });
    const mode = p.presentation.mode;
    const status = mode === 'native-handoff'
      ? `mode ${mode}; the window flashes for the person. Only the person can return control in the browser window.`
      : `mode ${mode}; handoff did not finish entering native control; the person can use Take control or Resume in the browser window.`;
    return this.connection.observation.plain(p, args.action, status + '\n' + HANDOFF_RETURN_GUIDANCE);
  }

  async setVisibility(p, args, signal) {
    this.invalidate(p, args.action);
    if (args.action === 'hide') p.presentation.hide();
    else await p.presentation.show({ cueTaskbar: true, signal });
    const visible = p.presentation.logicalVisible();
    const title = args.action === 'show' && p.presentation.mode === 'automation' ? p.contents.getTitle() : '';
    return this.connection.observation.plain(p, args.action, `window ${visible ? 'visible' : 'hidden'}`
      + (args.action === 'show' && visible ? ' (taskbar highlighted without taking focus)' : '')
      + (title ? `; title ${JSON.stringify(title)}` : '')
      + `${p.paused ? `; paused: ${p.paused}` : ''}`
      + (args.action === 'hide' ? '; earlier refs and points of this tab are void (observe again after show)' : '; observe before acting'));
  }
}
