import assert from 'node:assert/strict';
import test from 'node:test';

process.env.WB_MASK_FIELDS = 'custom,x-request-id,realm,error,code';
const { redactHeaders, redactURL, redactBody, maskCompleteJson } = await import('../../src/browser/common/redact.mjs');
const { mergeCorrelation, errorCodesOf, oauthOf, textExcerpt, setCookieAttributes } = await import('../../src/browser/devtools/evidence.mjs');

test('registration masks reach header, URL, body and derived report evidence before serialization', () => {
  const marker = 'PrivateFixtureMarker';
  const body = JSON.stringify({ custom: { sub: marker }, keep: 'visible' });
  for (const output of [redactHeaders({ Custom: marker }), redactURL('https://example.test/?custom=' + marker),
    redactBody(body, 200), maskCompleteJson(body, 200), redactBody('invalid custom=' + marker, 200),
    mergeCorrelation({}, 'request', { 'x-request-id': marker, 'www-authenticate': 'Bearer realm="' + marker + '"' }),
    errorCodesOf(JSON.stringify({ error: { status: marker }, code: marker })),
    oauthOf('https://example.test/?error=' + marker), textExcerpt('custom ' + marker, 250)]) {
    assert.ok(!String(JSON.stringify(output)).includes(marker));
  }
  assert.deepEqual(mergeCorrelation({}, 'request', { 'x-request-id': marker }).request['x-request-id'], { status: 'masked' });
  assert.ok(redactBody(body, 200).includes('visible'));
  const cookies = setCookieAttributes([{ name: 'Set-Cookie', value: 'custom=' + marker + '; HttpOnly' },
    { name: 'Set-Cookie', value: 'visible=' + marker + '; SameSite=' + marker + '; Domain=' + marker }]);
  assert.deepEqual(cookies, { rows: [{ samesite: 'unrecognized', domain: true }], omitted: 1 });
});
