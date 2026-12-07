import path from 'node:path';
import { FenceQueue } from '../common/queue.mjs';
import { BrowserPolicy } from '../../shared/policy.mjs';
import { BrowserRequests } from '../common/requests.mjs';
import { AnalysisExporter } from '../analysis/export.mjs';
import { Cases } from '../analysis/cases.mjs';
import { Investigation } from '../analysis/investigation.mjs';
import { validateAnalysisArgs } from '../../shared/analysis/contract.mjs';
import { RefRegistry } from '../perception/refs.mjs';
import { SignalQueue } from '../common/signals.mjs';
import { runScript } from '../runner/run.mjs';
import { BrowserHostError, devtoolsActions, fail, freshId, RUN_BOUNDS, validateArgs } from '../../shared/contract.mjs';
import { slugFromDirName } from '../../shared/profile-lock.mjs';
import { tagNotDispatchedError } from '../common/host-common.mjs';
import { createCamoufoxRunnerSandboxFactory } from './runner-sandbox.mjs';
import { DEFAULT_IDLE_PROFILE_TIMEOUT_MS, ProfileSessions } from './profiles.mjs';
import { AutomationControl } from './control.mjs';
import { PageRegistry } from './pages.mjs';
import { PageActions } from './actions.mjs';
import { PageObservation } from './observation.mjs';

