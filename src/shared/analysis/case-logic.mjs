export const CORRELATE_ALGORITHM_V1 = 'wb-correlate/1';
export const CORRELATE_ALGORITHM = 'wb-correlate/2';
export const REPRODUCE_ALGORITHM = 'wb-reproduce/1';
export const PRECISION_MS = Object.freeze({ second: 1000, minute: 60000, hour: 3600000 });

const ID_HEADERS = new Set(['x-request-id', 'x-correlation-id', 'request-id', 'x-amzn-requestid', 'x-amz-request-id',
  'x-amz-cf-id', 'x-amzn-trace-id', 'x-ms-request-id', 'x-cloud-trace-context', 'traceparent', 'b3', 'x-b3-traceid',
  'x-trace-id', 'cf-ray']);

export function identifiersOf(text) {
  const value = String(text ?? '').trim();
  if (!value || value.length > 256) return [];
  const out = new Set([value.toLowerCase()]);
  const trace = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/i.exec(value);
  if (trace) out.add(trace[1].toLowerCase());
  const root = /(?:^|;)Root=([0-9a-z-]{1,64})/i.exec(value);
  if (root) out.add(root[1].toLowerCase());
  return [...out];
}

export function recordIdentifiers(correlation) {
  const out = new Set();
  for (const side of ['request', 'response']) {
    for (const [name, value] of Object.entries(correlation?.[side] ?? {})) {
      if (typeof value?.identifier === 'string') {
        for (const item of identifiersOf(value.identifier)) out.add(item);
        continue;
      }
      if (!ID_HEADERS.has(name) || typeof value !== 'string') continue;
      const primary = name === 'b3' ? value.split('-')[0] : name === 'x-cloud-trace-context' ? value.split('/')[0] : value;
      for (const item of identifiersOf(primary)) out.add(item);
    }
  }
  return [...out].sort();
}

const listStatus = list => list.length === 1 ? 'candidate' : 'ambiguous';

