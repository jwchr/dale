import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { useLiveDepartures } from '../../src/ui/useLiveDepartures';
import { Stats } from '../../src/ui/Stats';
import { DataUsage } from '../../src/ui/DataUsage';
import { CommuteChanges } from '../../src/ui/CommuteChanges';
import { PabtBoard } from '../../src/ui/PabtBoard';
import { useLiveBus } from '../../src/ui/useLiveBus';
import { useLiveRail } from '../../src/ui/useLiveRail';
import { createBusSession, reduceBusSession, type BusSessionEvent } from '../../src/domain/busLock';
import { departuresOn } from '../../src/domain/schedule';
import { NyNow } from '../../src/ui/NyNow';
import { loadNyLive, loadNyRoads } from '../../src/data/nyNow';
import { NY_NOW, NY_ORIGIN, nyDataset, nyTrip, roadTime } from '../helpers/nyNow';
import { strings } from '../../src/ui/i18n';
import { departureEvidence, type DepartureRequest } from '../../src/domain/liveDepartures';
import { LIVE_SOURCE, type LiveBusSnapshot } from '../../src/domain/liveBus';
import type { CommuteChange } from '../../src/domain/commuteChanges';
import { liveDataset, NOW } from '../helpers/liveBus';

const hooks = vi.hoisted(() => ({
  index: 0,
  slots: [] as unknown[],
  effects: [] as (() => void)[],
  cleanups: new Map<number, () => void>(),
}));
vi.mock('../../src/data/nyNow', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/data/nyNow')>(),
  loadNyLive: vi.fn(),
  loadNyRoads: vi.fn(),
}));
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useId: () => 'test-id',
  useRef: (initial: unknown) => {
    const i = hooks.index++;
    return hooks.slots[i] ??= { current: initial };
  },
  useState: (initial: unknown) => {
    const i = hooks.index++;
    if (!(i in hooks.slots)) hooks.slots[i] = typeof initial === 'function' ? initial() : initial;
    return [hooks.slots[i], (next: unknown) => {
      hooks.slots[i] = typeof next === 'function' ? next(hooks.slots[i]) : next;
    }];
  },
  useMemo: (factory: () => unknown, deps: unknown[]) => {
    const i = hooks.index++;
    const prev = hooks.slots[i] as { deps: unknown[]; value: unknown } | undefined;
    if (prev && deps.every((dep, j) => Object.is(dep, prev.deps[j]))) return prev.value;
    const value = factory();
    hooks.slots[i] = { deps, value };
    return value;
  },
  useLayoutEffect: (effect: () => void) => effect(),
  useEffect: (effect: () => (() => void) | undefined, deps?: unknown[]) => {
    const i = hooks.index++;
    const prev = hooks.slots[i] as unknown[] | undefined;
    if (prev && deps?.every((dep, j) => Object.is(dep, prev[j]))) return;
    hooks.slots[i] = deps;
    hooks.effects.push(() => {
      hooks.cleanups.get(i)?.();
      hooks.cleanups.delete(i);
      const cleanup = effect();
      if (cleanup) hooks.cleanups.set(i, cleanup);
    });
  },
}));

function render<T>(component: () => T) {
  hooks.index = 0;
  const view = component();
  for (const effect of hooks.effects.splice(0)) effect();
  return view;
}

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [node, ...elements(node.props.children)];
}

function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return text(node.props.children);
  return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
}

