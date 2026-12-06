import { fail } from '../../shared/contract.mjs';
import { clip, maskCompleteJson, redactBody, redactURL } from '../common/redact.mjs';
import { DEVTOOLS_LIMITS, compact, sessionKey, firstLine } from './limits.mjs';
import { TEXT_MIME, errorCodesOf, textExcerpt } from './evidence.mjs';
import { remoteValue } from './protocol.mjs';

const L = DEVTOOLS_LIMITS;

// One object group per read: releasing it can never free an object that a
// concurrent read (a console expression beside an inspect) still uses.
let groupSequence = 0;

const objectGroup = () => `independent-browser-devtools-${++groupSequence}`;

const command = (driver, signal) => (method, params = {}, sessionId) => driver.devtoolsCommand(method, params, sessionId, signal);

export async function generatedScriptBytes(driver, entry, limit, signal) {
  // Pinned Juggler ResponseStorage returns full content-decoded binary
  // bytes as base64, or marks an evicted entry. It does no charset decoding.
  if (entry.identityEncoding && entry.exportBodySize > limit) return { status: 'over-limit' };
  const reply = await driver.jugglerResponseBody(entry.requestId, signal);
  if (reply.evicted || reply.truncated || typeof reply.base64body !== 'string') return { status: 'source-unavailable' };
  if (reply.base64body.length > Math.ceil(limit / 3) * 4) return { status: 'over-limit' };
  const bytes = Buffer.from(reply.base64body, 'base64');
  if (bytes.length > limit) return { status: 'over-limit' };
  if (!bytes.length || bytes.toString('base64') !== reply.base64body) return { status: 'source-unavailable' };
  return { bytes };
}

export async function responseBody(driver, entry, limit, signal, { jsonOnly = false, errorCodes = false, excerpt = 0 } = {}) {
  const format = ({ bytes, text, mt = entry.mt, size, complete = true }) => {
    if (excerpt) return { excerpt: textExcerpt(bytes ? bytes.toString('utf8') : text, excerpt), complete };
    if (jsonOnly) {
      signal?.throwIfAborted();
      const length = bytes?.length ?? (typeof text === 'string' ? Buffer.byteLength(text) : 0);
      if (length > limit || size > limit) return { omitted: 'too-large' };
      if (!complete) return { omitted: 'unavailable' };
      if (bytes) {
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
        catch { return { omitted: 'invalid-json' }; }
      }
      const masked = maskCompleteJson(text, limit);
      return errorCodes ? { ...masked, codes: errorCodesOf(text) } : masked;
    }
    if (bytes && (entry.source !== 'juggler' || bytes.length) && !TEXT_MIME.test(String(mt ?? '').slice(0, 200))) {
      return compact({ id: entry.id, mt, size, binary: true });
    }
    return compact({ id: entry.id, mt, size, body: redactBody(bytes ? bytes.toString('utf8') : text, limit) });
  };
  if (entry.source === 'juggler') {
    let reply;
    try { reply = await driver.jugglerResponseBody(entry.requestId, signal); }
    catch (error) {
      signal?.throwIfAborted();
      fail('BODY_UNAVAILABLE', `The browser no longer holds this response body (bounded buffer, redirect or empty body): ${error.message}`);
    }
    if (reply.evicted) fail('BODY_UNAVAILABLE', 'The response body was evicted from the browser buffer');
    const bytes = Buffer.from(reply.base64body ?? '', 'base64');
    return format({ bytes, size: bytes.length, complete: typeof reply.base64body === 'string' && !reply.truncated });
  }
  if (entry.source === 'rdp' && entry.rdpActor) {
    const reply = await driver.rdpResponseBody(entry.rdpActor, limit, signal);
    const bytes = reply.base64Encoded ? Buffer.from(reply.text ?? '', 'base64') : null;
    const size = reply.size ?? (bytes ? bytes.length : Buffer.byteLength(reply.text ?? ''));
    const mt = entry.mt ?? reply.mimeType;
    return format({ bytes, text: reply.text, mt, size, complete: reply.complete === true });
  }
  let reply;
  try { reply = await driver.devtoolsCommand('Network.getResponseBody', { requestId: entry.requestId }, entry.session, signal); }
  catch (error) {
    signal?.throwIfAborted();
    fail('BODY_UNAVAILABLE', `The browser no longer holds this response body (bounded buffer, redirect or empty body): ${error.message}`);
  }
  const bytes = reply.base64Encoded ? Buffer.from(reply.body, 'base64') : null;
  const size = bytes ? bytes.length : Buffer.byteLength(reply.body);
  return format({ bytes, text: reply.body, size, complete: !reply.truncated });
}

