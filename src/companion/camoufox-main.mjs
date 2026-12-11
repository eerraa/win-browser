import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { CamoufoxHost } from '../browser/camoufox/host.mjs';
import { resolveAutomationMode } from '../shared/preferences.mjs';
import { automationMode, camoufoxExecutable, connectionPaths, persistentProfilesEnabled, pluginData, validChannel } from '../shared/paths.mjs';
import { fatalLifecycle, fenceRecovery, lifecyclePaths, recordLifecycle } from '../shared/lifecycle.mjs';
import { createCompanionServer } from './server.mjs';

const root = path.resolve(path.dirname(process.argv[1]), '..');
const channel = process.env.WB_CHANNEL;
const key = process.env.WB_IPC_KEY;
const lazyInit = process.env.WB_LAZY_INIT === '1';
const dataRoot = pluginData();
const envAutomationMode = automationMode();
const paths = connectionPaths(dataRoot, channel);
mkdirSync(paths.directory, { recursive: true });
const lifecycle = lifecyclePaths(paths.directory);
const fenceCrashRecovery = fenceRecovery(lifecycle.permit);
const onLifecycle = stage => {
  if (stage === 'termination') fenceCrashRecovery();
  recordLifecycle(lifecycle.journal, 'companion', stage, { pid: process.pid });
};
process.on('uncaughtExceptionMonitor', (error, origin) => fatalLifecycle(lifecycle.journal, error, origin));

const camoufox = camoufoxExecutable(root);
const headless = process.env.WB_HEADLESS === '1' || process.env.WB_HEADLESS === 'true';
const usePersistent = persistentProfilesEnabled();
const profilesRoot = path.join(dataRoot, 'profiles');

const server = createCompanionServer({
  root,
  channel,
  key,
  pipe: paths.pipe,
  dataRoot,
  lazyInit,
  onLifecycle,
  onExit: code => process.exit(code),
  buildHost: ({ policy, prefs, connectionId = null, browserGeneration }) => {
    const resolvedMode = resolveAutomationMode({ envMode: envAutomationMode, policy, prefs });
    return new CamoufoxHost({
      dataDir: paths.directory,
      channel,
      dataRoot,
      connectionId: validChannel(connectionId) ? connectionId : null,
      profilesRoot,
      persistentProfilesEnabled: usePersistent,
      executablePath: camoufox.executablePath,
      camoufoxVersion: camoufox.version,
      policy,
      automationMode: resolvedMode.mode,
      automationModeSource: resolvedMode.source,
      automationModePinned: resolvedMode.pinned,
      automationPreferenceReason: resolvedMode.preferenceReason,
      placementHelperPath: process.platform === 'win32' ? path.join(root, 'bin', 'native-consent.exe') : null,
      headless,
      onRevokeConnection: () => server.terminate('permission-revocation'),
      browserGeneration,
      fenceCrashRecovery,
      onBrowserLifecycle: (stage, fields) => recordLifecycle(lifecycle.journal, 'browser', stage, fields),
    });
  },
});

server.start().catch(error => {
  fatalLifecycle(lifecycle.journal, error, 'startup');
  process.stderr.write(`${error.stack ?? error}\n`);
  process.exit(1);
});
