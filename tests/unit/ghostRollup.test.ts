import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIVE_SOURCE } from '../../src/domain/liveBus';
import { busDvBoardSightings } from '../../worker/busdv-archive';
import { BOARD_KEEP_MS, GhostBoardStore } from '../../worker/ghost-board-store';
import { appendGhostRuns, ghostBucket, ghostBusId, ghostFixRecorder, ghostSchedule, makeGhostRollup, matchGhostBoards,
  oftenMissing, type GhostBucket, type GhostRollup, type GhostRuns, type GhostTrips } from '../../worker/ghost-rollup';
import { HistoryArchive, type HistoryBucket } from '../../worker/history-archive';
import { HistoryJournal, type HistoryStorage } from '../../worker/history-journal';
import { readOwnerRoutes, rollupKey } from '../../worker/owner-routes';
import { newRawArchiveState, RawArchive } from '../../worker/raw-archive';
import { createFeedClass, createRouter } from '../../worker/service';
import { readGhostRuns, TransitTrouble } from '../../worker/transit-trouble';
import { METHOD_VERSION } from '../../worker/transit-trouble-summary';
import { dayWindow, foldPoll, matchContext, newWork, utcDate } from '../../worker/transit-trouble-reducer';
import { batch, date, east, fixture, point, SECRET, service, STOP, TRIP, VEHICLE } from '../helpers/transitTrouble';

const AT = east('08:10:00');
const MINUTE = 60_000;
const instance = `${TRIP}@${date}`;
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const nextMorning = east('00:15:00', '2026-12-02');
const rollupDate = '2026-12-01';
const secondStop = 'synthetic-end';
const alternateBus = 'SYNTH_SECOND_NUMBER';
const health = () => ({ since: 0, failures: [] as [number, number][] });
const latitudeFor500m = 500 / 6_371_000 * (180 / Math.PI);

function schedule(at = 8 * 3600 + 10 * 60) {
  const ds = fixture('synthetic-ghost', [service(at), service(at, 'synthetic-return', 'opposite')]);
  ds.routes[0]!.shortName = '166';
  ds.stops[0]!.lat = 0; ds.stops[0]!.lon = 0; ds.stops[0]!.code = 'SYNTH_CODE';
  ds.stops[1]!.terminal = 'PABT'; ds.stops[1]!.lat = 0; ds.stops[1]!.lon = 0;
  ds.patterns[1]!.stopIds = [secondStop, STOP];
  return ds;
}
const planned = () => ghostSchedule(schedule(), date);
const aBoard = { stop: STOP, route: '166', direction: null, scheduledAt: AT, bus: VEHICLE, seenAt: AT - MINUTE } as const;
const fix = (at: number, km = 0, vehicleId = VEHICLE, tripInstanceId: string | null = instance) =>
  ({ vehicleId, tripInstanceId, observedAt: at, lat: latitudeFor500m * km / 0.5, lon: 0 });
const testFix = (trips: GhostTrips, at: number, km?: number, bus?: string, instance?: string | null) => ghostFixRecorder(trips)(fix(at, km, bus, instance), at);

function day(n: number, forward: GhostBucket, reverse: GhostBucket = 'neither') {
  const trips = planned();
  const rollup = makeGhostRollup(`2026-12-${String(n).padStart(2, '0')}`, trips, 'complete', 'complete');
  const buckets = [forward, reverse];
  for (const [i, trip] of rollup.trips.entries()) {
    const bucket = buckets[i]!;
    trip.bucket = bucket;
    const group = rollup.groups.find(group => group.route === '166' && group.direction === trip.key[1])!;
    group.neither = 0; group[bucket] = 1;
  }
  return rollup;
}

const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function sqlite() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const kv = new Map<string, unknown>();
  const storage = {
    sql: { get databaseSize() { return Number(db.prepare('PRAGMA page_count').get()!.page_count) * 4096; },
      exec: (query: string, ...args: (string | number | null)[]) => {
        const rows = db.prepare(query).all(...args);
        return { toArray: () => rows };
      } },
    transactionSync<T>(fn: () => T) {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    get: async <T,>(key: string) => structuredClone(kv.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); },
    getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {},
  } satisfies HistoryStorage & Record<string, unknown>;
  return { db, storage };
}
function fakeR2() {
  const available = new Map<string, Uint8Array<ArrayBuffer>>();
  const bucket = {
    put: vi.fn(async (key: string, data: ArrayBuffer, options: Parameters<HistoryBucket['put']>[2]) => {
      expect(options.onlyIf.etagDoesNotMatch).toBe('*');
      if (!available.has(key)) available.set(key, new Uint8Array(data));
    }),
    get: vi.fn(async (key: string) => {
      const data = available.get(key);
      return data ? { size: data.byteLength, arrayBuffer: async () => data.slice().buffer } : null;
    }),
    list: vi.fn(async ({ prefix, startAfter, limit }: { prefix: string; startAfter?: string; limit: number }) => {
      const keys = [...available.keys()].filter(key => key.startsWith(prefix) && (!startAfter || key > startAfter)).sort();
      return { objects: keys.slice(0, limit).map(key => ({ key, size: available.get(key)!.byteLength })), truncated: keys.length > limit };
    }),
  };
  return { bucket, available };
}

