import { fail } from '../contract.mjs';

export const ANALYSIS_LIMITS = Object.freeze({
  httpEntries: 100, webSocketConnections: 10, framesPerConnection: 10, bodyBytes: 16 * 1024,
  bundleBytes: 4 * 1024 * 1024, exportsPerConnection: 20, timeoutMs: 30000,
});

export const INVESTIGATION_LIMITS = Object.freeze({
  rows: 200, snapshots: 4, snapshotBytes: 4 * 1024 * 1024, connectionBytes: 8 * 1024 * 1024,
  evictionNotices: 32, pairs: 8, scriptBytes: 4 * 1024 * 1024, mapBytes: 8 * 1024 * 1024,
  contextLines: 5, excerptBytes: 2048, retained: 24, retainedBytes: 32 * 1024 * 1024,
});

export const CASE_LIMITS = Object.freeze({
  cases: 4, snapshotsPerCase: 12, reports: 20, viewBytes: 4096, viewsPerCase: 20,
  reportsPerCase: 20, operatorBytes: 4 * 1024 * 1024, operatorLines: 20000, operatorLineBytes: 4096,
  retainedLines: 200, candidates: 20, scenarioBytes: 64 * 1024, findings: 50, claimChars: 500,
  citations: 20, marks: 100, harEntries: 100, derived: 100, excerptBytes: 1024, reportReadBytes: 8 * 1024 * 1024,
});

const catalog = Object.freeze({
  help: 'List the analysis actions.',
  status: 'Report the engine, companion state, capabilities and the local clock.',
  report: 'op:"export" with tabId publishes a local HTTP report; format:"saz" adds a projected Fiddler archive; with snapshotId and evidenceIds it publishes selected evidence. op:"publish" with caseId and findings publishes a sealed case report. Verify and open by reportId, including reports in analysis-library. Open previews findings, evidence, derived records and snapshots; pass one of those names as section to page it.',
  snapshot: 'Freeze owned Camoufox HTTP, WebSocket and console evidence. Pass networkId or up to eight networkIds from browse network on the same tab to freeze those HTTP requests and return their evidence IDs. bodies:true reads masked bodies, sources:true resolves local source maps in a full snapshot. caseId retains evidence; run records a full reproduction attempt.',
  list: 'Pass snapshotId and kind ("network", "websocket" or "console"). Search masked fields and captured JSON with filter.text. Network filters also include path, method, status, type, correlation, errorCode. Console also accepts level.',
  get: 'Pass the evidence ID as id with snapshotId, caseId or reportId. Snapshot HTTP views include detail, shape and body. Large derived records return sections; pass section and optional cursor and limit to read a page.',
  compare: 'Compare two HTTP records. With caseId the records may come from different tabs and sessions, and scope:"snapshots" compares two whole snapshots.',
  source: 'Read the frozen mapping status and positions for a stackFrame from console detail. contextLines adds a masked excerpt when the map has one.',
  case: 'op:"open" starts an incident case. View previews snapshots, marks, records and operatorLogs; pass section to page one list or text to search masked evidence. Continue with the returned next cursor. Mark or unmark HTTP evidence by id. op:"close" releases the case.',
  attach: 'Add evidence to a case: snapshotId, view (text of the last observed page), report (what the user said), har or saz (analysis-inbox/<slug>.har or .saz), operatorLog (analysis-inbox/<slug>.jsonl) or scenario (analysis-scenarios/<slug>.json).',
  correlate: 'Link a case anchor to browser records and operator log lines by request ID and time, and state per layer what was found and what is missing.',
  reproduce: 'Judge the reproduction attempts of the case scenario: baseline, fault and fixed.',
});

const electronCatalog = Object.freeze({
  help: catalog.help,
  status: catalog.status,
  report: 'op:"export" with tabId publishes a local HTTP report; format:"saz" adds a projected Fiddler archive. Verify and open by reportId; open accepts a section and cursor for detail.',
  get: 'Pass reportId and the evidence ID as id. Large derived records return sections for paged detail.',
});

export function analysisHelp(engine = 'camoufox') {
  return Object.entries(engine === 'camoufox' ? catalog : electronCatalog)
    .map(([action, description]) => action + ' ' + description).join('\n');
}

