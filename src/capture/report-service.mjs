import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { readOperatorFile } from '../browser/common/operator-files.mjs';
import { readReport, verifyReport } from '../shared/analysis/case-report.mjs';

const reportId = /^rpt_[0-9a-f-]{36}$/;
const rights = new Set(['summary', 'evidence']);

async function account(root, token) {
  const { input } = await readOperatorFile(path.join(root, 'analysis-library'), 'access.json', 64 * 1024);
  if (!input) return null;
  const { users } = JSON.parse(input);
  if (!Array.isArray(users) || users.length > 64) return null;
  const digest = createHash('sha256').update(token).digest();
  let match;
  const names = new Set(), hashes = new Set();
  for (const user of users) {
    if (!user || typeof user.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(user.name)
      || typeof user.tokenSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(user.tokenSha256)
      || names.has(user.name) || hashes.has(user.tokenSha256) || !user.reports || typeof user.reports !== 'object'
      || Array.isArray(user.reports) || Object.entries(user.reports).some(([id, grant]) => !reportId.test(id) || !rights.has(grant))) return null;
    names.add(user.name);
    hashes.add(user.tokenSha256);
    if (timingSafeEqual(Buffer.from(user.tokenSha256, 'hex'), digest)) match = user;
  }
  return match;
}

export function reportServer(root, { hostname = '127.0.0.1', tls } = {}) {
  let active = 0;
  const defaultPort = tls ? 443 : 80;
  async function read(req, res) {
    function send(status, data) {
      if (res.destroyed) return;
      const body = JSON.stringify(data);
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" });
      res.end(body);
    }
    const port = server.address()?.port;
    const [host, duplicateHost] = req.headersDistinct.host ?? [];
    const authority = host?.toLowerCase();
    if (req.method !== 'GET' || !port || duplicateHost !== undefined
      || (authority !== hostname + ':' + port && (port !== defaultPort || authority !== hostname))) {
      return send(403, {});
    }
    const authorization = req.headersDistinct.authorization;
    const bearer = authorization?.length === 1 && /^Bearer ([a-f0-9]{64})$/.exec(authorization[0]);
    if (!bearer) return send(401, {});
    if (active >= 4) return send(503, {});
    active++;
    const responseDone = tls && finished(res, { cleanup: true }).catch(() => {});
    const deadline = tls && setTimeout(() => res.destroy(), 30000).unref();
    try {
      const user = await account(root, bearer[1]);
      if (res.destroyed) return;
      if (!user) return send(401, {});
      if (req.url === '/reports') return send(200, { user: user.name, reports: user.reports });
      const route = /^\/reports\/(rpt_[a-f0-9-]{36})(\/evidence)?$/.exec(req.url);
      if (!route || !Object.hasOwn(user.reports, route[1]) || (route[2] && user.reports[route[1]] !== 'evidence')) return send(404, {});
      const found = await readReport(root, null, route[1]);
      if (res.destroyed) return;
      if (!found) return send(404, {});
      const verification = verifyReport(found.files, found.location);
      if (verification.status !== 'ok' || verification.reportId !== route[1]) return send(409, {});
      const report = JSON.parse(found.files['report.json']);
      if (report.reportId !== route[1]) return send(409, {});
      const current = await account(root, bearer[1]);
      if (!current || current.name !== user.name || !Object.hasOwn(current.reports, route[1])
        || (route[2] && current.reports[route[1]] !== 'evidence')) return send(404, {});
      if (route[2]) return send(200, report);
      const { title, createdAt, findings } = report;
      return send(200, { reportId: route[1], title, createdAt, findings, verification: verification.status });
    } catch { return send(503, {}); }
    finally {
      if (responseDone) {
        await responseDone;
        clearTimeout(deadline);
      }
      active--;
    }
  }
  const limits = { maxHeaderSize: 16384 };
  const server = tls ? https.createServer({ ...limits, ...tls, minVersion: 'TLSv1.2', handshakeTimeout: 10000,
    headersTimeout: 10000, requestTimeout: 15000, connectionsCheckingInterval: 1000 }, read) : http.createServer(limits, read);
  server.maxHeadersCount = 0;
  server.maxConnections = 32;
  if (tls) server.setTimeout(15000);
  return server;
}