function journalContext(ds: ReturnType<typeof schedule>, r2: ReturnType<typeof fakeR2>) {
  const version = ds.meta.feedVersion;
  const seal = (raw: Uint8Array<ArrayBuffer>, path: string, kind: string, fields: object) => {
    const rawSHA256 = sha(raw), key = path + rawSHA256 + '.json.gz', zipped = new Uint8Array(gzipSync(raw));
    r2.available.set(key, zipped);
    r2.available.set(key + '.manifest.json', encode({ v: 1, kind, feedVersion: version, rawSHA256, rawBytes: raw.byteLength,
      gzipSHA256: sha(zipped), gzipBytes: zipped.byteLength, ...fields }));
    return { manifest: key + '.manifest.json', hash: rawSHA256 };
  };
  const ctx = seal(encode(ds), `v1/schedules/${sha(version).slice(0, 24)}/`, 'schedule', {});
  return (at: number, payload: ReturnType<typeof batch>) => seal(encode({ ...payload, v: 1, contextKey: `${version}:${ctx.hash}` }),
    `v1/${utcDate(at)}/batches/${at}-`, 'batch', { contextManifestKey: ctx.manifest, attempt: at });
}

function bundle(seenAt: number, vehicle_id: string | null = VEHICLE) {
  const responses = [{ method: 'getBusDV' as const, status: 'ok' as const, stop: STOP, receivedAt: seenAt, text: JSON.stringify({ DVTrip: [
    { public_route: '166', sched_dep_time: '12/01/2026 08:10:00 AM', vehicle_id },
    { public_route: '165', header: '165T Synthetic', sched_dep_time: '12/01/2026 08:10:00 AM', vehicle_id },
    { public_route: '165', header: '165P Synthetic', sched_dep_time: '12/01/2026 08:10:00 AM', vehicle_id },
    { public_route: '166', sched_dep_time: 'invalid', vehicle_id },
  ] }) }];
  return { feed: 'busdv-poll' as const, receivedAt: seenAt, bytes: encode({ responses }), boardSightings: busDvBoardSightings(responses) };
}

