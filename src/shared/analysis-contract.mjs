import { fail } from './contract.mjs';

export const ANALYSIS_LIMITS = Object.freeze({
  httpEntries: 100, webSocketConnections: 10, framesPerConnection: 10, bodyBytes: 16 * 1024,
  bundleBytes: 4 * 1024 * 1024, exportsPerConnection: 20, timeoutMs: 30000,
});

const catalog = Object.freeze({
  help: 'List the analysis actions.',
  status: 'Report the engine, companion state and export capabilities.',
  report: 'Export one owned tab with op:"export" and tabId. Set bodies:true to include eligible masked JSON.',
});

export const analysisHelp = () => Object.entries(catalog).map(([action, meaning]) => `${action} ${meaning}`).join('\n');

export const analysisSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { type: 'string', enum: Object.keys(catalog) },
    op: { const: 'export' },
    tabId: { type: 'string', minLength: 1, maxLength: 128, description: 'Tab ID returned by browse on this connection.' },
    bodies: { type: 'boolean', default: false },
  },
  if: { properties: { action: { const: 'report' } } },
  then: { required: ['op', 'tabId'] },
  else: { not: { anyOf: ['op', 'tabId', 'bodies'].map(field => ({ required: [field] })) } },
};

export const analysisCapabilities = engine => ({
  http: 'supported', jsonBodies: 'best-effort', webSocketFrames: engine === 'camoufox' ? 'supported' : 'unsupported',
});

export function validateAnalysisArgs(args) {
  const invalid = reason => fail('INVALID_ARGUMENT', reason, { requestedInputDispatched: false });
  if (!args || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(catalog, args.action)) {
    invalid('Unknown analysis action');
  }
  const allowed = args.action === 'report' ? ['action', 'op', 'tabId', 'bodies'] : ['action'];
  if (Object.keys(args).some(key => !allowed.includes(key))) invalid('Unexpected argument for this analysis action');
  if (args.action !== 'report') return args;
  if (args.op !== 'export') invalid('report requires op:"export"');
  if (typeof args.tabId !== 'string' || args.tabId.length < 1 || args.tabId.length > 128) invalid('report requires a tabId');
  if (Object.hasOwn(args, 'bodies') && typeof args.bodies !== 'boolean') invalid('bodies must be a boolean');
  return { ...args, bodies: args.bodies ?? false };
}
