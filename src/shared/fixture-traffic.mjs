import { fail } from './contract.mjs';

export function fixtureEndpoint(env = process.env) {
  const value = env.WB_TRAFFIC_FIXTURE;
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch {}
  if (!url || url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)
    || !url.port || url.pathname === '/' || url.href !== value || url.username || url.password || url.search || url.hash) {
    throw new Error('WB_TRAFFIC_FIXTURE requires one canonical HTTP loopback URL with an explicit port and data path');
  }
  return url;
}

const effects = ['fulfill', 'close', 'delay', 'break', 'throttle'];
export const trafficTool = {
  name: 'traffic',
  description: 'Control one GET fetch/XHR of the registered loopback fixture in a temporary Camoufox tab. Arm one effect for 30 seconds. A request breakpoint signals its ruleId and resolves once to continue, close or fulfill. With effect break and phase response, a text or JSON fixture that sends X-WB-Fixture-Break: response pauses before page delivery. Resolve with continue, or edit an X-WB-Fixture-Edit: data-v1 response with status, body, label or sampleCookie. Stop or handoff cancels a held request and releases a held original response. Read modifiedBy in browse network. Send one credential-free read from an original GET marked X-WB-Fixture-Data: replayable. GET is the default. HEAD reads metadata when the original response also listed HEAD in Allow. Both methods spend the same source. Select language en or ko to test a localized response.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action', 'tabId'],
    properties: { action: { type: 'string', enum: ['arm', 'resolve', 'disarm', 'send'] }, tabId: { type: 'string' },
      effect: { type: 'string', enum: [...effects, 'continue', 'edit'] }, ruleId: { type: 'string' },
      phase: { type: 'string', enum: ['request', 'response'] },
      from: { type: 'string' }, accept: { type: 'string', enum: ['text/plain', 'application/json'] },
      language: { type: 'string', enum: ['en', 'ko'] },
      method: { type: 'string', enum: ['GET', 'HEAD'] },
      bytesPerSecond: { type: 'integer', minimum: 16384, maximum: 16777216 },
      delayMs: { type: 'integer', minimum: 1, maximum: 3000 },
      body: { type: 'string', maxLength: 8192 }, mime: { type: 'string', enum: ['text/plain', 'application/json'] },
      label: { type: 'string', pattern: '^[a-z0-9-]{1,32}$' },
      sampleCookie: { type: 'string', enum: ['baseline', 'alternate'] },
      status: { type: 'integer', minimum: 200, maximum: 599 } } },
};

export function validateTraffic(args) {
  const invalid = () => fail('INVALID_ARGUMENT', 'Invalid fixture action, effect or response parameters', { requestedInputDispatched: false });
  const { action, tabId, ruleId, delayMs, body, mime = 'text/plain', status = 200 } = args ?? {};
  if (typeof tabId !== 'string' || !/^t[1-9]\d*$/.test(tabId)) invalid();
  const allowed = new Set(['action', 'tabId']);
  const result = { action, tabId };
  if (action === 'send') {
    const { from, accept = 'text/plain', method = 'GET' } = args;
    if (!['GET', 'HEAD'].includes(method)) invalid();
    if (typeof from !== 'string' || !/^n[1-9]\d*$/.test(from) || !['text/plain', 'application/json'].includes(accept)) invalid();
    allowed.add('from');
    allowed.add('accept');
    allowed.add('method');
    if (Object.hasOwn(args, 'language')) {
      if (!['en', 'ko'].includes(args.language)) invalid();
      allowed.add('language');
      result.language = args.language;
    }
    Object.assign(result, { from, accept, method });
  } else if (action !== 'disarm') {
    const effect = args.effect ?? (action === 'arm' ? 'fulfill' : undefined);
    if (action === 'resolve') {
      if (!['continue', 'close', 'fulfill', 'edit'].includes(effect) || !/^rule[1-9]\d*$/.test(ruleId) || typeof ruleId !== 'string') invalid();
      allowed.add('ruleId');
      result.ruleId = ruleId;
    } else if (action !== 'arm' || !effects.includes(effect)) invalid();
    allowed.add('effect');
    result.effect = effect;
    if (effect === 'break' && action === 'arm' && Object.hasOwn(args, 'phase')) {
      if (!['request', 'response'].includes(args.phase)) invalid();
      allowed.add('phase');
      result.phase = args.phase;
    }
    if (effect === 'throttle') {
      const rate = args.bytesPerSecond;
      if (!Number.isInteger(rate) || rate < 16384 || rate > 16777216) invalid();
      allowed.add('bytesPerSecond');
      result.bytesPerSecond = rate;
    }
    if (effect === 'delay') {
      if (!Number.isInteger(delayMs) || delayMs < 1 || delayMs > 3000) invalid();
      allowed.add('delayMs');
      result.delayMs = delayMs;
    }
    if (effect === 'edit') {
      const edits = ['status', 'body', 'label', 'sampleCookie'].filter(key => Object.hasOwn(args, key));
      if (!edits.length || (edits.includes('status') && ![200, 202, 400, 404, 422, 500, 503].includes(status))
        || (edits.includes('body') && (typeof body !== 'string' || Buffer.byteLength(body) > 8192))
        || (edits.includes('label') && (typeof args.label !== 'string' || !/^[a-z0-9-]{1,32}$/.test(args.label)))
        || (edits.includes('sampleCookie') && !['baseline', 'alternate'].includes(args.sampleCookie))) invalid();
      for (const key of edits) {
        allowed.add(key);
        result[key] = args[key];
      }
    }
    if (effect === 'fulfill') {
      if (typeof body !== 'string' || Buffer.byteLength(body) > 8192 || !Number.isInteger(status)
        || status < 200 || status > 599 || (status >= 300 && status < 400) || [204, 205].includes(status)
        || !['text/plain', 'application/json'].includes(mime)) invalid();
      if (mime === 'application/json') {
        try { JSON.parse(body); } catch { invalid(); }
      }
      for (const key of ['body', 'mime', 'status']) allowed.add(key);
      Object.assign(result, { body, mime, status });
    }
  }
  if (Object.keys(args).some(key => !allowed.has(key))) invalid();
  return result;
}
