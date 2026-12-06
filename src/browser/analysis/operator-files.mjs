import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

const normalize = filename => process.platform === 'win32' ? filename.toLowerCase() : filename;
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const regular = stat => stat.isFile() && stat.nlink === 1n;
const stable = (a, b) => same(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

export async function readOperatorFile(directory, name, maxBytes, check = () => {}) {
  const filename = path.join(directory, name);
  const ensurePath = async candidate => {
    const resolved = await realpath(candidate);
    check();
    if (normalize(resolved) !== normalize(candidate)) throw new Error('Unexpected real path');
  };
  let file;
  try {
    const directoryBefore = await lstat(directory, { bigint: true });
    check();
    if (!directoryBefore.isDirectory()) return { status: 'unavailable' };
    await ensurePath(directory);
    const before = await lstat(filename, { bigint: true });
    check();
    if (!regular(before)) return { status: 'unavailable' };
    if (before.size > BigInt(maxBytes)) return { status: 'over-limit' };
    file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    check();
    const opened = await file.stat({ bigint: true });
    check();
    if (!regular(opened) || !stable(before, opened)) return { status: 'unavailable' };
    await ensurePath(filename);
    const input = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < input.length) {
      const { bytesRead } = await file.read(input, offset, Math.min(65536, input.length - offset), offset);
      check();
      if (!bytesRead) return { status: 'unavailable' };
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    check();
    const named = await lstat(filename, { bigint: true });
    check();
    const directoryAfter = await lstat(directory, { bigint: true });
    check();
    await ensurePath(filename);
    return stable(opened, after) && regular(after) && regular(named) && stable(opened, named)
      && directoryAfter.isDirectory() && same(directoryBefore, directoryAfter)
      ? { input } : { status: 'unavailable' };
  } catch {
    check();
    return { status: 'unavailable' };
  } finally {
    await file?.close();
    check();
  }
}
