// Local install (build-release.md Local install): one single-root home folder
// per machine with a stable `current` junction that every MCP host registers:
//   <root>\win-browser\                                      managed home dir
//   <root>\win-browser\current                               junction → versions\v<ver>\win-browser
//   <root>\win-browser\versions\v<ver>\win-browser           SHA-256 verified immutable installs
//   <root>\win-browser\engines\camoufox\<pin>                shared versioned Camoufox runtime
//
// Also migrates legacy v0.7.0 installs where <root>\win-browser was a junction
// beside <root>\win-browser-versions and <root>\win-browser-runtime without
// disrupting live processes from an earlier version.
//   node scripts/install-local.mjs <absolute install root> [<release dir>] [<camoufox dir>] [--no-prune]
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, link, lstat, mkdir, readFile, readdir, readlink, rename, rm, rmdir, stat, symlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { camoufoxMetaMatchesPin, camoufoxPinId, loadCamoufoxProvenance } from '../src/shared/paths.mjs';

export const HOME = 'win-browser';
export const CURRENT = 'current';
export const VERSIONS_DIR = 'versions';
export const ENGINES_DIR = 'engines';
// Legacy sibling directory names (v0.7.0 and earlier); kept exported for migration & tests.
export const STABLE = HOME;
export const LEGACY_VERSIONS = 'win-browser-versions';
export const LEGACY_RUNTIME = 'win-browser-runtime';
export const VERSIONS = LEGACY_VERSIONS;
export const RUNTIME = LEGACY_RUNTIME;

