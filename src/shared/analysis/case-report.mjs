import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { CASE_LIMITS } from './contract.mjs';
import { CORRELATE_ALGORITHM, CORRELATE_ALGORITHM_V1, correlate, reproduce } from './case-logic.mjs';
import { fail } from '../contract.mjs';
import { compareRecords, compareSnapshots, recordCompareInput } from './compare.mjs';
import { connectionPaths } from '../paths.mjs';

export const REPORT_FORMAT = 2;
export const REPORT_FILES = Object.freeze(['manifest.json', 'report.json', 'har.json', 'report.md']);
const OBSERVED = new Set(['browser-recorded', 'browser-observed', 'operator-supplied', 'tool-derived']);
const sha256 = text => createHash('sha256').update(text).digest('hex');

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(item => item === undefined ? 'null' : canonical(item)).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort()
      .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

export const digestOf = ({ digest, ...record }) => sha256(canonical(record));
const withDigest = record => ({ ...record, digest: digestOf(record) });
const same = (a, b) => canonical(a) === canonical(b);

export function summarize(record) {
  switch (record.kind) {
    case 'network': return `${record.method} ${record.url} -> ${record.status ?? record.state}`;
    case 'websocket': return `WebSocket ${record.url} (${record.sent} sent, ${record.received} received)`;
    case 'console': return `${record.level}: ${record.message}`;
    case 'user-report': return Object.entries(record.fields).map(([key, value]) => `${key}=${value}`).join(' ');
    case 'page-view': return record.lines[0] ?? '';
    case 'saz-entry': return `SAZ session ${record.index}: ${record.fields.method} ${record.fields.url ?? record.fields.path ?? 'unknown target'} -> ${record.fields.status ?? 'unknown'}`;
    case 'har-entry': return `HAR entry ${record.index}: ${record.fields.method} ${record.fields.url} -> ${record.fields.status ?? 'unknown'}`;
    case 'operator-log': return [record.fields.timeText, record.fields.method, record.fields.path, record.fields.status,
      record.fields.errorCode, record.fields.message].filter(value => value !== undefined).join(' ');
    case 'scenario': return `${record.scenario.id}: ${record.scenario.title ?? ''}`.trim();
    case 'run': return `${record.variant} attempt ${record.attempt} (${record.snapshotId})`;
    case 'human-control-window': return `person in control ${new Date(record.start).toISOString()} - ${record.end === null ? 'open' : new Date(record.end).toISOString()}`;
    case 'comparison': return `compare ${record.before.id} -> ${record.after.id}: status ${record.result.status.before} -> ${record.result.status.after}`;
    case 'snapshot-comparison': return `compare snapshots ${record.before.snapshotId} -> ${record.after.snapshotId}`;
    case 'correlation': return `correlate ${record.result.anchor}: ${Object.entries(record.result.ledger).map(([layer, item]) => `${layer} ${item.code ?? item.status}`).join(', ')}`;
    case 'reproduction': return `reproduce ${record.result.scenario}: ${record.result.overall}`;
    default: return record.kind;
  }
}

const hasDuration = row => Number.isFinite(row.elapsed) && row.elapsed >= 0;

function statistics(rows) {
  const classes = [0, 0, 0, 0, 0, 0];
  for (const { status } of rows) {
    const group = Number.isInteger(status) && status >= 100 && status < 600 ? Math.floor(status / 100) : 0;
    classes[group]++;
  }
  const measured = rows.filter(hasDuration).map(row => row.elapsed);
  const duration = measured.length
    ? [Math.min(...measured), measured.reduce((sum, ms) => sum + ms, 0) / measured.length, Math.max(...measured)]
      .map(ms => Number(ms.toFixed(2))).join(' / ')
    : 'unknown';
  return [
    'Selected HTTP records: ' + rows.length + '. Response classes: '
      + classes.map((count, i) => (i ? i + 'xx' : 'unknown') + ' ' + count).join(', ') + '.',
    'Duration ms (min / mean / max): ' + duration + '. Measured: ' + measured.length + '. Missing: '
      + (rows.length - measured.length) + '.',
  ];
}

