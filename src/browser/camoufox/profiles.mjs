import { inspectionRegistration } from '../../shared/inspection-policy.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { bounded } from '../../shared/async.mjs';
import { PrivacyWindows } from '../devtools/privacy.mjs';
import { fail } from '../../shared/contract.mjs';
import { acquireProfileLock, inspectProfiles, releaseProfileLock } from '../../shared/profile-lock.mjs';
import { hash, MAX_TEMPORARY_SESSIONS } from '../common/host-common.mjs';
import { CamoufoxProcess } from './juggler.mjs';
import { enableBackgroundWindows } from './window-placement.mjs';
import { FirefoxRdpClient } from './rdp.mjs';
import { ChromeToolbarClient } from './presentation.mjs';

export const MAX_PERSISTENT_PROFILES = 8;
export const DEFAULT_IDLE_PROFILE_TIMEOUT_MS = 120000;

function mapPermissionKind(kind) {
  return kind === 'notifications' ? 'notifications' : kind === 'geolocation' ? 'geolocation' : null;
}

export class ProfileSessions {
  #profiles = new Map();
  #sessions = new Map();
  runtimes = new Map();
  #runtimeStartFlights = new Map();
  #slugCoords = new Map();
  #profileBindFlights = new Map();
  #nextSession;
  #permissionGrants = new Map();
  #blockedRuntimes = new Set();
  defaultProfilePersistence = 'ephemeral';
  #defaultReleaseFlight = Promise.resolve();

  constructor(connection) {
    this.#nextSession = connection.newHandleSequence();
    this.connection = connection;
    this.host = connection.host;
  }