describe('nightly No GPS detected classification', () => {
  it('produces each of the four buckets, including the exact 0.5 km threshold', () => {
    const trips = planned(), trip = trips[instance]!;
    expect(ghostBucket(trip)).toBe('neither');
    matchGhostBoards(trips, [aBoard]);
    expect(ghostBucket(trip)).toBe('boardNoGps');
    testFix(trips, AT, 0.499);
    expect(ghostBucket(trip)).toBe('gpsNotMoved');
    testFix(trips, AT + 1_000, 0.5);
    expect(trip.gps?.maxKm).toBeCloseTo(0.5, 12);
    expect(ghostBucket(trip)).toBe('moved');
    const result = makeGhostRollup(rollupDate, trips, 'complete', 'complete');
    expect(result.groups.find(g => g.route === '166' && g.direction === 0)).toMatchObject({ scheduled: 1, moved: 1 });
    expect(JSON.stringify(result)).not.toContain(VEHICLE);
    expect(JSON.stringify(result)).not.toContain(TRIP);
  });

  it.each([[-11, 'neither'], [-10, 'moved'], [30, 'moved'], [31, 'neither']])('applies the GPS window at minute %s', (minutes, bucket) => {
    const trips = planned();
    testFix(trips, AT + minutes * MINUTE, 0.6);
    expect(ghostBucket(trips[instance]!)).toBe(bucket);
  });

  it('requires the same reporting bus to move and uses board-number GPS only inside the window', () => {
    const trips = planned(), trip = trips[instance]!;
    matchGhostBoards(trips, [aBoard]);
    testFix(trips, AT, 0, VEHICLE, null);
    testFix(trips, AT + 31 * MINUTE, 0.6, VEHICLE, null);
    testFix(trips, AT - 11 * MINUTE, 0.6, alternateBus);
    expect(ghostBucket(trip)).toBe('gpsNotMoved');
    // An exact trip ID outside the window still does not count as movement (CodeRabbit, #428).
    testFix(trips, AT + 31 * MINUTE, 0.6);
    expect(ghostBucket(trip)).toBe('gpsNotMoved');
    testFix(trips, AT + 30 * MINUTE, 0.6);
    expect(ghostBucket(trip)).toBe('moved');
  });

  it('matches the first stop ID or code, including one minute at either end, and PABT only for trips that leave PABT', () => {
    const trips = planned(), returnTrip = trips[`synthetic-return@${date}`]!;
    const trip = trips[instance]!;
    expect(trip.boardStops).not.toContain('PABT');
    expect(returnTrip.boardStops).toContain('PABT');
    // The PABT board lists departures from PABT, so it never marks the NY-bound trip that ends there.
    matchGhostBoards(trips, [{ ...aBoard, stop: 'wrong', scheduledAt: AT }, { ...aBoard, scheduledAt: AT - MINUTE - 1 },
      { ...aBoard, stop: 'PABT', direction: 0, scheduledAt: AT + 1 }, { ...aBoard, stop: 'PABT', direction: null, scheduledAt: AT }]);
    expect(trip.onBoard).toBe(false);
    expect(returnTrip.onBoard).toBe(true);
    returnTrip.onBoard = false;
    matchGhostBoards(trips, [{ ...aBoard, stop: 'SYNTH_CODE', scheduledAt: AT - MINUTE }, { ...aBoard, stop: 'PABT', scheduledAt: AT + MINUTE }]);
    expect(trip.onBoard).toBe(true);
    expect(returnTrip.onBoard).toBe(true);
  });

  it('uses GTFS service dates, including a next-calendar-day departure and both clock-change boundaries', () => {
    const ds = schedule(24 * 3600 + 10 * 60);
    const overnight = ghostSchedule(ds, date)[instance]!;
    expect(overnight.scheduledAt).toBe(east('00:10:00', '2026-12-02'));
    expect(overnight.key[4]).toBe('24:10');
    const early = ghostSchedule(schedule(10 * 60), date)[instance]!;
    expect(early.key[4]).toBe('00:10');
    expect(early.key).not.toEqual(overnight.key);
    const dst = schedule(90 * 60);
    expect(ghostSchedule(dst, '20261101')[`${TRIP}@20261101`]!.scheduledAt).toBe(Date.parse('2026-11-01T01:30:00-05:00'));
    expect(ghostSchedule(dst, '20260308')[`${TRIP}@20260308`]!.scheduledAt).toBe(Date.parse('2026-03-08T00:30:00-05:00'));
  });

  it('flags exactly three of the last seven scheduled runs, excludes an eighth miss, and keeps directions separate', () => {
    const days = Array.from({ length: 8 }, (_, i) => day(i + 1,
      [0, 2, 5, 7].includes(i) ? 'boardNoGps' : 'gpsNotMoved', [0, 1, 3].includes(i) ? 'boardNoGps' : 'neither'));
    expect(oftenMissing(days, '166')).toEqual([{ key: days[7]!.trips[0]!.key, scheduledAt: AT,
      datesMissed: ['2026-12-08', '2026-12-06', '2026-12-03'] }]);
    expect(oftenMissing(days.slice(0, 7), '166').map(flag => flag.key[1])).toEqual([0, 1]);
    expect(oftenMissing(Array.from({ length: 7 }, (_, i) => day(i + 1, 'gpsNotMoved')), '166')).toEqual([]);
  });

  it('drops a key with no run for more than 35 days, and a holiday key only after 400', () => {
    const runs: GhostRuns = {};
    const later = (date: string): GhostRollup => ({ ...day(2, 'moved'), date, trips: [] });
    appendGhostRuns(runs, day(1, 'boardNoGps'));
    appendGhostRuns(runs, later('2027-01-05'));
    expect(Object.keys(runs)).toHaveLength(2);
    appendGhostRuns(runs, later('2027-01-06'));
    expect(runs).toEqual({});
    const holiday = day(1, 'boardNoGps');
    for (const trip of holiday.trips) trip.key = [...trip.key.slice(0, 5), 'holiday'] as GhostRollup['trips'][number]['key'];
    appendGhostRuns(runs, holiday);
    appendGhostRuns(runs, later('2028-01-05'));
    expect(Object.keys(runs)).toHaveLength(2);
    appendGhostRuns(runs, later('2028-01-06'));
    expect(runs).toEqual({});
  });
});

