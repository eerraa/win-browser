import path from 'node:path';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';

const VERSION_DIR = /^v\d+\.\d+\.\d+$/;

export const DEFAULT_CAMOUFOX_PROVENANCE = Object.freeze({
  name: 'Camoufox',
  repository: 'https://github.com/daijro/camoufox',
  version: '158.0.1',
  build: 'beta.41',
  upstreamBrowser: 'Mozilla Firefox 158.0.1',
  license: 'MPL-2.0',
  asset: Object.freeze({
    platform: 'windows-x64',
    name: 'camoufox-158.0.1-beta.41-win.x86_64.zip',
    url: 'https://github.com/daijro/camoufox/releases/download/v158.0.1-beta.41/camoufox-158.0.1-beta.41-win.x86_64.zip',
    size: 1320075455,
    sha256: '2644bd14f1cc345c768f6a70b576bcc87eb3d0bf0df54856d6fe0bbc3027515f',
  }),
});

export const validChannel = value => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

/** Caller authority (contracts.md Authority and isolation):
 * Plain MCP stdio connection authority is the sole mode. `WB_AUTHORITY` is
 * optional (unset/empty or `connection` accepted); `hook` and any other value
 * fail closed so stale host-hook registrations receive an actionable error. */
export function authorityMode(env = process.env) {
  const mode = env.WB_AUTHORITY;
  if (mode === undefined || mode === '' || mode === 'connection') return 'connection';
  if (mode === 'hook') {
    throw new Error('WB_AUTHORITY=hook is no longer supported; this is a plain MCP stdio server — remove WB_AUTHORITY (or set connection) and set WB_DATA_DIR');
  }
  throw new Error('WB_AUTHORITY must be connection (or unset)');
}

/** Optional connection-wide automation opt-in from the server registration:
 * unset/empty defers to browser-policy.json (default `standard`); `standard` or
 * `elevated` overrides it. Unknown values fail closed before companion startup. */
export function automationMode(env = process.env) {
  const mode = env.WB_AUTOMATION_MODE;
  if (mode === undefined || mode === '') return null;
  if (mode !== 'standard' && mode !== 'elevated') {
    throw new Error('WB_AUTOMATION_MODE must be standard or elevated');
  }
  return mode;
}

/** Optional browser engine override from the server registration:
 * unset/empty defers to browser-policy.json (default `camoufox`); `camoufox`
 * (patched Firefox 158) or `electron` (Chromium 44.9.1 fallback for WebHID/WebUSB).
 * Unknown values fail closed before companion startup. */
export function engineMode(env = process.env) {
  const engine = env.WB_ENGINE;
  if (engine === undefined || engine === '') return null;
  if (engine !== 'camoufox' && engine !== 'electron') {
    throw new Error('WB_ENGINE must be camoufox or electron');
  }
  return engine;
}

/** Whether named persistent Camoufox profiles are enabled (default on; opt out with WB_PERSISTENT_PROFILE=0|false). */
export function persistentProfilesEnabled(env = process.env) {
  const pref = env?.WB_PERSISTENT_PROFILE;
  return pref !== '0' && pref !== 'false';
}

export function analysisEnabled(env = process.env) {
  const value = env.WB_ANALYSIS;
  if (value === undefined || value === '' || value === '0') return false;
  if (value === '1') return true;
  throw new Error('WB_ANALYSIS must be 0 or 1');
}

export function camoufoxPinId(provenance = DEFAULT_CAMOUFOX_PROVENANCE) {
  const ver = provenance?.version ?? DEFAULT_CAMOUFOX_PROVENANCE.version;
  const build = provenance?.build ?? provenance?.release ?? DEFAULT_CAMOUFOX_PROVENANCE.build;
  return build ? `${ver}-${build}` : String(ver);
}

/** Load pinned Camoufox provenance from a packaged folder or source repo, falling back to the built-in pin. */
export function loadCamoufoxProvenance(root) {
  if (root) {
    for (const rel of [
      ['licenses', 'camoufox', 'provenance.json'],
      ['third_party', 'camoufox', 'provenance.json'],
    ]) {
      const candidate = path.join(root, ...rel);
      if (!existsSync(candidate)) continue;
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8'));
        if (parsed?.version && parsed?.asset?.sha256) return parsed;
      } catch { /* fall through to built-in pin */ }
    }
  }
  return DEFAULT_CAMOUFOX_PROVENANCE;
}

