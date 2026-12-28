import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ROUTING_BASE, RoutingGate, roadTimesHealth, UPSTREAM_PER_DAY, UPSTREAM_PER_HOUR, type RoutingEnv, type GateStorage } from '../../worker/road-times';
import { createFeedClass, createRouter } from '../../worker/service';
import { ROAD_PHONE_TIMEOUT, ROAD_WORKER_DEADLINE } from '../../src/domain/nyNow';
import { NY_NOW, NY_ORIGIN, nyDataset, roadStop } from '../helpers/nyNow';

const origin = 'https://jwchr.github.io';
const settings = { ROUTING_BASE_URL: 'https://routing.example.test/prefix', ROUTING_CONTACT: 'test-operator' };
const path = 'https://worker.example.test/v1/road-times';
const requestBody = { origin: NY_ORIGIN, stops: [roadStop(1), roadStop(2), roadStop(3), roadStop(4)] };
const good = (durations: (number | null)[], distances?: (number | null)[]) => Response.json({ code: 'Ok', durations: [durations], distances: distances && [distances] });
const proxy = () => new Proxy({}, { get: () => { throw new Error('Routing must not access storage or the transit feed'); } });
const aborted = () => new DOMException('Aborted', 'AbortError');
// The gate's own storage holds only the FOSSGIS call times, under one key.
function gateState(saved?: number[]) {
  const data = new Map<string, Parameters<GateStorage['put']>[1]>(saved ? [['upstream-calls', saved]] : []);
  const storage = {
    get: vi.fn(async (key: string) => { expect(key).toBe('upstream-calls'); return data.get(key); }),
    put: vi.fn(async (key: string, value: Parameters<GateStorage['put']>[1]) => { expect(key).toBe('upstream-calls'); data.set(key, [...value]); }),
    sync: vi.fn(async () => undefined),
  };
  return { storage, data };
}

function setup(fetchImpl: typeof fetch, envPatch?: Partial<RoutingEnv>) {
  const config = { ...settings, ...envPatch };
  const gate = new RoutingGate(gateState(), config, fetchImpl);
  const forward = vi.fn((request: Request) => gate.fetch(request));
  const env = { ...config, ROUTING_GATE: { idFromName: vi.fn((name: string) => name), get: () => ({ fetch: forward }) },
    FEED: proxy(), HISTORY_ARCHIVE: proxy(), OTHER_KV: proxy() } as unknown as Parameters<ReturnType<typeof createRouter>['fetch']>[1];
  const router = createRouter(nyDataset());
  function send(body = JSON.stringify(requestBody), patch: { method?: string; from?: string | null; ip?: string; signal?: AbortSignal } = {}) {
    const { method = 'POST', from = origin, ip = '192.0.2.1', signal } = patch;
    const headers: Record<string, string> = { 'content-type': 'application/json', 'cf-connecting-ip': ip };
    if (from !== null) headers.origin = from;
    return router.fetch(new Request(path, { method, headers, body: method === 'POST' ? body : undefined, signal }), env);
  }
  return { send, forward, env, gate };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NY_NOW);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(new DOMException('Deadline', 'TimeoutError')), ms);
    return ctl.signal;
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it.each([undefined, '', '  '])('reaches the routing service on a server where the address is not set (%j)', async address => {
  const asked: string[] = [];
  const upstream = vi.fn<typeof fetch>(async url => {
    asked.push(String(url));
    return String(url).includes('routed-car') ? good([60, 60, 60, 60], [5000, 5000, 5000, 5000]) : good([]);
  });
  const { send } = setup(upstream, { ROUTING_BASE_URL: address, ROUTING_CONTACT: undefined });
  const pending = send();
  await vi.advanceTimersByTimeAsync(2_000);
  const response = await pending;
  expect(response.status).toBe(200);
  expect((await response.json() as { stops: unknown[] }).stops).toHaveLength(4);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatch(new RegExp(`^${ROUTING_BASE.replaceAll('.', '\\.')}routed-car/table/v1/driving/`));
});

