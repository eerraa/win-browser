import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CURRENT,
  ENGINES_DIR,
  HOME,
  LEGACY_RUNTIME,
  LEGACY_VERSIONS,
  VERSIONS_DIR,
  install,
} from '../../scripts/install-local.mjs';
import { DEFAULT_CAMOUFOX_PROVENANCE } from '../../src/shared/paths.mjs';

const PIN_ID = `${DEFAULT_CAMOUFOX_PROVENANCE.version}-${DEFAULT_CAMOUFOX_PROVENANCE.build}`;
const PIN_SHA = DEFAULT_CAMOUFOX_PROVENANCE.asset.sha256;

// A release folder as `package:clean --release` lays it out, with a few files.
async function release(parent, version, files = { 'bin/bridge.exe': `bridge ${version}`, 'browser-policy.json': `{"version":1,"mode":"delegated","release":"${version}"}` }) {
  const directory = path.join(parent, `release-v${version}`);
  const sums = [];
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(directory, 'win-browser', name)), { recursive: true });
    await writeFile(path.join(directory, 'win-browser', name), content);
    sums.push(`${createHash('sha256').update(content).digest('hex')}  win-browser/${name}`);
  }
  await writeFile(path.join(directory, 'release.json'), JSON.stringify({ version }));
  await writeFile(path.join(directory, `win-browser-v${version}-files.sha256`), sums.join('\n') + '\n');
  return directory;
}

async function workspace(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'browser-install-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, root: path.join(directory, 'Apps') };
}

const idle = () => [];
const homeOf = root => path.join(root, HOME);
const currentOf = root => path.join(root, HOME, CURRENT);
const resolved = async root => (await realpath(currentOf(root))).toLowerCase();
const installed = (root, version) => path.join(root, HOME, VERSIONS_DIR, `v${version}`, 'win-browser');

test('first install creates single-root win-browser home and points current junction at verified version', async t => {
  const { directory, root } = await workspace(t);
  const result = await install({ root, release: await release(directory, '1.0.0'), running: idle });
  assert.equal(result.copied, true);
  assert.equal(result.previous, null);
  assert.equal(result.migratedFromLegacy, false);
  assert.equal((await lstat(homeOf(root))).isSymbolicLink(), false, 'home is a real directory');
  assert.ok((await lstat(currentOf(root))).isSymbolicLink(), 'current is a junction');
  assert.equal(await resolved(root), installed(root, '1.0.0').toLowerCase());
  assert.equal(await readFile(path.join(currentOf(root), 'bin', 'bridge.exe'), 'utf8'), 'bridge 1.0.0');
  assert.deepEqual(await readdir(root), [HOME], 'only a single win-browser directory sits in the install root');
});

test('a newer install switches current junction and removes an idle earlier version', async t => {
  const { directory, root } = await workspace(t);
  await install({ root, release: await release(directory, '1.0.0'), running: idle });
  const result = await install({ root, release: await release(directory, '1.0.1'), running: idle });
  assert.equal(result.previous.toLowerCase(), installed(root, '1.0.0').toLowerCase());
  assert.deepEqual(result.pruned, ['v1.0.0']);
  assert.equal(await resolved(root), installed(root, '1.0.1').toLowerCase());
  assert.deepEqual(await readdir(path.join(homeOf(root), VERSIONS_DIR)), ['v1.0.1']);
  assert.deepEqual(await readdir(root), [HOME], 'no temporary link or sibling clutter is left');
});

test('an earlier version that still runs a process is kept for that process', async t => {
  const { directory, root } = await workspace(t);
  await install({ root, release: await release(directory, '1.0.0'), running: idle });
  const runningOld = () => [path.join(installed(root, '1.0.0'), 'bin', 'bridge.exe').toLowerCase()];
  const result = await install({ root, release: await release(directory, '1.0.1'), running: runningOld });
  assert.deepEqual(result.inUse, ['v1.0.0']);
  assert.equal(await readFile(path.join(installed(root, '1.0.0'), 'bin', 'bridge.exe'), 'utf8'), 'bridge 1.0.0');
  assert.equal(await resolved(root), installed(root, '1.0.1').toLowerCase(), 'new connections still start the new version');
  const later = await install({ root, release: await release(directory, '1.0.1'), running: idle });
  assert.equal(later.copied, false, 'an intact installed version is reused');
  assert.deepEqual(later.pruned, ['v1.0.0'], 'a later install removes it once idle');
});

test('a release whose files differ from its digests is refused before anything changes', async t => {
  const { directory, root } = await workspace(t);
  await install({ root, release: await release(directory, '1.0.0'), running: idle });
  const tampered = await release(directory, '1.0.1');
  await writeFile(path.join(tampered, 'win-browser', 'bin', 'bridge.exe'), 'changed');
  await assert.rejects(install({ root, release: tampered, running: idle }), /differs from the release/);
  const extra = await release(directory, '1.0.2');
  await writeFile(path.join(extra, 'win-browser', 'unlisted.txt'), 'x');
  await assert.rejects(install({ root, release: extra, running: idle }), /exactly the release files/);
  assert.equal(await resolved(root), installed(root, '1.0.0').toLowerCase());
  assert.deepEqual(await readdir(path.join(homeOf(root), VERSIONS_DIR)), ['v1.0.0']);
});

