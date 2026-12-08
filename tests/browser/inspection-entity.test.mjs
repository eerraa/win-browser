import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectEntity, inspectRequest, base64Entity, inspectResponse } from '../../src/browser/devtools/inspection-entity.mjs';

test('masked JSON preserves number lexemes, whitespace and duplicate public keys, and replaces entire nested secrets', () => {
  const raw = '{ "v":9007199254740993,"v":0,"token":{"z":"CANARY"},"token":"CANARY" }';
  const result = inspectEntity({ bytes: Buffer.from(raw), type: 'application/json' });
  assert.deepEqual(result, { status: 'complete', representation: 'projected-utf8',
    masked: 2, text: '{ "v":9007199254740993,"v":0,"token":"[redacted]","token":"[redacted]" }' });
  assert.equal(inspectEntity({ text: raw.slice(0, -1), type: 'application/json' }).status, 'invalid-message');
  assert.equal(inspectEntity({ text: raw, type: 'application/json' }, 16).status, 'over-limit');
});

test('entity provenance distinguishes decoder strings, exact bytes and missing request parts', () => {
  const text = '한글', bytes = Buffer.from(text);
  assert.equal(inspectEntity({ bytes, type: 'text/plain' }).representation, 'entity-bytes');
  assert.equal(inspectEntity({ text, type: 'text/plain' }).representation, 'projected-utf8');
  assert.equal(inspectRequest('text/plain', undefined, text, '7', true).status, 'incomplete');
  assert.equal(inspectRequest('text/plain', bytes.toString('base64'), undefined, '6', true).representation, 'entity-bytes');
  assert.equal(base64Entity('====', 2048).status, 'unavailable');
  assert.equal(inspectEntity({ bytes: Buffer.from([255]), type: 'text/plain' }).status, 'invalid-message');
  assert.equal(inspectEntity({ bytes: Buffer.from([255]), type: 'application/octet-stream' }).status, 'opaque');
});

test('JWT metadata and structured SSE, Socket.IO and SignalR redact before returning bounded messages', () => {
  const json = '{"message":"hello","token":{"a":"CANARY"}}';
  for (const [codec, text] of [['sse', 'data: ' + json + '\n\n'], ['socketio', '42["event",' + json + ']'],
    ['signalr', json + '\x1e'], ['jwt', ['{"alg":"HS256"}', json].map(v => Buffer.from(v).toString('base64url')).join('.') + '.AA']]) {
    const result = inspectEntity({ text, codec });
    assert.equal(result.status, 'complete', codec);
    assert.ok(!JSON.stringify(result).includes('CANARY'));
  }
  for (const [codec, text] of [['sse', 'data: unfinished\n'], ['socketio', '42[CANARY'], ['signalr', json], ['jwt', 'a.b.c']]) {
    assert.deepEqual(inspectEntity({ text, codec }), { status: 'invalid-message', representation: 'decoded', codec });
  }
});

test('bounded binary decoders expose framing, field numbers and MessagePack structure without opaque leaves', () => {
  const bytes = Buffer.from([0x12, 6, ...Buffer.from('CANARY')]);
  const fields = [{ number: 2, wire: 2, length: 6 }];
  assert.deepEqual(inspectEntity({ bytes, codec: 'protobuf' }).value, fields);
  assert.deepEqual(inspectEntity({ bytes: Buffer.concat([Buffer.from([0, 0, 0, 0, 8]), bytes]), codec: 'grpc' }).value, [{ length: 8, fields }]);
  const packed = Buffer.from([0x81, 0xa1, 107, 0xa6, ...Buffer.from('CANARY')]);
  assert.deepEqual(inspectEntity({ bytes: packed, codec: 'messagepack' }).value, { type: 'map', items: [[{ type: 'string', length: 1 }, { type: 'string', length: 6 }]] });
  for (const [codec, data] of [['grpc', [0, 0, 0, 128, 0]], ['protobuf', [0xff]], ['messagepack', [0x81]]]) {
    assert.equal(inspectEntity({ bytes: Buffer.from(data), codec }).status, 'invalid-message');
  }
  assert.equal(inspectEntity({ bytes: Buffer.alloc(20, 0x91), codec: 'messagepack' }).status, 'over-limit');
});

test('responses with uncertain fixture edits, truncated buffers or incomplete RDP evidence stay unavailable', async () => {
  assert.equal((await inspectResponse({}, { modifiedBy: { edits: 'body', outcome: 'uncertain' } })).status, 'fixture-body-edit');
  const cdp = { devtoolsCommand: async () => ({ truncated: true, body: 'prefix' }) };
  assert.equal((await inspectResponse(cdp, { mt: 'text/plain' })).status, 'unavailable');
  const rdp = { rdpResponseBody: async () => ({ text: 'prefix', complete: false }) };
  assert.equal((await inspectResponse(rdp, { source: 'rdp' })).status, 'unavailable');
});
