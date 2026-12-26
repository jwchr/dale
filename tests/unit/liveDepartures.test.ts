import { describe, expect, it } from 'vitest';
import { departureBatchFromLock, departureEvidence, departureKey, parseDepartureBatch, readDepartureRequests, requestFor, type DepartureBatch } from '../../src/domain/liveDepartures';
import { summarizeDepartures } from '../../worker/departures';
import { createNormalizer } from '../../worker/normalize';
import { createFeedClass, createRouter } from '../../worker/service';
import { upcomingCandidates, selectUpcoming } from '../../src/domain/upcoming';
import { departuresOn } from '../../src/domain/schedule';
import { LIVE_SOURCE, type LiveBusSnapshot } from '../../src/domain/liveBus';
import { liveDataset as ds, NOW, binaryFeed, vehicle, update, descriptor } from '../helpers/liveBus';
const q = { tripId: 'T1', serviceDate: '20261104', stopIndex: 1, toStopIndex: 2 };
it('reuses lock evidence for the exact trip and never takes GPS from a replacement vehicle', () => {
  const prediction = { stopIndex: 1, at: NOW + 60_000, observedAt: NOW - 10_000, kind: 'departure' as const };
  const fix = { tripInstanceId: 'T1@20261104', vehicleId: 'locked-fixture-bus', lat: 40.9, lon: -74, observedAt: NOW - 12_000 };
  const feed = { state: 'ok' as const, timestamp: NOW - 10_000 };
  const snapshot: LiveBusSnapshot = { v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, tripInstanceId: fix.tripInstanceId,
    receivedAt: NOW, updatedAt: prediction.observedAt, updates: feed, vehicles: feed, observations: [fix], predictions: [prediction], skippedStops: [] };
  const exact = departureBatchFromLock(ds, q, snapshot, fix.vehicleId)!;
  expect(departureEvidence(exact, exact.items[0], NOW)).toMatchObject({ kind: 'live', boarding: prediction, gpsObservedAt: fix.observedAt });
  expect(departureEvidence(exact, exact.items[0], NOW).gpsVia).toBeUndefined();
  const second = departureBatchFromLock(ds, q, { ...snapshot, observations: [{ ...fix, via: 'busdv2' }] }, fix.vehicleId)!;
  expect(departureEvidence(second, second.items[0], NOW)).toMatchObject({ gpsObservedAt: fix.observedAt, gpsVia: 'busdv2' });
  const full = departureBatchFromLock(ds, q, { ...snapshot, observations: [{ ...fix, load: 'full' }] }, fix.vehicleId)!;
  expect(departureEvidence(full, full.items[0], NOW).load).toBe('full');
  expect(departureEvidence(exact, exact.items[0], NOW).load).toBeUndefined();
  // Once the report is too old to place the bus, it no longer says how full it is either.
  expect(departureEvidence(full, full.items[0], fix.observedAt + 10 * 60_000).load).toBeUndefined();
  const replacement = departureBatchFromLock(ds, q, { ...snapshot, observations: [{ ...fix, vehicleId: 'replacement' }] }, fix.vehicleId)!;
  expect(departureEvidence(replacement, replacement.items[0], NOW).gpsObservedAt).toBeUndefined();
  // The trip card keeps the time the lock judged this answer at, like any other live batch (Codex review of #455).
  expect(departureBatchFromLock(ds, q, snapshot, fix.vehicleId, NOW + 30_000)?.judgedAt).toBe(NOW + 30_000);
  expect(exact.judgedAt).toBeUndefined();
  expect(departureBatchFromLock(ds, { ...q, serviceDate: '20261105' }, snapshot)).toBeUndefined();
  expect(departureBatchFromLock(ds, q, { ...snapshot, feedVersion: 'old-version' })).toBeUndefined();
  const conflict = departureBatchFromLock(ds, q, { ...snapshot, predictions: [prediction, { ...prediction, at: prediction.at + 300_000 }] }, fix.vehicleId)!;
  expect(departureEvidence(conflict, conflict.items[0], NOW)).toMatchObject({ kind: 'ambiguous', gpsObservedAt: fix.observedAt });
  expect(departureEvidence(conflict, conflict.items[0], NOW).boarding).toBeUndefined();
  const skipped = departureBatchFromLock(ds, q, { ...snapshot, skippedStops: [q.toStopIndex] }, fix.vehicleId)!;
  expect(departureEvidence(skipped, skipped.items[0], NOW).kind).toBe('destination-skipped');
});

