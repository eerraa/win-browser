import { lstat, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';

const unixRoot = () => '/tmp/win-browser-' + process.getuid();

export function localEndpoint(digest) {
  return process.platform === 'win32' ? '\\\\.\\pipe\\independent-browser-' + digest : unixRoot() + '/' + digest + '.sock';
}

export async function prepareLocalEndpoint(endpoint) {
  if (process.platform === 'win32') return;
  const root = unixRoot();
  if (path.dirname(endpoint) !== root || !/^[0-9a-f]{32}\.sock$/.test(path.basename(endpoint))) {
    throw new Error('Invalid companion socket location');
  }
  const temp = await stat('/tmp');
  if (!temp.isDirectory() || temp.uid !== 0 || ((temp.mode & 0o022) && !(temp.mode & 0o1000))) {
    throw new Error('The companion socket needs a protected system temporary directory');
  }
  try { await mkdir(root, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    throw new Error('The companion socket directory must be private and owned by this user');
  }
}
