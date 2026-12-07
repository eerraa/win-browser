import { BrowserHostError, fail } from '../../shared/contract.mjs';
import { validateTraffic } from '../../shared/fixture-traffic.mjs';
import { cancelPageInterception } from './traffic-fence.mjs';

export class FixtureTraffic {
  #sequence = 0;
  constructor(registry, endpoint) {
    this.registry = registry;
    this.endpoint = endpoint;
  }

  async execute(input, caller, signal) {
    const args = validateTraffic(input);
    if (!this.endpoint) fail('TRAFFIC_DISABLED', 'No fixture endpoint is registered');
    const page = this.registry.owned(args.tabId, caller, signal, true);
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
    if (page.trafficRule) fail('TRAFFIC_BUSY', 'Disarm the previous rule first');
    const rule = { id: 'rule' + ++this.#sequence, args, active: false, retired: false };
    page.trafficRule = rule;
    const cancelled = () => { this.invalidate(page); };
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

  async disarm(page) {
    const rule = page.trafficRule;
    if (!rule) return;
    rule.retired = true;
    clearTimeout(rule.timer);
    if (!rule.cleanup) {
      rule.cleanup = (async () => {
        await rule.setup?.catch(() => {});
        if (!page.closed) await cancelPageInterception(page.runtime.rdp, page.targetId);
        if (page.trafficRule === rule) delete page.trafficRule;
      })().catch(() => {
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
    const { body, mime, status } = rule.args;
    const headers = [{ name: 'Content-Type', value: mime + '; charset=utf-8' }, { name: 'Cache-Control', value: 'no-store' },
      { name: 'X-Content-Type-Options', value: 'nosniff' }];
    page.profile.simulatedTraffic = true;
    const modifiedBy = { ruleId: rule.id, effect: 'fulfill', outcome: 'dispatched' };
    dispatch('Network.fulfillInterceptedRequest', { status, statusText: '', headers, base64body: Buffer.from(body).toString('base64') })
      .then(() => { modifiedBy.outcome = 'fulfilled'; }, () => { modifiedBy.outcome = 'uncertain'; })
      .finally(() => { if (page.trafficRule === rule) this.invalidate(page); });
    return modifiedBy;
  }
}
