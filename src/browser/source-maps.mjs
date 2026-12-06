import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { INVESTIGATION_LIMITS as L } from '../shared/analysis-contract.mjs';
import { redactClip, redactInvestigationText } from './redact.mjs';

const digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const digitValues = new Map([...digits].map((digit, value) => [digit, value]));
const normalize = filename => process.platform === 'win32' ? filename.toLowerCase() : filename;
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const regular = stat => stat.isFile() && stat.nlink === 1n;
const stable = (a, b) => same(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const lineEnding = /\r\n|[\n\r\u2028\u2029]/g;

async function readOperatorMap(dataRoot, digest, check) {
  if (!dataRoot) return { status: 'map-unavailable' };
  const directory = path.resolve(dataRoot, 'analysis-sources');
  const filename = path.join(directory, digest + '.map');
  const ensurePath = async candidate => {
    const resolved = await realpath(candidate);
    check();
    if (normalize(resolved) !== normalize(candidate)) throw new Error('Unexpected real path');
  };
  let file;
  try {
    const directoryBefore = await lstat(directory, { bigint: true });
    check();
    if (!directoryBefore.isDirectory()) return { status: 'map-unavailable' };
    await ensurePath(directory);
    const before = await lstat(filename, { bigint: true });
    check();
    if (!regular(before)) return { status: 'map-unavailable' };
    if (before.size > L.mapBytes) return { status: 'over-limit' };
    file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    check();
    const opened = await file.stat({ bigint: true });
    check();
    if (!regular(opened) || !stable(before, opened)) return { status: 'map-unavailable' };
    await ensurePath(filename);
    const input = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < input.length) {
      const { bytesRead } = await file.read(input, offset, Math.min(65536, input.length - offset), offset);
      check();
      if (!bytesRead) return { status: 'map-unavailable' };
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
      ? { input } : { status: 'map-unavailable' };
  } catch {
    check();
    return { status: 'map-unavailable' };
  } finally {
    await file?.close();
    check();
  }
}

function readVlq(text, offset) {
  let value = 0;
  let scale = 1;
  for (let length = 0; length < 7; length++) {
    const digit = digitValues.get(text[offset++]);
    if (digit === undefined) break;
    value += (digit & 31) * scale;
    if (value > 0xffffffff) break;
    if (digit < 32) {
      const magnitude = Math.floor(value / 2);
      return [value % 2 ? -magnitude : magnitude, offset];
    }
    scale *= 32;
  }
  throw new Error('Invalid VLQ');
}

const stringArray = (value, predicate) => Array.isArray(value) && value.every(predicate);
const isString = value => typeof value === 'string';

function parseMap(input) {
  const map = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input));
  if (!map || map.version !== 3 || Object.hasOwn(map, 'sections') || typeof map.mappings !== 'string'
    || !stringArray(map.sources, value => value === null || isString(value))
    || (map.names !== undefined && !stringArray(map.names, isString))
    || (map.file != null && !isString(map.file))
    || (map.sourceRoot != null && !isString(map.sourceRoot))
    || (map.sourcesContent != null && (!stringArray(map.sourcesContent, value => value === null || isString(value))
      || map.sourcesContent.length !== map.sources.length))) throw new Error('Invalid Source Map v3');
  return { ...map, names: map.names ?? [] };
}

