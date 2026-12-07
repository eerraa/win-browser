import { constants } from 'node:fs';
import { open, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';

const O_PATH_LINUX_X64 = 0o10000000;
const localTypes = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'tmpfs', 'ramfs', 'overlay', 'zfs']);

export async function linuxUploadFile(file) {
  if (typeof file !== 'string' || file.includes('\0') || !file.startsWith('/') || file.startsWith('//')
    || path.posix.normalize(file) !== file || /^\/(?:dev|proc|sys)(?:\/|$)/.test(file)) return null;
  const mounts = await readFile('/proc/self/mountinfo', 'utf8');
  let found = false;
  for (const row of mounts.trimEnd().split('\n')) {
    const [info, fs] = row.split(' - ');
    const mount = info.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
    if (mount !== '/' && file !== mount && !file.startsWith(mount + '/')) continue;
    if (!fs || !localTypes.has(fs.split(' ')[0])) return null;
    found = true;
  }
  if (!found) return null;
  const parts = file.slice(1).split('/');
  let handle = await open('/', constants.O_DIRECTORY | O_PATH_LINUX_X64);
  try {
    for (const [index, part] of parts.entries()) {
      const flags = constants.O_NOFOLLOW | O_PATH_LINUX_X64;
      const next = await open('/proc/self/fd/' + handle.fd + '/' + part, index + 1 === parts.length ? flags : flags | constants.O_DIRECTORY);
      await handle.close();
      handle = next;
    }
    const info = await handle.stat();
    return info.isFile() && info.nlink === 1 && await readlink('/proc/self/fd/' + handle.fd) === file ? file : null;
  } finally { await handle.close(); }
}