/** If `root` is `<home>/versions/v<ver>/win-browser`, return `<home>`; otherwise null. */
export function managedInstallHome(root) {
  if (!root) return null;
  const resolved = path.resolve(root);
  if (path.basename(resolved).toLowerCase() !== 'win-browser') return null;
  const versionDir = path.dirname(resolved);
  if (!VERSION_DIR.test(path.basename(versionDir))) return null;
  const versionsParent = path.dirname(versionDir);
  if (path.basename(versionsParent).toLowerCase() !== 'versions') return null;
  return path.dirname(versionsParent);
}

/** If `root` is legacy `<legacyRoot>/win-browser-versions/v<ver>/win-browser`, return `<legacyRoot>`; otherwise null. */
export function legacyInstallRoot(root) {
  if (!root) return null;
  const resolved = path.resolve(root);
  if (path.basename(resolved).toLowerCase() !== 'win-browser') return null;
  const versionDir = path.dirname(resolved);
  if (!VERSION_DIR.test(path.basename(versionDir))) return null;
  const versionsParent = path.dirname(versionDir);
  if (path.basename(versionsParent).toLowerCase() !== 'win-browser-versions') return null;
  return path.dirname(versionsParent);
}

/** Exact CLI command a user runs to provision the pinned Camoufox runtime. */
export function camoufoxSetupCommand(root) {
  const home = managedInstallHome(root);
  const bridge = home
    ? path.join(home, 'current', 'bin', 'bridge.exe')
    : root
      ? path.join(path.resolve(root), 'bin', 'bridge.exe')
      : 'bin\\bridge.exe';
  return `"${bridge}" --setup-camoufox`;
}

/** Default target directory where `--setup-camoufox` installs the pinned runtime. */
export function defaultCamoufoxEngineDir(root, env = process.env, provenance = loadCamoufoxProvenance(root)) {
  const pin = camoufoxPinId(provenance);
  const home = managedInstallHome(root);
  if (home) return path.join(home, 'engines', 'camoufox', pin);
  const localAppData = env?.LOCALAPPDATA;
  if (localAppData && path.isAbsolute(localAppData)) {
    return path.join(path.resolve(localAppData), 'independent-windows-browser', 'engines', 'camoufox', pin);
  }
  return root ? path.join(path.resolve(root), 'camoufox') : path.resolve('engines', 'camoufox', pin);
}

function readCamoufoxMeta(directory) {
  const versionFile = path.join(directory, 'version.json');
  if (!existsSync(versionFile)) return null;
  try {
    const meta = JSON.parse(readFileSync(versionFile, 'utf8'));
    if (!meta || typeof meta !== 'object') return null;
    const rel = meta.release || meta.build;
    const version = meta.version ? (rel ? `${meta.version}-${rel}` : String(meta.version)) : null;
    const sha256 = typeof meta.sha256 === 'string' ? meta.sha256.toLowerCase() : null;
    return { raw: meta, version, versionOnly: meta.version ?? null, build: rel ?? null, sha256 };
  } catch {
    return null;
  }
}

export function camoufoxMetaMatchesPin(meta, provenance, { requireSha256 = false } = {}) {
  if (!meta) return false;
  const expectedPin = camoufoxPinId(provenance);
  if (meta.version !== expectedPin) return false;
  const expectedHash = provenance?.asset?.sha256?.toLowerCase();
  if (expectedHash) {
    if (meta.sha256) return meta.sha256 === expectedHash;
    if (requireSha256) return false;
  }
  return true;
}

function inspectCamoufoxDir(dir) {
  if (!dir) return null;
  const resolved = path.resolve(dir);
  const exe = resolved.toLowerCase().endsWith('.exe') ? resolved : path.join(resolved, 'camoufox.exe');
  if (!existsSync(exe)) return null;
  const directory = path.dirname(exe);
  const meta = readCamoufoxMeta(directory);
  return { executablePath: exe, directory, version: meta?.version ?? 'unknown', sha256: meta?.sha256 ?? null, meta };
}