test('an unrelated real folder at win-browser is never replaced', async t => {
  const { directory, root } = await workspace(t);
  await mkdir(homeOf(root), { recursive: true });
  await writeFile(path.join(homeOf(root), 'keep.txt'), 'user data');
  await assert.rejects(install({ root, release: await release(directory, '1.0.0'), running: idle }), /not a managed win-browser install/);
  assert.equal(await readFile(path.join(homeOf(root), 'keep.txt'), 'utf8'), 'user data');
});

test('verified Camoufox engine installs under win-browser/engines/camoufox/<pin> and is reused across upgrades', async t => {
  const { directory, root } = await workspace(t);
  const cfxSrc = path.join(directory, 'camoufox-src');
  await mkdir(cfxSrc, { recursive: true });
  await writeFile(path.join(cfxSrc, 'camoufox.exe'), 'cfx-bin');
  await writeFile(path.join(cfxSrc, 'version.json'), JSON.stringify({ version: '158.0.1', build: 'beta.41', sha256: PIN_SHA }));

  const first = await install({ root, release: await release(directory, '1.0.0'), running: idle, camoufoxSource: cfxSrc });
  const expectedEngine = path.join(homeOf(root), ENGINES_DIR, 'camoufox', PIN_ID);
  assert.equal(first.sharedCamoufox, expectedEngine);
  assert.equal(await readFile(path.join(expectedEngine, 'camoufox.exe'), 'utf8'), 'cfx-bin');

  // Unverified source without sha256 is refused.
  const badSrc = path.join(directory, 'camoufox-bad');
  await mkdir(badSrc, { recursive: true });
  await writeFile(path.join(badSrc, 'camoufox.exe'), 'bad');
  await writeFile(path.join(badSrc, 'version.json'), JSON.stringify({ version: '158.0.1', build: 'beta.41' }));
  await assert.rejects(
    install({ root: path.join(directory, 'OtherApps'), release: await release(directory, '1.0.2'), running: idle, camoufoxSource: badSrc }),
    /does not contain verified pinned Camoufox/,
  );

  // Upgrading to 1.0.1 reuses the single versioned engine without touching the verified version folder.
  const second = await install({ root, release: await release(directory, '1.0.1'), running: idle, camoufoxSource: cfxSrc });
  assert.equal(second.sharedCamoufox, expectedEngine);
  assert.equal(second.camoufoxEngine.status, 'reused');
  assert.deepEqual(second.pruned, ['v1.0.0']);
  assert.equal(await readFile(path.join(expectedEngine, 'camoufox.exe'), 'utf8'), 'cfx-bin');
});