const normalize = createNormalizer(ds);
const positions = () => normalize(binaryFeed([{ id: 'v', vehicle: vehicle() }]), 'vehicles', NOW);
const updates = (patch = {}) => normalize(binaryFeed([{ id: 'u', tripUpdate: update(patch) }]), 'updates', NOW);
function batch(patch = {}): DepartureBatch {
  const v = positions(), u = updates(patch);
  return { v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, receivedAt: NOW, vehicles: v.feed, updates: u.feed, items: summarizeDepartures(ds,[q], v, u, NOW) };
}
describe('exact stop-specific upcoming arrivals', () => {
  it('round-trips a fresh official boarding prediction without selecting/locking a GPS bus', () => {
    const b = parseDepartureBatch(batch(), ds, [q], NOW), item = b.items[0]!;
    expect(departureEvidence(b, item, NOW)).toMatchObject({ kind: 'live', boarding: { stopIndex: 1, at: NOW + 300_000 }, gpsObservedAt: NOW - 15_000 });
    const noGps = { ...b, vehicles: { state: 'unavailable' as const } };
    expect(departureEvidence(noGps, item, NOW).kind).toBe('live');
  });
  it('a stale copy of a trip update next to a fresh one does not make the trip ambiguous or hide its GPS (Neon DEEP Nov 26)', () => {
    const u = updates(), fresh = u.updates[0]!;
    u.updates.push({ ...fresh, observedAt: NOW - 10 * 60_000, cancelled: true });
    const item = summarizeDepartures(ds, [q], positions(), u, NOW)[0]!;
    expect(item.problem).toBeUndefined();
    expect(item.gps).toBeDefined();
    expect(item.cancelledAt).toBeUndefined();
    expect(item.updatedAt).toBe(fresh.observedAt);
  });
  it('uses an explicit street-stop arrival when no departure is available, but never treats PABT staging as a departure', () => {
    const u = updates({ stopTimeUpdate: [{ stopId: '2', arrival: { time: NOW / 1000 + 300 } }] });
    const b = { ...batch(), items: summarizeDepartures(ds, [q], positions(), u, NOW) };
    expect(departureEvidence(parseDepartureBatch(b, ds, [q], NOW), b.items[0], NOW).boarding?.kind).toBe('arrival');
    const terminal = structuredClone(ds); terminal.stops.find(s => s.id === '2')!.terminal = 'PABT';
    expect(summarizeDepartures(terminal, [q], positions(), u, NOW)[0]?.boardingArrival).toBeUndefined();
    expect(() => parseDepartureBatch(b, terminal, [q], NOW)).toThrow();
  });
  it('rejects impossible arrival/departure ordering as conflicting source reports', () => {
    for (const stops of [
      [{ stopId: '2', arrival: { time: NOW / 1000 + 400 }, departure: { time: NOW / 1000 + 300 } }],
      [{ stopId: '2', departure: { time: NOW / 1000 + 400 } }, { stopId: '3', arrival: { time: NOW / 1000 + 300 } }],
    ]) { const b = batch({ stopTimeUpdate: stops }); expect(departureEvidence(b, b.items[0], NOW).kind).toBe('ambiguous'); }
  });
  it('accepts a validated response arriving between app clock ticks without refreshing source timestamps', () => {
    const b = batch(); b.receivedAt = NOW + 5000;
    expect(departureEvidence(parseDepartureBatch(b, ds, [q], NOW), b.items[0], NOW).kind).toBe('live');
    expect(b.items[0]?.departure?.observedAt).toBe(NOW - 20_000);
  });
  it('does not turn GPS alone or a prediction at another stop into a live boarding estimate', () => {
    const b = batch({ stopTimeUpdate: [{ stopId: '3', arrival: { time: NOW / 1000 + 1800 } }] });
    const e = departureEvidence(b, b.items[0], NOW);
    expect(e.kind).toBe('no-prediction'); expect(e.boarding).toBeUndefined(); expect(e.arrival?.stopIndex).toBe(2); expect(e.gpsObservedAt).toBeDefined();
  });
  it.each(['stale', 'unavailable', 'invalid'] as const)('rejects an %s update feed despite fresh GPS', (state) => {
    const b = batch(); b.updates.state = state;
    expect(departureEvidence(b, b.items[0], NOW).boarding).toBeUndefined();
  });
  it('expires source, prediction and receipt ages independently and never confirms a passed prediction', () => {
    const b = batch();
    expect(departureEvidence(b, b.items[0], NOW + 121_000).kind).toBe('stale');
    b.receivedAt = NOW + 180_000; b.updates.timestamp = NOW + 180_000;
    expect(departureEvidence(b, b.items[0], NOW + 180_000).kind).toBe('no-prediction');
    const passed = batch({ stopTimeUpdate: [{ stopId: '2', departure: { time: NOW / 1000 - 1 } }] });
    expect(departureEvidence(passed, passed.items[0], NOW).kind).toBe('passed');
  });
  it('separates official cancellation, boarding skip and destination skip from missing data', () => {
    for (const [patch, kind] of [
      [{ trip: { ...descriptor, scheduleRelationship: 3 } }, 'cancelled'],
      [{ stopTimeUpdate: [{ stopId: '2', scheduleRelationship: 1 }] }, 'boarding-skipped'],
      [{ stopTimeUpdate: [{ stopId: '3', scheduleRelationship: 1 }] }, 'destination-skipped'],
    ] as const) {
      const b = batch(patch), e = departureEvidence(b, b.items[0], NOW);
      expect(e.kind).toBe(kind);
      // The row shows how old NJ Transit's report is, as every live value must.
      expect(e.reportedAt).toBe(kind === 'cancelled' ? b.items[0]!.cancelledAt : b.items[0]!.updatedAt);
      expect(e.reportedAt).toBeLessThanOrEqual(NOW);
    }
  });
  it('rejects conflicting updates, predictions or multiple vehicles rather than picking one', () => {
    const b = batch(), v = positions(), u = updates();
    for (const points of [[...v.observations, { ...v.observations[0]!, vehicleId: 'another' }], v.observations]) {
      const manyUpdates = points.length === 1 ? { ...u, updates: [u.updates[0]!, u.updates[0]!] } : u;
      const item = summarizeDepartures(ds,[q], { ...v, observations: points }, manyUpdates, NOW)[0];
      expect(departureEvidence(b, item, NOW).kind).toBe('ambiguous');
    }
    const duplicates = batch({ stopTimeUpdate: [{ stopId: '2', departure: { time: NOW / 1000 + 300 } }, { stopId: '2', departure: { time: NOW / 1000 + 400 } }] });
    expect(departureEvidence(duplicates, duplicates.items[0], NOW).kind).toBe('ambiguous');
  });
  it('explains an actually observed unresolved trip date without inferring today', () => {
    // A fresh report at 2:20 AM: outside every active day's window for the 7:00 AM trip, so no date fits.
    const early = NOW - 5 * 3600_000 + 5_000;
    const v = normalize(binaryFeed([{ id: 'v', vehicle: vehicle({ trip: { tripId: 'T1', routeId: '10' }, timestamp: NOW / 1000 - 5 * 3600 }) }], { timestamp: NOW / 1000 - 5 * 3600 }), 'vehicles', early);
    expect(v.observations).toEqual([]);
    expect(v.unresolvedDateTrips).toEqual(['T1']);
    const u = { ...updates(), updates: [] }, b = { ...batch(), items: summarizeDepartures(ds,[q], v, u, NOW) };
    expect(departureEvidence(b, b.items[0], NOW).kind).toBe('date-unknown');
    // The same report read five hours later is too old to be live, so it no longer hides the trip as date-unknown (CodeRabbit, #323).
    expect(normalize(binaryFeed([{ id: 'v', vehicle: vehicle({ trip: { tripId: 'T1', routeId: '10' }, timestamp: NOW / 1000 - 5 * 3600 }) }]), 'vehicles', NOW).unresolvedDateTrips).toEqual([]);
    // A report dated hours ahead of the clock is rejected as a position, so it never hides the trip as date-unknown either (Neon Nov28 f, #323).
    expect(normalize(binaryFeed([{ id: 'v', vehicle: vehicle({ trip: { tripId: 'T1', routeId: '10' }, timestamp: NOW / 1000 + 5 * 3600 }) }]), 'vehicles', NOW).unresolvedDateTrips).toEqual([]);
    // An undated cancellation ten minutes old in a fresh feed does not hide the trip either; a fresh one still does (Greptile, #323).
    const cancel = (ageS: number) => normalize(binaryFeed([{ id: 'u', tripUpdate: update({ trip: { tripId: 'T1', routeId: '10', scheduleRelationship: 3 }, timestamp: NOW / 1000 - ageS }) }]), 'updates', NOW).unresolvedDateTrips;
    expect(cancel(600)).toEqual([]);
    expect(cancel(30)).toEqual(['T1']);
  });
  it('rejects incompatible/malformed/misbound response fields before rendering', () => {
    const b = batch();
    for (const bad of [ { ...b, source: 'invented' }, { ...b, feedVersion: 'wrong' }, { ...b, receivedAt: NOW + 31_000 },
      { ...b, items: [] }, { ...b, items: [{ ...b.items[0], query: { ...q, stopIndex: 0 } }] },
      { ...b, items: [{ ...b.items[0], departure: { ...b.items[0]!.departure, stopIndex: 0 } }] },
      { ...b, items: [{ ...b.items[0], gpsObservedAt: NOW + 1 }] },
      { ...b, items: [{ ...b.items[0], updatedAt: NOW - 60_000 }] },
    ]) expect(() => parseDepartureBatch(bad, ds, [q], NOW)).toThrow();
  });
  it('keeps an officially delayed past-scheduled bus, orders by qualified time and preserves its exact identity', () => {
    const now = NOW + 5 * 60_000, set = upcomingCandidates(ds, { stopId: '2', toStopId: '3' }, now, 3);
    expect(set.candidates.some(d => d.tripId === 'T1')).toBe(true);
    expect(selectUpcoming(set, () => undefined, now, 3).some(d => d.tripInstanceId === 'T1@20261104')).toBe(false);
    const rows = selectUpcoming(set, d => d.tripInstanceId === 'T1@20261104' ? { kind: 'live', boarding: { stopIndex: 1, at: now + 300_000, observedAt: now, kind: 'departure' } } : undefined, now, 3);
    expect(rows[0]?.tripInstanceId).toBe('T1@20261104'); expect(requestFor(ds, rows[0]!, '3')).toEqual(q); expect(rows[0]?.departs).toBe(NOW);
  });
});
describe('bounded read-only departure batch on the existing relay', () => {
  it('validates every trip/date/boarding/destination and bounds/deduplicates the batch before upstream work', () => {
    expect(readDepartureRequests(ds, JSON.stringify([q]))).toEqual([q]);
    for (const values of [[], [q, q], Array(51).fill(q), [{ ...q, serviceDate: '20261107' }], [{ ...q, stopIndex: -1 }], [{ ...q, toStopIndex: 1 }], [{ ...q, tripId: 'unknown' }]])
      expect(() => readDepartureRequests(ds, JSON.stringify(values))).toThrow();
    expect(departureKey(q)).not.toBe(departureKey({ ...q, stopIndex: 0 }));
  });
  it('uses the same token and globally coalesced poll across normal-home and locked-trip requests', async () => {
    const saved = new Map<string, unknown>(), calls: string[] = [];
    const ctx = { storage: { get: async <T,>(key: string) => saved.get(key) as T | undefined, put: async (key: string, value: unknown) => { saved.set(key, value); } }, blockConcurrencyWhile: async <T,>(f: () => Promise<T>) => f() };
    const net = (async (url: RequestInfo | URL) => { calls.push(String(url)); return String(url).endsWith('authenticateUser') ? Response.json({ Authenticated: true, UserToken: 'synthetic-private' }) : new Response(new Uint8Array(binaryFeed(String(url).endsWith('getVehiclePositions') ? [{ id: 'v', vehicle: vehicle() }] : [{ id: 'u', tripUpdate: update() }])).buffer); }) as typeof fetch;
    const Feed = createFeedClass(ds, net, () => NOW), env = { NJT_API_USERNAME: 'synthetic', NJT_API_PASSWORD: 'synthetic', FEED: { idFromName: () => 'one', get: () => object } }, object = new Feed(ctx, env), router = createRouter(ds);
    const url = 'https://dale-live.test.workers.dev/v1/departures?q=' + encodeURIComponent(JSON.stringify([q]));
    for (const query of ['bad-json', JSON.stringify([{ ...q, stopIndex: 20 }])]) expect((await router.fetch(new Request(url.slice(0, url.indexOf('?')) + '?q=' + encodeURIComponent(query)), env)).status).toBe(400);
    expect(calls).toHaveLength(0);
    const results = await Promise.all([router.fetch(new Request(url), env), router.fetch(new Request('https://dale-live.test.workers.dev/v1/live?trip=T1&date=20261104'), env)]);
    const text = await results[0]!.text(); expect(text).not.toContain('synthetic-private');
    expect(parseDepartureBatch(JSON.parse(text), ds, [q], NOW).items[0]?.departure?.at).toBe(NOW + 300_000); expect(calls).toHaveLength(3);
  });
  it('gives a rider the live time of every bus in a full rush hour, also after a server restart', async () => {
    // 400 buses with 60 stops each: unpacked, the saved copy was too large and the farthest buses lost their times.
    const big = structuredClone(ds), base = big.trips.find(t => t.id === 'T1')!, pattern = big.patterns.find(p => p.id === base.patternId)!;
    const count = 60, buses = 400, stop = big.stops.find(s => s.id === '2')!;
    const stops = Array.from({ length: count }, (_, i) => ({ ...stop, id: `R${i}` })); big.stops.push(...stops);
    big.patterns.push({ ...pattern, id: 'rush', stopIds: stops.map(s => s.id), stopSequences: stops.map((_, i) => i + 1) });
    const trips = Array.from({ length: buses }, (_, n) => ({ ...base, id: `RUSH${n}`, patternId: 'rush', times: stops.map((_, i) => base.times[0]! + n * 10 + i * 60) }));
    big.trips.push(...trips);
    const entities = trips.map((t, n) => ({ id: t.id, tripUpdate: update({ trip: { ...descriptor, tripId: t.id }, stopTimeUpdate: stops.map((s, i) => {
      const time = NOW / 1000 + n * 10 + i * 60; return { stopSequence: i + 1, stopId: s.id, arrival: { time }, departure: { time } }; }) }) }));
    const saved = new Map<string, unknown>(), ctx = { storage: { get: async <T,>(key: string) => structuredClone(saved.get(key)) as T | undefined, put: async (key: string, value: unknown) => { saved.set(key, structuredClone(value)); } }, blockConcurrencyWhile: async <T,>(f: () => Promise<T>) => f() };
    let online = true;
    const net = (async (url: RequestInfo | URL) => { if (!online) throw new Error('offline'); return String(url).endsWith('authenticateUser') ? Response.json({ Authenticated: true, UserToken: 'synthetic-private' })
      : new Response(new Uint8Array(binaryFeed(String(url).endsWith('getVehiclePositions') ? [] : entities)).buffer); }) as typeof fetch;
    const Feed = createFeedClass(big, net, () => NOW), router = createRouter(big);
    const last = { tripId: `RUSH${buses - 1}`, serviceDate: '20261104', stopIndex: 1, toStopIndex: 5 };
    const ask = async () => {
      const env = { NJT_API_USERNAME: 'synthetic', NJT_API_PASSWORD: 'synthetic', FEED: { idFromName: () => 'one', get: () => object } };
      const object: InstanceType<typeof Feed> = new Feed(ctx, env);
      const answer = await (await router.fetch(new Request('https://dale-live.test.workers.dev/v1/departures?q=' + encodeURIComponent(JSON.stringify([last]))), env)).json();
      return parseDepartureBatch(answer, big, [last], NOW).items[0]?.departure?.at;
    };
    expect(await ask()).toBe(NOW + (buses - 1) * 10_000 + 60_000);
    online = false;
    expect(await ask()).toBe(NOW + (buses - 1) * 10_000 + 60_000);
  });
});


