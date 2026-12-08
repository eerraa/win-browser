export function inspectionPolicy(env = process.env) {
  const option = env.WB_INSPECTION ?? '';
  if (!['', '0', '1'].includes(option)) throw new Error('WB_INSPECTION must be 0 or 1');
  const list = env.WB_MASK_FIELDS ?? '';
  const fields = list ? list.split(',').map(name => name.trim().toLowerCase()) : [];
  if (list.length > 1024 || fields.length > 16 || fields.some(name => !/^[a-z0-9_.-]{1,64}$/.test(name))) {
    throw new Error('WB_MASK_FIELDS accepts up to 16 comma-separated field names');
  }
  const names = new Set(fields);
  return Object.freeze({ enabled: option === '1', fields: Object.freeze([...names]), masks: name => names.has(String(name).toLowerCase()) });
}

export const inspectionRegistration = inspectionPolicy();

export function handoffHttpPolicy(env = process.env) {
  const option = env.WB_HANDOFF_HTTP ?? '';
  if (!['', '0', '1'].includes(option)) throw new Error('WB_HANDOFF_HTTP must be 0 or 1');
  return option === '1';
}

export const handoffHttpEnabled = handoffHttpPolicy();
