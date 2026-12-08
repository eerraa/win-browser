import { fail } from '../contract.mjs';

const PAGE_BYTES = 12 * 1024;
const PREVIEW_BYTES = 1200;
const PREVIEW_ROWS = 5;
const INDEX_BYTES = 4096;
const INDEX_ROWS = 8;
const EVIDENCE_PREVIEW = 5;
const aggregateKinds = new Set(['snapshot-comparison', 'correlation']);

function takeRows(rows, offset, limit, budget) {
  const selected = [];
  for (let i = offset; i < rows.length && selected.length < limit; i++) {
    const row = rows[i];
    budget -= Buffer.byteLength(JSON.stringify(row)) + 1;
    if (budget < 0) break;
    selected.push(row);
  }
  return selected;
}

function pageSection(sections, { section, cursor, limit = 30 }) {
  const rows = sections[section];
  if (!Object.hasOwn(sections, section)) fail('INVALID_ARGUMENT', 'Unknown evidence section', { requestedInputDispatched: false });
  const offset = cursor === undefined ? 0 : Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0 || (cursor !== undefined && (String(offset) !== cursor || offset >= rows.length))) {
    fail('INVALID_ARGUMENT', 'Invalid cursor for this evidence section', { requestedInputDispatched: false });
  }
  const selected = takeRows(rows, offset, limit, PAGE_BYTES);
  if (!selected.length && offset < rows.length) fail('ANALYSIS_LIMIT', 'Record exceeds the page budget');
  const end = offset + selected.length;
  return { section, rows: selected, total: rows.length, next: end < rows.length ? String(end) : null };
}

export function projectLists(base, lists, args) {
  if (args.section !== undefined) return { ...base, ...pageSection(lists, args) };
  const omitted = {};
  const preview = {};
  for (const [section, rows] of Object.entries(lists)) {
    const shown = section === 'findings' ? takeRows(rows, 0, rows.length, PAGE_BYTES)
      : takeRows(rows, 0, INDEX_ROWS, INDEX_BYTES);
    preview[section] = shown;
    if (shown.length < rows.length) omitted[section] = rows.length - shown.length;
  }
  return { ...base, ...preview, ...(Object.keys(omitted).length ? { omitted } : {}) };
}

export function projectMatches(base, matches, args) {
  const { rows, next } = pageSection({ matches }, { ...args, section: 'matches' });
  const offset = Number(args.cursor ?? 0);
  return { ...base, matches: rows, total: matches.length, next, omitted: matches.length - offset - rows.length };
}

function comparisonGroup({ signature, ids, ...metadata }) {
  const clipped = signature.length > 160;
  return { signature: clipped ? signature.slice(0, 159) + '…' : signature, ...metadata,
    ids: ids.slice(0, EVIDENCE_PREVIEW), ...(ids.length > EVIDENCE_PREVIEW ? { evidenceCount: ids.length } : {}),
    ...(clipped ? { signatureClipped: true } : {}) };
}

export function summarizeResult(kind, result) {
  if (kind === 'snapshot-comparison') {
    const omitted = {};
    const summarize = (key, lists) => Object.fromEntries(Object.entries(lists).map(([section, rows]) => {
      const shown = takeRows(rows.slice(0, PREVIEW_ROWS).map(comparisonGroup), 0, PREVIEW_ROWS, PREVIEW_BYTES);
      if (shown.length < rows.length) omitted[key + '.' + section] = rows.length - shown.length;
      return [section, shown];
    }));
    return { ...result, requests: summarize('requests', result.requests), console: summarize('console', result.console),
      ...(Object.keys(omitted).length ? { omitted } : {}) };
  }
  const ledger = Object.fromEntries(Object.entries(result.ledger).map(([key, item]) => [key, item.evidence.length <= EVIDENCE_PREVIEW
    ? item : { ...item, evidence: item.evidence.slice(0, EVIDENCE_PREVIEW), evidenceCount: item.evidence.length }]));
  return { ...result, ledger };
}

function resultSections(record) {
  const sections = { references: record.references ?? [] };
  if (record.kind === 'snapshot-comparison') {
    for (const type of ['requests', 'console']) {
      for (const [key, rows] of Object.entries(record.result[type])) {
        const name = type + '.' + key;
        sections[name] = rows.map((row, index) => {
          if (Buffer.byteLength(JSON.stringify(row)) + 1 <= PAGE_BYTES) return row;
          const { ids, ...group } = row;
          const idsSection = name + '.' + index + '.ids';
          sections[idsSection] = ids;
          return { ...group, idsSection, evidenceCount: ids.length };
        });
      }
      for (const side of ['before', 'after']) sections[side + '.' + type] = record.inputs[side][type];
    }
  } else {
    for (const [key, item] of Object.entries(record.result.ledger)) sections[key] = item.evidence;
    for (const key of ['browser', 'logs', 'windows', 'coverage', 'views']) sections['inputs.' + key] = record.inputs[key] ?? [];
    const { anchor, skewMs, logsSupplied, considered } = record.inputs;
    const { logFiles, ...counts } = considered ?? {};
    sections['inputs.metadata'] = [{ anchor, skewMs, logsSupplied, considered: counts }];
    sections['inputs.logFiles'] = logFiles ?? [];
  }
  return sections;
}

export function projectAnalysisRecord(record, args) {
  if (!aggregateKinds.has(record.kind)) {
    if (args.section !== undefined) fail('INVALID_ARGUMENT', 'This evidence has no paged sections', { requestedInputDispatched: false });
    return record;
  }
  const { inputs, result, references = [], ...metadata } = record;
  const sections = resultSections(record);
  if (args.section !== undefined) {
    return { id: record.id, kind: record.kind, ...pageSection(sections, args) };
  }
  return { ...metadata, result: summarizeResult(record.kind, result),
    references: references.slice(0, EVIDENCE_PREVIEW), referenceCount: references.length,
    sections: Object.fromEntries(Object.entries(sections).map(([name, rows]) => [name, rows.length])) };
}