describe('bounded coalesced GPS distance evidence', () => {
  it('delivers and validates only the original exact-trip observation, with its actual timestamp', () => {
    const b = parseDepartureBatch(batch(), ds, [q], NOW), item = b.items[0]!;
    expect(item.gps).toEqual(positions().observations[0]);
    expect(item.gps?.observedAt).toBe(item.gpsObservedAt);
    for (const patch of [{ tripInstanceId: 'T2@20261104' }, { observedAt: NOW }, { lat: 91 }, { vehicleId: '' }]) {
      const bad = structuredClone(b); Object.assign(bad.items[0]!.gps!, patch);
      expect(() => parseDepartureBatch(bad, ds, [q], NOW)).toThrow();
    }
  });
  it('keeps a valid boarding prediction independently live when contradictory GPS prevents distance', () => {
    const v = positions(), point = v.observations[0]!;
    const item = summarizeDepartures(ds, [q], { ...v, observations: [point, { ...point, lat: point.lat + .001 }] }, updates(), NOW)[0]!;
    const b = { ...batch(), items: [item] };
    expect(parseDepartureBatch(b, ds, [q], NOW).items[0]?.gpsProblem).toBe('ambiguous');
    expect(item.gps).toBeUndefined(); expect(departureEvidence(b, item, NOW).kind).toBe('live');
    const contradiction = { ...b, items: [{ ...item, gps: point }] };
    expect(() => parseDepartureBatch(contradiction, ds, [q], NOW)).toThrow();
  });
  it('omits GPS coordinates for equal-time contradictory samples, uncertain dates or multiple vehicles', () => {
    const v = positions(), point = v.observations[0]!;
    for (const bad of [
      { ...v, observations: [point, { ...point, lat: point.lat + .001 }] },
      { ...v, observations: [point, { ...point, vehicleId: 'another' }] },
      { ...v, unresolvedDateTrips: [q.tripId] },
    ]) expect(summarizeDepartures(ds, [q], bad, updates(), NOW)[0]?.gps).toBeUndefined();
  });
});

