import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import {
  DEFAULT_CAMOUFOX_PROVENANCE,
  analysisEnabled,
  authorityMode,
  automationMode,
  camoufoxExecutable,
  defaultCamoufoxEngineDir,
  engineMode,
  managedInstallHome,
  persistentProfilesEnabled,
  pluginData,
  resolveCamoufox,
} from '../../src/shared/paths.mjs';

const legacy = path.resolve('C:\\legacy-data');
const own = path.resolve('C:\\wb-data');
const PIN_SHA = DEFAULT_CAMOUFOX_PROVENANCE.asset.sha256;

test('analysis is opt-in only through the registration environment', () => {
  for (const env of [{}, { WB_ANALYSIS: '' }, { WB_ANALYSIS: '0' }]) assert.equal(analysisEnabled(env), false);
  assert.equal(analysisEnabled({ WB_ANALYSIS: '1' }), true);
  for (const value of ['true', ' 1', '2', 'off']) assert.throws(() => analysisEnabled({ WB_ANALYSIS: value }), /WB_ANALYSIS/);
});

test('connection authority is the sole mode; WB_AUTHORITY is optional and hook/unknown values fail closed', () => {
  assert.equal(authorityMode({}), 'connection');
  assert.equal(authorityMode({ WB_AUTHORITY: '' }), 'connection');
  assert.equal(authorityMode({ WB_AUTHORITY: 'connection' }), 'connection');
  assert.throws(() => authorityMode({ WB_AUTHORITY: 'hook' }), /WB_AUTHORITY=hook is no longer supported/);
  for (const value of ['Connection', 'none', 'hooks', ' connection']) {
    assert.throws(() => authorityMode({ WB_AUTHORITY: value }), /WB_AUTHORITY must be connection/, value);
  }
});

test('pluginData always requires an absolute WB_DATA_DIR and never falls back to MIXDOG_PLUGIN_DATA', () => {
  assert.equal(pluginData({ WB_DATA_DIR: own }), own);
  assert.equal(pluginData({ WB_AUTHORITY: 'connection', WB_DATA_DIR: own, MIXDOG_PLUGIN_DATA: legacy }), own);
  for (const env of [{}, { MIXDOG_PLUGIN_DATA: legacy }, { WB_AUTHORITY: 'connection' },
    { WB_AUTHORITY: 'connection', MIXDOG_PLUGIN_DATA: legacy }, { WB_DATA_DIR: 'relative\\data' }]) {
    assert.throws(() => pluginData(env), /WB_DATA_DIR must be an absolute directory/);
  }
  assert.throws(() => pluginData({ WB_AUTHORITY: 'hook', WB_DATA_DIR: own, MIXDOG_PLUGIN_DATA: legacy }), /WB_AUTHORITY=hook is no longer supported/);
  assert.throws(() => pluginData({ WB_AUTHORITY: 'other', WB_DATA_DIR: own }), /WB_AUTHORITY/);
  assert.equal(persistentProfilesEnabled({}), true);
  assert.equal(persistentProfilesEnabled({ WB_PERSISTENT_PROFILE: '1' }), true);
  assert.equal(persistentProfilesEnabled({ WB_PERSISTENT_PROFILE: '0' }), false);
  assert.equal(persistentProfilesEnabled({ WB_PERSISTENT_PROFILE: 'false' }), false);
});

test('automationMode is unset by default, accepts only standard or elevated, and fails closed on unknown values', () => {
  assert.equal(automationMode({}), null);
  assert.equal(automationMode({ WB_AUTOMATION_MODE: '' }), null);
  assert.equal(automationMode({ WB_AUTOMATION_MODE: 'standard' }), 'standard');
  assert.equal(automationMode({ WB_AUTOMATION_MODE: 'elevated' }), 'elevated');
  for (const value of ['Elevated', 'full', 'true', '1', ' elevated', 'unsafe']) {
    assert.throws(() => automationMode({ WB_AUTOMATION_MODE: value }), /WB_AUTOMATION_MODE must be standard or elevated/, value);
  }
});

test('engineMode is unset by default, accepts only camoufox or electron, and fails closed on unknown values', () => {
  assert.equal(engineMode({}), null);
  assert.equal(engineMode({ WB_ENGINE: '' }), null);
  assert.equal(engineMode({ WB_ENGINE: 'camoufox' }), 'camoufox');
  assert.equal(engineMode({ WB_ENGINE: 'electron' }), 'electron');
  for (const value of ['Camoufox', 'firefox', 'chromium', ' electron', '1']) {
    assert.throws(() => engineMode({ WB_ENGINE: value }), /WB_ENGINE must be camoufox or electron/, value);
  }
});

