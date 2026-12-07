import { app, BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { BrowserHost } from '../../src/browser/electron/host.mjs';
import { FrameDriver } from '../../src/browser/electron/frames.mjs';
import { connectionPaths } from '../../src/shared/paths.mjs';
import { frameOf, menu, pageContents, toolbarPreloadPath } from './presentation.mjs';
import { runInspectionScenarios } from './inspection-scenarios.mjs';
import { runAnalysisScenarios } from './analysis-scenarios.mjs';

const root = process.argv[2];
const channel = randomUUID();
const paths = connectionPaths(root, channel);
app.setPath('userData', path.join(root, 'electron'));
app.on('window-all-closed', () => {});
const setMenu = BrowserWindow.prototype.setMenu;
BrowserWindow.prototype.setMenu = function(value) {
  this.__independentBrowserTestMenu = value;
  return setMenu.call(this, value);
};

app.whenReady().then(async () => {
  await mkdir(paths.directory, { recursive: true });
  const inspect = process.argv.includes('--inspection');
  const run = inspect ? runInspectionScenarios : runAnalysisScenarios;
  await run({ engine: 'electron', root, directory: paths.analysis, driver: FrameDriver, bodyMethod: 'devtoolsCommand',
    createHost: () => new BrowserHost({ dataRoot: root, dataDir: paths.directory, channel, toolbarPreloadPath,
      placementHelperPath: process.env.WB_INPUT_HELPER ?? path.resolve('build/native-consent.exe'),
      consentHelperPath: path.resolve('build/not-invoked.exe'), onRevokeConnection() {} }),
    control: (_host, _tabId, url, action) => menu(frameOf(pageContents(url)), action === 'resume' ? 'Resume automation' : 'Stop automation'),
  });
  console.log(inspect ? 'INSPECTION_PASSED' : 'ANALYSIS_CONTRACT_PASSED');
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