class Visibility extends EventTarget {
  visibilityState = 'visible';
  change(state: string) {
    this.visibilityState = state;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

const api = 'https://dale.example.test';
let doc: Visibility;
beforeEach(() => {
  hooks.slots = [];
  doc = new Visibility();
  vi.stubGlobal('document', doc);
  vi.useFakeTimers();
});
function unmount() {
  for (const cleanup of hooks.cleanups.values()) cleanup();
  hooks.cleanups.clear();
  hooks.slots = [];
}
afterEach(() => {
  unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const completed = () => vi.advanceTimersByTimeAsync(0);

const skewFeed = { state: 'ok' as const, timestamp: NOW - 20_000 };
const busPacket: LiveBusSnapshot = {
  v: 1, source: LIVE_SOURCE, feedVersion: liveDataset.meta.feedVersion, tripInstanceId: 'T1@20261104',
  receivedAt: NOW, vehicles: skewFeed, updates: skewFeed, predictions: [], skippedStops: [],
  observations: [{ tripInstanceId: 'T1@20261104', vehicleId: 'test-bus', observedAt: NOW - 20_000, lat: 40, lon: -74 }],
};

it.each([180_000, -300_000])('keeps the exact bus available with a phone clock offset of %i ms', async offset => {
  const phoneNow = NOW + offset;
  vi.setSystemTime(phoneNow);
  const dep = departuresOn(liveDataset, { stopId: '2', date: '20261104' }).find(dep => dep.tripInstanceId === busPacket.tripInstanceId)!;
  const session = createBusSession(dep, phoneNow - 60_000);
  const onEvent = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(busPacket, { headers: { 'x-dale-answered-at': String(NOW) } })));
  const read = () => render(() => useLiveBus(liveDataset, session, api, phoneNow, onEvent));
  read();
  await completed();
  expect(read()?.state).toBe('available');
  expect(onEvent).toHaveBeenCalledWith({ type: 'feed_status', state: 'ok', tripInstanceId: dep.tripInstanceId, now: phoneNow });
  expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({
    type: 'observation', source: 'official', receivedAt: phoneNow,
    obs: expect.objectContaining({ vehicleId: 'test-bus', observedAt: phoneNow - 20_000 }),
  }));
});

it('keeps one GPS fix in the lock history when a later poll has a different network delay', async () => {
  const offset = -300_000;
  const phoneNow = NOW + offset;
  vi.setSystemTime(phoneNow);
  const dep = departuresOn(liveDataset, { stopId: '2', date: '20261104' }).find(dep => dep.tripInstanceId === busPacket.tripInstanceId)!;
  let session = createBusSession(dep, phoneNow - 60_000);
  const onEvent = (event: BusSessionEvent) => { session = reduceBusSession(session, event); };
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json(busPacket, { headers: { 'x-dale-answered-at': String(NOW) } }))
    .mockResolvedValueOnce(Response.json({ ...busPacket, receivedAt: NOW + 29_000 }, { headers: { 'x-dale-answered-at': String(NOW + 29_000) } })));
  const read = () => render(() => useLiveBus(liveDataset, session, api, Date.now(), onEvent));
  read();
  await completed();
  expect(session.lock.status).toBe('tracked');
  read();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read()?.state).toBe('available');
  expect(session.history.map(point => point.observedAt)).toEqual([phoneNow - 20_000]);
});

const skewQuery: DepartureRequest = { tripId: 'T1', serviceDate: '20261104', stopIndex: 1, toStopIndex: 2 };
const skewBatch = {
  v: 1, source: LIVE_SOURCE, feedVersion: liveDataset.meta.feedVersion, receivedAt: NOW, vehicles: skewFeed, updates: skewFeed,
  items: [{ query: skewQuery, updatedAt: skewFeed.timestamp, gpsObservedAt: skewFeed.timestamp, gps: busPacket.observations[0],
    departure: { stopIndex: 1, at: NOW + 60_000, observedAt: skewFeed.timestamp, kind: 'departure' } }],
};

it.each([180_000, -300_000])('uses the right prediction and GPS ages on the departure board at %i ms skew', async offset => {
  const phoneNow = NOW + offset;
  vi.setSystemTime(phoneNow);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(skewBatch, { headers: { 'x-dale-answered-at': String(NOW) } })));
  const read = () => render(() => useLiveDepartures(liveDataset, [skewQuery], api, phoneNow));
  read();
  await completed();
  const batch = read()?.batch;
  expect(departureEvidence(batch, batch?.items[0], phoneNow)).toMatchObject({
    kind: 'live', gpsObservedAt: phoneNow - 20_000,
    boarding: { at: phoneNow + 60_000, observedAt: phoneNow - 20_000 },
  });
});

