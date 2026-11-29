import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  camoufoxMetaMatchesPin,
  camoufoxPinId,
  defaultCamoufoxEngineDir,
  loadCamoufoxProvenance,
} from '../shared/paths.mjs';

const TAR_EXE = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
const MAX_REDIRECTS = 5;
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);
const RESERVED_WINDOWS_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

export function validateDownloadUrl(rawUrl, allowedHosts = ALLOWED_DOWNLOAD_HOSTS) {
  let parsed;
  try { parsed = new URL(rawUrl); }
  catch { throw new Error(`Invalid Camoufox download URL: ${rawUrl}`); }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Camoufox download must use HTTPS (got ${parsed.protocol})`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts.has(host)) {
    throw new Error(`Disallowed Camoufox download host: ${host}`);
  }
  return parsed;
}

/**
 * Inspect ZIP archive entry listing + verbose mode lines before extraction.
 * Rejects path traversal, absolute paths, drive prefixes, NTFS alternate data
 * streams, Windows reserved device names, trailing dots/spaces, case-insensitive
 * file collisions, and any non-file/non-directory entry (symlinks, hardlinks, etc.).
 */
export function verifyZipEntries(entries, verboseLines = []) {
  for (const line of verboseLines) {
    if (!line.trim()) continue;
    const typeChar = line[0];
    if (typeChar !== '-' && typeChar !== 'd') {
      throw new Error(`Refusing archive entry with unsupported type '${typeChar}': ${line}`);
    }
  }

  const normalizedFiles = [];
  const seenFiles = new Map();
  let topWrapper = null;
  let allShareWrapper = true;

  for (const raw of entries) {
    if (!raw) continue;
    if (/[\x00-\x1f]/.test(raw)) throw new Error(`Archive entry contains control character: ${JSON.stringify(raw)}`);
    if (raw.startsWith('/') || raw.startsWith('\\') || /^[a-zA-Z]:/.test(raw)) {
      throw new Error(`Archive entry uses an absolute path: ${raw}`);
    }
    const isDir = raw.endsWith('/') || raw.endsWith('\\');
    const clean = raw.replaceAll('\\', '/').replace(/\/+$/, '');
    if (!clean) continue;
    const segments = clean.split('/');
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..') {
        throw new Error(`Archive entry contains unsafe path traversal: ${raw}`);
      }
      if (seg.includes(':')) {
        throw new Error(`Archive entry contains NTFS stream colon: ${raw}`);
      }
      if (/[<>|"?*]/.test(seg) || seg.endsWith('.') || seg.endsWith(' ')) {
        throw new Error(`Archive entry contains unsafe Windows filename: ${raw}`);
      }
      const stem = seg.split('.')[0].toLowerCase();
      if (RESERVED_WINDOWS_NAMES.has(stem)) {
        throw new Error(`Archive entry uses reserved Windows device name: ${raw}`);
      }
    }
    if (topWrapper === null) topWrapper = segments[0];
    else if (segments[0].toLowerCase() !== topWrapper.toLowerCase()) allShareWrapper = false;

    if (!isDir) {
      const lower = clean.toLowerCase();
      const prev = seenFiles.get(lower);
      if (prev && prev !== clean) {
        throw new Error(`Archive contains case-colliding entries: ${prev} vs ${clean}`);
      }
      seenFiles.set(lower, clean);
      normalizedFiles.push(clean);
    }
  }

  if (normalizedFiles.length === 0) throw new Error('Camoufox archive contains no files');
  const hasRootExe = normalizedFiles.some(f => f.toLowerCase() === 'camoufox.exe');
  const hasWrappedExe = Boolean(
    allShareWrapper && topWrapper
    && normalizedFiles.some(f => f.toLowerCase() === `${topWrapper.toLowerCase()}/camoufox.exe`),
  );
  if (!hasRootExe && !hasWrappedExe) {
    throw new Error('Camoufox archive does not contain camoufox.exe at root or single top-level directory');
  }
  return { fileCount: normalizedFiles.length, wrapperDir: hasRootExe ? null : topWrapper };
}

function runTar(args, cwd) {
  const result = spawnSync(TAR_EXE, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`tar.exe ${args.join(' ')} exited ${result.status}\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

export async function hashAndMeasureFile(filePath) {
  const hash = createHash('sha256');
  let size = 0;
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', chunk => { hash.update(chunk); size += chunk.length; });
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return { size, sha256: hash.digest('hex') };
}

export async function verifyInstalledCamoufox(dir, provenance) {
  const exe = path.join(dir, 'camoufox.exe');
  const versionFile = path.join(dir, 'version.json');
  if (!existsSync(exe) || !existsSync(versionFile)) return false;
  try {
    const raw = JSON.parse(await readFile(versionFile, 'utf8'));
    const rel = raw.release || raw.build;
    const meta = {
      raw,
      version: raw.version ? (rel ? `${raw.version}-${rel}` : String(raw.version)) : null,
      sha256: typeof raw.sha256 === 'string' ? raw.sha256.toLowerCase() : null,
    };
    return camoufoxMetaMatchesPin(meta, provenance, { requireSha256: true });
  } catch {
    return false;
  }
}

export async function downloadAndVerifyZip({
  url,
  destZip,
  expectedSize,
  expectedSha256,
  fetchImpl = globalThis.fetch,
  allowedHosts = ALLOWED_DOWNLOAD_HOSTS,
  log = () => {},
}) {
  if (typeof fetchImpl !== 'function') throw new Error('Global fetch is unavailable in this Node runtime');
  let currentUrl = url;
  let response = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    validateDownloadUrl(currentUrl, allowedHosts);
    response = await fetchImpl(currentUrl, {
      redirect: 'manual',
      headers: { 'user-agent': 'win-browser-camoufox-setup' },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error(`Redirect (${response.status}) missing Location header`);
      currentUrl = new URL(location, currentUrl).toString();
      if (hop === MAX_REDIRECTS) throw new Error(`Exceeded maximum ${MAX_REDIRECTS} HTTPS redirects`);
      continue;
    }
    break;
  }
  if (!response || !response.ok) {
    throw new Error(`Failed to download Camoufox (${response?.status ?? 'no response'}) from ${currentUrl}`);
  }
  const headerLength = Number(response.headers.get('content-length'));
  if (expectedSize && Number.isFinite(headerLength) && headerLength > 0 && headerLength !== expectedSize) {
    throw new Error(`Download content-length mismatch: expected ${expectedSize} bytes, server reported ${headerLength}`);
  }
  if (!response.body) throw new Error('Download response has no body stream');

  const hash = createHash('sha256');
  const out = createWriteStream(destZip, { flags: 'wx' });
  let written = 0;
  let lastLoggedMb = -1;
  try {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      written += value.byteLength;
      if (expectedSize && written > expectedSize) {
        await reader.cancel().catch(() => {});
        throw new Error(`Download exceeded pinned size (${expectedSize} bytes)`);
      }
      hash.update(value);
      if (!out.write(value)) {
        await new Promise((resolve, reject) => {
          out.once('drain', resolve);
          out.once('error', reject);
        });
      }
      const mb = Math.floor(written / (50 * 1024 * 1024));
      if (mb > lastLoggedMb) {
        lastLoggedMb = mb;
        const totalMb = expectedSize ? ` / ${(expectedSize / (1024 * 1024)).toFixed(0)} MB` : '';
        log(`Downloading Camoufox: ${(written / (1024 * 1024)).toFixed(0)} MB${totalMb}`);
      }
    }
    await new Promise((resolve, reject) => {
      out.once('error', reject);
      out.end(resolve);
    });
  } catch (error) {
    out.destroy();
    await rm(destZip, { force: true }).catch(() => {});
    throw error;
  }

  const sha256 = hash.digest('hex');
  if (expectedSize && written !== expectedSize) {
    await rm(destZip, { force: true }).catch(() => {});
    throw new Error(`Downloaded Camoufox size mismatch: expected ${expectedSize} bytes, got ${written}`);
  }
  if (expectedSha256 && sha256 !== expectedSha256.toLowerCase()) {
    await rm(destZip, { force: true }).catch(() => {});
    throw new Error(`Downloaded Camoufox SHA-256 mismatch: expected ${expectedSha256}, got ${sha256}`);
  }
  return { size: written, sha256 };
}