it('indexes 30 verified bundles as one sighting per route and prunes only older rows', async () => {
  const { db, storage } = sqlite(), { bucket } = fakeR2();
  const reserve = vi.fn(() => true), board = new GhostBoardStore(storage, reserve, health());
  const rawState = newRawArchiveState();
  const index = { save: (rows: ReturnType<typeof busDvBoardSightings>, now: number) => board.save(rows, now), failed: vi.fn() };
  const archive = new RawArchive(rawState, { reserveRaw: () => undefined }, bucket, async () => {}, index);
  const first = AT - MINUTE;
  expect(bundle(first, null).boardSightings.map(row => [row.route, row.bus, row.direction])).toEqual([['166', '', null], ['165T', '', null]]);
  for (let i = 0; i < 30; i++) await archive.capture([bundle(first + i)], first + i, []);
  expect(db.prepare('SELECT route, bus, first_seen FROM dale_ghost_board ORDER BY route').all()).toEqual([
    { route: '165T', bus: VEHICLE, first_seen: first }, { route: '166', bus: VEHICLE, first_seen: first },
  ]);
  // One table setup and one write reservation for the two new rows; the 29 repeat polls reserve nothing.
  expect(reserve.mock.calls).toEqual([[8, first, 2500], [3, first, 2500]]);
  expect(index.failed).not.toHaveBeenCalled();
  board.prune(AT + BOARD_KEEP_MS);
  expect(db.prepare('SELECT count(*) AS n FROM dale_ghost_board').get()?.n).toBe(2);
  board.prune(AT + BOARD_KEEP_MS + MINUTE);
  expect(db.prepare('SELECT count(*) AS n FROM dale_ghost_board').get()?.n).toBe(0);
});

it('waits for raw archive readback and indexes a pending board after restart without changing the bundle', async () => {
  const { db, storage } = sqlite(), { bucket, available } = fakeR2();
  const board = new GhostBoardStore(storage, () => true, health()), rawState = newRawArchiveState();
  const index = { save: (rows: ReturnType<typeof busDvBoardSightings>, now: number) => board.save(rows, now), failed: vi.fn() };
  const start = (state: typeof rawState) => new RawArchive(state, { reserveRaw: () => undefined }, bucket, async () => {}, index);
  const put = bucket.put.getMockImplementation()!;
  const response = bundle(AT);
  bucket.put.mockImplementation(async (...args) => {
    if (args[0].endsWith('manifest.json')) throw new Error('synthetic manifest failure');
    await put(...args);
  });
  await start(rawState).capture([response], AT, []);
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='dale_ghost_board'").get()).toBeUndefined();
  // Not indexed yet, and maybe not before that night's count: its receipt time is marked (Neon, #428).
  expect(index.failed.mock.calls).toEqual([[AT]]);
  const original = [...available.values()][0];
  bucket.put.mockImplementation(put);
  await start(structuredClone(rawState)).capture([], AT + MINUTE, []);
  expect(db.prepare('SELECT count(*) AS n FROM dale_ghost_board').get()?.n).toBe(2);
  expect([...available.values()][0]).toBe(original);
});

