import { mkdtemp, link, unlink, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function publishNewFile(output, result) {
  const directory = await mkdtemp(path.join(path.dirname(output), '.wb-capture-'));
  const temporary = path.join(directory, 'payload');
  try {
    await writeFile(temporary, result, { mode: 0o600, flag: 'wx' });
    await link(temporary, output);
  } finally {
    try { await unlink(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await rmdir(directory);
  }
}
