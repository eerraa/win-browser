import test from 'node:test';
import assert from 'node:assert/strict';
import { handoffHttpPolicy, inspectionPolicy } from '../../src/shared/inspection-policy.mjs';

test('inspection registration is explicit and bounded field masks also work on default registrations', () => {
  const config = inspectionPolicy({ WB_MASK_FIELDS: 'X-Customer, account,x-customer' });
  assert.equal(config.enabled, false);
  assert.deepEqual(config.fields, ['x-customer', 'account']);
  assert.ok(config.masks('ACCOUNT'));
  assert.equal(inspectionPolicy({ WB_INSPECTION: '1' }).enabled, true);
  for (const env of [{ WB_INSPECTION: 'true' }, { WB_MASK_FIELDS: 'canary,.*' }, { WB_MASK_FIELDS: 'a,'.repeat(17) }]) {
    assert.throws(() => inspectionPolicy(env), error => !error.message.includes('canary'));
  }
});

test('handoff HTTP metadata requires an explicit registration and rejects other values', () => {
  for (const value of [undefined, '0', '']) assert.equal(handoffHttpPolicy({ WB_HANDOFF_HTTP: value }), false);
  assert.equal(handoffHttpPolicy({ WB_HANDOFF_HTTP: '1' }), true);
  assert.throws(() => handoffHttpPolicy({ WB_HANDOFF_HTTP: 'true' }), /WB_HANDOFF_HTTP/);
});
