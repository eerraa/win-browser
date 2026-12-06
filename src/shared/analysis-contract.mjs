import { fail } from './contract.mjs';

export const ANALYSIS_LIMITS = Object.freeze({
  httpEntries: 100, webSocketConnections: 10, framesPerConnection: 10, bodyBytes: 16 * 1024,
  bundleBytes: 4 * 1024 * 1024, exportsPerConnection: 20, timeoutMs: 30000,
});

export const INVESTIGATION_LIMITS = Object.freeze({
  rows: 200, snapshots: 4, snapshotBytes: 4 * 1024 * 1024, connectionBytes: 8 * 1024 * 1024,
  evictionNotices: 32, pairs: 8, scriptBytes: 4 * 1024 * 1024, mapBytes: 8 * 1024 * 1024,
  contextLines: 5, excerptBytes: 2048,
});

const catalog = Object.freeze({
  help: 'List the analysis actions.',
  status: 'Report the engine, companion state and analysis capabilities.',
  report: 'Use op:"export" and tabId to publish a local HTTP report. Set bodies:true for eligible masked JSON.',
  snapshot: 'Copy owned Camoufox network and console evidence. Set bodies:true for masked JSON and sources:true for local source maps.',
  list: 'Page through network or console evidence in a snapshot. Reuse the same filter with next.',
  get: 'Read evidence detail, or requestShape, responseShape, requestBody or responseBody for HTTP evidence.',
  compare: 'Compare two snapshot HTTP records from the same tab and session.',
  source: 'Read the frozen mapping status and positions for a stackFrame from console detail. Set sources:true at capture and contextLines here for a masked excerpt when available.',
});

export function analysisHelp(engine = 'camoufox') {
  const actions = engine === 'camoufox' ? Object.keys(catalog) : ['help', 'status', 'report'];
  const lines = actions.map(action => action + ' ' + catalog[action]);
  if (engine === 'camoufox') lines[2] += ' To export selected evidence, use snapshotId and evidenceIds instead of tabId.';
  return lines.join('\n');
}

const string = (maxLength, extra) => ({ type: 'string', minLength: 1, maxLength, ...extra });
const id = string(128);
const select = (...values) => ({ type: 'string', enum: values });
const int = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const optionalBoolean = { type: 'boolean', default: false };
const object = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const selector = object({ snapshotId: id, id }, ['snapshotId', 'id']);
const filters = {
  network: object({ path: string(512), method: string(20, { pattern: '^[a-zA-Z0-9!#$%&\x27*+.^_`|~-]+$' }),
    status: { anyOf: [int(100, 599), string(3, { pattern: '^(?:[1-5][0-9]{2}|[1-5][xX]{2})$' })] }, type: string(64) }),
  console: object({ text: string(512), level: select('error', 'warn', 'warning', 'info', 'log', 'debug') }),
};
const list = { snapshotId: id, cursor: string(128), limit: int(1, 100) };
const report = { op: { const: 'export' }, bodies: optionalBoolean };
const branch = (action, properties = {}, required = []) =>
  object({ action: { const: action }, ...properties }, ['action', ...required]);

const branches = [
  branch('help'), branch('status'),
  branch('report', { ...report, tabId: id }, ['op', 'tabId']),
  branch('report', { ...report, snapshotId: id, evidenceIds: { type: 'array', minItems: 1,
    maxItems: INVESTIGATION_LIMITS.rows * 2, uniqueItems: true, items: id } }, ['op', 'snapshotId', 'evidenceIds']),
  branch('snapshot', { tabId: id, bodies: optionalBoolean, sources: optionalBoolean }, ['tabId']),
  ...Object.entries(filters).map(([kind, filter]) =>
    branch('list', { ...list, kind: { const: kind }, filter }, ['snapshotId', 'kind'])),
  branch('get', { ...selector.properties, view: select('detail', 'requestShape', 'responseShape', 'requestBody', 'responseBody') },
    selector.required),
  branch('compare', { before: selector, after: selector }, ['before', 'after']),
  branch('source', { snapshotId: id, stackFrame: id, contextLines: int(0, INVESTIGATION_LIMITS.contextLines) },
    ['snapshotId', 'stackFrame']),
];

export const analysisSchema = {
  type: 'object',
  required: ['action'],
  additionalProperties: false,
  properties: {
    ...Object.assign({}, ...branches.map(schema => schema.properties)),
    action: select(...Object.keys(catalog)), kind: select('network', 'console'),
    filter: { anyOf: Object.values(filters) },
  },
  oneOf: branches,
};

export const analysisCapabilities = engine => ({
  http: 'supported', jsonBodies: 'best-effort', webSocketFrames: engine === 'camoufox' ? 'supported' : 'unsupported',
  investigation: engine === 'camoufox' ? 'supported' : 'unsupported',
});

export const isInvestigation = args => !['help', 'status', 'report'].includes(args.action) || Boolean(args.snapshotId);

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
      return typeof value === 'string' && value.length >= schema.minLength && value.length <= schema.maxLength
        && (!schema.pattern || new RegExp(schema.pattern).test(value));
    default:
      return false;
  }
}

export function validateAnalysisArgs(args) {
  if (!branches.some(schema => accepts(schema, args))) {
    fail('INVALID_ARGUMENT', 'Invalid arguments for the analysis action. See analyze help.',
      { requestedInputDispatched: false });
  }
  if (args.action === 'report') return { ...args, bodies: args.bodies ?? false };
  if (args.action === 'snapshot') return { ...args, bodies: args.bodies ?? false, sources: args.sources ?? false };
  if (args.action === 'get') return { ...args, view: args.view ?? 'detail' };
  if (args.action !== 'list') return args;
  const filter = args.filter ?? {};
  return { ...args, limit: args.limit ?? 30, filter: args.kind === 'network'
    ? { path: filter.path?.toLowerCase(), method: filter.method?.toUpperCase(), status: String(filter.status ?? '').toLowerCase() || undefined,
      type: filter.type?.toLowerCase() }
    : { text: filter.text?.toLowerCase(), level: filter.level === 'warning' ? 'warn' : filter.level } };
}
