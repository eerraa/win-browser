import { validateTraffic } from '../shared/fixture-traffic.mjs';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { RpcPeer } from '../shared/rpc.mjs';
import { prepareLocalEndpoint } from '../shared/local-endpoint.mjs';
import { bounded } from '../shared/async.mjs';
import { fail, validateArgs } from '../shared/contract.mjs';
import { handoffHttpEnabled, inspectionRegistration } from '../shared/inspection-policy.mjs';
import { analysisCapabilities, analysisHelp, assertAnalysisEngine, isReportRead, validateAnalysisArgs } from '../shared/analysis/contract.mjs';
import { openReport, readReport, reportRecord, verifyReport } from '../shared/analysis/case-report.mjs';
import { projectAnalysisRecord, projectLists } from '../shared/analysis/result-view.mjs';
import { automationMode, bridgeName, connectionPaths, engineMode, persistentProfilesEnabled, resolveCamoufox } from '../shared/paths.mjs';
import { BrowserPolicy, ELECTRON_LIST_PROFILES, camoufoxCapabilities, electronCapabilities } from '../shared/policy.mjs';
import { inspectProfiles } from '../shared/profile-lock.mjs';
import { loadUserPreferences, resolveAutomationMode, resolveWindowMode } from '../shared/preferences.mjs';
import {
  createRecoveryPermit, hasRecoveryPermit, lifecyclePaths, MAX_BROWSER_GENERATION,
  recentLifecycle, recordLifecycle, recoverableExit,
} from '../shared/lifecycle.mjs';

export const CONNECTION_CALLER = 'mcp-connection';

async function connect(pipe, hello) {
  await prepareLocalEndpoint(pipe);
  const socket = net.createConnection(pipe);
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const peer = new RpcPeer(socket);
  try { await peer.request('hello', hello, { timeoutMs: 2000 }); return peer; }
  catch (error) { peer.close(); throw error; }
}

function abortError(signal) {
  const reason = signal?.reason;
  const error = reason instanceof Error ? reason : new Error(typeof reason === 'string' && reason ? reason : 'Browser call cancelled');
  return Object.assign(error, { code: error.code ?? 'ABORTED', requestedInputDispatched: false });
}

function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

