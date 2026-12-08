import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { waitForAnalysis } from './analysis.mjs';

const script = '(()=>{const marker="😀";function crash(){throw Error(document.documentElement.dataset.frame+" synthetic failure");}window.investigationCrash=crash;})();\n//# sourceMappingURL=/forbidden.map';
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(value) {
  let n = value < 0 ? (-value * 2) + 1 : value * 2;
  let encoded = '';
  do {
    const digit = n % 32;
    n = Math.floor(n / 32);
    encoded += alphabet[digit + (n ? 32 : 0)];
  } while (n);
  return encoded;
}

export const sourceBytes = Buffer.from(script);
export const generatedColumn = script.indexOf('Error(') + 1;
export const originalPosition = { source: 'src/checkout.js', line: 3, column: 9 };
export const operatorMap = { version: 3, sources: [originalPosition.source], names: [],
  mappings: [generatedColumn - 1, 0, originalPosition.line - 1, originalPosition.column - 1].map(vlq).join(''),
  sourcesContent: ['// checkout\nfunction submit(){\n  throw new Error("synthetic"); // password=MAP_SECRET\n}\n'] };
export const digest = createHash('sha256').update(sourceBytes).digest('hex');

export async function installOperatorMap(root) {
  const directory = path.join(root, 'analysis-sources');
  await mkdir(directory, { recursive: true });
  const filename = path.join(directory, digest + '.map');
  await writeFile(filename, JSON.stringify(operatorMap));
  return filename;
}

const loadScript = `
const loadBundle=()=>new Promise(r=>{const s=document.createElement('script');s.src='/bundle.js?rev=2&token=URL_SECRET';s.onload=r;document.head.append(s)})
  .then(()=>{document.querySelector('#ready').textContent='Bundle ready';});`;
const parent = `<!doctype html><html data-frame="page"><meta charset="utf-8"><title>Investigation fixture</title>
<form><label>Reference <input value="example"></label><button value="ok">Submit normally</button><button value="fail">Submit with error</button></form>
<p id="ready">Fixture ready</p><p role="status" id="result"></p><button id="load">Load bundle</button><button id="duplicate">Load bundle again</button>
<label>Attachment <input id="attachment" type="file"></label><button id="choose">Choose local file</button>
<iframe title="Other frame" src="/frame"></iframe>
<script>${loadScript}
document.querySelector('#load').onclick=()=>{loadBundle();document.querySelector('iframe').contentWindow.postMessage('load',location.origin);};
document.querySelector('#choose').onclick=()=>document.querySelector('#attachment').click();
document.querySelector('#duplicate').onclick=()=>loadBundle().then(()=>document.querySelector('#result').textContent='Bundle loaded again');
document.querySelector('form').onsubmit=async event=>{
  event.preventDefault();
  const mode=event.submitter.value;
  const payload=mode==='ok'?{order:{count:1,label:'baseline'},password:'POST_SECRET'}:{order:{count:'one',items:[1,2]},password:'POST_SECRET'};
  const response=await fetch('/submit?mode='+mode+'&token=URL_SECRET',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
  await response.json();
  document.querySelector('#result').textContent='Submitted '+mode;
  if(mode==='fail'){
    document.querySelector('iframe').contentWindow.postMessage('fail',location.origin);
    setTimeout(window.investigationCrash,40);
  }
};</script>`;
const child = `<!doctype html><html data-frame="iframe"><meta charset="utf-8"><title>Unrelated frame</title><p id="ready">Fixture ready</p>
<script>${loadScript}addEventListener('message',event=>{if(event.data==='load')loadBundle();else setTimeout(window.investigationCrash,40);});</script>`;

export async function investigationFixture() {
  let mapRequests = 0;
  let submissions = 0;
  const compressed = gzipSync(sourceBytes);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.test');
    const reply = (status, mime, data, extra) => {
      res.writeHead(status, { 'Content-Type': mime, 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(data), ...extra });
      res.end(data);
    };
    req.resume();
    if (url.pathname === '/bundle.js') {
      reply(200, 'application/javascript; charset=utf-8', compressed, { 'Content-Encoding': 'gzip' });
    } else if (url.pathname === '/submit') {
      submissions++;
      if (url.searchParams.get('mode') === 'ok') reply(303, 'text/plain', 'continue', { Location: '/done?token=URL_SECRET' });
      else reply(422, 'application/json', JSON.stringify({ error: { reasonId: 17, details: ['invalid'] }, apiKey: 'RESPONSE_SECRET' }),
        { 'X-Fixture-Private': 'HEADER_SECRET' });
    } else if (url.pathname === '/done') reply(200, 'application/json', JSON.stringify({ success: true }));
    else if (url.pathname.endsWith('.map')) {
      mapRequests++;
      reply(404, 'text/plain', 'map is local');
    } else if (url.pathname === '/frame') reply(200, 'text/html; charset=utf-8', child);
    else reply(200, 'text/html; charset=utf-8', parent);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: 'http://127.0.0.1:' + server.address().port,
    get mapRequests() { return mapRequests; },
    get submissions() { return submissions; },
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    } };
}

