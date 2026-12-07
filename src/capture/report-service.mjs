import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { readOperatorFile } from '../browser/analysis/operator-files.mjs';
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

export function reportServer(root) {
  let active = 0;
  const server = http.createServer(async (req, res) => {
    function send(status, data) {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" });
      res.end(JSON.stringify(data));
    }
    if (req.method !== 'GET' || req.headers.host !== '127.0.0.1:' + server.address().port) return send(403, {});
    const bearer = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '');
    if (!bearer) return send(401, {});
    if (active >= 4) return send(503, {});
    active++;
    try {
      const user = await account(root, bearer[1]);
      if (!user) return send(401, {});
      if (req.url === '/reports') return send(200, { user: user.name, reports: user.reports });
      const route = /^\/reports\/(rpt_[a-f0-9-]{36})(\/evidence)?$/.exec(req.url);
      if (!route || !Object.hasOwn(user.reports, route[1]) || (route[2] && user.reports[route[1]] !== 'evidence')) return send(404, {});
      const found = await readReport(root, null, route[1]);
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
    finally { active--; }
  });
  server.maxConnections = 32;
  return server;
}
