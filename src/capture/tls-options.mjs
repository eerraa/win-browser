import path from 'node:path';
import { readOperatorFile } from '../browser/common/operator-files.mjs';

export async function readTlsFile(filename) {
  if (!path.isAbsolute(filename)) throw new Error('TLS material requires an absolute local path');
  const { input } = await readOperatorFile(path.dirname(filename), path.basename(filename), 65536);
  if (!input?.length) throw new Error('TLS file unavailable');
  return input;
}