/**
 * Provision the pinned Camoufox runtime cleanly and atomically:
 * - Reuses an already-verified install at `destDir` without modifying it.
 * - Fails closed if `destDir` already exists in a damaged/mismatched state.
 * - Verifies exact archive size and SHA-256 against pinned provenance BEFORE extraction.
 * - Validates every archive entry against traversal/link/reserved-name attacks BEFORE extraction.
 * - Extracts into a sibling staging dir, writes verified `version.json`, and publishes by atomic rename.
 */
export async function setupCamoufox({
  root = null,
  zipPath = null,
  destDir = null,
  env = process.env,
  provenance = null,
  fetchImpl = globalThis.fetch,
  allowedHosts = ALLOWED_DOWNLOAD_HOSTS,
  log = () => {},
} = {}) {
  const pin = provenance ?? loadCamoufoxProvenance(root);
  const pinId = camoufoxPinId(pin);
  const expectedSha256 = pin?.asset?.sha256?.toLowerCase();
  const expectedSize = Number(pin?.asset?.size ?? 0) || null;
  const downloadUrl = pin?.asset?.url;
  if (!expectedSha256) throw new Error('Camoufox provenance is missing pinned asset.sha256');

  if (destDir && !path.isAbsolute(destDir)) {
    throw new Error(`--dest must be an absolute path: ${destDir}`);
  }
  const targetDir = destDir ? path.resolve(destDir) : defaultCamoufoxEngineDir(root, env, pin);

  if (existsSync(targetDir)) {
    if (await verifyInstalledCamoufox(targetDir, pin)) {
      return {
        status: 'already-installed',
        version: pinId,
        directory: targetDir,
        executablePath: path.join(targetDir, 'camoufox.exe'),
        sha256: expectedSha256,
      };
    }
    throw new Error(
      `Destination ${targetDir} already exists but is incomplete or does not match pinned Camoufox ${pinId}. `
      + 'Remove or move that directory manually before retrying setup.',
    );
  }

  if (zipPath) {
    if (!path.isAbsolute(zipPath)) throw new Error(`--zip must be an absolute path: ${zipPath}`);
    const zipStat = await stat(zipPath).catch(() => null);
    if (!zipStat?.isFile()) throw new Error(`Camoufox archive not found: ${zipPath}`);
  } else if (!downloadUrl) {
    throw new Error('Camoufox provenance is missing pinned asset.url; supply --zip <absolute path>');
  }

  const parentDir = path.dirname(targetDir);
  await mkdir(parentDir, { recursive: true });
  const lockFile = path.join(parentDir, `.setup-${pinId}.lock`);
  let lockHandle;
  try {
    lockHandle = await open(lockFile, 'wx');
    await lockHandle.writeFile(JSON.stringify({ pid: process.pid, pin: pinId, startedAt: new Date().toISOString() }));
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(`Another Camoufox setup is already running (lock: ${lockFile})`);
    }
    throw error;
  }

  const id = randomUUID();
  const tempZip = zipPath ? null : path.join(parentDir, `.download-${id}.zip`);
  const staging = path.join(parentDir, `.staging-${id}`);
  try {
    // Re-check after acquiring the lock in case a prior run finished cleanly.
    if (existsSync(targetDir)) {
      if (await verifyInstalledCamoufox(targetDir, pin)) {
        return {
          status: 'already-installed',
          version: pinId,
          directory: targetDir,
          executablePath: path.join(targetDir, 'camoufox.exe'),
          sha256: expectedSha256,
        };
      }
      throw new Error(`Destination ${targetDir} appeared during setup in an invalid state`);
    }

    const archivePath = zipPath ? path.resolve(zipPath) : tempZip;
    let verifiedSize;
    if (zipPath) {
      log(`Verifying local Camoufox archive: ${archivePath}`);
      const measured = await hashAndMeasureFile(archivePath);
      if (expectedSize && measured.size !== expectedSize) {
        throw new Error(`Local Camoufox archive size mismatch: expected ${expectedSize} bytes, got ${measured.size}`);
      }
      if (measured.sha256 !== expectedSha256) {
        throw new Error(`Local Camoufox archive SHA-256 mismatch: expected ${expectedSha256}, got ${measured.sha256}`);
      }
      verifiedSize = measured.size;
    } else {
      log(`Downloading Camoufox ${pinId} from ${downloadUrl}`);
      const downloaded = await downloadAndVerifyZip({
        url: downloadUrl,
        destZip: tempZip,
        expectedSize,
        expectedSha256,
        fetchImpl,
        allowedHosts,
        log,
      });
      verifiedSize = downloaded.size;
    }

    log('Validating archive entries before extraction...');
    const entries = runTar(['-t', '-f', archivePath], parentDir).split(/\r?\n/).filter(Boolean);
    const verbose = runTar(['-t', '-v', '-f', archivePath], parentDir).split(/\r?\n/).filter(Boolean);
    const { wrapperDir } = verifyZipEntries(entries, verbose);

    log(`Extracting Camoufox ${pinId} into staging directory...`);
    await mkdir(staging, { recursive: true });
    runTar(['-x', '-f', archivePath, '-C', staging], staging);

    let extractedRoot = staging;
    if (wrapperDir) {
      const inner = path.join(staging, wrapperDir);
      if (!existsSync(path.join(inner, 'camoufox.exe'))) {
        throw new Error(`Expected camoufox.exe inside wrapper directory ${wrapperDir}`);
      }
      extractedRoot = inner;
    }
    if (!existsSync(path.join(extractedRoot, 'camoufox.exe'))) {
      throw new Error('Extracted Camoufox archive is missing camoufox.exe');
    }

    const versionFile = path.join(extractedRoot, 'version.json');
    let existingMeta = {};
    if (existsSync(versionFile)) {
      try { existingMeta = JSON.parse(await readFile(versionFile, 'utf8')); } catch { existingMeta = {}; }
    }
    const versionMetadata = {
      ...existingMeta,
      version: pin.version,
      build: pin.build,
      asset_size: verifiedSize,
      sha256: expectedSha256,
      source: 'win-browser-setup',
      installed_at: new Date().toISOString(),
    };
    await writeFile(versionFile, `${JSON.stringify(versionMetadata, null, 2)}\n`);

    await rename(extractedRoot, targetDir);
    if (extractedRoot !== staging) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
    log(`Installed Camoufox ${pinId} at ${targetDir}`);

    return {
      status: 'installed',
      version: pinId,
      directory: targetDir,
      executablePath: path.join(targetDir, 'camoufox.exe'),
      sha256: expectedSha256,
      size: verifiedSize,
      source: zipPath ? 'local-zip' : 'download',
    };
  } finally {
    if (tempZip) await rm(tempZip, { force: true }).catch(() => {});
    if (existsSync(staging)) await rm(staging, { recursive: true, force: true }).catch(() => {});
    await lockHandle?.close().catch(() => {});
    await unlink(lockFile).catch(() => {});
  }
}
