import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { parseLiveSnapshot } from '../../src/domain/liveBus';
import { createFeedClass, createRouter } from '../../worker/service';
import { binaryFeed, descriptor, liveDataset as ds, NOW, vehicle } from '../helpers/liveBus';

const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

/** One bus on T1: the main feed lists it until `drop`, the second feed keeps listing it. */
function harness(flag?: string) {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const values = new Map<string, unknown>(), objects = new Map<string, ArrayBuffer>(), upstream: string[] = [];
  let alarm: number | null = null, now = NOW, listed = true, lat = 40.80, mainDown = false, other = false, moving = true, secondDown = false;
  const storage = {
    sql: { get databaseSize() { return 64_000; }, exec(query: string, ...parameters: (string | number | null)[]) {
      const rows = db.prepare(query).all(...parameters);
      return { toArray: () => rows };
    } },
    transactionSync<T>(fn: () => T): T {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    get: async <T,>(key: string) => structuredClone(values.get(key)) as T | undefined,
    put: async (key: string, data: unknown) => { values.set(key, structuredClone(data)); },
    getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; }, deleteAlarm: async () => { alarm = null; },
  };
  const bucket = {
    get: async (key: string) => { const data = objects.get(key); return data ? { size: data.byteLength, arrayBuffer: async () => data.slice(0) } : null; },
    put: async (key: string, bytes: ArrayBuffer) => { objects.set(key, bytes.slice(0)); },
  };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const method = new URL(String(url)).pathname.split('/').pop()!;
    upstream.push(method);
    if (method === 'authenticateUser') return Response.json({ Authenticated: 'True', UserToken: 'synthetic-token' });
    if (method === 'getVehicleLocations' && secondDown) return new Response(null, { status: 500 });
    if (method === 'getVehicleLocations') return Response.json((init!.body as FormData).get('mode') === 'BUS'
      ? [{ VehicleID: 'bus-A', VehicleRoute: '165', VehicleInternalTripNumber: 'T1', VehicleLat: String(lat), VehicleLong: '-74.04' }] : []);
    if (method === 'getVehiclePositions') {
      if (mainDown) return new Response(null, { status: 500 });
      return new Response(new Uint8Array(binaryFeed([
        ...(listed ? [{ id: 'v', vehicle: vehicle({ timestamp: now / 1000 - 5, position: { latitude: lat, longitude: -74.04 } }) }] : []),
        ...(other ? [{ id: 'w', vehicle: vehicle({ trip: { ...descriptor, tripId: 'T2' }, vehicle: { id: 'bus-B' }, timestamp: now / 1000 - 5, position: { latitude: 40.9, longitude: -74.05 } }) }] : []),
      ], { timestamp: now / 1000 })).buffer);
    }
    if (method === 'getTripUpdates') return new Response(new Uint8Array(binaryFeed([], { timestamp: now / 1000 })).buffer);
    return Response.json([]);
  };
  const Feed = createFeedClass(ds, fetch, () => now), router = createRouter(ds);
  const ctx = { storage, blockConcurrencyWhile: async <T,>(fn: () => Promise<T>) => fn(), waitUntil: () => { /* Finished by the next poll. */ } };
  const env = { HISTORY_COLLECTION: 'enabled', RAW_ARCHIVE: 'enabled', BUSDV_RAW: 'enabled', SECOND_FEED_GPS: flag,
    NJT_API_USERNAME: 'synthetic', NJT_API_PASSWORD: 'synthetic', HISTORY_ARCHIVE: bucket,
    FEED: { idFromName: () => 'one', get: () => actor } };
  // Cloudflare drops the idle object between polls, so every poll here starts a new one from the saved state.
  let actor = new Feed(ctx, env);
  const json = async (path: string) => {
    const response = await router.fetch(new Request(`https://worker.invalid${path}`, { headers: { origin: 'https://jwchr.github.io' } }), env);
    expect(response.status).toBe(200);
    return response.json();
  };
  const poll = async (step = 30_000) => { now += step; if (moving) lat = Math.round((lat + 0.001) * 1000) / 1000; actor = new Feed(ctx, env); await actor.alarm(); };
  const restart = (flag?: string) => { env.SECOND_FEED_GPS = flag; actor = new Feed(ctx, env); };
  /** What each history batch saved: the main feed's records, and the second feed's positions beside them. */
  const batches = () => db.prepare('SELECT body FROM dale_history_batches ORDER BY attempt').all().map(row => JSON.parse(String(row.body)) as { records: unknown[]; census: unknown[]; standIns?: { observedAt: number }[] });
  return { upstream, poll, restart, values, batches, still: () => { moving = false; }, move: () => { moving = true; }, breakSecond: (down: boolean) => { secondDown = down; }, now: () => now, drop: () => { listed = false; }, addOther: () => { other = true; }, breakMain: () => { mainDown = true; },
    live: async () => parseLiveSnapshot(await json('/v1/live?trip=T1&date=20261104'), ds, 'T1', '20261104', now),
    buses: async () => (await json('/v1/buses')).buses,
    departure: async () => (await json(`/v1/departures?q=${encodeURIComponent(JSON.stringify([{ tripId: 'T1', serviceDate: '20261104', stopIndex: 0, toStopIndex: 2 }]))}`)).items[0],
    status: () => json('/v1/status'), collection: () => json('/v1/collection') };
}