describe('board rows that are dropped mark the ghost count partial (Neon, #428)', () => {
  const setup = () => {
    const { storage } = sqlite(), r2 = fakeR2(), state = health();
    const board = new GhostBoardStore(storage, () => true, state), rawState = newRawArchiveState();
    const index = { save: vi.fn((rows: ReturnType<typeof busDvBoardSightings>, now: number) => board.save(rows, now)), failed: vi.fn((at: number) => board.failed(at)) };
    const reserveRaw = vi.fn((..._args: unknown[]): string | undefined => undefined);
    const start = (raw = rawState) => new RawArchive(raw, { reserveRaw }, r2.bucket, async () => {}, index);
    return { ...r2, state, rawState, index, start, reserveRaw };
  };

  it('marks a bundle rejected for a secret, at its receipt time', async () => {
    const { index, start } = setup();
    await start().capture([bundle(AT)], AT + MINUTE, ['165T Synthetic']);
    expect(index.save).not.toHaveBeenCalled();
    expect(index.failed.mock.calls).toEqual([[AT]]);
  });

  it('marks a bundle skipped because eight are already waiting', async () => {
    const { index, start, rawState, bucket } = setup();
    bucket.put.mockRejectedValue(new Error('synthetic R2 outage'));
    const archive = start();
    for (let i = 0; i < 8; i++) await archive.capture([bundle(AT + i * 1000)], AT + i * 1000, []);
    expect(rawState.pending).toHaveLength(8);
    index.failed.mockClear();
    await archive.capture([bundle(AT + 9000)], AT + 9000, []);
    expect(index.failed.mock.calls.map(([at]) => at)).toContain(AT + 9000);
  });

  it('marks a pending bundle whose original is gone when recovery finds nothing', async () => {
    const { index, start, rawState, bucket, available } = setup();
    const put = bucket.put.getMockImplementation()!;
    bucket.put.mockImplementation(async (...args) => { if (args[0].endsWith('manifest.json')) throw new Error('synthetic manifest failure'); await put(...args); });
    await start().capture([bundle(AT)], AT, []);
    available.clear();
    bucket.put.mockImplementation(put);
    const restarted = start(structuredClone(rawState));
    index.failed.mockClear();
    await restarted.capture([], AT + MINUTE, []);
    expect(index.save).not.toHaveBeenCalled();
    expect(index.failed.mock.calls).toEqual([[AT]]);
  });

  it('marks a bundle the raw byte budget refuses (CodeRabbit, #428)', async () => {
    const { index, start, reserveRaw } = setup();
    reserveRaw.mockReturnValue('free-storage-budget');
    await start().capture([bundle(AT)], AT, []);
    expect(index.save).not.toHaveBeenCalled();
    expect(index.failed.mock.calls).toEqual([[AT]]);
  });

  it('marks a new bundle dropped because recovery credit is refused (CodeRabbit, #428)', async () => {
    const { index, start, rawState, bucket, reserveRaw } = setup();
    const put = bucket.put.getMockImplementation()!;
    bucket.put.mockImplementation(async (...args) => { if (args[0].endsWith('manifest.json')) throw new Error('synthetic manifest failure'); await put(...args); });
    await start().capture([bundle(AT)], AT, []);
    bucket.put.mockImplementation(put);
    const saved = structuredClone(rawState);
    saved.credit.a = 0; saved.credit.b = 0;
    reserveRaw.mockReturnValue('free-operation-budget');
    const restarted = start(saved);
    index.failed.mockClear();
    await restarted.capture([bundle(AT + MINUTE)], AT + MINUTE, []);
    expect(saved.pending).toHaveLength(1);
    expect(index.failed.mock.calls).toEqual([[AT + MINUTE]]);
  });

  it('marks receipts still waiting with board rows when the Worker restarts (CodeRabbit, #428)', async () => {
    const { index, start, rawState, bucket } = setup();
    const put = bucket.put.getMockImplementation()!;
    bucket.put.mockImplementation(async (...args) => { if (args[0].endsWith('manifest.json')) throw new Error('synthetic manifest failure'); await put(...args); });
    await start().capture([bundle(AT)], AT, []);
    index.failed.mockClear();
    start(structuredClone(rawState));
    expect(index.failed.mock.calls).toEqual([[AT]]);
  });

  it('keeps failure spans sorted and merged when a late failure names an older receipt', () => {
    const { storage } = sqlite(), state = health(), board = new GhostBoardStore(storage, () => true, state);
    board.failed(AT + 60 * MINUTE);
    board.failed(AT);
    board.failed(AT + 5 * MINUTE);
    expect(state.failures).toEqual([[AT, AT + 5 * MINUTE], [AT + 60 * MINUTE, AT + 60 * MINUTE]]);
    board.failed(AT + 55 * MINUTE);
    expect(state.failures).toEqual([[AT, AT + 5 * MINUTE], [AT + 55 * MINUTE, AT + 60 * MINUTE]]);
    expect(board.coverage(planned(), AT)).toBe('partial');
  });
});

it('replays archived GPS through the end of an overnight window, then writes once even after a lost put acknowledgement', async () => {
  const at = east('00:20:00', '2026-12-02'), ds = schedule(24 * 3600 + 20 * 60);
  const { storage } = sqlite(), r2 = fakeR2(), { bucket } = r2;
  const journal = new HistoryJournal(storage, ds, ds.meta.feedVersion);
  journal.setEnabled(true, AT);
  const archive = new HistoryArchive(storage, journal, bucket);
  const board = new GhostBoardStore(storage, (units, now, keep) => journal.reserveSpareWrites(units, now, keep), health());
  board.save([{ ...aBoard, scheduledAt: at, seenAt: at - MINUTE }], at);
  const seal = journalContext(ds, r2);
  const seen = at + 30 * MINUTE;
  const direct = point(seen);
  const boardOnly = { ...point(seen, date, 'unknown', alternateBus), ...fix(seen, 0, alternateBus, null), qualification: 'unmatched' };
  board.save([{ ...aBoard, direction: 1, stop: 'PABT', bus: alternateBus, scheduledAt: at, seenAt: at - MINUTE }], at);
  const payload = batch(ds, seen, [direct]);
  payload.census?.push(boardOnly);
  payload.records.push({ source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, generatedAt: seen, receivedAt: seen,
    route: '166', direction: 0, serviceDate: date, observation: { ...direct, ...fix(seen, 0.6) } });
  seal(seen, payload);
  const start = () => new TransitTrouble(storage, journal, bucket, { ds, board, archive, bucket });
  let job = start();
  await job.step(nextMorning, 5000);
  expect(bucket.list).not.toHaveBeenCalled();
  const key = rollupKey(rollupDate);
  const put = bucket.put.getMockImplementation()!;
  bucket.put.mockImplementationOnce(async (...args) => { await put(...args); throw new Error('synthetic lost acknowledgement'); });
  let now = seen + 3 * MINUTE;
  for (let step = 0; step < 10 && !r2.available.has(key); step++, now += MINUTE) await job.step(now, 5000);
  expect(r2.available.has(key)).toBe(true);
  expect(readGhostRuns(storage)).toBeUndefined();
  expect(job.health(now).reason).toBe('rollup-archive-retry');
  job = start();
  for (let step = 0; step < 4; step++, now += MINUTE) await job.step(now, 5000);
  const rollup = JSON.parse(new TextDecoder().decode(r2.available.get(key))) as GhostRollup;
  expect(rollup.gpsCoverage).toBe('partial');
  expect(rollup.trips.map(trip => [trip.key[1], trip.bucket])).toEqual([[0, 'moved'], [1, 'gpsNotMoved']]);
  expect(Object.values(readGhostRuns(storage)!).map(trip => trip.runs)).toEqual([[[rollupDate, false]], [[rollupDate, false]]]);
  expect(bucket.put.mock.calls.map(([key]) => key)).toEqual([key]);
  expect(bucket.list.mock.calls.every(([query]) => query.prefix.startsWith('v1/') && !query.prefix.includes('raw/'))).toBe(true);
});

