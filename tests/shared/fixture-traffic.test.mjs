import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureEndpoint, validateTraffic } from '../../src/shared/fixture-traffic.mjs';

test('only an operator-selected loopback data endpoint admits bounded fixture operations', () => {
  assert.equal(fixtureEndpoint({}), null);
  const endpoint = 'http://127.0.0.1:8080/sample';
  assert.equal(fixtureEndpoint({ WB_TRAFFIC_FIXTURE: endpoint }).href, endpoint);
  for (const url of [endpoint + '?token=x', endpoint + '#fragment', 'http://127.0.0.1/sample',
    'http://user@127.0.0.1:8080/sample', 'https://example.org/sample', 'http://2130706433:8080/sample']) {
    assert.throws(() => fixtureEndpoint({ WB_TRAFFIC_FIXTURE: url }));
  }
  const arm = { action: 'arm', tabId: 't1', body: 'data' };
  assert.equal(validateTraffic(arm).effect, 'fulfill');
  const responseBreak = { action: 'arm', tabId: 't1', effect: 'break', phase: 'response' };
  assert.deepEqual(validateTraffic(responseBreak), responseBreak);
  for (const args of [{ ...responseBreak, phase: 'headers' }, { ...arm, phase: 'response' },
    { action: 'send', tabId: 't1', from: 'n1', phase: 'response' }]) {
    assert.throws(() => validateTraffic(args), { code: 'INVALID_ARGUMENT' });
  }
  const edit = { action: 'resolve', tabId: 't1', ruleId: 'rule1', effect: 'edit' };
  assert.deepEqual(validateTraffic({ ...edit, body: '', sampleCookie: 'alternate' }), { ...edit, body: '', sampleCookie: 'alternate' });
  for (const args of [edit, { ...edit, status: 301 }, { ...edit, body: 'x'.repeat(8193) }, { ...edit, label: 'a\r\nb' },
    { ...edit, headers: { 'Set-Cookie': 'unrelated' } }, { ...edit, sampleCookie: 'session' }, { ...edit, mime: 'text/html' },
    { ...edit, action: 'arm', status: 200 }]) {
    assert.throws(() => validateTraffic(args), { code: 'INVALID_ARGUMENT' });
  }
  const send = { action: 'send', tabId: 't1', from: 'n1' };
  assert.equal(validateTraffic({ ...send, language: 'ko' }).language, 'ko');
  for (const args of [{ ...arm, language: 'en' }, { ...send, language: 'en, *' }, { ...send, language: null }]) {
    assert.throws(() => validateTraffic(args), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(validateTraffic(send).method, 'GET');
  assert.equal(validateTraffic({ ...send, method: 'HEAD' }).method, 'HEAD');
  for (const method of ['POST', 'PUT', 'head', '', null]) {
    assert.throws(() => validateTraffic({ ...send, method }), { code: 'INVALID_ARGUMENT' });
  }
  assert.throws(() => validateTraffic({ ...arm, method: 'HEAD' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => validateTraffic({ action: 'resolve', tabId: 't1', ruleId: 'rule1', effect: 'continue', method: 'HEAD' }),
    { code: 'INVALID_ARGUMENT' });
  for (const args of [{ ...arm, endpoint }, { ...arm, headers: {} }, { ...arm, status: 302 },
    { ...arm, body: '한'.repeat(3000) }, { ...arm, mime: 'text/html' }, { ...arm, mime: 'application/json' },
    { ...arm, effect: 'break' }, { action: 'resolve', tabId: 't1', ruleId: 'rule1', effect: 'delay' },
    { action: 'arm', tabId: 't1', effect: 'delay', delayMs: 3001 },
    { action: 'send', tabId: 't1', from: 'n1', method: 'POST' }]) {
    assert.throws(() => validateTraffic(args), { code: 'INVALID_ARGUMENT' });
  }
});