it('serves browser preflight, adds shared CORS headers to success, and calls OSRM from the Durable Object', async () => {
  const calls: { url: URL; init?: RequestInit; at: number }[] = [];
  const upstream = vi.fn<typeof fetch>(async (url, init) => {
    const target = new URL(String(url));
    calls.push({ url: target, init, at: Date.now() });
    return target.pathname.includes('routed-car') ? good([61, 60, null, 0], [2414, 2414.01, 225, null]) : good([121]);
  });
  const { send, forward, env } = setup(upstream);
  const options = await send(undefined, { method: 'OPTIONS' });
  expect(options.status).toBe(204);
  expect(options.headers.get('access-control-allow-methods')?.split(', ')).toContain('POST');
  expect(options.headers.get('access-control-allow-headers')).toBe('content-type');
  const response = send();
  await vi.advanceTimersByTimeAsync(1099);
  expect(forward).toHaveBeenCalledTimes(1);
  expect(upstream).not.toHaveBeenCalled();
  expect(env.ROUTING_GATE?.idFromName).toHaveBeenCalledWith('fossgis');
  expect(forward.mock.calls[0]?.[0].headers.get('cf-connecting-ip')).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(upstream).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1099);
  expect(upstream).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  const reply = await response;
  expect(reply.status).toBe(200);
  expect(reply.headers.get('access-control-allow-origin')).toBe(origin);
  expect(reply.headers.get('vary')).toBe('Origin');
  expect(reply.headers.get('cache-control')).toBe('no-store');
  expect(calls.map(c => c.at - NY_NOW)).toEqual([1100, 2200]);
  const car = calls[0]!, foot = calls[1]!;
  expect(car.url.host).toBe('routing.example.test');
  expect(car.url.pathname).toBe('/prefix/routed-car/table/v1/driving/-74.44444,40.55555;-74.44444,40.55585;-74.44444,40.55615;-74.44444,40.55645;-74.44444,40.55675');
  expect(car.url.searchParams.get('sources')).toBe('0');
  expect(car.url.searchParams.get('destinations')).toBe('1;2;3;4');
  expect(car.url.searchParams.get('annotations')).toBe('duration,distance');
  expect(foot.url.pathname).toBe('/prefix/routed-foot/table/v1/driving/-74.44444,40.55555;-74.44444,40.55585');
  expect(foot.url.searchParams.get('destinations')).toBe('1');
  expect(foot.url.searchParams.get('annotations')).toBe('duration');
  expect(new Headers(car.init?.headers).get('user-agent')).toMatch(/^Dale\/[\d.]+ \(\+https:\/\/jwchr.github.io\/dale\/; test-operator\)$/);
  expect(new Headers(car.init?.headers).get('referer')).toBe(origin + '/dale/');
  expect(await reply.json()).toEqual({ askedAt: NY_NOW + 2200, source: 'FOSSGIS OSRM', stops: [
    { id: 'stop-1', driveMin: 2, driveMeters: 2414, driveMiles: 1.5, walkMin: 3 },
    { id: 'stop-2', driveMin: 1, driveMeters: 2414.01, driveMiles: 1.5, walkMin: null },
  ] });
});

it.each([
  ['NaN', () => ({ ...requestBody, origin: { ...NY_ORIGIN, lat: NaN } })],
  ['outside lat', () => ({ ...requestBody, origin: { ...NY_ORIGIN, lat: 38.4999 } })],
  ['outside lon', () => ({ ...requestBody, stops: [{ ...roadStop(1), lon: -71.6999 }] })],
  ['empty', () => ({ ...requestBody, stops: [] })],
  ['exceeds 40', () => ({ ...requestBody, stops: Array.from({ length: 41 }, (_, i) => roadStop(i)) })],
  ['duplicate stop', () => ({ ...requestBody, stops: [roadStop(1), roadStop(1)] })],
  ['overlong id', () => ({ ...requestBody, stops: [{ ...roadStop(1), id: 's'.repeat(65) }] })],
])('returns 400 and CORS for %s before the gate', async (_, data) => {
  const { send, forward } = setup(vi.fn());
  const reply = await send(JSON.stringify(data()));
  expect(reply.status).toBe(400);
  expect(reply.headers.get('access-control-allow-origin')).toBe(origin);
  expect(reply.headers.get('vary')).toBe('Origin');
  expect(await reply.json()).toEqual({ error: 'routing_invalid' });
  expect(forward).not.toHaveBeenCalled();
});

