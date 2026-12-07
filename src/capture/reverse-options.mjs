import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { readOperatorFile } from '../browser/common/operator-files.mjs';
import { readTlsFile } from './tls-options.mjs';

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8);
loopback.addAddress('::1', 'ipv6');
const wildcard = new BlockList();
wildcard.addAddress('0.0.0.0');
wildcard.addAddress('::', 'ipv6');

export const REVERSE_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

const family = address => isIP(address) === 6 ? 'ipv6' : 'ipv4';
const fields = (value, ...names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(name => names.includes(name));

export const portOf = origin => Number(origin.port || (origin.protocol === 'https:' ? 443 : 80));

export function boundOrigin(origin, port) {
  const bound = new URL(origin);
  bound.port = String(port);
  return bound;
}

function originOf(value) {
  const url = typeof value === 'string' && URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.href !== url.origin + '/') {
    throw new Error('Expected an HTTP or HTTPS origin');
  }
  return url;
}

function archiveRoutes(input) {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || !input.length || input.length > 32) throw new Error('Invalid entity archive routes');
  const routes = new Set();
  for (const route of input) {
    if (!fields(route, 'method', 'path') || !REVERSE_METHODS.has(route.method) || typeof route.path !== 'string'
      || !route.path.startsWith('/') || route.path.startsWith('//') || route.path.length > 1024
      || /[?#\\\x00-\x20\x7f-\uffff]/.test(route.path)) throw new Error('Invalid entity archive route');
    routes.add(route.method + ' ' + route.path);
  }
  if (routes.size !== input.length) throw new Error('Duplicate entity archive routes');
  return routes;
}

export function loopbackReverseOptions(listenPort, upstreamPort, tls) {
  const scheme = tls ? 'https' : 'http';
  return {
    listener: { address: '127.0.0.1', origin: new URL(scheme + '://127.0.0.1:' + listenPort),
      tls: tls && { cert: tls.cert, key: tls.key } },
    upstream: { address: '127.0.0.1', origin: new URL(scheme + '://127.0.0.1:' + upstreamPort), ca: tls?.ca },
    local: true,
  };
}

export async function readReverseOptions(filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw new Error('Expected an absolute config path');
  const { input } = await readOperatorFile(path.dirname(filename), path.basename(filename), 16384);
  if (!input?.length) throw new Error('Capture config unavailable');
  const config = JSON.parse(input);
  if (!fields(config, 'version', 'listener', 'upstream', 'archiveEntities') || config.version !== 1
    || !fields(config.listener, 'address', 'origin', 'cert', 'key')
    || !fields(config.upstream, 'address', 'origin', 'ca')) throw new Error('Invalid capture config');
  const { listener, upstream } = config;
  const listenerOrigin = originOf(listener.origin);
  const upstreamOrigin = originOf(upstream.origin);
  const secureListener = listenerOrigin.protocol === 'https:';
  const secureUpstream = upstreamOrigin.protocol === 'https:';
  const entities = archiveRoutes(config.archiveEntities);
  if (!isIP(listener.address) || !isIP(upstream.address) || wildcard.check(upstream.address, family(upstream.address))
    || portOf(upstreamOrigin) === 0 || (!secureListener && !loopback.check(listener.address, family(listener.address)))
    || (secureListener ? typeof listener.cert !== 'string' || typeof listener.key !== 'string'
      : listener.cert !== undefined || listener.key !== undefined)
    || (upstream.ca !== undefined && (!secureUpstream || typeof upstream.ca !== 'string'))
    || (entities && !secureUpstream)) {
    throw new Error('Invalid capture endpoints');
  }
  let tls;
  if (secureListener) {
    const [cert, key] = await Promise.all([listener.cert, listener.key].map(readTlsFile));
    tls = { cert, key };
  }
  const ca = upstream.ca === undefined ? undefined : await readTlsFile(upstream.ca);
  return { listener: { address: listener.address, origin: listenerOrigin, tls },
    upstream: { address: upstream.address, origin: upstreamOrigin, ca }, entities };
}

export function isSelfRoute({ listener, upstream }, port) {
  if (port !== portOf(upstream.origin)) return false;
  const listening = new BlockList();
  const listenFamily = family(listener.address);
  if (wildcard.check(listener.address, listenFamily)) {
    for (const addresses of Object.values(networkInterfaces())) {
      for (const { address } of addresses) {
        if (family(address) === listenFamily) listening.addAddress(address, listenFamily);
      }
    }
    if (listenFamily === 'ipv4') listening.addSubnet('127.0.0.0', 8);
    else listening.addAddress('::1', 'ipv6');
  } else listening.addAddress(listener.address, listenFamily);
  return listening.check(upstream.address, family(upstream.address));
}