it.each([180_000, -300_000])('keeps a five-minute-old departure answer stale at %i ms skew', async offset => {
  const phoneNow = NOW + offset;
  vi.setSystemTime(phoneNow);
  const old = structuredClone(skewBatch);
  old.receivedAt -= 300_000;
  old.vehicles = old.updates = { state: 'ok', timestamp: old.receivedAt - 20_000 };
  const item = old.items[0]!;
  item.updatedAt = item.gpsObservedAt = item.departure.observedAt = old.updates.timestamp;
  if (item.gps) item.gps.observedAt = item.gpsObservedAt;
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(old, { headers: { 'x-dale-answered-at': String(NOW) } })));
  const read = () => render(() => useLiveDepartures(liveDataset, [skewQuery], api, phoneNow));
  read();
  await completed();
  const batch = read()?.batch;
  expect(batch?.receivedAt).toBe(phoneNow - 300_000);
  expect(departureEvidence(batch, batch?.items[0], phoneNow).kind).toBe('stale');
});

it.each([180_000, -300_000])('keeps the rail board and preserves its cached age at %i ms skew', async offset => {
  const phoneNow = NOW + offset;
  vi.setSystemTime(phoneNow);
  const reply = (receivedAt: number, answeredAt: number) => Response.json({
    v: 1, station: 'EX', state: 'ok', receivedAt,
    departures: [{ trainId: '10', line: null, lineCode: null, destination: null, track: null, status: null,
      scheduledAt: NOW + 60_000, updatedAt: receivedAt, secondsLate: 0 }],
  }, { headers: { 'x-dale-answered-at': String(answeredAt) } });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply(NOW - 20_000, NOW))
    .mockResolvedValueOnce(reply(NOW - 240_000, NOW + 60_000)));
  const read = () => render(() => useLiveRail(api, ['EX'], Date.now(), true));
  read();
  await completed();
  expect(read()?.[0]).toMatchObject({ state: 'ok', receivedAt: phoneNow - 20_000, stale: false,
    departures: [{ scheduledAt: phoneNow + 60_000, updatedAt: phoneNow - 20_000 }] });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read()?.[0]).toMatchObject({ state: 'ok', receivedAt: phoneNow - 240_000, stale: true });
});

it.each(['network error', 'timeout'])('reports a Dale connection failure for a locked bus on %s', async failure => {
  const dep = departuresOn(liveDataset, { stopId: '2', date: '20261104' })[0]!;
  const session = createBusSession(dep, NOW - 1000);
  const onEvent = vi.fn();
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation((_url, init) => failure === 'timeout'
    ? new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }))
    : Promise.reject(new TypeError('Network failure'))));
  const read = () => render(() => useLiveBus(liveDataset, session, api, NOW, onEvent));
  read();
  await vi.advanceTimersByTimeAsync(failure === 'timeout' ? 12_000 : 0);
  expect(onEvent).toHaveBeenCalledWith({ type: 'feed_status', state: 'unreachable', tripInstanceId: dep.tripInstanceId, now: NOW });
  expect(read()?.state).toBe('unreachable');
});

it.each([
  ['an unusable body', () => new Response(JSON.stringify({ v: 99 }), { status: 200 })],
  ['invalid JSON', () => new Response('not json', { status: 200 })],
  ['the Worker 503 feed-unavailable reply', () => new Response('Live feed unavailable', { status: 503 })],
])('an answer from Dale with %s is an NJ Transit data gap, not a lost connection', async (_name, reply) => {
  const dep = departuresOn(liveDataset, { stopId: '2', date: '20261104' })[0]!;
  const session = createBusSession(dep, NOW - 1000);
  const onEvent = vi.fn();
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async () => reply()));
  const read = () => render(() => useLiveBus(liveDataset, session, api, NOW, onEvent));
  read();
  await completed();
  expect(onEvent).toHaveBeenCalledWith({ type: 'feed_status', state: 'missing', tripInstanceId: dep.tripInstanceId, now: NOW });
  expect(read()?.state).toBe('missing');
});

