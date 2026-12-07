import { bounded } from '../../shared/async.mjs';
import { displayURL, quote } from '../perception/render.mjs';
import { armNavigation, settle } from '../common/settle.mjs';
import { fail, inputActions, keys, pageURL } from '../../shared/contract.mjs';
import {
  assertDescribedRef, buildPendingUncertain, classifyRunError, hostOf, MIN_POINT_OPACITY,
  NATIVE_REQUEST_ACK_GRACE_MS, SHORT_PROBE_ACTIONS, SHORT_SETTLE, TILE,
} from '../common/host-common.mjs';

export class PageActions {
  constructor(connection) {
    this.connection = connection;
    this.host = connection.host;
  }

  async run(p, args, caller, requestSignal) {
    const timeout = new AbortController();
    const signal = AbortSignal.any([requestSignal, timeout.signal]);
    const state = { sent: false, acked: false, delivered: false, preparation: 'none', ref: args.ref };
    let dialogListener;
    const mutation = args.action === 'open' || inputActions.has(args.action);
    const markSent = () => { state.sent = true; p.modelFresh = null; };
    const decide = () => {
      if (!state.sent || state.delivered) return;
      const result = state.acked ? this.connection.observation.unobserved(p, args, 'DIALOG_OPEN', state, caller) : this.#pendingUncertain(p, args, state, caller);
      state.delivered = true;
      dialogListener(result);
    };
    const parked = () => decide();
    const requested = () => {
      if (!state.sent || state.delivered) return;
      if (state.acked || p.dialog) decide(); else setTimeout(decide, NATIVE_REQUEST_ACK_GRACE_MS);
    };
    const actual = this.connection.queue.run(p.id, async laneSignal => {
      await p.ready;
      this.connection.registry.owned(p.id, caller, laneSignal, mutation, args.action === 'navigate');
      await p.driver.waitForIdle(laneSignal);
      p.actorGeneration = p.presentation.generation;
      p.driver.actorSignal = laneSignal;
      p.driver.beforeInputDispatch = () => this.connection.registry.owned(p.id, caller, laneSignal, true);
      p.driver.beforeCleanupDispatch = () => p.presentation.assertShielded();
      this.host.permissions.bindActor(p, caller.requestOwner?.caller ?? caller, caller.requestOwner?.signal ?? signal);
      let armed;
      try {
        if (!p.connected && args.action !== 'navigate') {
          if (mutation) fail('DEBUGGER_DISCONNECTED', 'Browser disconnected before dispatch; observe again');
          await p.driver.reconnect();
          p.connected = true;
        }
        if (!mutation) return await this.connection.observation.read(p, args, caller, laneSignal);
        p.dialogOpened = parked;
        p.nativeRequestOpened = requested;
        state.wall = Date.now();
        if (args.action === 'open' || args.action === 'navigate') {
          this.connection.registry.owned(p.id, caller, laneSignal, true, args.action === 'navigate');
          armed = this.#arm(p);
          markSent();
          state.load = p.contents.loadURL(pageURL(args.url)).then(() => null, error => error);
          state.acked = true;
        } else if (args.action === 'evaluate') {
          const frame = args.frame ? this.connection.observation.frameOf(p, args.frame) : await this.connection.observation.rootFrame(p);
          const contextId = await p.driver.evaluationContext(frame, args.world);
          await this.connection.observation.assertNoSensitive(p, frame);
          this.connection.registry.owned(p.id, caller, laneSignal, true);
          state.frameId = frame.id;
          armed = this.#arm(p);
          try {
            state.value = await p.driver.evaluateUser(frame, args.expression, args.world, contextId, markSent);
          } catch (error) {
            if (!['PAGE_SCRIPT_ERROR', 'NON_JSON_RESULT'].includes(error?.code)) throw error;
            state.code = error.code;
          }
          state.acked = true;
        } else if (args.action === 'scroll' && !args.ref && !args.target && !args.point) {
          const frame = await this.connection.observation.rootFrame(p);
          await p.driver.inputReady(frame, laneSignal);
          this.connection.registry.owned(p.id, caller, laneSignal, true);
          state.frameId = frame.id;
          armed = this.#arm(p);
          const dx = args.deltaX ?? 0, dy = args.deltaY ?? 0;
          const scroller = await p.driver.evaluate(frame, 'document.scrollingElement || document.documentElement', false);
          if (!scroller.objectId) fail('INVALID_SCROLL_TARGET', 'No connected native scrolling container');
          try {
            this.connection.registry.owned(p.id, caller, laneSignal, true);
            await p.driver.callOn(frame, scroller.objectId, `function(x,y){
              if(!this.isConnected)throw new Error('Scroller replaced');
              this.scrollBy({left:x,top:y,behavior:'instant'});
              return {x:this.scrollLeft,y:this.scrollTop};
            }`, [dx, dy], true, markSent);
          } finally { await p.driver.release(frame, scroller.objectId); }
          state.acked = true;
        } else {
          const target = args.point ? await this.#validatePoint(p, args, caller, laneSignal)
            : await this.validate(p, args, caller, laneSignal, phase => { state.preparation = phase; });
          state.ref = target.ref ?? state.ref;
          state.frameId = target.frame?.id;
          armed = this.#arm(p);
          try {
            await this.#perform(p, target, args, caller, laneSignal, markSent, state);
          } finally {
            if (target.objectId) await p.driver.release(target.frame, target.objectId).catch(() => {});
          }
          state.acked = true;
        }
        return await this.#afterDispatch(p, args, caller, laneSignal, armed, state);
      } finally {
        armed?.dispose();
        p.driver.actorSignal = undefined;
        p.driver.beforeInputDispatch = undefined;
        p.driver.beforeCleanupDispatch = undefined;
        p.actorGeneration = undefined;
      }
    }, signal);
    const dialog = new Promise(resolve => {
      dialogListener = result => resolve(result);
    });
    try {
      return await bounded(Promise.race([actual, dialog]), 25000, 'Browser action', signal, () => {
        timeout.abort(new Error('Browser action timed out; dispatch may still be fenced'));
      });
    } catch (error) {
      return classifyRunError(error, {
        p, args, state, caller, mutation, signal, timeoutSignal: timeout.signal,
        signals: this.connection.signals, nativeRequests: this.host.nativeRequests,
      });
    } finally {
      state.delivered = true;
      if (p.dialogOpened === parked) p.dialogOpened = null;
      if (p.nativeRequestOpened === requested) p.nativeRequestOpened = null;
    }
  }

