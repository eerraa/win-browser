export const COMPARE_ALGORITHM = 'wb-compare/1';

const measured = value => Number.isFinite(value) && value >= 0;
const pathOf = url => {
  try { return new URL(url).pathname; }
  catch { return ''; }
};
const unavailable = { status: 'unavailable' };

export function redirectPath(row, rows, budget = 6000) {
  const hop = ({ id, url, status }) => ({ id, path: pathOf(url), status: status ?? null });
  const hops = [hop(row)];
  const seen = new Set([row.id]);
  let available = budget - Buffer.byteLength(JSON.stringify(hops));
  let partial = false;
  for (const field of ['redirectFrom', 'redirectTo']) {
    let current = row;
    while (current[field]) {
      const next = rows.get(current[field]);
      if (!next || seen.has(next.id)) { partial = true; break; }
      const projected = hop(next);
      available -= Buffer.byteLength(JSON.stringify(projected)) + 1;
      if (available < 0) { partial = true; break; }
      if (field === 'redirectFrom') hops.unshift(projected);
      else hops.push(projected);
      seen.add(next.id);
      current = next;
    }
    partial ||= Boolean(current[field + 'Omitted']);
  }
  return { hops, partial };
}

export function compareShapes(a = unavailable, b = unavailable) {
  if (a.status !== 'available' || b.status !== 'available') return { status: 'unavailable', before: a.status, after: b.status };
  const left = new Map(a.entries.map(node => [node.path, node]));
  const right = new Map(b.entries.map(node => [node.path, node]));
  const describe = ({ type, length }) => ({ type, length });
  const changes = [];
  for (const [path, node] of left) {
    const next = right.get(path);
    if (!next && !b.truncated) changes.push({ path, before: describe(node), after: null });
    else if (next && (node.type !== next.type || node.length !== next.length)) {
      changes.push({ path, before: describe(node), after: describe(next) });
    }
  }
  if (!a.truncated) for (const [path, node] of right) if (!left.has(path)) {
    changes.push({ path, before: null, after: describe(node) });
  }
  return { status: 'available', changes, truncated: a.truncated || b.truncated };
}

export function recordCompareInput(record, records) {
  return {
    status: record.status ?? null, elapsed: record.elapsed, timings: record.timings ?? {},
    redirects: redirectPath(record, records),
    requestShape: record.requestShape ?? unavailable, responseShape: record.responseShape ?? unavailable,
    errorCodes: [...new Set((record.errorSignals?.codes ?? []).map(code => String(code.value)))].sort(),
  };
}

export function compareRecords(before, after) {
  const a = { ...before.timings, elapsedMs: before.elapsed };
  const b = { ...after.timings, elapsedMs: after.elapsed };
  const timings = {};
  for (const name of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    if (measured(a[name]) && measured(b[name])) timings[name] = { before: a[name], after: b[name], delta: b[name] - a[name] };
  }
  const chain = path => JSON.stringify(path.hops.map(hop => [hop.path, hop.status]));
  const status = { before: before.status ?? null, after: after.status ?? null };
  const codes = { before: before.errorCodes ?? [], after: after.errorCodes ?? [] };
  return {
    status: { ...status, changed: status.before === null || status.after === null ? null : status.before !== status.after },
    timings,
    redirects: { before: before.redirects, after: after.redirects,
      changed: before.redirects.partial || after.redirects.partial ? null : chain(before.redirects) !== chain(after.redirects) },
    requestShape: compareShapes(before.requestShape, after.requestShape),
    responseShape: compareShapes(before.responseShape, after.responseShape),
    errorCodes: { ...codes, changed: JSON.stringify(codes.before) !== JSON.stringify(codes.after) },
  };
}

const ID_SEGMENT = /^(?:[0-9]+|[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export const normalizePath = pathname => String(pathname ?? '').split('/')
  .map(segment => ID_SEGMENT.test(segment) ? '{id}' : segment).join('/');

const statusClass = row => row.state === 'fail' ? 'failed' : Number.isInteger(row.status) ? Math.floor(row.status / 100) + 'xx' : 'unknown';
const failing = row => row.state === 'fail' || (Number.isInteger(row.status) && row.status >= 400);
const normalizeMessage = text => String(text ?? '').replace(/[0-9a-f]{8,}|[0-9]+/gi, '#').slice(0, 200);

export function snapshotIndex(network, console) {
  return {
    requests: network.map(row => ({ id: row.id, signature: `${row.method} ${normalizePath(pathOf(row.url))} ${row.resource ?? ''}`,
      statusClass: statusClass(row), failing: failing(row) })),
    console: console.filter(row => row.level === 'error' || row.level === 'warn').map(row => {
      const frame = row.frames?.[0];
      const position = frame?.mapping?.status === 'resolved' && frame.mapping.original
        ? `${frame.mapping.original.source}:${frame.mapping.original.line}`
        : frame?.generated ? `${pathOf(frame.generated.url)}:${frame.generated.line}` : '';
      return { id: row.id, signature: `${row.level} ${normalizeMessage(row.message)} ${position}` };
    }),
  };
}

const LIST_CAP = 50;
const group = rows => {
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.signature)) map.set(row.signature, []);
    map.get(row.signature).push(row);
  }
  return map;
};
const capped = (items, state) => {
  if (items.length > LIST_CAP) state.partial = true;
  return items.slice(0, LIST_CAP);
};

export function compareSnapshots(before, after) {
  const state = { partial: false };
  const a = group(before.requests), b = group(after.requests);
  const signatures = [...new Set([...a.keys(), ...b.keys()])].sort();
  const ids = rows => rows.map(row => row.id);
  const classes = rows => [...new Set(rows.map(row => row.statusClass))].sort();
  const requests = {
    onlyBefore: capped(signatures.filter(key => a.has(key) && !b.has(key)).map(key => ({ signature: key, ids: ids(a.get(key)) })), state),
    onlyAfter: capped(signatures.filter(key => b.has(key) && !a.has(key)).map(key => ({ signature: key, ids: ids(b.get(key)) })), state),
    statusChanged: capped(signatures.filter(key => a.has(key) && b.has(key)
      && JSON.stringify(classes(a.get(key))) !== JSON.stringify(classes(b.get(key))))
      .map(key => ({ signature: key, before: classes(a.get(key)), after: classes(b.get(key)), ids: ids(b.get(key)) })), state),
    failedAfter: capped(signatures.filter(key => b.get(key)?.some(row => row.failing) && !a.get(key)?.some(row => row.failing))
      .map(key => ({ signature: key, ids: ids(b.get(key).filter(row => row.failing)) })), state),
  };
  const c = group(before.console), d = group(after.console);
  const messages = [...new Set([...c.keys(), ...d.keys()])].sort();
  const console = {
    onlyBefore: capped(messages.filter(key => c.has(key) && !d.has(key)).map(key => ({ signature: key, ids: ids(c.get(key)) })), state),
    onlyAfter: capped(messages.filter(key => d.has(key) && !c.has(key)).map(key => ({ signature: key, ids: ids(d.get(key)) })), state),
  };
  return { requests, console, partial: state.partial };
}