it.each([['Hartford', 41.764, -72.682], ['Philadelphia', 39.952, -75.164], ['Buffalo', 42.886, -78.878]])('answers for a drive around %s, as the Charge tab needs', async (_, lat, lon) => {
  const { send, forward } = setup(vi.fn<typeof fetch>(async url => good(String(url).includes('routed-car') ? [60] : [], [5000])));
  const pending = send(JSON.stringify({ ...requestBody, origin: { lat, lon }, stops: [{ ...roadStop(1), lat: lat + 0.01, lon }] }));
  await vi.advanceTimersByTimeAsync(5000);
  expect((await pending).status).toBe(200);
  expect(forward).toHaveBeenCalledTimes(1);
});

it('asks for drives only when told walk: false, and for walks with anything else', async () => {
  const asked: string[] = [];
  const { send } = setup(async url => {
    asked.push(String(url).includes('routed-car') ? 'car' : 'foot');
    return asked.at(-1) === 'car' ? good([60, 60, 60, 60], [900, 5000, 5000, 5000]) : good([600]);
  });
  const ask = async (walk?: unknown) => {
    asked.length = 0;
    const pending = send(JSON.stringify({ ...requestBody, walk }));
    await vi.advanceTimersByTimeAsync(5_000);
    const { stops } = await (await pending).json() as { stops: { driveMeters: number; walkMin: number | null }[] };
    expect(stops).toHaveLength(4);
    expect(stops[0]!.driveMeters).toBe(900);
    return stops[0]!.walkMin;
  };
  expect(await ask(false)).toBeNull();
  expect(asked).toEqual(['car']);
  for (const walk of [undefined, true, 0, 'false']) {
    expect(await ask(walk)).toBe(10);
    expect(asked).toEqual(['car', 'foot']);
  }
});