export class CamoufoxHost {
  #connection = {
    host: this,
    queue: new FenceQueue(),
    closed: false,
    analysis: undefined,
    investigation: undefined,
    revoking: false,
    refs: new RefRegistry(),
    signals: new SignalQueue(),
    revoke: (...args) => this.#revoke(...args),
  };
  #cases;
  #revokeFlight;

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
    this.#connection.registry = new PageRegistry(this.#connection);
    this.#connection.actions = new PageActions(this.#connection);
    this.#connection.observation = new PageObservation(this.#connection);
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || typeof onRevokeConnection !== 'function') {
      throw new TypeError('Absolute dataDir and onRevokeConnection are required');
    }
    if (automationMode !== 'standard' && automationMode !== 'elevated') {
      throw new TypeError('automationMode must be standard or elevated');
    }
    this.dataDir = path.resolve(dataDir);
    this.dataRoot = typeof dataRoot === 'string' && path.isAbsolute(dataRoot) ? path.resolve(dataRoot) : null;
    this.#connection.analysis = new AnalysisExporter({ dataRoot: this.dataRoot, channel, engine: 'camoufox' });
    this.#connection.investigation = new Investigation(this.dataRoot);
    this.#cases = new Cases({ dataRoot: this.dataRoot, investigation: this.#connection.investigation });
    this.#connection.investigation.onDisposed = id => this.#cases.onSnapshotDisposed(id);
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
    this.#connection.control = new AutomationControl(this.#connection, {
      automationMode, automationModeSource, automationModePinned, automationPreferenceReason,
    });
    this.nativeRequests = new BrowserRequests();
    this.createProcess = createProcess;
    this.createRdp = createRdp;
    this.createRunnerSandbox = createRunnerSandbox ?? (executablePath ? createCamoufoxRunnerSandboxFactory({ executablePath }) : null);
  }

  status() {
    return this.#connection.control.status();
  }

  triggerControlBarAction(action, tabId = null, mode = null) {
    return this.#connection.control.triggerControlBarAction(action, tabId, mode);
  }

  async #revoke() {
    if (this.#revokeFlight) return this.#revokeFlight;
    this.#connection.revoking = true;
    this.#connection.investigation.close();
    this.#cases.close();
    this.#connection.analysis.close();
    for (const p of this.#connection.registry.pages.values()) {
      if (!p.closed) this.#connection.control.pause(p, 'permission-revocation');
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
      const p = this.#connection.registry.pages.get(result?.tabId ?? unchecked?.tabId);
      return p && result && typeof result === 'object' ? { ...result, sessionId: p.profile.id, sessionName: p.profile.name } : result;
    } catch (error) {
      tagNotDispatchedError(error, unchecked);
      throw error;
    }
  }

  async analyze(unchecked, caller, signal) {
    try {
      this.#connection.registry.assertCaller(caller, signal);
      const args = validateAnalysisArgs(unchecked);
      const owned = tabId => this.#connection.registry.owned(tabId, caller, signal);
      if (args.action === 'report') {
        if (args.op === 'publish') {
          return await this.#connection.analysis.publishCase(args, caller, signal, report => this.#cases.publication(report, owned, caller.sessionId));
        }
        return await this.#connection.analysis.export(args, caller, signal, owned,
          report => this.#connection.investigation.selection(report, owned, caller.sessionId));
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
      return this.#connection.investigation.read(args, owned, caller.sessionId);
    } catch (error) {
      if (error instanceof BrowserHostError) error.requestedInputDispatched = false;
      throw error;
    }
  }

  async #execute(args, caller, requestSignal) {
    this.#connection.registry.assertCaller(caller, requestSignal);
    const signal = requestSignal ? AbortSignal.any([caller.signal, requestSignal]) : caller.signal;
    const { action } = args;

    if (action === 'status') return this.status();
    if (action === 'revoke') return this.#revoke();

    if (action === 'list_profiles') return this.#connection.profiles.listProfiles(caller);

    if (action === 'create_session') return this.#connection.profiles.createSession(args, caller);
    if (action === 'list_sessions') return this.#connection.profiles.listSessions(caller);
    if (action === 'close_session') return this.#connection.profiles.closeSession(args, caller);

    if (action === 'list_tabs') return this.#connection.registry.listTabs(caller);

    if (action === 'open') return this.#connection.registry.openTab(args, caller, signal);

    if (action === 'run') {
      const initialTab = args.tabId ? this.#connection.registry.owned(args.tabId, caller, signal, true) : null;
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
          const t = this.#connection.registry.pages.get(id);
          return t && !t.closed && t.owner === caller.sessionId ? { paused: t.paused, mode: t.presentation.mode } : null;
        },
        finalView: async (id, viewSignal) => {
          const both = AbortSignal.any([signal, viewSignal]);
          const t = this.#connection.registry.owned(id, caller, both);
          if (t.dialog) return this.#connection.observation.dialogFirst(t, caller, 'observe').text;
          const res = await this.#connection.queue.run(t.id, async laneSignal => {
            this.#connection.registry.owned(t.id, caller, laneSignal);
            t.presentation.assertObservable();
            const liveUrl = t.driver.rootFrame()?.url || t.currentUrl;
            const fresh = t.model && t.modelFresh
              && t.modelFresh.generation === t.presentation.generation
              && t.modelFresh.url === liveUrl
              && (Date.now() - t.modelFresh.at) <= 100
              && t.connected && t.presentation.mode === 'automation';
            const model = fresh ? t.model : await this.#connection.observation.perceive(t, caller, laneSignal);
            return this.#connection.observation.present(t, model, caller, { action: 'run', disposition: 'executed', tabId: t.id }, { snapshot: 'diff' });
          }, both);
          return res.text;
        },
      });
    }

    if (devtoolsActions.has(action) && action !== 'inspect') return this.#connection.observation.devtoolsRead(args, caller, signal);

    if (action === 'requests') return this.#connection.registry.requests(args, caller, signal);
    if (action === 'respond') return this.#connection.registry.respond(args, caller, signal);
    if (action === 'handle_dialog') return this.#connection.registry.handleDialog(args, caller, signal);
    if (action === 'permissions') return this.#connection.profiles.listPermissions(args, caller, signal);
    if (action === 'downloads') return this.#connection.registry.listDownloads(args, caller, signal);
    if (action === 'handoff') return this.#connection.control.requestHandoff(args, caller, signal);
    if (action === 'hide' || action === 'show') return this.#connection.control.setVisibility(args, caller, signal);
    if (action === 'close_tab') return this.#connection.registry.closeTab(args, caller, signal);

    const p = this.#connection.registry.owned(args.tabId, caller, signal, false);
    if (p.dialog) return this.#connection.observation.dialogFirst(p, caller, action);
    return this.#connection.actions.run(p, args, caller, signal);
  }

  grantPermission(owner, origin, kind, targetProfile = null) {
    return this.#connection.profiles.grantPermission(owner, origin, kind, targetProfile);
  }

  endSession(callerSessionId) {
    return this.#connection.registry.endSession(callerSessionId);
  }

  async close() {
    if (this.#connection.closed) return;
    this.#connection.closed = true;
    const analysisClosed = this.#connection.analysis.close();
    const investigationClosed = this.#connection.investigation.close();
    this.#cases.close();
    this.nativeRequests.close();
    this.#connection.profiles.fenceProfiles();
    for (const p of this.#connection.registry.pages.values()) {
      if (!p.closed) { p.closedByAgent = true; this.#connection.registry.closePageRecord(p); }
    }
    await this.#connection.profiles.closeRuntimes(() => [
      analysisClosed, investigationClosed, Promise.resolve(this.createRunnerSandbox?.close?.()),
    ]);
  }
}
