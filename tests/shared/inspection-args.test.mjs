import test from 'node:test';
import assert from 'node:assert/strict';
import { validateArgs } from '../../src/shared/contract.mjs';
import { browserTool } from '../../src/mcp/tool.mjs';

test('the registered network inspection schema and strict per-operation arguments agree', () => {
  const args = { action: 'network', tabId: 't1', id: 'n1', inspection: { op: 'read', view: 'hex' } };
  assert.ok(browserTool({ inspection: true }).inputSchema.properties.inspection);
  assert.equal(browserTool({ inspection: false }).inputSchema.properties.inspection, undefined);
  assert.throws(() => validateArgs(args, false), { message: 'Unexpected argument: inspection' });
  assert.equal(validateArgs(args, true), args);
  const search = { action: 'network', tabId: 't1', filter: '/orders status:5xx', inspection: { op: 'search' } };
  assert.equal(validateArgs(search, true), search);
  assert.throws(() => validateArgs({ ...args, filter: search.filter }, true), { message: 'Invalid network inspection arguments' });
  for (const inspection of [{ op: 'read', before: 'n2' }, { op: 'compare' }, { op: 'search', body: 'CANARY' },
    { op: 'read', codec: 'CANARY' }, { op: 'read', secret: 'CANARY' }]) {
    assert.throws(() => validateArgs({ ...args, inspection }, true), { message: 'Invalid network inspection arguments' });
  }
});
