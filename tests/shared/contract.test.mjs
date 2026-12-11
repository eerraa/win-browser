import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { analysisHelp, assertAnalysisEngine, isInvestigation, isReportRead, validateAnalysisArgs } from '../../src/shared/analysis/contract.mjs';
import { analysisTool } from '../../src/mcp/tool.mjs';
import { validateArgs, pageURL, addressURL, matchesTarget } from '../../src/shared/contract.mjs';

test('analysis discovery and arguments preserve both baseline browse descriptors', async () => {
  const { browserTool, connectionInstructions } = await import('../../src/mcp/tool.mjs');
  const baseline = {
    camoufox: 'ca9930e128d9662af500085e787a692edd944782ca787ebf98b7cf6c2400a11d',
    electron: '3ef165e3277500ec1a497d2306a08f0e123b8921f0f7d25c91f4adc6a32afa16',
  };
  for (const [engine, digest] of Object.entries(baseline)) {
    for (const enabled of [false, true]) {
      assert.equal(createHash('sha256').update(JSON.stringify(browserTool({ engine }))).digest('hex'), digest);
      const instructions = connectionInstructions(engine, enabled);
      assert.ok(instructions.length <= 4096, `${engine}: ${instructions.length}`);
      assert.equal(instructions.includes('analyze help'), enabled);
    }
  }
  const descriptor = analysisTool();
  assert.equal(descriptor.name, 'analyze');
  assert.ok(descriptor.description.length < 600 && descriptor.description.includes('help'));
  assert.deepEqual(descriptor.inputSchema.properties.action.enum, ['help', 'status', 'report', 'snapshot', 'list', 'get', 'compare', 'source',
    'case', 'attach', 'correlate', 'reproduce']);
  assert.ok(JSON.stringify(descriptor.inputSchema).length < 6000);
  assert.deepEqual(analysisHelp().split('\n').map(line => line.split(' ')[0]), descriptor.inputSchema.properties.action.enum);
  const electron = analysisTool('electron');
  assert.ok(Buffer.byteLength(JSON.stringify(electron.inputSchema)) < 1000);
  assert.deepEqual(analysisHelp('electron').split('\n').map(line => line.split(' ')[0]), electron.inputSchema.properties.action.enum);
  assert.deepEqual(electron.inputSchema.properties.action.enum, ['help', 'status', 'report', 'get']);
  assert.deepEqual(Object.keys(electron.inputSchema.properties).sort(),
    ['action', 'bodies', 'cursor', 'format', 'id', 'limit', 'op', 'reportId', 'section', 'tabId']);
  const report = { action: 'report', op: 'export', tabId: 't1' };
  assert.deepEqual(validateAnalysisArgs(report), { ...report, bodies: false });
  assert.deepEqual(validateAnalysisArgs({ ...report, bodies: true }), { ...report, bodies: true });
  for (const args of [null, [], { action: 'help', tabId: 't1' }, { action: 'status', bodies: false },
    { action: 'report', tabId: 't1' }, { ...report, op: 'read' }, { ...report, bodies: 1 },
    { ...report, path: 'C:/output' }, { ...report, _lease: '' }]) {
    assert.throws(() => validateAnalysisArgs(args), { code: 'INVALID_ARGUMENT' });
  }
});

test('analysis errors name missing fields using the advertised engine branches', () => {
  for (const [args, engine, message] of [
    [{ action: 'list', snapshotId: 'secret-marker' }, 'camoufox', 'Missing required field kind (network, console, websocket).'],
    [{ action: 'get', snapshotId: 's1', evidenceId: 'secret-marker' }, 'camoufox', 'Missing required field id. Pass the evidence ID as id.'],
    [{ action: 'get', id: 'ev1' }, 'camoufox', 'Supply one of reportId or snapshotId or caseId.'],
    [{ action: 'get', id: 'ev1' }, 'electron', 'Missing required field reportId.'],
    [{ action: 'report', tabId: 't1' }, 'camoufox', 'Missing required field op (export).'],
    [{ action: 'compare', before: { snapshotId: 's1', id: 'ev1' }, after: { snapshotId: 's2' } }, 'camoufox', 'Missing required field after.id.'],
    [{ action: 'list', kind: 'network', snapshotId: 's1', extra: 'secret-marker' }, 'camoufox', 'Invalid arguments for the analysis action. See analyze help.'],
  ]) {
    assert.throws(() => validateAnalysisArgs(args, engine), { code: 'INVALID_ARGUMENT', message, requestedInputDispatched: false });
  }
});

