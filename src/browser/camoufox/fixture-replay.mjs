import { randomUUID } from 'node:crypto';
import { fail } from '../../shared/contract.mjs';

const replayHeader = 'x-wb-fixture-read';
const matches = (params, page, endpoint) => params.url === endpoint.href
  && !params.redirectedFrom && params.postData === undefined && params.frameId === page.driver.rootFrameId
  && ['TYPE_FETCH', 'TYPE_XMLHTTPREQUEST'].includes(params.cause) && page.driver.rootFrame()?.origin === endpoint.origin;

export function fixtureSource(page, params, endpoint) {
  if (!endpoint || !page.profile.temporary || page.trafficWorkerSeen || page.paused
    || page.presentation.mode !== 'automation' || !matches(params, page, endpoint)) return;
  const token = params.headers?.find(h => h.name.toLowerCase() === replayHeader);
  if (token) {
    const send = page.fixtureSend;
    if (!send || send.token !== token.value || send.method !== params.method || send.seen) return;
    send.seen = true;
    return { replayOf: send.from };
  }
  if (params.method !== 'GET' || params.headers?.some(h => /^(?:authorization|proxy-authorization|cookie|x-api-key)$/i.test(h.name))) return;
  return { fixtureEpoch: page.fixtureEpoch ?? 0 };
}

export async function sendFixture(page, args, caller, signal, registry, endpoint) {
  const connection = registry.connection;
  const epoch = page.fixtureEpoch ?? 0;
  const check = () => {
    registry.owned(page.id, caller, signal, true);
    if (page.trafficRule || page.dialog || page.trafficWorkerSeen || page.driver.rootFrame()?.origin !== endpoint.origin
      || (page.fixtureEpoch ?? 0) !== epoch) fail('TRAFFIC_SCOPE', 'Fixture document changed or is busy');
    if ([...registry.pages.values()].some(tab => tab.profile === page.profile && !tab.closed && tab.presentation.mode !== 'automation')) {
      fail('PRIVATE_HANDOFF', 'Fixture session is under human control');
    }
    page.devtools.assertFixtureSource(args.from, epoch, args.method);
  };
  check();
  if (page.fixtureSend) fail('TRAFFIC_BUSY', 'A fixture send is pending');
  page.fixtureReads ??= new Set();
  if (page.fixtureReads.has(args.from) || page.fixtureReads.size >= 16) fail('TRAFFIC_SPENT', 'This fixture read was consumed or the tab reached its send limit');
  const send = { from: args.from, method: args.method, token: randomUUID(), dispatched: false, seen: false };
  page.fixtureSend = send;
  try {
    return await connection.queue.run(page.id, async laneSignal => {
      const { frame, contextId } = await page.driver.evaluationContext(null, 'isolated', laneSignal);
      await connection.observation.assertNoSensitive(page, frame.frameId, laneSignal);
      check();
      const options = { method: args.method, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { Accept: args.accept, [replayHeader]: send.token } };
      if (args.language) options.headers['Accept-Language'] = args.language;
      const expression = `fetch(${JSON.stringify(endpoint.href)},${JSON.stringify(options)}).then(r => r.status)`;
      const status = await page.driver.evaluateUser(frame, contextId, expression, 'isolated', () => {
        laneSignal.throwIfAborted();
        if (page.fixtureSend !== send) fail('TRAFFIC_CANCELLED', 'Fixture send was cancelled');
        check();
        page.fixtureReads.add(args.from);
        page.profile.simulatedTraffic = true;
        send.dispatched = true;
      }, laneSignal);
      check();
      if (!Number.isInteger(status) || !send.seen) fail('TRAFFIC_UNCERTAIN', 'Fixture response could not be attributed');
      return { tabId: page.id, replayOf: args.from, status, disposition: 'executed', replaySafe: false };
    }, signal ?? caller.signal);
  } catch (error) {
    if (send.dispatched) fail('TRAFFIC_UNCERTAIN', 'Fixture read was dispatched; do not repeat it', { replaySafe: false });
    throw error;
  } finally {
    if (page.fixtureSend === send) delete page.fixtureSend;
  }
}
