const id = '^n[1-9][0-9]{0,12}$';
const networkId = new RegExp(id);
export const inspectionSchema = {
  type: 'object', required: ['op'], additionalProperties: false,
  description: 'Owned-tab inspection. read/compare require outer id. Compare summarizes engine evidence; request raw, hex or decoded for both payload projections. Search up to eight records per page, newest first. Outer filter narrows recorded URLs, methods and statuses before header/body search. Pass nextBefore to before.',
  properties: {
    op: { enum: ['read', 'compare', 'search'] }, side: { enum: ['request', 'response'] },
    view: { enum: ['summary', 'raw', 'hex', 'decoded', 'source', 'source-hex'] }, codec: { enum: ['sse', 'socketio', 'signalr', 'grpc', 'protobuf', 'messagepack', 'jwt'] },
    otherId: { type: 'string', pattern: id }, before: { type: 'string', pattern: id },
    header: { type: 'string', minLength: 1, maxLength: 128 }, body: { type: 'string', minLength: 1, maxLength: 128 },
  },
};

export function validInspection(args) {
  const value = args.inspection;
  if (!value || Array.isArray(value) || typeof value !== 'object'
    || Object.keys(args).some(k => !['action', 'tabId', 'id', 'inspection', 'filter'].includes(k))) return false;
  for (const [name, item] of Object.entries(value)) {
    if (!Object.hasOwn(inspectionSchema.properties, name) || typeof item !== 'string') return false;
    const rule = inspectionSchema.properties[name];
    if (rule.enum && !rule.enum.includes(item)) return false;
    if (rule.pattern && !networkId.test(item)) return false;
    if (rule.maxLength && (!item.trim() || item.length > rule.maxLength)) return false;
  }
  if (value.codec && (value.view === 'source' || value.view === 'source-hex')) return false;
  if (value.op === 'search') return args.id === undefined
    && (value.header !== undefined || value.body !== undefined || (typeof args.filter === 'string' && args.filter.trim().length > 0))
    && value.view === undefined && value.otherId === undefined;
  return ['read', 'compare'].includes(value.op) && typeof args.id === 'string' && networkId.test(args.id)
    && (value.op === 'compare') === (value.otherId !== undefined)
    && args.filter === undefined && value.header === undefined && value.body === undefined && value.before === undefined;
}
