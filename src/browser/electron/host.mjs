import path from 'node:path';
import { FenceQueue } from '../common/queue.mjs';
import { BrowserPermissions } from './permissions.mjs';
import { BrowserPolicy, ELECTRON_LIST_PROFILES } from '../../shared/policy.mjs';
import { BrowserRequests } from '../common/requests.mjs';
import { BrowserDialogs } from './dialogs.mjs';
import { RefRegistry } from '../perception/refs.mjs';
import { SignalQueue } from '../common/signals.mjs';
import { createRunnerSandbox } from './runner-sandbox.mjs';
import { BrowserHostError, devtoolsActions, fail, freshId, inputActions, validateArgs } from '../../shared/contract.mjs';
import { tagNotDispatchedError } from '../common/host-common.mjs';
import { ProfileSessions } from './profiles.mjs';
import { AutomationControl } from './control.mjs';
import { PageRegistry } from './pages.mjs';
import { PageActions } from './actions.mjs';
import { PageObservation } from './observation.mjs';
import { HostScripts } from './scripts.mjs';
import { HostAnalysis } from './analysis.mjs';
import { InspectionSchemas } from '../devtools/inspection-schemas.mjs';

export class BrowserHost {
  #connection = {
    host: this,
    queue: new FenceQueue(),
    closed: false,
    revoking: false,
    refs: new RefRegistry(),
    signals: new SignalQueue(),
    revoke: () => this.#revoke(),
  };
  #revokeFlight;

  constructor({ dataDir, dataRoot = null, channel = null, connectionId = null, consentHelperPath, toolbarPreloadPath, onRevokeConnection, policy = new BrowserPolicy(),
    automationMode = policy.automationMode ?? 'standard',
    automationModeSource = policy.explicitAutomationMode ? 'policy' : 'default',
    automationModePinned = undefined,
    automationPreferenceReason = null,
    placementHelperPath = process.env.WB_INPUT_HELPER ?? consentHelperPath,
    runnerPreloadPath, createRunnerSandbox: sandboxFactory = createRunnerSandbox }) {
    this.#connection.profiles = new ProfileSessions(this.#connection);
    this.#connection.registry = new PageRegistry(this.#connection);
    this.#connection.actions = new PageActions(this.#connection);
    this.#connection.observation = new PageObservation(this.#connection);
    this.#connection.scripts = new HostScripts(this.#connection);
    const absolute = value => typeof value === 'string' && path.isAbsolute(value);
    const nativeHelper = value => (process.platform === 'linux' && value === null) || absolute(value);
    if (![dataDir, toolbarPreloadPath].every(absolute) || ![consentHelperPath, placementHelperPath].every(nativeHelper)
      || (runnerPreloadPath !== undefined && !absolute(runnerPreloadPath))
      || typeof onRevokeConnection !== 'function') {
      throw new TypeError('Invalid browser host paths or missing connection revocation callback');
    }
    if (automationMode !== 'standard' && automationMode !== 'elevated') {
      throw new TypeError('automationMode must be standard or elevated');
    }
    this.dataDir = dataDir;
    this.dataRoot = typeof dataRoot === 'string' && path.isAbsolute(dataRoot) ? path.resolve(dataRoot) : null;
    this.#connection.inspectionSchemas = new InspectionSchemas(this.dataRoot);
    this.#connection.analysis = new HostAnalysis(this.#connection.registry, this.dataRoot, channel);
    this.placementHelperPath = placementHelperPath;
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
    return this.#connection.analysis.analyze(args, caller, signal);
  }

  async #execute(args, caller, requestSignal) {
    this.#connection.registry.assertCaller(caller, requestSignal);
    const signal = requestSignal ? AbortSignal.any([caller.signal, requestSignal]) : caller.signal;
    if (args.action === 'status') return this.status();
    if (args.action === 'revoke') return this.#revoke();
    if (args.action === 'list_profiles') {
      return { ...ELECTRON_LIST_PROFILES, profiles: [] };
    }
    if (args.action === 'create_session') return this.#connection.profiles.createSession(args, caller, signal);
    if (args.action === 'list_sessions') return this.#connection.profiles.listSessions(caller, signal);
    if (args.action === 'close_session') return this.#connection.profiles.closeSession(args, caller);
    if (args.action === 'list_tabs') return this.#connection.registry.listTabs(caller);
    if (args.action === 'run') return this.#connection.scripts.runScript(args, caller, signal);
    let p;
    if (args.action === 'open') {
      p = await this.#connection.registry.createPage(caller, signal, args.sessionId);
      try { this.#connection.registry.owned(p.id, caller, signal); }
      catch (error) { p.frame.destroy(); throw error; }
    } else p = this.#connection.registry.owned(args.tabId, caller, signal, inputActions.has(args.action), args.action === 'navigate',
      ['handle_dialog', 'respond'].includes(args.action));
    if (args.action === 'close_tab') return this.#connection.registry.closeTab(p, args);
    if (args.action === 'hide' || args.action === 'show') return this.#connection.control.setVisibility(p, args, signal);
    if (args.action === 'handoff') return this.#connection.control.requestHandoff(p, args);
    if (['observe', 'read', 'downloads', 'requests'].includes(args.action) || devtoolsActions.has(args.action)) {
      await p.ready;
      this.#connection.registry.owned(p.id, caller, signal);
      p.presentation.assertObservable();
    }
    if (args.action === 'permissions') return this.permissions.status(p);
    if (args.action === 'requests') return {
      tabId: p.id, pending: this.nativeRequests.list(p, caller?.requestOwner?.caller ?? caller), capabilities: this.status().capabilities,
    };
    if (args.action === 'respond') return this.#connection.registry.respond(p, args, caller, signal);
    if (args.action === 'downloads') return { items: structuredClone(p.downloads) };
    if (args.action === 'network' || args.action === 'performance' || (args.action === 'console' && args.expression === undefined)) {
      return this.#connection.observation.devtoolsRead(p, args, caller, signal);
    }
    if (args.action === 'handle_dialog') return this.#connection.registry.handleDialog(p, args, caller, signal);
    if (p.dialog) return this.#connection.observation.dialogFirst(p, caller, args.action);
    if (args.action === 'console') {
      if (p.paused) fail('AUTOMATION_PAUSED', `Automation paused: ${p.paused}; page-world reads wait until the person resumes`, { paused: p.paused });
      return this.#connection.observation.devtoolsRead(p, args, caller, signal);
    }
    return this.#connection.actions.run(p, args, caller, signal);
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