export function correlate({ anchor, skewMs = 2000, windows = [], coverage = [], browser = [], logs = [], logsSupplied = false, views = [] },
  algorithm = CORRELATE_ALGORITHM) {
  const wanted = new Set(anchor.identifiers ?? []);
  const hit = item => item.identifiers.some(value => wanted.has(value));
  const browserMatches = browser.filter(hit);
  const logMatches = logs.filter(hit);
  let time = anchor.time ?? null;
  if (!time && logMatches.length) time = { from: logMatches[0].time, to: logMatches[0].time };
  const range = time && { from: time.from - skewMs, to: time.to + skewMs };
  const within = value => Boolean(range) && Number.isFinite(value) && value >= range.from && value <= range.to;
  const described = Boolean(anchor.method || anchor.path);
  const same = item => (!anchor.method || item.method === anchor.method) && (!anchor.path || item.path === anchor.path)
    && (!anchor.status || item.status === anchor.status);
  const browserCandidates = browserMatches.length || !described ? [] : browser.filter(item => within(item.time) && same(item)).slice(0, 20);
  const logCandidates = logMatches.length || !described ? [] : logs.filter(item => within(item.time) && same(item)).slice(0, 20);
  let placement = 'unknown', window = null;
  if (range) {
    const overlapping = windows.filter(item => range.to >= item.start && range.from <= (item.end ?? Infinity));
    const containing = overlapping.find(item => range.from >= item.start && range.to <= (item.end ?? Infinity));
    placement = containing ? 'inside-window' : overlapping.length ? 'ambiguous' : 'outside-window';
    window = (containing ?? overlapping[0])?.id ?? null;
  }
  const since = coverage.map(item => item.recordedSince).filter(Number.isFinite);
  const recordedSince = since.length ? Math.min(...since) : null;
  const selectionLimited = algorithm === CORRELATE_ALGORITHM && coverage.some(item => item.selection === 'selected-http')
    && !coverage.some(item => !item.selection && (!range || (Number.isFinite(item.recordedSince)
      && item.recordedSince <= range.from && Date.parse(item.capturedAt) >= range.to)));
  const idsOf = list => list.map(item => item.id);
  let browserNetwork;
  if (browserMatches.length) browserNetwork = { status: 'matched', basis: 'request-id', evidence: idsOf(browserMatches) };
  else if (placement === 'inside-window') browserNetwork = { status: 'missing', code: 'withheld:human-control', evidence: [window] };
  else if (range && recordedSince !== null && range.to < recordedSince) {
    browserNetwork = { status: 'missing', code: 'browser:before-recording-range', evidence: [] };
  } else if (browserCandidates.length) {
    browserNetwork = { status: listStatus(browserCandidates), basis: 'method-path-time', evidence: idsOf(browserCandidates) };
  } else if (placement === 'ambiguous') browserNetwork = { status: 'missing', code: 'withheld:human-control-possible', evidence: [window] };
  else browserNetwork = { status: 'missing', code: selectionLimited ? 'browser:selection-limited' : 'browser:no-match', evidence: [] };
  const bodies = browserMatches.map(item => item.body);
  const responseBody = browserMatches.length
    ? bodies.includes('available') ? { status: 'found', evidence: idsOf(browserMatches.filter(item => item.body === 'available')) }
      : { status: 'missing', code: 'body:' + (bodies[0] ?? 'unavailable'), evidence: idsOf(browserMatches) }
    : { status: 'missing', code: browserNetwork.code ?? 'browser:no-match', evidence: [] };
  const serverLog = !logsSupplied ? { status: 'not-supplied', evidence: [] }
    : logMatches.length ? { status: 'matched', basis: 'request-id', evidence: idsOf(logMatches) }
      : logCandidates.length ? { status: listStatus(logCandidates), basis: 'method-path-time', evidence: idsOf(logCandidates) }
        : { status: 'missing', code: 'server:no-match', evidence: [] };
  return {
    anchor: anchor.id, time: range ? { from: range.from, to: range.to, skewMs } : null, placement, window,
    ledger: {
      browserNetwork, responseBody,
      browserView: views.length ? { status: 'found', evidence: [...views] } : { status: 'not-supplied', evidence: [] },
      serverLog,
      serverCause: { status: 'not-observable-by-browser', evidence: serverLog.status === 'matched' ? idsOf(logMatches) : [] },
    },
  };
}

const statusMatches = (expected, actual) => expected === undefined
  || (typeof expected === 'number' ? actual === expected : Number.isInteger(actual) && String(actual)[0] === String(expected)[0]);

function conditionMatches(condition, value) {
  if (!condition || typeof value !== 'string') return false;
  if (condition.equals !== undefined) return value === condition.equals;
  if (condition.prefix !== undefined) return value.startsWith(condition.prefix);
  if (condition.suffix !== undefined) return value.endsWith(condition.suffix);
  return false;
}

function differences(expect = {}, target, consoleRows) {
  const out = [];
  if (!statusMatches(expect.status, target.status)) out.push({ field: 'status', expected: expect.status, actual: target.status ?? null });
  if (expect.errorCode !== undefined && !target.errorCodes.includes(String(expect.errorCode))) {
    out.push({ field: 'errorCode', expected: String(expect.errorCode), actual: target.errorCodes });
  }
  for (const node of expect.responseShape ?? []) {
    if (!target.responseShape.some(entry => entry.path === node.path && (!node.type || entry.type === node.type))) {
      out.push({ field: 'responseShape', expected: node, actual: null });
    }
  }
  const wanted = expect.console;
  if (wanted && !consoleRows.some(row => (!wanted.level || row.level === wanted.level)
    && (!wanted.text || row.message.toLowerCase().includes(wanted.text.toLowerCase())))) {
    out.push({ field: 'console', expected: wanted, actual: null });
  }
  return out;
}

function sameProcedure(list) {
  const digests = list.map(item => item.procedureDigest);
  if (!digests.length || digests.some(digest => !digest)) return null;
  return digests.every(digest => digest === digests[0]);
}