test('Camoufox investigation selectors stay strict and the Electron refusal is typed', () => {
  const snapshot = { action: 'snapshot', tabId: 't1', sources: true };
  const list = { action: 'list', kind: 'network', snapshotId: 's1', filter: { method: 'post', status: '4XX' } };
  const report = { action: 'report', op: 'export', snapshotId: 's1', evidenceIds: ['ev1'] };
  assert.deepEqual(validateAnalysisArgs(snapshot), { ...snapshot, bodies: false });
  const selected = { action: 'snapshot', tabId: 't1', networkId: 'n17' };
  assert.deepEqual(validateAnalysisArgs(selected), { ...selected, bodies: false, sources: false });
  assert.throws(() => validateAnalysisArgs({ ...selected, networkId: 'n0' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => validateAnalysisArgs({ ...selected, sources: true }), { code: 'INVALID_ARGUMENT' });
  const { networkId: _, ...batch } = selected;
  assert.deepEqual(validateAnalysisArgs({ ...batch, networkIds: ['n17', 'n18'] }).networkIds, ['n17', 'n18']);
  assert.throws(() => validateAnalysisArgs({ ...batch, networkIds: ['n17', 'n17'] }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => validateAnalysisArgs({ ...selected, networkIds: ['n18'] }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(validateAnalysisArgs(list).filter, { path: undefined, method: 'POST', status: '4xx', type: undefined,
    correlation: undefined, errorCode: undefined });
  assert.deepEqual(validateAnalysisArgs(report), { ...report, bodies: false });
  assert.throws(() => assertAnalysisEngine('electron', report), {
    code: 'UNSUPPORTED_ON_ENGINE', engine: 'electron', suggestedEngine: 'camoufox', requestedInputDispatched: false,
  });
  for (const args of [{ ...snapshot, snapshotId: 's1' }, { ...list, limit: 101 }, { ...list, kind: 'console' },
    { ...report, tabId: 't1' }, { ...report, evidenceIds: [] }, { ...report, evidenceIds: ['ev1', 'ev1'] },
    { action: 'compare', before: { id: 'ev1', snapshotId: 's1', tabId: 't1' }, after: { id: 'ev2', snapshotId: 's2' } },
    { action: 'source', stackFrame: 'sf1', snapshotId: 's1', contextLines: 6 },
    { action: 'source', stackFrame: 'sf1', snapshotId: 's1', path: 'C:/operator.map' }]) {
    assert.throws(() => validateAnalysisArgs(args), { code: 'INVALID_ARGUMENT' });
  }
});

test('incident case arguments are strict and report reads stay engine independent', () => {
  const caseId = 'case_' + '0'.repeat(8) + '-0000-4000-8000-' + '0'.repeat(12);
  const reportId = 'rpt_' + '0'.repeat(8) + '-0000-4000-8000-' + '0'.repeat(12);
  const finding = { kind: 'observation', claim: 'The failing request returned 503', evidence: ['ev1'] };
  const valid = [
    { action: 'case', op: 'open', title: 'Login failure' }, { action: 'case', op: 'view', caseId },
    { action: 'attach', caseId, snapshotId: 's1', label: 'normal' },
    { action: 'attach', caseId, view: { tabId: 't1', snap: 's4', text: 'error' } },
    { action: 'attach', caseId, report: { requestId: 'abc', at: '2026-12-07T14:05:00+09:00', atPrecision: 'minute' } },
    { action: 'attach', caseId, operatorLog: 'login-incident' }, { action: 'attach', caseId, scenario: 'signup-503' },
    { action: 'correlate', caseId }, { action: 'reproduce', caseId },
    { action: 'compare', caseId, scope: 'snapshots', before: { snapshotId: 's1' }, after: { snapshotId: 's2' } },
    { action: 'snapshot', tabId: 't1', caseId, run: { variant: 'fault', attempt: 2, procedure: 'click submit' } },
    { action: 'case', op: 'mark', caseId, id: 'n1', text: 'watch' },
    { action: 'case', op: 'unmark', caseId, id: 'n1' },
    { action: 'report', op: 'publish', caseId, findings: [finding] },
    { action: 'report', op: 'verify', reportId }, { action: 'get', reportId, id: 'ev1' },
    { action: 'list', kind: 'network', snapshotId: 's1', filter: { correlation: 'ABC', errorCode: 'E1' } },
  ];
  for (const args of valid) assert.doesNotThrow(() => validateAnalysisArgs(args), JSON.stringify(args));
  for (const args of [
    { action: 'snapshot', tabId: 't1', run: { variant: 'fault', attempt: 1 } },
    { action: 'attach', caseId, operatorLog: 'x', scenario: 'y' }, { action: 'attach', caseId, report: {} },
    { action: 'attach', caseId, operatorLog: '../secrets' }, { action: 'attach', caseId, report: { at: '14:05' } },
    { action: 'report', op: 'publish', caseId, findings: [] },
    { action: 'report', op: 'publish', caseId, findings: [{ ...finding, kind: 'guess' }] },
    { action: 'report', op: 'verify', reportId: 'C:/reports/x' }, { action: 'case', op: 'open' },
    { action: 'compare', scope: 'snapshots', before: { snapshotId: 's1' }, after: { snapshotId: 's2' } },
  ]) assert.throws(() => validateAnalysisArgs(args), { code: 'INVALID_ARGUMENT' }, JSON.stringify(args));
  assert.equal(isReportRead({ action: 'report', op: 'open', reportId }), true);
  assert.equal(isInvestigation({ action: 'get', reportId, id: 'x' }), false);
  assert.doesNotThrow(() => assertAnalysisEngine('electron', { action: 'report', op: 'verify', reportId }));
  assert.throws(() => assertAnalysisEngine('electron', { action: 'case', op: 'open', title: 'x' }), { code: 'UNSUPPORTED_ON_ENGINE' });
});

test('strict action shapes exclude model authority and tool approval/resume aliases', () => {
  for (const action of ['approve', 'resume', 'stop', 'new_tab', '__proto__']) {
    assert.throws(() => validateArgs({ action }), /Unknown browser action/);
  }
  for (const field of ['caller', 'callId', 'userGesture']) {
    assert.throws(() => validateArgs({ action: 'open', url: 'https://example.invalid', [field]: 'forged' }), /Unexpected argument/);
  }
  assert.throws(() => validateArgs({ action: 'click', tabId: 'tab', ref: 'e1', target: { name: 'x' } }), /exactly one/);
  assert.throws(() => validateArgs({ action: 'fill', tabId: 'tab', point: { x: 0, y: 0, snapshotId: 's' }, text: 'x' }), /Unexpected/);
  assert.throws(() => validateArgs({ action: 'permissions', tabId: 'tab', decision: 'approve' }), /Unexpected/);
  assert.throws(() => validateArgs({ action: 'handle_dialog', tabId: 'tab', accept: 'yes' }), /boolean/);
  assert.throws(() => validateArgs({ action: 'respond', tabId: 'tab', requestRef: 'r', response: { approved: true } }), /Invalid native response/);
  assert.throws(() => validateArgs({ action: 'respond', tabId: 'tab', requestRef: 'r', response: { optionRef: 'o', cancel: true } }), /Invalid native response/);
});

test('every public action has a bounded explicit accepted argument shape', () => {
  const target = { role: 'button', name: 'Continue', exact: true, frame: 'e3' };
  const actions = [
    { action: 'status' }, { action: 'recover', connectionId: '412a95d0-422c-4566-9368-e63cbaefee82' },
    { action: 'open', url: 'http://127.0.0.1:9000' },
    { action: 'open', url: 'http://127.0.0.1:9000', screenshot: true, snapshot: 'none' },
    { action: 'open', url: 'http://127.0.0.1:9000', sessionId: 'ctx2' },
    { action: 'create_session' }, { action: 'create_session', name: 'Reference account' },
    { action: 'create_session', profile: 'work' }, { action: 'create_session', profile: 'work_2', name: 'Work Account' },
    { action: 'list_sessions' }, { action: 'close_session', sessionId: 'ctx2' }, { action: 'list_profiles' },
    { action: 'navigate', tabId: 't1', url: 'https://example.invalid', snapshot: 'full' },
    ...['observe', 'close_tab', 'hide', 'show', 'downloads', 'handoff', 'permissions', 'requests'].map(action => ({ action, tabId: 't1' })),
    { action: 'observe', tabId: 't1', mode: 'full', depth: 3, screenshot: true },
    { action: 'observe', tabId: 't1', mode: 'text' }, { action: 'observe', tabId: 't1', find: 'Sign in' },
    { action: 'observe', tabId: 't1', scope: 'e12', depth: 0 },
    { action: 'observe', tabId: 't1', wait: { text: 'Saved', timeoutMs: 10000 } },
    { action: 'observe', tabId: 't1', wait: { gone: 'Loading' } }, { action: 'observe', tabId: 't1', wait: { url: '/done' } },
    { action: 'list_tabs' }, { action: 'revoke' },
    { action: 'click', tabId: 't1', target },
    { action: 'click', tabId: 't1', point: { x: 10, y: 10, snapshotId: 's4' }, screenshot: true },
    { action: 'click', tabId: 't1', ref: 'e7', snapshot: 'diff' },
    { action: 'fill', tabId: 't1', ref: 'e1', text: '' },
    { action: 'type', tabId: 't1', target: { selector: '#field' }, text: 'a' },
    { action: 'press', tabId: 't1', ref: 'e1', key: 'Enter' },
    { action: 'select', tabId: 't1', ref: 'e1', values: ['one'] },
    { action: 'scroll', tabId: 't1', ref: 'e1', deltaX: 0, deltaY: 200 },
    { action: 'scroll', tabId: 't1', deltaY: 500 },
    { action: 'scroll', tabId: 't1', deltaX: -120 },
    { action: 'scroll', tabId: 't1', deltaX: 50, deltaY: 300 },
    { action: 'read', tabId: 't1' }, { action: 'read', tabId: 't1', ref: 'e1' },
    { action: 'evaluate', tabId: 't1', expression: 'document.title', frame: 'e3' },
    { action: 'upload', tabId: 'tab', target: { selector: 'input[type=file]' }, files: ['C:\\fixture.txt'] },
    { action: 'handle_dialog', tabId: 'tab', accept: false, promptText: '' },
    { action: 'respond', tabId: 'tab', requestRef: 'r', response: { optionRef: 'o', text: 'fixture' } },
    { action: 'respond', tabId: 'tab', requestRef: 'r', response: { files: ['C:\\fixture.txt'] } },
    { action: 'respond', tabId: 'tab', requestRef: 'r', response: { cancel: true } },
    { action: 'evaluate', tabId: 'tab', expression: 'window.app', world: 'page' },
    { action: 'console', tabId: 'tab' }, { action: 'console', tabId: 'tab', since: 4, filter: 'level:error boom', limit: 100 },
    { action: 'console', tabId: 'tab', expression: 'window.app.state', frame: 'e3', limit: 65536 },
    { action: 'network', tabId: 'tab', since: 0, filter: 'is:failed', limit: 5 },
    { action: 'network', tabId: 'tab', id: 'n1' }, { action: 'network', tabId: 'tab', id: 'n1', body: true, limit: 20000 },
    { action: 'inspect', tabId: 'tab', ref: 'e1' }, { action: 'inspect', tabId: 'tab', ref: 'e1', values: ['color', '--accent'] },
    { action: 'inspect', tabId: 'tab', target: { selector: '#hidden', frame: 'e3' } },
    { action: 'performance', tabId: 'tab' },
    { action: 'run', script: 'return 1;' }, { action: 'run', tabId: 't1', script: 'await page.find("x");', timeoutMs: 100000 },
  ];
  for (const args of actions) assert.equal(validateArgs(args), args);
  for (const args of [
    { action: 'recover' }, { action: 'recover', connectionId: 't1' },
    { action: 'status', connectionId: '412a95d0-422c-4566-9368-e63cbaefee82' },
    { action: 'open', url: 'https://example.invalid', sessionId: 'caller-authority' },
    { action: 'open', url: 'https://example.invalid', sessionId: 'ctx0' },
    { action: 'create_session', sessionId: 'ctx2' }, { action: 'create_session', name: '   ' },
    { action: 'create_session', name: 'x'.repeat(81) }, { action: 'create_session', name: 'x\nforged' },
    { action: 'create_session', name: 'x\u202e' }, { action: 'create_session', name: 2 },
    { action: 'create_session', profile: '' }, { action: 'create_session', profile: 'Work' },
    { action: 'create_session', profile: '../escape' }, { action: 'create_session', profile: '-leading' },
    { action: 'create_session', profile: 'a'.repeat(41) }, { action: 'create_session', profile: 42 },
    { action: 'open', url: 'https://example.invalid', profile: 'work' },
    { action: 'list_profiles', tabId: 't1' },
    { action: 'close_session' }, { action: 'close_session', sessionId: 2 },
    { action: 'list_sessions', tabId: 't1' }, { action: 'observe', tabId: 't1', sessionId: 'ctx2' },
    { action: 'click', tabId: 't', ref: 'r' }, { action: 'click', tabId: 't', ref: 'e0' },
    { action: 'click', tabId: 't', target: { name: 'x', frameId: 'frame' } }, { action: 'click', tabId: 't', target: { name: 'x', frame: 'f' } },
    { action: 'evaluate', tabId: 't', expression: 'x', frameId: 'e3' }, { action: 'evaluate', tabId: 't', expression: 'x', frame: 'frame' },
    { action: 'click', tabId: 't', ref: 'e1', screenshot: 'yes' }, { action: 'click', tabId: 't', ref: 'e1', snapshot: 'all' },
    { action: 'read', tabId: 't', screenshot: true }, { action: 'observe', tabId: 't', snapshot: 'diff' },
    { action: 'observe', tabId: 't', mode: 'html' }, { action: 'observe', tabId: 't', depth: 21 }, { action: 'observe', tabId: 't', find: '' },
    { action: 'observe', tabId: 't', scope: 'body' }, { action: 'observe', tabId: 't', find: 'x', scope: 'e1' },
    { action: 'observe', tabId: 't', mode: 'text', find: 'x' },
    { action: 'observe', tabId: 't', wait: {} }, { action: 'observe', tabId: 't', wait: { text: 'a', gone: 'b' } },
    { action: 'observe', tabId: 't', wait: { text: 'a', timeoutMs: 10001 } }, { action: 'observe', tabId: 't', wait: { selector: '#x' } },
    { action: 'evaluate', tabId: 't', expression: 'x', world: 'main' },
    { action: 'console', tabId: 't', frame: 'e1' }, { action: 'console', tabId: 't', expression: 'x', since: 1 },
    { action: 'console', tabId: 't', limit: 101 }, { action: 'console', tabId: 't', since: -1 },
    { action: 'network', tabId: 't', body: true }, { action: 'network', tabId: 't', id: 'n1', filter: 'x' },
    { action: 'network', tabId: 't', id: 'n1', limit: 5 }, { action: 'network', tabId: 't', id: 'n1', body: true, limit: 70000 },
    { action: 'network', tabId: 't', expression: 'x' }, { action: 'performance', tabId: 't', limit: 5 },
    { action: 'inspect', tabId: 't' }, { action: 'inspect', tabId: 't', target: { name: 'x' } },
    { action: 'inspect', tabId: 't', target: { selector: '#x', role: 'button' } },
    { action: 'inspect', tabId: 't', ref: 'e1', target: { selector: '#x' } },
    { action: 'inspect', tabId: 't', ref: 'e1', values: ['color;x'] }, { action: 'inspect', tabId: 't', ref: 'e1', values: [] },
    { action: 'observe', tabId: 't', find: '   ' }, { action: 'observe', tabId: 't', find: '/(a+)+$/' }, { action: 'observe', tabId: 't', find: '/x/i' },
    { action: 'run', script: '' }, { action: 'run', script: '  ' }, { action: 'run', script: 'x'.repeat(100001) },
    { action: 'run', script: '1', timeoutMs: 999 }, { action: 'run', script: '1', timeoutMs: 100001 }, { action: 'run', script: '1', tabId: '' },
    { action: 'run', script: '1', url: 'http://x.test/' },
    { action: 'scroll', tabId: 't' },
    { action: 'scroll', tabId: 't', ref: 'e1' },
    { action: 'scroll', tabId: 't', ref: 'e1', target: { name: 'x' }, deltaY: 100 },
  ]) assert.throws(() => validateArgs(args), error => error.code === 'INVALID_ARGUMENT', JSON.stringify(args));
  assert.throws(() => validateArgs({ action: 'scroll', tabId: 't', ref: 'e1', deltaX: 0, deltaY: Infinity }), /Bounded/);
  assert.throws(() => validateArgs({ action: 'press', tabId: 't', ref: 'e1', key: 'Control+A' }), /Unsupported key/);
});

test('unsafe schemes, credential URLs and non-finite coordinates fail closed', () => {
  for (const url of ['javascript:alert(1)', 'file:///C:/private', 'data:text/html,x', 'https://u:p@example.invalid']) {
    assert.throws(() => pageURL(url), /HTTP/);
  }
  assert.equal(pageURL('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/');
  assert.throws(() => validateArgs({ action: 'click', tabId: 't', point: { x: NaN, y: 0, snapshotId: 's' } }), /finite/);
  assert.throws(() => validateArgs({ action: 'click', tabId: 't', point: { x: 0, y: 0 } }), /snapshotId/);
});

test('address bar text navigates only to credential-free HTTP(S); bare hosts default to HTTPS except loopback', () => {
  for (const [typed, url] of [
    ['example.com', 'https://example.com/'], ['  example.com/path?q=1  ', 'https://example.com/path?q=1'],
    ['http://example.com', 'http://example.com/'], ['HTTPS://Example.com/A', 'https://example.com/A'],
    ['localhost:5173/app', 'http://localhost:5173/app'], ['127.0.0.1:8080', 'http://127.0.0.1:8080/'],
    ['[::1]:3000', 'http://[::1]:3000/'], ['localhost.example.com', 'https://localhost.example.com/'],
  ]) assert.equal(addressURL(typed), url, typed);
  for (const typed of ['', '   ', 'two words', 'javascript:alert(1)', 'file:///C:/private', 'ftp://example.com',
    'data:text/html,x', 'https://u:p@example.com', 'u:p@example.com', null, 42]) assert.equal(addressURL(typed), null, String(typed));
});

test('semantic filtering is explicit, frame-scoped, and does not resolve ambiguity by ranking', () => {
  const entries = [{ role: 'button', name: 'Save changes', frameId: 'one' }, { role: 'button', name: 'Save changes', frameId: 'two' }];
  assert.equal(entries.filter(e => matchesTarget(e, { name: 'save' })).length, 2);
  assert.deepEqual(entries.filter(e => matchesTarget(e, { role: 'button', name: 'Save changes', exact: true, frameId: 'two' })), [entries[1]]);
  assert.equal(entries.filter(e => matchesTarget(e, { name: 'save changes', exact: true })).length, 0);
});

test('the MCP tool schema is static without _channel or _lease and instructions name no connection', async () => {
  const { browserTool, connectionInstructions, CONNECTION_INSTRUCTIONS } = await import('../../src/mcp/tool.mjs');
  const camoufoxTool = browserTool();
  const electronTool = browserTool({ engine: 'electron' });
  assert.deepEqual(camoufoxTool.inputSchema.required, ['action']);
  assert.equal(camoufoxTool.inputSchema.additionalProperties, false);
  assert.equal(Object.hasOwn(camoufoxTool.inputSchema.properties, '_channel'), false);
  assert.equal(Object.hasOwn(camoufoxTool.inputSchema.properties, '_lease'), false);
  const { action, connectionId, ...camoufoxProperties } = camoufoxTool.inputSchema.properties;
  assert.ok(action.enum.includes('recover'));
  assert.equal(connectionId.type, 'string');
  assert.deepEqual(electronTool.inputSchema, { ...camoufoxTool.inputSchema,
    properties: { ...camoufoxProperties, action: { ...action, enum: action.enum.filter(name => name !== 'recover') } },
  });
  assert.equal(electronTool.name, 'browse');
  assert.match(camoufoxTool.description, /^Primary independent browser \(Camoufox/);
  assert.match(camoufoxTool.description, /win-browser-hid/);
  assert.match(electronTool.description, /^Hardware-capable independent browser \(Electron/);
  assert.match(electronTool.description, /WebHID.*WebUSB.*VIA\/QMK/);
  assert.match(electronTool.description, /win-browser\)/);
  for (const engine of ['camoufox', 'electron']) {
    const instructions = connectionInstructions(engine);
    assert.ok(instructions.length <= 4096, `${engine}: ${instructions.length} characters`);
    assert.doesNotMatch(instructions, /_channel/);
    assert.match(instructions, engine === 'camoufox' ? /status\.recovery\.available/ : /restarted or reconnected server/);
    assert.match(instructions, /never send _lease/);
    assert.match(instructions, /never choose by list order/);
    assert.match(instructions, /never switch registrations/i);
  }
  assert.equal(CONNECTION_INSTRUCTIONS, connectionInstructions('camoufox'));
  assert.match(connectionInstructions('camoufox'), /runtimeState:"dormant"/);
  assert.match(connectionInstructions('camoufox'), /Disconnect \(연결 종료\)/);
  assert.match(connectionInstructions('electron'), /VIA\/QMK/);
  assert.match(connectionInstructions('electron'), /showInactive\(\)/);
});

test('text results carry the status line and isError follows the disposition; JSON actions stay JSON', async () => {
  const { toolResult, errorResult } = await import('../../src/mcp/tool.mjs');
  const page = toolResult({ action: 'click', disposition: 'executed', tabId: 't1', ref: 'e7', snapshotId: 's3', text: 'diff s2→s3 +0 ~1 -0\n~ e7 button "Saved"' }, 'click');
  assert.deepEqual(page, { isError: false, content: [{ type: 'text', text: 'executed click e7 tab=t1 snap=s3\ndiff s2→s3 +0 ~1 -0\n~ e7 button "Saved"' }] });
  assert.equal(toolResult({ action: 'click', disposition: 'executed', tabId: 't1', observed: false, cause: 'ROOT_UNAVAILABLE', replaySafe: false }, 'click').isError, false);
  assert.equal(toolResult({ action: 'evaluate', disposition: 'executed', tabId: 't1', code: 'PAGE_SCRIPT_ERROR' }, 'evaluate').isError, true);
  assert.equal(toolResult({ action: 'click', disposition: 'uncertain', tabId: 't1', replaySafe: false }, 'click').isError, true);
  const image = toolResult({ action: 'observe', disposition: 'observed', tabId: 't1', screenshot: { mimeType: 'image/png', data: 'AAAA' } }, 'observe');
  assert.deepEqual(image.content[1], { type: 'image', mimeType: 'image/png', data: 'AAAA' });
  for (const action of ['status', 'list_tabs', 'create_session', 'list_sessions', 'close_session', 'list_profiles', 'requests', 'permissions', 'console', 'network', 'inspect', 'performance']) {
    const result = toolResult({ tabId: 't1', rows: [] }, action);
    assert.deepEqual(JSON.parse(result.content[0].text), { tabId: 't1', rows: [] }, action);
    assert.equal(result.isError, false);
  }
  const stale = Object.assign(new Error('e4 link "Help" was removed; observe again'), {
    code: 'STALE_REF', requestedInputDispatched: false, preparation: 'none', tabId: 't1',
  });
  assert.deepEqual(errorResult(stale, { action: 'click', tabId: 't1', ref: 'e4' }), { isError: true, content: [{ type: 'text',
    text: 'not-executed click e4 tab=t1 code=STALE_REF dispatched=false\nreason e4 link "Help" was removed; observe again\n'
      + 'note Observe this same tab for current element and iframe refs; handoff/return invalidates earlier refs. Never replay an executed or uncertain input.' }] });
  const staleFrame = JSON.parse(errorResult({ code: 'STALE_REF', message: 'Old iframe' }, { action: 'inspect', tabId: 't1' }).content[0].text);
  assert.match(staleFrame.recovery, /same tab.*iframe refs/);
  assert.match(staleFrame.recovery, /Never replay/);
  for (const action of ['console', 'network']) {
    const result = JSON.parse(toolResult({ tabId: 't1', withheld: 2, next: 5 }, action).content[0].text);
    assert.equal(result.withheld, 2);
    assert.match(result.withheldReason, /privacy.*cumulative.*returning control does not restore/);
    assert.equal(JSON.parse(toolResult({ tabId: 't1', next: 5 }, action).content[0].text).withheldReason, undefined);
  }
  const read = JSON.parse(errorResult(Object.assign(new Error('refused'), { code: 'SIDE_EFFECT' }), { action: 'console', tabId: 't1' }).content[0].text);
  assert.deepEqual([read.disposition, read.code], ['failed-or-unknown', 'SIDE_EFFECT']);
  assert.match(errorResult(Object.assign(new Error('paused'), { code: 'PRIVATE_HANDOFF' }), { action: 'observe', tabId: 't1' }).content[0].text,
    /^failed observe tab=t1 code=PRIVATE_HANDOFF\nreason paused$/);
});