it('serves owner-only directions, named stops, missing days and prior runs within the R2 read cap', async () => {
  const ds = schedule(), { storage, db } = sqlite(), { bucket, available } = fakeR2();
  const unexpectedFetch = vi.fn(async () => { throw new Error('unexpected synthetic upstream call'); }) as typeof fetch;
  const Feed = createFeedClass(ds, unexpectedFetch, () => east('09:00:00', '2026-12-09'));
  const env = { NJT_API_USERNAME: '', NJT_API_PASSWORD: '', HISTORY_COLLECTION: 'enabled', HISTORY_ARCHIVE: bucket, OWNER_HISTORY_SECRET: SECRET,
    FEED: { idFromName: () => 'synthetic', get: () => feed } };
  const feed = new Feed({ storage, blockConcurrencyWhile: fn => fn() }, env);
  const router = createRouter(ds);
  const get = (query: string, key?: string) => router.fetch(new Request(`https://worker.invalid/v1/owner/routes?${query}`, {
    headers: key ? { authorization: `Bearer ${key}` } : undefined,
  }), env);
  for (const [query, key, status] of [['route=166', undefined, 401], ['route=166', 'SYNTH_WRONG', 401],
    ['route=166&days=15', SECRET, 400], ['route=166&days=0', SECRET, 400], ['route=160', SECRET, 400]] as const) {
    const response = await get(query, key);
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).not.toHaveProperty('days');
  }
  expect(bucket.get).not.toHaveBeenCalled();
  const latest = day(8, 'boardNoGps'); available.set(rollupKey(latest.date), encode(latest));
  const runs: GhostRuns = {};
  [day(2, 'boardNoGps'), day(5, 'boardNoGps'), latest].forEach(value => appendGhostRuns(runs, value));
  db.exec('CREATE TABLE dale_trouble_scratch (method INTEGER, kind TEXT, part INTEGER, body TEXT)');
  db.prepare("INSERT INTO dale_trouble_scratch VALUES(?,'ghost-runs',0,?)").run(METHOD_VERSION, JSON.stringify(runs));
  const response = await get('route=166&days=2', SECRET);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.json()).toMatchObject({ route: '166', lastBoardIndexFailureAt: null, boardIndexFailureTrackedSince: null, days: [
    { date: '2026-12-08', status: 'available', boardCoverage: 'complete', directions: [{ direction: 0, boardNoGps: 1 }, { direction: 1, neither: 1 }] },
    { date: '2026-12-07', status: 'missing' },
  ], oftenMissing: [{ route: '166', direction: 0, firstStop: ds.stops[0]!.name, lastStop: ds.stops[1]!.name, scheduledTime: '8:10 AM', scheduledAt: AT,
    datesMissed: ['2026-12-08', '2026-12-05', '2026-12-02'] }] });
  expect(bucket.get.mock.calls).toEqual([[rollupKey('2026-12-08')], [rollupKey('2026-12-07')]]);
  bucket.get.mockClear();
  expect((await get('route=166', SECRET)).status).toBe(200);
  expect(bucket.get).toHaveBeenCalledTimes(7);
  expect(bucket.list).not.toHaveBeenCalled();
  expect(unexpectedFetch).not.toHaveBeenCalled();
  available.set(rollupKey(latest.date), encode({ ...latest, vehicleId: VEHICLE }));
  const corrupt = await get('route=166&days=1', SECRET);
  expect(corrupt.status).toBe(503);
  expect(await corrupt.text()).not.toContain(VEHICLE);
  const { boardCoverage: _dropped, ...noCoverage } = latest;
  available.set(rollupKey(latest.date), encode(noCoverage));
  expect((await get('route=166&days=1', SECRET)).status).toBe(503);
  available.set(rollupKey(latest.date), encode({ ...latest, boardCoverage: 'unknown' }));
  expect((await get('route=166&days=1', SECRET)).status).toBe(503);
  available.set(rollupKey(latest.date), encode(latest));
  const tracked = await readOwnerRoutes(bucket, ds, { route: '166', days: 1 }, east('09:00:00', '2026-12-09'), { lastFailureAt: AT, trackedSince: AT - MINUTE });
  expect(await tracked.json()).toMatchObject({ lastBoardIndexFailureAt: AT, boardIndexFailureTrackedSince: AT - MINUTE });
});