test('migrates legacy v0.7.0 junction layout safely while live processes run, adopting Camoufox via hard links and pruning once idle', async t => {
  const { directory, root } = await workspace(t);
  const sharedElectron = 'electron-44.9.1-payload'.repeat(1024);

  // Construct legacy v0.7.0 layout:
  //   Apps/win-browser -> Apps/win-browser-versions/v0.7.0/win-browser
  //   Apps/win-browser-versions/v0.6.11/win-browser (idle)
  //   Apps/win-browser-runtime/camoufox (pinned 158.0.1-beta.41)
  const legacyV7 = path.join(root, LEGACY_VERSIONS, 'v0.7.0', 'win-browser');
  const legacyV6 = path.join(root, LEGACY_VERSIONS, 'v0.6.11', 'win-browser');
  const legacyCfx = path.join(root, LEGACY_RUNTIME, 'camoufox');
  await mkdir(path.join(legacyV7, 'runtime'), { recursive: true });
  await mkdir(path.join(legacyV7, 'bin'), { recursive: true });
  await mkdir(legacyV6, { recursive: true });
  await mkdir(legacyCfx, { recursive: true });
  await writeFile(path.join(legacyV7, 'bin', 'bridge.exe'), 'bridge 0.7.0');
  await writeFile(path.join(legacyV7, 'runtime', 'electron.exe'), sharedElectron);
  await writeFile(path.join(legacyCfx, 'camoufox.exe'), 'camoufox-158-bin');
  await writeFile(path.join(legacyCfx, 'version.json'), JSON.stringify({ version: '158.0.1', build: 'beta.41', sha256: PIN_SHA }));
  await symlink(legacyV7, homeOf(root), 'junction');

  const rel8 = await release(directory, '0.8.0', {
    'bin/bridge.exe': 'bridge 0.8.0',
    'browser-policy.json': '{"version":1,"release":"0.8.0"}',
    'runtime/electron.exe': sharedElectron,
  });

  // Live v0.7.0 Electron process is still running during migration.
  const runningV7 = () => [path.join(legacyV7, 'runtime', 'electron.exe').toLowerCase()];
  const migrated = await install({ root, release: rel8, running: runningV7 });

  assert.equal(migrated.migratedFromLegacy, true);
  assert.equal(migrated.previous.toLowerCase(), legacyV7.toLowerCase());
  assert.equal(await resolved(root), installed(root, '0.8.0').toLowerCase());
  assert.equal(migrated.hardLinkedFiles, 1, 'Electron runtime deduplicated from legacy v0.7.0');
  assert.deepEqual(migrated.legacyPruned, ['v0.6.11']);
  assert.deepEqual(migrated.legacyInUse, ['v0.7.0']);
  assert.equal(migrated.legacyRuntimeRemoved, undefined, 'legacy win-browser-runtime stays while v0.7.0 is in use');

  // Camoufox adopted via NTFS hard links (same inode) while legacy copy stays intact for live v0.7.0!
  const adoptedCfx = path.join(homeOf(root), ENGINES_DIR, 'camoufox', PIN_ID, 'camoufox.exe');
  assert.equal(migrated.camoufoxEngine.status, 'legacy-adopted');
  const stOldCfx = await stat(path.join(legacyCfx, 'camoufox.exe'), { bigint: true });
  const stNewCfx = await stat(adoptedCfx, { bigint: true });
  assert.equal(stOldCfx.ino, stNewCfx.ino, 'adopted Camoufox shares NTFS inode with legacy copy');
  assert.equal(await readFile(path.join(legacyCfx, 'camoufox.exe'), 'utf8'), 'camoufox-158-bin');

  // Once v0.7.0 exits, a follow-up install removes legacy versions & legacy runtime while keeping new engines intact.
  const cleanup = await install({ root, release: rel8, running: idle });
  assert.equal(cleanup.copied, false);
  assert.deepEqual(cleanup.legacyPruned, ['v0.7.0']);
  assert.equal(cleanup.legacyRuntimeRemoved, true);
  assert.deepEqual(await readdir(root), [HOME], 'legacy sibling directories are gone once idle');
  assert.equal(await readFile(adoptedCfx, 'utf8'), 'camoufox-158-bin');
});

test('side-by-side upgrade deduplicates byte-identical runtime files via NTFS hard links while preserving independence when older version is pruned', async t => {
  const { directory, root } = await workspace(t);
  const sharedElectron = 'electron-44.9.1-binary-payload'.repeat(1024);
  const rel1 = await release(directory, '1.0.0', {
    'bin/bridge.exe': 'bridge 1.0.0',
    'browser-policy.json': '{"version":1,"release":"1.0.0"}',
    'runtime/electron.exe': sharedElectron,
    'runtime/icudtl.dat': 'icu-data-identical',
  });
  const rel2 = await release(directory, '1.0.1', {
    'bin/bridge.exe': 'bridge 1.0.1',
    'browser-policy.json': '{"version":1,"release":"1.0.1"}',
    'runtime/electron.exe': sharedElectron,
    'runtime/icudtl.dat': 'icu-data-identical',
  });

  const first = await install({ root, release: rel1, running: idle });
  assert.equal(first.copiedFiles, 4);
  assert.equal(first.hardLinkedFiles, 0);

  const runningOld = () => [path.join(installed(root, '1.0.0'), 'bin', 'bridge.exe').toLowerCase()];
  const second = await install({ root, release: rel2, running: runningOld });
  assert.deepEqual(second.inUse, ['v1.0.0']);
  assert.equal(second.hardLinkedFiles, 2, 'unchanged runtime files are hard-linked from verified v1.0.0');
  assert.equal(second.copiedFiles, 2, 'changed app files are freshly copied');
  assert.ok(second.savedBytes >= Buffer.byteLength(sharedElectron));

  const st1 = await stat(path.join(installed(root, '1.0.0'), 'runtime', 'electron.exe'), { bigint: true });
  const st2 = await stat(path.join(installed(root, '1.0.1'), 'runtime', 'electron.exe'), { bigint: true });
  assert.equal(st1.ino, st2.ino, 'identical runtime file shares the same NTFS inode across side-by-side versions');
  assert.equal((await lstat(path.join(installed(root, '1.0.1'), 'runtime'))).isSymbolicLink(), false, 'runtime stays a real directory, not a junction');

  const stBridge1 = await stat(path.join(installed(root, '1.0.0'), 'bin', 'bridge.exe'), { bigint: true });
  const stBridge2 = await stat(path.join(installed(root, '1.0.1'), 'bin', 'bridge.exe'), { bigint: true });
  assert.notEqual(stBridge1.ino, stBridge2.ino, 'changed files remain distinct inodes');

  const third = await install({ root, release: rel2, running: idle });
  assert.deepEqual(third.pruned, ['v1.0.0']);
  assert.equal(await readFile(path.join(installed(root, '1.0.1'), 'runtime', 'electron.exe'), 'utf8'), sharedElectron);
});