function decodedScript(bytes, contentType) {
  const charset = /;\s*charset\s*=\s*["']?([\w.-]{1,40})/i.exec(contentType ?? '')?.[1];
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 'utf-8'
    : bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null;
  if (!bom && !charset && bytes.some(byte => byte > 127)) return undefined;
  try { return new TextDecoder(bom ?? charset ?? 'utf-8', { fatal: true }).decode(bytes); }
  catch { return undefined; }
}

function lineReader(text) {
  const endings = new RegExp(lineEnding);
  let index = 0;
  let start = 0;
  let end;
  let ended = false;
  return line => {
    while (index < line && !ended) {
      start = index === 0 ? 0 : endings.lastIndex;
      const match = endings.exec(text);
      end = match?.index ?? text.length;
      ended = !match;
      index++;
    }
    return index === line ? { start, end } : undefined;
  };
}

// Validate every segment, retaining only the greatest-lower-bound mapping
// for each requested UTF-16 location on its generated line.
async function tracePositions(map, script, positions, check) {
  const targets = [...positions].sort((a, b) => a.line - b.line || a.column - b.column);
  const matches = new Map();
  const generatedLine = lineReader(script);
  const sourceLines = new Map();
  let target = 0, line = 1, column = 0, source = 0, originalLine = 0, originalColumn = 0, name = 0;
  let segment;
  let offset = 0, nextYield = 0;
  let hasSegment = false;
  const takeMatches = beforeColumn => {
    for (; targets[target]?.line === line && targets[target].column - 1 < beforeColumn; target++) {
      const position = targets[target];
      const extent = generatedLine(line);
      if (segment && extent && position.column - 1 <= extent.end - extent.start) matches.set(position, segment);
    }
  };
  while (offset < map.mappings.length) {
    if (offset >= nextYield) {
      nextYield = offset + 32768;
      await yieldTurn();
      check();
    }
    if (map.mappings[offset] === ';') {
      takeMatches(Infinity);
      hasSegment = false;
      segment = undefined;
      column = 0;
      line++;
      offset++;
      continue;
    }
    const values = [];
    do {
      const [value, next] = readVlq(map.mappings, offset);
      values.push(value);
      offset = next;
      if (values.length > 5) throw new Error('Invalid mapping segment');
    } while (offset < map.mappings.length && !',;'.includes(map.mappings[offset]));
    const extent = generatedLine(line);
    if (!extent || values[0] < 0 || (hasSegment && values[0] === 0)) throw new Error('Invalid generated position');
    column += values[0];
    if (column > extent.end - extent.start) throw new Error('Invalid generated column');
    takeMatches(column);
    segment = undefined;
    hasSegment = true;
    if (values.length !== 1) {
      if (values.length !== 4 && values.length !== 5) throw new Error('Invalid original position');
      source += values[1];
      originalLine += values[2];
      originalColumn += values[3];
      if (source < 0 || source >= map.sources.length || originalLine < 0 || originalLine >= 0x7fffffff
        || originalColumn < 0 || originalColumn >= 0x7fffffff) throw new Error('Original position outside map');
      if (values.length === 5) {
        name += values[4];
        if (name < 0 || name >= map.names.length) throw new Error('Invalid name index');
      }
      const content = map.sourcesContent?.[source];
      if (content != null) {
        // Source Map deltas may move backwards in the original source. Cache
        // line extents once, with total input bounded by the map size.
        if (!sourceLines.has(source)) sourceLines.set(source, content.split(lineEnding).map(text => text.length));
        const length = sourceLines.get(source)[originalLine];
        if (length === undefined || originalColumn > length) throw new Error('Original position outside source');
      }
      segment = { source, line: originalLine + 1, column: originalColumn + 1 };
    }
    if (map.mappings[offset] === ',') {
      offset++;
      if (offset === map.mappings.length || map.mappings[offset] === ';') throw new Error('Empty mapping segment');
    }
  }
  takeMatches(Infinity);
  return matches;
}

function excerpt(content, line) {
  if (typeof content !== 'string') return undefined;
  const readLine = lineReader(content);
  const spans = [];
  for (let number = Math.max(1, line - L.contextLines); number <= line + L.contextLines; number++) {
    const span = readLine(number);
    if (!span) break;
    spans.push({ ...span, line: number });
  }
  spans.sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line));
  const result = [];
  let remaining = L.excerptBytes;
  for (const span of spans) {
    if (!remaining) break;
    const safe = redactClip(content.slice(span.start, Math.min(span.end, span.start + remaining * 2)), remaining, redactInvestigationText);
    const bytes = Buffer.from(safe);
    let end = Math.min(bytes.length, remaining);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    result.push({ line: span.line, text: bytes.subarray(0, end).toString('utf8') });
    remaining -= end;
  }
  return result.sort((a, b) => a.line - b.line);
}

function sourceName(map, index) {
  const file = map.sources[index];
  const relative = !/^(?:[a-z][\w+.-]*:|[/\\])/i.test(file.slice(0, 512));
  return redactClip(relative && map.sourceRoot ? map.sourceRoot.slice(0, 1024) + '/' + file.slice(0, 1024) : file,
    1024, redactInvestigationText);
}

export async function resolveOperatorMap({ dataRoot, bytes, contentType, positions, check }) {
  const script = decodedScript(bytes, contentType);
  if (script === undefined) return { status: 'source-unavailable' };
  const digest = createHash('sha256').update(bytes).digest('hex');
  const provenance = { relationship: 'http-correlated', sha256: digest };
  const file = await readOperatorMap(dataRoot, digest, check);
  if (!file.input) return { status: file.status, provenance };
  try {
    const map = parseMap(file.input);
    const traces = await tracePositions(map, script, positions, check);
    const results = new Map();
    for (const [position, original] of traces) {
      check();
      if (map.sources[original.source] === null) continue;
      results.set(position, { status: 'resolved', provenance: { ...provenance, map: 'operator-source-map-v3' },
        original: { source: sourceName(map, original.source), line: original.line, column: original.column },
        context: excerpt(map.sourcesContent?.[original.source], original.line) });
    }
    return { status: 'source-unavailable', provenance, results };
  } catch {
    check();
    return { status: 'invalid-map', provenance };
  }
}
