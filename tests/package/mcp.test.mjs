import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, realpath, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { linuxProcesses } from './linux-processes.mjs';
import { FirefoxRdpClient } from '../../src/browser/camoufox/rdp.mjs';
import { estimateTokens } from '../../src/browser/perception/render.mjs';
import { bounded } from '../../src/shared/async.mjs';
import { WORKER_PROBE_EXPRESSION } from '../fixtures/worker-probe.mjs';
import { importSaz } from '../../src/browser/analysis/saz-import.mjs';
import { sessionArchive } from '../fixtures/session-archive.mjs';
import { inspectionFixture, verifyInspection, verifySocketInspection } from '../fixtures/inspection.mjs';
import { headerInspectionFixture, verifyHeaderInspection } from '../fixtures/inspection-headers.mjs';
import { entityInspectionFixture, verifyEntityInspection } from '../fixtures/inspection-entities.mjs';
import { protobufInspectionFixture, verifyProtobufInspection } from '../fixtures/inspection-protobuf.mjs';
import { handoffHttpFixture } from '../fixtures/handoff-http.mjs';
import { analysisFixture, readBundle, waitForAnalysis } from '../fixtures/analysis.mjs';
import { trafficFixture } from '../fixtures/traffic.mjs';
import { incidentApp } from '../fixtures/incident-app.mjs';
import { installOperatorMap, investigationFixture, runInvestigationWorkflow } from '../fixtures/investigation.mjs';

