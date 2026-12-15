import { bounded } from '../../shared/async.mjs';
import { quote } from '../perception/render.mjs';
import { armNavigation, settle } from '../common/settle.mjs';
import { fail, inputActions, keys, pageURL } from '../../shared/contract.mjs';
import {
  assertDescribedRef, buildPendingUncertain, classifyRunError, hostOf, MIN_POINT_OPACITY,
  NATIVE_REQUEST_ACK_GRACE_MS, SHORT_PROBE_ACTIONS, SHORT_SETTLE, TILE,
} from '../common/host-common.mjs';
import { decodePngPixels, pngClipMatchesTile } from './png.mjs';

export class PageActions {
  constructor(connection) {
    this.connection = connection;
    this.host = connection.host;
  }

  #pendingUncertain(p, args, state, caller, code = 'DIALOG_OPEN') {
    return buildPendingUncertain(p, args, state, caller, { signals: this.connection.signals, nativeRequests: this.host.nativeRequests, code });
  }

  #arm(p) {
    return armNavigation(listener => {
      p.navListeners.add(listener);
      return () => { p.navListeners.delete(listener); };
    });
  }

  async #validatePoint(p, args, caller, signal) {
    this.connection.registry.owned(p.id, caller, signal, true);
    const shot = p.shot;
    const { x, y, snapshotId } = args.point;
    if (!shot) fail('POINTS_UNAVAILABLE', 'Points need the latest snapshot taken with screenshot:true (with points in its view line)');
    if (snapshotId !== shot.snapshotId) fail('STALE_COORDINATES', `Points come only from the tab's latest screenshot (${shot.snapshotId})`);
    if (shot.generation !== p.presentation.generation) fail('STALE_COORDINATES', 'The presentation changed since the screenshot');
    if (!(x >= 0 && y >= 0 && x < shot.w && y < shot.h)) fail('INVALID_COORDINATES', 'Coordinates are outside the screenshot viewport');
    const root = p.driver.rootFrame();
    if (!root) fail('STALE_FRAME', 'The root frame is not available; observe again');
    await p.driver.inputReady(root.frameId, signal);
    const now = await p.driver.viewport(root, signal);
    if (now?.documentId !== shot.documentId || now.w !== shot.w || now.h !== shot.h || now.x !== shot.x || now.y !== shot.y) {
      fail('STALE_COORDINATES', 'The document, viewport or scroll changed since the screenshot');
    }
    const left = Math.max(0, Math.min(shot.w - TILE, Math.floor(x - TILE / 2)));
    const top = Math.max(0, Math.min(shot.h - TILE, Math.floor(y - TILE / 2)));
    const tileW = Math.max(1, Math.min(TILE, shot.w - left));
    const tileH = Math.max(1, Math.min(TILE, shot.h - top));
    const current = typeof p.driver.screenshotClip === 'function'
      ? await p.driver.screenshotClip({ x: now.x + left, y: now.y + top, width: tileW, height: tileH }, signal)
      : await p.driver.screenshot(signal);
    shot.decoded ??= decodePngPixels(shot.buffer);
    if (!pngClipMatchesTile(shot.buffer, current.buffer, shot.w, shot.h, left, top, tileW, tileH, shot.decoded)) {
      fail('STALE_COORDINATES', 'The pixels around the point changed since the screenshot');
    }
    const chain = await p.driver.hitChain({ x, y }, signal);
    const last = chain.hops.at(-1);
    const where = hop => `${hop.role}${hop.name ? ` ${quote(hop.name)}` : ''}${hop.src ? ` from ${quote(hostOf(hop.src))}` : ''}`
      + ` in ${quote(hostOf(hop.document?.url))}`;
    if (chain.unverified) fail('POINT_UNVERIFIED', `The point cannot be verified through its frames: ${chain.unverified}`);
    if (!last || chain.opacity < MIN_POINT_OPACITY || !last.visible) {
      fail('POINT_HIDDEN_TARGET', `The point hits ${last ? where(last) : 'nothing'}, which is transparent or hidden; act on a ref instead`);
    }
    this.connection.registry.owned(p.id, caller, signal, true);
    return { frame: root, point: { x, y } };
  }

  async run(p, args, caller, requestSignal) {
    const timeout = new AbortController();
    const signal = AbortSignal.any([requestSignal, timeout.signal]);
    const state = { sent: false, acked: false, delivered: false, preparation: 'none', ref: args.ref };
    let dialogListener;
    const mutation = inputActions.has(args.action);
    const markSent = () => { state.sent = true; p.modelFresh = null; };

    const decide = () => {
      if (!state.sent || state.delivered) return;
      const result = state.acked ? this.connection.observation.unobserved(p, args, 'DIALOG_OPEN', state, caller) : this.#pendingUncertain(p, args, state, caller);
      state.delivered = true;
      dialogListener?.(result);
    };
    const parked = () => decide();
    const requested = () => {
      if (!state.sent || state.delivered) return;
      if (state.acked || p.dialog) decide(); else setTimeout(decide, NATIVE_REQUEST_ACK_GRACE_MS);
    };

    const actual = this.connection.queue.run(p.id, async laneSignal => {
      this.connection.registry.owned(p.id, caller, laneSignal, mutation, args.action === 'navigate');
      await p.driver.waitForIdle(laneSignal);
      p.actor = caller.requestOwner ?? { caller, signal };
      p.actorGeneration = p.presentation.generation;
      p.driver.actorSignal = laneSignal;
      p.driver.beforeInputDispatch = () => this.connection.registry.owned(p.id, caller, laneSignal, true);
      p.driver.beforeCleanupDispatch = () => {};
      let armed;
      try {
        if (!mutation) {
          return await this.connection.observation.readLane(p, args, caller, laneSignal);
        }
        p.dialogOpened = parked;
        p.nativeRequestOpened = requested;
        state.wall = Date.now();

        if (args.action === 'navigate') {
          this.connection.registry.owned(p.id, caller, laneSignal, true, true);
          armed = this.#arm(p);
          markSent();
          await this.connection.registry.navigatePage(p, pageURL(args.url), laneSignal, { settleFollows: true });
          state.acked = true;
        } else if (args.action === 'evaluate') {
          const frameId = args.frame ? this.connection.observation.frameOf(p, args.frame).frameId : undefined;
          const { frame, contextId } = await p.driver.evaluationContext(frameId, args.world ?? 'isolated', laneSignal);
          await this.connection.observation.assertNoSensitive(p, frame.frameId, laneSignal);
          this.connection.registry.owned(p.id, caller, laneSignal, true);
          state.frameId = frame.frameId;
          armed = this.#arm(p);
          try {
            state.value = await p.driver.evaluateUser(frame, contextId, args.expression, args.world ?? 'isolated', markSent, laneSignal);
          } catch (error) {
            if (!['PAGE_SCRIPT_ERROR', 'NON_JSON_RESULT'].includes(error?.code)) throw error;
            state.code = error.code;
          }
          state.acked = true;
        } else if (args.action === 'scroll' && !args.ref && !args.target && !args.point) {
          const root = p.driver.rootFrame();
          if (!root) fail('STALE_FRAME', 'The root frame is not available; observe again');
          await p.driver.inputReady(root.frameId, laneSignal);
          this.connection.registry.owned(p.id, caller, laneSignal, true);
          state.frameId = root.frameId;
          armed = this.#arm(p);
          const dx = args.deltaX ?? 0, dy = args.deltaY ?? 0;
          await p.driver.evaluate(root, `(() => {
            const scroller = document.scrollingElement || document.documentElement;
            if (!scroller) throw new Error('No document scroller');
            scroller.scrollBy({ left: ${dx}, top: ${dy}, behavior: 'instant' });
            return { x: scroller.scrollLeft, y: scroller.scrollTop };
          })()`, true, laneSignal, () => { this.connection.registry.owned(p.id, caller, laneSignal, true); markSent(); });
          state.acked = true;
        } else {
          const target = args.point
            ? await this.#validatePoint(p, args, caller, laneSignal)
            : await this.#validateTarget(p, args, caller, laneSignal, phase => { state.preparation = phase; });
          state.ref = target.ref ?? state.ref;
          state.frameId = target.frame?.frameId;
          armed = this.#arm(p);
          try {
            await this.#perform(p, target, args, caller, laneSignal, markSent, state);
          } finally {
            if (target.objectId) p.driver.disposeObject(target.frame, target.objectId);
          }
          state.acked = true;
        }

        const interrupt = new Promise(resolve => { p.settleInterrupt = resolve; });
        await settle({
          armed, signal: laneSignal, interrupt, short: SHORT_SETTLE.has(args.action),
          bounds: SHORT_PROBE_ACTIONS.has(args.action) ? { probeMs: 20 } : undefined,
          quiet: (ms, cap, probeElapsed) => p.driver.quiet(state.frameId ? [state.frameId] : [], ms, cap, laneSignal, probeElapsed),
          pendingRequests: () => p.devtools?.running(state.wall) ?? 0,
        }).catch(err => { if (laneSignal.aborted) throw err; });

        if (state.delivered) return null;
        if (p.dialog) return this.connection.observation.unobserved(p, args, 'DIALOG_OPEN', state, caller);

        const result = {
          action: args.action, disposition: 'executed', tabId: p.id, ref: state.ref,
          ...(state.preparation !== 'none' ? { preparation: state.preparation } : {}),
          ...(state.code ? { code: state.code } : {}),
        };
        let model;
        try { model = await this.connection.observation.perceive(p, caller, laneSignal); } catch (first) {
          if (laneSignal.aborted) throw first;
          try { model = await this.connection.observation.perceive(p, caller, laneSignal); } catch (second) {
            if (laneSignal.aborted) throw second;
            return this.connection.observation.unobserved(p, args, second.code ?? 'OBSERVE_FAILED', state, caller);
          }
        }
        return this.connection.observation.present(p, model, caller, result, {
          snapshot: args.snapshot ?? 'diff', screenshot: args.screenshot === true, value: state.value, state,
        });
      } finally {
        armed?.dispose();
        p.settleInterrupt = null;
        p.driver.actorSignal = null;
        p.driver.beforeInputDispatch = null;
        p.driver.beforeCleanupDispatch = null;
        p.actorGeneration = null;
      }
    }, signal);

    const dialog = new Promise(resolve => { dialogListener = result => resolve(result); });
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

  async #validateTarget(p, args, caller, signal, onPreparation) {
    this.connection.registry.owned(p.id, caller, signal, true);
    const entry = args.ref ? this.connection.observation.liveRef(p, args.ref) : await this.connection.observation.targetEntry(p, args.target, caller, signal);
    const frame = p.driver.frames.get(entry.frameId);
    if (!frame) this.connection.observation.staleRef(p, entry, 'is in a frame that is gone');
    await p.driver.inputReady(frame.frameId, signal);
    const inspected = await p.driver.inspectTarget(frame.frameId, entry.id, entry.documentId, signal);
    assertDescribedRef(p, entry, inspected, { refs: this.connection.refs });
    const item = p.model?.byKey.get(`${entry.frameId}:${entry.documentId}:${entry.id}`);
    const now = inspected.view ?? await p.driver.inView(frame.frameId, entry.id, entry.documentId, signal);
    const needsScroll = !now.inView || (frame.parentId && !item?.inView);
    const keepObject = args.action !== 'click';
    let resolved = null;
    if (needsScroll || keepObject) {
      resolved = await p.driver.resolveObject(frame.frameId, entry.id, entry.documentId, signal);
    }
    try {
      if (needsScroll) {
        await p.driver.prepare(frame.frameId, resolved.objectId, () => onPreparation('scrolled'),
          now.proxied ? { id: entry.id, documentId: entry.documentId } : null, signal);
        if (!keepObject) {
          p.driver.disposeObject(resolved.frame, resolved.objectId);
          resolved = null;
        }
      }
      this.connection.registry.owned(p.id, caller, signal, true);
      const point = await p.driver.pointFor(frame.frameId, entry.id, entry.documentId, signal);
      this.connection.registry.owned(p.id, caller, signal, true);
      return {
        frame: resolved?.frame ?? frame,
        entry,
        ref: entry.ref,
        objectId: resolved?.objectId ?? null,
        point,
        info: inspected.info ?? null,
      };
    } catch (error) {
      if (resolved?.objectId) p.driver.disposeObject(resolved.frame, resolved.objectId);
      throw error;
    }
  }

  async #perform(p, target, args, caller, signal, markSent, state) {
    const { frame, entry, point, objectId } = target;
    const guarded = async (type, send) => {
      if (!entry) return send();
      const armed = await p.driver.armGuard(frame.frameId, entry.id, type, entry.documentId, signal);
      if (!armed?.armed) fail('STALE_REF', `${entry.ref} was replaced before dispatch`);
      let outcome;
      try { await send(); } finally {
        outcome = await p.driver.disarmGuard(frame.frameId, type !== 'pointerdown').catch(() => null);
      }
      return outcome;
    };
    const missed = outcome => !!entry && !(outcome?.fired && outcome.inside);

    if (args.action === 'click') {
      const outcome = await guarded('pointerdown', () => p.driver.dispatchClick(point.x, point.y, { beforeDown: markSent, signal }));
      if (missed(outcome)) state.code = 'TARGET_MISMATCH';
      return;
    }
    if (args.action === 'scroll') {
      const dx = args.deltaX ?? 0, dy = args.deltaY ?? 0;
      if (!entry) {
        await p.driver.send('Page.dispatchWheelEvent', {
          x: point.x, y: point.y, deltaX: dx, deltaY: dy, deltaZ: 0, modifiers: 0,
        }, signal, () => { this.connection.registry.owned(p.id, caller, signal, true); markSent(); });
        return;
      }
      await p.driver.callOn(frame, objectId, `function(dx, dy){
        let el = this;
        if (!el || !el.isConnected || el.matches('iframe,frame')) throw new Error('Explicit frame target required');
        while (el && el !== document.scrollingElement) {
          const style = getComputedStyle(el);
          if ((dy !== 0 && el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(style.overflowY))
            || (dx !== 0 && el.scrollWidth > el.clientWidth && /(auto|scroll)/.test(style.overflowX))) break;
          el = el.parentElement || el.getRootNode()?.host;
        }
        (el || document.scrollingElement || document.documentElement).scrollBy({ left: dx, top: dy, behavior: 'instant' });
      }`, [dx, dy], true, signal, () => { this.connection.registry.owned(p.id, caller, signal, true); markSent(); });
      return;
    }

    const info = target.info ?? await p.driver.callOn(frame, objectId, `function() {
      const s = globalThis.__independentState;
      return { connected: this.isConnected, disabled: !!this.disabled, readOnly: !!this.readOnly,
        tag: this.tagName, type: this.type, multiple: !!this.multiple, editable: this.isContentEditable,
        sensitive: !!(s && s.sensitive(this)) };
    }`, [], true, signal);
    if (!info.connected || info.disabled || info.readOnly) fail('NOT_ACTIONABLE', 'Target is replaced, disabled or readonly');

    if (args.action === 'upload') {
      if (info.tag !== 'INPUT' || info.type !== 'file' || (!info.multiple && args.files.length !== 1)) {
        fail('INVALID_UPLOAD_TARGET', 'Upload requires a matching explicit file input');
      }
      const files = await this.connection.registry.validateFiles(args.files, info.multiple);
      await p.driver.setFileInputFiles(frame.frameId, objectId, files, { beforeSend: markSent, signal });
      return;
    }
    if (args.action === 'select') {
      if (info.tag !== 'SELECT' || (!info.multiple && args.values.length !== 1)) {
        fail('INVALID_SELECT_TARGET', 'Target must be a select with matching multiplicity');
      }
      const valid = await p.driver.callOn(frame, objectId, 'function(values){return values.every(v=>Array.from(this.options).some(o=>o.value===v&&!o.disabled))}', [args.values], true, signal);
      if (!valid) fail('INVALID_OPTION', 'An exact enabled option is missing');
      await p.driver.callOn(frame, objectId, `function(values){
        if (!this.isConnected || this.disabled) throw new Error('changed');
        for (const option of this.options) option.selected = values.includes(option.value);
        for (const type of ['input', 'change']) {
          const event = this.ownerDocument.createEvent('Event');
          event.initEvent(type, true, false);
          this.dispatchEvent(event);
        }
      }`, [args.values], true, signal, () => { this.connection.registry.owned(p.id, caller, signal, true); markSent(); });
      return;
    }

    if (['fill', 'type'].includes(args.action) && !info.editable
      && !(info.tag === 'TEXTAREA' || (info.tag === 'INPUT' && !['file', 'button', 'submit', 'reset', 'checkbox', 'radio', 'hidden'].includes(info.type)))) {
      fail('INVALID_TEXT_TARGET', 'Target is not an editable text input');
    }
    const assertSensitiveInputAllowed = () => {
      if (['fill', 'type'].includes(args.action) && info.sensitive && args.text && this.connection.control.automationMode !== 'elevated') {
        fail('SENSITIVE_INPUT_REFUSED', 'Typing into sensitive fields (passwords, OTP, verification codes) requires human handoff in standard mode; clear with text:"" or enable elevated mode');
      }
    };
    assertSensitiveInputAllowed();

    const ensureFocused = async () => {
      const stillLive = await p.driver.callOn(frame, objectId, `function(){
        if (!this.isConnected || this.disabled || this.readOnly) return false;
        if (this.getRootNode().activeElement !== this) this.focus({ preventScroll: true });
        return this.isConnected && !this.disabled && !this.readOnly && this.getRootNode().activeElement === this;
      }`, [], true, signal);
      if (!stillLive) {
        await p.driver.dispatchClick(point.x, point.y, { beforeDown: markSent, signal });
      }
      this.connection.registry.owned(p.id, caller, signal, true);
    };

    if (args.action === 'press') {
      await ensureFocused();
      const outcome = await guarded('keydown', () => p.driver.dispatchKey(keys[args.key], { beforeDown: markSent, signal }));
      if (missed(outcome)) state.code = 'TARGET_MISMATCH';
      return;
    }
    const beforeSensitiveInsert = () => {
      assertSensitiveInputAllowed();
      markSent();
    };
    if (args.action === 'fill') {
      await ensureFocused();
      const clearOutcome = await guarded('keydown', () => p.driver.dispatchSelectAllDelete({
        beforeSend: () => { if (args.text) assertSensitiveInputAllowed(); markSent(); },
        signal,
      }));
      if (missed(clearOutcome)) { state.code = 'TARGET_MISMATCH'; return; }
      if (args.text) {
        assertSensitiveInputAllowed();
        await ensureFocused();
        const insOutcome = await guarded('beforeinput', () => p.driver.dispatchInsertText(args.text, { beforeSend: beforeSensitiveInsert, signal }));
        if (missed(insOutcome)) state.code = 'TARGET_MISMATCH';
      }
      return;
    }
    if (args.action === 'type' && args.text) {
      assertSensitiveInputAllowed();
      await ensureFocused();
      const insOutcome = await guarded('beforeinput', () => p.driver.dispatchInsertText(args.text, { beforeSend: beforeSensitiveInsert, signal }));
      if (missed(insOutcome)) state.code = 'TARGET_MISMATCH';
    }
  }
}