it('a drives-only question may use the last call under the hourly cap, and no more', async () => {
  const upstream = vi.fn<typeof fetch>(async () => good([60], [900]));
  const gate = new RoutingGate(gateState(Array(UPSTREAM_PER_HOUR - 1).fill(NY_NOW - 1000)), settings, upstream);
  const ask = async (walk?: false) => {
    const pending = gate.fetch(new Request('https://routing-gate.internal/', { method: 'POST',
      body: JSON.stringify({ origin: NY_ORIGIN, stops: [roadStop(1)], walk, deadline: Date.now() + ROAD_WORKER_DEADLINE }) }));
    await vi.advanceTimersByTimeAsync(3_000);
    return (await pending).status;
  };
  expect(await ask()).toBe(429);
  expect(await ask(false)).toBe(200);
  expect(await ask(false)).toBe(429);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('rejects missing or wrong origin, GET, and bodies over 8 KB with CORS and fixed error codes', async () => {
  const { send, forward } = setup(vi.fn());
  for (const [reply, status, code] of [
    [await send(undefined, { from: null }), 403, 'routing_origin'],
    [await send(undefined, { from: 'https://elsewhere.example' }), 403, 'routing_origin'],
    [await send(undefined, { method: 'GET' }), 405, 'routing_method'],
    [await send(' '.repeat(8193)), 413, 'routing_size'],
  ] as const) {
    expect(reply.status).toBe(status);
    expect(reply.headers.get('access-control-allow-origin')).toBe(origin);
    expect(reply.headers.get('vary')).toBe('Origin');
    expect(await reply.json()).toEqual({ error: code });
  }
  expect(forward).not.toHaveBeenCalled();
});

it('limits to six requests per IP per rolling minute without forwarding the IP', async () => {
  const { send, env, forward } = setup(vi.fn());
  const mocked = vi.fn(async () => Response.json({ ok: true }));
  env.ROUTING_GATE!.get = () => ({ fetch: mocked });
  for (let i = 0; i < 6; i++) expect((await send()).status).toBe(200);
  expect((await send()).status).toBe(429);
  expect((await send(undefined, { ip: '192.0.2.2' })).status).toBe(200);
  await vi.advanceTimersByTimeAsync(60_000);
  expect((await send()).status).toBe(200);
  expect(mocked).toHaveBeenCalledTimes(8);
  expect(forward).not.toHaveBeenCalled();
});

it.each(['null-foot', 'failed-foot', 'no-foot'])('handles %s and omits a missing contact entirely', async scenario => {
  const upstream = vi.fn<typeof fetch>(async (url, init) => {
    expect(new Headers(init?.headers).get('user-agent')).toMatch(/ \(\+https:\/\/jwchr.github.io\/dale\/\)$/);
    if (new URL(String(url)).pathname.includes('car')) return good([5], [scenario === 'no-foot' ? 3000 : 1000]);
    return scenario === 'failed-foot' ? new Response('private upstream content', { status: 503 }) : good([null]);
  });
  const { send } = setup(upstream, { ROUTING_CONTACT: undefined });
  const response = send(JSON.stringify({ ...requestBody, stops: requestBody.stops.slice(0, 1) }));
  await vi.advanceTimersByTimeAsync(2200);
  expect(await (await response).json()).toMatchObject({ stops: [{ id: 'stop-1', walkMin: null }] });
  expect(upstream).toHaveBeenCalledTimes(scenario === 'no-foot' ? 1 : 2);
  if (scenario === 'failed-foot') expect(console.warn).toHaveBeenCalledExactlyOnceWith('road_times_upstream_503');
});

it('runs car and foot together, rejects the second waiter, and spaces starts by the maximum of prior start plus 1.1 s and prior end', async () => {
  const starts: [string, number][] = [];
  const upstream = vi.fn<typeof fetch>(async url => {
    const foot = String(url).includes('routed-foot');
    starts.push([foot ? 'foot' : 'car', Date.now() - NY_NOW]);
    // The first car takes longer than 1.1 sec, the first foot takes 0.5 sec.
    if (starts.length <= 2) await new Promise(resolve => setTimeout(resolve, foot ? 500 : 1400));
    return foot ? good([60]) : good([60], [1000]);
  });
  const { send } = setup(upstream);
  const firstBody = JSON.stringify({ ...requestBody, stops: [roadStop(1)] });
  const first = send(firstBody);
  await vi.advanceTimersByTimeAsync(1);
  const second = send(firstBody);
  await vi.advanceTimersByTimeAsync(1);
  expect((await send(firstBody)).status).toBe(429);
  await vi.advanceTimersByTimeAsync(5000);
  expect((await first).status).toBe(200);
  expect((await second).status).toBe(200);
  expect(starts).toEqual([['car', 1100], ['foot', 2500], ['car', 3600], ['foot', 4700]]);
});

it('waits for a slow FOSSGIS answer (about 8 s per call, seen Dec 4) for both calls', async () => {
  const upstream = vi.fn<typeof fetch>(async (input, init) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(String(input).includes('routed-car') ? good([60], [1500]) : good([600])), 8000);
    init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal?.reason); }, { once: true });
  }));
  const { send } = setup(upstream);
  const answer = send(JSON.stringify({ origin: NY_ORIGIN, stops: [roadStop(1)] }));
  await vi.advanceTimersByTimeAsync(1100 + 8000 + 1100 + 8000);
  const response = await answer;
  expect(response.status).toBe(200);
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(((await response.json()) as { stops: { walkMin: number | null }[] }).stops[0]?.walkMin).toBe(10);
  // The phone waits past the Worker deadline, so it sees the Worker's answer or its 504.
  expect(ROAD_PHONE_TIMEOUT).toBeGreaterThan(ROAD_WORKER_DEADLINE);
});

