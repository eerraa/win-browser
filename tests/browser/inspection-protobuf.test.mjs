import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { digest, expectedSample, framed, sample, schemaRoutes, writeSchemas } from '../fixtures/inspection-protobuf.mjs';

process.env.WB_INSPECTION = '1';
process.env.WB_MASK_FIELDS = 'account';
const { InspectionSchemas } = await import('../../src/browser/devtools/inspection-schemas.mjs');
const { inspectEntity } = await import('../../src/browser/devtools/inspection-entity.mjs');

const origin = 'http://127.0.0.1:8754';

async function configured(t, routes = schemaRoutes(origin)) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wb-inspect-schema-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = await writeSchemas(root, routes);
  const schemas = new InspectionSchemas(root);
  await schemas.ready;
  return { root, directory, schemas };
}

test('schema registration selects exact owner origin, path, method, side and observed MIME', async t => {
  const { schemas, root } = await configured(t);
  const matched = schemas.match(origin + '/message?local=1', 'POST');
  assert.equal(matched.request.codec, 'protobuf');
  assert.equal(matched.response.descriptor, digest);
  assert.equal(schemas.match(origin + '/message', 'GET'), undefined);
  assert.equal(schemas.match(origin + '/message/', 'POST'), undefined);
  assert.equal(schemas.match('http://localhost:8754/message', 'POST'), undefined);
  assert.equal(schemas.match(origin + '/grpc', 'GET').request, undefined);
  assert.equal(new InspectionSchemas(root, false).match(origin + '/message', 'POST'), undefined);
  const wrong = inspectEntity({ bytes: sample(), codec: 'protobuf', type: 'application/octet-stream', schema: matched.response });
  assert.equal(wrong.schema, undefined);
  assert.equal(wrong.value[0].number, 1);
});

test('schema registration denies duplicate routes, damaged digests, missing types and linked directories', async t => {
  const routes = schemaRoutes(origin);
  const duplicate = await configured(t, [...routes, routes[0]]);
  assert.equal(duplicate.schemas.match(origin + '/message', 'POST'), undefined);
  const { root, directory } = await configured(t, routes.map(rule => ({ ...rule, message: 'missing.Message' })));
  const read = async root => {
    const schemas = new InspectionSchemas(root);
    await schemas.ready;
    return schemas.match(origin + '/message', 'POST');
  };
  assert.equal(await read(root), undefined);
  await writeSchemas(root, routes);
  const other = await mkdtemp(path.join(os.tmpdir(), 'wb-inspect-schema-'));
  t.after(() => rm(other, { recursive: true, force: true, maxRetries: 5 }));
  await symlink(directory, path.join(other, 'inspection-schemas'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await read(other), undefined);
  await writeFile(path.join(directory, digest + '.binpb'), sample());
  assert.equal(await read(root), undefined);
});

test('schema projection validates wire bounds and masks aliases, maps and nested fields', async t => {
  const { schemas } = await configured(t);
  const schema = schemas.match(origin + '/message', 'POST').response;
  const read = bytes => inspectEntity({ bytes, type: 'application/protobuf', schema });
  const body = read(sample());
  assert.equal(body.status, 'complete', JSON.stringify(body));
  assert.deepEqual(JSON.parse(JSON.stringify(body.value)), expectedSample);
  assert.equal(JSON.stringify(body).includes('PRIVATE_SCHEMA_CANARY'), false);
  for (const bytes of [
    [0x08, 1],
    [0x0a, 0x81, 0x80, 0x80, 0x80, 0x10, 65],
    [0x0a, 1, 255],
    [0x2a, 2, 0x08, 1],
    [0x32, 1, 0x80],
    [0x3a, 2, 0x08, 1],
    [0x73, 0x7c],
    [0x14],
  ]) assert.equal(read(Buffer.from(bytes)).status, 'invalid-message', Buffer.from(bytes).toString('hex'));
  assert.equal(read(Buffer.from([0x73, 0x08, 0x00, 0x74])).status, 'complete');
  assert.equal(read(Buffer.concat([Buffer.from([0x32, 0x81, 8]), Buffer.alloc(1025)])).status, 'over-limit');
  assert.equal(inspectEntity({ text: 'fixture-label', type: 'application/protobuf', schema }).status, 'bytes-unavailable');
});

test('schema gRPC projection checks compression, framing and aggregate expanded size', async t => {
  const { schemas } = await configured(t);
  const schema = schemas.match(origin + '/grpc', 'GET').response;
  const read = (bytes, grpcEncoding = 'gzip') => inspectEntity({ bytes, type: 'application/grpc+proto', schema, grpcEncoding });
  const body = read(Buffer.concat([framed(gzipSync(sample()), true), framed(sample())]));
  assert.deepEqual(JSON.parse(JSON.stringify(body.value)), [expectedSample, expectedSample]);
  assert.equal(read(framed(gzipSync(sample()), true), 'identity').status, 'unsupported-compression');
  assert.equal(read(framed(sample(), true)).status, 'invalid-message');
  assert.equal(read(framed(sample()).subarray(0, -1)).status, 'invalid-message');
  assert.equal(read(framed(gzipSync(Buffer.alloc(16385)), true)).status, 'over-limit');
  const oversized = framed(gzipSync(Buffer.concat([Buffer.from([0x7a, 0x80, 0x40]), Buffer.alloc(8192)])), true);
  assert.equal(read(Buffer.concat([oversized, oversized])).status, 'over-limit');
});