test('camoufoxExecutable resolves explicit WB_CAMOUFOX_PATH, bundled camoufox/, managed engines/, and legacy fallback with pin checks', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'wb-paths-cfx-'));
  try {
    // 1. Package-local bundled camoufox/
    const pkg = path.join(tmp, 'standalone', 'win-browser');
    const cfxDir = path.join(pkg, 'camoufox');
    mkdirSync(cfxDir, { recursive: true });
    const exe = path.join(cfxDir, 'camoufox.exe');
    writeFileSync(exe, 'stub');
    writeFileSync(path.join(cfxDir, 'version.json'), JSON.stringify({ version: '158.0.1', release: 'beta.41' }));

    const bundled = camoufoxExecutable(pkg, {});
    assert.equal(bundled.executablePath, exe);
    assert.equal(bundled.source, 'package');
    assert.equal(bundled.version, '158.0.1-beta.41');
    assert.equal(bundled.pinMatch, true);

    // 2. Explicit WB_CAMOUFOX_PATH accepts any version and reports pinMatch.
    const customDir = path.join(tmp, 'custom-cfx');
    mkdirSync(customDir, { recursive: true });
    const customExe = path.join(customDir, 'camoufox.exe');
    writeFileSync(customExe, 'stub');
    writeFileSync(path.join(customDir, 'version.json'), JSON.stringify({ version: '159.0', build: 'beta.43' }));
    const explicit = camoufoxExecutable(tmp, { WB_CAMOUFOX_PATH: customExe });
    assert.equal(explicit.executablePath, customExe);
    assert.equal(explicit.source, 'env');
    assert.equal(explicit.pinMatch, false);
    assert.throws(() => camoufoxExecutable(tmp, { WB_CAMOUFOX_PATH: 'relative\\camoufox.exe' }), /WB_CAMOUFOX_PATH must be an absolute path/);

    // 3. Managed single-root layout: <home>/versions/v0.8.0/win-browser → <home>/engines/camoufox/158.0.1-beta.41
    const home = path.join(tmp, 'Apps', 'win-browser');
    const managedPkg = path.join(home, 'versions', 'v0.8.0', 'win-browser');
    mkdirSync(managedPkg, { recursive: true });
    assert.equal(managedInstallHome(managedPkg), home);
    assert.equal(defaultCamoufoxEngineDir(managedPkg, {}), path.join(home, 'engines', 'camoufox', '158.0.1-beta.41'));

    // Missing runtime resolves cleanly to found:false with actionable setupCommand.
    const missing = resolveCamoufox(managedPkg, {});
    assert.equal(missing.found, false);
    assert.equal(missing.expectedVersion, '158.0.1-beta.41');
    assert.match(missing.setupCommand, /current[\\/]bin[\\/]bridge\.exe" --setup-camoufox$/);

    // Legacy fallback works when pinned version matches, and skips mismatched versions.
    const legacyDir = path.join(tmp, 'Apps', 'win-browser-runtime', 'camoufox');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(path.join(legacyDir, 'camoufox.exe'), 'legacy');
    writeFileSync(path.join(legacyDir, 'version.json'), JSON.stringify({ version: '159.0', build: 'beta.43' }));
    const skippedLegacy = resolveCamoufox(managedPkg, {});
    assert.equal(skippedLegacy.found, false);
    assert.equal(skippedLegacy.skipped.length, 1);

    writeFileSync(path.join(legacyDir, 'version.json'), JSON.stringify({ version: '158.0.1', build: 'beta.41', sha256: PIN_SHA }));
    const legacyHit = resolveCamoufox(managedPkg, {});
    assert.equal(legacyHit.found, true);
    assert.equal(legacyHit.source, 'legacy-shared-runtime');
    assert.equal(legacyHit.legacy, true);

    // Managed engine dir exists with bad/missing sha256 -> fails closed (never falls through to legacy).
    const managedEngine = path.join(home, 'engines', 'camoufox', '158.0.1-beta.41');
    mkdirSync(managedEngine, { recursive: true });
    writeFileSync(path.join(managedEngine, 'camoufox.exe'), 'managed');
    writeFileSync(path.join(managedEngine, 'version.json'), JSON.stringify({ version: '158.0.1', build: 'beta.41' }));
    const damaged = resolveCamoufox(managedPkg, {});
    assert.equal(damaged.found, false);
    assert.equal(damaged.damaged, true);

    // Valid managed engine dir takes priority over legacy.
    writeFileSync(path.join(managedEngine, 'version.json'), JSON.stringify({ version: '158.0.1', build: 'beta.41', sha256: PIN_SHA }));
    const managedHit = resolveCamoufox(managedPkg, {});
    assert.equal(managedHit.found, true);
    assert.equal(managedHit.source, 'managed-engine');
    assert.equal(managedHit.legacy, false);
    assert.equal(managedHit.pinMatch, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
