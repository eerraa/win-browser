import path from 'node:path';
import { bridgeName } from '../shared/paths.mjs';
import { setupCamoufox } from './camoufox.mjs';

function parseArgs(argv) {
  let zipPath = null;
  let destDir = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--zip') {
      if (i + 1 >= argv.length) throw new Error('--zip requires an absolute file path');
      zipPath = argv[++i];
    } else if (arg === '--dest') {
      if (i + 1 >= argv.length) throw new Error('--dest requires an absolute directory path');
      destDir = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      return { help: true };
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { help: false, zipPath, destDir };
}

async function main() {
  const root = path.resolve(path.dirname(process.argv[1]), '..');
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(
      `Usage: ${bridgeName} --setup-camoufox [--zip <absolute-zip-path>] [--dest <absolute-dir>]\n`
      + 'Downloads (or verifies a local --zip of) the pinned Camoufox runtime using licenses/camoufox/provenance.json.\n',
    );
    return;
  }
  const result = await setupCamoufox({
    root,
    zipPath: parsed.zipPath,
    destDir: parsed.destDir,
    log: line => process.stderr.write(`${line}\n`),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch(error => {
  process.stderr.write(`Camoufox setup failed: ${error.message}\n`);
  process.exitCode = 1;
});