// The DevTools Console equivalent. V8's throwOnSideEffect is a best-effort
// check, not a security boundary: page-defined functions and getters that V8
// judges side-effect-free still run, so the result is reported by the page.
// Objects come back as V8 previews.
export async function pageRead(driver, { expression, frameId, limit = L.chars }, signal) {
  const world = frameId === undefined ? undefined : driver.pageContext(frameId);
  if (frameId !== undefined && !world) fail('STALE_FRAME', 'The frame has no current page world; observe for current frames');
  const group = objectGroup();
  let reply;
  try {
    reply = await driver.devtoolsCommand('Runtime.evaluate', {
      expression, ...(world ? { contextId: world.contextId } : {}), throwOnSideEffect: true,
      timeout: L.evaluationMs, silent: true, returnByValue: false, generatePreview: true, objectGroup: group,
    }, world?.sessionId, signal);
  } catch (error) {
    signal?.throwIfAborted();
    // V8 ends an evaluation past its timeout with this protocol error, not
    // with exceptionDetails.
    if (/Execution was terminated/.test(String(error?.message ?? ''))) {
      fail('SCRIPT_TIMEOUT', `The page-world read exceeded ${L.evaluationMs} ms and was terminated`);
    }
    throw error;
  } finally {
    // Releasing a temporary object group is cleanup, not part of the result.
    driver.devtoolsCommand('Runtime.releaseObjectGroup', { objectGroup: group }, world?.sessionId).catch(() => {});
  }
  const { result, exceptionDetails } = reply;
  if (exceptionDetails) {
    const text = String(exceptionDetails.exception?.description ?? exceptionDetails.exception?.value ?? exceptionDetails.text ?? '').slice(0, L.message * 2);
    if (/side-effect/i.test(text)) {
      fail('SIDE_EFFECT', 'The expression may have side effects, so this read-only evaluation refused it. Use evaluate with world:"page" (a mutation) only when the side effect is intended.');
    }
    return { exception: clip(firstLine(text), L.message) };
  }
  return remoteValue(result, limit);
}

const NAVIGATION_TIMING = `(() => {
  const n = performance.getEntriesByType('navigation')[0];
  if (!n) return null;
  const r = value => value > 0 ? Math.round(value) : undefined;
  const fcp = performance.getEntriesByName('first-contentful-paint')[0];
  return { type: n.type, ttfb: r(n.responseStart), dcl: r(n.domContentLoadedEventEnd), load: r(n.loadEventEnd),
    fcp: fcp && r(fcp.startTime), transfer: n.transferSize, decoded: n.decodedBodySize,
    resources: performance.getEntriesByType('resource').length };
})()`;

const METRICS = { nodes: 'Nodes', docs: 'Documents', frames: 'Frames', listeners: 'JSEventListeners',
  layoutObjects: 'LayoutObjects', layouts: 'LayoutCount', recalcs: 'RecalcStyleCount' };

const DURATIONS = { layoutMs: 'LayoutDuration', recalcMs: 'RecalcStyleDuration', scriptMs: 'ScriptDuration', taskMs: 'TaskDuration' };

export async function performanceSnapshot(driver, signal) {
  const send = command(driver, signal);
  const { metrics } = await send('Performance.getMetrics');
  const { frameTree } = await send('Page.getFrameTree');
  // A private world: page scripts cannot replace the Performance API it reads.
  const { executionContextId } = await send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id, worldName: driver.devtoolsWorldName, grantUniveralAccess: false,
  });
  const nav = await send('Runtime.evaluate', {
    expression: NAVIGATION_TIMING, contextId: executionContextId, returnByValue: true, timeout: L.evaluationMs,
  });
  const value = Object.fromEntries(metrics.map(metric => [metric.name, metric.value]));
  const mb = bytes => bytes === undefined ? undefined : Math.round(bytes / 104857.6) / 10;
  return compact({
    url: clip(redactURL(frameTree.frame.url), L.url),
    m: compact({
      ...Object.fromEntries(Object.entries(METRICS).map(([key, name]) => [key, value[name]])),
      ...Object.fromEntries(Object.entries(DURATIONS).map(([key, name]) => [key, value[name] === undefined ? undefined : Math.round(value[name] * 1000)])),
      heapMB: mb(value.JSHeapUsedSize), heapTotalMB: mb(value.JSHeapTotalSize),
    }),
    nav: nav.exceptionDetails ? undefined : nav.result?.value ?? undefined,
  });
}

// Runs in the observation's isolated world on the ref's element: computed
// layout and visibility only, no page globals and no DOM mutation.
export const INSPECT_ELEMENT = `function(extra) {
  const cs = getComputedStyle(this), rect = this.getBoundingClientRect();
  const round = value => Math.round(value * 10) / 10;
  const name = el => ((el.localName || el.nodeName.toLowerCase()) + (el.id ? '#' + el.id : '')
    + Array.from(el.classList || []).slice(0, 2).map(c => '.' + c).join('')).slice(0, 80);
  const sides = pattern => {
    const values = ['top', 'right', 'bottom', 'left'].map(side => round(parseFloat(cs.getPropertyValue(pattern.replace('*', side))) || 0));
    return values.some(Boolean) ? values : undefined;
  };
  const optional = { 'z-index': 'auto', overflow: 'visible', 'pointer-events': 'auto', transform: 'none', 'clip-path': 'none', 'content-visibility': 'visible' };
  const style = {};
  for (const key of ['display', 'visibility', 'opacity', 'position', 'width', 'height', ...Object.keys(optional)]) {
    const value = cs.getPropertyValue(key);
    if (optional[key] !== value) style[key] = value.slice(0, 200);
  }
  for (const key of extra) style[key] = cs.getPropertyValue(key).slice(0, 200);
  const visible = this.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true });
  let hiddenBy;
  if (!visible) {
    if (cs.visibility !== 'visible') hiddenBy = name(this) + ' visibility:' + cs.visibility;
    for (let el = this; el && !hiddenBy; el = el.parentElement || el.parentNode?.host) {
      const s = getComputedStyle(el);
      if (s.display === 'none') hiddenBy = name(el) + ' display:none';
      else if (s.opacity === '0') hiddenBy = name(el) + ' opacity:0';
      else if (el !== this && s.contentVisibility === 'hidden') hiddenBy = name(el) + ' content-visibility:hidden';
    }
  }
  return { tag: name(this), box: { x: round(rect.x), y: round(rect.y), w: round(rect.width), h: round(rect.height) },
    margin: sides('margin-*'), border: sides('border-*-width'), padding: sides('padding-*'), style, visible, hiddenBy };
}`;