/**
 * Resolve the pinned Camoufox runtime without throwing on absence (returns `{ found: false, ... }`).
 * Still throws fail-closed on an invalid or missing explicit `WB_CAMOUFOX_PATH`.
 *
 * Resolution order:
 * 1. Explicit `WB_CAMOUFOX_PATH` (any version accepted, `pinMatch` reported; fails closed if invalid/missing);
 * 2. Managed single-root `<home>/engines/camoufox/<pin>` (strict version + sha256; fails closed if directory exists but damaged/mismatched);
 * 3. Bundled `<root>/camoufox` or `<root>/runtime/camoufox` (pin-checked when `version.json` exists);
 * 4. Per-user shared store `%LOCALAPPDATA%/independent-windows-browser/engines/camoufox/<pin>` (strict version + sha256);
 * 5. Legacy `<legacyRoot>/win-browser-runtime/camoufox` (one-release migration fallback; pin-matched only, marked `legacy: true`);
 * 6. Developer upstream cache `%LOCALAPPDATA%/camoufox/camoufox/Cache/browsers/official/*` (pin-matched only).
 */
export function resolveCamoufox(root, env = process.env) {
  const provenance = loadCamoufoxProvenance(root);
  const expectedVersion = camoufoxPinId(provenance);
  const setupCommand = camoufoxSetupCommand(root);

  const explicit = env.WB_CAMOUFOX_PATH;
  if (explicit !== undefined && explicit !== '') {
    if (!path.isAbsolute(explicit)) throw new Error('WB_CAMOUFOX_PATH must be an absolute path');
    const found = inspectCamoufoxDir(explicit);
    if (!found) throw new Error(`WB_CAMOUFOX_PATH does not contain camoufox.exe: ${explicit}`);
    return {
      found: true,
      executablePath: found.executablePath,
      directory: found.directory,
      version: found.version,
      expectedVersion,
      source: 'env',
      pinMatch: camoufoxMetaMatchesPin(found.meta, provenance, { requireSha256: false }),
      legacy: false,
    };
  }

  const skipped = [];
  const home = managedInstallHome(root);

  if (home) {
    const managedDir = path.join(home, 'engines', 'camoufox', expectedVersion);
    if (existsSync(managedDir)) {
      const found = inspectCamoufoxDir(managedDir);
      if (found && camoufoxMetaMatchesPin(found.meta, provenance, { requireSha256: true })) {
        return {
          found: true,
          executablePath: found.executablePath,
          directory: found.directory,
          version: found.version,
          expectedVersion,
          source: 'managed-engine',
          pinMatch: true,
          legacy: false,
        };
      }
      return {
        found: false,
        damaged: true,
        expectedVersion,
        setupCommand,
        directory: managedDir,
        reason: `Managed Camoufox runtime at ${managedDir} is incomplete or does not match pinned ${expectedVersion}. Remove the damaged folder and run: ${setupCommand}`,
        skipped,
      };
    }
  }

  if (root) {
    for (const candidate of [path.join(root, 'camoufox'), path.join(root, 'runtime', 'camoufox')]) {
      const found = inspectCamoufoxDir(candidate);
      if (!found) continue;
      if (found.meta && !camoufoxMetaMatchesPin(found.meta, provenance, { requireSha256: false })) {
        skipped.push({ directory: found.directory, version: found.version, source: 'package' });
        continue;
      }
      return {
        found: true,
        executablePath: found.executablePath,
        directory: found.directory,
        version: found.version,
        expectedVersion,
        source: 'package',
        pinMatch: found.meta ? camoufoxMetaMatchesPin(found.meta, provenance, { requireSha256: false }) : false,
        legacy: false,
      };
    }
  }

  const localAppData = env.LOCALAPPDATA;
  if (localAppData && path.isAbsolute(localAppData)) {
    const userEngineDir = path.join(localAppData, 'independent-windows-browser', 'engines', 'camoufox', expectedVersion);
    if (existsSync(userEngineDir)) {
      const found = inspectCamoufoxDir(userEngineDir);
      if (found && camoufoxMetaMatchesPin(found.meta, provenance, { requireSha256: true })) {
        return {
          found: true,
          executablePath: found.executablePath,
          directory: found.directory,
          version: found.version,
          expectedVersion,
          source: 'user-engine',
          pinMatch: true,
          legacy: false,
        };
      }
      skipped.push({ directory: userEngineDir, version: found?.version ?? 'incomplete', source: 'user-engine' });
    }
  }

  // Legacy one-release migration fallback (only accepts an exact pin match).
  const legacyCandidates = [];
  const legacyBase = legacyInstallRoot(root);
  if (legacyBase) legacyCandidates.push(path.join(legacyBase, 'win-browser-runtime', 'camoufox'));
  if (home) legacyCandidates.push(path.resolve(home, '..', 'win-browser-runtime', 'camoufox'));
  if (root) legacyCandidates.push(path.resolve(root, '..', 'win-browser-runtime', 'camoufox'));
  const seenLegacy = new Set();
  for (const candidate of legacyCandidates) {
    const key = candidate.toLowerCase();
    if (seenLegacy.has(key)) continue;
    seenLegacy.add(key);
    const found = inspectCamoufoxDir(candidate);
    if (!found) continue;
    if (camoufoxMetaMatchesPin(found.meta, provenance, { requireSha256: false })) {
      return {
        found: true,
        executablePath: found.executablePath,
        directory: found.directory,
        version: found.version,
        expectedVersion,
        source: 'legacy-shared-runtime',
        pinMatch: true,
        legacy: true,
      };
    }
    skipped.push({ directory: found.directory, version: found.version, source: 'legacy-shared-runtime' });
  }

  if (localAppData) {
    const official = path.join(localAppData, 'camoufox', 'camoufox', 'Cache', 'browsers', 'official');
    if (existsSync(official)) {
      const dirs = readdirSync(official, { withFileTypes: true })
        .filter(e => e.isDirectory())
        .map(e => ({ name: e.name, full: path.join(official, e.name), mtime: statSync(path.join(official, e.name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
      for (const entry of dirs) {
        const found = inspectCamoufoxDir(entry.full);
        if (!found) continue;
        if (camoufoxMetaMatchesPin(found.meta, provenance, { requireSha256: false })) {
          return {
            found: true,
            executablePath: found.executablePath,
            directory: found.directory,
            version: found.version,
            expectedVersion,
            source: 'local-cache',
            pinMatch: true,
            legacy: false,
          };
        }
        skipped.push({ directory: found.directory, version: found.version, source: 'local-cache' });
      }
    }
  }

  const skippedSummary = skipped.length
    ? ` Found incompatible/incomplete runtimes: ${skipped.map(s => `${s.version} (${s.directory})`).join(', ')}.`
    : '';
  return {
    found: false,
    damaged: false,
    expectedVersion,
    setupCommand,
    reason: `Camoufox ${expectedVersion} runtime not found.${skippedSummary} Run: ${setupCommand} (or set WB_CAMOUFOX_PATH).`,
    skipped,
  };
}

/** Resolve the pinned Camoufox executable or throw an actionable error. */
export function camoufoxExecutable(root, env = process.env) {
  const result = resolveCamoufox(root, env);
  if (!result.found) throw new Error(result.reason);
  return result;
}

/** The absolute data root configured for this MCP server registration (`WB_DATA_DIR`). */
export function pluginData(env = process.env) {
  authorityMode(env);
  const directory = env.WB_DATA_DIR;
  if (!directory || !path.isAbsolute(directory)) {
    throw new Error('WB_DATA_DIR must be an absolute directory');
  }
  return path.resolve(directory);
}

export function connectionPaths(data, channel) {
  if (!validChannel(channel)) throw new Error('Missing, foreign or replaced browser channel');
  const directory = path.join(data, 'connections', channel);
  const digest = createHash('sha256').update(`${data}\0${channel}`).digest('hex').slice(0, 32);
  return {
    directory,
    analysis: path.join(directory, 'analysis'),
    pipe: `\\\\.\\pipe\\independent-browser-${digest}`,
  };
}