it('keeps a synthetic full replay page at one GPS accumulator per scheduled trip', () => {
  const ds = schedule(), { storage, db } = sqlite();
  ds.trips = Array.from({ length: 600 }, (_, i) => service(8 * 3600 + 10 * 60 + Math.floor(i / 2) * MINUTE / 1000,
    `Synthetic-${i}`, i % 2 ? 'opposite' : 'pattern'));
  const reserve = vi.fn(() => true), board = new GhostBoardStore(storage, reserve, health());
  const trips = ghostSchedule(ds, date), work = newWork();
  const rows = ds.trips.slice(0, 180).map((trip, i) => ({ ...aBoard, stop: i % 2 ? 'PABT' : STOP,
    direction: (i % 2) as 0 | 1, bus: `Synthetic-Bus-${i}`, scheduledAt: trips[`${trip.id}@${date}`]!.scheduledAt }));
  const boardCpuStart = process.cpuUsage();
  board.save(rows, AT);
  const boardCpu = process.cpuUsage(boardCpuStart);
  expect(reserve).toHaveBeenCalledWith(181, AT, 2500);
  reserve.mockClear();
  board.save(rows, AT + MINUTE);
  expect(reserve).not.toHaveBeenCalled();
  expect(db.prepare('SELECT count(*) AS n FROM dale_ghost_board').get()?.n).toBe(180);
  const replayCpuStart = process.cpuUsage();
  matchGhostBoards(trips, board.sightings(trips, AT));
  const ghost = { record: ghostFixRecorder(trips), troubleStart: dayWindow(date).start - 45 * MINUTE, earlyStart: dayWindow(date).start };
  const context = matchContext(ds), window = dayWindow(date);
  for (let i = 0; i < 32; i++) {
    const at = AT + 30_000 * i;
    const payload = batch(ds, at);
    payload.census = ds.trips.slice(0, 150).map((trip, n) => ({ ...point(at, date, trip.id, `Synthetic-Bus-${n}`),
      ...fix(at, 0.6, `Synthetic-Bus-${n}`, `${trip.id}@${date}`) }));
    foldPoll(work, window, at, payload, context, ghost);
  }
  const replayCpu = process.cpuUsage(replayCpuStart);
  const workBytes = encode(trips).byteLength;
  expect(Object.values(trips).filter(trip => trip.gps).length).toBe(150);
  expect(Object.values(trips).reduce((n, trip) => n + Object.keys(trip.gps?.vehicles ?? {}).length, 0)).toBe(150);
  if (process.env.DALE_GHOST_METER === '1') console.info('Synthetic ghost meter', JSON.stringify({
    boardRows: rows.length, reservedBoardWrites: 181, boardCpuMs: (boardCpu.user + boardCpu.system) / 1000,
    replayTrips: 600, polls: 32, fixes: 4800, replayCpuMs: (replayCpu.user + replayCpu.system) / 1000, workBytes,
    rollupBytes: encode(makeGhostRollup(rollupDate, trips, 'partial', 'complete')).byteLength,
  }));
});