const VERSION_DIR = /^v\d+\.\d+\.\d+$/;

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function listFiles(directory, prefix = '') {
  const found = [];
  for (const entry of await readdir(path.join(directory, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await listFiles(directory, relative));
    else if (entry.isFile()) found.push(relative);
    else throw new Error(`${path.join(directory, relative)} is neither a file nor a directory`);
  }
  return found;
}

/** Parse release per-file sha256 manifest into Map<relativePath, sha256>. */
function parseSums(sums) {
  return new Map(sums.trim().split(/\r?\n/).map(line => {
    const match = line.match(/^([0-9a-f]{64}) {2}win-browser\/(.+)$/);
    if (!match) throw new Error(`Malformed release digest line: ${line}`);
    return [match[2], match[1]];
  }));
}

/** The folder holds exactly the release's files, each with its recorded sha256. */
export async function verify(directory, sums) {
  const expected = sums instanceof Map ? sums : parseSums(sums);
  const actual = await listFiles(directory);
  if (actual.length !== expected.size || actual.some(file => !expected.has(file))) {
    throw new Error(`${directory} does not hold exactly the release files`);
  }
  for (const file of actual) {
    if (await sha256(path.join(directory, file)) !== expected.get(file)) throw new Error(`${file} differs from the release`);
  }
}

/**
 * Stage `win-browser/` by hard-linking byte-identical files from existing
 * verified immutable sibling installs on the same volume (MSIX-style NTFS
 * deduplication), falling back to copyFile for new/changed files or when hard
 * linking is unavailable. Preserves real directories, exact paths, and full
 * per-file SHA-256 verification without junctions inside version folders.
 */
async function stageReleaseFiles({ sourceDir, destDir, expected, siblingDirs }) {
  await mkdir(destDir, { recursive: true });
  let hardLinkedFiles = 0;
  let copiedFiles = 0;
  let savedBytes = 0;
  for (const [relative, expectedHash] of expected) {
    const srcFile = path.join(sourceDir, ...relative.split('/'));
    const dstFile = path.join(destDir, ...relative.split('/'));
    await mkdir(path.dirname(dstFile), { recursive: true });
    const srcStat = await stat(srcFile);
    let linked = false;
    for (const sibling of siblingDirs) {
      const candidate = path.join(sibling, ...relative.split('/'));
      try {
        const candStat = await lstat(candidate);
        if (!candStat.isFile() || candStat.size !== srcStat.size) continue;
        if (await sha256(candidate) !== expectedHash) continue;
        await link(candidate, dstFile);
        linked = true;
        hardLinkedFiles++;
        savedBytes += srcStat.size;
        break;
      } catch {
        // Candidate absent, modified, or cross-volume/unsupported hard link; try next sibling or copy.
      }
    }
    if (!linked) {
      await copyFile(srcFile, dstFile);
      copiedFiles++;
    }
  }
  return { hardLinkedFiles, copiedFiles, savedBytes };
}

/** Recursively mirror a directory via NTFS hard-links (falling back to copyFile cross-volume). */
async function mirrorDirectoryHardLink(srcDir, dstDir) {
  await mkdir(dstDir, { recursive: true });
  let hardLinked = 0;
  let copied = 0;
  for (const entry of await readdir(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      const sub = await mirrorDirectoryHardLink(src, dst);
      hardLinked += sub.hardLinked;
      copied += sub.copied;
    } else if (entry.isFile()) {
      try {
        await link(src, dst);
        hardLinked++;
      } catch {
        await copyFile(src, dst);
        copied++;
      }
    }
  }
  return { hardLinked, copied };
}

/** Lower-cased image paths of running processes (read-only listing). */
export function runningImages() {
  const shell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; '
    + '@(Get-CimInstance Win32_Process | Where-Object ExecutablePath | Select-Object -ExpandProperty ExecutablePath) | ConvertTo-Json -Compress';
  const output = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
  return [].concat(JSON.parse(output.trim() || '[]')).map(image => image.toLowerCase());
}

// 'none', 'junction' (Node reports a junction as a symbolic link), 'dir', or 'other'.
async function kindOf(location) {
  try {
    const info = await lstat(location);
    if (info.isSymbolicLink()) return 'junction';
    if (info.isDirectory()) return 'dir';
    return 'other';
  } catch (error) {
    if (error.code === 'ENOENT') return 'none';
    throw error;
  }
}

async function inspectHome(homeDir) {
  const kind = await kindOf(homeDir);
  if (kind === 'none' || kind === 'junction') return kind;
  if (kind !== 'dir') return 'other';
  const hasVersions = (await kindOf(path.join(homeDir, VERSIONS_DIR))) === 'dir';
  const hasCurrent = (await kindOf(path.join(homeDir, CURRENT))) === 'junction';
  if (hasVersions || hasCurrent) return 'managed';
  return 'other';
}

const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

async function readCamoufoxVersionMeta(dir) {
  try {
    const exeStat = await stat(path.join(dir, 'camoufox.exe'));
    if (!exeStat.isFile()) return null;
    const raw = JSON.parse(await readFile(path.join(dir, 'version.json'), 'utf8'));
    const rel = raw.release || raw.build;
    return {
      raw,
      version: raw.version ? (rel ? `${raw.version}-${rel}` : String(raw.version)) : null,
      sha256: typeof raw.sha256 === 'string' ? raw.sha256.toLowerCase() : null,
    };
  } catch {
    return null;
  }
}

async function collectSiblingVersions(dirs, excludeVersion = null) {
  const found = [];
  for (const parent of dirs) {
    const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
    const sorted = entries
      .filter(entry => entry.isDirectory() && VERSION_DIR.test(entry.name) && entry.name !== excludeVersion)
      .map(entry => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const name of sorted) found.push(path.join(parent, name, 'win-browser'));
  }
  return found;
}

async function swapJunction(linkPath, targetPath) {
  const kind = await kindOf(linkPath);
  if (kind !== 'none' && kind !== 'junction') {
    throw new Error(`${linkPath} exists and is not a junction; move it away first`);
  }
  const previous = kind === 'junction' ? path.resolve(await readlink(linkPath)) : null;
  if (previous && same(previous, targetPath)) return previous;

  const next = `${linkPath}.next-${randomUUID()}`;
  await symlink(targetPath, next, 'junction');
  try {
    if (kind === 'junction') {
      const old = `${linkPath}.old-${randomUUID()}`;
      await rename(linkPath, old);
      try { await rename(next, linkPath); }
      catch (error) { await rename(old, linkPath); throw error; }
      await unlink(old); // Removes the junction link only.
    } else {
      await rename(next, linkPath);
    }
  } finally {
    if (await kindOf(next) === 'junction') await unlink(next).catch(() => {});
  }
  return previous;
}

async function pruneVersionDirs(parentDir, { keepVersion = null, images }) {
  const pruned = [];
  const inUse = [];
  const entries = await readdir(parentDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.startsWith('.trash-')) {
      await rm(path.join(parentDir, entry.name), { recursive: true, force: true }).catch(() => {});
      continue;
    }
    if (!entry.isDirectory() || !VERSION_DIR.test(entry.name) || entry.name === keepVersion) continue;
    const directory = path.join(parentDir, entry.name);
    const prefix = directory.toLowerCase() + path.sep;
    if (images.some(image => image.startsWith(prefix))) { inUse.push(entry.name); continue; }
    const trash = path.join(parentDir, `.trash-${randomUUID()}`);
    try { await rename(directory, trash); } catch { inUse.push(entry.name); continue; }
    await rm(trash, { recursive: true, force: true });
    pruned.push(entry.name);
  }
  return { pruned, inUse };
}

