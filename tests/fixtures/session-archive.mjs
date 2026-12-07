import { ZipWriter, Uint8ArrayWriter, TextReader } from '@zip.js/zip.js/lib/zip-core-native.js';

export async function sessionArchive(files, options = {}) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  for (const [name, text] of Object.entries(files)) await writer.add(name, new TextReader(text), options);
  return Buffer.from(await writer.close());
}