  #pendingUncertain(p, args, state, caller, code = 'DIALOG_OPEN') {
    return buildPendingUncertain(p, args, state, caller, { signals: this.connection.signals, nativeRequests: this.host.nativeRequests, code });
  }

  #arm(p) {
    const wc = p.contents;
    return armNavigation(listener => {
      const start = details => { if (details.isMainFrame && !details.isSameDocument) listener({ kind: 'start' }); };
      const ready = () => listener({ kind: 'ready' });
      const failed = (_event, code, _description, _url, isMainFrame) => { if (isMainFrame && code !== -3) listener({ kind: 'fail', code }); };
      wc.on('did-start-navigation', start);
      wc.on('dom-ready', ready);
      wc.on('did-fail-load', failed);
      return () => {
        wc.removeListener('did-start-navigation', start);
        wc.removeListener('dom-ready', ready);
        wc.removeListener('did-fail-load', failed);
      };
    });
  }

  async #afterDispatch(p, args, caller, signal, armed, state) {
    const interrupt = new Promise(resolve => { p.settleInterrupt = resolve; });
    let settled;
    try {
      settled = await settle({
        armed, signal, interrupt, short: SHORT_SETTLE.has(args.action),
        bounds: SHORT_PROBE_ACTIONS.has(args.action) ? { probeMs: 20 } : undefined,
        quiet: (ms, cap) => {
          let timer;
          const capped = new Promise(resolve => { timer = setTimeout(() => resolve({ quiet: false }), cap + 100); });
          return Promise.race([p.driver.quiet(state.frameId ? [state.frameId] : [], ms, cap), capped]).finally(() => clearTimeout(timer));
        },
        pendingRequests: () => p.devtools?.running(state.wall) ?? 0,
      });
    } finally {
      p.settleInterrupt = null;
    }
    if (state.delivered) return null;
    if (!p.connected) {
      await p.driver.reconnect();
      p.connected = true;
    }
    if (p.dialog) return this.connection.observation.unobserved(p, args, 'DIALOG_OPEN', state, caller);
    const loadError = state.load && await Promise.race([state.load, Promise.resolve(null)]);
    const result = { action: args.action, disposition: 'executed', tabId: p.id, ref: state.ref,
      code: state.code ?? (loadError && loadError.code !== 'ERR_ABORTED' ? 'NAVIGATION_FAILED' : undefined) };
    const lines = [];
    if (settled.loading) lines.push(`signal loading ${quote(displayURL(p.contents.getURL()))} (observe again for the finished page)`);
    let model;
    try { model = await this.connection.observation.perceive(p, caller, signal); } catch (first) {
      if (signal.aborted) throw first;
      try { model = await this.connection.observation.perceive(p, caller, signal); } catch (second) {
        if (signal.aborted) throw second;
        return this.connection.observation.unobserved(p, args, second.code ?? 'OBSERVE_FAILED', state, caller);
      }
    }
    return this.connection.observation.present(p, model, caller, result, {
      snapshot: args.snapshot ?? 'diff', screenshot: args.screenshot === true, lines, value: state.value, state,
    });
  }

  async validate(p, args, caller, signal, onPreparation = () => {}) {
    const input = !['read', 'inspect'].includes(args.action);
    this.connection.registry.owned(p.id, caller, signal, input);
    const entry = args.ref ? this.connection.observation.liveRef(p, args.ref) : await this.connection.observation.targetEntry(p, args.target, caller, signal);
    await p.driver.refresh();
    const frame = p.driver.frames.get(entry.frameId);
    if (!frame) this.connection.observation.staleRef(p, entry, 'is in a frame that is gone');
    if (input) await p.driver.inputReady(frame, signal);
    if (!input) {
      const described = await p.driver.describe(frame, entry.id, entry.documentId);
      assertDescribedRef(p, entry, described, { refs: this.connection.refs });
      const objectId = await p.driver.resolveObject(frame, entry.id, entry.documentId);
      return { frame, entry, ref: entry.ref, objectId };
    }
    const inspected = await p.driver.inspectTarget(frame, entry.id, entry.documentId);
    assertDescribedRef(p, entry, inspected, { refs: this.connection.refs });
    const item = p.model?.byKey.get(`${entry.frameId}:${entry.documentId}:${entry.id}`);
    const now = inspected.view ?? await p.driver.inView(frame, entry.id, entry.documentId);
    const needsScroll = !now.inView || (frame.parentId && !item?.inView);
    const keepObject = args.action !== 'click' && args.action !== 'scroll';
    let objectId = null;
    if (needsScroll || keepObject) {
      objectId = await p.driver.resolveObject(frame, entry.id, entry.documentId);
    }
    try {
      if (needsScroll) {
        await p.driver.prepare(frame, objectId, () => onPreparation('scrolled'),
          now.proxied ? { id: entry.id, documentId: entry.documentId } : null);
        if (!keepObject) {
          await p.driver.release(frame, objectId).catch(() => {});
          objectId = null;
        }
      }
      this.connection.registry.owned(p.id, caller, signal, true);
      const point = await p.driver.pointFor(frame, entry.id, entry.documentId, signal);
      this.connection.registry.owned(p.id, caller, signal, true);
      return { frame, entry, ref: entry.ref, objectId, point, info: inspected.info ?? null };
    } catch (error) {
      if (objectId) await p.driver.release(frame, objectId).catch(() => {});
      throw error;
    }
  }

  async #validatePoint(p, args, caller, signal) {
    this.connection.registry.owned(p.id, caller, signal, true);
    const shot = p.shot;
    const { x, y, snapshotId } = args.point;
    if (!shot) fail('POINTS_UNAVAILABLE', 'Points need the latest snapshot taken with screenshot:true (with points in its view line)');
    if (snapshotId !== shot.snapshotId) fail('STALE_COORDINATES', `Points come only from the tab's latest screenshot (${shot.snapshotId})`);
    if (shot.generation !== p.presentation.generation) fail('STALE_COORDINATES', 'The presentation changed since the screenshot');
    if (!(x >= 0 && y >= 0 && x < shot.w && y < shot.h)) fail('INVALID_COORDINATES', 'Coordinates are outside the screenshot viewport');
    const root = await this.connection.observation.rootFrame(p);
    await p.driver.inputReady(root, signal);
    const now = await p.driver.viewport(root);
    if (now?.documentId !== shot.documentId || now.w !== shot.w || now.h !== shot.h || now.x !== shot.x || now.y !== shot.y) {
      fail('STALE_COORDINATES', 'The document, viewport or scroll changed since the screenshot');
    }
    const image = await this.connection.observation.captureImage(p);
    const size = shot.image.getSize(), current = image.getSize();
    const sx = size.width / shot.w, sy = size.height / shot.h;
    const left = Math.max(0, Math.min(shot.w - TILE, x - TILE / 2)), top = Math.max(0, Math.min(shot.h - TILE, y - TILE / 2));
    const tile = { x: Math.floor(left * sx), y: Math.floor(top * sy), width: Math.ceil(TILE * sx), height: Math.ceil(TILE * sy) };
    if (current.width !== size.width || current.height !== size.height
      || !shot.image.crop(tile).toBitmap().equals(image.crop(tile).toBitmap())) {
      fail('STALE_COORDINATES', 'The pixels around the point changed since the screenshot');
    }
    const chain = await p.driver.hitChain({ x, y });
    const last = chain.hops.at(-1);
    const where = hop => `${hop.role}${hop.name ? ` ${quote(hop.name)}` : ''}${hop.src ? ` from ${quote(hostOf(hop.src))}` : ''}`
      + ` in ${quote(hostOf(hop.document.url))}`;
    if (chain.unverified) fail('POINT_UNVERIFIED', `The point cannot be verified through its frames: ${chain.unverified}`);
    if (!last || chain.opacity < MIN_POINT_OPACITY || !last.visible) {
      fail('POINT_HIDDEN_TARGET', `The point hits ${last ? where(last) : 'nothing'}, which is transparent or hidden; act on a ref instead`);
    }
    this.connection.registry.owned(p.id, caller, signal, true);
    return { frame: root, point: { x, y } };
  }

  async #perform(p, target, args, caller, signal, markSent, state) {
    const { frame, entry, point, objectId } = target;
    const dispatch = async (method, params, sessionId, onDispatch = () => {}) => {
      const expected = method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' ? 'pointerdown'
        : method === 'Input.dispatchKeyEvent' && ['rawKeyDown', 'keyDown'].includes(params.type) ? 'keydown' : null;
      const credits = [];
      try {
        return await p.driver.send(method, params, sessionId, undefined, () => {
          this.connection.registry.owned(p.id, caller, signal, true);
          onDispatch();
          markSent();
          credits.push(p.driver.expectInput('value'));
          if (expected) credits.push(p.driver.expectInput(expected));
        });
      } finally { for (const credit of credits) p.driver.settleCredit(credit); }
    };
    const guarded = async (type, send) => {
      if (!entry) return send();
      const others = type === 'pointerdown' ? []
        : [...p.driver.frames.values()].filter(other => other.id !== frame.id && other.contextId !== undefined);
      const armed = await p.driver.armGuard(frame, entry.id, type, entry.documentId);
      if (!armed?.armed) fail('STALE_REF', `${entry.ref} was replaced before dispatch`);
      await Promise.all(others.map(other => p.driver.armGuard(other, 0, type).catch(() => null)));
      let outcome;
      try { await send(); } finally {
        outcome = await p.driver.disarmGuard(frame).catch(() => null);
        const strays = await Promise.all(others.map(other => p.driver.disarmGuard(other).catch(() => null)));
        if (outcome && strays.some(stray => stray?.fired)) outcome = { ...outcome, inside: false };
      }
      return outcome;
    };
    const missed = outcome => !!entry && !(outcome?.fired && outcome.inside);
    if (args.action === 'click') {
      let pressed = false;
      let mismatch = false;
      try {
        const outcome = await guarded('pointerdown', () => dispatch('Input.dispatchMouseEvent',
          { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 }, undefined, () => { pressed = true; }));
        mismatch = missed(outcome);
      } finally {
        if (pressed) {
          const at = mismatch ? { x: -100000, y: -100000 } : point;
          await p.driver.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 });
        }
      }
      if (mismatch) state.code = 'TARGET_MISMATCH';
      return;
    }
    if (args.action === 'scroll') {
      const dx = args.deltaX ?? 0, dy = args.deltaY ?? 0;
      const scrollFrame = frame;
      const start = entry
        ? `(()=>{const s=globalThis.__independentState;return s&&s.documentId===${JSON.stringify(entry.documentId)}?s.resolve(${Number(entry.id)}):null})()`
        : `document.elementFromPoint(${point.x},${point.y})`;
      const scroller = await p.driver.evaluate(scrollFrame, `(()=>{
        let el=${start};
        if(!el||!el.isConnected||el.matches('iframe,frame'))throw new Error('Explicit frame target required');
        while(el && el!==document.scrollingElement){
          const style=getComputedStyle(el);
          if((${dy}!==0 && el.scrollHeight>el.clientHeight && /(auto|scroll)/.test(style.overflowY))
            ||(${dx}!==0 && el.scrollWidth>el.clientWidth && /(auto|scroll)/.test(style.overflowX)))return el;
          el=el.parentElement||el.getRootNode()?.host;
        }
        return document.scrollingElement;
      })()`, false);
      if (!scroller.objectId) fail('INVALID_SCROLL_TARGET', 'No connected native scrolling container');
      try {
        this.connection.registry.owned(p.id, caller, signal, true);
        await p.driver.callOn(scrollFrame, scroller.objectId, `function(x,y){
          if(!this.isConnected)throw new Error('Scroller replaced');
          this.scrollBy({left:x,top:y,behavior:'instant'});
          return {x:this.scrollLeft,y:this.scrollTop};
        }`, [dx, dy], true, markSent);
      } finally { await p.driver.release(scrollFrame, scroller.objectId); }
      return;
    }
    {
      const info = target.info ?? await p.driver.callOn(frame, objectId, `function() {
        const s = globalThis.__independentState;
        return {connected:this.isConnected,disabled:!!this.disabled,readOnly:!!this.readOnly,
          tag:this.tagName,type:this.type,multiple:!!this.multiple,editable:this.isContentEditable,
          sensitive:!!(s && s.sensitive(this))};
      }`);
      if (!info.connected || info.disabled || info.readOnly) fail('NOT_ACTIONABLE', 'Target is replaced, disabled or readonly');
      if (args.action === 'upload') {
        if (info.tag !== 'INPUT' || info.type !== 'file' || (!info.multiple && args.files.length !== 1)) fail('INVALID_UPLOAD_TARGET', 'Upload requires a matching explicit file input');
        const files = await this.connection.registry.validateFiles(args.files, info.multiple);
        this.connection.registry.owned(p.id, caller, signal, true);
        await dispatch('DOM.setFileInputFiles', { files, objectId }, frame.sessionId);
      } else if (args.action === 'select') {
        if (info.tag !== 'SELECT' || (!info.multiple && args.values.length !== 1)) fail('INVALID_SELECT_TARGET', 'Target must be a select with matching multiplicity');
        const valid = await p.driver.callOn(frame, objectId, 'function(values){return values.every(v=>Array.from(this.options).some(o=>o.value===v&&!o.disabled))}', [args.values]);
        if (!valid) fail('INVALID_OPTION', 'An exact enabled option is missing');
        this.connection.registry.owned(p.id, caller, signal, true);
        await p.driver.callOn(frame, objectId, `function(values){
          if(!this.isConnected||this.disabled)throw new Error('changed');
          for(const option of this.options)option.selected=values.includes(option.value);
          this.dispatchEvent(new Event('input',{bubbles:true}));
          this.dispatchEvent(new Event('change',{bubbles:true}));
        }`, [args.values], true, markSent);
      } else {
        if (['fill', 'type'].includes(args.action) && !info.editable
          && !(info.tag === 'TEXTAREA' || (info.tag === 'INPUT' && !['file', 'button', 'submit', 'reset', 'checkbox', 'radio', 'hidden'].includes(info.type)))) {
          fail('INVALID_TEXT_TARGET', 'Target is not an editable text input');
        }
        const assertSensitiveInputAllowed = () => {
          if (['fill', 'type'].includes(args.action) && info.sensitive && args.text && this.connection.control.automationMode !== 'elevated') {
            fail('SENSITIVE_INPUT_REFUSED', 'Typing into sensitive fields (passwords, OTP, verification codes) requires human handoff in standard mode; clear with text:"" or opt in with WB_AUTOMATION_MODE=elevated');
          }
        };
        assertSensitiveInputAllowed();
        await dispatch('DOM.focus', { objectId }, frame.sessionId);
        const ensureEditable = async () => {
          await p.driver.refresh();
          if (p.driver.frames.get(frame.id)?.documentId !== frame.documentId) fail('STALE_FRAME', 'Document changed after focus');
          const stillLive = await p.driver.callOn(frame, objectId, 'function(){return this.isConnected&&!this.disabled&&!this.readOnly'
            + '&&this.getRootNode().activeElement===this&&this.ownerDocument.hasFocus()}');
          if (!stillLive) fail('TARGET_CHANGED', 'Target changed or lost focus after focus; no text was replayed');
          this.connection.registry.owned(p.id, caller, signal, true);
        };
        const key = async ({ text, ...data }) => {
          await ensureEditable();
          let pressed = false;
          const down = text ? { type: 'keyDown', ...data, text, unmodifiedText: text } : { type: 'rawKeyDown', ...data };
          try {
            const outcome = await guarded('keydown', () => dispatch('Input.dispatchKeyEvent', down,
              undefined, () => { pressed = true; }));
            if (missed(outcome)) state.code = 'TARGET_MISMATCH';
          } finally {
            if (pressed) await p.driver.send('Input.dispatchKeyEvent', { type: 'keyUp', ...data });
          }
          return state.code !== 'TARGET_MISMATCH';
        };
        const insert = async () => {
          assertSensitiveInputAllowed();
          await ensureEditable();
          const outcome = await guarded('beforeinput', () => dispatch('Input.insertText', { text: args.text }, undefined, assertSensitiveInputAllowed));
          if (missed(outcome)) state.code = 'TARGET_MISMATCH';
        };
        if (args.action === 'fill') {
          if (await key({ key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }) && await key(keys.Backspace) && args.text) await insert();
        } else if (args.action === 'type') {
          if (args.text) await insert();
        } else if (args.action === 'press') await key(keys[args.key]);
      }
    }
  }
}