export async function runInvestigationWorkflow({ browse, analyze, url, root }) {
  const open = await browse({ action: 'open', url });
  const tabId = open.tabId;
  assert.ok(tabId, JSON.stringify(open));
  const visibleInBoth = text => waitForAnalysis(async () => {
    const result = await browse({ action: 'observe', tabId, mode: 'full' });
    return result.text.split(text).length === 3;
  }, text);
  const list = (snapshotId, kind, filter) => analyze({ action: 'list', snapshotId, kind, filter });
  const click = async name => {
    const clicked = await browse({ action: 'click', tabId, target: { name, exact: true } });
    assert.equal(clicked.disposition, 'executed', JSON.stringify(clicked));
  };
  const ready = async () => {
    await visibleInBoth('Fixture ready');
    await click('Load bundle');
    await visibleInBoth('Bundle ready');
  };
  const capture = () => analyze({ action: 'snapshot', tabId, sources: true, bodies: true });
  await ready();
  await click('Submit normally');
  await waitForAnalysis(async () => (await browse({ action: 'network', tabId })).rows
    .some(row => row.u.includes('/done') && row.s === 200 && !row.st), 'completed redirect');
  const before = await capture();
  const ok = (await list(before.snapshotId, 'network', { path: '/submit', method: 'POST', status: 303 })).rows[0];
  assert.ok(ok);

  await browse({ action: 'navigate', tabId, url: url + '/next' });
  await ready();
  await click('Submit with error');
  await waitForAnalysis(async () => (await browse({ action: 'console', tabId })).rows
    .filter(row => row.msg.includes('synthetic failure')).length >= 2, 'both console errors');
  const after = await capture();
  const failed = (await list(after.snapshotId, 'network', { path: '/submit', method: 'POST', status: '4xx' })).rows[0];
  assert.ok(failed);
  const failures = (await list(after.snapshotId, 'console', { level: 'error', text: 'synthetic failure' })).rows;
  const main = failures.find(row => row.provenance.scope === 'page');
  const iframe = failures.find(row => row.provenance.scope === 'subframe');
  assert.ok(main && iframe, JSON.stringify(failures));
  assert.equal(failed.provenance.documentId, main.provenance.documentId);
  assert.notEqual(main.provenance.frameId, iframe.provenance.frameId);
  assert.notEqual(main.provenance.documentId, iframe.provenance.documentId);
  assert.notEqual(ok.provenance.documentId, main.provenance.documentId);

  const compare = await analyze({ action: 'compare', before: { snapshotId: before.snapshotId, id: ok.id },
    after: { snapshotId: after.snapshotId, id: failed.id } });
  assert.deepEqual(compare.status, { before: 303, after: 422, changed: true });
  assert.equal(compare.timings.tlsMs, undefined, 'Plain HTTP has no TLS duration to compare');
  assert.deepEqual(compare.redirects.before.hops.map(row => row.path), ['/submit', '/done']);
  assert.deepEqual(compare.redirects.after.hops.map(row => row.path), ['/submit']);
  assert.equal(compare.redirects.changed, true);
  assert.ok(compare.requestShape.changes.some(change => change.path === '/order/count'
    && change.before.type === 'number' && change.after.type === 'string'), JSON.stringify(compare));
  assert.ok(compare.requestShape.changes.some(change => change.path === '/order/items' && change.after.length === 2));
  const redirected = (await list(before.snapshotId, 'network', { path: '/done', status: 200 })).rows[0];
  const responseComparison = await analyze({ action: 'compare', before: { snapshotId: before.snapshotId, id: redirected.id },
    after: { snapshotId: after.snapshotId, id: failed.id } });
  assert.ok(responseComparison.responseShape.changes.some(change => change.path === '/success' && change.after === null));
  assert.ok(responseComparison.responseShape.changes.some(change => change.path === '/error/details' && change.after.length === 1));

  const get = (id, view) => analyze({ action: 'get', snapshotId: after.snapshotId, id, ...(view ? { view } : {}) });
  const network = await get(failed.id);
  assert.equal(network.initiator, 'engine-unavailable');
  assert.equal(network.timings.tlsMs, undefined);
  assert.deepEqual(Object.keys(network.responseHeaders).sort(), ['cache-control', 'content-type']);
  const body = await get(failed.id, 'responseBody');
  assert.equal(body.body.error.reasonId, 17);
  assert.doesNotMatch(JSON.stringify(body), /RESPONSE_SECRET/);
  const console = await get(main.id);
  assert.ok(console.relatedRequests.some(link => link.id === failed.id && link.relationship === 'candidate'
    && link.basis === 'same-frame-document-within-2s-companion-receipt'), JSON.stringify(console));
  assert.ok(!(await get(iframe.id)).relatedRequests.some(link => link.id === failed.id));
  const { stackFrame, generated } = console.frames[0];
  assert.equal(generated.line, 1);
  assert.equal(generated.column, generatedColumn);
  assert.equal(new URL(generated.url).pathname, '/bundle.js');
  const sourceArgs = { action: 'source', snapshotId: after.snapshotId, stackFrame, contextLines: 2 };
  const source = await analyze(sourceArgs);
  assert.equal(source.status, 'resolved', JSON.stringify(source));
  assert.equal(source.evidence, 'page-reported');
  assert.equal(source.provenance.relationship, 'http-correlated');
  assert.equal(source.provenance.sha256, digest);
  assert.deepEqual(source.original, originalPosition);
  assert.match(source.context.find(row => row.line === originalPosition.line).text, /throw new Error/);
  assert.doesNotMatch(JSON.stringify(source), /MAP_SECRET|URL_SECRET/);
  assert.deepEqual(await get(failed.id), network);
  assert.deepEqual(await get(main.id), console);

  const report = await analyze({ action: 'report', op: 'export', snapshotId: after.snapshotId,
    evidenceIds: [failed.id, main.id], bodies: true });
  const directory = path.join(root, report.directory);
  const [har, index, manifest] = await Promise.all(['har.json', 'evidence.json', 'manifest.json']
    .map(async file => JSON.parse(await readFile(path.join(directory, file), 'utf8'))));
  assert.equal(index.snapshotId, after.snapshotId);
  assert.deepEqual(index.coverage, after.coverage);
  const { snapshotId: _, ...consoleEvidence } = console;
  assert.deepEqual(index.console, [JSON.parse(JSON.stringify({ ...consoleEvidence,
    relatedRequests: consoleEvidence.relatedRequests.filter(link => link.id === failed.id) }))]);
  assert.deepEqual(index.network, [{ id: failed.id, harId: har.log.entries[0]._id, provenance: failed.provenance }]);
  assert.equal(har.log.entries.length, 1);
  assert.equal(har.log.entries[0].response.status, 422);
  assert.equal(har.log.entries[0].timings.ssl, -1);
  assert.deepEqual(JSON.parse(har.log.entries[0].response.content.text), body.body);
  assert.deepEqual(manifest.files, ['har.json', 'evidence.json']);
  assert.doesNotMatch(JSON.stringify([har, index, manifest]), /MAP_SECRET|URL_SECRET|HEADER_SECRET|RESPONSE_SECRET|POST_SECRET|iframe synthetic failure|"context":/);
  const live = (await browse({ action: 'network', tabId, filter: '/submit method:POST status:422' })).rows
    .find(row => row.s === 422 && !row.st);
  assert.ok(live);
  const completed = (await browse({ action: 'network', tabId, filter: '/done status:200' })).rows.find(row => !row.st);
  assert.ok(completed);
  const selected = await analyze({ action: 'snapshot', tabId, networkIds: [live.id, completed.id], bodies: true });
  assert.deepEqual(selected.counts, { network: 2, console: 0 });
  assert.equal(selected.coverage.selection, 'selected-http');
  assert.ok(selected.publishable);
  const selectedBody = await analyze({ action: 'get', snapshotId: selected.snapshotId, id: selected.evidenceIds[0], view: 'responseBody' });
  assert.deepEqual(selectedBody.body, body.body);
  return { tabId, snapshotId: after.snapshotId, network, console, source, sourceArgs, get, click, capture, list };
}
