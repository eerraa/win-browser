import { BrowserHostError, fail } from '../../shared/contract.mjs';
import { bounded } from '../../shared/async.mjs';
import { inspectEntity, inspectResponse } from './inspection-entity.mjs';
import { DEVTOOLS_LIMITS as L } from './limits.mjs';

const flights = new WeakMap();
export function invalidateInspection(page) {
  const controller = flights.get(page);
  if (controller) {
    controller.abort(new BrowserHostError('PRESENTATION_CHANGED', 'Control changed during traffic inspection'));
    flights.delete(page);
  }
}

function socketBody(entry, side, codec) {
  const latest = entry.inspectionFrames?.[side === 'request' ? 'out' : 'in'];
  if (!latest) return { status: 'unavailable' };
  const body = codec && latest.text !== undefined ? inspectEntity({ text: latest.text, codec }) : latest;
  return { ...body, scope: 'latest-retained-frame', dropped: entry.ws.dropped };
}

function containsVisible(text, term) {
  return String(text).toLowerCase().split(/\[redacted\]|…\(\+\d+\)/).some(part => part.includes(term.toLowerCase()));
}

function matchesHeader(headers, term) {
  return headers?.rows.some(({ name, value }) => containsVisible(name + ': ' + value, term));
}

function bodyText(body) {
  return body.text ?? (body.value !== undefined ? JSON.stringify(body.value) : undefined);
}

function display(body, view) {
  if (view !== 'hex') return body;
  if (body.status !== 'complete' || body.text === undefined) return { status: body.status === 'complete' ? 'hex-unavailable' : body.status };
  const { text, ...rest } = body;
  return { ...rest, hex: Buffer.from(text, 'utf8').toString('hex') };
}

const stableHeaders = value => value.rows.map(({ name, value, jwt }) => [name.toLowerCase(), value, jwt])
  .sort(([a], [b]) => a.localeCompare(b));

export async function inspectTraffic(page, args, caller, signal, own) {
  let controller = flights.get(page);
  if (!controller) { controller = new AbortController(); flights.set(page, controller); }
  const active = AbortSignal.any([controller.signal, caller.signal, ...(signal ? [signal] : [])]);
  const generation = page.presentation.generation;
  const check = () => {
    own();
    page.presentation.assertObservable();
    if (page.paused) fail('AUTOMATION_PAUSED', 'Automation is paused on this tab');
    if (!page.connected || page.closed || generation !== page.presentation.generation) fail('PRESENTATION_CHANGED', 'Tab changed during traffic inspection');
    active.throwIfAborted();
  };
  check();
  const recorder = page.devtools, options = args.inspection, side = options.side ?? 'response';
  const listing = options.op === 'search' ? recorder.inspectionPage(options.before) : null;
  const ids = listing?.ids ?? (options.otherId ? [args.id, options.otherId] : [args.id]);
  const tokens = ids.map(id => recorder.inspectionToken(id));
  const targets = tokens.map(token => recorder.inspectionTarget(token));
  const records = [];
  for (const [index, token] of tokens.entries()) {
    check();
    const target = targets[index];
    if (!target || recorder.inspectionTarget(token) !== target) {
      records.push({ id: token.id, body: { status: 'unavailable' } });
      continue;
    }
    const headers = side === 'request' ? target.inspectionRequestHeaders : target.inspectionResponseHeaders;
    let body;
    if (options.op === 'search' && !options.body) body = { status: 'not-requested' };
    else if (target.ws) body = socketBody(target, side, options.codec);
    else if (side === 'request') {
      body = target.inspectionBody ?? { status: 'unavailable' };
      if (options.codec && body.status === 'complete' && body.text !== undefined) {
        body = inspectEntity({ text: body.text, codec: options.codec });
      }
    } else {
      try { body = await bounded(inspectResponse(page.driver, target, options.codec, active), L.commandMs, 'Inspection body', active); }
      catch { body = { status: 'unavailable' }; }
      check();
    }
    records.push({ id: token.id, headers, headerCoverage: headers ? 'browser-projection' : 'unavailable', body });
  }
  check();
  for (const [index, token] of tokens.entries()) {
    if (targets[index] && recorder.inspectionTarget(token) !== targets[index]) records[index] = { id: token.id, body: { status: 'unavailable' } };
  }
  if (listing) {
    const matches = records.filter(record => (!options.header || matchesHeader(record.headers, options.header))
      && (!options.body || (bodyText(record.body) !== undefined && containsVisible(bodyText(record.body), options.body))));
    return { side, scope: 'searched-projection', matches: matches.map(record => record.id), examined: records.length,
      unsearched: records.filter(record => (options.header && (!record.headers || record.headers.clipped || record.headers.omitted)) || (options.body && record.body.status !== 'complete')).length,
      nextBefore: listing.nextBefore, dropped: listing.dropped, withheld: listing.withheld };
  }
  let verdict, bodyDifference;
  if (options.op === 'compare') {
    const [left, right] = records;
    const both = [left, right].every(record => ['complete', 'no-body'].includes(record.body.status));
    if (both && left.body.text !== undefined && right.body.text !== undefined && left.body.text !== right.body.text) {
      const a = Buffer.from(left.body.text), b = Buffer.from(right.body.text);
      let firstByte = 0;
      while (firstByte < Math.min(a.length, b.length) && a[firstByte] === b[firstByte]) firstByte++;
      bodyDifference = { firstByte, leftBytes: a.length, rightBytes: b.length, encoding: 'projected-utf8' };
    }
    const different = (left.headers && right.headers && JSON.stringify(stableHeaders(left.headers)) !== JSON.stringify(stableHeaders(right.headers)))
      || (both && bodyText(left.body) !== bodyText(right.body));
    verdict = different ? 'visible-different' : both && left.headers && right.headers
      && ![left, right].some(record => record.headers.omitted || record.headers.clipped)
      ? 'visible-equal' : 'indeterminate';
  }
  return { side, verdict, bodyDifference, ...(verdict ? { identity: 'unknown' } : {}), scope: 'visible-projection', records: records.map(record => ({ ...record, body: display(record.body, options.view) })) };
}