it('keeps a bus on its trip in all three rider answers after the main feed drops it', async () => {
  const h = harness('on');
  await h.poll(); await h.poll();
  expect((await h.live()).observations).toEqual([{ tripInstanceId: 'T1@20261104', vehicleId: 'bus-A', observedAt: h.now() - 5_000, lat: 40.802, lon: expect.closeTo(-74.04, 4) }].map(o => ({ ...o, lat: expect.closeTo(40.802, 4) })));
  h.drop(); await h.poll();
  const before = h.upstream.length;
  expect((await h.live()).observations).toEqual([{ tripInstanceId: 'T1@20261104', vehicleId: 'bus-A', observedAt: h.now(), lat: 40.803, lon: -74.04, via: 'busdv2' }]);
  expect(await h.buses()).toEqual([expect.objectContaining({ trip: 'T1@20261104', lat: 40.803, observedAt: h.now(), via: 'busdv2' })]);
  h.restart('on');
  expect((await h.departure()).gps).toMatchObject({ vehicleId: 'bus-A', via: 'busdv2', observedAt: h.now() });
  expect(h.upstream).toHaveLength(before);
});

it('adds the dropped bus beside the buses the main feed still lists', async () => {
  const h = harness('on');
  h.addOther(); await h.poll(); h.drop(); await h.poll();
  // Only the bus the second feed placed says so.
  expect((await h.buses()).map((b: { trip: string; via?: string }) => [b.trip, b.via])).toEqual([['T1@20261104', 'busdv2'], ['T2@20261104', undefined]]);
});

it('keeps status counts and the saved main feed free of second-feed positions', async () => {
  const h = harness('on');
  await h.poll(); h.drop(); await h.poll();
  expect((await h.live()).observations).toHaveLength(1);
  expect(await h.status()).toMatchObject({ reportingBuses: 0, exampleTrip: null });
  expect(h.values.get('state-v1')).toMatchObject({ vehicles: { observations: [] }, secondFeed: { buses: { 'bus-A': { trip: 'T1@20261104' } } } });
});

it('changes nothing while the switch is off', async () => {
  for (const flag of [undefined, 'off']) {
    const h = harness(flag);
    await h.poll(); h.drop(); await h.poll();
    expect((await h.live()).observations).toEqual([]);
    expect(await h.buses()).toEqual([]);
    expect(h.values.get('state-v1')).toMatchObject({ vehicles: { observations: [] } });
    expect((h.values.get('state-v1') as { secondFeed?: unknown }).secondFeed).toBeUndefined();
  }
});

it('drops the saved positions when the switch is turned off', async () => {
  const h = harness('on');
  await h.poll(); h.drop(); await h.poll();
  expect(await h.buses()).toHaveLength(1);
  h.restart();
  expect(await h.buses()).toEqual([]);
});

it('adds no bus once the main feed itself is down', async () => {
  const h = harness('on');
  await h.poll(); h.breakMain();
  for (let i = 0; i < 5; i++) await h.poll();
  const answer = await h.live();
  expect(answer.vehicles.state).not.toBe('ok');
  expect(answer.observations.filter(o => o.via)).toEqual([]);
});

it('saves a dropped bus beside the main feed\'s records, once for each new place', async () => {
  const h = harness('on');
  await h.poll(); await h.poll();
  expect(h.batches().map(b => [b.records.length, b.standIns])).toEqual([[1, undefined], [1, undefined]]);
  h.drop(); await h.poll();
  const first = { tripInstanceId: 'T1@20261104', vehicleId: 'bus-A', observedAt: h.now(), lat: 40.803, lon: -74.04, via: 'busdv2' };
  expect(h.batches()[2]).toMatchObject({ records: [], census: [], standIns: [first] });
  expect(JSON.stringify(await h.collection())).not.toMatch(/standIn|bus-A|T1@/);
  // Standing still, or an answer that never came, adds nothing; the next new place does.
  h.still(); await h.poll();
  h.breakSecond(true); await h.poll();
  expect(h.batches().slice(3).map(b => b.standIns)).toEqual([undefined, undefined]);
  h.breakSecond(false); h.move(); await h.poll();
  expect(h.batches()).toHaveLength(6);
  expect(h.batches()[5]!.standIns).toEqual([{ ...first, observedAt: h.now(), lat: 40.804 }]);
});

it('saves no second-feed position while the main feed has the bus, is down, or the switch is off', async () => {
  const listed = harness('on'), down = harness('on'), off = harness();
  for (const h of [listed, down, off]) await h.poll();
  down.breakMain(); off.drop();
  for (const h of [listed, down, off]) for (let i = 0; i < 6; i++) await h.poll();
  for (const h of [listed, down, off]) {
    expect(h.batches().length).toBeGreaterThan(5);
    expect(h.batches().filter(b => b.standIns)).toEqual([]);
  }
});

it('forgets the saved positions when the schedule changes, so no old trip is saved under the new one', async () => {
  // The second feed's last place is newer than the main feed's, and its next answer never comes: only the saved place is left.
  const saved = async (before: (h: ReturnType<typeof harness>) => void) => {
    const h = harness('on');
    await h.poll(); await h.poll(); h.drop(); h.breakSecond(true); before(h); await h.poll();
    return h.batches().flatMap(b => b.standIns ?? []);
  };
  expect(await saved(() => { /* the same schedule */ })).toHaveLength(1);
  expect(await saved(h => { h.values.set('state-v1', { ...h.values.get('state-v1') as object, feedVersion: 'an-older-schedule' }); })).toEqual([]);
});