export async function createGateway(root, data, { analysis = false, fixture = null } = {}) {
  const policy = await BrowserPolicy.load(root);
  const engine = engineMode() ?? policy.engine;
  let channel = randomUUID();
  let connectionId = randomUUID();
  let paths = connectionPaths(data, channel);
  let lifecycle = lifecyclePaths(paths.directory);
  let key = randomBytes(32).toString('base64url');
  let browserGeneration = 0;
  const flag = engine === 'electron' ? '--browser-electron' : '--browser';

  let camoufoxMeta = engine === 'camoufox' ? resolveCamoufox(root) : null;
  const usePersistent = engine === 'camoufox' ? persistentProfilesEnabled() : false;
  const profilesRoot = path.join(data, 'profiles');
  const prefs = await loadUserPreferences(data);
  const resolvedMode = resolveAutomationMode({ envMode: automationMode(), policy, prefs });
  const windowSettings = resolveWindowMode(prefs);
  const policySnapshot = policy.toSnapshot();
  const recoveryEnabled = engine === 'camoufox';

  let child = null, exit = null, peer = null;
  let started = false, startFlight = null, startFailed = null;
  let terminated = null, closing = false, terminationReason = null;
  let completion = null, teardownConfirmed = false, revocationRequested = false;

  const helloBase = () => ({ channel, key, role: 'gateway' });
  const ended = () => Boolean(terminated || closing || terminationReason || startFailed);
  const connectionClosedError = () => Object.assign(
    new Error(recoveryEnabled
      ? 'Browser connection ended; check status for recovery availability'
      : 'Browser connection ended; reconnect the MCP server explicitly'),
    { code: 'CONNECTION_CLOSED', requestedInputDispatched: false },
  );
  const assertGeneration = expected => {
    if (ended() || browserGeneration !== expected) throw connectionClosedError();
  };
  const watch = (current, expected) => {
    current.on('event', (event, params) => {
      if (browserGeneration === expected && event === 'terminating') terminationReason = params?.reason;
    });
    current.once('closed', () => {
      if (browserGeneration === expected && !closing && !terminationReason) {
        recordLifecycle(lifecycle.journal, 'gateway', 'ipc-lost', { pid: child?.pid });
      }
    });
  };

  function recoveryCandidate() {
    return recoveryEnabled && browserGeneration < MAX_BROWSER_GENERATION && started && terminated
      && recoverableExit(terminated.code) && teardownConfirmed && !closing && !terminationReason && !revocationRequested;
  }

  async function recoveryAvailable() {
    if (!recoveryCandidate()) return false;
    const expected = browserGeneration;
    const permitted = await hasRecoveryPermit(lifecycle.permit, connectionId);
    return permitted && expected === browserGeneration && Boolean(recoveryCandidate());
  }

  async function startCompanion() {
    if (ended()) throw connectionClosedError();
    await mkdir(path.dirname(paths.directory), { recursive: true });
    await mkdir(paths.directory);
    if (closing) throw connectionClosedError();
    createRecoveryPermit(lifecycle, connectionId, recoveryEnabled);
    let startup = '', errors = '';
    const proc = spawn(path.join(root, 'bin', bridgeName), [flag], {
      cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, WB_HANDOFF_HTTP: handoffHttpEnabled ? '1' : '0', WB_INSPECTION: inspectionRegistration.enabled ? '1' : '0', WB_MASK_FIELDS: inspectionRegistration.fields.join(','), WB_CHANNEL: channel, WB_IPC_KEY: key, WB_LAZY_INIT: '1', WB_TRAFFIC_FIXTURE: fixture?.href ?? '', WB_ANALYSIS: analysis ? '1' : '0' },
    });
    child = proc;
    const journal = lifecycle.journal;
    recordLifecycle(journal, 'gateway', 'starting', { pid: proc.pid, recovering: browserGeneration > 0 });
    let stdoutTail = '', stderrBytes = 0;
    proc.stdout.on('data', bytes => {
      if (teardownConfirmed) return;
      stdoutTail = (stdoutTail + bytes.toString('utf8')).slice(-256);
      teardownConfirmed = /(?:^|\n)WB_TREE_EXITED\r?\n/.test(stdoutTail);
    });
    proc.stderr.on('data', bytes => { stderrBytes += bytes.length; });
    const procExit = new Promise(resolve => {
      proc.once('exit', (code, signal) => {
        terminated = { code, signal };
        resolve(terminated);
      });
    });
    exit = procExit;
    completion = new Promise(resolve => {
      proc.once('close', (code, signal) => {
        recordLifecycle(journal, 'gateway', 'exited', { pid: proc.pid, code, signal, teardownConfirmed, stderrBytes });
        resolve();
      });
    });
    let cleanupStartup = () => {};
    const ready = new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanupStartup();
        fn(value);
      };
      const onError = error => {
        recordLifecycle(journal, 'gateway', 'spawn-error', { pid: proc.pid });
        done(reject, error);
      };
      const onExit = (code, signal) => done(reject, new Error(`Browser companion startup exited (${code ?? signal})${errors ? `\n${errors}` : ''}`));
      const onStderr = bytes => {
        errors = (errors + bytes.toString('utf8')).slice(-16384);
      };
      const onStdout = bytes => {
        startup += bytes.toString('utf8');
        if (startup.includes(`WB_READY ${channel}\n`)) { done(resolve); return; }
        if (startup.length > 65536) { proc.kill(); done(reject, new Error('Invalid companion startup output')); }
      };
      cleanupStartup = () => {
        proc.removeListener('error', onError);
        proc.removeListener('exit', onExit);
        proc.stderr.removeListener('data', onStderr);
        proc.stdout.removeListener('data', onStdout);
        startup = '';
        errors = '';
        proc.stdout.resume();
        proc.stderr.resume();
      };
      proc.once('error', onError);
      proc.once('exit', onExit);
      proc.stderr.on('data', onStderr);
      proc.stdout.on('data', onStdout);
    });
    try {
      await bounded(ready, 20000, 'Browser companion startup', undefined, () => { cleanupStartup(); proc.kill(); });
      if (closing) throw new Error('Browser connection closed during startup');
      peer = await connect(paths.pipe, { ...helloBase(), snapshot: { connectionId, policy: policySnapshot, prefs, browserGeneration } });
      watch(peer, browserGeneration);
      if (closing) throw new Error('Browser connection closed during startup');
      started = true;
      recordLifecycle(journal, 'gateway', 'ready', { pid: proc.pid });
    } catch (error) {
      peer?.close();
      peer = null;
      if (!terminated) proc.kill();
      await bounded(procExit, 4000, 'Failed companion cleanup').catch(() => {});
      throw Object.assign(error, { requestedInputDispatched: false });
    }
  }

  async function ensureStarted(signal) {
    if (signal?.aborted) throw abortError(signal);
    if (ended()) throw connectionClosedError();
    if (started) return;
    if (!startFlight) {
      startFlight = startCompanion().catch(error => {
        startFailed = error;
        throw error;
      });
      startFlight.catch(() => {});
    }
    await awaitWithSignal(startFlight, signal);
    if (signal?.aborted) throw abortError(signal);
    if (ended()) throw connectionClosedError();
  }

  const livePeer = async expected => {
    assertGeneration(expected);
    if (!peer || peer.closed) {
      const reconnected = await connect(paths.pipe, helloBase());
      try { assertGeneration(expected); }
      catch (error) { reconnected.close(); throw error; }
      peer = reconnected;
      watch(peer, expected);
    }
    return peer;
  };

  return {
    get channel() { return channel; },
    engine,
    async recover(expectedId, signal) {
      if (!recoveryEnabled) fail('RECOVERY_UNAVAILABLE', 'Crash recovery is available on Camoufox registrations', { requestedInputDispatched: false });
      if (expectedId !== connectionId) fail('STALE_CONNECTION', 'Read status for the current connectionId', { requestedInputDispatched: false });
      if (terminated && completion) await bounded(completion, 2000, 'Companion exit diagnostics').catch(() => {});
      const available = await recoveryAvailable();
      if (signal?.aborted) throw abortError(signal);
      if (expectedId !== connectionId) fail('STALE_CONNECTION', 'Read status for the current connectionId', { requestedInputDispatched: false });
      if (!available || !recoveryCandidate()) {
        fail('RECOVERY_UNAVAILABLE', 'The companion is active or safe recovery could not be confirmed; use the host to reconnect an ended connection', { requestedInputDispatched: false });
      }
      peer?.close();
      browserGeneration++;
      channel = randomUUID();
      connectionId = randomUUID();
      key = randomBytes(32).toString('base64url');
      paths = connectionPaths(data, channel);
      lifecycle = lifecyclePaths(paths.directory);
      child = exit = peer = startFlight = startFailed = terminated = completion = null;
      started = teardownConfirmed = false;
      return { disposition: 'executed', state: 'recovered', channel, connectionId, companionState: 'not-started', replaySafe: false };
    },
    async traffic(unchecked, signal) {
      const expected = browserGeneration;
      if (!fixture || engine !== 'camoufox') fail('UNSUPPORTED_ON_ENGINE', 'Traffic requires an enabled Camoufox registration', { requestedInputDispatched: false });
      const args = validateTraffic(unchecked);
      signal?.throwIfAborted();
      if (ended()) throw connectionClosedError();
      if (!started) fail('CLOSED_TAB', 'Open the fixture in a temporary session first', { requestedInputDispatched: false });
      const current = await livePeer(expected);
      assertGeneration(expected);
      return current.request('call', { tool: 'traffic', args: { ...args, _channel: channel } }, { signal, timeoutMs: 15000 });
    },
    async analyze(unchecked, signal) {
      const expected = browserGeneration;
      if (!analysis) fail('INVALID_ARGUMENT', 'Unknown browser tool', { requestedInputDispatched: false });
      if (unchecked && Object.hasOwn(unchecked, '_lease')) {
        fail('INVALID_ARGUMENT', 'This server does not accept _lease; send the call without _lease',
          { requestedInputDispatched: false });
      }
      const { _channel, ...body } = unchecked ?? {};
      const args = validateAnalysisArgs(unchecked && typeof unchecked === 'object' && !Array.isArray(unchecked) ? body : unchecked, engine);
      if (signal?.aborted) throw abortError(signal);
      if (args.action === 'status') {
        return { engine, companionState: ended() ? 'ended' : started ? 'running' : startFlight ? 'starting' : 'not-started',
          capabilities: analysisCapabilities(engine),
          clock: { now: new Date().toISOString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            utcOffsetMinutes: -new Date().getTimezoneOffset() } };
      }
      if (ended()) throw connectionClosedError();
      if (args.action === 'help') return analysisHelp(engine);
      if (isReportRead(args)) {
        const report = await readReport(data, channel, args.reportId);
        if (!report) {
          fail('REPORT_UNAVAILABLE', 'Unknown report. Read reports of this connection or copy the report folder to WB_DATA_DIR/analysis-library',
            { requestedInputDispatched: false });
        }
        if (report.location === 'library' && inspectionRegistration.fields.length && args.op !== 'verify') {
          fail('REPORT_UNAVAILABLE', 'Imported reports have an unknown capture masking policy');
        }
        if (args.action === 'get') return { reportId: args.reportId, ...projectAnalysisRecord(reportRecord(report.files, args.id), args) };
        if (args.op === 'verify') return verifyReport(report.files, report.location);
        const { findings, evidence, derived, snapshots, ...metadata } = openReport(report.files, report.location);
        return projectLists(metadata, { findings, evidence, derived, snapshots }, args);
      }
      assertAnalysisEngine(engine, args);
      if (!started) {
        if (args.action === 'case' && args.op === 'open') await ensureStarted(signal);
        else if (args.caseId) fail('CASE_UNAVAILABLE', 'Unknown or closed case', { requestedInputDispatched: false });
        else if (!args.tabId) fail('SNAPSHOT_UNAVAILABLE', 'Unknown or expired investigation snapshot', { requestedInputDispatched: false });
        else fail('CLOSED_TAB', 'Unknown or closed tab', { requestedInputDispatched: false });
      }
      const current = await livePeer(expected);
      assertGeneration(expected);
      if (signal?.aborted) throw abortError(signal);
      return current.request('call', { tool: 'analyze', args: { ...args, _channel: channel } }, { signal, timeoutMs: 35000 });
    },
    async status() {
      const expected = browserGeneration;
      if (terminated || terminationReason || startFailed) {
        if (terminated && completion) await bounded(completion, 2000, 'Companion exit diagnostics').catch(() => {});
        const [available, lifecycleEvents] = await Promise.all([recoveryAvailable(), recentLifecycle(lifecycle.journal)]);
        if (expected !== browserGeneration) return this.status();
        return {
          ...windowSettings,
          channel,
          engine,
          connectionId,
          state: 'connection-ended',
          companionState: 'ended',
          terminationReason: terminationReason ?? (startFailed ? 'startup-failed' : undefined),
          process: terminated,
          processRole: 'companion-launcher',
          recovery: { available, teardownConfirmed },
          lifecycle: lifecycleEvents,
        };
      }
      if (!started) {
        const companionState = startFlight ? 'starting' : 'not-started';
        const canElevate = resolvedMode.mode === 'standard' && !resolvedMode.pinned && Boolean(data);
        if (engine === 'camoufox') {
          if (!camoufoxMeta?.found) camoufoxMeta = resolveCamoufox(root);
          return {
            ...windowSettings,
            channel,
            state: 'connected',
            companionState,
            engine: 'camoufox',
            runtime: camoufoxMeta.found ? `Camoufox ${camoufoxMeta.version}` : `Camoufox (not installed; expected ${camoufoxMeta.expectedVersion})`,
            camoufox: camoufoxMeta.found
              ? {
                  installed: true,
                  version: camoufoxMeta.version,
                  source: camoufoxMeta.source,
                  pinMatch: camoufoxMeta.pinMatch,
                  ...(camoufoxMeta.legacy ? { legacy: true } : {}),
                }
              : {
                  installed: false,
                  expectedVersion: camoufoxMeta.expectedVersion,
                  setupCommand: camoufoxMeta.setupCommand,
                  reason: camoufoxMeta.reason,
                },
            connectionId,
            automationMode: resolvedMode.mode,
            profilePersistence: usePersistent ? 'persistent-pending' : 'ephemeral',
            tabCount: 0,
            pausedCount: 0,
            capabilities: camoufoxCapabilities({
              policy,
              automationMode: resolvedMode.mode,
              configuredAutomationMode: resolvedMode.mode,
              automationModeSource: resolvedMode.source,
              automationModePinned: resolvedMode.pinned,
              automationPreferenceReason: resolvedMode.preferenceReason,
              canElevate,
              persistentPreference: Boolean(data),
              enableRdp: true,
              rdpConnected: false,
              namedPersistentProfiles: usePersistent,
            }),
          };
        }
        return {
          ...windowSettings,
          channel,
          state: 'connected',
          companionState,
          engine: 'electron',
          connectionId,
          automationMode: resolvedMode.mode,
          tabCount: 0,
          pausedCount: 0,
          capabilities: electronCapabilities({
            policy,
            automationMode: resolvedMode.mode,
            configuredAutomationMode: resolvedMode.mode,
            automationModeSource: resolvedMode.source,
            automationModePinned: resolvedMode.pinned,
            automationPreferenceReason: resolvedMode.preferenceReason,
            canElevate,
            persistentPreference: Boolean(data),
          }),
        };
      }
      const current = await livePeer(expected);
      assertGeneration(expected);
      const status = await current.request('status', {});
      assertGeneration(expected);
      const lifecycleEvents = await recentLifecycle(lifecycle.journal);
      assertGeneration(expected);
      return { channel, companionState: 'running', ...status, ...windowSettings, lifecycle: lifecycleEvents };
    },
    async execute(args, signal) {
      const expected = browserGeneration;
      if (Object.hasOwn(args, '_lease')) {
        fail('INVALID_ARGUMENT', 'This server does not accept _lease; send the call without _lease',
          { requestedInputDispatched: false });
      }
      if (args.action === 'revoke') {
        const { _channel: _ignored, ...cleaned } = args;
        try { validateArgs(cleaned); }
        catch (error) { throw Object.assign(error, { requestedInputDispatched: false }); }
        if (signal?.aborted) throw abortError(signal);
        revocationRequested = true;
      }
      if (ended()) throw connectionClosedError();
      const coldProfiles = !started && args?.action === 'list_profiles';
      if (coldProfiles || Object.hasOwn(args, 'inspection')) {
        const { _channel: _ignored, ...cleaned } = args;
        try { validateArgs(cleaned); }
        catch (error) { throw Object.assign(error, { requestedInputDispatched: false }); }
      }
      if (coldProfiles) {
        if (engine === 'camoufox') {
          const profiles = await inspectProfiles(profilesRoot, { persistenceEnabled: usePersistent });
          return { supported: true, engine: 'camoufox', persistenceEnabled: usePersistent, profiles };
        }
        return { ...ELECTRON_LIST_PROFILES, profiles: [] };
      }
      if (!started) {
        if (engine === 'camoufox') {
          if (!camoufoxMeta?.found) camoufoxMeta = resolveCamoufox(root);
          if (!camoufoxMeta.found) {
            fail('CAMOUFOX_NOT_INSTALLED', camoufoxMeta.reason, { requestedInputDispatched: false });
          }
        }
        await ensureStarted(signal);
      }
      const current = await livePeer(expected);
      assertGeneration(expected);
      const call = { ...args, _channel: channel };
      if (signal?.aborted) throw abortError(signal);
      try {
        const result = await current.request('call', { args: call }, { signal, timeoutMs: 120000 });
        if (args.action === 'revoke' && result?.closesConnection) {
          const process = await bounded(exit, 8000, 'Companion teardown');
          return {
            disposition: 'connection-terminated', processTeardownConfirmed: process.code === 0,
            scope: 'all pages of this connection', physicalDeviceIo: 'NOT_MEASURED',
            reason: 'The owned companion job ended; live device handle/reconnect checks remain separate.',
          };
        }
        return result;
      } catch (error) {
        if (current.closed && error?.requestedInputDispatched !== false) {
          throw Object.assign(new Error('Companion IPC ended before the call result arrived'), { code: 'CONNECTION_LOST', replaySafe: false });
        }
        throw Object.assign(error, { replaySafe: false });
      }
    },
    async close() {
      if (closing) return;
      closing = true;
      if (!started && !startFlight && !child) return;
      if (startFlight) {
        if (child && !terminated && !started) child.kill();
        await startFlight.catch(() => {});
      }
      if (child && !terminated) {
        try {
          if (peer && !peer.closed) await peer.request('shutdown', {}, { timeoutMs: 2000 });
          else child.kill();
        } catch {
          if (!terminated) child.kill();
        }
        if (exit) {
          try { await bounded(exit, 8000, 'Owned companion shutdown', undefined, () => child.kill()); }
          catch { child.kill(); }
        }
      }
      peer?.close();
    },
  };
}
