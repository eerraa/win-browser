import { session } from 'electron';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { bounded } from '../../shared/async.mjs';
import { fail, freshId } from '../../shared/contract.mjs';
import { hash } from '../common/host-common.mjs';

export class ProfileSessions {
  #profiles = new Map();
  sessions = new Map();
  #sessionSequence = 0;

  constructor(connection) {
    this.connection = connection;
    this.host = connection.host;
  }

  sessionInfo(profile) {
    return { sessionId: profile.id, name: profile.name, temporary: profile.temporary,
      isolated: true, isDefault: !profile.temporary, state: profile.state,
      tabCount: this.connection.registry.profilePages({ profile }).length };
  }

  assertSessionCreation(caller, signal) {
    this.connection.registry.assertCaller(caller, signal);
    const blocked = [...this.connection.registry.pages.values()].find(p => !p.closed && p.owner === caller.sessionId
      && (p.paused || p.presentation.mode !== 'automation'));
    if (blocked) fail('AUTOMATION_PAUSED', 'A tab is paused or under human control; only the person can resume it before creating or opening a temporary session',
      { tabId: blocked.id, paused: blocked.paused });
  }

  selectedSession(owner, id) {
    const profile = this.sessions.get(id);
    if (!profile) fail('CLOSED_SESSION', 'Unknown browser session');
    if (profile.owner !== owner) fail('FOREIGN_SESSION', 'Browser session is owned by another caller');
    return profile;
  }

  async profile(owner, id) {
    if (id !== undefined) {
      const profile = this.selectedSession(owner, id);
      if (!['opening', 'open'].includes(profile.state)) fail('CLOSED_SESSION', 'Browser session is closing or closed');
      await profile.ready;
      if (profile.state !== 'open') fail('CLOSED_SESSION', 'Browser session closed during initialization');
      return profile;
    }
    if (!this.#profiles.has(owner)) this.#profiles.set(owner, this.newProfile(owner, false).ready);
    return this.#profiles.get(owner);
  }

  newProfile(owner, temporary, name) {
    const id = `ctx${++this.#sessionSequence}`;
    const key = temporary ? hash(`${owner}\0${id}`) : hash(owner);
    const profile = { id, owner, name: name?.trim() ?? (temporary ? `Session ${id}` : 'Default'), temporary,
      state: 'opening', downloads: new Set() };
    this.sessions.set(id, profile);
    profile.ready = (async () => {
      const downloadDir = path.join(this.host.dataDir, 'downloads', key);
      const directory = path.join(this.host.dataDir, 'profiles', key);
      if (!temporary) await mkdir(directory, { recursive: true });
      await mkdir(downloadDir, { recursive: true });
      const browserSession = temporary
        ? session.fromPartition(`independent-session-${freshId()}`, { cache: true })
        : session.fromPath(directory, { cache: true });
      Object.assign(profile, { browserSession, downloadDir });
      this.host.permissions.install(browserSession);
      browserSession.on('will-download', (event, item, wc) => {
        const p = [...this.connection.registry.pages.values()].find(page => !page.closed && page.contents === wc);
        if (!p || profile.state !== 'open' || this.connection.closed || this.connection.revoking) { event.preventDefault(); return; }
        profile.downloads.add(item);
        const filename = path.basename(item.getFilename()).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120) || 'download';
        const target = path.join(downloadDir, `${freshId()}-${filename}`);
        item.setSavePath(target);
        const entry = { id: freshId(), filename, path: target, state: 'progressing', receivedBytes: 0, totalBytes: item.getTotalBytes() };
        const hidden = p.presentation?.mode !== 'automation';
        if (!hidden) {
          p.downloads.push(entry);
          this.connection.registry.signal(p, { kind: 'download', id: entry.id, name: filename, state: 'started', bytes: entry.totalBytes });
        }
        item.on('updated', (_e, state) => { entry.state = state; entry.receivedBytes = item.getReceivedBytes(); });
        item.once('done', (_e, state) => {
          profile.downloads.delete(item);
          entry.state = state;
          entry.receivedBytes = item.getReceivedBytes();
          if (!hidden) this.connection.registry.signal(p, { kind: 'download', id: entry.id, name: filename, state, bytes: entry.receivedBytes });
        });
      });
      if (profile.state === 'opening') profile.state = 'open';
      return profile;
    })().catch(error => { if (profile.state === 'opening') profile.state = 'failed'; throw error; });
    return profile;
  }

  disposeSession(profile) {
    if (profile.closeFlight) return profile.closeFlight;
    profile.state = 'closing';
    const pages = this.connection.registry.profilePages({ profile });
    const closedTabIds = pages.map(p => p.id);
    const failures = [];
    const stage = async (name, operation) => {
      try { await bounded(Promise.resolve().then(operation), 5000, `Session cleanup: ${name}`); }
      catch (error) { failures.push({ stage: name, reason: error.message }); }
    };
    const destroyed = pages.map(p => stage(`tab ${p.id}`, async () => {
      const done = p.contents.isDestroyed() ? Promise.resolve() : new Promise(resolve => p.contents.once('destroyed', resolve));
      p.closedByAgent = true;
      p.frame.destroy();
      await done;
    }));
    profile.closeFlight = (async () => {
      await Promise.all(destroyed);
      await stage('initialization', () => profile.ready);
      await Promise.all([...profile.downloads].map(item => stage('download', () => item.cancel())));
      if (profile.browserSession) {
        const ses = profile.browserSession;
        await Promise.all([
          stage('data', () => ses.clearData()), stage('auth', () => ses.clearAuthCache()),
          stage('code cache', () => ses.clearCodeCaches({})), stage('DNS cache', () => ses.clearHostResolverCache()),
        ]);
        await stage('connections', () => ses.closeAllConnections());
      }
      profile.state = failures.length ? 'cleanup-failed' : 'closed';
      return { disposition: failures.length ? 'failed' : 'executed', ...this.sessionInfo(profile), closedTabIds,
        cleanupComplete: failures.length === 0,
        ...(failures.length ? { code: 'SESSION_CLEANUP_FAILED', replaySafe: false, failures } : {}) };
    })();
    return profile.closeFlight;
  }

  closeTemporarySessions() {
    return Promise.all([...this.sessions.values()].filter(profile => profile.temporary).map(profile => this.disposeSession(profile)));
  }
}
