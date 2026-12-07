import { BrowserHostError, fail } from '../../shared/contract.mjs';
import { validateTraffic } from '../../shared/fixture-traffic.mjs';
import { sendFixture } from './fixture-replay.mjs';
import { cancelPageInterception, fixtureResponseHeld, throttleFixtureDownload, watchFixtureResponse } from './traffic-fence.mjs';

export class FixtureTraffic {
  #sequence = 0;
  #scripts = 0;
  constructor(registry, endpoint) {
    this.registry = registry;
    this.endpoint = endpoint;
  }

  async runScript(run) {
    if ([...this.registry.pages.values()].some(page => page.trafficRule?.args.effect === 'break')) {
      fail('TRAFFIC_BUSY', 'Disarm the fixture breakpoint before running a script');
    }
    this.#scripts++;
    try { return await run(); } finally { this.#scripts--; }
  }

  async execute(input, caller, signal) {
    const args = validateTraffic(input);
    if (!this.endpoint) fail('TRAFFIC_DISABLED', 'No fixture endpoint is registered');
    const page = this.registry.owned(args.tabId, caller, signal, true);
    if (args.action === 'resolve') {
      const rule = page.trafficRule;
      if (rule?.id !== args.ruleId || rule.retired || !rule.held || rule.args.effect !== 'break') {
        fail('TRAFFIC_NOT_HELD', 'No matching unresolved fixture breakpoint', { requestedInputDispatched: false });
      }
      if (rule.args.phase === 'response') {
        if (!['edit', 'continue'].includes(args.effect)) fail('INVALID_ARGUMENT', 'Resolve the original response with edit or continue');
        const { action, tabId, ruleId, effect, ...fields } = args;
        try {
          await this.disarm(page, effect === 'edit' ? fields : null, signal);
        } catch (error) {
          if (effect === 'edit') fail('TRAFFIC_UNCERTAIN', 'Fixture edit or release is unconfirmed', { replaySafe: false });
          throw error;
        }
        if (effect === 'edit' && ['released', 'declined', 'withdrawn'].includes(rule.mark.outcome)) {
          fail('TRAFFIC_EDIT_DECLINED', 'The fixture did not accept the requested edits');
        }
        if (rule.mark.outcome === 'uncertain') fail('TRAFFIC_UNCERTAIN', 'Original response disposition is unconfirmed', { replaySafe: false });
        return { tabId: page.id, ruleId: rule.id, outcome: rule.mark.outcome };
      }
      if (args.effect === 'edit') fail('INVALID_ARGUMENT', 'An edit requires a held original response');
      await this.#resolve(page, rule, args);
      return { tabId: page.id, ruleId: rule.id, outcome: rule.mark.outcome };
    }
    if (args.action === 'disarm') {
      await this.disarm(page);
      return { tabId: page.id, armed: false };
    }
    if (!page.profile.temporary || page.driver.rootFrame()?.origin !== this.endpoint.origin) {
      fail('TRAFFIC_SCOPE', 'Open the registered fixture in a temporary session');
    }
    if ([...this.registry.pages.values()].some(q => q.profile === page.profile && !q.closed && q.presentation.mode !== 'automation')) {
      fail('PRIVATE_HANDOFF', 'Fixture session is under human control');
    }
    if (!page.runtime.rdp?.connected || page.dialog || page.trafficWorkerSeen) {
      fail('TRAFFIC_UNAVAILABLE', 'A connected top-level fixture document with unambiguous request ownership is required');
    }
    if (args.action === 'send') return sendFixture(page, args, caller, signal, this.registry, this.endpoint);
    if (page.fixtureSend) fail('TRAFFIC_BUSY', 'A fixture send is pending');
    if (args.effect === 'break' && this.#scripts) fail('TRAFFIC_BUSY', 'A script is running');
    if (page.trafficRule) fail('TRAFFIC_BUSY', 'Disarm the previous rule first');
    const rule = { id: 'rule' + ++this.#sequence, args, active: false, retired: false, ownerSignal: caller.signal };
    page.trafficRule = rule;
    const cancelled = () => { this.invalidate(page); };
    rule.onOwnerEnd = () => this.invalidate(page);
    caller.signal.addEventListener('abort', rule.onOwnerEnd, { once: true });
    signal?.addEventListener('abort', cancelled, { once: true });
    try {
      rule.setup = (async () => {
        await cancelPageInterception(page.runtime.rdp, page.targetId);
        this.registry.owned(page.id, caller, signal, true);
        if (rule.retired) fail('TRAFFIC_CANCELLED', 'Fixture changed during setup');
        await page.runtime.proc.send('Network.setRequestInterception', { enabled: true }, page.sessionId);
      })();
      await rule.setup;
      this.registry.owned(page.id, caller, signal, true);
      if (rule.retired) fail('TRAFFIC_CANCELLED', 'Fixture changed during setup');
      rule.active = true;
      rule.expiresAt = Date.now() + 30000;
      rule.timer = setTimeout(cancelled, 30000);
      rule.timer.unref();
      return { tabId: page.id, ruleId: rule.id, armed: true, matches: 1, expiresMs: 30000 };
    } catch (error) {
      await this.disarm(page);
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancelled);
    }
  }

  invalidate(page) {
    if (page.trafficRule) this.disarm(page).catch(() => {});
  }

  async disarm(page, edit = null, signal) {
    const rule = page.trafficRule;
    if (!rule) return;
    rule.pendingEdit = edit;
    if (!rule.retired) rule.outcomeAtRetirement = rule.mark?.outcome;
    rule.retired = true;
    rule.ownerSignal.removeEventListener('abort', rule.onOwnerEnd);
    clearTimeout(rule.timer);
    clearTimeout(rule.delay);
    if (!rule.cleanup) {
      rule.cleanup = (async () => {
        await rule.setup?.catch(() => {});
        const apply = rule.pendingEdit && !rule.ownerSignal.aborted && !signal?.aborted && page.visible && page.connected
          && !page.paused && page.presentation.mode === 'automation' ? rule.pendingEdit : null;
        rule.pendingEdit = null;
        if (apply && !page.closed) {
          rule.mark.edits = Object.keys(apply).join(',');
          if (apply.status !== undefined) rule.mark.requestedStatus = apply.status;
          if (apply.body !== undefined) rule.mark.bodyBytes = Buffer.byteLength(apply.body);
          rule.mark.outcome = 'dispatched';
        }
        const [result] = await Promise.all([
          !page.closed && cancelPageInterception(page.runtime.rdp, page.targetId, rule.responseId, apply),
          rule.responseSetup?.catch(() => {}),
        ]);
        if (rule.responseId) {
          if (['edited', 'uncertain', 'released', 'declined'].includes(result)) rule.mark.outcome = result;
          else if (page.closed || result === 'gone') rule.mark.outcome = rule.mark.edits ? 'uncertain' : 'withdrawn';
          else if (rule.held) rule.mark.outcome = 'uncertain';
          else if (rule.outcomeAtRetirement === 'waiting') rule.mark.outcome = 'withdrawn';
          else if (rule.outcomeAtRetirement === 'passed') rule.mark.outcome = 'passed';
        } else if (rule.held && rule.mark) rule.mark.outcome = 'cancelled';
        if (page.trafficRule === rule) delete page.trafficRule;
      })().catch(() => {
        if ((rule.held || rule.responseId) && rule.mark) rule.mark.outcome = 'uncertain';
        rule.cleanup = null;
        throw new BrowserHostError('TRAFFIC_CLEANUP_UNCONFIRMED', 'Fixture cancellation is unconfirmed');
      });
    }
    await rule.cleanup;
  }

  request(page, params) {
    if (!this.endpoint || !params.isIntercepted) return;
    const rule = page.trafficRule;
    const dispatch = (method, details = {}) => page.runtime.proc.send(method, { requestId: params.requestId, ...details }, page.sessionId);
    if (!rule || rule.retired || !page.visible || !page.connected || page.paused || page.presentation.mode !== 'automation') {
      dispatch('Network.abortInterceptedRequest', { errorCode: 'NS_BINDING_ABORTED' }).catch(() => {});
      return;
    }
    const matches = rule.active && !params.redirectedFrom && params.method === 'GET' && params.url === this.endpoint.href
      && params.frameId === page.driver.rootFrameId && page.driver.rootFrame()?.origin === this.endpoint.origin
      && ['TYPE_FETCH', 'TYPE_XMLHTTPREQUEST'].includes(params.cause) && !page.trafficWorkerSeen;
    if (!matches) {
      dispatch('Network.resumeInterceptedRequest').catch(() => this.invalidate(page));
      return;
    }
    rule.active = false;
    page.profile.simulatedTraffic = true;
    rule.held = params.requestId;
    rule.mark = { ruleId: rule.id, effect: rule.args.effect, outcome: 'held' };
    if (rule.args.phase === 'response') {
      rule.responseId = params.requestId;
      rule.held = null;
      rule.mark.phase = 'response';
      rule.mark.outcome = 'waiting';
      rule.responseSetup = watchFixtureResponse(page.runtime.rdp, page.targetId, params.requestId, this.endpoint.href, rule.expiresAt);
      rule.responseSetup.catch(() => {
        if (rule.retired) return;
        rule.mark.outcome = 'uncertain';
        if (page.trafficRule === rule) this.invalidate(page);
      });
    } else if (rule.args.effect === 'throttle') {
      rule.throttled = rule.held;
      rule.held = null;
      rule.mark.bytesPerSecond = rule.args.bytesPerSecond;
      rule.mark.outcome = 'dispatched';
      throttleFixtureDownload(page.runtime.rdp, page.targetId, params.requestId, this.endpoint.href, rule.args.bytesPerSecond)
        .then(() => { rule.mark.outcome = 'throttled'; }, () => { rule.mark.outcome = 'uncertain'; this.invalidate(page); });
    } else if (rule.args.effect === 'break') {
      this.registry.signal(page, { kind: 'state', state: 'fixture request held ' + rule.id });
      page.settleInterrupt?.('fixture-breakpoint');
    } else if (rule.args.effect === 'delay') {
      rule.delay = setTimeout(() => {
        if (!rule.retired && page.trafficRule === rule) this.#resolve(page, rule, { effect: 'continue' }).catch(() => {});
      }, rule.args.delayMs);
    } else {
      this.#resolve(page, rule, rule.args).catch(() => {});
    }
    return rule.mark;
  }

  async response(page, requestId) {
    const rule = page.trafficRule;
    if (!rule || rule.retired || rule.responseId !== requestId) return;
    try {
      await rule.responseSetup;
      if (rule.retired) return;
      const held = await fixtureResponseHeld(page.runtime.rdp, page.targetId, requestId);
      if (rule.retired || page.trafficRule !== rule) return;
      if (!held) {
        rule.mark.outcome = 'passed';
        await this.disarm(page);
        return;
      }
      rule.held = requestId;
      rule.mark.outcome = 'held';
      this.registry.signal(page, { kind: 'state', state: 'fixture response held ' + rule.id });
      page.settleInterrupt?.('fixture-breakpoint');
    } catch {
      rule.mark.outcome = 'uncertain';
      if (page.trafficRule === rule) this.invalidate(page);
    }
  }

  async #resolve(page, rule, args) {
    if (rule.retired || rule.ownerSignal.aborted || page.closed || !page.connected || !page.visible
      || page.paused || page.presentation.mode !== 'automation') {
      await this.disarm(page);
      fail('TRAFFIC_CANCELLED', 'The held fixture request was withdrawn', { requestedInputDispatched: false });
    }
    const requestId = rule.held;
    rule.held = null;
    const details = { requestId };
    let method, outcome;
    switch (args.effect) {
      case 'continue':
        method = 'Network.resumeInterceptedRequest';
        outcome = 'continued';
        break;
      case 'close':
        method = 'Network.abortInterceptedRequest';
        details.errorCode = 'NS_BINDING_ABORTED';
        outcome = 'cancelled';
        break;
      case 'fulfill':
        method = 'Network.fulfillInterceptedRequest';
        Object.assign(details, { status: args.status, statusText: '', base64body: Buffer.from(args.body).toString('base64'),
          headers: [{ name: 'Content-Type', value: args.mime + '; charset=utf-8' },
            { name: 'Cache-Control', value: 'no-store' }, { name: 'X-Content-Type-Options', value: 'nosniff' }] });
        outcome = 'fulfilled';
        break;
    }
    rule.mark.outcome = 'dispatched';
    try {
      await page.runtime.proc.send(method, details, page.sessionId);
      rule.mark.outcome = outcome;
    } catch {
      rule.mark.outcome = 'uncertain';
      throw new BrowserHostError('TRAFFIC_UNCERTAIN', 'Fixture disposition is unconfirmed; do not repeat it', { replaySafe: false });
    } finally {
      if (page.trafficRule === rule) await this.disarm(page);
    }
  }
}
