import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { create, toBinary } from '@bufbuild/protobuf';
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import { FieldDescriptorProto_Label as Label, FieldDescriptorProto_Type as Type, FileDescriptorSetSchema } from '@bufbuild/protobuf/wkt';
import { waitForAnalysis } from './analysis.mjs';

const field = (number, name, type, extra) => ({ number, name, type, label: Label.OPTIONAL, ...extra });
const sampleType = 'wb.fixture.Sample';
export const descriptor = toBinary(FileDescriptorSetSchema, create(FileDescriptorSetSchema, { file: [{
  name: 'sample.proto', package: 'wb.fixture', syntax: 'proto3',
  messageType: [{
    name: 'Sample',
    oneofDecl: [{ name: 'variant' }],
    nestedType: [
      { name: 'Child', field: [field(1, 'label', Type.STRING)] },
      { name: 'LabelsEntry', options: { mapEntry: true }, field: [field(1, 'key', Type.STRING), field(2, 'value', Type.STRING)] },
    ],
    field: [
      field(1, 'label', Type.STRING),
      field(2, 'counter', Type.UINT64),
      field(3, 'display_value', Type.STRING, { jsonName: 'account' }),
      field(4, 'blob', Type.BYTES),
      field(5, 'private_token', Type.MESSAGE, { typeName: '.' + sampleType + '.Child' }),
      field(6, 'counts', Type.UINT32, { label: Label.REPEATED }),
      field(7, 'labels', Type.MESSAGE, { typeName: '.' + sampleType + '.LabelsEntry', label: Label.REPEATED }),
      field(8, 'alternate', Type.STRING, { oneofIndex: 0 }),
      field(9, 'chosen', Type.INT32, { oneofIndex: 0 }),
    ],
  }],
}] }));
export const digest = createHash('sha256').update(descriptor).digest('hex');

export function sample(hidden = 'PRIVATE_SCHEMA_CANARY') {
  const out = new BinaryWriter();
  out.tag(1, 2).string('fixture-label').tag(2, 0).uint64(9007199254740997n);
  out.tag(3, 2).string(hidden).tag(4, 2).bytes(Buffer.from(hidden));
  out.tag(5, 2).fork().tag(1, 2).string(hidden).join();
  out.tag(6, 2).fork().uint32(1).uint32(150).join().tag(6, 0).uint32(2);
  out.tag(7, 2).fork().tag(1, 2).string('ordinary').tag(2, 2).string('value').join();
  out.tag(7, 2).fork().tag(1, 2).string('account').tag(2, 2).string(hidden).join();
  out.tag(8, 2).string(hidden).tag(9, 0).int32(-4).tag(63, 2).string(hidden);
  return Buffer.from(out.finish());
}

export const expectedSample = {
  label: 'fixture-label', counter: '9007199254740997', display_value: '[redacted]', blob: { type: 'bytes' },
  private_token: '[redacted]', counts: [1, 150, 2], labels: [{ key: 'account', value: '[redacted]' }, { key: 'ordinary', value: 'value' }],
  chosen: -4,
};

export function framed(bytes, compressed = false) {
  const header = Buffer.alloc(5);
  header[0] = Number(compressed);
  header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
}

export function schemaRoutes(origin) {
  return [
    { origin, pathname: '/message', method: 'POST', side: 'request', codec: 'protobuf', descriptor: digest, message: sampleType },
    { origin, pathname: '/message', method: 'POST', side: 'response', codec: 'protobuf', descriptor: digest, message: sampleType },
    { origin, pathname: '/grpc', method: 'GET', side: 'response', codec: 'grpc', descriptor: digest, message: sampleType },
    { origin, pathname: '/mismatch', method: 'GET', side: 'response', codec: 'grpc', descriptor: digest, message: sampleType },
  ];
}

export async function writeSchemas(dataRoot, routes) {
  const directory = path.join(dataRoot, 'inspection-schemas');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, digest + '.binpb'), descriptor);
  await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ version: 1, routes }));
  return directory;
}

export async function protobufInspectionFixture(dataRoot) {
  const binary = sample();
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><script>
        const body = Uint8Array.from(atob('${binary.toString('base64')}'), x => x.charCodeAt(0));
        for (const path of ['/message?a', '/message?b']) fetch(path, {
          method: 'POST', headers: {'content-type':'application/protobuf'}, body
        }).then(r => r.arrayBuffer());
        for (const path of ['/grpc', '/mismatch', '/unmapped']) fetch(path).then(r => r.arrayBuffer());
      </script>`);
      return;
    }
    req.resume();
    req.on('end', () => {
      const grpc = url.pathname === '/grpc';
      const bytes = grpc ? framed(gzipSync(binary), true) : url.search === '?b' ? sample('ALTERED_SCHEMA_CANARY') : binary;
      res.writeHead(200, { 'content-type': grpc ? 'application/grpc+proto' : 'application/protobuf', 'content-length': bytes.length,
        date: 'Thu, 01 Jan 1970 00:00:00 GMT',
        ...(grpc ? { 'grpc-encoding': 'gzip' } : {}) });
      res.end(bytes);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const close = () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); };
  try { await writeSchemas(dataRoot, schemaRoutes(url)); }
  catch (error) { await close(); throw error; }
  return { url, close };
}

export async function verifyProtobufInspection(network) {
  const rows = await waitForAnalysis(async () => {
    const { rows } = await network({});
    const done = rows?.filter(item => !item.st && item.s === 200 && /\/(message|grpc|mismatch|unmapped)(?:\?|$)/.test(item.u));
    return done?.length === 5 && done;
  }, 'schema fixture');
  const [left, right] = rows.filter(row => row.u.includes('/message'));
  const read = async (id, options = {}) => (await network({ id, inspection: { op: 'read', ...options } })).records[0].body;
  const expected = JSON.parse(JSON.stringify(expectedSample));
  const request = await read(left.id, { side: 'request' });
  assert.deepEqual(JSON.parse(JSON.stringify(request.value)), expected, JSON.stringify(request));
  assert.equal(request.schema.descriptor, digest);
  const detail = await network({ id: left.id });
  assert.equal(JSON.stringify(detail).includes('PRIVATE_SCHEMA_CANARY'), false);
  const compared = await network({ id: left.id, inspection: { op: 'compare', otherId: right.id, view: 'decoded' } });
  assert.deepEqual(JSON.parse(JSON.stringify(compared.records[0].body.value)), expected);
  assert.equal(compared.source.body.verdict, 'different');
  assert.equal(compared.visibleVerdict, 'visible-equal');
  assert.equal((await read(left.id, { view: 'source-hex' })).status, 'structure-only');
  const grpc = await read(rows.find(row => row.u.endsWith('/grpc')).id);
  assert.deepEqual(JSON.parse(JSON.stringify(grpc.value)), [expected], JSON.stringify(grpc));
  for (const pathname of ['/mismatch', '/unmapped']) {
    const body = await read(rows.find(row => row.u.endsWith(pathname)).id);
    assert.equal(body.status, 'complete');
    assert.equal(body.schema, undefined);
    assert.equal(body.value[0].number, 1);
  }
  assert.deepEqual((await network({ inspection: { op: 'search', body: 'fixture-label' } })).matches.sort(),
    [left.id, right.id, rows.find(row => row.u.endsWith('/grpc')).id].sort());
  assert.deepEqual((await network({ inspection: { op: 'search', body: 'PRIVATE_SCHEMA_CANARY' } })).matches, []);
}