describe('Port Authority gate page', () => {
  it('serves the saved board rows with source and age, filters by route, never asks NJ Transit, and rejects odd queries', async () => {
    const rows = [{ route: '166', header: '166 CRESSKILL', sched: '11/04/2026 03:35:00 AM', gate: '80', status: 'in 4 mins' },
      { route: '165', header: '165 WESTWOOD', sched: '11/04/2026 03:50:00 AM', gate: '', status: '' }];
    const saved = new Map<string, unknown>([['state-v1', { authAt: 0, pollAt: 0 }], ['pabt-v1', { at: NOW - 90_000, rows, total: 2, truncated: false }]]), calls: string[] = [];
    const ctx = { storage: { get: async <T,>(key: string) => saved.get(key) as T | undefined, put: async (key: string, value: unknown) => { saved.set(key, value); } }, blockConcurrencyWhile: async <T,>(f: () => Promise<T>) => f() };
    const net = (async (url: RequestInfo | URL) => { calls.push(String(url)); throw new Error('no network'); }) as typeof fetch;
    const Feed = createFeedClass(ds, net, () => NOW), env = { NJT_API_USERNAME: 'synthetic', NJT_API_PASSWORD: 'synthetic', FEED: { idFromName: () => 'one', get: () => object } }, object = new Feed(ctx, env), router = createRouter(ds);
    const base = 'https://dale-live.test.workers.dev/v1/pabt-gates';
    const answer = await router.fetch(new Request(`${base}?route=166`), env);
    expect(answer.status).toBe(200);
    expect(answer.headers.get('cache-control')).toBe('no-store');
    expect(await answer.json()).toMatchObject({ v: 1, stop: 'PABT', savedAt: NOW - 90_000, ageSeconds: 90, boardRows: 2, truncated: false, rows: [rows[0]], noteEs: expect.stringContaining('Puertas') });
    expect(((await (await router.fetch(new Request(base), env)).json()) as { rows: unknown[] }).rows).toHaveLength(2);
    for (const query of ['?route=166;x', '?route=166&route=165', '?stop=PABT', '?route=toolongroute']) expect((await router.fetch(new Request(base + query), env)).status).toBe(400);
    expect(calls).toEqual([]);
  });
  it('before any board is saved it says so plainly instead of guessing', async () => {
    const saved = new Map<string, unknown>();
    const ctx = { storage: { get: async <T,>(key: string) => saved.get(key) as T | undefined, put: async (key: string, value: unknown) => { saved.set(key, value); } }, blockConcurrencyWhile: async <T,>(f: () => Promise<T>) => f() };
    const net = (async () => { throw new Error('no network'); }) as typeof fetch;
    const Feed = createFeedClass(ds, net, () => NOW), env = { NJT_API_USERNAME: 'synthetic', NJT_API_PASSWORD: 'synthetic', FEED: { idFromName: () => 'one', get: () => object } }, object = new Feed(ctx, env), router = createRouter(ds);
    const answer = await router.fetch(new Request('https://dale-live.test.workers.dev/v1/pabt-gates?route=166'), env);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ savedAt: null, ageSeconds: null, boardRows: null, rows: [] });
  });
});