// Elements that observations omit (hidden, non-interactive) are reached by an
// exact CSS selector in the frame's isolated world. Like refresh() during
// checkpoints, this never observes, so the latest refs stay valid.
export async function selectElement(driver, { selector, frameId }) {
  const frames = await driver.refresh();
  const frame = frameId === undefined ? frames.find(item => !item.parentId) : driver.frames.get(frameId);
  if (!frame) fail('STALE_FRAME', 'Unknown frameId; observe for current frames');
  const found = await driver.evaluate(frame, `(() => {
    let all;
    try { all = document.querySelectorAll(${JSON.stringify(selector)}); } catch { return 'invalid'; }
    return all.length === 1 ? all[0] : String(all.length);
  })()`, false);
  if (found.type === 'string') {
    if (found.value === 'invalid') fail('INVALID_ARGUMENT', 'Invalid CSS selector');
    fail(found.value === '0' ? 'TARGET_NOT_FOUND' : 'AMBIGUOUS_TARGET', `The selector matches ${found.value} elements in this frame's document; it must match exactly one`);
  }
  return { frame, objectId: found.objectId };
}

// Matched author/user-agent rules (highest precedence first) and listener
// types. Runs in the per-tab lane like read; never observes or mutates.
export async function inspectNode(driver, recorder, frame, objectId) {
  const session = frame.sessionId;
  const key = sessionKey(session);
  const { node } = await driver.send('DOM.describeNode', { objectId }, session);
  if (!recorder.css.has(key)) {
    await driver.send('CSS.enable', {}, session);
    recorder.css.add(key);
  }
  await driver.send('DOM.getDocument', { depth: 0 }, session);
  const { nodeIds } = await driver.send('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [node.backendNodeId] }, session);
  const matched = await driver.send('CSS.getMatchedStylesForNode', { nodeId: nodeIds[0] }, session);
  // Listeners belong to the page's main world, so resolve the node there.
  const group = objectGroup();
  const { object } = await driver.send('DOM.resolveNode', { backendNodeId: node.backendNodeId, objectGroup: group }, session);
  let listeners;
  try {
    ({ listeners } = await driver.send('DOMDebugger.getEventListeners', { objectId: object.objectId }, session));
  } finally {
    await driver.send('Runtime.releaseObjectGroup', { objectGroup: group }, session);
  }
  const rules = [];
  const inline = matched.inlineStyle?.cssText?.trim();
  if (inline) rules.push({ s: 'element.style', d: clip(inline.replace(/\s+/g, ' '), L.declarations) });
  for (const { rule, matchingSelectors = [] } of [...(matched.matchedCSSRules ?? [])].reverse()) {
    const selectors = rule.selectorList?.selectors ?? [];
    const selector = matchingSelectors.map(index => selectors[index]?.text).filter(Boolean).join(', ') || rule.selectorList?.text;
    const declarations = rule.style?.cssText?.trim() || (rule.style?.cssProperties ?? [])
      .filter(property => !property.implicit && !property.disabled && property.value)
      .map(property => `${property.name}: ${property.value}${property.important ? ' !important' : ''}`).join('; ');
    const sheet = recorder.sheets.get(`${key}:${rule.styleSheetId}`);
    const line = selectors[0]?.range?.startLine ?? rule.style?.range?.startLine;
    const src = rule.origin === 'user-agent' ? 'user-agent' : sheet
      ? `${clip(redactURL(sheet.url) || '<inline>', L.url)}${line === undefined ? '' : `:${sheet.line + line + 1}`}` : undefined;
    rules.push(compact({ s: clip(selector, L.url), d: clip(declarations.replace(/\s+/g, ' '), L.declarations), src }));
  }
  const counts = {};
  for (const listener of listeners ?? []) counts[listener.type] = (counts[listener.type] ?? 0) + 1;
  return compact({
    rules: rules.slice(0, L.rules), rulesOmitted: Math.max(0, rules.length - L.rules) || undefined,
    listeners: Object.keys(counts).length ? Object.fromEntries(Object.entries(counts).slice(0, L.listeners)) : undefined,
  });
}
