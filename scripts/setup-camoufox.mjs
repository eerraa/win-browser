import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupCamoufox } from '../src/setup/camoufox.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let zipPath = null;
let destDir = null;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--zip' && i + 1 < args.length) zipPath = args[++i];
  else if (args[i] === '--dest' && i + 1 < args.length) destDir = args[++i];
  else throw new Error(`Usage: node scripts/setup-camoufox.mjs [--zip <abs-zip>] [--dest <abs-dir>]`);
}

const result = await setupCamoufox({
  root,
  zipPath,
  destDir,
  log: line => process.stderr.write(`${line}\n`),
});
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