const string = (maxLength, extra) => ({ type: 'string', minLength: 1, maxLength, ...extra });
const id = string(128);
const networkId = { type: 'string', maxLength: 32, pattern: '^n[1-9][0-9]*$' };
const caseId = string(64, { pattern: '^case_[0-9a-f-]{36}$' });
const reportId = string(64, { pattern: '^rpt_[0-9a-f-]{36}$' });
const slug = string(64, { pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' });
const select = (...values) => ({ type: 'string', enum: values });
const int = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const array = (items, minItems, maxItems) => ({ type: 'array', minItems, maxItems, uniqueItems: true, items });
const optionalBoolean = { type: 'boolean', default: false };
const object = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const selector = object({ snapshotId: id, id }, ['snapshotId', 'id']);
const filters = {
  network: object({ path: string(512), method: string(20, { pattern: '^[a-zA-Z0-9!#$%&\x27*+.^_`|~-]+$' }),
    status: { anyOf: [int(100, 599), string(3, { pattern: '^(?:[1-5][0-9]{2}|[1-5][xX]{2})$' })] }, type: string(64),
    correlation: string(256), errorCode: string(64), text: string(512) }),
  console: object({ text: string(512), level: select('error', 'warn', 'warning', 'info', 'log', 'debug') }),
  websocket: object({ text: string(512) }),
};
const run = object({ variant: select('baseline', 'fault', 'fixed'), attempt: int(1, 20),
  procedure: string(20000), summary: string(300) }, ['variant', 'attempt']);
const view = object({ tabId: id, snap: string(16, { pattern: '^s[0-9]{1,12}$' }), text: string(200) }, ['tabId', 'snap']);
const userReport = object({ requestId: string(128), traceId: string(128), errorCode: string(128),
  at: string(40, { pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\\.[0-9]{1,9})?)?(?:Z|[+-][0-9]{2}:[0-9]{2})$' }),
  atPrecision: select('second', 'minute', 'hour'), url: string(2048), message: string(300) });
const finding = object({ kind: select('observation', 'inference', 'gap'), claim: string(500), evidence: array(id, 1, 20),
  confidence: select('high', 'medium', 'low'), missing: array(string(64), 1, 10) }, ['kind', 'claim', 'evidence']);
const list = { snapshotId: id, cursor: string(128), limit: int(1, 100) };
const pagination = { cursor: list.cursor, limit: list.limit };
const evidencePage = { section: string(32), ...pagination };
const branch = (action, properties = {}, required = []) =>
  object({ action: { const: action }, ...properties }, ['action', ...required]);

const electronBranches = [
  branch('help'), branch('status'),
  branch('report', { op: { const: 'export' }, format: { const: 'saz' }, bodies: optionalBoolean, tabId: id }, ['op', 'tabId']),
  branch('report', { op: { const: 'verify' }, reportId }, ['op', 'reportId']),
  branch('report', { op: { const: 'open' }, reportId, ...evidencePage }, ['op', 'reportId']),
  branch('get', { reportId, id, ...evidencePage }, ['reportId', 'id']),
];

const branches = [
  ...electronBranches,
  branch('report', { op: { const: 'export' }, format: { const: 'saz' }, bodies: optionalBoolean, snapshotId: id,
    evidenceIds: array(id, 1, INVESTIGATION_LIMITS.rows * 2) }, ['op', 'snapshotId', 'evidenceIds']),
  branch('report', { op: { const: 'publish' }, caseId, findings: array(finding, 1, CASE_LIMITS.findings),
    bodies: optionalBoolean }, ['op', 'caseId', 'findings']),
  branch('snapshot', { tabId: id, networkId, networkIds: array(networkId, 1, 8), bodies: optionalBoolean,
    sources: optionalBoolean, caseId, label: string(64), run }, ['tabId']),
  ...Object.entries(filters).map(([kind, filter]) =>
    branch('list', { ...list, kind: { const: kind }, filter }, ['snapshotId', 'kind'])),
  branch('get', { ...selector.properties, view: select('detail', 'requestShape', 'responseShape', 'requestBody', 'responseBody') },
    selector.required),
  branch('get', { caseId, id, ...evidencePage }, ['caseId', 'id']),
  branch('compare', { before: selector, after: selector, caseId }, ['before', 'after']),
  branch('compare', { caseId, scope: { const: 'snapshots' }, before: object({ snapshotId: id }, ['snapshotId']),
    after: object({ snapshotId: id }, ['snapshotId']) }, ['caseId', 'scope', 'before', 'after']),
  branch('source', { snapshotId: id, stackFrame: id, contextLines: int(0, INVESTIGATION_LIMITS.contextLines) },
    ['snapshotId', 'stackFrame']),
  branch('case', { op: { const: 'open' }, title: string(200) }, ['op', 'title']),
  branch('case', { op: { const: 'view' }, caseId, ...evidencePage }, ['op', 'caseId']),
  branch('case', { op: { const: 'view' }, caseId, text: string(512), ...pagination }, ['op', 'caseId', 'text']),
  branch('case', { op: { const: 'mark' }, caseId, id, text: string(512) }, ['op', 'caseId', 'id']),
  branch('case', { op: { const: 'unmark' }, caseId, id }, ['op', 'caseId', 'id']),
  branch('case', { op: { const: 'close' }, caseId }, ['op', 'caseId']),
  branch('attach', { caseId, snapshotId: id, label: string(64), run }, ['caseId', 'snapshotId']),
  branch('attach', { caseId, view }, ['caseId', 'view']),
  branch('attach', { caseId, report: userReport }, ['caseId', 'report']),
  branch('attach', { caseId, har: slug }, ['caseId', 'har']),
  branch('attach', { caseId, saz: slug }, ['caseId', 'saz']),
  branch('attach', { caseId, operatorLog: slug }, ['caseId', 'operatorLog']),
  branch('attach', { caseId, scenario: slug }, ['caseId', 'scenario']),
  branch('correlate', { caseId, anchor: id, clockSkewMs: int(0, 600000) }, ['caseId']),
  branch('reproduce', { caseId }, ['caseId']),
];

function mergedProperties(branches) {
  const merged = {};
  for (const schema of branches) {
    for (const [key, value] of Object.entries(schema.properties)) (merged[key] ??= new Map()).set(JSON.stringify(value), value);
  }
  return Object.fromEntries(Object.entries(merged).map(([key, options]) =>
    [key, options.size === 1 ? [...options.values()][0] : { anyOf: [...options.values()] }]));
}

const descriptorSchema = (branches, catalog) => ({
  type: 'object',
  required: ['action'],
  additionalProperties: false,
  properties: { ...mergedProperties(branches), action: select(...Object.keys(catalog)) },
});

export const analysisSchema = descriptorSchema(branches, catalog);
export const electronAnalysisSchema = descriptorSchema(electronBranches, electronCatalog);

export const analysisCapabilities = engine => ({
  http: 'supported', jsonBodies: 'best-effort', webSocketFrames: engine === 'camoufox' ? 'supported' : 'unsupported',
  investigation: engine === 'camoufox' ? 'supported' : 'unsupported',
  cases: engine === 'camoufox' ? 'supported' : 'unsupported', reportVerify: 'supported',
});

export const isReportRead = args => (args.action === 'report' && (args.op === 'verify' || args.op === 'open'))
  || (args.action === 'get' && Boolean(args.reportId));

export const isInvestigation = args => {
  if (args.action === 'report') return args.op === 'publish' || Boolean(args.snapshotId);
  if (args.action === 'get') return !args.reportId;
  return !['help', 'status'].includes(args.action);
};

export function assertAnalysisEngine(engine, args) {
  if (engine !== 'camoufox' && isInvestigation(args)) {
    fail('UNSUPPORTED_ON_ENGINE', 'Investigation requires Camoufox',
      { engine, suggestedEngine: 'camoufox', requestedInputDispatched: false });
  }
}

function accepts(schema, value) {
  if (schema.anyOf) return schema.anyOf.some(option => accepts(option, value));
  if (Object.hasOwn(schema, 'const')) return value === schema.const;
  if (schema.enum) return schema.enum.includes(value);
  switch (schema.type) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        && schema.required.every(key => Object.hasOwn(value, key))
        && Object.entries(value).every(([key, item]) => Object.hasOwn(schema.properties, key) && accepts(schema.properties[key], item));
    case 'array':
      return Array.isArray(value) && value.length >= schema.minItems && value.length <= schema.maxItems
        && new Set(value).size === value.length && value.every(item => accepts(schema.items, item));
    case 'integer':
      return Number.isInteger(value) && value >= schema.minimum && value <= schema.maximum;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string' && value.length >= (schema.minLength ?? 0) && value.length <= schema.maxLength
        && (!schema.pattern || new RegExp(schema.pattern).test(value));
    default:
      return false;
  }
}

const invalid = reason => fail('INVALID_ARGUMENT', reason, { requestedInputDispatched: false });

function missingFields(schema, args, prefix = '') {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  const missing = schema.required.filter(key => !Object.hasOwn(args, key)).map(key => prefix + key);
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) {
      if (!prefix && !Object.hasOwn(analysisSchema.properties, key)) continue;
      return null;
    }
    const property = schema.properties[key];
    if (property.type === 'object') {
      const nested = missingFields(property, value, prefix + key + '.');
      if (!nested) return null;
      missing.push(...nested);
    } else if (!accepts(property, value)) return null;
  }
  return missing;
}

