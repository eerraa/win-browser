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

export const trafficTool = {
  name: 'traffic',
  description: 'Arm one temporary Camoufox tab for the next top-frame GET fetch of the registered fixture endpoint. The synthetic response expires in 30 seconds. Network evidence names the rule. Stop and handoff discard it.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action', 'tabId'],
    properties: { action: { type: 'string', enum: ['arm', 'disarm'] }, tabId: { type: 'string' },
      body: { type: 'string', maxLength: 8192 }, mime: { type: 'string', enum: ['text/plain', 'application/json'] },
      status: { type: 'integer', minimum: 200, maximum: 599 } } },
};

export function validateTraffic(args) {
  const invalid = () => fail('INVALID_ARGUMENT', 'Expected arm with a bounded text or JSON fixture response, or disarm with tabId', { requestedInputDispatched: false });
  if (!args || !['arm', 'disarm'].includes(args.action) || typeof args.tabId !== 'string' || !/^t[1-9]\d*$/.test(args.tabId)) invalid();
  const { action, tabId, body, mime = 'text/plain', status = 200 } = args;
  const allowed = action === 'arm' ? ['action', 'tabId', 'body', 'mime', 'status'] : ['action', 'tabId'];
  if (Object.keys(args).some(key => !allowed.includes(key))) invalid();
  if (action === 'disarm') return { action, tabId };
  if (typeof body !== 'string' || Buffer.byteLength(body) > 8192 || !Number.isInteger(status)
    || status < 200 || status > 599 || (status >= 300 && status < 400) || [204, 205].includes(status)
    || !['text/plain', 'application/json'].includes(mime)) invalid();
  if (mime === 'application/json') {
    try { JSON.parse(body); } catch { invalid(); }
  }
  return { action, tabId, body, mime, status };
}