const boardNow = Date.UTC(2026, 11, 12, 22, 20);
const savedRoutes = new Set(['165', '166']);
const boardResponse = () => Response.json({ v: 1, stop: 'PABT', source: 'NJ Transit', ageSeconds: 120, rows: [
  { route: '165T', header: '165T EXAMPLE WEST', sched: '12/12/2026 05:22 PM', gate: '301', status: 'in 5 mins' },
  { route: '166', header: '166 EXAMPLE EAST', sched: '12/12/2026 05:23 PM', gate: '302', status: 'All Aboard' },
  { route: '107', header: '107 EXAMPLE SOUTH', sched: '12/12/2026 05:24 PM', gate: '303', status: '' },
] });
function renderBoard(lang: 'en' | 'es' = 'en') {
  return render(() => {
    const view = PabtBoard({ api, myRoutes: savedRoutes, now: Date.now(), t: strings[lang], lang, onGuide: () => {} });
    const children = elements(view);
    const source = children.find(node => typeof node.type === 'function' && node.type.name === 'BoardSource');
    const statuses = children.filter(node => typeof node.type === 'function' && node.type.name === 'RowStatus');
    const show = (node: ReactElement<Record<string, unknown>>) =>
      text((node.type as (props: Record<string, unknown>) => ReactNode)(node.props));
    return { view: text(view), source: source ? show(source) : '', statuses: statuses.map(show) };
  });
}

it.each(['network error', 'timeout', 'empty response'])('keeps the last board and its original timestamp through %s', async failure => {
  vi.setSystemTime(boardNow);
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(boardResponse())
    .mockImplementationOnce(() => failure === 'timeout' ? new Promise(() => {})
      : failure === 'empty response' ? Promise.resolve(Response.json({})) : Promise.reject(new Error('Offline')))
    .mockImplementation(async () => boardResponse());
  vi.stubGlobal('fetch', fetch);
  renderBoard();
  await completed();
  expect(renderBoard().view).toContain('EXAMPLE WEST');
  await vi.advanceTimersByTimeAsync(30_000 + (failure === 'timeout' ? 12_000 : 0));
  const retained = renderBoard();
  expect(retained.view).toContain('EXAMPLE WEST');
  expect(retained.view).not.toContain(strings.en.pabtBoard.unavailable);
  expect(retained.source).toContain('2 min ago');
  expect(retained.source).toContain(strings.en.gateLatencyNotice);
  expect(retained.source).toContain("Couldn't refresh.");
  expect(renderBoard('es').source).toContain('No se pudo actualizar.');
  await vi.advanceTimersByTimeAsync(failure === 'timeout' ? 18_000 : 30_000);
  expect(renderBoard().source).not.toContain("Couldn't refresh.");
});

it('shows unavailable on an initial board failure and recovers at the next refresh', async () => {
  vi.setSystemTime(boardNow);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(boardResponse()));
  renderBoard();
  await completed();
  expect(renderBoard().view).toContain(strings.en.pabtBoard.unavailable);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(renderBoard().view).toContain('EXAMPLE WEST');
});

it('uses the unfiltered Worker endpoint to show all saved route families and their variants', async () => {
  vi.setSystemTime(boardNow);
  const fetch = vi.fn().mockResolvedValueOnce(boardResponse()).mockRejectedValue(new Error('Offline'));
  vi.stubGlobal('fetch', fetch);
  renderBoard();
  await completed();
  expect(String(fetch.mock.calls[0]![0])).toBe(api + '/v1/pabt-gates');
  const initial = renderBoard();
  expect(initial.view).toContain('EXAMPLE WEST');
  expect(initial.view).toContain('EXAMPLE EAST');
  expect(initial.view).not.toContain('EXAMPLE SOUTH');
});

