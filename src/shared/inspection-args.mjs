const id = '^n[1-9][0-9]{0,12}$';
const networkId = new RegExp(id);
export const inspectionSchema = {
  type: 'object', required: ['op'], additionalProperties: false,
  description: 'Owned-tab inspection. read/compare require outer id. Compare engine headers and entities, or the latest directional messages of two WebSockets. Search header/body literals in up to eight records, newest first. Pass nextBefore to before. Binary codecs expose bounded structure.',
  properties: {
    op: { enum: ['read', 'compare', 'search'] }, side: { enum: ['request', 'response'] },
    view: { enum: ['raw', 'hex', 'decoded', 'source', 'source-hex'] }, codec: { enum: ['sse', 'socketio', 'signalr', 'grpc', 'protobuf', 'messagepack', 'jwt'] },
    otherId: { type: 'string', pattern: id }, before: { type: 'string', pattern: id },
    header: { type: 'string', minLength: 1, maxLength: 128 }, body: { type: 'string', minLength: 1, maxLength: 128 },
  },
};

export function validInspection(args) {
  const value = args.inspection;
  if (!value || Array.isArray(value) || typeof value !== 'object'
    || Object.keys(args).some(k => !['action', 'tabId', 'id', 'inspection'].includes(k))) return false;
  for (const [name, item] of Object.entries(value)) {
    if (!Object.hasOwn(inspectionSchema.properties, name) || typeof item !== 'string') return false;
    const rule = inspectionSchema.properties[name];
    if (rule.enum && !rule.enum.includes(item)) return false;
    if (rule.pattern && !networkId.test(item)) return false;
    if (rule.maxLength && (!item.trim() || item.length > rule.maxLength)) return false;
  }
  if (value.codec && (value.view === 'source' || value.view === 'source-hex')) return false;
  if (value.op === 'search') return args.id === undefined && (value.header !== undefined || value.body !== undefined)
    && value.view === undefined && value.otherId === undefined;
  return ['read', 'compare'].includes(value.op) && typeof args.id === 'string' && networkId.test(args.id)
    && (value.op === 'compare') === (value.otherId !== undefined)
    && value.header === undefined && value.body === undefined && value.before === undefined;
}
