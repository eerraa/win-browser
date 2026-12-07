import { mkdtemp, link, unlink, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter } from '@zip.js/zip.js/lib/zip-core-native.js';
import { readOperatorFile } from '../browser/analysis/operator-files.mjs';

const LIMIT = 32 * 1024 * 1024;
const ZIP_LIMIT = LIMIT + 1024 * 1024;
const types = new Set(['.har', '.saz']);

async function seal(bytes, extension, password) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  await writer.add('session' + extension, new Uint8ArrayReader(bytes), { rawPassword: password, encryptionStrength: 3 });
  return writer.close();
}

async function unseal(bytes, extension, password) {
  const reader = new ZipReader(new Uint8ArrayReader(bytes), { useWebWorkers: false });
  try {
    let session;
    for await (const entry of reader.getEntriesGenerator()) {
      if (session || entry.filename !== 'session' + extension || !entry.encrypted || entry.extraFieldAES?.strength !== 3
        || entry.directory || entry.uncompressedSize > LIMIT) throw new Error('Unexpected archive member');
      session = entry;
    }
    if (!session) throw new Error('No session');
    const restored = Buffer.alloc(session.uncompressedSize);
    let size = 0;
    await session.getData(new WritableStream({
      write(chunk) {
        if (size + chunk.byteLength > restored.length) throw new Error('Session exceeds declared size');
        restored.set(chunk, size);
        size += chunk.byteLength;
      },
    }), { rawPassword: password, checkSignature: true, checkOverlappingEntry: true, useWebWorkers: false });
    if (size !== restored.length) throw new Error('Incomplete session');
    return restored;
  } finally {
    await reader.close();
  }
}

export async function sessionFile(op, source, destination, password) {
  if (!['seal', 'open'].includes(op) || !password?.length) throw new Error('Invalid session operation');
  const input = path.resolve(source), output = path.resolve(destination);
  const extension = path.extname(op === 'seal' ? input : output).toLowerCase();
  if (!types.has(extension) || path.extname(op === 'seal' ? output : input).toLowerCase() !== '.zip') {
    throw new Error('Expected a HAR or SAZ session and a ZIP archive');
  }
  const { input: bytes } = await readOperatorFile(path.dirname(input), path.basename(input), op === 'seal' ? LIMIT : ZIP_LIMIT);
  if (!bytes) throw new Error('Session unavailable or over limit');
  const result = op === 'seal' ? await seal(bytes, extension, password) : await unseal(bytes, extension, password);
  const directory = await mkdtemp(path.join(path.dirname(output), '.wb-archive-'));
  const temporary = path.join(directory, 'payload');
  try {
    await writeFile(temporary, result, { mode: 0o600, flag: 'wx' });
    await link(temporary, output);
  } finally {
    try { await unlink(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await rmdir(directory);
  }
}