it('converts the board countdown to a fixed Eastern time in both languages', async () => {
  vi.setSystemTime(boardNow);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(boardResponse()).mockRejectedValue(new Error('Offline')));
  renderBoard();
  await completed();
  expect(renderBoard().statuses).toContain('Expected 5:23 PM');
  expect(renderBoard('es').statuses).toContain('Se espera 5:23 p. m.');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(renderBoard().statuses).toContain('Expected 5:23 PM');
});

it('shares a town download across NY Now openings and retries a failed first load', async () => {
  const schedule = nyDataset();
  delete schedule.stops[0]!.city;
  vi.stubGlobal('navigator', {});
  const json = vi.fn(async () => ({ towns: [{
    geoid: '0000000001', name: 'Example Town', polygons: [[[[0, 0], [1, 0], [1, 1], [0, 0]]]],
  }] }));
  const fetch = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValue({ ok: true, json });
  vi.stubGlobal('fetch', fetch);
  const open = () => render(() => NyNow({ ds: schedule, t: strings.en, lang: 'en', now: NY_NOW, badge: () => null }));
  open();
  await completed();
  unmount();
  open();
  unmount();
  open();
  await completed();
  expect(fetch).toHaveBeenCalledTimes(2);
  unmount();
  open();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(json).toHaveBeenCalledTimes(1);
});

it('restarts the NY Now live polling interval on return to the page', async () => {
  const ds = nyDataset(2, [nyTrip('next', [5, 8, 50])]);
  vi.stubGlobal('navigator', { geolocation: { getCurrentPosition: (found: (value: unknown) => void) =>
    found({ coords: { latitude: NY_ORIGIN.lat, longitude: NY_ORIGIN.lon } }) } });
  vi.mocked(loadNyRoads).mockResolvedValue({ state: 'complete', answer: { stops: [roadTime('stop-0')], askedAt: NY_NOW, source: 'FOSSGIS OSRM' } });
  vi.mocked(loadNyLive).mockReset().mockResolvedValue({ answers: new Map(), failedTrips: new Set() });
  const open = () => render(() => NyNow({ ds, t: strings.en, lang: 'en', api, now: NY_NOW, badge: () => null }));
  open();
  open();
  await completed();
  open();
  expect(loadNyLive).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(29_000);
  doc.change('hidden');
  doc.change('visible');
  expect(loadNyLive).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(loadNyLive).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(loadNyLive).toHaveBeenCalledTimes(3);
});