it('reuses Worker schedule indexes and preserves the shared validator rules', async () => {
  const { departureIndex, readWorkerDepartures } = await import('../../worker/departures');
  const schedule = structuredClone(ds);
  let mapCalls = 0;
  const original = schedule.trips.map;
  schedule.trips.map = function (handler, thisArg) {
    mapCalls++;
    return original.call(this, handler, thisArg) as never;
  };
  const variants = [[q], [], [q, q], [{ ...q, toStopIndex: 1 }], [{ ...q, serviceDate: '20261107' }], [{ ...q, tripId: 'bad' }]];
  const raw = variants.map(value => JSON.stringify(value));
  const result = (check: typeof readDepartureRequests, input: string) => {
    try { return check(schedule, input); } catch { return 'invalid'; }
  };
  const expected = raw.map(value => result(readDepartureRequests, value));
  mapCalls = 0;
  expect(raw.map(value => result(readWorkerDepartures, value))).toEqual(expected);
  expect(departureIndex(schedule)).toBe(departureIndex(schedule));
  expect(mapCalls).toBe(1);
});

it('revalidates the public main schedule by representation ETag, including weak requests', async () => {
  const request = (tag?: string) => new Request('https://worker.invalid/v1/schedule', {
    headers: { origin: 'https://jwchr.github.io', ...(tag && { 'if-none-match': tag }) },
  });
  const router = createRouter(ds), env = { NJT_API_USERNAME: '', NJT_API_PASSWORD: '', FEED: null as never };
  const first = await router.fetch(request(), env);
  const tag = first.headers.get('etag');
  expect(first.status).toBe(200);
  expect(first.headers.get('cache-control')).toBe('public, no-cache');
  expect(tag).toMatch(/^"[a-f\d]{64}"$/);
  expect(await first.json()).toEqual(ds);
  const unchanged = await router.fetch(request('"unrelated", W/' + tag), env);
  expect(unchanged.status).toBe(304);
  expect(unchanged.headers.get('etag')).toBe(tag);
  expect(unchanged.headers.get('vary')).toBe('Origin');
  expect(await unchanged.text()).toBe('');
  expect((await router.fetch(request('"other"'), env)).status).toBe(200);
});

it('says "checking", not "not checked", for a row an older carried-forward answer never covered (Dec 14 bug hunt)', () => {
  const prediction = { stopIndex: 1, at: NOW + 60_000, observedAt: NOW - 10_000, kind: 'departure' as const };
  const feed = { state: 'ok' as const, timestamp: NOW - 10_000 };
  const snapshot: LiveBusSnapshot = { v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, tripInstanceId: 'T1@20261104',
    receivedAt: NOW, updatedAt: prediction.observedAt, updates: feed, vehicles: feed, observations: [], predictions: [prediction], skippedStops: [] };
  const batch = departureBatchFromLock(ds, q, snapshot)!;
  expect(departureEvidence(batch, undefined, NOW, true).kind).toBe('checking');
  // A complete answer that left the row out still says so.
  expect(departureEvidence(batch, undefined, NOW).kind).toBe('limited');
  // A covered row keeps its live estimate while the new request runs.
  expect(departureEvidence(batch, batch.items[0], NOW, true).kind).toBe('live');
});