function waterfall(evidence) {
  const groups = new Map();
  for (const record of evidence) {
    if (record.kind !== 'network') continue;
    if (!groups.has(record.snapshotId)) groups.set(record.snapshotId, []);
    groups.get(record.snapshotId).push(record);
  }
  if (!groups.size) return [];
  const lines = ['', '## Request waterfall', ''];
  for (const [snapshotId, rows] of groups) {
    const hasStart = row => Number.isFinite(row.wall) && row.wall > 0;
    const timed = rows.filter(hasStart).sort((a, b) => a.wall - b.wall);
    const origin = timed[0]?.wall;
    const span = Math.max(0, ...timed.map(row => row.wall - origin + (hasDuration(row) ? row.elapsed : 0)));
    const width = 32;
    lines.push('### ' + snapshotId, '', ...statistics(rows), '', '~~~text', 'Start ms | Duration ms | Timeline (0 to ' + span + ' ms) | Evidence');
    for (const row of [...timed, ...rows.filter(row => !hasStart(row))]) {
      const start = hasStart(row) ? row.wall - origin : null;
      const duration = hasDuration(row) ? row.elapsed : null;
      let bar = '?';
      if (start !== null) {
        const left = Math.min(width - 1, Math.floor(start * width / (span || 1)));
        const end = Math.min(width, Math.ceil((start + (duration ?? 0)) * width / (span || 1)));
        const mark = duration === null ? '?' : duration === 0 ? '|' : '#'.repeat(Math.max(1, end - left));
        bar = ' '.repeat(left) + mark;
      }
      lines.push((start ?? '?') + ' | ' + (duration ?? '?') + ' | ' + bar.padEnd(width) + ' | ' + row.id);
    }
    lines.push('~~~', '');
  }
  return lines;
}

function markdown(report) {
  const byId = new Map([...report.evidence, ...report.derived].map(record => [record.id, record]));
  const lines = [`# ${report.title}`, '', `- Report: ${report.reportId}`, `- Case: ${report.caseId}`,
    `- Created: ${report.createdAt}`, `- Engine: ${report.engine}`, '- Masking: best effort', '- Authenticity: not signed', '', '## Findings', ''];
  for (const finding of report.findings) {
    lines.push(`### ${finding.id} (${finding.kind}${finding.confidence ? `, ${finding.confidence}` : ''})`, '', finding.claim, '');
    if (finding.missing?.length) lines.push(`Missing: ${finding.missing.join(', ')}`, '');
    for (const id of finding.evidence) lines.push(`- ${id} [${byId.get(id)?.source ?? 'unknown'}] ${byId.has(id) ? summarize(byId.get(id)) : 'not in report'}`);
    lines.push('');
  }
  lines.push('## Derived results', '');
  for (const record of report.derived) lines.push(`- ${record.id}: ${summarize(record)}`);
  lines.push('', '## Snapshots', '');
  for (const snapshot of report.snapshots) {
    const coverage = snapshot.coverage ?? {};
    lines.push(`- ${snapshot.snapshotId} ${snapshot.label ?? ''} tab ${snapshot.tabId} session ${snapshot.sessionId} captured ${snapshot.capturedAt}; `
      + `withheld ${JSON.stringify(coverage.withheld ?? {})}, dropped ${JSON.stringify(coverage.dropped ?? {})}, incomplete ${coverage.incomplete ?? 0}`);
  }
  const marked = report.evidence.filter(record => record.annotation?.source === 'agent-authored');
  if (marked.length) {
    lines.push('', '## Marked HTTP records', '');
    for (const record of marked) {
      lines.push('- ' + record.id + ' (agent-authored mark)');
      if (record.annotation.comment) {
        lines.push('', ...record.annotation.comment.split(/\r\n|\r|\n/).map(line => '        ' + line), '');
      }
    }
  }
  lines.push(...waterfall(report.evidence), '', '## Evidence', '');
  for (const record of report.evidence) lines.push(`- ${record.id} [${record.source}] ${summarize(record)}`);
  lines.push('', '## Verify', '', 'Check SHA256SUMS with sha256sum, Get-FileHash or certutil.',
    'Call analyze {"action":"report","op":"verify","reportId":"' + report.reportId + '"} after copying this folder to WB_DATA_DIR/analysis-library.', '');
  return lines.join('\n');
}