it('keeps only overlapping exact departures on an expanded board and uses the original evidence age', async () => {
  vi.setSystemTime(NOW);
  const first: DepartureRequest = { tripId: 'T1', serviceDate: '20261104', stopIndex: 1, toStopIndex: 2 };
  const second = { ...first, serviceDate: '20261105' };
  const next = { ...first, serviceDate: '20261106' };
  const feed = { state: 'ok', timestamp: NOW };
  const batchFor = (queries: DepartureRequest[]) => ({
    v: 1, source: 'NJ Transit GTFS-RT G2', feedVersion: liveDataset.meta.feedVersion, receivedAt: NOW, vehicles: feed, updates: feed,
    items: queries.map(query => ({
      query, updatedAt: NOW,
      departure: { stopIndex: query.stopIndex, at: NOW + 240_000, observedAt: NOW, kind: 'departure' },
    })),
  });
  let finish: (r: Response) => void = () => {};
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(batchFor([first, second])))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockImplementation(() => new Promise(() => {}));
  vi.stubGlobal('fetch', fetch);

  const board = (requests: DepartureRequest[], now = NOW, endpoint = api, ds = liveDataset) =>
    render(() => useLiveDepartures(ds, requests, endpoint, now));
  board([first, second]);
  await completed();
  expect(board([first, second])?.state).toBe('available');
  const pending = board([second, next]);
  expect(pending?.state).toBe('available');
  expect(pending?.batch?.items.map(it => it.query)).toEqual([second]);
  expect(pending?.batch?.receivedAt).toBe(NOW);
  expect(departureEvidence(pending?.batch, pending?.batch?.items[0], NOW)).toMatchObject({
    kind: 'live', boarding: { at: NOW + 240_000, observedAt: NOW },
  });
  const aged = board([second, next], NOW + 180_000)?.batch;
  expect(departureEvidence(aged, aged?.items[0], NOW + 180_000).kind).toBe('stale');
  finish(Response.json(batchFor([second, next])));
  board([second, next]);
  await completed();
  expect(board([second, next])?.batch?.items.map(it => it.query)).toEqual([second, next]);

  expect(board([first])?.state).toBe('checking');
  const abandoned = fetch.mock.calls.at(-1)?.[1].signal as AbortSignal;
  expect(board([second], NOW, api, structuredClone(liveDataset))?.batch).toBeUndefined();
  expect(abandoned.aborted).toBe(true);
  expect(board([second], NOW, api + '/other')?.batch).toBeUndefined();
});

it('keeps live arrivals and asks again at once when the app is hidden and shown before the aborted request ends', async () => {
  const query: DepartureRequest = { tripId: 'T1', serviceDate: '20261104', stopIndex: 1, toStopIndex: 2 };
  const feed = { state: 'ok', timestamp: NOW };
  const batch = {
    v: 1, source: 'NJ Transit GTFS-RT G2', feedVersion: liveDataset.meta.feedVersion, receivedAt: NOW, vehicles: feed, updates: feed,
    items: [{ query, updatedAt: NOW, departure: { stopIndex: 1, at: NOW + 240_000, observedAt: NOW, kind: 'departure' } }],
  };
  const abortable = (_url: URL, init: RequestInit) => new Promise<Response>((_, reject) =>
    init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(batch)).mockImplementation(abortable);
  vi.stubGlobal('fetch', fetch);
  const board = () => render(() => useLiveDepartures(liveDataset, [query], api, NOW));
  board();
  await completed();
  expect(board()?.state).toBe('available');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  doc.change('hidden');
  doc.change('visible');
  expect(fetch).toHaveBeenCalledTimes(3);
  await completed();
  expect(board()?.state).toBe('available');
});