async function adoptCamoufoxInto({ enginesRoot, provenance, explicitSource, legacyRuntimeDir }) {
  const pinId = camoufoxPinId(provenance);
  const camoufoxParent = path.join(enginesRoot, 'camoufox');
  const destDir = path.join(camoufoxParent, pinId);

  const existingMeta = await readCamoufoxVersionMeta(destDir);
  if (existingMeta && camoufoxMetaMatchesPin(existingMeta, provenance, { requireSha256: true })) {
    return { path: destDir, pin: pinId, status: 'reused', hardLinked: 0, copied: 0 };
  }
  if (await kindOf(destDir) !== 'none') {
    throw new Error(`Managed Camoufox directory ${destDir} exists but does not match pinned ${pinId}`);
  }

  let sourceDir = null;
  let sourceKind = null;
  if (explicitSource) {
    if (!path.isAbsolute(explicitSource)) throw new Error('camoufoxSource must be an absolute directory');
    const meta = await readCamoufoxVersionMeta(explicitSource);
    if (!meta || !camoufoxMetaMatchesPin(meta, provenance, { requireSha256: true })) {
      throw new Error(`camoufoxSource ${explicitSource} does not contain verified pinned Camoufox ${pinId} (requires camoufox.exe and matching version.json with sha256)`);
    }
    sourceDir = explicitSource;
    sourceKind = 'explicit';
  } else if (legacyRuntimeDir) {
    const meta = await readCamoufoxVersionMeta(legacyRuntimeDir);
    if (meta && camoufoxMetaMatchesPin(meta, provenance, { requireSha256: true })) {
      sourceDir = legacyRuntimeDir;
      sourceKind = 'legacy-adopted';
    }
  }
  if (!sourceDir) return null;

  await mkdir(camoufoxParent, { recursive: true });
  const staging = path.join(camoufoxParent, `.staging-${randomUUID()}`);
  try {
    const counts = await mirrorDirectoryHardLink(sourceDir, staging);
    const stagedMeta = await readCamoufoxVersionMeta(staging);
    if (!stagedMeta || !camoufoxMetaMatchesPin(stagedMeta, provenance, { requireSha256: true })) {
      throw new Error(`Staged Camoufox runtime failed pin verification (${pinId})`);
    }
    await rename(staging, destDir);
    return { path: destDir, pin: pinId, status: sourceKind, ...counts };
  } finally {
    if (await kindOf(staging) !== 'none') {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function install({ root, release, running = runningImages, camoufoxSource = null, prune = true }) {
  if (!path.isAbsolute(root) || !path.isAbsolute(release)) throw new Error('Install root and release dir must be absolute');
  const { version } = JSON.parse(await readFile(path.join(release, 'release.json'), 'utf8'));
  if (!VERSION_DIR.test(`v${version}`)) throw new Error(`Invalid release version ${version}`);
  const sums = await readFile(path.join(release, `win-browser-v${version}-files.sha256`), 'utf8');
  const expected = parseSums(sums);
  const releasePkg = path.join(release, 'win-browser');
  await verify(releasePkg, expected);
  const provenance = loadCamoufoxProvenance(releasePkg);

  const home = path.join(root, HOME);
  const homeKind = await inspectHome(home);
  if (homeKind === 'other') {
    throw new Error(`${home} exists and is not a managed win-browser install or legacy junction; move it away first`);
  }

  const legacyVersionsDir = path.join(root, LEGACY_VERSIONS);
  const legacyCamoufoxDir = path.join(root, LEGACY_RUNTIME, 'camoufox');
  const versionTag = `v${version}`;
  const finalVersionsDir = path.join(home, VERSIONS_DIR);
  const finalTarget = path.join(finalVersionsDir, versionTag, 'win-browser');
  const currentLink = path.join(home, CURRENT);

  let migratedFromLegacy = false;
  let previous = null;
  let copied = false;
  let hardLinkedFiles = 0;
  let copiedFiles = 0;
  let savedBytes = 0;
  let camoufoxEngine = null;

  if (homeKind === 'none' || homeKind === 'junction') {
    migratedFromLegacy = homeKind === 'junction';
    if (migratedFromLegacy) previous = path.resolve(await readlink(home));
    const siblingDirs = await collectSiblingVersions([legacyVersionsDir]);
    const nextHome = path.join(root, `${HOME}.next-${randomUUID()}`);
    try {
      const stagedVersion = path.join(nextHome, VERSIONS_DIR, versionTag, 'win-browser');
      const staged = await stageReleaseFiles({
        sourceDir: releasePkg,
        destDir: stagedVersion,
        expected,
        siblingDirs,
      });
      hardLinkedFiles = staged.hardLinkedFiles;
      copiedFiles = staged.copiedFiles;
      savedBytes = staged.savedBytes;
      await verify(stagedVersion, expected);
      copied = true;

      camoufoxEngine = await adoptCamoufoxInto({
        enginesRoot: path.join(nextHome, ENGINES_DIR),
        provenance,
        explicitSource: camoufoxSource,
        legacyRuntimeDir: legacyCamoufoxDir,
      });

      if (migratedFromLegacy) {
        const oldJunction = path.join(root, `${HOME}.old-${randomUUID()}`);
        await rename(home, oldJunction);
        try {
          await rename(nextHome, home);
          await symlink(finalTarget, currentLink, 'junction');
        } catch (error) {
          // Best-effort rollback to keep the legacy junction intact on swap failure.
          await rm(currentLink, { force: true }).catch(() => {});
          if (await kindOf(home) === 'dir') await rename(home, nextHome).catch(() => {});
          if (await kindOf(oldJunction) === 'junction') await rename(oldJunction, home).catch(() => {});
          throw error;
        }
        await unlink(oldJunction); // Removes the legacy junction link only.
      } else {
        await rename(nextHome, home);
        await symlink(finalTarget, currentLink, 'junction');
      }

      if (camoufoxEngine) {
        camoufoxEngine = {
          ...camoufoxEngine,
          path: path.join(home, ENGINES_DIR, 'camoufox', camoufoxEngine.pin),
        };
      }
    } finally {
      if (await kindOf(nextHome) !== 'none') {
        await rm(nextHome, { recursive: true, force: true }).catch(() => {});
      }
    }
  } else {
    // Existing managed single-root install.
    await mkdir(finalVersionsDir, { recursive: true });
    const versionHome = path.join(finalVersionsDir, versionTag);
    if (await kindOf(versionHome) !== 'none') {
      await verify(finalTarget, expected);
    } else {
      const siblingDirs = await collectSiblingVersions([finalVersionsDir, legacyVersionsDir], versionTag);
      const staging = path.join(finalVersionsDir, `.staging-${randomUUID()}`);
      try {
        const staged = await stageReleaseFiles({
          sourceDir: releasePkg,
          destDir: path.join(staging, 'win-browser'),
          expected,
          siblingDirs,
        });
        hardLinkedFiles = staged.hardLinkedFiles;
        copiedFiles = staged.copiedFiles;
        savedBytes = staged.savedBytes;
        await verify(path.join(staging, 'win-browser'), expected);
        await rename(staging, versionHome);
        copied = true;
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    }

    camoufoxEngine = await adoptCamoufoxInto({
      enginesRoot: path.join(home, ENGINES_DIR),
      provenance,
      explicitSource: camoufoxSource,
      legacyRuntimeDir: legacyCamoufoxDir,
    });
    previous = await swapJunction(currentLink, finalTarget);
  }

  let pruned = [];
  let inUse = [];
  let legacyPruned = [];
  let legacyInUse = [];
  let legacyRuntimeRemoved = false;
  const prunedEngines = [];

  if (prune) {
    const images = await running();
    const managedResult = await pruneVersionDirs(finalVersionsDir, { keepVersion: versionTag, images });
    pruned = managedResult.pruned;
    inUse = managedResult.inUse;

    if (await kindOf(legacyVersionsDir) === 'dir') {
      const legacyResult = await pruneVersionDirs(legacyVersionsDir, { keepVersion: null, images });
      legacyPruned = legacyResult.pruned;
      legacyInUse = legacyResult.inUse;
      const remaining = await readdir(legacyVersionsDir).catch(() => []);
      if (remaining.length === 0) await rmdir(legacyVersionsDir).catch(() => {});
    }

    // Prune unused engines under <home>/engines/camoufox/* when no remaining installed version pins them.
    const camoufoxEnginesParent = path.join(home, ENGINES_DIR, 'camoufox');
    if (await kindOf(camoufoxEnginesParent) === 'dir') {
      const pinnedIds = new Set([camoufoxPinId(provenance)]);
      for (const entry of await readdir(finalVersionsDir, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory() || !VERSION_DIR.test(entry.name)) continue;
        const verProv = loadCamoufoxProvenance(path.join(finalVersionsDir, entry.name, 'win-browser'));
        pinnedIds.add(camoufoxPinId(verProv));
      }
      for (const entry of await readdir(camoufoxEnginesParent, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || pinnedIds.has(entry.name)) continue;
        const dir = path.join(camoufoxEnginesParent, entry.name);
        const prefix = dir.toLowerCase() + path.sep;
        if (images.some(image => image.startsWith(prefix))) continue;
        const trash = path.join(camoufoxEnginesParent, `.trash-${randomUUID()}`);
        try { await rename(dir, trash); } catch { continue; }
        await rm(trash, { recursive: true, force: true });
        prunedEngines.push(entry.name);
      }
    }

    // Only remove legacy <root>/win-browser-runtime once ZERO legacy versions remain
    // (an idle v0.7.0 MCP process can still lazily spawn Camoufox from it) and no process runs from it.
    const legacyRuntimeRoot = path.join(root, LEGACY_RUNTIME);
    if (legacyInUse.length === 0 && await kindOf(legacyVersionsDir) === 'none' && await kindOf(legacyRuntimeRoot) === 'dir') {
      const prefix = legacyRuntimeRoot.toLowerCase() + path.sep;
      if (!images.some(image => image.startsWith(prefix))) {
        const trash = path.join(root, `.trash-${LEGACY_RUNTIME}-${randomUUID()}`);
        try {
          await rename(legacyRuntimeRoot, trash);
          await rm(trash, { recursive: true, force: true });
          legacyRuntimeRemoved = true;
        } catch {
          // Busy; leave for a later install.
        }
      }
    }
  }

  return {
    version,
    home,
    current: currentLink,
    stable: currentLink,
    target: finalTarget,
    previous,
    migratedFromLegacy,
    copied,
    hardLinkedFiles,
    copiedFiles,
    savedBytes,
    pruned,
    inUse,
    ...(legacyPruned.length ? { legacyPruned } : {}),
    ...(legacyInUse.length ? { legacyInUse } : {}),
    ...(legacyRuntimeRemoved ? { legacyRuntimeRemoved } : {}),
    ...(prunedEngines.length ? { prunedEngines } : {}),
    ...(camoufoxEngine ? { camoufoxEngine, sharedCamoufox: camoufoxEngine.path } : {}),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const rawArgs = process.argv.slice(2);
  const prune = !rawArgs.includes('--no-prune');
  const positional = rawArgs.filter(arg => arg !== '--no-prune');
  const [root, release, camoufoxSource] = positional;
  if (!root || !path.isAbsolute(root)) {
    throw new Error('Usage: node scripts/install-local.mjs <absolute install root> [<release dir>] [<camoufox dir>] [--no-prune]');
  }
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { version } = JSON.parse(await readFile(path.join(repo, 'package.json'), 'utf8'));
  const source = release && release !== '-' ? path.resolve(release) : path.join(repo, 'dist', 'releases', `v${version}`);
  console.log(JSON.stringify(await install({
    root,
    release: source,
    camoufoxSource: camoufoxSource && camoufoxSource !== '-' ? path.resolve(camoufoxSource) : null,
    prune,
  }), null, 2));
}
