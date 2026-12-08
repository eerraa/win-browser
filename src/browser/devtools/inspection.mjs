import { BrowserHostError, fail } from '../../shared/contract.mjs';
import { bounded } from '../../shared/async.mjs';
import { containsVisible } from '../common/redact.mjs';
import { streamedEntity } from './cdp-body-streams.mjs';
import { inspectEntity, inspectResponse, inspectResponseEntity, responseEntity } from './inspection-entity.mjs';
import { DEVTOOLS_LIMITS as L } from './limits.mjs';
import { inspectSocketMessage } from './socket-frames.mjs';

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
    const projection = entity.status ? entity : inspectResponseEntity(entry, entity);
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

function matchesHeader(headers, term) {
  return headers?.rows.some(({ name, value }) => containsVisible(name + ': ' + value, term));
}

function bodyText(body) {
  return body.text ?? (body.value !== undefined ? JSON.stringify(body.value) : undefined);
}

function display(body, view) {
  if (view === 'summary') {
    const { status, representation, codec, masked } = body;
    return { status, representation, codec, masked };
  }
  if (view !== 'hex') return body;
  if (body.status !== 'complete' || body.text === undefined) return { status: body.status === 'complete' ? 'hex-unavailable' : body.status };
  const { text, ...rest } = body;
  return { ...rest, hex: Buffer.from(text, 'utf8').toString('hex') };
}

const stableHeaders = value => value.rows.map(({ name, value, jwt }) => [name.toLowerCase(), value, jwt])
  .sort(([a], [b]) => a.localeCompare(b));

export async function inspectTraffic(page, args, caller, signal, own, readHeaders) {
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
  const view = options.view ?? (options.op === 'compare' && !options.codec ? 'summary' : 'raw');
  const wantsOriginal = options.view === 'source' || options.view === 'source-hex';
  const listing = options.op === 'search' ? recorder.inspectionPage(options.before, args.filter) : null;
  const ids = listing?.ids ?? (options.otherId ? [args.id, options.otherId] : [args.id]);
  const tokens = ids.map(id => recorder.inspectionToken(id));
  const targets = tokens.map(token => recorder.inspectionTarget(token));
  const records = [], sources = [], messages = [];
  for (const [index, token] of tokens.entries()) {
    check();
    const target = targets[index];
    if (!target || recorder.inspectionTarget(token) !== target) {
      records.push({ id: token.id, body: { status: 'unavailable' } });
      continue;
    }
    let headers = side === 'request' ? target.inspectionRequestHeaders : target.inspectionResponseHeaders;
    const actor = readHeaders && (options.op !== 'search' || options.header) && recorder.inspectionHeaderActor(target);
    if (actor) {
      const enriched = await bounded(readHeaders(actor, side, target.s, active), L.commandMs, 'Inspection headers', active).catch(() => undefined);
      check();
      if (recorder.inspectionTarget(token) !== target) {
        records.push({ id: token.id, body: { status: 'unavailable' } });
        continue;
      }
      headers = enriched ?? headers;
    }
    let body, source, stream;
    if (options.op === 'search' && !options.body) body = { status: 'not-requested' };
    else if (target.ws) {
      const inspected = inspectSocketMessage(target.ws, side, options.codec);
      ({ body, source } = inspected);
      messages[index] = inspected.message;
    }
    else if (side === 'request') {
      body = target.inspectionBody ?? { status: 'unavailable' };
      source = sourceOf(body);
      if (options.codec && body.status === 'complete' && body.text !== undefined) {
        body = inspectEntity({ text: body.text, codec: options.codec });
      }
    } else if (target.st === 'done' && !target.exportResponseFailed) {
      const streamed = streamedEntity(target);
      stream = streamed?.source;
      const captured = captures.get(target);
      const wantsText = options.op === 'read' && options.view === 'source';
      if (!wantsText || stream?.original !== undefined) source = stream;
      if (!source && captured && captured.token.rev === token.rev && captured.token.investigationRevision === token.investigationRevision
        && captured.token.sharedRevision === token.sharedRevision) source = captured.source;
      if (source && wantsOriginal && options.op === 'read') body = { status: 'captured' };
      else if (streamed?.body) body = streamed.body;
      else {
        try { body = await bounded(inspectResponse(page.driver, target, options.codec, active, options.op === 'compare' || wantsOriginal),
          L.commandMs, 'Inspection body', active); }
        catch { body = { status: 'unavailable' }; }
        check();
        source ??= sourceOf(body) ?? stream;
      }
    } else body = { status: 'unavailable' };
    sources[index] = source;
    const headerCoverage = headers?.scope === 'browser-exposed' ? 'browser-projection' : headers?.scope ?? 'unavailable';
    const bodyScope = side === 'response' && headers?.status === 304 && target.s === 200 ? 'revalidated-cache-entity' : undefined;
    records.push({ id: token.id, headers, headerCoverage, ...(bodyScope ? { bodyScope } : {}),
      ...(stream && source === stream ? { bodyEvidence: 'cdp-response-stream' } : {}), body });
  }
  check();
  for (const [index, token] of tokens.entries()) {
    if (targets[index] && recorder.inspectionTarget(token) !== targets[index]) {
      records[index] = { id: token.id, body: { status: 'unavailable' } };
      sources[index] = undefined;
      messages[index] = undefined;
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
  const socketPair = options.op === 'compare' && targets.every(target => target?.ws);
  if (options.op === 'compare') {
    const [left, right] = records;
    const both = [left, right].every(record => ['complete', 'no-body'].includes(record.body.status));
    if (both && left.body.text !== undefined && right.body.text !== undefined && left.body.text !== right.body.text) {
      const a = Buffer.from(left.body.text), b = Buffer.from(right.body.text);
      let firstByte = 0;
      while (firstByte < Math.min(a.length, b.length) && a[firstByte] === b[firstByte]) firstByte++;
      bodyDifference = { firstByte, leftBytes: a.length, rightBytes: b.length, encoding: 'projected-utf8' };
    }
    const different = (!socketPair && left.headers && right.headers && JSON.stringify(stableHeaders(left.headers)) !== JSON.stringify(stableHeaders(right.headers)))
      || (both && bodyText(left.body) !== bodyText(right.body));
    source = compareSources({ headers: left.headers, bodySource: sources[0] }, { headers: right.headers, bodySource: sources[1] });
    if (socketPair) source.verdict = source.body.verdict;
    const completeHeaders = left.headers && right.headers && ![left, right].some(record => record.headers.omitted || record.headers.clipped);
    visibleVerdict = different ? 'visible-different' : both && (socketPair || completeHeaders)
      ? 'visible-equal' : 'indeterminate';
  }
  return { side, bodyDifference, ...(view === 'summary' ? { view } : {}),
    ...(source ? { verdict: source.verdict, source, visibleVerdict, wireIdentity: 'unknown' } : {}),
    scope: socketPair ? 'engine-websocket-message' : source ? 'engine-headers-and-body' : 'visible-projection',
    records: records.map((record, index) => {
      const body = wantsOriginal ? originalView(sources[index], view === 'source-hex', record.body.status) : display(record.body, view);
      const { headers, ...rest } = record;
      let projected = headers;
      if (headers && view === 'summary') {
        const { rows, ...metadata } = headers;
        projected = { ...metadata, count: rows.length };
      }
      return { ...rest, ...(projected ? { headers: projected } : {}), body: messages[index] ? { ...body, ...messages[index] } : body };
    }) };
}
