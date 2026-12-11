import path from 'node:path';
import { FenceQueue } from '../common/queue.mjs';
import { BrowserPolicy } from '../../shared/policy.mjs';
import { BrowserRequests } from '../common/requests.mjs';
import { RefRegistry } from '../perception/refs.mjs';
import { SignalQueue } from '../common/signals.mjs';
import { devtoolsActions, freshId, validateArgs } from '../../shared/contract.mjs';
import { browserHandleSequence } from '../../shared/lifecycle.mjs';
import { slugFromDirName } from '../../shared/profile-lock.mjs';
import { tagNotDispatchedError } from '../common/host-common.mjs';
import { createCamoufoxRunnerSandboxFactory } from './runner-sandbox.mjs';
import { DEFAULT_IDLE_PROFILE_TIMEOUT_MS, ProfileSessions } from './profiles.mjs';
import { AutomationControl } from './control.mjs';
import { PageRegistry } from './pages.mjs';
import { PageActions } from './actions.mjs';
import { PageObservation } from './observation.mjs';
import { HostScripts } from './scripts.mjs';
import { fixtureEndpoint } from '../../shared/fixture-traffic.mjs';
import { FixtureTraffic } from './fixture-traffic.mjs';
import { HostAnalysis } from './analysis.mjs';
import { InspectionSchemas } from '../devtools/inspection-schemas.mjs';

export class CamoufoxHost {
  #connection = {
    host: this,
    queue: new FenceQueue(),
    closed: false,
    revoking: false,
    signals: new SignalQueue(),
    revoke: () => this.#revoke(),
  };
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
    trafficEndpoint = fixtureEndpoint(),
    headless = false, enableRdp = true, locale = 'ko-KR',
    idleProfileTimeoutMs = undefined, placementHelperPath = null,
    createProcess = null, createRdp = null, createRunnerSandbox = null,
    onBrowserLifecycle = undefined, fenceCrashRecovery = () => {}, browserGeneration = 0,
  }) {
    this.#connection.newHandleSequence = () => browserHandleSequence(browserGeneration);
    this.#connection.refs = new RefRegistry({ nextNumber: this.#connection.newHandleSequence() });
    this.#connection.profiles = new ProfileSessions(this.#connection);
    this.#connection.registry = new PageRegistry(this.#connection);
    this.#connection.traffic = new FixtureTraffic(this.#connection.registry, trafficEndpoint);
    this.#connection.actions = new PageActions(this.#connection);
    this.#connection.observation = new PageObservation(this.#connection);
    this.#connection.scripts = new HostScripts(this.#connection);
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || typeof onRevokeConnection !== 'function') {
      throw new TypeError('Absolute dataDir and onRevokeConnection are required');
    }
    if (automationMode !== 'standard' && automationMode !== 'elevated') {
      throw new TypeError('automationMode must be standard or elevated');
    }
    this.dataDir = path.resolve(dataDir);
    this.dataRoot = typeof dataRoot === 'string' && path.isAbsolute(dataRoot) ? path.resolve(dataRoot) : null;
    this.#connection.inspectionSchemas = new InspectionSchemas(this.dataRoot);
    this.#connection.analysis = new HostAnalysis(this.#connection.registry, this.dataRoot, channel);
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
    this.placementHelperPath = placementHelperPath;
    this.enableRdp = enableRdp;
    this.locale = locale;
    const envIdle = process.env.WB_PROFILE_IDLE_MS !== undefined ? Number(process.env.WB_PROFILE_IDLE_MS) : NaN;
    const configuredIdle = idleProfileTimeoutMs !== undefined ? Number(idleProfileTimeoutMs)
      : Number.isFinite(envIdle) && envIdle >= 0 ? envIdle : DEFAULT_IDLE_PROFILE_TIMEOUT_MS;
    this.idleProfileTimeoutMs = Number.isFinite(configuredIdle) && configuredIdle >= 0 ? configuredIdle : DEFAULT_IDLE_PROFILE_TIMEOUT_MS;
    this.connectionId = typeof connectionId === 'string' && connectionId ? connectionId : freshId();
    this.onRevokeConnection = onRevokeConnection;
    this.onBrowserLifecycle = onBrowserLifecycle;
    this.fenceCrashRecovery = fenceCrashRecovery;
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
    this.fenceCrashRecovery();
    this.#connection.revoking = true;
    this.#connection.analysis.revoke();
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

  async traffic(unchecked, caller, signal) {
    try { return await this.#connection.traffic.execute(unchecked, caller, signal); } catch (error) {
      if (error?.code && !['TRAFFIC_UNCERTAIN', 'TRAFFIC_CLEANUP_UNCONFIRMED'].includes(error.code)) {
        error.requestedInputDispatched = false;
      }
      throw error;
    }
  }

  analyze(unchecked, caller, signal) {
    return this.#connection.analysis.analyze(unchecked, caller, signal);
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

    if (action === 'run') return this.#connection.traffic.runScript(() => this.#connection.scripts.runScript(args, caller, signal));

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
    this.nativeRequests.close();
    this.#connection.profiles.fenceProfiles();
    for (const p of this.#connection.registry.pages.values()) {
      if (!p.closed) { p.closedByAgent = true; this.#connection.registry.closePageRecord(p); }
    }
    await this.#connection.profiles.closeRuntimes(() => [
      ...analysisClosed, Promise.resolve(this.createRunnerSandbox?.close?.()),
    ]);
  }
}