export function sealReport({ report, har }) {
  const body = { ...report, evidence: report.evidence.map(withDigest), derived: report.derived.map(withDigest),
    findings: report.findings.map(withDigest) };
  const files = { 'report.json': JSON.stringify(body) + '\n', 'har.json': JSON.stringify(har) + '\n', 'report.md': markdown(body) };
  const digests = Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha256(text)]));
  files['manifest.json'] = JSON.stringify({ formatVersion: REPORT_FORMAT, kind: 'case-report', reportId: report.reportId,
    caseId: report.caseId, engine: report.engine, createdAt: report.createdAt, files: [...REPORT_FILES, 'SHA256SUMS'],
    digests, algorithms: report.algorithms, redaction: 'best-effort', authenticity: 'not-signed' }) + '\n';
  files.SHA256SUMS = REPORT_FILES.map(name => `${sha256(files[name])}  ${name}`).join('\n') + '\n';
  return files;
}

function recomputes(record, evidence, snapshots) {
  try {
    if (record.kind === 'comparison') {
      const before = evidence.get(record.before.id), after = evidence.get(record.after.id);
      if (!before || !after) return false;
      const inputs = { before: recordCompareInput(before, evidence), after: recordCompareInput(after, evidence) };
      return same(inputs, record.inputs) && same(compareRecords(inputs.before, inputs.after), record.result);
    }
    if (record.kind === 'snapshot-comparison') {
      return same(snapshots.get(record.before.snapshotId)?.index, record.inputs.before)
        && same(snapshots.get(record.after.snapshotId)?.index, record.inputs.after)
        && same(compareSnapshots(record.inputs.before, record.inputs.after), record.result);
    }
    if (record.kind === 'correlation') {
      return [CORRELATE_ALGORITHM_V1, CORRELATE_ALGORITHM].includes(record.algorithm)
        && same(correlate(record.inputs, record.algorithm), record.result);
    }
    if (record.kind === 'reproduction') return same(reproduce(record.inputs), record.result);
  } catch {
    return false;
  }
  return false;
}

export function verifyReport(files, location) {
  const sums = new Map();
  for (const line of String(files.SHA256SUMS ?? '').split('\n')) {
    const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line.trim());
    if (match) sums.set(match[2], match[1]);
  }
  const integrity = { status: 'ok', files: {} };
  for (const name of REPORT_FILES) {
    integrity.files[name] = files[name] === undefined ? 'missing' : sums.get(name) === sha256(files[name]) ? 'ok' : 'mismatch';
  }
  let manifest, report;
  try {
    manifest = JSON.parse(files['manifest.json']);
    report = JSON.parse(files['report.json']);
  } catch {
    return { location, status: 'failed', integrity: { ...integrity, status: 'mismatch' }, problem: 'unreadable-report' };
  }
  for (const [name, digest] of Object.entries(manifest.digests ?? {})) {
    if (files[name] !== undefined && sha256(files[name]) !== digest) integrity.files[name] = 'mismatch';
  }
  integrity.status = Object.values(integrity.files).every(value => value === 'ok') ? 'ok' : 'mismatch';
  const evidence = new Map((report.evidence ?? []).map(record => [record.id, record]));
  const derived = new Map((report.derived ?? []).map(record => [record.id, record]));
  const snapshots = new Map((report.snapshots ?? []).map(snapshot => [snapshot.snapshotId, snapshot]));
  const all = [...evidence.values(), ...derived.values(), ...(report.findings ?? [])];
  const mismatched = all.filter(record => record.digest !== digestOf(record)).map(record => record.id);
  const findings = (report.findings ?? []).map(finding => {
    const dangling = finding.evidence.filter(id => !evidence.has(id) && !derived.has(id));
    return { id: finding.id, status: dangling.length ? 'dangling' : 'supported', cites: finding.evidence.length, dangling };
  });
  const labels = [];
  for (const finding of report.findings ?? []) {
    const sources = finding.evidence.map(id => (evidence.get(id) ?? derived.get(id))?.source);
    if (finding.kind === 'observation' && !sources.some(source => OBSERVED.has(source))) {
      labels.push({ id: finding.id, problem: 'observation-without-observed-evidence' });
    }
    if (finding.kind === 'inference' && !finding.confidence) labels.push({ id: finding.id, problem: 'inference-without-confidence' });
  }
  const items = Object.fromEntries([...derived.values()].map(record =>
    [record.id, recomputes(record, evidence, snapshots) ? 'match' : 'mismatch']));
  const references = [...derived.values()].flatMap(record => record.references ?? []).filter(id => !evidence.has(id) && !derived.has(id));
  const result = {
    reportId: manifest.reportId, location, integrity,
    records: { status: mismatched.length ? 'mismatch' : 'ok', mismatched },
    links: { status: findings.some(item => item.status !== 'supported') || references.length ? 'dangling' : 'ok', findings, missingReferences: references },
    labels: { status: labels.length ? 'problems' : 'ok', problems: labels },
    recompute: { status: Object.values(items).every(value => value === 'match') ? 'match' : 'mismatch', items },
    coverage: (report.snapshots ?? []).map(snapshot => ({ snapshotId: snapshot.snapshotId, withheld: snapshot.coverage?.withheld,
      humanControlWindows: snapshot.coverage?.humanControlWindows?.length ?? 0 })),
    producedBy: { engine: report.engine, caseId: report.caseId, createdAt: report.createdAt }, authenticity: 'not-signed',
  };
  result.status = [integrity.status, result.records.status, result.links.status, result.labels.status, result.recompute.status]
    .every(value => value === 'ok' || value === 'match') ? 'ok' : 'failed';
  return result;
}