describe('CodeRabbit fixes on #428', () => {
  it('trims bus numbers and ignores EMPTY or blank ones', () => {
    expect([ghostBusId(` ${VEHICLE} `), ghostBusId('EMPTY'), ghostBusId('  '), ghostBusId(7)]).toEqual([VEHICLE, undefined, undefined, undefined]);
    const trips = planned(), trip = trips[instance]!;
    matchGhostBoards(trips, [aBoard]);
    testFix(trips, AT, 0.6, ` ${VEHICLE} `, null);
    expect(ghostBucket(trip)).toBe('moved');
  });

  it('drops one bus at one time with two positions, and records identical repeats once', () => {
    const ds = schedule(), trips = ghostSchedule(ds, date), window = dayWindow(date), context = matchContext(ds);
    const record = vi.fn(ghostFixRecorder(trips));
    const ghost = { record, troubleStart: window.start, earlyStart: window.start };
    const row = (km: number) => ({ ...point(AT, date, TRIP, VEHICLE), ...fix(AT, km) });
    const conflicting = batch(ds, AT);
    conflicting.census = [row(0.6), row(0)];
    foldPoll(newWork(), window, AT, conflicting, context, ghost);
    expect(record).not.toHaveBeenCalled();
    expect(trips[instance]!.gps).toBeUndefined();
    const repeated = batch(ds, AT + 30_000);
    repeated.census = [row(0.6), row(0.6)];
    foldPoll(newWork(), window, AT + 30_000, repeated, context, ghost);
    expect(record).toHaveBeenCalledTimes(1);
    expect(ghostBucket(trips[instance]!)).toBe('moved');
  });

  it('keeps the trip-bearing row when a census repeat has the same bus, time and position (Neon, #428)', () => {
    const ds = schedule(), trips = ghostSchedule(ds, date), window = dayWindow(date), context = matchContext(ds);
    const record = vi.fn(ghostFixRecorder(trips));
    const ghost = { record, troubleStart: window.start, earlyStart: window.start };
    const matched = { ...point(AT, date, TRIP, VEHICLE), ...fix(AT, 0.6), tripInstanceId: instance };
    const poll = batch(ds, AT, [], [matched]);
    poll.census = [{ ...fix(AT, 0.6, VEHICLE, null), qualification: 'unmatched' }];
    foldPoll(newWork(), window, AT, poll, context, ghost);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0]).toMatchObject({ tripInstanceId: instance });
  });

  it('marks a gap when polls before the Trouble Tracker day are missing or unusable', () => {
    const ds = schedule(), window = dayWindow(date), context = matchContext(ds);
    const run = (times: number[], usable = true) => {
      const work = newWork(), trips = ghostSchedule(ds, date);
      const ghost = { record: ghostFixRecorder(trips), troubleStart: window.start, earlyStart: window.start - 15 * MINUTE };
      for (const at of times) foldPoll(work, window, at, usable ? batch(ds, at) : undefined, context, ghost);
      return work.ghostHasGap ?? false;
    };
    const steady = Array.from({ length: 32 }, (_, i) => window.start - 15 * MINUTE + i * 30_000);
    expect(run(steady)).toBe(false);
    expect(run([window.start])).toBe(true);
    expect(run(steady.filter((_, i) => i !== 10))).toBe(true);
    expect(run(steady, false)).toBe(true);
  });

  it('keeps board index failures as merged, pruned, capped spans and reports coverage', () => {
    const { storage } = sqlite(), state = { since: AT - 3 * 60 * MINUTE, failures: [] as [number, number][] };
    const board = new GhostBoardStore(storage, () => true, state);
    const trips = planned();
    expect(board.coverage({}, AT)).toBe('complete');
    expect(board.coverage(trips, AT)).toBe('complete');
    // A replay later than the 9-day keep has lost some rows, so it is never complete (CodeRabbit, #428).
    const from = Math.min(...Object.values(trips).map(trip => trip.scheduledAt)) - 60 * MINUTE;
    expect(board.coverage(trips, from + BOARD_KEEP_MS)).toBe('complete');
    expect(board.coverage(trips, from + BOARD_KEEP_MS + 1)).toBe('partial');
    board.failed(AT - 2 * 60 * MINUTE);
    expect(board.coverage(trips, AT)).toBe('complete');
    board.failed(AT + 5 * MINUTE);
    board.failed(AT + 14 * MINUTE);
    expect(state.failures.at(-1)).toEqual([AT + 5 * MINUTE, AT + 14 * MINUTE]);
    expect(board.lastFailureAt).toBe(AT + 14 * MINUTE);
    expect(board.coverage(trips, AT)).toBe('partial');
    expect(new GhostBoardStore(storage, () => true, { since: AT - 30 * MINUTE, failures: [] }).coverage(trips, AT)).toBe('partial');
    for (let i = 1; i <= 60; i++) board.failed(AT + i * 20 * MINUTE);
    expect(state.failures).toHaveLength(50);
    expect(state.failures[0]![0]).toBe(AT - 2 * 60 * MINUTE);
    board.failed(AT + BOARD_KEEP_MS + 2 * 60 * MINUTE);
    expect(state.failures[0]![1]).toBeGreaterThanOrEqual(AT + 2 * 60 * MINUTE);
  });
});