export function reproduce({ scenario, runs }) {
  const trigger = scenario.trigger;
  const attempts = runs.map(run => {
    const origin = scenario.origins?.[run.variant];
    const matching = run.targets.filter(target => (!origin || target.origin === origin)
      && target.method === trigger.request.method && target.path === trigger.request.path);
    const base = { run: run.id, variant: run.variant, attempt: run.attempt, snapshotId: run.snapshotId,
      procedureDigest: run.procedureDigest ?? null };
    if (matching.length !== 1) {
      return { ...base, outcome: matching.length ? 'ambiguous-request' : 'missing-request', request: null,
        trigger: { status: run.variant === 'baseline' ? 'not-applicable' : 'unconfirmed', basis: [] }, differences: [], logs: [], builds: [] };
    }
    const target = matching[0];
    const logs = run.logs.filter(line => line.identifiers.some(value => target.identifiers.includes(value)));
    const basis = [];
    if (conditionMatches(trigger.condition, target.requestValue)) basis.push('request-json');
    if (logs.some(line => line.trigger === true && (line.scenario === scenario.id
      || (trigger.serverLogRule !== undefined && line.rule === trigger.serverLogRule)))) basis.push('server-log');
    const found = differences(scenario.expect?.[run.variant], target, run.console);
    const attempt = { ...base, request: target.id, status: target.status ?? null, errorCodes: target.errorCodes,
      logs: logs.map(line => line.id), builds: [...new Set(logs.map(line => line.build).filter(Boolean))].sort(),
      trigger: { status: run.variant === 'baseline' ? 'not-applicable' : basis.length ? 'confirmed' : 'unconfirmed', basis },
      outcome: found.length ? 'unexpected' : 'expected', differences: found };
    if (run.variant === 'fixed') attempt.matchesFault = differences(scenario.expect?.fault, target, run.console).length === 0;
    return attempt;
  });
  const of = variant => attempts.filter(item => item.variant === variant);
  const required = variant => scenario.attempts?.[variant] ?? (variant === 'fault' ? 3 : 1);
  const confirmed = variant => of(variant).filter(item => item.trigger.status === 'confirmed');
  const baselineVerdict = () => {
    if (required('baseline') === 0) return 'not-required';
    if (of('baseline').length < required('baseline')) return 'inconclusive';
    return of('baseline').every(item => item.outcome === 'expected') ? 'expected' : 'unexpected';
  };
  const faultVerdict = () => {
    const list = confirmed('fault');
    const ok = list.filter(item => item.outcome === 'expected').length;
    if (list.length < required('fault')) return ok && ok < list.length ? 'partially-reproduced' : 'inconclusive';
    return ok === list.length ? 'reproduced' : ok ? 'partially-reproduced' : 'not-reproduced';
  };
  const fixedVerdict = () => {
    const list = confirmed('fixed');
    if (list.some(item => item.matchesFault)) return 'not-recovered';
    if (list.length < required('fixed')) return 'inconclusive';
    return list.every(item => item.outcome === 'expected') ? 'recovered' : 'inconclusive';
  };
  const variants = {
    baseline: { required: required('baseline'), verdict: baselineVerdict(), sameProcedure: sameProcedure(of('baseline')) },
    fault: { required: required('fault'), verdict: faultVerdict(), sameProcedure: sameProcedure(of('fault')) },
    fixed: { required: required('fixed'), verdict: fixedVerdict(), sameProcedure: sameProcedure(of('fixed')) },
  };
  const baselineOk = ['expected', 'not-required'].includes(variants.baseline.verdict);
  let overall = variants.fault.verdict;
  if (overall === 'reproduced') {
    overall = variants.fixed.verdict === 'recovered' && baselineOk ? 'reproduced-and-recovered'
      : variants.fixed.verdict === 'not-recovered' ? 'reproduced-not-recovered' : 'reproduced';
  }
  return { scenario: scenario.id, attempts, variants, overall,
    builds: Object.fromEntries(['baseline', 'fault', 'fixed'].map(variant =>
      [variant, [...new Set(of(variant).flatMap(item => item.builds))].sort()])) };
}
