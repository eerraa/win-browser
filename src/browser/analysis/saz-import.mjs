import { ZipReader, Uint8ArrayReader } from '@zip.js/zip.js/lib/zip-core-native.js';
import { fail } from '../../shared/contract.mjs';
import { CASE_LIMITS as C } from '../../shared/analysis/contract.mjs';
import { exportUrl, HTTP_PROTOCOLS } from '../devtools/evidence.mjs';

const HEADER_LINE = 8192;
const ARCHIVE_BYTES = 8 * 1024 * 1024;
const invalid = () => fail('OPERATOR_FILE_INVALID', 'Invalid or unsupported SAZ HTTP session');
const overLimit = () => fail('ANALYSIS_LIMIT', 'SAZ exceeds the archive import budget');

async function startLine(entry, budget) {
  if (entry.encrypted || entry.directory) invalid();
  if (entry.uncompressedSize > budget.left) overLimit();
  const line = Buffer.alloc(HEADER_LINE);
  let size = 0, ended = false, total = 0;
  const stream = new WritableStream({
    write(chunk) {
      total += chunk.byteLength;
      budget.left -= chunk.byteLength;
      if (budget.left < 0) overLimit();
      if (ended) return;
      const end = chunk.indexOf(10);
      const length = end < 0 ? chunk.byteLength : end;
      if (size + length > line.length) invalid();
      line.set(chunk.subarray(0, length), size);
      size += length;
      ended = end >= 0;
    },
  });
  await entry.getData(stream, { useWebWorkers: false, checkSignature: true, checkOverlappingEntry: true });
  if (!ended || total !== entry.uncompressedSize) invalid();
  return line.toString('latin1', 0, size).replace(/\r$/, '');
}

function requestFields(line) {
  const match = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|CONNECT) ([^\x00-\x20\x7f]+) HTTP\/(?:1\.[01]|2(?:\.0)?|3(?:\.0)?)$/u.exec(line);
  if (!match) invalid();
  const [, method, target] = match;
  if (method === 'CONNECT' || target === '*') return { method, url: null };
  if (target.startsWith('/') && !target.startsWith('//') && !target.includes('\\')) {
    const local = exportUrl('http://fixture.invalid' + target, HTTP_PROTOCOLS);
    if (local) return { method, url: null, path: new URL(local).pathname };
  }
  const url = exportUrl(target, HTTP_PROTOCOLS);
  if (!url) invalid();
  return { method, url };
}

export async function importSaz(bytes) {
  const zip = new ZipReader(new Uint8ArrayReader(bytes), { useWebWorkers: false });
  try {
    let count = 0;
    const sessions = new Map(), budget = { left: ARCHIVE_BYTES };
    for await (const entry of zip.getEntriesGenerator()) {
      if (++count > 600) overLimit();
      const match = /^raw\/(\d{1,9})_([cs])\.txt$/i.exec(entry.filename);
      if (!match) continue;
      const index = Number(match[1]), side = match[2].toLowerCase();
      const row = sessions.get(index) ?? {};
      if (row[side] !== undefined) invalid();
      sessions.set(index, row);
      if (sessions.size > C.harEntries) overLimit();
      const line = await startLine(entry, budget);
      if (side === 'c') row.c = requestFields(line);
      else {
        const status = /^HTTP\/(?:1\.[01]|2(?:\.0)?|3(?:\.0)?) ([1-5]\d{2})(?: |$)/.exec(line);
        if (!status) invalid();
        row.s = Number(status[1]);
      }
    }
    if (!sessions.size) invalid();
    return [...sessions].sort(([a], [b]) => a - b).map(([index, row]) => {
      if (!row.c) invalid();
      return { index, fields: { ...row.c, status: row.s ?? null } };
    });
  } catch (error) {
    if (error.code === 'ANALYSIS_LIMIT') throw error;
    invalid();
  } finally {
    await zip.close();
  }
}