it('stops Stats while hidden, aborts an in-flight request and refreshes immediately each time it returns', async () => {
  let lateAnswer: (response: Response) => void = () => {};
  const fetch = vi.fn()
    .mockImplementationOnce(() => new Promise<Response>(resolve => { lateAnswer = resolve; }))
    .mockResolvedValueOnce(new Response('', { status: 500 }))
    .mockImplementation(() => new Promise(() => {}));
  vi.stubGlobal('fetch', fetch);
  const stats = () => render(() => Stats({ api, lang: 'en', now: NOW }));
  stats();
  expect(fetch).toHaveBeenCalledTimes(1);
  doc.change('hidden');
  expect(fetch.mock.calls[0]?.[1].signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(125_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  doc.change('visible');
  expect(fetch).toHaveBeenCalledTimes(2);
  await completed();
  lateAnswer(new Response('', { status: 404 }));
  await completed();
  expect(text(stats())).toContain(strings.en.stats.unavailable);
  doc.change('hidden');
  doc.change('visible');
  expect(fetch).toHaveBeenCalledTimes(3);
});

it.each(['/v1/status', '/v1/collection'])('ends Loading when %s stalls and offers a bilingual retry', async stalled => {
  let stalls = true;
  const fetch = vi.fn((url: string, init: RequestInit) => {
    const isStatus = url.endsWith('/v1/status');
    const status = { vehicles: { state: 'ok' }, updates: { state: 'ok' } };
    const collection = { collection: { startedAt: NOW - 86_400_000, archive: { reservedBytes: 0 }, rawArchive: { hoursUTC: [{ hour: '2026-11-04T12', feeds: {} }] } } };
    if (url.endsWith(stalled) && stalls) return Promise.resolve({
      ok: true,
      json: () => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))),
    } as Response);
    return Promise.resolve(Response.json(isStatus ? status : collection));
  });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', fetch);
  const usage = () => render(() => DataUsage({ api, lang: 'es', tz: 'America/New_York' }));
  expect(text(usage())).toContain('Cargando…');
  await vi.advanceTimersByTimeAsync(11_999);
  expect(text(usage())).toContain('Cargando…');
  await vi.advanceTimersByTimeAsync(1);
  const failed = usage();
  expect(text(failed)).not.toContain('Cargando…');
  if (stalled.endsWith('status')) expect(text(failed)).toContain('No se pudo revisar');
  else expect(text(failed)).toContain('No se pudo leer el estado.');
  const retry = elements(failed).find(el => el.type === 'button');
  expect(text(retry)).toBe(strings.es.retry);
  stalls = false;
  (retry?.props.onClick as () => void)();
  usage();
  await completed();
  expect(text(usage())).toContain('Cada fuente');
  expect(elements(usage()).some(el => el.type === 'button')).toBe(false);
});

it('re-enables a failed dismiss, shows the storage warning and allows retrying it', async () => {
  const notice: CommuteChange = {
    id: 'notice', favoriteId: 'favorite', favoriteKey: 'favorite-key', kind: 'selection',
    fromVersion: 'old', toVersion: 'new', before: [], after: [],
  };
  const dismiss = vi.fn().mockRejectedValueOnce(new Error('synthetic storage failure')).mockResolvedValueOnce(undefined);
  const props = {
    notices: [notice], favorites: [], durable: true, dismiss, t: strings.en, lang: 'en' as const,
    tz: 'America/New_York', ds: liveDataset, now: NOW, reversedIds: new Set<string>(),
    onTimetable: vi.fn(), onReselect: vi.fn(),
  };
  const card = () => render(() => CommuteChanges(props));
  const control = (view: ReactNode) => elements(view).find(el => el.type === 'button')!;
  const button = { disabled: false, closest: () => undefined, isConnected: true, focus: vi.fn() };
  (elements(card())[0]?.props.ref as { current: unknown }).current = { querySelectorAll: () => [button] };
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  const click = (view: ReactNode) =>
    (control(view).props.onClick as (event: unknown) => Promise<void>)({ currentTarget: button });
  const job = click(card());
  expect(control(card()).props.disabled ?? button.disabled).toBe(true);
  await expect(job).resolves.toBeUndefined();
  const restored = card();
  expect(control(restored).props.disabled ?? button.disabled).toBe(false);
  expect(text(restored)).toContain(strings.en.commuteChanges.storage);
  await click(restored);
  expect(dismiss.mock.calls).toEqual([['notice'], ['notice']]);
});

it('a timeout while the reply body is still arriving is a lost connection (Neon Dec12 h)', async () => {
  const dep = departuresOn(liveDataset, { stopId: '2', date: '20261104' })[0]!;
  const session = createBusSession(dep, NOW - 1000);
  const onEvent = vi.fn();
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async (_url, init) => ({
    ok: true, status: 200,
    json: () => new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })),
  }) as unknown as Response));
  const read = () => render(() => useLiveBus(liveDataset, session, api, NOW, onEvent));
  read();
  await vi.advanceTimersByTimeAsync(12_000);
  expect(onEvent).toHaveBeenCalledWith({ type: 'feed_status', state: 'unreachable', tripInstanceId: dep.tripInstanceId, now: NOW });
  expect(read()?.state).toBe('unreachable');
});