it('returns 504 if a waiter reaches its deadline before it can start a FOSSGIS request', async () => {
  const upstream = vi.fn<typeof fetch>(async (_, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  }));
  const { send } = setup(upstream);
  const first = send();
  await vi.advanceTimersByTimeAsync(0);
  const second = send();
  await vi.advanceTimersByTimeAsync(ROAD_WORKER_DEADLINE);
  expect((await first).status).toBe(504);
  expect((await second).status).toBe(504);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('removes a disconnected waiter and admits the next rider without sending the cancelled location', async () => {
  const upstream = vi.fn<typeof fetch>(async () => good([60], [3000]));
  const { send } = setup(upstream);
  const body = (stop: number) => JSON.stringify({ ...requestBody, stops: [roadStop(stop)] });
  const first = send(body(1));
  await vi.advanceTimersByTimeAsync(10);
  const ctl = new AbortController();
  const disconnected = send(body(2), { signal: ctl.signal });
  await vi.advanceTimersByTimeAsync(10);
  ctl.abort(aborted());
  expect((await disconnected).status).toBe(499);
  const third = send(body(3));
  await vi.advanceTimersByTimeAsync(2200);
  expect((await first).status).toBe(200);
  expect((await third).status).toBe(200);
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(String(upstream.mock.calls[1]![0])).toContain('-74.44444,40.55645');
});

it.each(['upstream', 'redirect', 'answer', 'throw'])('returns 503 for %s without coordinates in the error or logs', async kind => {
  const upstream = vi.fn<typeof fetch>(async () => {
    if (kind === 'throw') throw new Error('Coordinates: -74.44444,40.55555');
    if (kind === 'redirect') return new Response(null, { status: 302, headers: { location: 'https://example.invalid/-74.44444,40.55555' } });
    return kind === 'upstream' ? new Response('-74.44444,40.55555', { status: 503 }) : good([60, null], [1000]);
  });
  const { send } = setup(upstream);
  const response = send();
  await vi.advanceTimersByTimeAsync(1100);
  const reply = await response;
  expect(reply.status).toBe(503);
  expect(reply.headers.get('access-control-allow-origin')).toBe(origin);
  expect(reply.headers.get('vary')).toBe('Origin');
  expect(await reply.json()).toEqual({ error: 'routing_unavailable' });
  expect(console.warn).toHaveBeenCalledExactlyOnceWith({
    upstream: 'road_times_upstream_503', redirect: 'road_times_upstream_302', answer: 'road_times_upstream_bad_answer', throw: 'road_times_upstream_failed',
  }[kind]);
  // Workers at Dale's compatibility date reject redirect: 'error'; 'manual' hands back the 3xx, which is refused.
  expect(upstream.mock.calls[0]?.[1]?.redirect).toBe('manual');
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('fails closed at the hourly and daily FOSSGIS call caps without calling upstream, then reopens', async () => {
  let clock = NY_NOW;
  const upstream = vi.fn<typeof fetch>(async () => good([60], [5000]));
  const gate = new RoutingGate(gateState(), settings, upstream, () => clock);
  const search = async () => {
    clock += 2000;
    const body = JSON.stringify({ origin: NY_ORIGIN, stops: [roadStop(1)], deadline: clock + 7000 });
    const answer = gate.fetch(new Request('https://routing-gate.internal/', { method: 'POST', body }));
    await vi.advanceTimersByTimeAsync(1100);
    return (await answer).status;
  };
  for (let i = 0; i < UPSTREAM_PER_HOUR - 1; i++) expect(await search()).toBe(200);
  expect(await search()).toBe(429);
  expect(upstream).toHaveBeenCalledTimes(UPSTREAM_PER_HOUR - 1);
  clock += 60 * 60_000;
  expect(await search()).toBe(200);
  // Spread the rest of the day's calls under the hourly cap until the daily cap closes.
  let calls = UPSTREAM_PER_HOUR;
  while (calls < UPSTREAM_PER_DAY - 1) {
    if (calls % (UPSTREAM_PER_HOUR - 2) === 0) clock += 60 * 60_000;
    expect(await search()).toBe(200);
    calls++;
  }
  clock += 60 * 60_000;
  expect(await search()).toBe(429);
  expect(upstream).toHaveBeenCalledTimes(UPSTREAM_PER_DAY - 1);
  clock += 24 * 60 * 60_000;
  expect(await search()).toBe(200);
}, 20_000);

it('keeps the FOSSGIS call caps across a gate restart, and fails closed when its storage fails', async () => {
  let clock = NY_NOW;
  const upstream = vi.fn<typeof fetch>(async () => good([60], [5000]));
  const search = async (gate: RoutingGate) => {
    clock += 2000;
    const body = JSON.stringify({ origin: NY_ORIGIN, stops: [roadStop(1)], deadline: clock + 7000 });
    const answer = gate.fetch(new Request('https://routing-gate.internal/', { method: 'POST', body }));
    await vi.advanceTimersByTimeAsync(1100);
    return (await answer).status;
  };
  // A search is saved before its FOSSGIS call; a fresh gate (restart) on the same storage counts it.
  const state = gateState();
  expect(await search(new RoutingGate(state, settings, upstream, () => clock))).toBe(200);
  expect(state.data.get('upstream-calls')).toHaveLength(1);
  const restarted = gateState(Array.from({ length: UPSTREAM_PER_HOUR - 2 }, () => clock - 60_000).concat(state.data.get('upstream-calls')!.filter((value): value is number => typeof value === 'number')));
  expect(await search(new RoutingGate(restarted, settings, upstream, () => clock))).toBe(429);
  const health = new Request(new URL('/health', path));
  const read = (store: typeof restarted) => new RoutingGate(store, settings, upstream, () => clock).fetch(health).then(res => res.json());
  expect(await read(restarted)).toEqual({ lastRefusal: { reason: 'hourly-cap', at: clock } });
  const daily = gateState(Array.from({ length: UPSTREAM_PER_DAY - 1 }, () => clock - 2 * 3_600_000));
  expect(await search(new RoutingGate(daily, settings, upstream, () => clock))).toBe(429);
  expect(await read(daily)).toEqual({ lastRefusal: { reason: 'daily-cap', at: clock } });
  const gate = new RoutingGate(daily, settings, upstream, () => clock);
  const Feed = createFeedClass(nyDataset(), upstream, () => clock);
  const worker = new Feed({
    storage: { get: async () => undefined, put: async () => {} },
    blockConcurrencyWhile: async fn => fn(),
  }, { ROUTING_GATE: { idFromName: () => 'gate', get: () => gate } } as never);
  const publicAnswer = await worker.fetch(new Request(new URL('/v1/collection', path))).then(res => res.json());
  expect(publicAnswer.limits.roadTimes).toEqual({ lastRefusal: { reason: 'daily-cap', at: clock } });
  // A gate that errors or cannot be reached is not reported as fine. No gate at all is.
  const readGate = (answer: () => Promise<Response>) => roadTimesHealth({ ROUTING_GATE: { idFromName: () => 'gate', get: () => ({ fetch: answer }) } });
  for (const answer of [async () => new Response(null, { status: 500 }), async () => { throw new Error('gate down'); }])
    expect(await readGate(answer)).toEqual({ lastRefusal: null, unavailable: true });
  expect(await roadTimesHealth({})).toEqual({ lastRefusal: null });
  expect(upstream).toHaveBeenCalledTimes(1);
  // Saved times older than a day no longer count.
  const old = gateState(Array.from({ length: UPSTREAM_PER_DAY }, () => clock - 25 * 60 * 60_000));
  expect(await search(new RoutingGate(old, settings, upstream, () => clock))).toBe(200);
  expect(upstream).toHaveBeenCalledTimes(2);
  // Storage that cannot be read or written: no FOSSGIS call.
  const unreadable = gateState();
  unreadable.storage.get.mockRejectedValue(new Error('storage down'));
  expect(await search(new RoutingGate(unreadable, settings, upstream, () => clock))).toBe(503);
  const unwritable = gateState();
  unwritable.storage.put.mockRejectedValue(new Error('storage down'));
  expect(await search(new RoutingGate(unwritable, settings, upstream, () => clock))).toBe(503);
  expect(upstream).toHaveBeenCalledTimes(2);
  // Car saved and answered, then the foot save fails: 503, not a car-only answer, and no foot call.
  const walkable = vi.fn<typeof fetch>(async () => good([60], [1500]));
  const footUnwritable = gateState();
  footUnwritable.storage.put.mockImplementation(async () => { if (footUnwritable.storage.put.mock.calls.length > 1) throw new Error('storage down'); });
  const body = JSON.stringify({ origin: NY_ORIGIN, stops: [roadStop(1)], deadline: clock + ROAD_WORKER_DEADLINE });
  const answer = new RoutingGate(footUnwritable, settings, walkable, () => clock).fetch(new Request('https://routing-gate.internal/', { method: 'POST', body }));
  await vi.advanceTimersByTimeAsync(5000);
  expect((await answer).status).toBe(503);
  expect(footUnwritable.storage.put).toHaveBeenCalledTimes(2);
  expect(walkable).toHaveBeenCalledOnce();
  expect(String(walkable.mock.calls[0]![0])).toContain('routed-car');
});

it('a failed save leaves no phantom call: the same gate counts only real calls after storage recovers', async () => {
  const upstream = vi.fn<typeof fetch>(async () => good([60], [5000]));
  const state = gateState();
  state.storage.put.mockRejectedValueOnce(new Error('storage down'));
  const gate = new RoutingGate(state, settings, upstream);
  const search = async () => {
    const body = JSON.stringify({ origin: NY_ORIGIN, stops: [roadStop(1)], deadline: Date.now() + ROAD_WORKER_DEADLINE });
    const answer = gate.fetch(new Request('https://routing-gate.internal/', { method: 'POST', body }));
    await vi.advanceTimersByTimeAsync(5000);
    return (await answer).status;
  };
  expect(await search()).toBe(503);
  expect(upstream).not.toHaveBeenCalled();
  expect(await search()).toBe(200);
  expect(upstream).toHaveBeenCalledOnce();
  expect(state.data.get('upstream-calls')).toHaveLength(1);
});

it.each(['put', 'sync'] as const)('spaces FOSSGIS calls from the real start even when the car call\'s %s takes 1.5 s', async step => {
  const starts: number[] = [];
  const upstream = vi.fn<typeof fetch>(async url => {
    starts.push(Date.now() - NY_NOW);
    return String(url).includes('routed-car') ? good([60], [1000]) : good([60]);
  });
  const state = gateState();
  // Only the first save (or flush) is slow, so the foot call could otherwise start right after the car call.
  const pause = (first: boolean) => first ? new Promise(resolve => setTimeout(resolve, 1500)) : Promise.resolve();
  if (step === 'put') {
    state.storage.put.mockImplementation(async (key, value) => {
      await pause(state.storage.put.mock.calls.length === 1);
      state.data.set(key, [...value]);
    });
  } else {
    state.storage.sync.mockImplementation(async () => { await pause(state.storage.sync.mock.calls.length === 1); return undefined; });
  }
  const gate = new RoutingGate(state, settings, upstream);
  const deadline = NY_NOW + ROAD_WORKER_DEADLINE;
  const body = JSON.stringify({ origin: NY_ORIGIN, stops: [roadStop(1)], deadline });
  const answer = gate.fetch(new Request('https://routing-gate.internal/', { method: 'POST', body }));
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await answer).status).toBe(200);
  expect(starts).toHaveLength(2);
  expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(1100);
  expect(state.storage.sync).toHaveBeenCalledTimes(2);
  // Each saved call is kept until at least its real start, so the rolling hour never drops it early.
  const saved = state.data.get('upstream-calls')!;
  expect(saved).toHaveLength(2);
  saved.forEach((time, i) => expect(time).toBeGreaterThanOrEqual(NY_NOW + starts[i]!));
});