function missingArgumentReason(args, engine) {
  const available = engine === 'electron' ? electronBranches : branches;
  const candidates = available.filter(schema => schema.properties.action.const === args?.action)
    .map(schema => ({ schema, missing: missingFields(schema, args) })).filter(option => option.missing);
  if (!candidates.length || candidates.some(option => option.missing.length === 0)) return null;
  const common = candidates[0].missing.filter(key => candidates.every(option => option.missing.includes(key)));
  const describe = (key, options) => {
    const values = [...new Set(options.map(({ schema }) => schema.properties[key]?.const).filter(Boolean))];
    return values.length ? key + ' (' + values.join(', ') + ')' : key;
  };
  const remaining = candidates.map(option => option.missing.filter(key => !common.includes(key))
    .map(key => describe(key, [option])).join(' + '));
  const parts = [];
  if (common.length) parts.push(`Missing required ${common.length === 1 ? 'field' : 'fields'} ${common.map(key => describe(key, candidates)).join(', ')}.`);
  if (remaining.every(Boolean)) parts.push(`Supply one of ${[...new Set(remaining)].join(' or ')}.`);
  if (args.action === 'get' && common.includes('id')) parts.push('Pass the evidence ID as id.');
  return parts.join(' ');
}

export function validateAnalysisArgs(args, engine = 'camoufox') {
  if (!branches.some(schema => accepts(schema, args))) {
    invalid(missingArgumentReason(args, engine) ?? 'Invalid arguments for the analysis action. See analyze help.');
  }
  if (args.action !== 'list' && (args.cursor !== undefined || args.limit !== undefined) && !args.section && !args.text) {
    invalid('Pagination requires an evidence section or case search text');
  }
  if (args.action === 'report') return args.op === 'export' || args.op === 'publish' ? { ...args, bodies: args.bodies ?? false } : args;
  if (args.action === 'snapshot') {
    if ((args.run || args.label) && !args.caseId) invalid('label and run need caseId');
    if (args.networkIds && args.networkId) {
      invalid('Use either networkId or a list of distinct networkIds');
    }
    if ((args.networkId || args.networkIds) && (args.run || args.sources)) invalid('Source maps and reproduction attempts require a full snapshot');
    return { ...args, bodies: args.bodies ?? false, sources: args.sources ?? false };
  }
  if (args.action === 'attach' && args.report && !Object.keys(args.report).length) invalid('report needs at least one field');
  if (args.action === 'get') return args.snapshotId ? { ...args, view: args.view ?? 'detail' } : args;
  if (args.action !== 'list') return args;
  const filter = args.filter ?? {};
  return { ...args, limit: args.limit ?? 30, filter: args.kind === 'network'
    ? { path: filter.path?.toLowerCase(), method: filter.method?.toUpperCase(), status: String(filter.status ?? '').toLowerCase() || undefined,
      type: filter.type?.toLowerCase(), correlation: filter.correlation?.trim().toLowerCase() || undefined,
      errorCode: filter.errorCode?.trim().toLowerCase() || undefined, ...(filter.text ? { text: filter.text.toLowerCase() } : {}) }
    : { text: filter.text?.toLowerCase(), level: filter.level === 'warning' ? 'warn' : filter.level } };
}