const comparable = filename => process.platform === 'win32' ? path.resolve(filename).toLowerCase() : path.resolve(filename);

async function readDirectory(directory) {
  let info;
  try { info = await lstat(directory); }
  catch { return null; }
  if (!info.isDirectory() || info.isSymbolicLink()) return null;
  try { if (comparable(await realpath(directory)) !== comparable(directory)) return null; }
  catch { return null; }
  const files = {};
  let total = 0;
  for (const name of [...REPORT_FILES, 'SHA256SUMS']) {
    const filename = path.join(directory, name);
    let stat;
    try { stat = await lstat(filename); }
    catch { continue; }
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    total += stat.size;
    if (total > CASE_LIMITS.reportReadBytes) return null;
    files[name] = await readFile(filename, 'utf8');
  }
  return files['report.json'] && files['manifest.json'] ? files : null;
}

export async function readReport(dataRoot, channel, reportId) {
  const places = [];
  if (channel) places.push({ location: 'connection', directory: path.join(connectionPaths(dataRoot, channel).analysis, reportId) });
  places.push({ location: 'library', directory: path.join(dataRoot, 'analysis-library', reportId) });
  for (const place of places) {
    const files = await readDirectory(place.directory);
    if (files) return { location: place.location, files };
  }
  return null;
}

export function openReport(files, location) {
  const report = JSON.parse(files['report.json']);
  const verification = verifyReport(files, location);
  return {
    reportId: report.reportId, location, title: report.title, caseId: report.caseId, createdAt: report.createdAt, engine: report.engine,
    verification: verification.status,
    findings: report.findings.map(({ digest, ...finding }) => finding),
    evidence: report.evidence.map(record => ({ id: record.id, kind: record.kind, source: record.source, layer: record.layer,
      summary: summarize(record) })),
    derived: report.derived.map(record => ({ id: record.id, kind: record.kind, summary: summarize(record) })),
    snapshots: report.snapshots.map(({ index, ...snapshot }) => snapshot),
  };
}

export function reportRecord(files, id) {
  const report = JSON.parse(files['report.json']);
  const record = [...report.evidence, ...report.derived, ...report.findings].find(item => item.id === id);
  if (!record) fail('UNKNOWN_ENTRY', 'Unknown evidence in this report', { requestedInputDispatched: false });
  return { reportId: report.reportId, ...record };
}
