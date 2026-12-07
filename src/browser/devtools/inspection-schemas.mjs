import { createHash } from 'node:crypto';
import path from 'node:path';
import { createFileRegistry, fromBinary } from '@bufbuild/protobuf';
import { FileDescriptorSetSchema } from '@bufbuild/protobuf/wkt';
import { inspectionRegistration } from '../../shared/inspection-policy.mjs';
import { readOperatorFile } from '../common/operator-files.mjs';
import { DEVTOOLS_LIMITS as L } from './limits.mjs';

const ROUTES = 64;
const SETS = 8;
const FIELD_LIMIT = 1024;
const MANIFEST_BYTES = 32768;
const DESCRIPTOR_BYTES = 131072;
const FILE_LIMIT = 48;
const MAX_DEPTH = 16;
const HASH = /^[0-9a-f]{64}$/;
const NAME = /^(?:[A-Za-z_][A-Za-z0-9_]*\.)*[A-Za-z_][A-Za-z0-9_]*$/;
const BAD_NAMES = new Set(['__proto__', 'constructor', 'prototype', '$typeName', '$unknown']);
const scopedKey = (origin, pathname, method) => JSON.stringify([origin, pathname, method]);
const text = new TextDecoder('utf-8', { fatal: true });
const responses = new WeakMap();

export function bindResponseSchema(entry, schema) {
  if (schema) responses.set(entry, schema);
}

export function responseSchema(entry) {
  return responses.get(entry);
}

function route(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 7) return undefined;
  const { origin, pathname, method, side, codec, descriptor, message } = input;
  if (typeof origin !== 'string' || typeof pathname !== 'string' || origin.length > 512 || pathname.length > 2048
    || !pathname.startsWith('/') || /[?#]/.test(pathname) || typeof method !== 'string' || !/^[A-Z][A-Z0-9-]{0,19}$/.test(method)
    || !['request', 'response'].includes(side) || !['protobuf', 'grpc'].includes(codec)
    || typeof descriptor !== 'string' || !HASH.test(descriptor) || typeof message !== 'string' || message.length > 256 || !NAME.test(message)) {
    return undefined;
  }
  const url = URL.parse(pathname, origin);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.origin !== origin
    || url.pathname !== pathname || url.username || url.password) return undefined;
  return { key: scopedKey(origin, pathname, method), side, codec, descriptor, message };
}

function validGraph(set) {
  if (!set.file.length || set.file.length > FILE_LIMIT) return false;
  const files = new Map(set.file.map(file => [file.name, file]));
  if (files.size !== set.file.length || files.has('')) return false;
  const active = new Set(), checked = new Map();
  function fileDepth(name) {
    if (checked.has(name)) return checked.get(name);
    const file = files.get(name);
    if (!file || active.has(name)) throw new Error('Invalid descriptor dependency');
    active.add(name);
    const depth = 1 + Math.max(0, ...file.dependency.map(fileDepth));
    active.delete(name);
    checked.set(name, depth);
    return depth;
  }
  let fields = 0;
  function validMessage(message, depth) {
    fields += message.field.length + 1;
    return depth <= MAX_DEPTH && fields <= FIELD_LIMIT && !BAD_NAMES.has(message.name)
      && message.field.every(field => !BAD_NAMES.has(field.name) && !BAD_NAMES.has(field.jsonName))
      && message.oneofDecl.every(oneof => !BAD_NAMES.has(oneof.name))
      && message.nestedType.every(nested => validMessage(nested, depth + 1));
  }
  return set.file.every(file => fileDepth(file.name) <= MAX_DEPTH && file.messageType.every(message => validMessage(message, 1)));
}

async function readRegistry(directory, digest, check) {
  const { input } = await readOperatorFile(directory, digest + '.binpb', DESCRIPTOR_BYTES, check);
  if (!input || createHash('sha256').update(input).digest('hex') !== digest) return undefined;
  try {
    const set = fromBinary(FileDescriptorSetSchema, input, { recursionLimit: 48, readUnknownFields: false });
    return validGraph(set) ? createFileRegistry(set) : undefined;
  } catch { return undefined; }
}

async function load(directory) {
  const signal = AbortSignal.timeout(L.commandMs);
  const check = () => signal.throwIfAborted();
  const { input } = await readOperatorFile(directory, 'manifest.json', MANIFEST_BYTES, check);
  if (!input) return undefined;
  const raw = JSON.parse(text.decode(input));
  if (!raw || raw.version !== 1 || Object.keys(raw).length !== 2 || !Array.isArray(raw.routes) || raw.routes.length > ROUTES) return undefined;
  const rules = raw.routes.map(route);
  if (rules.some(rule => !rule)) return undefined;
  const keys = new Set(rules.map(rule => `${rule.key}:${rule.side}`));
  const digests = [...new Set(rules.map(rule => rule.descriptor))];
  if (keys.size !== rules.length || digests.length > SETS) return undefined;
  const registries = new Map(await Promise.all(digests.map(async digest => [digest, await readRegistry(directory, digest, check)])));
  const result = new Map();
  for (const rule of rules) {
    const type = registries.get(rule.descriptor)?.getMessage(rule.message);
    if (!type) continue;
    const bySide = result.get(rule.key) ?? {};
    bySide[rule.side] = { codec: rule.codec, type, descriptor: rule.descriptor };
    result.set(rule.key, bySide);
  }
  return result;
}

export class InspectionSchemas {
  #routes;

  constructor(dataRoot, enabled = inspectionRegistration.enabled) {
    if (enabled && dataRoot) {
      this.ready = load(path.join(dataRoot, 'inspection-schemas')).then(
        routes => { this.#routes = routes; },
        () => {},
      );
    }
  }

  match(rawUrl, method) {
    if (!this.#routes || typeof rawUrl !== 'string' || rawUrl.length > 8192) return undefined;
    const url = URL.parse(rawUrl);
    if (!url || url.username || url.password) return undefined;
    return this.#routes.get(scopedKey(url.origin, url.pathname, method));
  }
}
