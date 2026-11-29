import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setupCamoufox, validateDownloadUrl, verifyZipEntries } from '../../src/setup/camoufox.mjs';

const TAR_EXE = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');

async function makeZipFixture(parent, zipName, files) {
  const src = path.join(parent, `src-${zipName}`);
  await mkdir(src, { recursive: true });
  const topNames = new Set();
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(src, ...rel.split('/'));
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
    topNames.add(rel.split('/')[0]);
  }
  const zipPath = path.join(parent, zipName);
  const res = spawnSync(TAR_EXE, ['-a', '-c', '-f', zipPath, ...topNames], { cwd: src, encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, res.stderr);
  const bytes = await readFile(zipPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { zipPath, size: bytes.length, sha256, bytes };
}

test('validateDownloadUrl allows only pinned HTTPS GitHub asset hosts', () => {
  assert.doesNotThrow(() => validateDownloadUrl('https://github.com/daijro/camoufox/releases/download/v158.0.1-beta.41/a.zip'));
  assert.doesNotThrow(() => validateDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/a.zip'));
  assert.doesNotThrow(() => validateDownloadUrl('https://release-assets.githubusercontent.com/a.zip'));
  assert.throws(() => validateDownloadUrl('http://github.com/a.zip'), /must use HTTPS/);
  assert.throws(() => validateDownloadUrl('https://evil.example/a.zip'), /Disallowed Camoufox download host/);
});

test('verifyZipEntries rejects traversal, absolute paths, ADS, reserved names, case collisions and links', () => {
  assert.deepEqual(verifyZipEntries(['camoufox.exe', 'browser/omni.ja'], ['-rw-rw-rw- 0 0 0 10 Jan 1 00:00 camoufox.exe']), {
    fileCount: 2,
    wrapperDir: null,
  });
  assert.deepEqual(verifyZipEntries(['camoufox/', 'camoufox/camoufox.exe', 'camoufox/xul.dll']), {
    fileCount: 2,
    wrapperDir: 'camoufox',
  });
  assert.throws(() => verifyZipEntries(['../camoufox.exe']), /path traversal/);
  assert.throws(() => verifyZipEntries(['/camoufox.exe']), /absolute path/);
  assert.throws(() => verifyZipEntries(['C:/camoufox.exe']), /absolute path/);
  assert.throws(() => verifyZipEntries(['camoufox.exe:stream']), /NTFS stream/);
  assert.throws(() => verifyZipEntries(['camoufox.exe', 'sub/CON.txt']), /reserved Windows device name/);
  assert.throws(() => verifyZipEntries(['camoufox.exe', 'Foo.dll', 'foo.dll']), /case-colliding/);
  assert.throws(() => verifyZipEntries(['camoufox.exe'], ['lrwxrwxrwx 0 0 0 0 Jan 1 00:00 camoufox.exe -> other']), /unsupported type 'l'/);
  assert.throws(() => verifyZipEntries(['readme.txt']), /does not contain camoufox\.exe/);
});

test('setupCamoufox verifies SHA-256 and size, installs atomically, and reuses an intact install idempotently', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wb-setup-cfx-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const fixture = await makeZipFixture(tmp, 'camoufox.zip', {
    'camoufox.exe': 'fake-camoufox-binary',
    'defaults/pref/local.js': '// pref',
  });
  const provenance = {
    version: '158.0.1',
    build: 'beta.41',
    asset: {
      name: 'camoufox.zip',
      url: 'https://github.com/daijro/camoufox/releases/download/v158.0.1-beta.41/camoufox.zip',
      size: fixture.size,
      sha256: fixture.sha256,
    },
  };
  const destDir = path.join(tmp, 'engines', 'camoufox', '158.0.1-beta.41');

  // Bad hash refuses before extraction.
  await assert.rejects(
    setupCamoufox({
      zipPath: fixture.zipPath,
      destDir,
      provenance: { ...provenance, asset: { ...provenance.asset, sha256: '0'.repeat(64) } },
    }),
    /SHA-256 mismatch/,
  );
  assert.equal(existsSync(destDir), false);

  // Bad size refuses before extraction.
  await assert.rejects(
    setupCamoufox({
      zipPath: fixture.zipPath,
      destDir,
      provenance: { ...provenance, asset: { ...provenance.asset, size: fixture.size + 1 } },
    }),
    /size mismatch/,
  );
  assert.equal(existsSync(destDir), false);

  // Valid local ZIP installs cleanly and writes verified version.json.
  const first = await setupCamoufox({ zipPath: fixture.zipPath, destDir, provenance });
  assert.equal(first.status, 'installed');
  assert.equal(first.version, '158.0.1-beta.41');
  assert.equal(first.sha256, fixture.sha256);
  assert.equal(await readFile(path.join(destDir, 'camoufox.exe'), 'utf8'), 'fake-camoufox-binary');
  const meta = JSON.parse(await readFile(path.join(destDir, 'version.json'), 'utf8'));
  assert.equal(meta.version, '158.0.1');
  assert.equal(meta.build, 'beta.41');
  assert.equal(meta.sha256, fixture.sha256);
  assert.equal(meta.source, 'win-browser-setup');

  // Second call is idempotent.
  const second = await setupCamoufox({ zipPath: fixture.zipPath, destDir, provenance });
  assert.equal(second.status, 'already-installed');

  // Damaged destination fails closed and is never overwritten.
  const damagedDir = path.join(tmp, 'engines', 'camoufox', 'damaged');
  await mkdir(damagedDir, { recursive: true });
  await writeFile(path.join(damagedDir, 'keep.txt'), 'untrusted');
  await assert.rejects(
    setupCamoufox({ zipPath: fixture.zipPath, destDir: damagedDir, provenance }),
    /already exists but is incomplete or does not match/,
  );
  assert.equal(await readFile(path.join(damagedDir, 'keep.txt'), 'utf8'), 'untrusted');
});

test('setupCamoufox downloads across allowed HTTPS redirect, flattens wrapped archive, and rejects disallowed redirect hosts', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wb-setup-dl-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const fixture = await makeZipFixture(tmp, 'wrapped.zip', {
    'camoufox-dist/camoufox.exe': 'wrapped-camoufox-bin',
    'camoufox-dist/xul.dll': 'xul',
  });
  const provenance = {
    version: '158.0.1',
    build: 'beta.41',
    asset: {
      name: 'wrapped.zip',
      url: 'https://github.com/daijro/camoufox/releases/download/v158.0.1-beta.41/wrapped.zip',
      size: fixture.size,
      sha256: fixture.sha256,
    },
  };

  // Disallowed redirect host is rejected.
  const evilFetch = async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/wrapped.zip' } });
  await assert.rejects(
    setupCamoufox({ destDir: path.join(tmp, 'evil'), provenance, fetchImpl: evilFetch }),
    /Disallowed Camoufox download host/,
  );

  // Allowed GitHub redirect downloads, verifies, flattens wrapper dir, and installs.
  const goodFetch = async url => {
    if (url.startsWith('https://github.com/')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://release-assets.githubusercontent.com/camoufox/wrapped.zip' },
      });
    }
    return new Response(fixture.bytes, {
      status: 200,
      headers: { 'content-length': String(fixture.size) },
    });
  };
  const destDir = path.join(tmp, 'engines', 'camoufox', '158.0.1-beta.41');
  const result = await setupCamoufox({ destDir, provenance, fetchImpl: goodFetch });
  assert.equal(result.status, 'installed');
  assert.equal(result.source, 'download');
  assert.equal(await readFile(path.join(destDir, 'camoufox.exe'), 'utf8'), 'wrapped-camoufox-bin');
});