  #activePersistentCount() {
    const def = this.runtimes.get('default');
    const defCount = def && !def.closed && def.persistence === 'persistent' ? 1 : 0;
    return defCount + this.#slugCoords.size;
  }

  #enqueueCoord(coord, fn) {
    const next = coord.transition.then(fn, fn);
    coord.transition = next.then(() => {}, () => {});
    return next;
  }

  #cancelProfileIdle(coord) {
    if (coord?.idleTimer) {
      clearTimeout(coord.idleTimer);
      coord.idleTimer = null;
    }
  }

  #isProfileIdle(profile) {
    if (!profile || this.connection.closed || this.connection.revoking) return false;
    if (profile.isDefault || profile.persistence !== 'persistent' || profile.state !== 'open') return false;
    const coord = profile.coord;
    if (!coord || coord.closing || coord.activeOps > 0) return false;
    const rt = profile.runtime;
    if (!rt || rt.closed) return false;
    if ([...this.connection.registry.pages.values()].some(p => !p.closed && p.profile === profile)) return false;
    if (rt.attachWaiters.size > 0 || rt.bufferedAttaches.size > 0) return false;
    if ([...rt.downloadsByUuid.values()].some(d => d.item?.state === 'progressing')) return false;
    return true;
  }

  scheduleProfileIdle(profile) {
    if (!profile?.coord || !(this.host.idleProfileTimeoutMs > 0)) return;
    const coord = profile.coord;
    this.#cancelProfileIdle(coord);
    if (!this.#isProfileIdle(profile)) return;
    const expectedGen = coord.runtimeGen;
    coord.idleTimer = setTimeout(() => {
      coord.idleTimer = null;
      this.#retireIdleProfile(profile, expectedGen).catch(() => {});
    }, this.host.idleProfileTimeoutMs);
    coord.idleTimer.unref?.();
  }

  async #retireIdleProfile(profile, expectedGen) {
    const coord = profile?.coord;
    if (!coord || this.connection.closed || this.connection.revoking) return false;
    return this.#enqueueCoord(coord, async () => {
      if (coord.runtimeGen !== expectedGen || !this.#isProfileIdle(profile)) return false;
      coord.runtimeGen++;
      const rt = profile.runtime;
      const disposed = await this.#disposeRuntime(rt, { keepLock: true });
      if (!disposed.clean) {
        return false;
      }
      profile.runtime = null;
      coord.runtime = null;
      profile.runtimeState = 'dormant';
      return true;
    });
  }

  async #replayPermissionGrants(profile, runtime) {
    const grantPrefix = `${profile.owner}\0${profile.id}\0`;
    for (const [k, state] of this.#permissionGrants) {
      if (state !== 'allow' || !k.startsWith(grantPrefix)) continue;
      const rest = k.slice(grantPrefix.length);
      const sep = rest.lastIndexOf('\0');
      if (sep < 0) continue;
      const origin = rest.slice(0, sep);
      const kind = rest.slice(sep + 1);
      const mapped = mapPermissionKind(kind);
      if (!mapped || !this.host.policy.permits(kind)) continue;
      await runtime.proc.send('Browser.grantPermissions', { origin, permissions: [mapped] }).catch(() => {});
    }
  }

  async withProfileRuntime(profile, fn) {
    const coord = profile?.coord;
    this.#assertRuntimeRecoverable(coord ? `profile:${coord.slug}` : 'default');
    if (!coord) {
      const cur = profile?.runtime;
      if (cur && !cur.closed && cur.proc && !cur.proc.closed) {
        return fn(cur);
      }
      if (profile?.isDefault && profile.state === 'open' && !this.connection.closed && !this.connection.revoking) {
        const liveOnProfile = [...this.connection.registry.pages.values()].filter(p => !p.closed && p.profile === profile);
        if (liveOnProfile.length === 0) {
          const freshRt = await this.#ensureDefaultRuntime();
          const dlRes = await freshRt.proc.send('Browser.setDownloadOptions', {
            downloadOptions: { behavior: 'saveToDisk', downloadsDir: profile.downloadDir },
          }).catch(err => ({ error: err?.message ?? String(err) }));
          profile.downloadSetupError = dlRes?.error ?? null;
          profile.runtime = freshRt;
          profile.persistence = freshRt.persistence;
          profile.profileSlug = freshRt.profileSlug;
          profile.runtimeState = 'running';
          await this.#replayPermissionGrants(profile, freshRt);
          return fn(freshRt);
        }
      }
      return fn(profile.runtime);
    }
    if (this.connection.closed || this.connection.revoking) fail('CONNECTION_CLOSED', 'Browser connection is closed or terminating revocation');
    if (profile.state !== 'open' || coord.closing) fail('CLOSED_SESSION', `Browser session ${profile.id} is ${profile.state}`);
    coord.activeOps++;
    this.#cancelProfileIdle(coord);
    try {
      const rt = await this.#enqueueCoord(coord, async () => {
        if (this.connection.closed || this.connection.revoking) fail('CONNECTION_CLOSED', 'Browser connection is closed or terminating revocation');
        if (profile.state !== 'open' || coord.closing) fail('CLOSED_SESSION', `Browser session ${profile.id} is ${profile.state}`);
        if (profile.runtime && !profile.runtime.closed && profile.runtime.proc && !profile.runtime.proc.closed) {
          return profile.runtime;
        }
        if (!coord.lockHandle) fail('CLOSED_SESSION', `Persistent profile "${profile.profileSlug}" lock is no longer held`);
        const woken = await this.#startRuntime({
          key: `profile:${profile.profileSlug}`,
          profileSlug: profile.profileSlug,
          strictPersistent: true,
          existingLockHandle: coord.lockHandle,
        });
        const dlRes = await woken.proc.send('Browser.setDownloadOptions', {
          downloadOptions: { behavior: 'saveToDisk', downloadsDir: profile.downloadDir },
        }).catch(err => ({ error: err?.message ?? String(err) }));
        profile.downloadSetupError = dlRes?.error ?? null;
        profile.runtime = woken;
        coord.runtime = woken;
        profile.runtimeState = 'running';
        coord.runtimeGen++;
        await this.#replayPermissionGrants(profile, woken);
        return woken;
      });
      return await fn(rt);
    } finally {
      coord.activeOps--;
      this.scheduleProfileIdle(profile);
    }
  }

  async #startRuntime({ key, profileSlug = null, strictPersistent = false, existingLockHandle = null }) {
    if (this.connection.closed || this.connection.revoking) fail('CONNECTION_CLOSED', 'Browser connection is closed or terminating revocation');
    if (key === 'default') await this.#defaultReleaseFlight;
    if (this.connection.closed || this.connection.revoking) fail('CONNECTION_CLOSED', 'Browser connection is closed or terminating revocation');
    this.#assertRuntimeRecoverable(key);
    const connProfilesRoot = path.join(this.host.dataDir, 'profiles');
    await mkdir(connProfilesRoot, { recursive: true });

    let lockHandle = null;
    let ownsLockOnFailure = true;
    let profileDir = null;
    let persistence = 'ephemeral';
    let boundSlug = null;

    if (existingLockHandle) {
      lockHandle = existingLockHandle;
      ownsLockOnFailure = false;
      profileDir = existingLockHandle.profileDir;
      persistence = 'persistent';
      boundSlug = profileSlug ?? existingLockHandle.slug;
    } else if (strictPersistent) {
      if (!this.host.persistentProfilesEnabled || !this.host.profilesRoot) {
        fail('PERSISTENT_PROFILES_DISABLED', 'Persistent profiles are disabled for this connection');
      }
      const acquired = await acquireProfileLock(this.host.profilesRoot, profileSlug, { connectionId: this.host.connectionId });
      if (!acquired.ok) {
        if (acquired.reason === 'busy') {
          fail('PROFILE_IN_USE', `Persistent profile "${profileSlug}" is currently held by another live browser process`);
        }
        fail('PROFILE_IO_ERROR', `Unable to acquire persistent profile "${profileSlug}": ${acquired.error?.message ?? 'I/O error'}`);
      }
      lockHandle = acquired;
      profileDir = acquired.profileDir;
      persistence = 'persistent';
      boundSlug = profileSlug;
      if (key === 'default') this.defaultProfilePersistence = 'persistent';
    } else if (this.host.persistentProfilesEnabled && this.host.profilesRoot) {
      const acquired = await acquireProfileLock(this.host.profilesRoot, this.host.defaultProfileSlug, { connectionId: this.host.connectionId });
      if (acquired.ok) {
        lockHandle = acquired;
        profileDir = acquired.profileDir;
        persistence = 'persistent';
        boundSlug = this.host.defaultProfileSlug;
        this.defaultProfilePersistence = 'persistent';
        await writeFile(path.join(connProfilesRoot, 'camoufox.persistent.json'),
          JSON.stringify({ profileDir, profile: boundSlug, persistent: true }), 'utf8').catch(() => {});
      } else if (acquired.reason === 'busy') {
        profileDir = path.join(connProfilesRoot, 'camoufox');
        await mkdir(profileDir, { recursive: true });
        persistence = 'ephemeral-busy';
        boundSlug = null;
        this.defaultProfilePersistence = 'ephemeral-busy';
      } else {
        fail('PROFILE_IO_ERROR', `Unable to acquire persistent default profile: ${acquired.error?.message ?? 'I/O error'}`);
      }
    } else {
      profileDir = path.join(connProfilesRoot, 'camoufox');
      await mkdir(profileDir, { recursive: true });
      persistence = 'ephemeral';
      boundSlug = null;
      this.defaultProfilePersistence = 'ephemeral';
    }

    const runtime = {
      key,
      profileSlug: boundSlug,
      profileDir,
      persistence,
      lockHandle,
      proc: null,
      rdp: null,
      toolbar: null,
      bySessionId: new Map(),
      byTargetId: new Map(),
      byBrowserContext: new Map(),
      earlyMessages: new Map(),
      downloadsByUuid: new Map(),
      attachWaiters: new Map(),
      bufferedAttaches: new Map(),
      activeTabId: null,
      closed: false,
      closeFlight: null,
    };

    try {
      const proc = this.host.createProcess
        ? await this.host.createProcess({
          profileDir, profileSlug: boundSlug, enableRdp: this.host.enableRdp, headless: this.host.headless, locale: this.host.locale,
        })
        : new CamoufoxProcess({
          executablePath: this.host.executablePath, profileDir, headless: this.host.headless,
          enableRdp: this.host.enableRdp, locale: this.host.locale, onLifecycle: this.host.onBrowserLifecycle,
        });
      runtime.proc = proc;
      proc.on('message', (method, params, sessionId) => this.connection.registry.onJugglerMessage(runtime, method, params, sessionId));
      proc.on('close', () => this.#runtimeDisconnected(runtime));
      await proc.start();
      if (this.connection.closed || this.connection.revoking) {
        const res = await proc.close().catch(() => ({ exited: false }));
        if (ownsLockOnFailure && res?.exited !== false) await releaseProfileLock(lockHandle);
        fail('CONNECTION_CLOSED', 'Browser connection closed during startup');
      }
      if (this.host.enableRdp && proc.rdpPort) {
        runtime.rdp = this.host.createRdp ? this.host.createRdp(proc.rdpPort) : new FirefoxRdpClient(proc.rdpPort);
        if (!this.host.headless && process.platform === 'win32') await enableBackgroundWindows(runtime.rdp, proc.launchNonce);
      }
      if (runtime.closed || proc.closed) fail('ENGINE_EXITED', 'Camoufox disconnected during startup');
      runtime.toolbar = new ChromeToolbarClient({
        getRdp: () => runtime.rdp,
        getExpectedNonce: () => runtime.proc?.launchNonce ?? '',
        headless: this.host.headless || !this.host.enableRdp,
        locale: this.host.locale,
        onAction: (action, tabId, mode) => this.connection.control.onControlBarAction(action, tabId, mode, runtime),
      });
      this.runtimes.set(key, runtime);
      return runtime;
    } catch (error) {
      runtime.closed = true;
      runtime.toolbar?.close();
      runtime.rdp?.close();
      const res = await runtime.proc?.close?.().catch(() => ({ exited: false }));
      if (ownsLockOnFailure && res?.exited !== false) await releaseProfileLock(lockHandle);
      throw error;
    }
  }

  #assertRuntimeRecoverable(key) {
    if (this.#blockedRuntimes.has(key)) {
      fail('AUTOMATION_PAUSED', 'Browser runtime disconnected under protected control or could not be cleaned up; reconnect through the host');
    }
  }

  #runtimeDisconnected(runtime) {
    if (runtime.closed || this.runtimes.get(runtime.key) !== runtime) return;
    runtime.closed = true;
    const pages = [...this.connection.registry.pages.values()].filter(p => !p.closed && p.runtime === runtime);
    if (runtime.lostProtectedPage || pages.some(p => p.paused || p.dialog || p.presentation.mode !== 'automation')) {
      this.#blockedRuntimes.add(runtime.key);
    }
    for (const p of pages) this.connection.registry.closePageRecord(p);
    for (const { item } of runtime.downloadsByUuid.values()) {
      if (item.state === 'progressing') item.state = 'interrupted';
    }
    runtime.downloadsByUuid.clear();
    for (const profile of this.#sessions.values()) {
      if (profile.runtime !== runtime) continue;
      profile.activeDownloads.clear();
      if (profile.temporary && profile.state === 'open') profile.state = 'closed';
    }
    const coord = runtime.profileSlug && this.#slugCoords.get(runtime.profileSlug);
    const retire = async () => {
      const result = await this.#disposeRuntime(runtime, { keepLock: Boolean(coord) });
      if (!result.clean) this.#blockedRuntimes.add(runtime.key);
      if (coord && coord.runtime === runtime && result.clean) {
        coord.runtime = null;
        coord.runtimeGen++;
        if (coord.profile?.state === 'open') {
          coord.profile.runtime = null;
          coord.profile.runtimeState = 'dormant';
        }
      }
    };
    if (coord) {
      this.#cancelProfileIdle(coord);
      this.#enqueueCoord(coord, retire);
    } else {
      this.#defaultReleaseFlight = this.#defaultReleaseFlight.then(retire);
      this.#defaultReleaseFlight.catch(() => {});
    }
  }

  async #ensureRuntime(key, opts = {}) {
    if (this.connection.closed || this.connection.revoking) fail('CONNECTION_CLOSED', 'Browser connection is closed or terminating revocation');
    const existing = this.runtimes.get(key);
    if (existing && !existing.closed && existing.proc && !existing.proc.closed) return existing;
    if (this.#runtimeStartFlights.has(key)) return this.#runtimeStartFlights.get(key);
    const flight = this.#startRuntime({ key, ...opts }).finally(() => {
      if (this.#runtimeStartFlights.get(key) === flight) this.#runtimeStartFlights.delete(key);
    });
    this.#runtimeStartFlights.set(key, flight);
    return flight;
  }

  async #ensureDefaultRuntime({ strictPersistent = false } = {}) {
    const existing = this.runtimes.get('default');
    if (existing && !existing.closed && existing.proc && !existing.proc.closed) {
      if (strictPersistent && existing.persistence !== 'persistent') {
        fail('PROFILE_IN_USE', `Persistent profile "${this.host.defaultProfileSlug}" is currently held by another live browser process`);
      }
      return existing;
    }
    return this.#ensureRuntime('default', { profileSlug: this.host.defaultProfileSlug, strictPersistent });
  }

  async #disposeRuntime(runtime, { keepLock = false } = {}) {
    if (!runtime) return { clean: true, failures: [], exited: true };
    if (runtime.closeFlight) {
      const res = await runtime.closeFlight;
      if (!keepLock && runtime.lockHandle && res.exited) {
        const released = await releaseProfileLock(runtime.lockHandle);
        if (released) runtime.lockHandle = null;
        else return { clean: false, exited: res.exited, failures: [...res.failures, { stage: 'lock-release', reason: 'Profile lock token mismatch or unlink failed' }] };
      }
      return res;
    }
    runtime.closed = true;
    runtime.closeFlight = (async () => {
      const failures = [];
      let exited = true;
      try { runtime.toolbar?.close(); } catch (err) { failures.push({ stage: 'toolbar', reason: err.message }); }
      try { runtime.rdp?.close(); } catch (err) { failures.push({ stage: 'rdp', reason: err.message }); }
      if (runtime.proc) {
        try {
          const closeRes = await bounded(Promise.resolve(runtime.proc.close()), 8000, `Camoufox process close (${runtime.key})`);
          if (closeRes?.exited === false || (typeof runtime.proc.exited === 'boolean' && !runtime.proc.exited)) {
            exited = false;
            failures.push({ stage: 'process-exit', reason: 'Camoufox process exit was not confirmed; lock retained' });
          }
        } catch (err) {
          exited = false;
          failures.push({ stage: 'process-exit', reason: err.message });
        }
      }
      if (!keepLock && runtime.lockHandle && exited && failures.every(f => f.stage !== 'process-exit')) {
        const released = await releaseProfileLock(runtime.lockHandle);
        if (released) {
          runtime.lockHandle = null;
        } else {
          failures.push({ stage: 'lock-release', reason: 'Profile lock token mismatch or unlink failed' });
        }
      }
      if (exited && this.runtimes.get(runtime.key) === runtime) this.runtimes.delete(runtime.key);
      return { clean: failures.length === 0, failures, exited };
    })();
    return runtime.closeFlight;
  }

  assertSessionMutationAllowed(owner, targetProfile = null) {
    if (this.#blockedRuntimes.size) {
      fail('AUTOMATION_PAUSED', 'Cannot change browser sessions while recovery from a disconnected runtime is blocked');
    }
    const pages = targetProfile ? this.connection.registry.ownerPages(owner).filter(p => p.profile === targetProfile) : this.connection.registry.ownerPages(owner);
    const blocked = pages.find(p => p.paused || p.presentation.mode !== 'automation');
    if (blocked) {
      fail('AUTOMATION_PAUSED', `Cannot change browser sessions while ${blocked.id} is paused or under human control (${blocked.paused ?? blocked.presentation.mode})`);
    }
  }

  async #newProfile(owner, { name, temporary, runtime = null, profileSlug = null, isDefault = !temporary, coord = null }) {
    const rt = runtime ?? await this.#ensureDefaultRuntime();
    if (temporary) {
      const created = [...this.#sessions.values()].filter(s => s.owner === owner && s.temporary).length;
      if (created >= MAX_TEMPORARY_SESSIONS) fail('SESSION_LIMIT', `At most ${MAX_TEMPORARY_SESSIONS} temporary browser sessions may be created per caller`);
    }
    const id = `ctx${this.#nextSession()}`;
    const downloadDir = path.join(this.host.dataDir, 'downloads', hash(temporary ? `${owner}\0${id}` : profileSlug ? `${owner}\0profile:${profileSlug}` : owner));
    await mkdir(downloadDir, { recursive: true });

    const needIsolatedContext = temporary || (isDefault && this.#profiles.size > 0);
    let browserContextId = undefined;
    if (needIsolatedContext) {
      const created = await rt.proc.send('Browser.createBrowserContext', { removeOnDetach: true });
      browserContextId = created.browserContextId;
    }
    const dlRes = await rt.proc.send('Browser.setDownloadOptions', {
      ...(browserContextId ? { browserContextId } : {}),
      downloadOptions: { behavior: 'saveToDisk', downloadsDir: downloadDir },
    }).catch(err => ({ error: err?.message ?? String(err) }));
    const effectivePersistence = temporary || needIsolatedContext ? 'ephemeral' : rt.persistence;
    const effectiveSlug = temporary || needIsolatedContext ? null : (profileSlug ?? rt.profileSlug ?? null);
    const profile = {
      id,
      owner,
      name: name?.trim() || (temporary ? `Session ${id}` : effectiveSlug && !isDefault ? effectiveSlug : 'Default'),
      temporary,
      isDefault,
      profileSlug: effectiveSlug,
      persistence: effectivePersistence,
      runtime: rt,
      runtimeState: 'running',
      coord,
      state: 'open',
      browserContextId,
      downloadDir,
      downloadSetupError: dlRes?.error ?? null,
      activeDownloads: new Set(),
      closeFlight: null,
      devtoolsPrivacy: new PrivacyWindows(() => this.connection.registry.ownerPages(owner).filter(p => p.profile === profile)
        .every(p => p.presentation.mode === 'automation' && !(inspectionRegistration.enabled && p.paused))),
    };
    this.#sessions.set(id, profile);
    if (browserContextId) rt.byBrowserContext.set(browserContextId, profile);
    return profile;
  }

  async #defaultProfile(owner, { strictPersistent = false } = {}) {
    let profile = this.#profiles.get(owner);
    if (profile) {
      if (strictPersistent && profile.persistence !== 'persistent') {
        fail('PROFILE_IN_USE', `Persistent profile "${this.host.defaultProfileSlug}" is currently held by another live browser process`);
      }
      return profile;
    }
    const rt = await this.#ensureDefaultRuntime({ strictPersistent });
    profile = await this.#newProfile(owner, {
      name: 'Default',
      temporary: false,
      runtime: rt,
      profileSlug: rt.profileSlug,
      isDefault: true,
    });
    this.#profiles.set(owner, profile);
    return profile;
  }

  async #bindPersistentProfile(owner, slug, displayName) {
    if (!this.host.persistentProfilesEnabled || !this.host.profilesRoot) {
      fail('PERSISTENT_PROFILES_DISABLED', 'Named persistent profiles are disabled (remove WB_PERSISTENT_PROFILE=0)');
    }
    if (slug === this.host.defaultProfileSlug) {
      const existingOwn = [...this.#sessions.values()].find(
        s => s.owner === owner && s.state === 'open' && s.persistence === 'persistent' && s.profileSlug === slug,
      );
      if (existingOwn) return existingOwn;
      const existingOther = [...this.#sessions.values()].find(
        s => s.owner !== owner && s.state === 'open' && s.persistence === 'persistent' && s.profileSlug === slug,
      );
      if (existingOther) {
        fail('PROFILE_IN_USE', `Persistent profile "${slug}" is currently in use by another caller`);
      }
      const flightKey = `${owner}\0${slug}`;
      if (this.#profileBindFlights.has(flightKey)) return this.#profileBindFlights.get(flightKey);
      const flight = this.#defaultProfile(owner, { strictPersistent: true }).finally(() => {
        if (this.#profileBindFlights.get(flightKey) === flight) this.#profileBindFlights.delete(flightKey);
      });
      this.#profileBindFlights.set(flightKey, flight);
      return flight;
    }

    const existingCoord = this.#slugCoords.get(slug);
    if (existingCoord) {
      if (existingCoord.owner !== owner) {
        fail('PROFILE_IN_USE', `Persistent profile "${slug}" is currently in use by another caller`);
      }
      if (existingCoord.closing) {
        fail('PROFILE_IN_USE', `Persistent profile "${slug}" is currently closing; wait and retry`);
      }
      if (existingCoord.profile && existingCoord.profile.state === 'open') {
        return existingCoord.profile;
      }
      if (existingCoord.bindFlight) {
        return existingCoord.bindFlight;
      }
    }
    if (this.#activePersistentCount() >= MAX_PERSISTENT_PROFILES) {
      fail('PROFILE_LIMIT', `At most ${MAX_PERSISTENT_PROFILES} persistent profiles may be open simultaneously in one connection`);
    }

    const coord = {
      slug,
      owner,
      profile: null,
      lockHandle: null,
      runtime: null,
      runtimeGen: 0,
      activeOps: 0,
      idleTimer: null,
      closing: false,
      bindFlight: null,
      transition: Promise.resolve(),
    };
    this.#slugCoords.set(slug, coord);

    const flight = this.#enqueueCoord(coord, async () => {
      let rt = null;
      try {
        rt = await this.#startRuntime({ key: `profile:${slug}`, profileSlug: slug, strictPersistent: true });
        coord.lockHandle = rt.lockHandle;
        coord.runtime = rt;
        coord.runtimeGen++;
        const profile = await this.#newProfile(owner, {
          name: displayName?.trim() || slug,
          temporary: false,
          runtime: rt,
          profileSlug: slug,
          isDefault: false,
          coord,
        });
        coord.profile = profile;
        this.scheduleProfileIdle(profile);
        return profile;
      } catch (error) {
        if (rt) {
          const disposed = await this.#disposeRuntime(rt, { keepLock: false });
          if (disposed.clean) coord.lockHandle = null;
        } else if (coord.lockHandle) {
          await releaseProfileLock(coord.lockHandle);
          coord.lockHandle = null;
        }
        if (!coord.lockHandle && this.#slugCoords.get(slug) === coord) {
          this.#slugCoords.delete(slug);
        }
        throw error;
      } finally {
        if (coord.bindFlight === flight) coord.bindFlight = null;
      }
    });
    coord.bindFlight = flight;
    return flight;
  }

  async selectedSession(owner, sessionId) {
    if (!sessionId) return this.#defaultProfile(owner);
    const profile = this.#sessions.get(sessionId);
    if (!profile) fail('CLOSED_SESSION', `Unknown browser session ${sessionId}`);
    if (profile.owner !== owner) fail('FOREIGN_SESSION', `Browser session ${sessionId} belongs to another caller`);
    if (profile.state !== 'open') fail('CLOSED_SESSION', `Browser session ${sessionId} is ${profile.state}`);
    return profile;
  }

  #sessionInfo(profile) {
    const runtimeState = profile.state !== 'open'
      ? 'closed'
      : profile.runtime && !profile.runtime.closed ? 'running' : 'dormant';
    return {
      sessionId: profile.id,
      name: profile.name,
      profile: profile.profileSlug ?? null,
      persistent: profile.persistence === 'persistent',
      persistence: profile.persistence,
      runtimeState,
      temporary: profile.temporary,
      isolated: true,
      isDefault: profile.isDefault,
      state: profile.state,
      tabCount: [...this.connection.registry.pages.values()].filter(p => !p.closed && p.profile === profile).length,
    };
  }

  async #closeProfileSession(caller, profile) {
    if (profile.closeFlight) return profile.closeFlight;
    if (profile.state !== 'open') {
      return {
        disposition: 'executed',
        ...this.#sessionInfo(profile),
        ...(profile.persistence === 'persistent' ? { storagePreserved: true } : {}),
        closedTabIds: [],
        cleanupComplete: profile.state === 'closed',
      };
    }
    this.assertSessionMutationAllowed(caller.sessionId, profile);
    profile.state = 'closing';
    const coord = profile.coord;
    if (coord) {
      coord.closing = true;
      this.#cancelProfileIdle(coord);
    }
    const pages = this.connection.registry.ownerPages(caller.sessionId).filter(q => q.profile === profile);
    const closedTabIds = pages.map(q => q.id);

    const runClose = async () => {
      const failures = [];
      const rt = profile.runtime;
      for (const p of pages) {
        p.closedByAgent = true;
        if (rt?.proc && !rt.proc.closed) {
          try { await rt.proc.send('Page.close', {}, p.sessionId, { timeoutMs: 5000 }); }
          catch (err) { failures.push({ stage: `tab ${p.id}`, reason: err.message }); }
        }
        this.connection.registry.closePageRecord(p);
      }
      if (rt?.proc && !rt.proc.closed) {
        for (const dl of profile.activeDownloads) {
          if (dl.state === 'progressing') {
            await rt.proc.send('Browser.cancelDownload', { uuid: dl.id }, undefined, { timeoutMs: 3000 }).catch(() => {});
          }
        }
      }
      if (profile.temporary) {
        if (profile.browserContextId && rt?.proc && !rt.proc.closed) {
          try {
            await rt.proc.send('Browser.removeBrowserContext', { browserContextId: profile.browserContextId }, undefined, { timeoutMs: 5000 });
          } catch (err) {
            failures.push({ stage: 'removeBrowserContext', reason: err.message });
          }
          rt.byBrowserContext.delete(profile.browserContextId);
        }
      } else {
        if (rt) {
          const disposed = await this.#disposeRuntime(rt, { keepLock: false });
          failures.push(...disposed.failures);
          if (coord && disposed.clean) coord.lockHandle = null;
        } else if (coord?.lockHandle) {
          const released = await releaseProfileLock(coord.lockHandle);
          if (released) coord.lockHandle = null;
          else failures.push({ stage: 'lock-release', reason: 'Profile lock token mismatch or unlink failed' });
        }
        profile.runtime = null;
        if (coord) {
          if (!coord.lockHandle) coord.runtime = null;
          if (!coord.lockHandle && this.#slugCoords.get(coord.slug) === coord) {
            this.#slugCoords.delete(coord.slug);
          }
        }
      }
      profile.runtimeState = 'closed';
      profile.state = failures.length ? 'cleanup-failed' : 'closed';
      return {
        disposition: failures.length ? 'failed' : 'executed',
        ...this.#sessionInfo(profile),
        ...(!profile.temporary ? { storagePreserved: true } : {}),
        closedTabIds,
        cleanupComplete: failures.length === 0,
        ...(failures.length ? { code: 'SESSION_CLEANUP_FAILED', replaySafe: false, failures } : {}),
      };
    };

    profile.closeFlight = coord ? this.#enqueueCoord(coord, runClose) : runClose();
    return profile.closeFlight;
  }

  async grantPermission(owner, origin, kind, targetProfile = null) {
    const mapped = mapPermissionKind(kind);
    if (!mapped) fail('UNSUPPORTED_PERMISSION', `Permission ${kind} is not supported on Camoufox/Firefox`);
    if (!this.host.policy.permits(kind)) fail('POLICY_DENIED', `Policy does not delegate ${kind}`);
    if (targetProfile?.coord) {
      if (targetProfile.owner !== owner) fail('FOREIGN_SESSION', 'Cannot grant permissions on another caller session');
      await this.withProfileRuntime(targetProfile, async runtime => {
        await runtime.proc.send('Browser.grantPermissions', { origin, permissions: [mapped] });
      });
      this.#permissionGrants.set(`${owner}\0${targetProfile.id}\0${origin}\0${kind}`, 'allow');
      return;
    }
    const runtime = targetProfile?.runtime ?? await this.#ensureDefaultRuntime();
    await runtime.proc.send('Browser.grantPermissions', {
      origin, permissions: [mapped],
      ...(targetProfile?.browserContextId ? { browserContextId: targetProfile.browserContextId } : {}),
    });
    this.#permissionGrants.set(`${owner}\0${targetProfile?.id ?? 'default'}\0${origin}\0${kind}`, 'allow');
  }

  fenceProfiles() {
    for (const coord of this.#slugCoords.values()) {
      coord.closing = true;
      this.#cancelProfileIdle(coord);
    }
  }

  async closeRuntimes(closeServices) {
    await Promise.allSettled([
      ...this.#runtimeStartFlights.values(),
      ...this.#profileBindFlights.values(),
      ...[...this.#slugCoords.values()].map(c => c.transition),
    ]);
    await Promise.allSettled([
      ...this.runtimes.values().map(runtime => this.#disposeRuntime(runtime, {
        keepLock: this.#slugCoords.get(runtime.profileSlug)?.runtime === runtime,
      })),
      this.#defaultReleaseFlight,
      ...closeServices(),
    ]);
    await Promise.allSettled([...this.#slugCoords.values()].map(async coord => {
      if (coord.lockHandle && (!coord.runtime || (await this.#disposeRuntime(coord.runtime, { keepLock: true })).exited)) {
        const released = await releaseProfileLock(coord.lockHandle);
        if (released) coord.lockHandle = null;
      }
    }));
    this.#slugCoords.clear();
  }

  async listProfiles(caller) {
    const activeBySlug = new Map();
    for (const s of this.#sessions.values()) {
      if (s.state !== 'open' || s.persistence !== 'persistent' || !s.profileSlug) continue;
      if (s.owner === caller.sessionId) {
        activeBySlug.set(s.profileSlug, {
          sessionId: s.id,
          sessionName: s.name,
          runtimeState: s.runtime && !s.runtime.closed ? 'running' : 'dormant',
          tabCount: this.connection.registry.ownerPages(caller.sessionId).filter(p => p.profile === s).length,
        });
      }
    }
    const profiles = await inspectProfiles(this.host.profilesRoot, {
      activeBySlug,
      persistenceEnabled: Boolean(this.host.persistentProfilesEnabled && this.host.profilesRoot),
    });
    for (const s of this.#sessions.values()) {
      if (s.state !== 'open' || s.persistence !== 'persistent' || !s.profileSlug || s.owner === caller.sessionId) continue;
      const entry = profiles.find(row => row.profile === s.profileSlug);
      if (entry) entry.state = 'in-use-other';
    }
    for (const [slug, coord] of this.#slugCoords) {
      if (coord.owner === caller.sessionId) continue;
      const entry = profiles.find(row => row.profile === slug);
      if (entry) entry.state = 'in-use-other';
    }
    return {
      supported: true,
      engine: 'camoufox',
      persistenceEnabled: Boolean(this.host.persistentProfilesEnabled && this.host.profilesRoot),
      profiles,
    };
  }

  async createSession(args, caller) {
    this.assertSessionMutationAllowed(caller.sessionId);
    const profile = args.profile !== undefined
      ? await this.#bindPersistentProfile(caller.sessionId, args.profile, args.name)
      : await this.#newProfile(caller.sessionId, { name: args.name, temporary: true });
    return { disposition: 'executed', ...this.#sessionInfo(profile) };
  }

  async listSessions(caller) {
    await this.#defaultProfile(caller.sessionId);
    const sessions = [...this.#sessions.values()]
      .filter(s => s.owner === caller.sessionId && s.state !== 'closed')
      .map(s => this.#sessionInfo(s));
    return { sessions };
  }

  async closeSession(args, caller) {
    const profile = this.#sessions.get(args.sessionId);
    if (!profile) fail('CLOSED_SESSION', `Unknown browser session ${args.sessionId}`);
    if (profile.owner !== caller.sessionId) fail('FOREIGN_SESSION', `Browser session ${args.sessionId} belongs to another caller`);
    if (profile.isDefault) fail('DEFAULT_SESSION', 'The default browser session cannot be closed');
    return this.#closeProfileSession(caller, profile);
  }

  listPermissions(args, caller, signal) {
    const p = this.connection.registry.owned(args.tabId, caller, signal, false);
    const prefix = `${p.owner}\0${p.profile.id}\0`;
    const defaultPrefix = `${p.owner}\0default\0`;
    const grants = [];
    for (const [k, state] of this.#permissionGrants.entries()) {
      const matchedPrefix = k.startsWith(prefix) ? prefix : (p.profile.isDefault && k.startsWith(defaultPrefix) ? defaultPrefix : null);
      if (!matchedPrefix) continue;
      const rest = k.slice(matchedPrefix.length);
      const sep = rest.lastIndexOf('\0');
      if (sep < 0) continue;
      grants.push({ origin: rest.slice(0, sep), kind: rest.slice(sep + 1), state });
    }
    return { tabId: p.id, policy: this.host.policy.describe(), grants };
  }
}
