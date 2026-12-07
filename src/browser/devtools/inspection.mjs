import { BrowserHostError, fail } from '../../shared/contract.mjs';
import { bounded } from '../../shared/async.mjs';
import { inspectEntity, inspectResponse, responseEntity } from './inspection-entity.mjs';
import { DEVTOOLS_LIMITS as L } from './limits.mjs';

import { compareSources, entitySource, originalView, sourceOf } from './inspection-source.mjs';

const flights = new WeakMap();
const captures = new WeakMap();
const pending = new WeakMap();

function flight(page) {
  let controller = flights.get(page);
  if (!controller) { controller = new AbortController(); flights.set(page, controller); }
  return controller;
}

export async function captureInspectionResponse(page, entry) {
  if (!page.connected || page.closed || page.paused || page.presentation.mode !== 'automation' || !page.driver) return;
  const count = pending.get(page) ?? 0;
  if (count >= 4) return;
  pending.set(page, count + 1);
  try {
    const recorder = page.devtools, token = recorder.inspectionToken(entry.id);
    if (recorder.inspectionTarget(token) !== entry) return;
    const signal = AbortSignal.any([flight(page).signal, AbortSignal.timeout(L.commandMs)]);
    const entity = await bounded(responseEntity(page.driver, entry, L.resourceBuffer, signal), L.commandMs, 'Inspection capture', signal);
    if (signal.aborted || page.closed || !page.connected || page.paused || page.presentation.mode !== 'automation'
      || recorder.inspectionTarget(token) !== entry) return;
    const projection = entity.status ? entity : inspectEntity(entity);
    const source = entitySource(entity, L.resourceBuffer, projection);
    if (source) captures.set(entry, { token, source });
  } catch {
    return;
  } finally {
    pending.set(page, pending.get(page) - 1);
  }
}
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
  const active = AbortSignal.any([flight(page).signal, caller.signal, ...(signal ? [signal] : [])]);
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
  const wantsOriginal = options.view === 'source' || options.view === 'source-hex';
  const listing = options.op === 'search' ? recorder.inspectionPage(options.before) : null;
  const ids = listing?.ids ?? (options.otherId ? [args.id, options.otherId] : [args.id]);
  const tokens = ids.map(id => recorder.inspectionToken(id));
  const targets = tokens.map(token => recorder.inspectionTarget(token));
  const records = [], sources = [];
  for (const [index, token] of tokens.entries()) {
    check();
    const target = targets[index];
    if (!target || recorder.inspectionTarget(token) !== target) {
      records.push({ id: token.id, body: { status: 'unavailable' } });
      continue;
    }
    const headers = side === 'request' ? target.inspectionRequestHeaders : target.inspectionResponseHeaders;
    let body, source;
    if (options.op === 'search' && !options.body) body = { status: 'not-requested' };
    else if (target.ws) {
      body = socketBody(target, side, options.codec);
      source = sourceOf(target.inspectionFrames?.[side === 'request' ? 'out' : 'in']);
    }
    else if (side === 'request') {
      body = target.inspectionBody ?? { status: 'unavailable' };
      source = sourceOf(body);
      if (options.codec && body.status === 'complete' && body.text !== undefined) {
        body = inspectEntity({ text: body.text, codec: options.codec });
      }
    } else {
      const captured = captures.get(target);
      if (captured && captured.token.rev === token.rev && captured.token.investigationRevision === token.investigationRevision
        && captured.token.sharedRevision === token.sharedRevision) source = captured.source;
      if (source && wantsOriginal && options.op === 'read') body = { status: 'captured' };
      else {
        try { body = await bounded(inspectResponse(page.driver, target, options.codec, active, options.op === 'compare' || wantsOriginal),
          L.commandMs, 'Inspection body', active); }
        catch { body = { status: 'unavailable' }; }
        check();
        source ??= sourceOf(body);
      }
    }
    sources[index] = source;
    records.push({ id: token.id, headers, headerCoverage: headers ? 'browser-projection' : 'unavailable', body });
  }
  check();
  for (const [index, token] of tokens.entries()) {
    if (targets[index] && recorder.inspectionTarget(token) !== targets[index]) {
      records[index] = { id: token.id, body: { status: 'unavailable' } };
      sources[index] = undefined;
    }
  }
  if (listing) {
    const matches = records.filter(record => (!options.header || matchesHeader(record.headers, options.header))
      && (!options.body || (bodyText(record.body) !== undefined && containsVisible(bodyText(record.body), options.body))));
    return { side, scope: 'searched-projection', matches: matches.map(record => record.id), examined: records.length,
      unsearched: records.filter(record => (options.header && (!record.headers || record.headers.clipped || record.headers.omitted)) || (options.body && record.body.status !== 'complete')).length,
      nextBefore: listing.nextBefore, dropped: listing.dropped, withheld: listing.withheld };
  }
  let visibleVerdict, source, bodyDifference;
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
    source = compareSources({ headers: left.headers, bodySource: sources[0] }, { headers: right.headers, bodySource: sources[1] });
    visibleVerdict = different ? 'visible-different' : both && left.headers && right.headers
      && ![left, right].some(record => record.headers.omitted || record.headers.clipped)
      ? 'visible-equal' : 'indeterminate';
  }
  return { side, bodyDifference, ...(source ? { verdict: source.verdict, source, visibleVerdict, wireIdentity: 'unknown' } : {}),
    scope: source ? 'engine-headers-and-body' : 'visible-projection', records: records.map((record, index) => ({ ...record,
      body: wantsOriginal ? originalView(sources[index], options.view === 'source-hex', record.body.status) : display(record.body, options.view) })) };
}
