import { readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';

async function parentOf(pid) {
  const status = await readFile('/proc/' + pid + '/status', 'utf8');
  return Number(/^PPid:\s+(\d+)$/m.exec(status)?.[1]);
}

export async function linuxProcesses(name, artifact, engineRoot) {
  const result = [];
  const bridge = path.join(artifact, 'bin', 'bridge');
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const image = await readlink('/proc/' + pid + '/exe');
      const matches = name === 'electron.exe' ? image === path.join(artifact, 'runtime', 'electron')
        : engineRoot && image.startsWith(engineRoot + path.sep) && /^camoufox(?:-bin)?$/.test(path.basename(image));
      if (!matches) continue;
      const args = (await readFile('/proc/' + pid + '/cmdline', 'utf8')).split('\0').filter(Boolean);
      const cwd = await readlink('/proc/' + pid + '/cwd');
      const parent = await parentOf(pid);
      let launcher = parent;
      if (await readlink('/proc/' + parent + '/exe') === bridge) launcher = await parentOf(parent);
      const entry = args.find(arg => /^app\/[a-z-]+\.cjs$/.test(arg));
      result.push({ ProcessId: Number(pid), ParentProcessId: launcher, CommandLine: args.join(' '),
        ...(entry ? { script: path.resolve(cwd, entry) } : {}), cwd });
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return result;
}
