import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const linux = process.platform === 'linux';
if ((!linux && process.platform !== 'win32') || process.arch !== 'x64') throw new Error('Native helpers require Windows or Linux x64');
const licenseRoot = process.argv[2];
if (!linux && !licenseRoot) throw new Error('Usage: node scripts/build-native.mjs <MinGW compiler licenses directory>');
const cc = linux ? 'cc' : 'g++';
const flags = linux ? ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror'] : ['-std=c++17', '-O2', '-static', '-municode'];
const sources = linux ? [['bridge-linux.c', 'bridge']] : [['consent.cpp', 'native-consent.exe'], ['bridge.cpp', 'bridge.exe']];
await mkdir(resolve(root, 'build'), { recursive: true });
for (const [source, output] of sources) {
  const result = spawnSync(cc, [
    ...flags, resolve(root, 'native', source), '-o', resolve(root, 'build', output), ...(source === 'consent.cpp' ? ['-lgdi32'] : []),
  ], { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
const output = resolve(root, 'build/licenses/native');
await mkdir(output, { recursive: true });
const texts = linux ? {} : {
  'gcc/COPYING3': 'GCC-GPL-3.0.txt',
  'gcc/COPYING.RUNTIME': 'GCC-runtime-exception-3.1.txt',
  'mingw-w64/COPYING.MinGW-w64-runtime.txt': 'MinGW-w64-runtime.txt',
  'winpthreads/COPYING': 'winpthreads.txt',
};
for (const [source, target] of Object.entries(texts)) {
  await copyFile(resolve(licenseRoot, source), resolve(output, target));
}
const compiler = spawnSync(cc, ['--version'], { encoding: 'utf8', windowsHide: true });
if (compiler.error || compiler.status !== 0) throw compiler.error ?? new Error('Compiler provenance query failed');
await writeFile(resolve(output, 'provenance.json'), JSON.stringify({
  compiler: compiler.stdout.split(/\r?\n/)[0],
  sources: sources.map(([source]) => 'native/' + source),
  flags,
  licenses: Object.values(texts),
}, null, 2));
console.log('Built ' + sources.map(([, output]) => output).join(', '));