const artifact = process.env.WB_PACKAGE_DIR;
assert.ok(artifact && path.isAbsolute(artifact), 'Set WB_PACKAGE_DIR to the exact packaged win-browser folder');
const repoVersion = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')).version;
const executable = path.join(artifact, 'bin', process.platform === 'win32' ? 'bridge.exe' : 'bridge');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const dataOf = result => JSON.parse(result.content.find(part => part.type === 'text').text);
const textOf = result => result.content.find(part => part.type === 'text').text;
const tabOf = result => textOf(result).match(/\btab=(t\d+)/)?.[1];
const has = (result, text) => textOf(result).includes(JSON.stringify(text).slice(1, -1));
const valueOf = result => JSON.parse(textOf(result).match(/\nvalue (.*)/)[1]);
function refOf(result, role, name) {
  const match = textOf(result).match(new RegExp(`(e\\d+) ${role} ${JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.ok(match, `Expected ${role} "${name}" in:\n${textOf(result)}`);
  return match[1];
}
async function diagnostic(connection, result) {
  if (!result.isError) return textOf(result);
  const tabId = tabOf(result);
  const state = tabId
    ? textOf(await connection.call({ action: 'observe', tabId }))
    : JSON.stringify(await connection.status());
  return `${textOf(result)}\n--- follow-up ---\n${state}`;
}
async function until(predicate, label) {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    const result = await predicate();
    if (result) return result;
    await delay(20);
  }
  throw new Error(`Timed out: ${label}`);
}
function processes(name) {
  if (process.platform === 'linux') return linuxProcesses(name, artifact, process.env.WB_CAMOUFOX_PATH);
  const shell = path.join(process.env.SYSTEMROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; '
    + `@(Get-CimInstance Win32_Process -Filter "Name='${name}'" | Select-Object ProcessId, ParentProcessId, CommandLine) | ConvertTo-Json -Compress`;
  return new Promise((resolve, reject) => execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve([].concat(JSON.parse(stdout.trim() || '[]')));
    }));
}
async function connectionEnvironment(t, { omitAuthority = false } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'browser-package-한글-'));
  const env = {};
  const windows = process.platform === 'win32';
  const keys = windows ? ['SYSTEMROOT', 'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'USERPROFILE', 'COMSPEC']
    : ['HOME', 'LANG', 'LC_CTYPE', 'LC_ALL', 'DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'TMPDIR'];
  for (const key of keys) if (process.env[key]) env[key] = process.env[key];
  env.PATH = windows ? path.join(process.env.SYSTEMROOT, 'System32') : '/usr/bin:/bin';
  env.ELECTRON_RUN_AS_NODE = '1';
  if (!omitAuthority) env.WB_AUTHORITY = 'connection';
  env.WB_DATA_DIR = directory;
  if (process.env.WB_CAMOUFOX_PATH) env.WB_CAMOUFOX_PATH = process.env.WB_CAMOUFOX_PATH;
  const errors = [];
  t.after(async () => {
    await writeFile(path.join(directory, 'test-stderr.log'), errors.join('\n'));
    console.log(`Packaged MCP logs: ${directory}`);
  });
  return { directory, env, errors };
}
async function plainClient(t, context) {
  const client = new Client({ name: 'plain-registration-check', version: '1.0.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: executable, args: ['--mcp'], cwd: os.tmpdir(), env: context.env, stderr: 'pipe',
  });
  transport.stderr.on('data', bytes => context.errors.push(bytes.toString('utf8')));
  await client.connect(transport);
  t.after(() => client.close());
  const descriptor = (await client.listTools()).tools.find(tool => tool.name === 'browse');
  assert.ok(descriptor);
  const call = args => client.callTool({ name: 'browse', arguments: args });
  const status = async () => dataOf(await call({ action: 'status' }));
  const channel = (await status()).channel;
  return { client, descriptor, channel, call, status };
}

async function withFixtureToolbar(context, tabId, run) {
  const profileRoot = (context.directory + path.sep).toLowerCase();
  const port = await until(async () => {
    const browser = (await processes('camoufox.exe')).find(process =>
      process.CommandLine?.toLowerCase().includes(profileRoot) && process.CommandLine.includes('-juggler-pipe'));
    return Number(browser?.CommandLine.match(/--start-debugger-server\s+(\d+)/)?.[1]);
  }, 'fixture Camoufox toolbar');
  const rdp = new FirefoxRdpClient(port);
  try {
    assert.equal(await rdp.ensureConnected(), true);
    const toolbarForTab = `
      const windows = Services.wm.getEnumerator('navigator:browser');
      let bar;
      while (windows.hasMoreElements()) {
        const candidate = windows.getNext().document.getElementById('wb-agent-nav-bar');
        if (candidate?._wbTabId !== ${JSON.stringify(tabId)} || candidate.style.display === 'none') continue;
        bar = candidate;
        break;
      }`;
    const clickToolbar = action => rdp.chromeEval(`(() => {
      ${toolbarForTab}
      if (!bar) return false;
      const button = ${JSON.stringify(action)} === 'stop' ? bar._wbStop
        : bar._wbPrimaryAction === 'resume' ? bar._wbPrimary : null;
      if (!button || button.disabled) return false;
      button.click();
      return true;
    })()`);
    const toolbarStatus = () => rdp.chromeEval(`(() => {
      ${toolbarForTab}
      return bar?._wbStatus.textContent || '';
    })()`);
    await run(clickToolbar, toolbarStatus);
  } finally {
    rdp.close();
  }
}

test('packaged session archive restores exact bytes only after password authentication', { timeout: 20000 }, async t => {
  const context = await connectionEnvironment(t);
  const file = name => path.join(context.directory, name);
  const archive = (operation, source, output, password) => new Promise((resolve, reject) => {
    const child = spawn(executable, ['--archive', operation, file(source), file(output)], { stdio: 'pipe', windowsHide: true });
    let message = '';
    child.stdout.on('data', chunk => { message += chunk; });
    child.stderr.on('data', chunk => { message += chunk; });
    child.once('error', reject);
    child.once('exit', code => resolve({ code, message }));
    child.stdin.end(password + '\n');
  });
  const bytes = Buffer.from('{  "log":{"version":"1.2","entries":[]} }\r\n', 'utf8');
  await writeFile(file('original.har'), bytes);
  assert.deepEqual(await archive('seal', 'original.har', 'sealed.zip', 'sample-password'), { code: 0, message: '' });
  const wrong = await archive('open', 'sealed.zip', 'wrong.har', 'wrong-password');
  assert.notEqual(wrong.code, 0);
  assert.doesNotMatch(wrong.message, /wrong-password/);
  await assert.rejects(stat(file('wrong.har')), { code: 'ENOENT' });
  assert.deepEqual(await archive('open', 'sealed.zip', 'restored.har', 'sample-password'), { code: 0, message: '' });
  assert.deepEqual(await readFile(file('restored.har')), bytes);
  await writeFile(file('restored.har'), 'keep');
  assert.notEqual((await archive('open', 'sealed.zip', 'restored.har', 'sample-password')).code, 0);
  assert.equal(await readFile(file('restored.har'), 'utf8'), 'keep');
});

test('packaged reverse HTTP capture forwards external client bytes and reports completed and unavailable upstreams', { timeout: 15000 }, async t => {
  const body = Buffer.from([0, 255, 128, 13, 10, 0, 3]);
  let received = 0;
  const target = http.createServer(async (req, res) => {
    received++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (!Buffer.concat(chunks).equals(body) || req.url !== '/test?hidden=SAMPLE' || req.headers['x-hop']) {
      res.writeHead(400).end();
      return;
    }
    res.writeHead(201, { 'content-type': 'application/octet-stream', 'set-cookie': ['a=SAMPLE', 'b=SAMPLE'] }).end(body);
  });
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  t.after(() => { target.closeAllConnections(); target.close(); });
  const context = await connectionEnvironment(t);
  const output = path.join(context.directory, 'capture.har');
  const child = spawn(executable, ['--local-http-proxy', '0', String(target.address().port), output], { stdio: 'pipe', windowsHide: true });
  const ended = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  t.after(() => { child.stdin.end(); if (child.exitCode === null) child.kill(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value);
  const { listening } = await next();
  assert.match(listening, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal((await fetch(listening, { headers: { origin: 'https://example.invalid' } })).status, 403);
  const reply = await new Promise((resolve, reject) => {
    const req = http.request(listening + '/test?hidden=SAMPLE', { method: 'POST',
      headers: { connection: 'close, x-hop', 'x-hop': 'SAMPLE' } }, resolve);
    req.on('error', reject);
    req.end(body);
  });
  assert.equal(reply.statusCode, 201);
  assert.deepEqual(reply.headers['set-cookie'], ['a=SAMPLE', 'b=SAMPLE']);
  const chunks = [];
  for await (const chunk of reply) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), body);
  const event = await next();
  assert.deepEqual(event, { method: 'POST', status: 201, complete: true, requestBodyBytes: 7, responseBodyBytes: 7, elapsedMs: event.elapsedMs });
  assert.ok(Number.isInteger(event.elapsedMs) && event.elapsedMs >= 0);
  const upstreamHost = '127.0.0.1:' + target.address().port;
  const forwarded = await new Promise((resolve, reject) => {
    const req = http.request(listening, { path: 'http://' + upstreamHost + '/test?hidden=SAMPLE',
      method: 'POST', headers: { host: upstreamHost } }, resolve);
    req.on('error', reject);
    req.end(body);
  });
  const explicitBody = [];
  for await (const chunk of forwarded) explicitBody.push(chunk);
  assert.deepEqual(Buffer.concat(explicitBody), body);
  assert.equal((await next()).complete, true);
  assert.equal(received, 2);
  await new Promise(resolve => target.close(resolve));
  assert.equal((await fetch(listening)).status, 502);
  const failed = await next();
  assert.deepEqual([failed.status, failed.complete], [null, false]);
  child.stdin.end();
  assert.equal(await ended, 0);
  const saved = await readFile(output, 'utf8');
  assert.doesNotMatch(saved, /SAMPLE|hidden=|set-cookie/);
  const { log } = JSON.parse(saved);
  assert.deepEqual(log.entries.map(entry => entry.response.status), [201, 201, 0]);
  assert.equal(log.entries[0].request.url, 'http://' + upstreamHost + '/test');
  assert.deepEqual(log.entries[0]._observed, { complete: true, requestBodyBytes: 7, responseBodyBytes: 7 });
  assert.equal(log._coverage.omitted, 0);
  await assert.rejects(fetch(listening));
});

test('packaged HTTPS reverse capture uses the supplied TLS identities and publishes the local outcome', { timeout: 15000 }, async t => {
  const fixtures = name => new URL('../fixtures/capture-test-' + name + '.pem', import.meta.url);
  const [key, cert] = await Promise.all(['key', 'loopback'].map(name => readFile(fixtures(name))));
  const context = await connectionEnvironment(t);
  const keyFile = path.join(context.directory, 'fixture-key.pem');
  const certFile = path.join(context.directory, 'fixture-cert.pem');
  const output = path.join(context.directory, 'tls.har');
  await Promise.all([writeFile(keyFile, key), writeFile(certFile, cert)]);
  const binary = Buffer.from([0, 255, 128, 13, 10, 0, 3]);
  let reached = 0;
  const app = https.createServer({ key, cert }, async (req, res) => {
    reached++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (!binary.equals(bytes) || req.url !== '/tls?session=PRIVATE') return res.writeHead(400).end();
    res.writeHead(201, { 'set-cookie': ['a=PRIVATE', 'b=PRIVATE'] }).end(bytes);
  });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const child = spawn(executable, ['--reverse-https', '0', String(app.address().port), certFile, keyFile, certFile, output],
    { stdio: 'pipe', windowsHide: true });
  const ended = new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
  t.after(() => {
    child.stdin.end();
    if (child.exitCode === null) child.kill();
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value);
  const { listening } = await next();
  assert.match(listening, /^https:\/\/127\.0\.0\.1:\d+$/);
  const request = (url, options = {}, host) => new Promise((resolve, reject) => {
    const req = https.request(url, { ca: cert, agent: false, ...options }, res => resolve(res));
    if (host) req.setHeader('host', host);
    req.on('error', reject);
    req.end(options.method === 'POST' ? binary : undefined);
  });
  const rejected = await request(listening, {}, 'other.invalid');
  assert.equal(rejected.statusCode, 403);
  rejected.resume();
  const reply = await request(listening + '/tls?session=PRIVATE', { method: 'POST', headers: { origin: listening } });
  assert.equal(reply.statusCode, 201);
  assert.deepEqual(reply.headers['set-cookie'], ['a=PRIVATE', 'b=PRIVATE']);
  const chunks = [];
  for await (const chunk of reply) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), binary);
  const row = await next();
  assert.deepEqual([row.status, row.complete, row.requestBodyBytes, row.responseBodyBytes], [201, true, binary.length, binary.length]);
  assert.equal(reached, 1);
  const socket = net.connect({ host: '127.0.0.1', port: Number(new URL(listening).port) });
  t.after(() => socket.destroy());
  const disconnected = new Promise(resolve => socket.once('close', resolve));
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  child.stdin.end();
  await disconnected;
  assert.equal(await ended, 0);
  const saved = await readFile(output, 'utf8');
  assert.doesNotMatch(saved, /PRIVATE|session=|set-cookie/);
  assert.equal(JSON.parse(saved).log.entries[0].request.url, 'https://127.0.0.1:' + app.address().port + '/tls');
});

test('packaged application capture preserves one upstream identity for terminal and browser clients', { timeout: 60000 }, async t => {
  const context = await connectionEnvironment(t);
  const configFile = path.join(context.directory, 'capture.json');
  const output = path.join(context.directory, 'application.har');
  const pem = name => fileURLToPath(new URL('../fixtures/capture-test-' + name + '.pem', import.meta.url));
  const [key, serverCert, listenerCert] = await Promise.all(['key', 'wrong-name', 'loopback'].map(name => readFile(pem(name))));
  const sample = Buffer.from([0, 255, 23, 128]);
  const received = [];
  const app = https.createServer({ key, cert: serverCert }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ url: req.url, host: req.headers.host, sni: req.socket.servername,
      forwarded: req.headers.forwarded, alias: req.headers['x-forwarded-host'], body: Buffer.concat(chunks) });
    if (req.url === '/application') {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Pinned application</title><p>Pinned application</p>');
    } else res.writeHead(201, { 'set-cookie': ['a=PRIVATE', 'b=PRIVATE'] }).end(sample);
  });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const upstreamHost = 'fixture.invalid:' + app.address().port;
  const portFinder = net.createServer();
  await new Promise(resolve => portFinder.listen(0, '127.0.0.1', resolve));
  const samePort = portFinder.address().port;
  await new Promise(resolve => portFinder.close(resolve));
  await writeFile(configFile, JSON.stringify({ version: 1,
    listener: { address: '127.0.0.1', origin: 'http://127.0.0.1:' + samePort },
    upstream: { address: '127.0.0.1', origin: 'http://fixture.invalid:' + samePort } }));
  await assert.rejects(promisify(execFile)(executable, ['--reverse-app', configFile], { windowsHide: true }),
    { code: 1, stdout: '' });
  async function start(listener, captureFile) {
    await writeFile(configFile, JSON.stringify({ version: 1, listener,
      upstream: { address: '127.0.0.1', origin: 'https://' + upstreamHost, ca: pem('wrong-name') } }));
    const args = ['--reverse-app', configFile, ...(captureFile ? [captureFile] : [])];
    const child = spawn(executable, args, { stdio: 'pipe', windowsHide: true });
    const done = new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
    t.after(() => { child.stdin.end(); if (child.exitCode === null && child.signalCode === null) child.kill(); });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async () => JSON.parse((await lines.next()).value);
    const { listening } = await next();
    return { listening, next, async close() { child.stdin.end(); assert.equal(await done, 0); } };
  }

  const capture = await start({ address: '127.0.0.1', origin: 'https://127.0.0.1:0',
    cert: pem('loopback'), key: pem('key') }, output);
  const terminal = (route, options = {}, foreignHost) => new Promise((resolve, reject) => {
    const req = https.request(capture.listening, { ...options, path: route, ca: listenerCert, agent: false }, async res => {
      try {
        const parts = [];
        for await (const part of res) parts.push(part);
        resolve({ status: res.statusCode, cookies: res.headers['set-cookie'], body: Buffer.concat(parts) });
      } catch (error) { reject(error); }
    });
    if (foreignHost) req.setHeader('host', foreignHost);
    req.on('error', reject);
    req.end(options.method === 'POST' ? sample : undefined);
  });
  assert.equal((await terminal('/sample', {}, 'other.invalid')).status, 403);
  assert.equal((await terminal('https://' + upstreamHost + '/sample')).status, 403);
  assert.equal((await terminal('/sample', { headers: { origin: 'https://other.invalid' } })).status, 403);
  const reply = await terminal('/sample?secret=PRIVATE', { method: 'POST', headers: {
    origin: capture.listening, forwarded: 'host=other.invalid', 'x-forwarded-host': 'other.invalid',
  } });
  assert.deepEqual(reply, { status: 201, cookies: ['a=PRIVATE', 'b=PRIVATE'], body: sample });
  const row = await capture.next();
  assert.deepEqual([row.complete, row.requestBodyBytes, row.responseBodyBytes], [true, sample.length, sample.length]);
  assert.deepEqual(received, [{ url: '/sample?secret=PRIVATE', host: upstreamHost, sni: 'fixture.invalid',
    forwarded: undefined, alias: undefined, body: sample }]);
  await capture.close();
  const saved = await readFile(output, 'utf8');
  assert.doesNotMatch(saved, /PRIVATE|secret=|set-cookie/);
  assert.equal(JSON.parse(saved).log.entries[0].request.url, 'https://' + upstreamHost + '/sample');

  const browserCapture = await start({ address: '127.0.0.1', origin: 'http://127.0.0.1:0' });
  for (const engine of ['camoufox', 'electron']) {
    const browserContext = await connectionEnvironment(t);
    browserContext.env.WB_ENGINE = engine;
    const browser = await plainClient(t, browserContext);
    const opened = await browser.call({ action: 'open', url: browserCapture.listening + '/application' });
    assert.equal(opened.isError, false, textOf(opened));
    assert.match(textOf(opened), /Pinned application/);
    await browser.client.close();
  }
  await browserCapture.close();
  assert.equal(received.filter(row => row.url === '/application' && row.host === upstreamHost && row.sni === 'fixture.invalid').length, 2);
});

function launchCapture(t, args) {
  const child = spawn(executable, args, { stdio: 'pipe', windowsHide: true });
  const done = new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  t.after(() => {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  child.stderr.resume();
  return { child, done };
}

test('packaged reverse capture seals projected live results and reopens with the piped password', { timeout: 15000 }, async t => {
  const context = await connectionEnvironment(t);
  const file = name => path.join(context.directory, name);
  const password = 'fixture-password';
  const app = http.createServer((_req, res) => res.writeHead(201, { 'set-cookie': 'sample=PRIVATE' }).end('PRIVATE'));
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });

  const args = ['--reverse-http', '0', String(app.address().port)];
  const invalid = launchCapture(t, [...args, file('invalid.zip')]);
  invalid.child.stdout.resume();
  invalid.child.stdin.end('\n');
  assert.notEqual(await invalid.done, 0);
  await assert.rejects(stat(file('invalid.zip')), { code: 'ENOENT' });

  const capture = launchCapture(t, [...args, file('sealed.zip')]);
  const lines = createInterface({ input: capture.child.stdout })[Symbol.asyncIterator]();
  capture.child.stdin.write(password.slice(0, 5));
  capture.child.stdin.write(password.slice(5) + '\r\n');
  const ready = JSON.parse((await lines.next()).value);
  assert.match(ready.listening, /^http:\/\/127\.0\.0\.1:\d+$/);
  const response = await fetch(ready.listening + '/sample?token=PRIVATE');
  assert.equal(await response.text(), 'PRIVATE');
  const row = JSON.parse((await lines.next()).value);
  assert.equal(row.status, 201);
  await assert.rejects(stat(file('sealed.zip')), { code: 'ENOENT' });
  capture.child.stdin.end();
  assert.equal(await capture.done, 0);
  assert.deepEqual((await readdir(context.directory)).filter(name => /\.(har|zip)$/i.test(name)), ['sealed.zip']);
  assert.doesNotMatch(await readFile(file('sealed.zip'), 'utf8'), /fixture-password|PRIVATE|sample\?token|https?:\/\/127/);

  async function open(pass) {
    const attempt = launchCapture(t, ['--archive', 'open', file('sealed.zip'), file('restored.har')]);
    attempt.child.stdout.resume();
    attempt.child.stdin.end(pass + '\n');
    return attempt.done;
  }
  assert.notEqual(await open('incorrect'), 0);
  await assert.rejects(stat(file('restored.har')), { code: 'ENOENT' });
  assert.equal(await open(password), 0);
  const published = await readFile(file('restored.har'), 'utf8');
  assert.doesNotMatch(published, /PRIVATE|token=|set-cookie/);
  const { log } = JSON.parse(published);
  assert.equal(log.entries.length, 1);
  assert.ok(log.entries[0].request.url.endsWith('/sample'));
  assert.equal(log.entries[0].response.status, 201);
});

test('packaged application capture restores approved live entities and imports only HAR metadata over MCP', { timeout: 60000 }, async t => {
  const context = await connectionEnvironment(t);
  const file = name => path.join(context.directory, name);
  const pem = name => fileURLToPath(new URL('../fixtures/capture-test-' + name + '.pem', import.meta.url));
  const [key, cert] = await Promise.all(['key', 'wrong-name'].map(name => readFile(pem(name))));
  const approval = 'x-wb-capture-entities';
  const upload = Buffer.concat([Buffer.from([0, 255]), Buffer.from('PRIVATE-FIXTURE-REQUEST')]);
  const download = Buffer.concat([Buffer.from([254, 0]), Buffer.from('PRIVATE-FIXTURE-RESPONSE')]);
  const password = 'synthetic capture password';
  const stopped = Promise.withResolvers();
  const requests = [];
  const app = https.createServer({ key, cert }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ body: Buffer.concat(chunks), approval: req.headers[approval] });
    if (req.url === '/trace?stop') {
      res.writeHead(200, { [approval]: 'v1', 'content-length': 1000 });
      res.write('PRIVATE-STOP', stopped.resolve);
      return;
    }
    res.writeHead(201, { [approval]: 'v1' }).end(download);
  });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const origin = 'https://fixture.invalid:' + app.address().port;
  await writeFile(file('capture.json'), JSON.stringify({ version: 1,
    listener: { address: '127.0.0.1', origin: 'http://127.0.0.1:0' },
    upstream: { address: '127.0.0.1', origin, ca: pem('wrong-name') },
    archiveEntities: [{ method: 'POST', path: '/trace' }] }));
  const args = ['--reverse-app', file('capture.json')];
  for (const output of [[], [file('rejected.har')]]) {
    const rejected = launchCapture(t, [...args, ...output]);
    rejected.child.stdin.end();
    assert.equal(await rejected.done, 1);
  }
  await assert.rejects(stat(file('rejected.har')), { code: 'ENOENT' });

  const capture = launchCapture(t, [...args, file('entities.zip')]);
  capture.child.stdin.write(password + '\n');
  const lines = createInterface({ input: capture.child.stdout })[Symbol.asyncIterator]();
  const { listening } = JSON.parse((await lines.next()).value);
  const send = suffix => fetch(listening + '/trace' + suffix, { method: 'POST', body: upload,
    headers: { [approval]: 'v1' } });
  const response = await send('?token=PRIVATE-FIXTURE-QUERY');
  assert.equal(response.headers.get(approval), null);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), download);
  assert.equal(response.status, 201);
  const message = (await lines.next()).value;
  assert.deepEqual(Object.keys(JSON.parse(message)).sort(),
    ['complete', 'elapsedMs', 'method', 'requestBodyBytes', 'responseBodyBytes', 'status']);
  await assert.rejects(stat(file('entities.zip')), { code: 'ENOENT' });
  const pending = assert.rejects(send('?stop').then(reply => reply.arrayBuffer()));
  await stopped.promise;
  capture.child.stdin.end();
  await pending;
  assert.equal(await capture.done, 0);
  assert.deepEqual(requests, [{ body: upload, approval: undefined }, { body: upload, approval: undefined }]);
  assert.deepEqual((await readdir(context.directory)).filter(name => /\.(har|zip)$/i.test(name)), ['entities.zip']);
  const archiveBytes = await readFile(file('entities.zip'));
  assert.equal(archiveBytes.includes(upload), false);
  assert.equal(archiveBytes.includes(download), false);

  async function open(secret) {
    const attempt = launchCapture(t, ['--archive', 'open', file('entities.zip'), file('restored.har')]);
    attempt.child.stdout.resume();
    attempt.child.stdin.end(secret + '\n');
    return attempt.done;
  }
  assert.equal(await open('wrong password'), 1);
  await assert.rejects(stat(file('restored.har')), { code: 'ENOENT' });
  assert.equal(await open(password), 0);
  const har = await readFile(file('restored.har'), 'utf8');
  const { log } = JSON.parse(har);
  assert.equal(log.entries.length, 1);
  assert.equal(log._coverage.bodies, 'selected-consented-entities');
  assert.equal(log.entries[0].request.url, origin + '/trace');
  assert.deepEqual(log.entries[0]._captureEntities, { status: 'saved',
    request: { bytes: upload.length, base64: upload.toString('base64') },
    response: { bytes: download.length, base64: download.toString('base64') } });
  assert.doesNotMatch(har, /PRIVATE-STOP|PRIVATE-FIXTURE-QUERY|x-wb-capture-entities/);

  context.env.WB_ENGINE = 'camoufox';
  context.env.WB_ANALYSIS = '1';
  const connection = await plainClient(t, context);
  async function analyze(args) {
    const result = await connection.client.callTool({ name: 'analyze', arguments: args });
    assert.equal(result.isError, false, textOf(result));
    assert.doesNotMatch(textOf(result), /PRIVATE-FIXTURE|captureEntities|base64/);
    return dataOf(result);
  }
  const { caseId } = await analyze({ action: 'case', op: 'open', title: 'Archived fixture exchange' });
  await cp(file('restored.har'), file('analysis-inbox/entities.har'));
  const { ids } = await analyze({ action: 'attach', caseId, har: 'entities' });
  assert.equal(ids.length, 1);
  const evidence = await analyze({ action: 'get', caseId, id: ids[0] });
  assert.deepEqual(evidence.fields, { method: 'POST', url: origin + '/trace', status: 201,
    harTimeMs: log.entries[0].time, requestBodyBytes: upload.length, responseBodyBytes: download.length, contentBytes: null });
});

test('packaged human-control capture displays the indicator and groups observed redirect outcomes', { timeout: 60000 }, async t => {
  const fixture = await handoffHttpFixture();
  const { gates, seen } = fixture;
  t.after(() => fixture.close());
  const context = await connectionEnvironment(t);
  context.env.WB_HANDOFF_HTTP = '1';
  const connection = await plainClient(t, context);
  const tabId = tabOf(await connection.call({ action: 'open', url: fixture.url }));
  await until(() => gates.size === 2, 'both fixture gates');
  const handoff = await connection.call({ action: 'handoff', tabId });
  assert.match(textOf(handoff), /mode native-handoff.*\n.*list_tabs.*mode:"automation" and paused:null.*observe for fresh refs/);
  const state = async () => dataOf(await connection.call({ action: 'list_tabs' })).tabs.find(tab => tab.tabId === tabId);
  assert.equal((await state()).mode, 'native-handoff');
  await withFixtureToolbar(context, tabId, async (clickToolbar, toolbarStatus) => {
    await until(async () => /HTTP/.test(await toolbarStatus()), 'capture indicator in selected tab');
    gates.get('/gate-first')();
    await until(() => seen.has('/end-observed'), 'browser observed the final handoff response');
    await until(() => clickToolbar('stop'), 'toolbar Stop');
    await until(async () => (await state()).paused === 'explicit-stop', 'Stop takes effect');
    await until(async () => { const status = await toolbarStatus(); return status && !status.includes('HTTP'); }, 'capture indicator removed');
    gates.get('/gate-second')();
    await until(() => seen.has('/PRIVATE-second'), 'stopped request');
    await until(() => clickToolbar('resume'), 'toolbar return');
    await until(async () => { const tab = await state(); return tab.mode === 'automation' && !tab.paused; }, 'trusted return');
  });
  const observed = await connection.call({ action: 'observe', tabId });
  assert.equal(observed.isError, false, textOf(observed));
  const result = await connection.call({ action: 'network', tabId });
  assert.doesNotMatch(textOf(result), /PRIVATE-/);
  const { rows, redirectChains } = dataOf(result).handoffHttp;
  assert.deepEqual(rows.filter(row => row.method === 'POST'), [{ method: 'POST', status: 303 }]);
  assert.deepEqual(redirectChains.map(chain => chain.map(index => rows[index])), [[{ method: 'POST', status: 303 }, { method: 'GET', status: 418 }]]);
  assert.ok(!rows.some(row => row.status === 409));
});

test('packaged fixture traffic stays opt-in and confined to one temporary tab', { timeout: 60000 }, async t => {
  const site = await trafficFixture();
  site.enableHead();
  t.after(() => site.close());
  const context = await connectionEnvironment(t);
  context.env.WB_TRAFFIC_FIXTURE = site.endpoint.href;
  const connection = await plainClient(t, context);
  assert.deepEqual((await connection.client.listTools()).tools.map(tool => tool.name), ['browse', 'traffic']);
  const arm = tabId => connection.client.callTool({ name: 'traffic', arguments: { action: 'arm', tabId, body: 'fixture replacement' } });
  assert.match(textOf(await arm('t1')), /CLOSED_TAB/);
  assert.equal((await connection.status()).companionState, 'not-started');
  const { sessionId } = dataOf(await connection.call({ action: 'create_session', name: 'fixture' }));
  const target = await connection.call({ action: 'open', sessionId, url: site.origin });
  const other = await connection.call({ action: 'open', sessionId, url: site.origin });
  const rule = dataOf(await arm(tabOf(target)));
  for (const [view, expected, count] of [[target, 'fixture replacement', 0], [other, 'original sample', 1]]) {
    const tabId = tabOf(view);
    const clicked = await connection.call({ action: 'click', tabId, ref: refOf(view, 'button', 'Read sample') });
    assert.ok(!clicked.isError, textOf(clicked));
    const observed = await connection.call({ action: 'observe', tabId, mode: 'full', wait: { text: expected } });
    assert.ok(textOf(observed).includes(expected), textOf(observed));
    assert.equal(site.received, count);
    const network = await connection.call({ action: 'network', tabId });
    assert.equal(textOf(network).includes(rule.ruleId), view === target, textOf(network));
  }
  const tabId = tabOf(target);
  const traffic = args => connection.client.callTool({ name: 'traffic', arguments: { tabId, ...args } });
  const held = dataOf(await traffic({ action: 'arm', effect: 'break' }));
  const observation = await connection.call({ action: 'observe', tabId, mode: 'full' });
  const clicked = await connection.call({ action: 'click', tabId, ref: refOf(observation, 'button', 'Read sample') });
  assert.match(textOf(clicked), new RegExp(held.ruleId));
  assert.equal(site.received, 1);
  const answer = { action: 'resolve', ruleId: held.ruleId, effect: 'close' };
  assert.equal(dataOf(await traffic(answer)).outcome, 'cancelled');
  assert.match(textOf(await traffic(answer)), /TRAFFIC_NOT_HELD/);
  assert.equal(site.received, 1);
  const otherId = tabOf(other);
  const original = dataOf(await connection.call({ action: 'network', tabId: otherId })).rows.find(row => row.u.endsWith('/sample'));
  const send = { action: 'send', tabId: otherId, from: original.id, accept: 'application/json', language: 'ko' };
  const metadata = dataOf(await traffic({ ...send, method: 'HEAD' }));
  assert.equal(metadata.replayOf, original.id);
  assert.equal(metadata.status, 200);
  assert.equal(site.lastLanguage, 'ko');
  assert.deepEqual(site.lastRead, { method: 'HEAD', accept: 'application/json', hasCookie: false });
  const recorded = dataOf(await connection.call({ action: 'network', tabId: otherId })).rows.find(row => row.replayOf === original.id);
  assert.equal(recorded?.m, 'HEAD');
  const unchanged = await connection.call({ action: 'observe', tabId: otherId, mode: 'full' });
  assert.equal(unchanged.isError, false, textOf(unchanged));
  assert.match(textOf(unchanged), /original sample/);
  assert.match(textOf(await traffic(send)), /TRAFFIC_SPENT/);
  assert.equal(site.received, 2);
  const throttle = dataOf(await traffic({ action: 'arm', effect: 'throttle', bytesPerSecond: 32768 }));
  const updated = await connection.call({ action: 'observe', tabId, mode: 'full' });
  const loaded = await connection.call({ action: 'click', tabId, ref: refOf(updated, 'button', 'Read sample') });
  assert.ok(!loaded.isError, textOf(loaded));
  await until(async () => dataOf(await connection.call({ action: 'network', tabId })).rows.some(row =>
    row.modifiedBy?.ruleId === throttle.ruleId && row.modifiedBy.outcome === 'throttled'), 'packaged fixture throttle');
  assert.equal(site.received, 3);
  const pending = dataOf(await traffic({ action: 'arm', effect: 'break' }));
  const beforeHandoff = await connection.call({ action: 'observe', tabId, mode: 'full' });
  const paused = await connection.call({ action: 'click', tabId, ref: refOf(beforeHandoff, 'button', 'Read sample') });
  assert.match(textOf(paused), new RegExp(pending.ruleId));
  const handoff = await connection.call({ action: 'handoff', tabId: otherId });
  assert.match(textOf(handoff), /mode native-handoff/);
  assert.equal(site.received, 3);
  const closed = await connection.call({ action: 'close_tab', tabId: otherId });
  assert.equal(closed.isError, false, textOf(closed));
  const afterHandoff = await connection.call({ action: 'observe', tabId, mode: 'full', wait: { text: 'cancelled' } });
  assert.equal(afterHandoff.isError, false, textOf(afterHandoff));
  assert.ok(textOf(afterHandoff).includes('cancelled'), textOf(afterHandoff));
  const withdrawn = await traffic({ action: 'resolve', ruleId: pending.ruleId, effect: 'continue' });
  assert.match(textOf(withdrawn), /TRAFFIC_NOT_HELD/);
  assert.equal(site.received, 3);
});

test('packaged response breakpoint holds the original headers and releases once on continue, Stop and sibling handoff', { timeout: 60000 }, async t => {
  const site = await trafficFixture();
  t.after(() => site.close());
  site.enableResponseBreak(503);
  const context = await connectionEnvironment(t);
  Object.assign(context.env, { WB_TRAFFIC_FIXTURE: site.endpoint.href, WB_ANALYSIS: '1' });
  const connection = await plainClient(t, context);
  const { sessionId } = dataOf(await connection.call({ action: 'create_session', name: 'response' }));
  const open = async () => tabOf(await connection.call({ action: 'open', sessionId, url: site.origin }));
  const tabId = await open();
  const traffic = args => connection.client.callTool({ name: 'traffic', arguments: { tabId, ...args } });
  const analyze = async args => dataOf(await connection.client.callTool({ name: 'analyze', arguments: args }));
  const observe = async expected => {
    const result = await connection.call({ action: 'observe', tabId, mode: 'full', wait: { text: expected } });
    assert.equal(result.isError, false, textOf(result));
    assert.ok(textOf(result).includes(expected), textOf(result));
    return result;
  };
  const hold = async expectedCount => {
    const { ruleId } = dataOf(await traffic({ action: 'arm', effect: 'break', phase: 'response' }));
    const before = await connection.call({ action: 'observe', tabId, mode: 'full' });
    const clicked = await connection.call({ action: 'click', tabId, ref: refOf(before, 'button', 'Read sample') });
    assert.match(textOf(clicked), new RegExp('fixture response held ' + ruleId));
    await observe('waiting for headers');
    const { rows } = dataOf(await connection.call({ action: 'network', tabId }));
    const row = rows.find(row => row.modifiedBy?.ruleId === ruleId);
    assert.equal(row?.s, 503);
    assert.equal(row.modifiedBy.outcome, 'held');
    assert.equal(site.received, expectedCount);
    assert.equal(site.deliveries, expectedCount - 1);
    return ruleId;
  };
  const ruleId = await hold(1);
  const resolve = { action: 'resolve', ruleId, effect: 'continue' };
  assert.equal(dataOf(await traffic(resolve)).outcome, 'released');
  await observe('original sample');
  await until(() => site.deliveries === 1, 'original body delivered after continue');
  assert.match(textOf(await traffic(resolve)), /TRAFFIC_NOT_HELD/);
  const { snapshotId } = await analyze({ action: 'snapshot', tabId });
  const { rows } = await analyze({ action: 'list', snapshotId, kind: 'network', filter: { path: '/sample' } });
  const originalRows = rows.filter(row => new URL(row.url).pathname === '/sample');
  assert.equal(originalRows.length, 1);
  assert.equal(originalRows[0].status, 503);
  assert.deepEqual(originalRows[0].modifiedBy, { ruleId, phase: 'response', effect: 'break', outcome: 'released' });
  site.enableEdit();
  await withFixtureToolbar(context, tabId, async clickToolbar => {
    const stoppedId = await hold(2);
    const state = async () => dataOf(await connection.call({ action: 'list_tabs' })).tabs.find(tab => tab.tabId === tabId);
    await until(() => clickToolbar('stop'), 'response breakpoint Stop');
    await until(async () => (await state())?.paused === 'explicit-stop', 'response breakpoint paused');
    assert.match(textOf(await traffic({ ...resolve, ruleId: stoppedId })), /AUTOMATION_PAUSED/);
    await until(() => site.deliveries === 2, 'original body delivered while Stop is still active');
    await until(() => clickToolbar('resume'), 'response breakpoint Resume');
    await until(async () => !(await state())?.paused, 'response breakpoint returned');
    await observe('503 / original / original sample / baseline');
    assert.equal(site.received, 2);
  });
  const sibling = await open();
  const withdrawn = await hold(3);
  assert.match(textOf(await connection.call({ action: 'handoff', tabId: sibling })), /mode native-handoff/);
  await until(() => site.deliveries === 3, 'original body delivered during sibling handoff');
  const closed = await connection.call({ action: 'close_tab', tabId: sibling });
  assert.equal(closed.isError, false, textOf(closed));
  await observe('503 / original / original sample / baseline');
  assert.match(textOf(await traffic({ ...resolve, ruleId: withdrawn })), /TRAFFIC_NOT_HELD/);
  const after = dataOf(await connection.call({ action: 'network', tabId })).rows.find(row => row.modifiedBy?.ruleId === withdrawn);
  assert.equal(after?.modifiedBy.outcome, 'released');
  assert.equal(site.received, 3);
  const editing = await hold(4);
  const edit = { action: 'resolve', ruleId: editing, effect: 'edit', status: 202,
    label: 'alternate', body: '수정된 sample', sampleCookie: 'alternate' };
  assert.equal(dataOf(await traffic(edit)).outcome, 'edited');
  await observe('202 / alternate / 수정된 sample / alternate');
  assert.match(textOf(await traffic(edit)), /TRAFFIC_NOT_HELD/);
  const frozen = await analyze({ action: 'snapshot', tabId, bodies: true });
  const evidence = await analyze({ action: 'list', snapshotId: frozen.snapshotId, kind: 'network', filter: { path: '/sample' } });
  const record = evidence.rows.find(row => row.modifiedBy?.ruleId === editing);
  assert.equal(record?.status, 503);
  assert.deepEqual(record.modifiedBy, { effect: 'break', phase: 'response', ruleId: editing, outcome: 'edited',
    edits: 'status,body,label,sampleCookie', requestedStatus: 202, bodyBytes: Buffer.byteLength(edit.body),
    requestedSampleCookie: 'alternate' });
  const detail = await analyze({ action: 'get', snapshotId: frozen.snapshotId, id: record.id, view: 'detail' });
  assert.equal(detail.id, record.id);
  assert.equal(detail.errorSignals?.excerpt, undefined);
  assert.equal(site.received, 4);
  site.enableEdit(true);
  const fixed = await hold(5);
  const declined = dataOf(await traffic({ ...edit, ruleId: fixed }));
  assert.equal(declined.outcome, 'declined');
  assert.equal(declined.disposition, 'executed');
  assert.equal(declined.replaySafe, false);
  await observe('503 / original / original sample / baseline');
  assert.equal(site.received, 5);
});

for (const engine of ['camoufox', 'electron']) {
  test(`packaged ${engine} opts into masked traffic inspection, search and comparison`, { timeout: 60000 }, async t => {
    const context = await connectionEnvironment(t);
    Object.assign(context.env, { WB_ENGINE: engine, WB_INSPECTION: '1', WB_MASK_FIELDS: 'account,x-customer', WB_ANALYSIS: '1' });
    const protobufSite = await protobufInspectionFixture(context.directory);
    t.after(() => protobufSite.close());
    const enabled = await plainClient(t, context);
    assert.ok(enabled.descriptor.inputSchema.properties.inspection);
    const site = await inspectionFixture();
    t.after(() => site.close());
    const opened = await enabled.call({ action: 'open', url: site.url + '/' });
    assert.equal(opened.isError, false, textOf(opened));
    const tabId = tabOf(opened);
    const id = await verifyInspection(async args => {
      const result = await enabled.call({ action: 'network', tabId, ...args });
      assert.equal(result.isError, false, textOf(result));
      return dataOf(result);
    });
    const headerSite = await headerInspectionFixture();
    t.after(() => headerSite.close());
    const headerPage = await enabled.call({ action: 'open', url: headerSite.url + '/' });
    assert.equal(headerPage.isError, false, textOf(headerPage));
    const headerTab = tabOf(headerPage);
    await verifyHeaderInspection(async args => {
      const result = await enabled.call({ action: 'network', tabId: headerTab, ...args });
      assert.equal(result.isError, false, textOf(result));
      return dataOf(result);
    }, engine, headerSite);
    await enabled.call({ action: 'close_tab', tabId: headerTab });
    const entitySite = await entityInspectionFixture();
    t.after(() => entitySite.close());
    const entityPage = await enabled.call({ action: 'open', url: entitySite.url + '/' });
    assert.equal(entityPage.isError, false, textOf(entityPage));
    const entityTab = tabOf(entityPage);
    await verifyEntityInspection(async args => {
      const result = await enabled.call({ action: 'network', tabId: entityTab, ...args });
      assert.equal(result.isError, false, textOf(result));
      return dataOf(result);
    }, engine);
    await enabled.call({ action: 'close_tab', tabId: entityTab });
    const protobufPage = await enabled.call({ action: 'open', url: protobufSite.url + '/' });
    assert.equal(protobufPage.isError, false, textOf(protobufPage));
    const protobufTab = tabOf(protobufPage);
    await verifyProtobufInspection(async args => {
      const result = await enabled.call({ action: 'network', tabId: protobufTab, ...args });
      assert.equal(result.isError, false, textOf(result));
      return dataOf(result);
    });
    await enabled.call({ action: 'close_tab', tabId: protobufTab });
    const socketPage = await enabled.call({ action: 'open', url: site.url + '/socket-binary.html' });
    assert.equal(socketPage.isError, false, textOf(socketPage));
    const socketTab = tabOf(socketPage);
    const lateSocket = await verifySocketInspection(async args => {
      const result = await enabled.call({ action: 'network', tabId: socketTab, ...args });
      assert.equal(result.isError, false, textOf(result));
      return dataOf(result);
    }, site);
    const bundle = dataOf(await enabled.client.callTool({ name: 'analyze', arguments: { action: 'report', op: 'export', tabId, bodies: true, format: 'saz' } }));
    const sessions = await importSaz(await readFile(path.join(context.directory, bundle.directory, 'session.saz')));
    assert.ok(sessions.some(row => row.fields.method === 'POST' && row.fields.url?.endsWith('/public') && row.fields.status === 200));
    const har = await readFile(path.join(context.directory, bundle.directory, 'har.json'), 'utf8');
    assert.ok(!har.includes('PRIVATE_FIXTURE_F4'));
    assert.match(har, /redacted/);
    if (engine === 'camoufox') {
      const analyze = async args => {
        const answer = await enabled.client.callTool({ name: 'analyze', arguments: args });
        assert.equal(answer.isError, false, textOf(answer));
        return dataOf(answer);
      };
      const { caseId } = await analyze({ action: 'case', op: 'open', title: 'Masked inspection fixture' });
      const { snapshotId } = await analyze({ action: 'snapshot', caseId, tabId, bodies: true });
      const { rows } = await analyze({ action: 'list', snapshotId, kind: 'network', filter: { path: '/one' } });
      const record = rows.find(row => new URL(row.url).pathname === '/one');
      const found = await analyze({ action: 'case', op: 'view', caseId, text: '/one' });
      assert.ok(found.matches.some(item => item.id === record.id && item.snapshotId === snapshotId));
      assert.equal((await analyze({ action: 'case', op: 'view', caseId, text: 'PRIVATE_FIXTURE_F4' })).total, 0);
      const report = await analyze({ action: 'report', op: 'publish', caseId, findings: [
        { kind: 'observation', claim: 'The fixture returned a response', evidence: [record.id] },
      ] });
      const folder = path.join(context.directory, report.directory);
      for (const file of await readdir(folder)) assert.ok(!(await readFile(path.join(folder, file), 'utf8')).includes('PRIVATE_FIXTURE_F4'), file);
      assert.equal((await analyze({ action: 'report', op: 'verify', reportId: report.reportId })).status, 'ok');
    }
    await enabled.call({ action: 'handoff', tabId });
    assert.equal((await enabled.call({ action: 'network', tabId, id, inspection: { op: 'read' } })).isError, true);
    await enabled.call({ action: 'handoff', tabId: socketTab });
    assert.equal(site.sendLateSocketSample(), 1);
    await waitForAnalysis(() => site.lateReceipts === 1, 'packaged socket received during handoff');
    const refused = await enabled.call({ action: 'network', tabId: socketTab, id: lateSocket, inspection: { op: 'read' } });
    assert.equal(refused.isError, true);
    assert.equal(dataOf(refused).code, 'PRIVATE_HANDOFF');
  });

  test(`packaged ${engine} analysis is opt-in, cold until browse, and publishes connection-scoped bundles`, { timeout: 60000 }, async t => {
    const context = await connectionEnvironment(t);
    if (engine === 'electron') context.env.WB_ENGINE = engine;
    const report = { action: 'report', op: 'export', tabId: 't1', bodies: true };
    const disabled = await plainClient(t, context);
    assert.deepEqual((await disabled.client.listTools()).tools.map(tool => tool.name), ['browse']);
    const analyze = (connection, args) => connection.client.callTool({ name: 'analyze', arguments: args });
    assert.equal(disabled.descriptor.inputSchema.properties.inspection, undefined);
    const forged = dataOf(await disabled.call({ action: 'network', tabId: 't1', id: 'n1', inspection: { op: 'read' } }));
    assert.equal(forged.reason, 'Unexpected argument: inspection');
    const disabledCall = await analyze(disabled, { action: 'status' });
    assert.equal(disabledCall.isError, true);
    assert.match(textOf(disabledCall), /Unknown browser tool/);
    await disabled.client.close();

    context.env.WB_ANALYSIS = '1';
    const enabled = await plainClient(t, context);
    const descriptors = (await enabled.client.listTools()).tools;
    assert.deepEqual(descriptors.map(tool => tool.name), ['browse', 'analyze']);
    assert.equal(JSON.stringify(descriptors[0]), JSON.stringify(disabled.descriptor));
    assert.ok(descriptors[1].description.length < 600);
    assert.match(enabled.client.getInstructions(), /analyze help/);
    const help = await analyze(enabled, { action: 'help' });
    const actions = engine === 'electron'
      ? ['help', 'status', 'report', 'get']
      : ['help', 'status', 'report', 'snapshot', 'list', 'get', 'compare', 'source', 'case', 'attach', 'correlate', 'reproduce'];
    assert.deepEqual(textOf(help).split('\n').map(line => line.split(' ')[0]), actions);
    assert.deepEqual(descriptors[1].inputSchema.properties.action.enum, actions);
    assert.equal(Object.hasOwn(descriptors[1].inputSchema.properties, 'networkId'), engine === 'camoufox');
    assert.equal(Object.hasOwn(descriptors[1].inputSchema.properties, 'networkIds'), engine === 'camoufox');
    const { clock, ...meta } = dataOf(await analyze(enabled, { action: 'status' }));
    assert.ok(clock.timeZone && Date.parse(clock.now));
    assert.deepEqual(meta, { engine, companionState: 'not-started', capabilities: { http: 'supported', jsonBodies: 'best-effort',
      webSocketFrames: engine === 'camoufox' ? 'supported' : 'unsupported',
      investigation: engine === 'camoufox' ? 'supported' : 'unsupported',
      cases: engine === 'camoufox' ? 'supported' : 'unsupported', reportVerify: 'supported' } });
    const refused = async (connection, args, code) => {
      const result = await analyze(connection, args);
      assert.equal(result.isError, true, textOf(result));
      const data = dataOf(result);
      assert.equal(data.disposition, 'not-executed');
      assert.equal(data.code, code);
      return data;
    };
    await refused(enabled, { action: 'status', _lease: 'forged' }, 'INVALID_ARGUMENT');
    await refused(enabled, { action: 'help', tabId: 't1' }, 'INVALID_ARGUMENT');
    await refused(enabled, report, 'CLOSED_TAB');
    if (engine === 'electron') {
      const unavailable = await refused(enabled, { action: 'snapshot', tabId: 't1' }, 'UNSUPPORTED_ON_ENGINE');
      assert.equal(unavailable.engine, 'electron');
      assert.equal(unavailable.suggestedEngine, 'camoufox');
      await refused(enabled, { action: 'report', op: 'export', snapshotId: 'unknown', evidenceIds: ['unknown'] }, 'UNSUPPORTED_ON_ENGINE');
    } else {
      await refused(enabled, { action: 'snapshot', tabId: 't1' }, 'CLOSED_TAB');
      await refused(enabled, { action: 'list', snapshotId: 'unknown', kind: 'network' }, 'SNAPSHOT_UNAVAILABLE');
    }
    assert.equal((await enabled.status()).companionState, 'not-started');
    await assert.rejects(stat(path.join(context.directory, 'connections')), { code: 'ENOENT' });

    const site = await analysisFixture();
    t.after(() => site.close());
    const open = await enabled.call({ action: 'open', url: `${site.url}/` });
    assert.equal(open.isError, false, textOf(open));
    const tabId = tabOf(open);
    await waitForAnalysis(async () => (await enabled.call({ action: 'observe', tabId, mode: 'full' })).content[0].text.includes('Echo received'), 'echo frame');
    await waitForAnalysis(async () => (dataOf(await enabled.call({ action: 'network', tabId })).rows ?? [])
      .some(row => row.u?.includes('/json?') && row.s === 200 && !row.st), 'completed JSON request');
    assert.equal(dataOf(await analyze(enabled, { action: 'status' })).companionState, 'running');
    if (engine === 'camoufox') {
      const { snapshotId } = dataOf(await analyze(enabled, { action: 'snapshot', tabId, bodies: true }));
      const sockets = dataOf(await analyze(enabled, { action: 'list', snapshotId, kind: 'websocket' }));
      assert.equal(sockets.rows.length, 1);
      const socket = dataOf(await analyze(enabled, { action: 'get', snapshotId, id: sockets.rows[0].id }));
      assert.ok(socket.sent >= 1 && socket.received >= 1);
      assert.ok(socket.frames.some(frame => frame.omitted === 'unstructured'));
      assert.doesNotMatch(JSON.stringify(socket), /WS_PAYLOAD|WS_URL/);
    }
    const exported = await analyze(enabled, { ...report, tabId, _channel: 'stale' });
    assert.equal(Boolean(exported.isError), false, textOf(exported));
    const result = dataOf(exported);
    const bundle = await readBundle(context.directory, result, engine);
    assert.equal(bundle.manifest.tabId, tabId);
    assert.equal(JSON.parse(bundle.entries.find(row => new URL(row.request.url).pathname === '/json').response.content.text).normal, 'ordinary value');
    if (engine === 'camoufox') assert.ok(bundle.frames.length >= 2);

    const filepath = path.join(bundle.dir, 'har.json');
    const upload = { action: 'upload', tabId, target: { selector: 'input[type=file]' }, files: [filepath] };
    assert.match(textOf(await enabled.call(upload)), /INVALID_UPLOAD_FILE/);
    const choose = await enabled.call({ action: 'click', tabId, target: { name: 'Choose attachment', exact: true } });
    assert.equal(choose.isError, false, textOf(choose));
    const { requestRef } = await waitForAnalysis(async () => dataOf(await enabled.call({ action: 'requests', tabId }))
      .pending.find(item => item.kind === 'file-picker'), 'file picker request');
    const response = await enabled.call({ action: 'respond', tabId, requestRef, response: { files: [filepath] } });
    assert.equal(dataOf(response).code, 'INVALID_UPLOAD_FILE');

    const other = await plainClient(t, context);
    assert.notEqual(other.channel, enabled.channel);
    await refused(other, { ...report, tabId, _channel: enabled.channel }, 'CLOSED_TAB');
    await refused(other, { ...report, tabId, directory: result.directory }, 'INVALID_ARGUMENT');
    const openOther = await other.call({ action: 'open', url: `${site.url}/independent` });
    assert.equal(openOther.isError, false, textOf(openOther));
    const otherId = tabOf(openOther);
    assert.match(textOf(await other.call({ ...upload, tabId: otherId })), /INVALID_UPLOAD_FILE/);
    const otherResult = dataOf(await analyze(other, { ...report, tabId: otherId, _channel: enabled.channel }));
    assert.ok(otherResult.directory.startsWith(`connections/${other.channel}/analysis/`));
    assert.ok(result.directory.startsWith(`connections/${enabled.channel}/analysis/`));
    await readBundle(context.directory, otherResult, engine);
    await enabled.client.close();
    await other.client.close();
    await readBundle(context.directory, result, engine);
    await readBundle(context.directory, otherResult, engine);
  });
}

test('packaged Camoufox investigates, resolves and cites selected evidence over MCP', { timeout: 60000 }, async t => {
  const context = await connectionEnvironment(t);
  context.env.WB_ANALYSIS = '1';
  const connection = await plainClient(t, context);
  const site = await investigationFixture();
  t.after(() => site.close());
  const map = await installOperatorMap(context.directory);
  const call = (client, args) => client.client.callTool({ name: 'analyze', arguments: args });
  const analyze = async args => {
    const result = await call(connection, args);
    assert.equal(result.isError, false, textOf(result));
    return dataOf(result);
  };
  const browse = async args => {
    const result = await connection.call(args);
    assert.equal(result.isError, false, textOf(result));
    if (['console', 'network'].includes(args.action)) return dataOf(result);
    const text = textOf(result);
    return { tabId: tabOf(result), disposition: text.split(' ', 1)[0], text };
  };
  const workflow = await runInvestigationWorkflow({ browse, analyze, root: context.directory, url: site.url });
  const missingKind = await call(connection, { action: 'list', snapshotId: workflow.snapshotId });
  assert.equal(missingKind.isError, true);
  const refusal = dataOf(missingKind);
  assert.equal(refusal.code, 'INVALID_ARGUMENT');
  assert.equal(refusal.disposition, 'not-executed');
  assert.equal(refusal.requestedInputDispatched, false);
  assert.match(refusal.reason, /Missing required field kind \(network, console, websocket\)/);
  const listed = await analyze({ action: 'list', snapshotId: workflow.snapshotId, kind: 'network' });
  assert.ok(listed.rows.some(row => row.id === workflow.network.id));
  assert.equal(site.submissions, 2);
  assert.equal(site.mapRequests, 0);
  const upload = { action: 'upload', tabId: workflow.tabId, target: { selector: 'input[type=file]' }, files: [map] };
  assert.match(textOf(await connection.call(upload)), /INVALID_UPLOAD_FILE/);
  await workflow.click('Choose local file');
  const picker = await until(async () => dataOf(await connection.call({ action: 'requests', tabId: workflow.tabId }))
    .pending.find(request => request.kind === 'file-picker'), 'investigation fixture file picker');
  const response = await connection.call({ action: 'respond', tabId: workflow.tabId,
    requestRef: picker.requestRef, response: { files: [map] } });
  assert.equal(dataOf(response).code, 'INVALID_UPLOAD_FILE');

  await withFixtureToolbar(context, workflow.tabId, async clickToolbar => {
    const tabState = async () => dataOf(await connection.call({ action: 'list_tabs' })).tabs
      .find(tab => tab.tabId === workflow.tabId);
    await until(() => clickToolbar('stop'), 'packaged Stop button');
    await until(async () => (await tabState())?.paused === 'explicit-stop', 'Stop state');
    assert.equal(dataOf(await call(connection, workflow.sourceArgs)).code, 'AUTOMATION_PAUSED');
    await until(() => clickToolbar('resume'), 'packaged Resume button');
    await until(async () => {
      const tab = await tabState();
      return tab && tab.mode === 'automation' && !tab.paused;
    }, 'Resume state');
    assert.deepEqual(await analyze(workflow.sourceArgs), workflow.source);
  });

  const other = await plainClient(t, context);
  const otherPage = await other.call({ action: 'open', url: site.url });
  assert.ok(tabOf(otherPage), textOf(otherPage));
  const foreign = await call(other, { ...workflow.sourceArgs, _channel: connection.channel });
  assert.equal(dataOf(foreign).code, 'SNAPSHOT_UNAVAILABLE');

  await browse({ action: 'handoff', tabId: workflow.tabId });
  const blocked = await call(connection, workflow.sourceArgs);
  assert.equal(dataOf(blocked).code, 'PRIVATE_HANDOFF');
  const refused = await call(connection, { action: 'report', op: 'export', snapshotId: workflow.snapshotId,
    evidenceIds: [workflow.network.id] });
  assert.equal(dataOf(refused).code, 'PRIVATE_HANDOFF');
  await connection.client.close();
  await other.client.close();
});
test('packaged incident cases publish a verified report that another connection and the Electron registration read', { timeout: 90000 }, async t => {
  const context = await connectionEnvironment(t);
  context.env.WB_ANALYSIS = '1';
  const site = await incidentApp(context.directory);
  t.after(() => site.close());
  const connection = await plainClient(t, context);
  const call = (client, args) => client.client.callTool({ name: 'analyze', arguments: args });
  const analyze = async (client, args) => {
    const result = await call(client, args);
    assert.equal(result.isError, false, textOf(result));
    return dataOf(result);
  };
  const status = await analyze(connection, { action: 'status' });
  assert.equal(status.capabilities.cases, 'supported');
  assert.ok(status.clock.timeZone && Number.isInteger(status.clock.utcOffsetMinutes));
  assert.equal(dataOf(await call(connection, { action: 'case', op: 'view', caseId: 'case_' + randomUUID() })).code, 'CASE_UNAVAILABLE');
  assert.equal(status.companionState, 'not-started');
  const tabId = tabOf(await connection.call({ action: 'open', url: site.url + '/?account=work' }));
  assert.ok(tabId);
  const { caseId } = await analyze(connection, { action: 'case', op: 'open', title: 'Orders fail for the work account' });
  assert.equal(textOf(await connection.call({ action: 'click', tabId, target: { name: 'Load orders', exact: true } })).split(' ', 1)[0], 'executed');
  await until(async () => textOf(await connection.call({ action: 'observe', tabId, mode: 'text' })).includes('Orders 500'), 'orders failure');
  const snapshot = await analyze(connection, { action: 'snapshot', tabId, caseId, bodies: true });
  const bad = (await analyze(connection, { action: 'list', snapshotId: snapshot.snapshotId, kind: 'network',
    filter: { errorCode: 'orders_scope' } })).rows[0];
  assert.ok(bad);
  const orders = site.log().find(line => line.errorCode === 'ORDERS_SCOPE');
  await analyze(connection, { action: 'attach', caseId, operatorLog: 'incident' });
  await analyze(connection, { action: 'attach', caseId, report: { requestId: orders.requestId } });
  const ledger = await analyze(connection, { action: 'correlate', caseId });
  assert.deepEqual(ledger.ledger.browserNetwork.evidence, [bad.id]);
  assert.equal(ledger.ledger.serverLog.status, 'matched');
  const refused = await call(connection, { action: 'report', op: 'publish', caseId,
    findings: [{ kind: 'inference', claim: 'Scope is missing', evidence: [ledger.id] }] });
  assert.equal(dataOf(refused).code, 'FINDING_INVALID');
  await writeFile(path.join(context.directory, 'analysis-inbox', 'archived.har'), JSON.stringify({ log: { version: '1.2',
    entries: [{ request: { method: 'GET', url: 'https://archive.invalid/orders?token=PRIVATE-HAR' }, response: { status: 503 } }] } }));
  await writeFile(path.join(context.directory, 'analysis-inbox', 'external.saz'), await sessionArchive({
    'raw/2_c.txt': 'GET https://archive.invalid/sample?q=PRIVATE-SAZ HTTP/1.1\r\n\r\n',
    'raw/2_s.txt': 'HTTP/1.1 404 Not Found\r\n\r\nPRIVATE-SAZ',
  }));
  const session = await analyze(connection, { action: 'attach', caseId, saz: 'external' });
  const archived = await analyze(connection, { action: 'get', caseId, id: session.ids[0] });
  assert.deepEqual(archived.fields, { method: 'GET', url: 'https://archive.invalid/sample', status: 404 });
  assert.equal(archived.index, 2);
  assert.doesNotMatch(JSON.stringify(archived), /PRIVATE-SAZ/);
  const archive = await analyze(connection, { action: 'attach', caseId, har: 'archived' });
  const imported = await analyze(connection, { action: 'get', caseId, id: archive.ids[0] });
  assert.equal(imported.source, 'operator-supplied');
  assert.equal(imported.fields.url, 'https://archive.invalid/orders');
  assert.equal((await analyze(connection, { action: 'case', op: 'mark', caseId, id: bad.id, text: 'review failed order' })).marked, true);
  const published = await analyze(connection, { action: 'report', op: 'publish', caseId, findings: [
    { kind: 'observation', claim: 'The orders API returned 500 ORDERS_SCOPE for the work account',
      evidence: [bad.id, ...ledger.ledger.serverLog.evidence] },
    { kind: 'gap', claim: 'Why the server refused the scope is not visible to the browser', evidence: [ledger.id],
      missing: ['not-observable-by-browser'] }] });
  assert.equal(published.verification, 'ok');
  assert.equal((await analyze(connection, { action: 'report', op: 'verify', reportId: published.reportId })).status, 'ok');

  const other = await plainClient(t, context);
  assert.equal(dataOf(await call(other, { action: 'report', op: 'verify', reportId: published.reportId })).code, 'REPORT_UNAVAILABLE');
  const markdown = await readFile(path.join(context.directory, published.directory, 'report.md'), 'utf8');
  assert.match(markdown, /## Marked HTTP records[\s\S]*review failed order/);
  assert.match(markdown, /Selected HTTP records: [1-9]\d*\. Response classes: [^\n]*5xx [1-9]/);
  assert.match(markdown, /## Request waterfall[\s\S]*Start ms \| Duration ms/);
  await cp(path.join(context.directory, published.directory), path.join(context.directory, 'analysis-library', published.reportId),
    { recursive: true });
  const reopened = await analyze(other, { action: 'report', op: 'open', reportId: published.reportId });
  assert.equal(reopened.location, 'library');
  assert.equal(reopened.verification, 'ok');
  const evidencePage = await analyze(other, { action: 'report', op: 'open', reportId: published.reportId, section: 'evidence', limit: 1 });
  assert.equal(evidencePage.rows.length, 1);
  assert.equal(evidencePage.next, '1');
  const serverMatch = await analyze(other, { action: 'get', reportId: published.reportId, id: ledger.id, section: 'serverLog' });
  assert.deepEqual(serverMatch.rows, ledger.ledger.serverLog.evidence);
  assert.equal((await analyze(other, { action: 'get', reportId: published.reportId, id: bad.id })).status, 500);

  const viewer = randomBytes(32).toString('hex'), reviewer = randomBytes(32).toString('hex');
  const grant = (name, token, right) => ({ name, tokenSha256: createHash('sha256').update(token).digest('hex'),
    reports: { [published.reportId]: right } });
  const access = path.join(context.directory, 'analysis-library', 'access.json');
  await writeFile(access, JSON.stringify({ users: [grant('reader', viewer, 'summary'), grant('reviewer', reviewer, 'evidence')] }));
  const service = spawn(executable, ['--serve-reports', '0'], { env: context.env, stdio: 'pipe', windowsHide: true });
  const exited = new Promise((resolve, reject) => { service.once('exit', resolve); service.once('error', reject); });
  t.after(() => { service.stdin.end(); if (service.exitCode === null) service.kill(); });
  const lines = createInterface({ input: service.stdout })[Symbol.asyncIterator]();
  const { listening } = JSON.parse((await lines.next()).value);
  const get = (route, token) => fetch(listening + route, { headers: token ? { authorization: 'Bearer ' + token } : {} });
  const reportRoute = '/reports/' + published.reportId;
  assert.equal((await get('/reports')).status, 401);
  assert.deepEqual((await (await get('/reports', viewer)).json()).reports, { [published.reportId]: 'summary' });
  const summary = await (await get(reportRoute, viewer)).json();
  assert.equal(summary.reportId, published.reportId);
  assert.equal(summary.evidence, undefined);
  assert.equal((await get(reportRoute + '/evidence', viewer)).status, 404);
  assert.ok((await (await get(reportRoute + '/evidence', reviewer)).json()).evidence.some(record => record.id === bad.id));
  await writeFile(access, JSON.stringify({ users: [grant('reader', viewer, 'summary')] }));
  assert.equal((await get(reportRoute, reviewer)).status, 401);
  assert.equal((await get('/reports/rpt_' + randomUUID(), viewer)).status, 404);
  service.stdin.end();
  assert.equal(await exited, 0);

  const certFile = fileURLToPath(new URL('../fixtures/capture-test-wrong-name.pem', import.meta.url));
  const keyFile = fileURLToPath(new URL('../fixtures/capture-test-key.pem', import.meta.url));
  const ca = await readFile(certFile);
  const tlsArgs = ['--serve-reports-https', '127.0.0.1', 'https://fixture.invalid:0', certFile, keyFile, '--standalone'];
  const tlsService = process.platform === 'linux'
    ? spawn('/bin/sh', ['-c', 'exec 0<&-; exec "$@"', 'closed-stdin', executable, ...tlsArgs], { env: context.env, stdio: 'pipe' })
    : spawn(executable, tlsArgs, { env: context.env, stdio: 'pipe', windowsHide: true });
  const tlsExited = new Promise((resolve, reject) => { tlsService.once('exit', resolve); tlsService.once('error', reject); });
  t.after(() => { if (tlsService.exitCode === null && tlsService.signalCode === null) tlsService.kill(); });
  tlsService.stdin.end();
  const tlsLines = createInterface({ input: tlsService.stdout })[Symbol.asyncIterator]();
  const tlsAddress = new URL(JSON.parse((await tlsLines.next()).value).listening);
  assert.equal(tlsAddress.protocol, 'https:');
  assert.equal(tlsAddress.hostname, 'fixture.invalid');
  const secureGet = (route, token, { authority = tlsAddress.host, proof = ca, method = 'GET', duplicate = false } = {}) => new Promise((resolve, reject) => {
    const request = https.request({ hostname: '127.0.0.1', port: tlsAddress.port, servername: tlsAddress.hostname,
      ca: proof, rejectUnauthorized: true, agent: false, path: route, method }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(Buffer.concat(chunks)) });
      } catch (error) { reject(error); }
    });
    request.setHeader('host', authority);
    if (token) {
      const value = 'Bearer ' + token;
      request.setHeader('authorization', duplicate ? [value, value] : value);
    }
    request.on('error', reject);
    request.end();
  });
  await assert.rejects(secureGet(reportRoute, viewer, { proof: await readFile(
    new URL('../fixtures/capture-test-loopback.pem', import.meta.url)) }), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  assert.equal((await secureGet('/reports', viewer, { authority: 'other.invalid' })).status, 403);
  assert.equal((await secureGet(reportRoute, viewer, { method: 'POST' })).status, 403);
  assert.equal((await secureGet(reportRoute)).status, 401);
  assert.equal((await secureGet(reportRoute, viewer, { duplicate: true })).status, 401);
  const tlsSummary = await secureGet(reportRoute, viewer);
  assert.equal(tlsSummary.status, 200);
  assert.equal(tlsSummary.headers['cache-control'], 'no-store');
  assert.deepEqual(tlsSummary.body, summary);
  assert.equal((await secureGet(reportRoute + '/evidence', viewer)).status, 404);
  assert.equal((await secureGet(reportRoute, reviewer)).status, 401);
  await writeFile(access, JSON.stringify({ users: [grant('reviewer', reviewer, 'evidence')] }));
  const tlsEvidence = await secureGet(reportRoute + '/evidence', reviewer);
  assert.equal(tlsEvidence.status, 200);
  assert.ok(tlsEvidence.body.evidence.some(record => record.id === bad.id));
  assert.equal((await secureGet(reportRoute, viewer)).status, 401);
  const sharedReport = path.join(context.directory, 'analysis-library', published.reportId, 'report.json');
  const sealedBytes = await readFile(sharedReport);
  try {
    await writeFile(sharedReport, Buffer.concat([sealedBytes, Buffer.from('\n')]));
    assert.equal((await secureGet(reportRoute + '/evidence', reviewer)).status, 409);
  } finally {
    await writeFile(sharedReport, sealedBytes);
  }
  tlsService.kill();
  await tlsExited;
  await until(() => secureGet('/reports', reviewer).then(() => false, error => error.code === 'ECONNREFUSED'), 'report listener exits');

  const pipedReports = spawn(executable, tlsArgs.slice(0, -1), { env: context.env, stdio: 'pipe', windowsHide: true });
  const pipedExited = new Promise((resolve, reject) => { pipedReports.once('exit', resolve); pipedReports.once('error', reject); });
  t.after(() => { pipedReports.stdin.end(); if (pipedReports.exitCode === null) pipedReports.kill(); });
  const pipedLines = createInterface({ input: pipedReports.stdout })[Symbol.asyncIterator]();
  const endpoint = new URL(JSON.parse((await pipedLines.next()).value).listening);
  const pendingTls = net.connect({ host: '127.0.0.1', port: Number(endpoint.port) });
  t.after(() => pendingTls.destroy());
  const disconnected = new Promise(resolve => pendingTls.once('close', resolve));
  await new Promise((resolve, reject) => { pendingTls.once('connect', resolve); pendingTls.once('error', reject); });
  pipedReports.stdin.end();
  await disconnected;
  assert.equal(await pipedExited, 0);

  const electronContext = await connectionEnvironment(t);
  Object.assign(electronContext.env, { WB_ANALYSIS: '1', WB_ENGINE: 'electron', WB_DATA_DIR: context.directory });
  const electron = await plainClient(t, electronContext);
  assert.equal((await analyze(electron, { action: 'report', op: 'verify', reportId: published.reportId })).status, 'ok');
  assert.equal(dataOf(await call(electron, { action: 'case', op: 'open', title: 'x' })).code, 'UNSUPPORTED_ON_ENGINE');
  assert.equal((await analyze(electron, { action: 'status' })).companionState, 'not-started');
  await connection.client.close();
  await other.client.close();
  await electron.client.close();
});
async function fixture(t) {
  const state = { count: 0, started: 0, recoveryRequests: 0, shadowPhase: '', shadowApplies: 0, userAgents: [], nativeResults: [] };
  const server = http.createServer((req, res) => {
    if (req.url === '/recovery-pending') { state.recoveryRequests++; return; }
    if (req.url.startsWith('/session-api')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ account: /(?:^|;\s*)fixtureAccount=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '' }));
      return;
    }
    if (req.url === '/') state.userAgents.push(req.headers['user-agent']);
    if (req.url === '/count') { state.count++; res.end('ok'); return; }
    if (req.url === '/started') { state.started++; res.end('ok'); return; }
    if (req.url === '/shadow-state') { res.end(state.shadowPhase); return; }
    if (req.url === '/shadow-applied') { state.shadowApplies++; res.end('ok'); return; }
    if (req.url.startsWith('/native-result?')) {
      state.nativeResults.push(new URL(req.url, 'http://fixture.invalid').searchParams.get('result'));
      res.end('ok'); return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/dense') {
      const buttons = Array.from({ length: 320 }, (_, i) =>
        `<button style="display:block;margin:6px;height:32px">Open case ${i} for onboarding and billing on the selected workspace and account</button>`);
      res.end('<!doctype html><title>WB response size fixture</title>' + buttons.join(''));
      return;
    }
    if (req.url.startsWith('/sessions')) {
      res.end('<!doctype html><title>Browser session fixture</title><p id="identity">empty</p>');
      return;
    }
    if (req.url === '/autonomous') {
      res.end(`<!doctype html><meta charset="utf-8"><title>Packaged app verification</title>
        <button id="attach">Attach local fixture</button><input id="file" type="file" hidden>
        <button id="prompt">App confirmation</button><button id="alert">App alert</button>
        <button id="unsupported">Native prompt</button><button id="permission">Test notifications</button><output></output>
        <script>
        const done=value=>{document.querySelector('output').textContent=value;navigator.sendBeacon('/native-result?result='+encodeURIComponent(value),'x')};
        document.querySelector('#attach').onclick=()=>document.querySelector('#file').click();
        document.querySelector('#file').onchange=e=>done(e.target.files[0].name);
        document.querySelector('#prompt').onclick=()=>done(confirm('Packaged fixture approval')?'agent confirmed':'agent dismissed');
        document.querySelector('#alert').onclick=()=>{alert('Packaged fixture alert');done('alert returned')};
        document.querySelector('#unsupported').onclick=()=>{try{done('prompt:' + prompt('Native prompt', 'fallback'))}catch(error){done(error.message)}};
        document.querySelector('#permission').onclick=async()=>done(await Notification.requestPermission());
        </script>`);
      return;
    }
    if (req.url === '/form') {
      res.end(`<!doctype html><title>Packaged run fixture</title><label>Email <input id="email"></label>
        <label>Plan <select id="plan"><option value="free">Free</option><option value="pro">Pro</option></select></label>
        <script>
          window.planEvents = [];
          for (const type of ['input', 'change']) {
            document.addEventListener(type, event => {
              if (event.target.id === 'plan') window.planEvents.push(event.type + ':' + event.isTrusted);
            });
          }
        </script>
        <button onclick="navigator.sendBeacon('/count','x');document.querySelector('[role=status]').textContent='Saved '+email.value+' '+plan.value+' '+window.planEvents.join(',')">Save</button>
        <p role="status"></p>`);
      return;
    }
    if (req.url === '/devtools-api') { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('missing'); return; }
    if (req.url === '/devtools') {
      res.end(`<!doctype html><title>Packaged DevTools fixture</title><p>DevTools</p><script>
        window.devtoolsGlobal = { answer: 42 };
        console.error('packaged devtools error');
        console.log('packaged console values', undefined, null, false, 0, 'tail');
        fetch('/devtools-api');
        </script>`);
      return;
    }
    if (req.url === '/nested') {
      res.end('<!doctype html><body style="margin:0"><iframe src="/outer" style="position:absolute;left:100px;top:100px;width:700px;height:500px;border:0"></iframe>');
      return;
    }
    if (req.url === '/outer') {
      res.end('<!doctype html><body style="margin:0"><iframe src="/inner" style="position:absolute;left:50px;top:60px;width:400px;height:250px;border:0"></iframe>');
      return;
    }
    if (req.url === '/inner') {
      res.end(`<!doctype html><body style="margin:0"><button style="position:absolute;left:20px;top:20px;width:100px;height:40px"
        onclick="navigator.sendBeacon('/count','x')">Nested</button>`);
      return;
    }
    if (req.url === '/shadow') {
      res.end(`<!doctype html><button onclick="navigator.sendBeacon('/count','x')">Document action</button>
        <div id="shadow"></div><div id="late"></div><script>
        const root=document.querySelector('#shadow').attachShadow({mode:'open'});
        root.innerHTML='<button>Safe</button>';
        root.querySelector('button').addEventListener('click',()=>navigator.sendBeacon('/count','x'));
        let applied='';
        setInterval(async()=>{
          const phase=await (await fetch('/shadow-state')).text();
          if(!phase||phase===applied)return;
          applied=phase;
          if(phase==='rename')root.querySelector('button').textContent='Dangerous';
          if(phase==='attach')document.querySelector('#late').attachShadow({mode:'open'}).innerHTML='<button>Late root</button>';
          navigator.sendBeacon('/shadow-applied','x');
        },35);
        </script>`);
      return;
    }
    res.end(`<!doctype html><title>Local MCP fixture</title><label>Name <input></label>
      <input type="password" value="DO_NOT_EXPORT_PASSWORD">
      <button onclick="document.querySelector('output').textContent=++window.count;navigator.sendBeacon('/count','x')">Count</button>
      <output>0</output><output id="identity"></output><script>window.count=0;document.querySelector('#identity').textContent=navigator.userAgent</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { state, url: `http://127.0.0.1:${server.address().port}/` };
}

test('packaged folder: standard SDK, real page, isolation and teardown (with WB_AUTHORITY unset)', { timeout: 120000 }, async t => {
  const context = await connectionEnvironment(t, { omitAuthority: true });
  const page = await fixture(t);
  const first = await plainClient(t, context);
  assert.equal((await first.status()).tabCount, 0);

  const opened = await first.call({ action: 'open', url: page.url });
  assert.equal(opened.isError, false, await diagnostic(first, opened));
  const rdpPort = await until(async () => {
    const browser = (await processes('camoufox.exe')).find(proc => proc.CommandLine?.includes(context.directory)
      && !proc.CommandLine.includes('-wait-for-browser') && proc.CommandLine.includes('--start-debugger-server'));
    return Number(browser?.CommandLine.match(/--start-debugger-server (\d+)/)?.[1]);
  }, 'fixture Firefox debugger port');
  const toolbarRdp = new FirefoxRdpClient(rdpPort);
  try {
    await until(() => toolbarRdp.chromeEval(`(() => {
      const win = Services.wm.getMostRecentWindow('navigator:browser');
      const toolbar = win?.document.getElementById('wb-agent-nav-bar');
      return toolbar?.parentElement?.id === 'nav-bar' && win.getComputedStyle(toolbar).display !== 'none';
    })()`).catch(() => false), 'visible Agent Control on the packaged Firefox window');
  } finally {
    toolbarRdp.close();
  }
  assert.doesNotMatch(page.state.userAgents[0], /Electron\/|IndependentWindowsBrowser\//);
  assert.deepEqual(opened.content.map(part => part.type), ['text'], 'no image unless requested');
  assert.ok(!textOf(opened).includes('DO_NOT_EXPORT_PASSWORD'));
  const tabId = tabOf(opened);
  const readable = await first.call({ action: 'observe', tabId, mode: 'text' });
  assert.ok(has(readable, page.state.userAgents[0]), 'Packaged navigator and first HTTP identity must agree');
  const shot = await first.call({ action: 'observe', tabId, screenshot: true });
  assert.ok(shot.content.some(part => part.type === 'image' && part.mimeType === 'image/png'));
  assert.match(textOf(shot), /\nview \d+x\d+ scroll \d+\/\d+ points\n/);
  const reference = refOf(opened, 'button', 'Count');
  const clicked = await first.call({ action: 'click', tabId, ref: reference });
  assert.equal(clicked.isError, false, textOf(clicked));
  assert.match(textOf(clicked), /^executed click e\d+ tab=t\d+ snap=s\d+ session=ctx\d+ name="Default"\n/);
  await until(() => page.state.count === 1, 'one local HTTP side effect from one browser click');
  assert.equal((await first.call({ action: 'click', tabId, ref: reference })).isError, false);
  await until(() => page.state.count === 2, 'the persistent ref acts once more');

  const second = await plainClient(t, context);
  const other = await second.call({ action: 'open', url: page.url });
  assert.equal(other.isError, false, textOf(other));
  const otherId = tabOf(other);
  await first.client.close();
  assert.equal((await second.call({ action: 'observe', tabId: otherId })).isError, false);
  const revoked = await second.call({ action: 'revoke' });
  assert.equal(revoked.isError, false, JSON.stringify(dataOf(revoked)));
  assert.equal(dataOf(revoked).processTeardownConfirmed, true);
  assert.equal(dataOf(revoked).physicalDeviceIo, 'NOT_MEASURED');
  assert.equal((await second.status()).state, 'connection-ended');
});

test('packaged open starts with the on-screen view and can include off-screen controls on request', { timeout: 60000 }, async t => {
  const { url } = await fixture(t);
  const button = index => `Open case ${index} for onboarding and billing on the selected workspace and account`;
  for (const engine of ['camoufox', 'electron']) {
    const context = await connectionEnvironment(t);
    if (engine === 'electron') context.env.WB_ENGINE = engine;
    const { call } = await plainClient(t, context);
    const first = await call({ action: 'open', url: url + 'dense' });
    assert.equal(first.isError, false, textOf(first));
    refOf(first, 'button', button(0));
    assert.match(textOf(first), /\+\d+ offscreen/);
    assert.equal(has(first, button(319)), false);

    const full = await call({ action: 'open', url: url + 'dense', snapshot: 'full' });
    assert.equal(full.isError, false, textOf(full));
    refOf(full, 'button', button(319));
    const firstTokens = estimateTokens(textOf(first));
    const fullTokens = estimateTokens(textOf(full));
    assert.ok(firstTokens < fullTokens / 4, `${engine}: ${firstTokens} vs ${fullTokens} estimated tokens`);
    t.diagnostic(`${engine} open: ${Buffer.byteLength(textOf(first))} B / ${firstTokens} estimated tokens; full: ${Buffer.byteLength(textOf(full))} B / ${fullTokens} estimated tokens`);
  }
});

test('packaged Camoufox toolbar returns control after closing the first window', { timeout: 60000 }, async t => {
  const page = await fixture(t);
  for (const opensBeforeClose of [false, true]) {
    const context = await connectionEnvironment(t);
    const { call } = await plainClient(t, context);
    const open = async suffix => {
      const opened = await call({ action: 'open', url: page.url + suffix });
      assert.equal(opened.isError, false, textOf(opened));
      const tabId = tabOf(opened);
      assert.ok(tabId);
      return tabId;
    };
    const first = await open('?first');
    await withFixtureToolbar(context, first, (_click, status) => until(status, 'first window has a toolbar'));
    let second = opensBeforeClose ? await open('?second') : null;
    const closed = await call({ action: 'close_tab', tabId: first });
    assert.equal(closed.isError, false, textOf(closed));
    second ??= await open('?second');

    const handoff = await call({ action: 'handoff', tabId: second });
    assert.equal(handoff.isError, false, textOf(handoff));
    assert.match(textOf(handoff), /mode native-handoff/);
    assert.match(textOf(await call({ action: 'observe', tabId: second })), /PRIVATE_HANDOFF/);
    await withFixtureToolbar(context, second, click =>
      until(() => click('resume'), `Return to agent on the window opened ${opensBeforeClose ? 'before' : 'after'} close`));
    await until(async () => {
      const row = dataOf(await call({ action: 'list_tabs' })).tabs.find(tab => tab.tabId === second);
      return row?.mode === 'automation' && row.paused === null;
    }, 'toolbar return commits');
    const observed = await call({ action: 'observe', tabId: second });
    assert.equal(observed.isError, false, textOf(observed));
    refOf(observed, 'button', 'Count');
  }
});

test('packaged agent tool (default Camoufox): resolves real file, alert, confirm and prompt requests without human steps', { timeout: 60000 }, async t => {
  const context = await connectionEnvironment(t);
  const page = await fixture(t);
  const connection = await plainClient(t, context);
  const status = await connection.status();
  assert.equal(status.engine, 'camoufox');
  const capabilities = status.capabilities;
  assert.equal(capabilities.delegation.mode, 'delegated');
  assert.deepEqual(capabilities.javascriptDialogs.supported, ['alert', 'confirm', 'prompt']);
  assert.deepEqual(new Set(capabilities.filePickers.supported), new Set(['html-file-input']));
  assert.deepEqual(new Set(capabilities.filePickers.unsupported),
    new Set(['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker']));
  const opened = await connection.call({ action: 'open', url: page.url + 'autonomous' });
  assert.equal(opened.isError, false, textOf(opened));
  const tabId = tabOf(opened);
  const emptyRequests = await connection.call({ action: 'requests', tabId });
  assert.deepEqual(dataOf(emptyRequests).pending, []);
  assert.ok(Buffer.byteLength(textOf(emptyRequests)) <= 100, textOf(emptyRequests));
  t.diagnostic(`Camoufox empty requests: ${Buffer.byteLength(textOf(emptyRequests))} B`);
  const fixturePath = path.join(context.directory, 'packaged-attachment.txt');
  const worker = await connection.call({
    action: 'evaluate', tabId, expression: WORKER_PROBE_EXPRESSION,
  });
  assert.equal(worker.isError, false, textOf(worker));
  assert.deepEqual(valueOf(worker), { kind: 'diagnostic-worker-ready', value: 7 });
  await writeFile(fixturePath, 'explicit package test input');
  for (const scenario of [
    { button: 'Attach local fixture', kind: 'file-picker', response: () => ({ files: [fixturePath] }),
      resolution: 'selected', expected: 'packaged-attachment.txt' },
    { button: 'App confirmation', kind: 'javascript-dialog',
      response: request => ({ optionRef: request.options.find(option => option.label === 'Accept').optionRef }),
      resolution: 'resolved', expected: 'agent confirmed' },
    { button: 'App confirmation', kind: 'javascript-dialog',
      response: request => ({ optionRef: request.options.find(option => option.label === 'Dismiss').optionRef }),
      resolution: 'resolved', expected: 'agent dismissed' },
    { button: 'App alert', kind: 'javascript-dialog',
      response: request => ({ optionRef: request.options.find(option => option.label === 'Accept').optionRef }),
      resolution: 'resolved', expected: 'alert returned' },
    { button: 'Native prompt', kind: 'javascript-dialog',
      response: request => ({ optionRef: request.options.find(option => option.label === 'Accept').optionRef, text: 'camoufox-ok' }),
      resolution: 'resolved', expected: 'prompt:camoufox-ok' },
  ]) {
    const click = await connection.call({ action: 'click', tabId, target: { name: scenario.button, exact: true } });
    if (scenario.kind === 'javascript-dialog') {
      assert.match(textOf(click), /code=DIALOG_OPEN[\s\S]*request \S+ javascript-dialog/, textOf(click));
    } else assert.equal(click.isError, false, textOf(click));
    const requests = await connection.call({ action: 'requests', tabId });
    assert.equal(requests.isError, false, JSON.stringify(dataOf(requests)));
    const pending = dataOf(requests).pending.filter(request => request.kind === scenario.kind);
    assert.equal(pending.length, 1);
    const request = pending[0];
    const response = await connection.call({ action: 'respond', tabId, requestRef: request.requestRef,
      response: scenario.response(request) });
    assert.equal(response.isError, false, JSON.stringify(dataOf(response)));
    assert.equal(dataOf(response).request.resolution, scenario.resolution, JSON.stringify(dataOf(response)));
    await until(() => page.state.nativeResults.includes(scenario.expected), 'actual site result: ' + scenario.expected);
    const observed = await connection.call({ action: 'observe', tabId });
    assert.equal(observed.isError, false, textOf(observed));
    assert.ok(has(observed, scenario.expected), textOf(observed));
    assert.equal(dataOf(await connection.call({ action: 'list_tabs' })).tabs[0].mode, 'automation');
    assert.equal((await connection.call({ action: 'respond', tabId, requestRef: request.requestRef,
      response: scenario.response(request) })).isError, true);
  }
});

test('packaged WB_ENGINE=electron fallback: preserves Electron 44.9.1 runtime, notifications and WebHID/WebUSB delegation', { timeout: 60000 }, async t => {
  const context = await connectionEnvironment(t);
  context.env.WB_ENGINE = 'electron';
  if (process.platform === 'linux') {
    delete context.env.LANG;
    delete context.env.LC_ALL;
    delete context.env.LC_CTYPE;
  }
  const page = await fixture(t);
  const connection = await plainClient(t, context);
  const capabilities = (await connection.status()).capabilities;
  assert.equal(capabilities.delegation.mode, 'delegated');
  assert.deepEqual(capabilities.delegation.permissions, ['hid', 'usb', 'notifications', 'geolocation']);
  assert.deepEqual(capabilities.javascriptDialogs.supported, ['alert', 'confirm']);
  assert.match(capabilities.javascriptDialogs.unsupported.prompt, /Electron 44.9.1/);
  const opened = await connection.call({ action: 'open', url: page.url + 'autonomous' });
  assert.equal(opened.isError, false, textOf(opened));
  const tabId = tabOf(opened);
  const emptyRequests = await connection.call({ action: 'requests', tabId });
  assert.deepEqual(dataOf(emptyRequests).pending, []);
  assert.ok(Buffer.byteLength(textOf(emptyRequests)) <= 100, textOf(emptyRequests));
  t.diagnostic(`Electron empty requests: ${Buffer.byteLength(textOf(emptyRequests))} B`);
  const fixturePath = path.join(context.directory, 'electron-attachment.txt');
  await writeFile(fixturePath, 'explicit electron test input');
  for (const scenario of [
    { button: 'Attach local fixture', kind: 'file-picker', response: () => ({ files: [fixturePath] }),
      resolution: 'selected', expected: 'electron-attachment.txt' },
    { button: 'App confirmation', kind: 'javascript-dialog',
      response: request => ({ optionRef: request.options.find(option => option.label === 'Accept').optionRef }),
      resolution: 'resolved', expected: 'agent confirmed' },
    { button: 'Test notifications', kind: 'notifications',
      response: request => ({ optionRef: request.options.find(option => option.label === 'Allow').optionRef }),
      resolution: 'allowed', expected: 'granted' },
  ]) {
    const click = await connection.call({ action: 'click', tabId, target: { name: scenario.button, exact: true } });
    if (scenario.kind === 'javascript-dialog') {
      assert.equal(click.isError, true, textOf(click));
      assert.match(textOf(click), /code=DIALOG_OPEN[\s\S]*request \S+ javascript-dialog/, textOf(click));
    } else assert.equal(click.isError, false, textOf(click));
    const requests = await connection.call({ action: 'requests', tabId });
    const pending = dataOf(requests).pending.filter(request => request.kind === scenario.kind);
    assert.equal(pending.length, 1);
    const request = pending[0];
    const response = await connection.call({ action: 'respond', tabId, requestRef: request.requestRef,
      response: scenario.response(request) });
    assert.equal(response.isError, false, JSON.stringify(dataOf(response)));
    assert.equal(dataOf(response).request.resolution, scenario.resolution, JSON.stringify(dataOf(response)));
    await until(() => page.state.nativeResults.includes(scenario.expected), 'actual site result: ' + scenario.expected).catch(async error => {
      const fixture = await connection.call({ action: 'evaluate', tabId,
        expression: '({selected:document.querySelector("#file").files.length, output:document.querySelector("output").textContent})' });
      throw new Error(error.message + ' ' + JSON.stringify({ observed: page.state.nativeResults, fixture: textOf(fixture) }));
    });
  }
  const unsupported = await connection.call({ action: 'click', tabId, target: { name: 'Native prompt', exact: true } });
  assert.equal(unsupported.isError, false, textOf(unsupported));
  await until(() => page.state.nativeResults.includes('prompt() is not supported.'), 'actual unsupported native prompt');
  assert.equal(dataOf(await connection.call({ action: 'requests', tabId })).pending.length, 0);
  const lp = dataOf(await connection.call({ action: 'list_profiles' }));
  assert.equal(lp.supported, false);
  const badBind = await connection.call({ action: 'create_session', profile: 'work' });
  assert.equal(badBind.isError, true);
  assert.equal(dataOf(badBind).code, 'UNSUPPORTED_ENGINE_FEATURE');
});

test('packaged browser clicks nested frames exactly once; a renamed shadow control retires its ref, an unrelated new root does not', { timeout: 60000 }, async t => {
  const context = await connectionEnvironment(t);
  const page = await fixture(t);
  const connection = await plainClient(t, context);
  let nested = await connection.call({ action: 'open', url: page.url + 'nested' });
  assert.equal(nested.isError, false, await diagnostic(connection, nested));
  const nestedTab = tabOf(nested);
  for (let tries = 0; tries < 40 && !/button "Nested"/.test(textOf(nested)); tries++) {
    await delay(50);
    nested = await connection.call({ action: 'observe', tabId: nestedTab });
  }
  const click = await connection.call({ action: 'click', tabId: nestedTab, ref: refOf(nested, 'button', 'Nested') });
  assert.equal(click.isError, false, textOf(click));
  await until(() => page.state.count === 1, 'exactly one effect from the nested frame target');

  const shadowResult = await connection.call({ action: 'open', url: page.url + 'shadow' });
  assert.equal(shadowResult.isError, false, await diagnostic(connection, shadowResult));
  const shadowTab = tabOf(shadowResult);
  const old = refOf(shadowResult, 'button', 'Safe');
  const lightRef = refOf(shadowResult, 'button', 'Document action');
  page.state.shadowPhase = 'rename';
  await until(() => page.state.shadowApplies === 1, 'page-main shadow label mutation applied');
  const renamed = await connection.call({ action: 'click', tabId: shadowTab, ref: old });
  assert.equal(renamed.isError, true, 'A label changed inside an open shadow tree must retire its old ref');
  assert.match(textOf(renamed), /code=STALE_REF/);
  assert.match(textOf(renamed), /dispatched=false/);
  assert.equal(page.state.count, 1, 'No shadow input may be dispatched with the old ref');

  page.state.shadowPhase = 'attach';
  await until(() => page.state.shadowApplies === 2, 'open shadow root attached to an existing connected host');
  const attached = await connection.call({ action: 'click', tabId: shadowTab, ref: lightRef });
  assert.equal(attached.isError, false, 'An unrelated new shadow root leaves the light-DOM ref valid');
  await until(() => page.state.count === 2, 'the unchanged light-DOM button acts once');
});

test('packaged DevTools reads return compact JSON rows without observations or images', { timeout: 60000 }, async t => {
  const context = await connectionEnvironment(t);
  const page = await fixture(t);
  const connection = await plainClient(t, context);
  const descriptor = (await connection.client.listTools()).tools.find(tool => tool.name === 'browse');
  for (const action of ['console', 'network', 'inspect', 'performance']) assert.ok(descriptor.inputSchema.properties.action.enum.includes(action));
  assert.deepEqual(descriptor.inputSchema.properties.world.enum, ['isolated', 'page']);
  const opened = await connection.call({ action: 'open', url: page.url + 'devtools' });
  assert.equal(opened.isError, false, await diagnostic(connection, opened));
  const tabId = tabOf(opened);
  const textOnly = result => {
    assert.equal(result.isError, false, JSON.stringify(dataOf(result)));
    assert.deepEqual(result.content.map(part => part.type), ['text']);
    const body = dataOf(result);
    assert.equal(['frames', 'screenshot', 'observation'].some(key => key in body), false);
    return body;
  };
  const consoleRows = await until(async () => {
    const body = textOnly(await connection.call({ action: 'console', tabId, filter: 'level:error' }));
    return body.rows?.some(row => row.msg === 'packaged devtools error') && body;
  }, 'packaged console error');
  assert.ok(consoleRows.next > 0);
  const values = textOnly(await connection.call({ action: 'console', tabId, filter: 'packaged console values' }));
  assert.deepEqual(values.rows.map(row => row.msg), ['packaged console values undefined null false 0 tail']);
  const network = await until(async () => {
    const body = textOnly(await connection.call({ action: 'network', tabId, filter: 'status:4xx' }));
    return body.rows?.length && body;
  }, 'packaged 404 row');
  assert.deepEqual(network.rows.map(row => [row.u.endsWith('/devtools-api'), row.s]), [[true, 404]]);
  const read = textOnly(await connection.call({ action: 'console', tabId, expression: 'window.devtoolsGlobal.answer' }));
  assert.deepEqual([read.type, read.value], ['number', 42]);
  const refused = await connection.call({ action: 'console', tabId, expression: 'window.devtoolsGlobal.answer = 1' });
  assert.equal(refused.isError, true);
  assert.equal(dataOf(refused).code, 'SIDE_EFFECT');
  const main = await connection.call({ action: 'evaluate', tabId, world: 'page', expression: 'window.devtoolsGlobal.answer + 1' });
  assert.equal(valueOf(main), 43);
  const performance = textOnly(await connection.call({ action: 'performance', tabId }));
  assert.ok(performance.m.nodes > 0);
});

test('packaged run executes a multi-step form flow in one call with exactly one submit', { timeout: 60000 }, async t => {
  const context = await connectionEnvironment(t);
  const page = await fixture(t);
  const connection = await plainClient(t, context);
  const descriptor = (await connection.client.listTools()).tools.find(tool => tool.name === 'browse');
  assert.ok(descriptor.inputSchema.properties.action.enum.includes('run'));
  const opened = await connection.call({ action: 'open', url: page.url + 'form' });
  assert.equal(opened.isError, false, await diagnostic(connection, opened));
  const tabId = tabOf(opened);
  const ran = await connection.call({
    action: 'run', tabId, script: `
      await page.getByLabel('Email').fill('qa@example.test');
      await page.getByRole('combobox', { name: 'Plan' }).selectOption('pro');
      await page.getByRole('button', { name: 'Save' }).click();
      await page.waitForText('Saved qa@example.test pro');
      return await page.getByRole('status').innerText();`,
  });
  assert.equal(ran.isError, false, textOf(ran));
  assert.deepEqual(ran.content.map(part => part.type), ['text']);
  assert.match(textOf(ran), /^executed run tab=t\d+ .*\nrun ok \d+ steps/);
  assert.match(textOf(ran), /\ne\d+ combobox "Plan" ="Pro"/, 'a label wrapping its select names it without the options');
  assert.match(textOf(ran), /\nreturn "Saved qa@example\.test pro input:false,change:false"/);
  assert.equal(page.state.count, 1);
  const escape = await connection.call({ action: 'run', tabId, script: `
    let net = 'blocked';
    try { await fetch(${JSON.stringify(page.url + 'count')}); net = 'open'; } catch {}
    return typeof require + ' ' + typeof process + ' ' + net;` });
  assert.match(textOf(escape), /\nreturn "undefined undefined blocked"/, textOf(escape));
  assert.equal(page.state.count, 1);
});

test('closing the last tab keeps the packaged connection: the same connection opens a new page', { timeout: 60000 }, async t => {
  const context = await connectionEnvironment(t);
  const page = await fixture(t);
  const connection = await plainClient(t, context);
  const opened = await connection.call({ action: 'open', url: page.url });
  assert.equal(opened.isError, false, await diagnostic(connection, opened));
  const closed = await connection.call({ action: 'close_tab', tabId: tabOf(opened) });
  assert.equal(closed.isError, false, textOf(closed));
  await delay(1500);
  assert.equal((await connection.status()).state, 'connected');
  const again = await connection.call({ action: 'open', url: page.url });
  assert.equal(again.isError, false, await diagnostic(connection, again));
});

async function terminateFixtureWorker(connection, role, directory) {
  const status = await connection.status();
  const launcher = status.lifecycle.findLast(event => event.role === 'gateway' && event.stage === 'starting');
  const worker = status.lifecycle.findLast(event => event.role === role && event.stage === 'ready');
  assert.ok(worker?.pid, `missing ${role} worker PID`);
  const owned = (await processes(role === 'companion' ? 'electron.exe' : 'camoufox.exe')).find(proc => {
    if (proc.ProcessId !== worker.pid) return false;
    return role === 'companion' ? proc.ParentProcessId === launcher.pid && proc.CommandLine.includes('companion-camoufox.cjs')
      : proc.CommandLine.includes(directory) && proc.CommandLine.includes('-juggler-pipe');
  });
  assert.ok(owned, `the PID must still belong to this test's ${role}`);
  process.kill(owned.ProcessId, 'SIGKILL');
  return status;
}

test('packaged Camoufox recovers after isolated browser and companion exits without replay or handle reuse', { timeout: 90000 }, async t => {
  const context = await connectionEnvironment(t);
  Object.assign(context.env, { WB_HEADLESS: '1', WB_AUTOMATION_MODE: 'standard' });
  const page = await fixture(t);
  const connection = await plainClient(t, context);
  const { call, status } = connection;
  const url = page.url + 'form';
  const initial = await call({ action: 'open', url });
  assert.equal(initial.isError, false, textOf(initial));
  const oldTab = tabOf(initial);
  const oldRef = refOf(initial, 'button', 'Save');
  const oldSession = textOf(initial).match(/\bsession=(ctx\d+)/)[1];
  const initialStatus = await status();
  assert.equal(dataOf(await call({ action: 'recover', connectionId: initialStatus.connectionId })).code, 'RECOVERY_UNAVAILABLE');

  await terminateFixtureWorker(connection, 'browser', context.directory);
  await until(async () => (await status()).lifecycle.some(event => event.role === 'browser' && event.stage === 'exited'), 'browser exit diagnostics');
  assert.deepEqual(dataOf(await call({ action: 'list_tabs' })).tabs, []);
  assert.match(textOf(await call({ action: 'observe', tabId: oldTab })), /CLOSED_TAB/);
  const next = await call({ action: 'open', url });
  assert.equal(next.isError, false, textOf(next));
  const tab = tabOf(next);
  assert.notEqual(tab, oldTab);
  assert.match(textOf(next), new RegExp(`\\bsession=${oldSession}\\b`));
  assert.equal((await status()).channel, initialStatus.channel);

  const pending = call({ action: 'evaluate', tabId: tab, expression: 'fetch("/recovery-pending").then(r => r.text())' });
  await until(() => page.state.recoveryRequests === 1, 'one request reaches the fixture before companion exit');
  await terminateFixtureWorker(connection, 'companion', context.directory);
  const interrupted = await pending;
  assert.match(textOf(interrupted), /^uncertain evaluate .*code=CONNECTION_LOST/m);
  assert.match(textOf(interrupted), /replaySafe=false/);
  const ended = await until(async () => {
    const result = await status().catch(() => null);
    return result?.state === 'connection-ended' && result;
  }, 'companion exit diagnostics');
  assert.equal(ended.processRole, 'companion-launcher');
  assert.deepEqual(ended.recovery, { available: true, teardownConfirmed: true });
  assert.ok(ended.lifecycle.some(event => event.role === 'gateway' && event.stage === 'exited'));
  const refused = await call({ action: 'navigate', tabId: tab, url: page.url });
  assert.match(textOf(refused), /CONNECTION_CLOSED dispatched=false/);
  const results = await Promise.all([0, 1].map(() => call({ action: 'recover', connectionId: ended.connectionId })));
  const recovered = dataOf(results.find(result => !result.isError));
  assert.equal(dataOf(results.find(result => result.isError)).code, 'STALE_CONNECTION');
  assert.equal(recovered.companionState, 'not-started');
  assert.notEqual(recovered.connectionId, ended.connectionId);
  assert.notEqual(recovered.channel, ended.channel);
  assert.equal((await status()).companionState, 'not-started');
  const fresh = await call({ action: 'open', url });
  assert.equal(fresh.isError, false, textOf(fresh));
  assert.notEqual(tabOf(fresh), oldTab);
  assert.notEqual(tabOf(fresh), tab);
  assert.notEqual(refOf(fresh, 'button', 'Save'), oldRef);
  assert.doesNotMatch(textOf(fresh), new RegExp(`\\bsession=${oldSession}\\b`));
  assert.match(textOf(await call({ action: 'click', tabId: tabOf(fresh), ref: oldRef })), /STALE_REF/);
  assert.match(textOf(await call({ action: 'observe', tabId: tab })), /CLOSED_TAB/);
  assert.equal(page.state.recoveryRequests, 1);
});

test('packaged Camoufox refuses companion crash recovery after handoff and revocation', { timeout: 90000 }, async t => {
  const context = await connectionEnvironment(t);
  Object.assign(context.env, { WB_HEADLESS: '1', WB_AUTOMATION_MODE: 'standard' });
  const page = await fixture(t);
  const handed = await plainClient(t, context);
  const open = await handed.call({ action: 'open', url: page.url });
  assert.equal(open.isError, false, textOf(open));
  const handoff = await handed.call({ action: 'handoff', tabId: tabOf(open) });
  assert.match(textOf(handoff), /mode native-handoff/);
  await terminateFixtureWorker(handed, 'companion', context.directory);
  const status = await until(async () => {
    const result = await handed.status().catch(() => null);
    return result?.state === 'connection-ended' && result;
  }, 'companion exit after handoff');
  assert.deepEqual(status.recovery, { available: false, teardownConfirmed: true });
  assert.equal(dataOf(await handed.call({ action: 'recover', connectionId: status.connectionId })).code, 'RECOVERY_UNAVAILABLE');

  const revoked = await plainClient(t, context);
  assert.equal((await revoked.call({ action: 'revoke' })).isError, false);
  const revokedStatus = await revoked.status();
  assert.equal(revokedStatus.recovery.available, false);
  assert.equal(dataOf(await revoked.call({ action: 'recover', connectionId: revokedStatus.connectionId })).code, 'RECOVERY_UNAVAILABLE');
});

async function raw(t, context) {
  const child = spawn(executable, ['--mcp'], {
    env: context.env, cwd: os.tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let exited = false;
  const exit = new Promise(resolve => child.once('close', (code, signal) => {
    exited = true;
    for (const waiter of pending.values()) waiter.reject(new Error(`Packaged MCP exited (${code ?? signal})`));
    pending.clear();
    resolve({ code, signal });
  }));
  child.once('error', error => { for (const waiter of pending.values()) waiter.reject(error); pending.clear(); });
  child.stderr.on('data', bytes => context.errors.push(bytes.toString('utf8')));
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const response = JSON.parse(line);
    const settle = pending.get(response.id);
    if (settle) { pending.delete(response.id); settle.resolve(response); }
  });
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const request = (id, method, params) => new Promise((resolve, reject) => {
    assert.ok(!pending.has(id));
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
  t.after(async () => {
    if (!exited) { child.stdin.end(); await Promise.race([exit, delay(1000)]); }
    if (!exited) child.kill();
    await exit;
    lines.close();
  });
  const initialized = await request('initialize', 'initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {},
    clientInfo: { name: 'raw-protocol-check', version: '1.0.0' },
  });
  assert.ok(initialized.result?.protocolVersion, JSON.stringify(initialized));
  send({ method: 'notifications/initialized' });
  return { child, request, send, exit };
}

test('packaged stdio EOF gracefully exits the owned launcher without a parent force-kill', { timeout: 40000 }, async t => {
  const context = await connectionEnvironment(t);
  const connection = await raw(t, context);
  const tools = await connection.request('tools', 'tools/list', {});
  assert.equal(Object.hasOwn(tools.result.tools[0].inputSchema.properties, '_lease'), false);
  connection.child.stdin.end();
  const result = await Promise.race([connection.exit, delay(5000).then(() => null)]);
  assert.ok(result, 'MCP stdin EOF must close its companion and exit; a parent force-kill is not graceful shutdown');
  assert.equal(result.code, 0, JSON.stringify(result));
});

test('a launcher terminated during child creation leaves no child behind', { timeout: 120000 }, async t => {
  const context = await connectionEnvironment(t);
  const launchers = new Set();
  const leftovers = async () => (await processes('electron.exe')).filter(p => launchers.has(p.ParentProcessId));
  try {
    for (let run = 0; run < 48; run++) {
      const child = spawn(executable, ['--mcp'], { env: context.env, stdio: 'ignore', windowsHide: true });
      const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
      launchers.add(child.pid);
      await delay(run % 24);
      child.kill();
      await exited;
    }
    await delay(1000);
    assert.deepEqual(await leftovers(), [], 'Every child of a terminated launcher must end with its job');
  } finally {
    for (const left of await leftovers()) { try { process.kill(left.ProcessId); } catch {} }
  }
});

test('a launcher reached through a junction runs its process tree from the resolved package', { timeout: 40000 }, async t => {
  const context = await connectionEnvironment(t);
  const link = path.join(context.directory, 'stable');
  await symlink(artifact, link, 'junction');
  t.after(() => unlink(link));
  const launcher = spawn(path.join(link, 'bin', path.basename(executable)), ['--mcp'], { env: context.env, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  const exited = new Promise(resolve => launcher.once('exit', code => resolve({ code })));
  launcher.stderr.on('data', bytes => context.errors.push(bytes.toString('utf8')));
  try {
    const child = await until(async () => (await processes('electron.exe')).find(p => p.ParentProcessId === launcher.pid), 'launcher child');
    const command = child.CommandLine.toLowerCase();
    const resolved = path.join(await realpath(artifact), 'app', 'mcp.cjs').toLowerCase();
    assert.ok(process.platform === 'linux' ? child.script === path.join(artifact, 'app', 'mcp.cjs') : command.includes(`"${resolved}"`), `child must run from the resolved package: ${child.CommandLine}`);
    assert.ok(!command.includes(link.toLowerCase()), `child must not run through the junction: ${child.CommandLine}`);
  } finally {
    launcher.stdin.end();
    if (!await Promise.race([exited, delay(5000).then(() => null)])) { launcher.kill(); await exited; }
  }
});

for (const requestId of [0, 17]) test(`JSON-RPC cancellation id ${requestId} aborts browser execution without a reply or input replay`, { timeout: 45000 }, async t => {
  const context = await connectionEnvironment(t);
  context.env.WB_ENGINE = 'electron';
  const page = await fixture(t);
  const connection = await raw(t, context);
  const open = await connection.request('open', 'tools/call', {
    name: 'browse', arguments: { action: 'open', url: page.url + 'form' },
  });
  assert.equal(open.result.isError, false, JSON.stringify(open.error ?? textOf(open.result)));
  const tabId = tabOf(open.result);
  let delayedResponse;
  let delayedError;
  const delayed = connection.request(requestId, 'tools/call', {
    name: 'browse', arguments: {
      action: 'evaluate', tabId,
      expression: '(()=>{navigator.sendBeacon("/started","x");const end=Date.now()+12000;while(Date.now()<end){};return "finished"})()',
    },
  });
  void delayed.then(response => { delayedResponse = response; }, error => { delayedError = error; });
  await until(() => page.state.started === 1, 'delayed browser evaluation actually dispatched');
  connection.send({ method: 'notifications/cancelled', params: { requestId, reason: 'fixture cancellation' } });
  const independent = await connection.request('independent', 'tools/list', {});
  assert.ok(independent.result.tools.length, 'Cancellation must not affect an independent request');
  const observed = connection.request('after-cancel', 'tools/call', {
    name: 'browse', arguments: { action: 'observe', tabId },
  });
  const result = await Promise.race([observed, delay(4000).then(() => null)]);
  assert.ok(result && !result.error && !result.result.isError, 'The cancelled browser execution must drain before the next observation');
  assert.equal(delayedResponse, undefined, 'The SDK must suppress a response to a cancelled request');
  assert.equal(delayedError, undefined);
  assert.equal(page.state.started, 1, 'Cancellation must not replay the dispatched browser evaluation');
});

test('connection authority (plain MCP registration): no key on disk, static schema, _lease refused, stale _channel tolerated, one caller per connection', { timeout: 90000 }, async t => {
  const context = await connectionEnvironment(t);
  const page = await fixture(t);
  const first = await plainClient(t, context);
  const instructions = first.client.getInstructions();
  assert.ok(instructions && instructions.length <= 4096 && !instructions.includes('_channel'), instructions);
  assert.equal(Object.hasOwn(first.descriptor.inputSchema.properties, '_lease'), false);
  assert.equal(Object.hasOwn(first.descriptor.inputSchema.properties, '_channel'), false);
  const status = dataOf(await first.call({ action: 'status' }));
  assert.equal(status.version, repoVersion);
  assert.equal(status.tabCount, 0);
  assert.equal(status.capabilities.delegation.mode, 'delegated');
  const directory = path.join(context.directory, 'connections', first.channel);
  await assert.rejects(stat(path.join(directory, 'endpoint.json')), { code: 'ENOENT' }, 'no hooks, so the key stays in memory');

  const opened = await first.call({ action: 'open', url: page.url });
  assert.equal(opened.isError, false, textOf(opened));
  assert.ok(!textOf(opened).includes('DO_NOT_EXPORT_PASSWORD'));
  const tabId = tabOf(opened);
  const count = refOf(opened, 'button', 'Count');
  const forged = await first.call({ action: 'click', tabId, ref: count, _lease: 'model-supplied' });
  assert.equal(forged.isError, true);
  assert.match(textOf(forged), /^not-executed click e\d+ tab=t\d+ code=INVALID_ARGUMENT dispatched=false\n/);
  const kept = await first.call({ action: 'list_tabs', _channel: randomUUID() });
  assert.deepEqual(dataOf(kept).tabs.map(tab => tab.tabId), [tabId], 'the connection is the caller, whatever _channel arrives');
  const clicked = await first.call({ action: 'click', tabId, ref: count });
  assert.equal(clicked.isError, false, textOf(clicked));
  await until(() => page.state.count === 1, 'exactly one local HTTP side effect from one click');
  const [observed, listed] = await Promise.all([first.call({ action: 'observe', tabId }), first.call({ action: 'list_tabs' })]);
  assert.equal(observed.isError, false, textOf(observed));
  assert.deepEqual(dataOf(listed).tabs.map(tab => tab.tabId), [tabId]);
  assert.equal((await readdir(path.join(directory, 'profiles'))).length, 1, 'one caller: one profile per connection');

  const second = await plainClient(t, context);
  assert.notEqual(second.channel, first.channel);
  assert.deepEqual(second.descriptor, first.descriptor, 'the schema names no connection: a host may keep it across a server restart');
  assert.equal(second.client.getInstructions(), instructions);
  assert.deepEqual(dataOf(await second.call({ action: 'list_tabs' })).tabs, []);
  const foreign = await second.call({ action: 'click', tabId, ref: count });
  assert.equal(foreign.isError, true, textOf(foreign));
  assert.equal(page.state.count, 1, 'nothing reached the first connection\'s page');
  const closed = await first.call({ action: 'close_tab', tabId });
  assert.equal(closed.isError, false, textOf(closed));
});

test('packaged connection authority: named temporary sessions preserve the default login and attribute DevTools', { timeout: 90000 }, async t => {
  const context = await connectionEnvironment(t);
  const page = await fixture(t);
  const { call, descriptor } = await plainClient(t, context);
  for (const action of ['create_session', 'list_sessions', 'close_session']) assert.ok(descriptor.inputSchema.properties.action.enum.includes(action));
  assert.equal(descriptor.inputSchema.properties.sessionId.type, 'string');
  const openedA = await call({ action: 'open', url: page.url + 'sessions/a' });
  assert.equal(openedA.isError, false, textOf(openedA));
  const a = tabOf(openedA);
  const initial = dataOf(await call({ action: 'list_sessions' })).sessions;
  const defaultId = initial.find(session => session.isDefault).sessionId;
  const write = async (tabId, marker) => {
    const result = await call({ action: 'evaluate', tabId, world: 'page', expression: `(async()=>{
      document.cookie='fixtureAccount=${marker}; Path=/';localStorage.setItem('identity','${marker}');
      window.fixtureIdentity='${marker}';document.querySelector('#identity').textContent='${marker}';
      console.log('SESSION_EVENT ${marker}');await fetch('/session-api?${marker}');return '${marker}';})()` });
    assert.equal(result.isError, false, textOf(result));
  };
  const read = async tabId => {
    const result = await call({ action: 'evaluate', tabId, expression: '({cookie:document.cookie,local:localStorage.getItem("identity")})' });
    assert.equal(result.isError, false, textOf(result));
    return valueOf(result);
  };
  await write(a, 'A');
  const created = dataOf(await call({ action: 'create_session', name: 'Reference B' }));
  assert.equal(created.temporary, true);
  assert.equal(created.isolated, true);
  const openedB = await call({ action: 'open', sessionId: created.sessionId, url: page.url + 'sessions/b' });
  assert.equal(openedB.isError, false, textOf(openedB));
  assert.match(textOf(openedB), new RegExp(`session=${created.sessionId} name="Reference B"`));
  const b = tabOf(openedB);
  assert.deepEqual(await read(b), { cookie: '', local: null });
  await write(b, 'B');
  assert.deepEqual(await read(a), { cookie: 'fixtureAccount=A', local: 'A' });
  const sibling = await call({ action: 'open', sessionId: created.sessionId, url: page.url + 'sessions/b2' });
  const b2 = tabOf(sibling);
  assert.deepEqual(await read(b2), { cookie: 'fixtureAccount=B', local: 'B' });
  for (const [tabId, sessionId, marker] of [[a, defaultId, 'A'], [b, created.sessionId, 'B']]) {
    const observed = await call({ action: 'observe', tabId });
    assert.ok(has(observed, marker), textOf(observed));
    const console = dataOf(await call({ action: 'console', tabId, filter: 'SESSION_EVENT' }));
    assert.deepEqual(console.rows.map(row => row.msg), [`SESSION_EVENT ${marker}`]);
    assert.equal(console.sessionId, sessionId);
    const network = await until(async () => {
      const result = dataOf(await call({ action: 'network', tabId, filter: '/session-api' }));
      return result.rows?.some(row => row.s === 200) && result;
    }, 'session network recorded');
    assert.equal(network.sessionId, sessionId);
    const body = dataOf(await call({ action: 'network', tabId, id: network.rows[0].id, body: true }));
    assert.deepEqual(JSON.parse(body.body), { account: marker });
    const inspected = dataOf(await call({ action: 'inspect', tabId, target: { selector: '#identity' } }));
    assert.equal(inspected.sessionId, sessionId);
  }
  const listed = dataOf(await call({ action: 'list_tabs' })).tabs;
  assert.deepEqual(listed.map(tab => [tab.tabId, tab.sessionId]), [[a, defaultId], [b, created.sessionId], [b2, created.sessionId]]);
  assert.equal(listed[1].sessionName, 'Reference B');
  assert.ok(listed.every(tab => tab.returnFailure === null), 'MCP tab metadata carries the return diagnostic state');
  const closed = dataOf(await call({ action: 'close_session', sessionId: created.sessionId }));
  assert.equal(closed.cleanupComplete, true, JSON.stringify(closed));
  assert.deepEqual(new Set(closed.closedTabIds), new Set([b, b2]));
  assert.deepEqual(await read(a), { cookie: 'fixtureAccount=A', local: 'A' });
  assert.equal(dataOf(await call({ action: 'close_session', sessionId: defaultId })).code, 'DEFAULT_SESSION');
  assert.equal((await call({ action: 'open', sessionId: created.sessionId, url: page.url })).isError, true);
  const next = dataOf(await call({ action: 'create_session', name: 'Reference B' }));
  assert.notEqual(next.sessionId, created.sessionId);
  const fresh = await call({ action: 'open', sessionId: next.sessionId, url: page.url + 'sessions/fresh' });
  assert.deepEqual(await read(tabOf(fresh)), { cookie: '', local: null });
});

test('a server without a valid authority and data root refuses to start and bridge.exe --hook is rejected', { timeout: 60000 }, async t => {
  const context = await connectionEnvironment(t);
  const base = { ...context.env };
  delete base.WB_AUTHORITY;
  delete base.WB_DATA_DIR;
  const data = path.join(context.directory, 'refused');
  for (const [env, pattern] of [
    [base, /WB_DATA_DIR must be an absolute directory/],
    [{ ...base, MIXDOG_PLUGIN_DATA: data }, /WB_DATA_DIR must be an absolute directory/],
    [{ ...base, WB_AUTHORITY: 'connection' }, /WB_DATA_DIR must be an absolute directory/],
    [{ ...base, WB_DATA_DIR: 'relative-data' }, /WB_DATA_DIR must be an absolute directory/],
    [{ ...base, WB_AUTHORITY: 'hook', WB_DATA_DIR: data }, /WB_AUTHORITY=hook is no longer supported/],
    [{ ...base, WB_AUTHORITY: 'hooks', WB_DATA_DIR: data }, /WB_AUTHORITY must be connection/],
    [{ ...base, WB_DATA_DIR: data, WB_AUTOMATION_MODE: 'admin' }, /WB_AUTOMATION_MODE must be standard or elevated/],
    [{ ...base, WB_DATA_DIR: data, WB_WINDOW_MODE: 'foreground' }, /WB_WINDOW_MODE must be background/],
    [{ ...base, WB_DATA_DIR: data, WB_ENGINE: 'chromium' }, /WB_ENGINE must be camoufox or electron/],
    [{ ...base, WB_DATA_DIR: data, WB_ENGINE: 'camoufox', WB_ANALYSIS: 'true' }, /WB_ANALYSIS must be 0 or 1/],
    [{ ...base, WB_DATA_DIR: data, WB_ENGINE: 'electron', WB_ANALYSIS: 'true' }, /WB_ANALYSIS must be 0 or 1/],
  ]) {
    const child = spawn(executable, ['--mcp'], { env, cwd: os.tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', bytes => { stderr += bytes; });
    child.stdin.end();
    const code = await Promise.race([
      new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }),
      delay(20000).then(() => { child.kill(); return 'timeout'; }),
    ]);
    assert.notEqual(code, 0, stderr);
    assert.notEqual(code, 'timeout', stderr);
    assert.match(stderr, pattern);
  }
  const hookChild = spawn(executable, ['--hook'], { env: context.env, cwd: os.tmpdir(), windowsHide: true, stdio: 'ignore' });
  const hookCode = await new Promise((resolve, reject) => { hookChild.once('error', reject); hookChild.once('close', resolve); });
  assert.equal(hookCode, 64, 'bridge.exe --hook must be rejected with usage exit code 64');
  await assert.rejects(stat(path.join(data, 'connections')), { code: 'ENOENT' }, 'no connection was allocated');
});

test('packaged connection authority: WB_AUTOMATION_MODE=elevated opts into sensitive input with masking while default standard refuses it', { timeout: 90000 }, async t => {
  const page = await fixture(t);

  const stdCtx = await connectionEnvironment(t);
  const std = await plainClient(t, stdCtx);
  const stdStatus = dataOf(await std.call({ action: 'status' }));
  assert.equal(stdStatus.automationMode, 'standard');
  assert.equal(stdStatus.capabilities.automation.sensitiveInputAllowed, false);
  const stdOpen = await std.call({ action: 'open', url: page.url });
  const stdTab = tabOf(stdOpen);
  const stdPw = textOf(stdOpen).match(/(e\d+) textbox(?: "[^"]*")? sensitive(?=\n|$)/m)[1];
  const stdBlocked = await std.call({ action: 'fill', tabId: stdTab, ref: stdPw, text: 'NEW_SECRET' });
  assert.equal(stdBlocked.isError, true, textOf(stdBlocked));
  assert.match(textOf(stdBlocked), /SENSITIVE_INPUT_REFUSED/);

  const elCtx = await connectionEnvironment(t);
  elCtx.env.WB_AUTOMATION_MODE = 'elevated';
  const el = await plainClient(t, elCtx);
  const elStatus = dataOf(await el.call({ action: 'status' }));
  assert.equal(elStatus.automationMode, 'elevated');
  assert.equal(elStatus.capabilities.automation.source, 'env');
  assert.equal(elStatus.capabilities.automation.shieldAutoHandoff, false);
  assert.equal(elStatus.capabilities.automation.sensitiveInputAllowed, true);
  const elOpen = await el.call({ action: 'open', url: page.url });
  const elTab = tabOf(elOpen);
  assert.equal(dataOf(await el.call({ action: 'list_tabs' })).tabs[0].automationMode, 'elevated');
  const elPw = textOf(elOpen).match(/(e\d+) textbox(?: "[^"]*")? sensitive(?=\n|$)/m)[1];
  const elFilled = await el.call({ action: 'fill', tabId: elTab, ref: elPw, text: 'PKG_ELEVATED_PW' });
  assert.equal(elFilled.isError, false, textOf(elFilled));
  assert.doesNotMatch(textOf(elFilled), /PKG_ELEVATED_PW/);
  const elEval = await el.call({ action: 'evaluate', tabId: elTab, expression: '1' });
  assert.equal(elEval.isError, true, textOf(elEval));
  assert.match(textOf(elEval), /SENSITIVE_PRESENT/);
});

test('packaged connection authority: Camoufox persists default profile across clean restarts and isolates concurrent connections as ephemeral-busy', { timeout: 90000 }, async t => {
  const context = await connectionEnvironment(t);
  const page = await fixture(t);

  const first = await raw(t, context);
  let requestId = 0;
  const callFirst = async args => {
    const { result, error } = await first.request(++requestId, 'tools/call', { name: 'browse', arguments: args });
    assert.ok(result, JSON.stringify(error));
    return result;
  };
  assert.equal(dataOf(await callFirst({ action: 'status' })).profilePersistence, 'persistent-pending');
  const open1 = await callFirst({ action: 'open', url: page.url + 'sessions/persist' });
  assert.equal(open1.isError, false, textOf(open1));
  const tab1 = tabOf(open1);
  assert.equal(dataOf(await callFirst({ action: 'status' })).profilePersistence, 'persistent');
  const write1 = await callFirst({
    action: 'evaluate', tabId: tab1, world: 'page',
    expression: 'document.cookie="persistToken=kept-v061; Path=/; Max-Age=3600"; localStorage.setItem("persistKey","kept-v061"); "ok"',
  });
  assert.equal(write1.isError, false, textOf(write1));

  const busy = await plainClient(t, context);
  const openBusy = await busy.call({ action: 'open', url: page.url + 'sessions/busy' });
  assert.equal(openBusy.isError, false, textOf(openBusy));
  assert.equal(dataOf(await busy.call({ action: 'status' })).profilePersistence, 'ephemeral-busy');
  const readBusy = await busy.call({
    action: 'evaluate', tabId: tabOf(openBusy),
    expression: '({ cookie: document.cookie, local: localStorage.getItem("persistKey") })',
  });
  assert.deepEqual(valueOf(readBusy), { cookie: '', local: null });
  await busy.client.close();

  const lockPath = path.join(context.directory, 'profiles', 'camoufox-default.lock');
  assert.ok((await stat(lockPath)).isFile());
  first.child.stdin.end();
  const exited = await bounded(first.exit, 20000, 'Packaged Camoufox shutdown after stdin EOF');
  assert.deepEqual(exited, { code: 0, signal: null });
  await assert.rejects(stat(lockPath), { code: 'ENOENT' });

  const second = await plainClient(t, context);
  const open2 = await second.call({ action: 'open', url: page.url + 'sessions/persist' });
  assert.equal(open2.isError, false, textOf(open2));
  assert.equal(dataOf(await second.call({ action: 'status' })).profilePersistence, 'persistent');
  const read2 = await second.call({
    action: 'evaluate', tabId: tabOf(open2),
    expression: '({ cookie: document.cookie, local: localStorage.getItem("persistKey") })',
  });
  assert.equal(read2.isError, false, textOf(read2));
  assert.deepEqual(valueOf(read2), { cookie: 'persistToken=kept-v061', local: 'kept-v061' });
});

test('packaged connection authority: named persistent profiles run concurrently without ephemeral-busy, preserve logins across close/restart, and honor WB_DATA_DIR user-preferences.json with env ceiling', { timeout: 120000 }, async t => {
  const context = await connectionEnvironment(t);
  const page = await fixture(t);

  await writeFile(path.join(context.directory, 'user-preferences.json'), JSON.stringify({ version: 1, automationMode: 'elevated' }), 'utf8');

  const connA = await plainClient(t, context);
  const stA = dataOf(await connA.call({ action: 'status' }));
  assert.equal(stA.automationMode, 'elevated');
  assert.equal(stA.capabilities.automation.source, 'user-preference');
  assert.equal(stA.capabilities.sessions.namedPersistentProfiles, true);

  const profiles0 = dataOf(await connA.call({ action: 'list_profiles' }));
  assert.equal(profiles0.supported, true);
  assert.deepEqual(profiles0.profiles.map(p => p.profile), ['default', 'work', 'personal']);
  assert.ok(profiles0.profiles.every(p => p.state === 'available'));

  const openDef = await connA.call({ action: 'open', url: page.url + 'sessions/def' });
  assert.equal(openDef.isError, false, textOf(openDef));
  await connA.call({
    action: 'evaluate', tabId: tabOf(openDef), world: 'page',
    expression: 'document.cookie="acct=default-v064; Path=/; Max-Age=3600"; localStorage.setItem("who","default"); "ok"',
  });

  const ctxB = { ...context, env: { ...context.env, WB_AUTOMATION_MODE: 'standard' } };
  const connB = await plainClient(t, ctxB);
  const stB = dataOf(await connB.call({ action: 'status' }));
  assert.equal(stB.automationMode, 'standard', 'explicit WB_AUTOMATION_MODE=standard must override saved elevated user-preferences.json');
  assert.equal(stB.capabilities.automation.source, 'env');
  assert.equal(stB.capabilities.automation.pinned, true);

  const profB = dataOf(await connB.call({ action: 'list_profiles' }));
  assert.equal(profB.profiles.find(p => p.profile === 'default').state, 'in-use-other');
  assert.equal(profB.profiles.find(p => p.profile === 'work').state, 'available');

  const workSes = dataOf(await connB.call({ action: 'create_session', profile: 'work', name: 'Work Account' }));
  assert.equal(workSes.profile, 'work');
  assert.equal(workSes.persistent, true);
  assert.equal(workSes.temporary, false);

  const conflictA = await connA.call({ action: 'create_session', profile: 'work' });
  assert.equal(conflictA.isError, true);
  assert.equal(dataOf(conflictA).code, 'PROFILE_IN_USE');

  const openWork = await connB.call({ action: 'open', sessionId: workSes.sessionId, url: page.url + 'sessions/work' });
  assert.equal(openWork.isError, false, textOf(openWork));
  await connB.call({
    action: 'evaluate', tabId: tabOf(openWork), world: 'page',
    expression: 'document.cookie="acct=work-v064; Path=/; Max-Age=3600"; localStorage.setItem("who","work"); "ok"',
  });

  const closedWork = dataOf(await connB.call({ action: 'close_session', sessionId: workSes.sessionId }));
  assert.equal(closedWork.cleanupComplete, true);
  assert.equal(closedWork.storagePreserved, true);
  await until(async () => {
    try { await stat(path.join(context.directory, 'profiles', 'camoufox-work.lock')); return false; }
    catch (err) { return err?.code === 'ENOENT'; }
  }, 'camoufox-work.lock released on close_session');

  const workA = dataOf(await connA.call({ action: 'create_session', profile: 'work' }));
  assert.equal(workA.persistent, true);
  const openWorkA = await connA.call({ action: 'open', sessionId: workA.sessionId, url: page.url + 'sessions/work' });
  assert.equal(openWorkA.isError, false, textOf(openWorkA));
  const readWorkA = await connA.call({
    action: 'evaluate', tabId: tabOf(openWorkA),
    expression: '({ cookie: document.cookie, local: localStorage.getItem("who") })',
  });
  assert.deepEqual(valueOf(readWorkA), { cookie: 'acct=work-v064', local: 'work' });

  const readDefA = await connA.call({
    action: 'evaluate', tabId: tabOf(openDef),
    expression: '({ cookie: document.cookie, local: localStorage.getItem("who") })',
  });
  assert.deepEqual(valueOf(readDefA), { cookie: 'acct=default-v064', local: 'default' });
});

test('packaged connection authority: Electron (WB_ENGINE=electron) starts lazily, rejects _lease on status, serves cold status/list_profiles, wakes on first call, and confirms cold revoke', { timeout: 120000 }, async t => {
  const baseContext = await connectionEnvironment(t);
  const elContext = { ...baseContext, env: { ...baseContext.env, WB_ENGINE: 'electron', WB_WINDOW_MODE: 'background' } };
  const page = await fixture(t);

  const artifactLower = artifact.toLowerCase();
  const countCompanions = async () => {
    const procs = await processes('electron.exe');
    return procs.filter(p => typeof p.CommandLine === 'string'
      && p.CommandLine.includes('companion.cjs')
      && (p.cwd === artifact || p.CommandLine.toLowerCase().includes(artifactLower))).length;
  };
  const baselineCompanions = await countCompanions();
  const hasConnectionDir = async channel => {
    try { await stat(path.join(elContext.directory, 'connections', channel)); return true; }
    catch (err) { if (err?.code === 'ENOENT') return false; throw err; }
  };

  const cold = await plainClient(t, elContext);
  assert.match(cold.descriptor.description, /^Hardware-capable independent browser \(Electron/);
  assert.match(cold.descriptor.description, /VIA\/QMK/);
  const elInstructions = cold.client.getInstructions();
  assert.ok(elInstructions && elInstructions.length <= 4096 && !elInstructions.includes('_channel'));
  assert.match(elInstructions, /WebHID/);

  const coldStatus = dataOf(await cold.call({ action: 'status' }));
  assert.equal(coldStatus.state, 'connected');
  assert.equal(coldStatus.companionState, 'not-started');
  assert.equal(coldStatus.engine, 'electron');
  assert.deepEqual([coldStatus.windowMode, coldStatus.windowModeSource], ['background', 'env']);
  assert.equal(coldStatus.capabilities.engine, 'electron');
  assert.equal(coldStatus.capabilities.delegation.engine, 'electron');
  assert.equal(coldStatus.capabilities.delegation.configuredEngine, 'camoufox');
  assert.equal(coldStatus.tabCount, 0);

  const coldProfiles = dataOf(await cold.call({ action: 'list_profiles' }));
  assert.equal(coldProfiles.supported, false);
  assert.equal(coldProfiles.engine, 'electron');
  assert.deepEqual(coldProfiles.profiles, []);

  const forgedStatus = await cold.call({ action: 'status', _lease: 'model-supplied' });
  assert.equal(forgedStatus.isError, true);
  assert.equal(dataOf(forgedStatus).code, 'INVALID_ARGUMENT');
  assert.equal(dataOf(forgedStatus).requestedInputDispatched, false);

  assert.equal(await hasConnectionDir(cold.channel), false, 'cold Electron status/list_profiles never creates connection dir');
  assert.equal(await countCompanions(), baselineCompanions, 'cold Electron connection spawns zero companion.cjs GUI processes');

  await cold.client.close();
  assert.equal(await hasConnectionDir(cold.channel), false);
  assert.equal(await countCompanions(), baselineCompanions);

  const warm = await plainClient(t, elContext);
  const preStatus = dataOf(await warm.call({ action: 'status' }));
  assert.equal(preStatus.companionState, 'not-started');
  const [opened, listed] = await Promise.all([
    warm.call({ action: 'open', url: page.url }),
    warm.call({ action: 'list_tabs' }),
  ]);
  assert.equal(opened.isError, false, textOf(opened));
  assert.equal(listed.isError, false, textOf(listed));
  const postStatus = dataOf(await warm.call({ action: 'status' }));
  assert.equal(postStatus.companionState, 'running');
  assert.equal(postStatus.engine, 'electron');
  assert.deepEqual([postStatus.windowMode, postStatus.windowModeSource], ['background', 'env']);
  assert.equal(postStatus.connectionId, preStatus.connectionId, 'cold and warm status keep the exact same connectionId');
  assert.equal(postStatus.tabCount, 1);
  assert.equal(await countCompanions(), baselineCompanions + 1);

  const shown = await warm.call({ action: 'show', tabId: tabOf(opened) });
  assert.equal(shown.isError, false, textOf(shown));
  assert.match(textOf(shown), /taskbar highlighted without taking focus/);
  await warm.client.close();

  const revoking = await plainClient(t, elContext);
  assert.equal(dataOf(await revoking.call({ action: 'status' })).companionState, 'not-started');
  const rev = await revoking.call({ action: 'revoke' });
  assert.equal(rev.isError, false, textOf(rev));
  assert.equal(dataOf(rev).disposition, 'connection-terminated');
  assert.equal(dataOf(rev).processTeardownConfirmed, true);
  const endedStatus = dataOf(await revoking.call({ action: 'status' }));
  assert.equal(endedStatus.state, 'connection-ended');
  assert.equal(endedStatus.companionState, 'ended');
  const afterRevoke = await revoking.call({ action: 'open', url: page.url });
  assert.equal(afterRevoke.isError, true);
});

test('packaged connection authority: Camoufox (default) starts lazily, serves cold status/list_profiles without companion, wakes on first call, and confirms cold revoke', { timeout: 120000 }, async t => {
  const cfxContext = await connectionEnvironment(t);
  const preferences = path.join(cfxContext.directory, 'user-preferences.json');
  await writeFile(preferences, JSON.stringify({ version: 1, windowMode: 'background' }));
  const page = await fixture(t);

  const artifactLower = artifact.toLowerCase();
  const countCompanions = async () => {
    const procs = await processes('electron.exe');
    return procs.filter(p => typeof p.CommandLine === 'string'
      && p.CommandLine.includes('companion-camoufox.cjs')
      && (p.cwd === artifact || p.CommandLine.toLowerCase().includes(artifactLower))).length;
  };
  const baselineCompanions = await countCompanions();
  const hasConnectionDir = async channel => {
    try { await stat(path.join(cfxContext.directory, 'connections', channel)); return true; }
    catch (err) { if (err?.code === 'ENOENT') return false; throw err; }
  };

  const cold = await plainClient(t, cfxContext);
  const coldStatus = dataOf(await cold.call({ action: 'status' }));
  assert.equal(coldStatus.state, 'connected');
  assert.equal(coldStatus.companionState, 'not-started');
  assert.equal(coldStatus.engine, 'camoufox');
  assert.deepEqual([coldStatus.windowMode, coldStatus.windowModeSource], ['background', 'user-preference']);
  assert.equal(coldStatus.profilePersistence, 'persistent-pending');
  assert.equal(coldStatus.capabilities.engine, 'camoufox');
  assert.equal(coldStatus.capabilities.sessions.namedPersistentProfiles, true);
  assert.equal(coldStatus.tabCount, 0);

  const coldProfiles = dataOf(await cold.call({ action: 'list_profiles' }));
  assert.equal(coldProfiles.supported, true);
  assert.equal(coldProfiles.engine, 'camoufox');
  assert.deepEqual(coldProfiles.profiles.map(p => p.profile), ['default', 'work', 'personal']);
  assert.ok(coldProfiles.profiles.every(p => p.state === 'available'));

  const forgedStatus = await cold.call({ action: 'status', _lease: 'model-supplied' });
  assert.equal(forgedStatus.isError, true);
  assert.equal(dataOf(forgedStatus).code, 'INVALID_ARGUMENT');

  assert.equal(await hasConnectionDir(cold.channel), false, 'cold Camoufox status/list_profiles never creates connection dir');
  assert.equal(await countCompanions(), baselineCompanions, 'cold Camoufox connection spawns zero companion-camoufox.cjs processes');

  await cold.client.close();
  assert.equal(await hasConnectionDir(cold.channel), false);
  assert.equal(await countCompanions(), baselineCompanions);

  const warm = await plainClient(t, cfxContext);
  const preStatus = dataOf(await warm.call({ action: 'status' }));
  assert.equal(preStatus.companionState, 'not-started');
  await writeFile(preferences, JSON.stringify({ version: 1 }));
  const [opened, listed] = await Promise.all([
    warm.call({ action: 'open', url: page.url }),
    warm.call({ action: 'list_tabs' }),
  ]);
  assert.equal(opened.isError, false, textOf(opened));
  assert.equal(listed.isError, false, textOf(listed));
  const postStatus = dataOf(await warm.call({ action: 'status' }));
  assert.equal(postStatus.companionState, 'running');
  assert.equal(postStatus.engine, 'camoufox');
  assert.deepEqual([postStatus.windowMode, postStatus.windowModeSource], ['background', 'user-preference']);
  assert.equal(postStatus.connectionId, preStatus.connectionId, 'cold and warm Camoufox status keep the exact same connectionId');
  assert.equal(postStatus.tabCount, 1);
  assert.equal(await countCompanions(), baselineCompanions + 1);
  await warm.client.close();

  const revoking = await plainClient(t, cfxContext);
  assert.equal(dataOf(await revoking.call({ action: 'status' })).companionState, 'not-started');
  const rev = await revoking.call({ action: 'revoke' });
  assert.equal(rev.isError, false, textOf(rev));
  assert.equal(dataOf(rev).disposition, 'connection-terminated');
  assert.equal(dataOf(rev).processTeardownConfirmed, true);
  const endedStatus = dataOf(await revoking.call({ action: 'status' }));
  assert.equal(endedStatus.state, 'connection-ended');
  assert.equal(endedStatus.companionState, 'ended');
  assert.deepEqual([endedStatus.windowMode, endedStatus.windowModeSource], ['background', 'default']);
});

test('packaged bridge.exe --setup-camoufox shows usage and fails closed on a mismatched local archive', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'browser-package-한글-'));
  t.after(() => writeFile(path.join(dir, 'setup-check.log'), 'done').catch(() => {}));
  const runBridge = args => new Promise((resolve, reject) => {
    execFile(executable, args, { cwd: dir, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
    });
  });

  const help = await runBridge(['--setup-camoufox', '--help']);
  assert.equal(help.code, 0, help.stderr);
  assert.ok(help.stdout.includes(path.basename(executable) + ' --setup-camoufox'));

  const badZip = path.join(dir, 'fake-camoufox.zip');
  const destDir = path.join(dir, 'dest-cfx');
  await writeFile(badZip, 'not-a-real-camoufox-archive');
  const bad = await runBridge(['--setup-camoufox', '--zip', badZip, '--dest', destDir]);
  assert.notEqual(bad.code, 0, 'mismatched local zip must fail closed');
  assert.match(bad.stderr, /size mismatch|SHA-256 mismatch/);
  await assert.rejects(stat(destDir), { code: 'ENOENT' });
});

test('packaged Camoufox MCP connection stays alive when Camoufox is missing, reports setup command in cold status, and refuses open with CAMOUFOX_NOT_INSTALLED', { timeout: 30000 }, async t => {
  const context = await connectionEnvironment(t);
  const emptyLocal = await mkdtemp(path.join(os.tmpdir(), 'browser-package-한글-'));
  context.env[process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_DATA_HOME'] = emptyLocal;
  delete context.env.WB_CAMOUFOX_PATH;
  context.env.WB_ENGINE = 'camoufox';

  const client = await plainClient(t, context);
  const coldStatus = await client.status();
  assert.equal(coldStatus.state, 'connected');
  assert.equal(coldStatus.companionState, 'not-started');
  assert.equal(coldStatus.engine, 'camoufox');
  assert.equal(coldStatus.camoufox.installed, false);
  assert.equal(coldStatus.camoufox.expectedVersion, '158.0.1-beta.41');
  assert.ok(coldStatus.camoufox.setupCommand.endsWith(path.basename(executable) + '" --setup-camoufox'));

  const opened = await client.call({ action: 'open', url: 'https://example.com/' });
  assert.equal(opened.isError, true);
  assert.match(textOf(opened), /^not-executed open\b/);
  assert.match(textOf(opened), /CAMOUFOX_NOT_INSTALLED/);
  assert.match(textOf(opened), /--setup-camoufox/);

  const listed = await client.call({ action: 'list_tabs' });
  assert.equal(listed.isError, true);
  const err = dataOf(listed);
  assert.equal(err.code, 'CAMOUFOX_NOT_INSTALLED');
  assert.match(err.reason, /--setup-camoufox/);
});
