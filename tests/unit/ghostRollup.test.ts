import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import bindings from 'gtfs-realtime-bindings';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDataset } from '../../src/domain/dataset';
import { LIVE_MAX_AGE_MS, LIVE_SOURCE } from '../../src/domain/liveBus';
import { addDays } from '../../src/domain/time';
import { BOARD_GAP_MS, BUSDV_REQUEST_LIMIT, busDvBoardSightings, newBusDvState, VEHICLE_MODES, type BusDvState } from '../../worker/busdv-archive';
import { BOARD_KEEP_MS, GhostBoardStore, type BoardIndexHealth } from '../../worker/ghost-board-store';
import { GhostOriginals } from '../../worker/ghost-originals';
import { appendGhostRuns, GHOST_MISS_RULE, ghostBucket, ghostBusId, ghostFixRecorder, ghostSchedule, makeGhostRollup, matchGhostBoards,
  oftenMissing, oftenMissingRuns, ghostRunsComplete, restartGhostRuns, settleGhostPending, type GhostBucket, type GhostRollup, type GhostRuns, type GhostRunsCheckpoint, type GhostTrips } from '../../worker/ghost-rollup';
import { HistoryArchive, type HistoryBucket } from '../../worker/history-archive';
import { HISTORY_INTERVAL_MS, HistoryJournal, MAX_BATCH_BYTES, type HistoryStorage } from '../../worker/history-journal';
import { createNormalizer, NORMALIZED_MAX_BYTES, type NormalizedFeed } from '../../worker/normalize';
import { GHOST_ROLLUP_MAX_BYTES, parseGhostRollup, readGhostRollup, readOwnerRoutes, rollupKey } from '../../worker/owner-routes';
import { ARCHIVE_TURN_MS } from '../../worker/pool';
import { newRawArchiveState, RawArchive } from '../../worker/raw-archive';
import { createFeedClass, createRouter } from '../../worker/service';
import { readGhostRuns, readTrouble, retainGhostBoardFixes, TransitTrouble, TROUBLE_LEDGER_LIMITS, TROUBLE_LIMITS } from '../../worker/transit-trouble';
import { METHOD_VERSION } from '../../worker/transit-trouble-summary';
import { ArchiveFailure, BATCHES_PER_STEP, TroubleArchive } from '../../worker/transit-trouble-archive';
import { MAX_POLL_GAP, dayWindow, flushGhostFixes, foldPoll, isoDate, matchContext, newWork, readBatch, utcDate, type TroubleBatch } from '../../worker/transit-trouble-reducer';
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
const health = () => ({ since: 0, samplingSince: 0, failures: [] as [number, number][] });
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
  const rollup = makeGhostRollup(`2026-12-${String(n).padStart(2, '0')}`, trips, 'complete', 'complete', 2);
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

function replayHarness(ds = schedule(), heldBusDv?: (from: number, to: number) => boolean) {
  const { storage, db } = sqlite(), r2 = fakeR2(), { bucket } = r2;
  const journal = new HistoryJournal(storage, ds, ds.meta.feedVersion);
  journal.setEnabled(true, AT);
  const archive = new HistoryArchive(storage, journal, bucket);
  const board = new GhostBoardStore(storage, () => true, health());
  const start = () => new TransitTrouble(storage, journal, bucket, { ds, board, archive, bucket }, undefined, heldBusDv);
  const seal = journalContext(ds, r2);
  const control = () => JSON.parse(String(db.prepare('SELECT body FROM dale_trouble_control WHERE method=?').get(METHOD_VERSION)?.body));
  const latest = async () => (await readTrouble(storage).json()).latestDay?.date;
  return { ...r2, db, storage, journal, archive, board, start, seal, control, latest, ds };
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

  /** Another trip leaves after this one's window, so the replay reads on long enough to tell a stray bus. */
  const plannedEarlier = (minutes = 30) => {
    const trips = planned();
    trips['synthetic-later@' + date] = { ...trips[instance]!, scheduledAt: AT + minutes * MINUTE };
    return trips;
  };
  it('does not count a trip as run when another bus only carried its number for a moment, far from its first stop', () => {
    const bucket = (...fixes: [minute: number, km: number, bus?: string][]) => {
      const trips = plannedEarlier();
      for (const [minute, km, bus] of fixes) testFix(trips, AT + minute * MINUTE, km, bus);
      return ghostBucket(trips[instance]!);
    };
    // NJ Transit's feed with no bus on the trip: its number hops between buses that are already near the city.
    expect(bucket([20, 6.9])).toBe('neither');
    expect(bucket([14, 2.8], [16, 5.1], [17, 5.4], [18, 5.2, alternateBus], [19, 5.5, alternateBus])).toBe('moved');
    expect(bucket([16, 5.1], [17, 5.4], [18, 5.2, alternateBus], [19, 6.1, alternateBus])).toBe('neither');
    // A bus of its own that waits at the first stop still decides, whatever another bus carried.
    expect(bucket([20, 0.1], [21, 8])).toBe('moved');
    expect(bucket([20, 0.1], [21, 8, alternateBus])).toBe('gpsNotMoved');
    // First reported well out, but it drove under the trip's number.
    expect(bucket([6, 2.6], [20, 3.6])).toBe('moved');
    expect(bucket([6, 2.6], [20, 3.59])).toBe('neither');
    expect(bucket([6, 0.99])).toBe('moved');
    // Left late and still in the tunnel's traffic when the 30 minutes end: what it drove afterwards shows it was this trip's bus.
    expect(bucket([28, 2.7], [30, 3], [45, 9])).toBe('moved');
    expect(bucket([28, 2.7], [30, 3])).toBe('neither');
    // Seen under the trip's number only after the window: still no bus in the window.
    expect(bucket([31, 2.7], [45, 9])).toBe('neither');
  });

  it('gives the bus the benefit of the doubt when nothing after its window is read', () => {
    const lastTrips = plannedEarlier(29), second = plannedEarlier();
    testFix(lastTrips, AT + 20 * MINUTE, 6.9);
    expect(ghostBucket(lastTrips[instance]!)).toBe('moved');
    ghostFixRecorder(second, [], false)(fix(AT + 20 * MINUTE, 6.9), AT + 20 * MINUTE);
    expect(ghostBucket(second[instance]!)).toBe('moved');
  });

  it.each([['a trip number', instance, 'neither'], ['no trip number', null, 'neither']])('trusts the bus the departure board named wherever it reports from, with %s', (_, named, before) => {
    const trips = plannedEarlier();
    // The board can be joined after the bus reports were read.
    testFix(trips, AT + 20 * MINUTE, 6.9, VEHICLE, named);
    expect(ghostBucket(trips[instance]!)).toBe(before);
    trips[instance]!.onBoard = true; trips[instance]!.boardBuses = [VEHICLE];
    if (named === null) testFix(trips, AT + 20 * MINUTE, 6.9, VEHICLE, named);
    expect(ghostBucket(trips[instance]!)).toBe('moved');
    // Another bus carrying the number is still a stray.
    const other = plannedEarlier();
    other[instance]!.onBoard = true; other[instance]!.boardBuses = [alternateBus];
    testFix(other, AT + 20 * MINUTE, 6.9);
    expect(ghostBucket(other[instance]!)).toBe('boardNoGps');
  });

  it('leaves a listed trip with only a stray bus among the missing, and keeps a bus saved before this rule', () => {
    const trips = plannedEarlier(), trip = trips[instance]!;
    trip.onBoard = true;
    testFix(trips, AT + 20 * MINUTE, 6.9);
    expect(makeGhostRollup(rollupDate, trips, 'complete', 'complete').groups.find(g => g.route === '166' && g.direction === 0))
      .toMatchObject({ scheduled: 2, moved: 0, boardNoGps: 1, neither: 1 });
    delete trip.gps!.vehicles[':' + VEHICLE]!.stray;
    testFix(trips, AT + 21 * MINUTE, 7);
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

  it('expects no trip that NJ Transit named wrongly: the Oradell garage on Christmas Day 2026 only', () => {
    const named = (serviceId: string, day: string) => {
      const ds = schedule();
      ds.calendars[serviceId] = ds.calendars.calendar!;
      for (const trip of ds.trips) trip.serviceId = serviceId;
      return Object.keys(ghostSchedule(ds, day)).length;
    };
    expect(named('ORADELL-1-WeekDay', '20261225')).toBe(0);
    expect(named('WESTWOOD-1-WeekDay', '20261225')).toBe(2);
    expect(named('ORADELL-1-WeekDay', '20261224')).toBe(2);
    // The day's count leaves those trips out, so it never claims to be complete.
    expect(makeGhostRollup('2026-12-25', {}, 'complete', 'complete').gpsCoverage).toBe('partial');
    expect(makeGhostRollup('2026-12-24', {}, 'complete', 'complete').gpsCoverage).toBe('complete');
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
      [0, 2, 5, 7].includes(i) ? 'boardNoGps' : 'gpsNotMoved', [0, 1, 3].includes(i) ? 'boardNoGps' : 'moved'));
    expect(oftenMissing(days, '166')).toEqual([{ key: days[7]!.trips[0]!.key, scheduledAt: AT,
      datesMissed: ['2026-12-08', '2026-12-06', '2026-12-03'], stopNames: planned()[instance]!.stopNames }]);
    expect(oftenMissing(days.slice(0, 7), '166').map(flag => flag.key[1])).toEqual([0, 1]);
    expect(oftenMissing(Array.from({ length: 7 }, (_, i) => day(i + 1, 'gpsNotMoved', 'gpsNotMoved')), '166')).toEqual([]);
  });

  it('counts a run with no bus GPS that the board never listed, like the Stats headline, but not on a day with no GPS record', () => {
    // Forward: never on the board on days 1, 3 and 5. Reverse: GPS that did not move, or unknown, is never a miss.
    const days = Array.from({ length: 7 }, (_, i) => day(i + 1, [0, 2, 4].includes(i) ? 'neither' : 'moved', i % 2 ? 'gpsNotMoved' : 'gpsUnknown'));
    expect(oftenMissing(days, '166')).toEqual([{ key: days[0]!.trips[0]!.key, scheduledAt: AT,
      datesMissed: ['2026-12-05', '2026-12-03', '2026-12-01'], stopNames: planned()[instance]!.stopNames }]);
    // Two such days are under the threshold of three.
    expect(oftenMissing(days.map((d, i) => i === 4 ? day(5, 'moved', 'moved') : d), '166')).toEqual([]);
    // With no GPS record that day, only a trip the board listed counts.
    const outage = days.map((d, i) => i === 4 ? { ...d, gpsCoverage: 'missing' as const } : d);
    expect(oftenMissing(outage, '166')).toEqual([]);
    const listed = days.map((d, i) => i === 4 ? { ...day(5, 'boardNoGps', 'moved'), gpsCoverage: 'missing' as const } : d);
    expect(oftenMissing(listed, '166').map(flag => flag.datesMissed)).toEqual([['2026-12-05', '2026-12-03', '2026-12-01']]);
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

  it('CR15 LGc does not revive expired misses when a recurring trip returns with GPS', () => {
    const runs: GhostRuns = {};
    for (const n of [1, 2, 3]) appendGhostRuns(runs, day(n, 'boardNoGps', 'moved'));
    expect(oftenMissingRuns(runs, '166', '2026-12-03')).toHaveLength(1);
    const returned = { ...day(4, 'moved'), date: '2027-01-11' };
    appendGhostRuns(runs, returned);
    expect(oftenMissingRuns(runs, '166', returned.date)).toEqual([]);
    expect(Object.values(runs).find(group => group.key[1] === 0)?.runs).toEqual([[returned.date, false]]);
  });

  it('CR15 LGw accepts three-digit service hours and rejects malformed times', () => {
    const trips = ghostSchedule(schedule(100 * 3600 + 5 * 60), date);
    const rollup = makeGhostRollup(rollupDate, trips, 'complete', 'complete');
    const trip = rollup.trips[0]!;
    expect(trip.key[4]).toBe('100:05');
    expect(parseGhostRollup(rollup, rollupDate)).toBeDefined();
    trip.key[4] = '100:05:00';
    expect(parseGhostRollup(rollup, rollupDate)).toBeDefined();
    for (const malformed of ['1:05:00', '100:5:00', '100:60:00', '100:05:60', '100:05:00x']) {
      trip.key[4] = malformed;
      expect(parseGhostRollup(rollup, rollupDate)).toBeUndefined();
    }
  });
});

it('indexes 30 verified bundles as one sighting per route and prunes only older rows', async () => {
  const { db, storage } = sqlite(), { bucket } = fakeR2();
  const reserve = vi.fn(() => true), board = new GhostBoardStore(storage, reserve, health());
  const rawState = newRawArchiveState();
  const index = { save: (rows: ReturnType<typeof busDvBoardSightings>, now: number) => board.save(rows, now) === 'saved', failed: vi.fn() };
  const archive = new RawArchive(rawState, { reserveRaw: () => undefined }, bucket, async () => {}, index);
  const first = AT - MINUTE;
  expect(bundle(first, null).boardSightings.map(row => [row.route, row.bus, row.direction])).toEqual([['166', '', null], ['165T', '', null]]);
  const exec = vi.spyOn(storage.sql, 'exec');
  for (let i = 0; i < 30; i++) await archive.capture([bundle(first + i)], first + i, []);
  expect(exec.mock.calls.filter(([sql]) => /(?:JOIN dale_ghost_board AS old|FROM dale_ghost_board WHERE scheduled_at=)/.test(sql))).toHaveLength(30);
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
  const index = { save: (rows: ReturnType<typeof busDvBoardSightings>, now: number) => board.save(rows, now) === 'saved', failed: vi.fn() };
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
    const index = { save: vi.fn((rows: ReturnType<typeof busDvBoardSightings>, now: number) => board.save(rows, now) === 'saved'), failed: vi.fn((at: number) => board.failed(at)) };
    const reserveRaw = vi.fn((..._args: unknown[]): string | undefined => undefined);
    const start = (raw = rawState, checkpoint = async () => {}) => new RawArchive(raw, { reserveRaw }, r2.bucket, checkpoint, index);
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

  it('marks a discarded board before the ledger-closing checkpoint can reject', async () => {
    const { rawState, start, reserveRaw, index, bucket } = setup();
    await start().capture([bundle(AT)], AT, []);
    const now = east('09:00:00');
    rawState.credit.bytes = 4096;
    reserveRaw.mockImplementation(bytes => Number(bytes) > 0 ? 'free-storage-budget' : undefined);
    const checkpoint = vi.fn(async () => {
      expect(index.failed).toHaveBeenCalledWith(now);
      throw new Error('synthetic checkpoint failure');
    });
    bucket.put.mockClear();
    await expect(start(rawState, checkpoint).capture([bundle(now)], now, [])).rejects.toThrow('synthetic checkpoint failure');
    expect(rawState.pending).toHaveLength(0);
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it('marks a discarded board before the recovery-only checkpoint can reject', async () => {
    const { rawState, start, reserveRaw, index, bucket } = setup();
    const put = bucket.put.getMockImplementation()!;
    bucket.put.mockImplementation(async (...args) => { if (args[0].endsWith('manifest.json')) throw new Error('synthetic manifest failure'); await put(...args); });
    await start().capture([bundle(AT)], AT, []);
    expect(rawState.pending).toHaveLength(1);
    bucket.put.mockImplementation(put);
    const now = AT + MINUTE;
    rawState.credit.bytes = 0;
    reserveRaw.mockImplementation(bytes => Number(bytes) > 0 ? 'free-storage-budget' : undefined);
    let checkpoints = 0;
    const checkpoint = async () => {
      if (++checkpoints === 2) {
        expect(index.failed).toHaveBeenCalledWith(now);
        throw new Error('synthetic checkpoint failure');
      }
    };
    await expect(start(rawState, checkpoint).capture([bundle(now)], now, [])).rejects.toThrow('synthetic checkpoint failure');
    expect(rawState.pending).toHaveLength(0);
    expect(index.save).toHaveBeenCalledTimes(1);
  });

  it('marks a board lost when the initial recovery checkpoint aborts capture', async () => {
    const { rawState, start, index, bucket } = setup();
    bucket.put.mockRejectedValue(new Error('synthetic R2 outage'));
    await start().capture([bundle(AT)], AT, []);
    const now = AT + MINUTE;
    await expect(start(rawState, async () => { throw new Error('synthetic checkpoint failure'); })
      .capture([bundle(now)], now, [])).rejects.toThrow('synthetic checkpoint failure');
    expect(index.failed).toHaveBeenCalledWith(now);
    expect(rawState.pending).toHaveLength(1);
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

it('recovers the overnight rollup after a lost put acknowledgement with bytes for just one copy', async () => {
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
  expect(bucket.put).not.toHaveBeenCalled();
  const key = rollupKey(rollupDate);
  const put = bucket.put.getMockImplementation()!;
  bucket.put.mockImplementationOnce(async (...args) => { await put(...args); throw new Error('synthetic lost acknowledgement'); });
  const expectedTrips = ghostSchedule(ds, date);
  testFix(expectedTrips, seen, 0.6);
  matchGhostBoards(expectedTrips, [{ ...aBoard, direction: 1, stop: 'PABT', bus: alternateBus, scheduledAt: at, seenAt: at - MINUTE }]);
  testFix(expectedTrips, seen, 0, alternateBus, null);
  const limit = archive.status(nextMorning).rawByteLimit;
  const oneCopy = encode(makeGhostRollup(rollupDate, expectedTrips, 'partial', 'complete', 2)).byteLength;
  expect(archive.reserveRaw(limit - oneCopy - 1, 0, 0, 1, nextMorning)).toBeUndefined();
  let now = seen + 3 * MINUTE;
  for (let step = 0; step < 10 && !r2.available.has(key); step++, now += MINUTE) await job.step(now, 5000);
  expect(r2.available.has(key)).toBe(true);
  expect(readGhostRuns(storage)).toBeUndefined();
  expect(job.health(now).reason).toBe('rollup-archive-retry');
  expect(archive.status(now).reservedBytes).toBe(limit - 1);
  job = start();
  for (let step = 0; step < 4; step++, now += MINUTE) await job.step(now, 5000);
  const rollup = JSON.parse(new TextDecoder().decode(r2.available.get(key))) as GhostRollup;
  expect(rollup.gpsCoverage).toBe('partial');
  expect(rollup.trips.map(trip => [trip.key[1], trip.bucket])).toEqual([[0, 'moved'], [1, 'gpsNotMoved']]);
  expect(readGhostRuns(storage)?.through).toBe(rollupDate);
  expect(Object.values(readGhostRuns(storage)!.runs).map(trip => trip.runs)).toEqual([[[rollupDate, false]], [[rollupDate, false]]]);
  expect(bucket.put.mock.calls.map(([key]) => key)).toEqual([key]);
  expect(archive.status(now).reservedBytes).toBe(limit - 1);
  expect(bucket.list.mock.calls.some(([query]) => query.prefix.startsWith('v1/'))).toBe(true);
});

it('publishes consecutive public days even when private rollup storage stays full', async () => {
  const ds = fixture(), { storage } = sqlite(), r2 = fakeR2(), { bucket } = r2;
  const journal = new HistoryJournal(storage, ds, ds.meta.feedVersion);
  journal.setEnabled(true, AT);
  const archive = new HistoryArchive(storage, journal, bucket);
  const limit = archive.status(AT).rawByteLimit;
  expect(archive.reserveRaw(limit - 1, 0, 0, 1, AT)).toBeUndefined();
  const seal = journalContext(ds, r2), nextAfternoon = east('12:00:00', '2026-12-02');
  seal(AT, batch(ds, AT, [point(AT)]));
  seal(nextAfternoon, batch(ds, nextAfternoon, [point(nextAfternoon, '20261202'),
    point(nextAfternoon, '20261202', 'other', alternateBus)]));
  const board = new GhostBoardStore(storage, () => true, health());
  const start = () => new TransitTrouble(storage, journal, bucket, { ds, board, archive, bucket });
  let trouble = start();
  for (const [morning, report, busesSeen] of [['2026-12-02', rollupDate, 1], ['2026-12-03', '2026-12-02', 2]] as const) {
    const now = east('00:15:00', morning);
    for (let step = 0; step < 8; step++) await trouble.step(now + step * MINUTE, 5000);
    const response = readTrouble(storage);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ latestDay: { date: report, busesSeen } });
    trouble = start();
  }
  expect(bucket.get.mock.calls).toContainEqual([rollupKey(rollupDate)]);
  expect(bucket.put).not.toHaveBeenCalled();
  expect(readGhostRuns(storage)).toBeUndefined();
  expect(archive.status(nextMorning).reservedBytes).toBe(limit - 1);
});

it('starts board coverage only during raw collection and resets it after draining', async () => {
  const ds = schedule(), { storage } = sqlite(), { bucket, available } = fakeR2();
  const rawArchive = newRawArchiveState();
  const put = bucket.put.getMockImplementation()!;
  bucket.put.mockImplementation(async (...args) => { if (args[0].endsWith('manifest.json')) throw new Error('synthetic manifest failure'); await put(...args); });
  await new RawArchive(rawArchive, { reserveRaw: () => undefined }, bucket, async () => {}).capture([bundle(AT)], AT, []);
  expect(rawArchive.pending).toHaveLength(1);
  bucket.put.mockImplementation(put);
  await storage.put('state-v1', { transportVersion: 2, authAt: AT, pollAt: 0, rawArchive,
    ghostBoardHealth: { since: AT - 3 * 60 * MINUTE, samplingSince: AT - 3 * 60 * MINUTE, failures: [], rawCollector: true } });
  let now = AT;
  const unexpectedFetch = vi.fn(async () => { throw new Error('unexpected synthetic upstream call'); });
  const Feed = createFeedClass(ds, unexpectedFetch, () => now);
  const start = (RAW_ARCHIVE: string) => {
    const env = { NJT_API_USERNAME: '', NJT_API_PASSWORD: '', HISTORY_COLLECTION: 'enabled', HISTORY_ARCHIVE: bucket,
      OWNER_HISTORY_SECRET: SECRET, TRANSIT_TROUBLE: 'on', BUSDV_RAW: 'enabled', RAW_ARCHIVE,
      FEED: { idFromName: () => 'synthetic', get: () => feed } };
    const feed = new Feed({ storage, blockConcurrencyWhile: fn => fn() }, env);
    return feed;
  };
  const get = async (feed: ReturnType<typeof start>) => (await feed.fetch(new Request('https://worker.invalid/v1/owner/routes?route=166&days=1',
    { headers: { authorization: `Bearer ${SECRET}` } }))).json();
  const draining = start('off');
  expect(await get(draining)).toMatchObject({ boardIndexFailureTrackedSince: null });
  expect(await storage.get('state-v1')).not.toHaveProperty('ghostBoardHealth');
  await draining.alarm();
  expect(available.has(rawArchive.pending[0]!.key + '.manifest.json')).toBe(true);
  now += 3 * 60 * MINUTE;
  expect(await get(start('enabled'))).toMatchObject({ boardIndexFailureTrackedSince: now });
  expect(await get(start('enabled'))).toMatchObject({ boardIndexFailureTrackedSince: now });
  expect(unexpectedFetch).not.toHaveBeenCalled();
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
  [day(2, 'boardNoGps', 'moved'), day(5, 'boardNoGps', 'moved'), latest].forEach(value => appendGhostRuns(runs, value));
  db.exec('CREATE TABLE dale_trouble_scratch (method INTEGER, kind TEXT, part INTEGER, body TEXT)');
  db.prepare("INSERT INTO dale_trouble_scratch VALUES(?,'ghost-runs',0,?)").run(METHOD_VERSION, JSON.stringify({ through: latest.date, runs, rule: GHOST_MISS_RULE, ruleSince: '2025-01-01', ruleThrough: latest.date }));
  const response = await get('route=166&days=2', SECRET);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.json()).toMatchObject({ route: '166', lastBoardIndexFailureAt: null, boardIndexFailureTrackedSince: null, days: [
    { date: '2026-12-08', status: 'available', boardCoverage: 'complete', directions: [{ direction: 0, boardNoGps: 1 }, { direction: 1, neither: 1 }] },
    { date: '2026-12-07', status: 'missing' },
  ], oftenMissingHistoryIncomplete: false, oftenMissing: [{ route: '166', direction: 0, firstStop: ds.stops[0]!.name, lastStop: ds.stops[1]!.name, scheduledTime: '8:10 AM', scheduledAt: AT,
    datesMissed: ['2026-12-08', '2026-12-05', '2026-12-02'] }] });
  expect(bucket.get.mock.calls).toEqual([[rollupKey('2026-12-08')], [rollupKey('2026-12-07')], [rollupKey('2026-12-07', 1)]]);
  bucket.get.mockClear();
  expect((await get('route=166', SECRET)).status).toBe(200);
  expect(bucket.get).toHaveBeenCalledTimes(13);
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
  flushGhostFixes(work, ghost.record);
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
    const work = newWork();
    foldPoll(work, window, AT, conflicting, context, ghost);
    flushGhostFixes(work, record);
    expect(record).not.toHaveBeenCalled();
    expect(trips[instance]!.gps).toBeUndefined();
    const repeated = batch(ds, AT + 30_000);
    repeated.census = [row(0.6), row(0.6)];
    const repeatedWork = newWork();
    foldPoll(repeatedWork, window, AT + 30_000, repeated, context, ghost);
    flushGhostFixes(repeatedWork, record);
    expect(record).toHaveBeenCalledTimes(1);
    expect(ghostBucket(trips[instance]!)).toBe('moved');
  });

  it('Neon k P3 voids a fix with a positionless census row in the same batch', () => {
    const ds = schedule(), window = dayWindow(date), work = newWork(), record = vi.fn();
    const positionless = { vehicleId: VEHICLE, observedAt: AT, qualification: 'unmatched' };
    const valid = { ...point(AT), ...fix(AT, 0.6) };
    foldPoll(work, window, AT, batch(ds, AT, [], [], { census: [positionless, valid] }), matchContext(ds),
      { record, troubleStart: window.start, earlyStart: window.start });
    flushGhostFixes(work, record);
    expect(record).not.toHaveBeenCalled();
    expect(work.ghostHasGap).toBe(true);
  });

  it('Neon k P3 voids a fix across checkpoints in either order and ignores a positionless row alone', () => {
    const ds = schedule(), window = dayWindow(date), context = matchContext(ds);
    const positionless = { vehicleId: VEHICLE, observedAt: AT, qualification: 'invalid-position-or-time' };
    const valid = { ...point(AT), ...fix(AT, 0.6) };
    const run = (first: typeof positionless, second?: typeof positionless) => {
      const work = newWork(), record = vi.fn();
      const ghost = { record, troubleStart: window.start, earlyStart: window.start };
      foldPoll(work, window, AT, batch(ds, AT, [], [], { census: [first] }), context, ghost);
      const restored: typeof work = JSON.parse(JSON.stringify(work));
      const next = AT + 30_000;
      if (second) foldPoll(restored, window, next, batch(ds, next, [], [], { census: [second] }), context, ghost);
      flushGhostFixes(restored, record);
      expect(record).not.toHaveBeenCalled();
      expect(restored.ghostHasGap).toBe(second ? true : undefined);
    };
    run(positionless);
    run(valid, positionless);
    run(positionless, valid);
  });

  it('keeps the trip-bearing row when a census repeat has the same bus, time and position (Neon, #428)', () => {
    const ds = schedule(), trips = ghostSchedule(ds, date), window = dayWindow(date), context = matchContext(ds);
    const record = vi.fn(ghostFixRecorder(trips));
    const ghost = { record, troubleStart: window.start, earlyStart: window.start };
    const matched = { ...point(AT, date, TRIP, VEHICLE), ...fix(AT, 0.6), tripInstanceId: instance };
    const poll = batch(ds, AT, [], [matched]);
    poll.census = [{ ...fix(AT, 0.6, VEHICLE, null), qualification: 'unmatched' }];
    const work = newWork();
    foldPoll(work, window, AT, poll, context, ghost);
    flushGhostFixes(work, record);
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

  it('Neon o P2 never reports complete before terminal sampling has run', () => {
    const { storage } = sqlite(), trips = planned();
    // Saved state from before the terminal watch (or no board polling): indexing began long ago, sampling never did.
    const legacy = { since: AT - 3 * 60 * MINUTE, failures: [] as [number, number][] };
    const board = new GhostBoardStore(storage, () => true, legacy);
    expect(board.coverage(trips, AT)).toBe('partial');
    expect(board.coverage({}, AT)).toBe('complete');
    board.sampleTerminals(new Set(), [], new Map(), AT - 3 * 60 * MINUTE, 15.5 * MINUTE);
    expect(legacy).toMatchObject({ samplingSince: AT - 3 * 60 * MINUTE });
    expect(board.coverage(trips, AT)).toBe('complete');
  });

  it('takes a board that answers one poll late as watched, and a longer wait as a gap', () => {
    const span = (seconds: number) => {
      const { storage } = sqlite(), state = { since: AT - 3 * 60 * MINUTE, samplingSince: AT - 3 * 60 * MINUTE, failures: [] as [number, number][] };
      const board = new GhostBoardStore(storage, () => true, state), at = AT + seconds * 1000;
      board.sampleTerminals(new Set([STOP]), [STOP], new Map([[STOP, AT]]), AT, BOARD_GAP_MS);
      board.sampleTerminals(new Set([STOP]), [STOP], new Map([[STOP, at]]), at, BOARD_GAP_MS);
      return [state.failures, board.coverage(planned(), at)];
    };
    // Dec 28, 2026, 5:31 AM: three boards timed out at NJ Transit and came with the next poll.
    expect(span(15 * 60 + 41)).toEqual([[], 'complete']);
    expect(span(16 * 60 + 1)).toEqual([[[AT, AT + 961_000]], 'partial']);
  });

  it('tells a terminal NJ Transit left unanswered from a stop on Dale’s side', () => {
    const wait = (stopped?: number, saved = {}) => {
      const { storage } = sqlite(), state = { since: AT - 3 * 60 * MINUTE, samplingSince: AT - 3 * 60 * MINUTE, failures: [] as [number, number][], ...saved };
      const board = new GhostBoardStore(storage, () => true, state), at = AT + 20 * MINUTE;
      board.sampleTerminals(new Set([STOP]), [STOP], new Map([[STOP, AT]]), AT, BOARD_GAP_MS);
      if (stopped !== undefined) board.failed(stopped);
      board.sampleTerminals(new Set([STOP]), [STOP], new Map(), at, BOARD_GAP_MS);
      expect(board.coverage(planned(), at)).toBe('partial'); // either way the day's count may be short
      return [board.lastOwnFailureAt, board.lastUnansweredAt];
    };
    expect(wait()).toEqual([undefined, AT + 20 * MINUTE]);
    expect(wait(AT - 30 * MINUTE)).toEqual([AT - 30 * MINUTE, AT + 20 * MINUTE]); // an earlier stop explains nothing
    expect(wait(AT + 5 * MINUTE)).toEqual([AT + 5 * MINUTE, undefined]);
    expect(wait(AT + 3 * MINUTE)).toEqual([AT + 3 * MINUTE, AT + 20 * MINUTE]); // still silent 17 minutes after Dale was back
    // Health saved before the two sides were told apart keeps its warning, also past NJ Transit's next silence.
    const earlier = [AT - 90 * MINUTE, AT - 80 * MINUTE] as [number, number];
    expect(wait(undefined, { failures: [earlier] })).toEqual([AT - 80 * MINUTE, AT + 20 * MINUTE]);
  });

  it('keeps board index failures as merged, pruned, capped spans and reports coverage', () => {
    const { storage } = sqlite(), state = { since: AT - 3 * 60 * MINUTE, samplingSince: AT - 3 * 60 * MINUTE, failures: [] as [number, number][] };
    const board = new GhostBoardStore(storage, () => true, state);
    const trips = planned();
    expect(board.coverage({}, AT)).toBe('complete');
    expect(board.coverage(trips, AT)).toBe('complete');
    // A replay later than the keep has lost some rows, so it is never complete (CodeRabbit, #428).
    const from = Math.min(...Object.values(trips).map(trip => trip.scheduledAt)) - 60 * MINUTE, nineDays = 9 * 86_400_000;
    expect(board.coverage(trips, from + nineDays)).toBe('complete');
    expect(board.coverage(trips, from + nineDays + 1)).toBe('partial');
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

  it('trusts old board days only while no older Worker could have pruned them', () => {
    const { storage } = sqlite(), day = 24 * 60 * MINUTE, state: BoardIndexHealth = { since: 0, samplingSince: 0, failures: [] };
    const board = new GhostBoardStore(storage, () => true, state);
    // The first check-in vouches for the 9 days every Worker keeps, then holds that line as time passes.
    board.checkIn(AT);
    let now = AT;
    const run = (until: number) => { while (now < until) board.checkIn(now += 5 * MINUTE); };
    run(AT + 2 * day);
    expect(board.keeps(AT - 9 * day, now)).toBe(true);
    expect(board.keeps(AT - 9 * day - 1, now)).toBe(false);
    // A restart keeps the line. A longer silence may have been an older Worker, so only the newest 9 days count again,
    // whatever rows a late receipt adds back (CodeRabbit, #555).
    const saved = () => new GhostBoardStore(storage, () => true, JSON.parse(JSON.stringify(state)));
    expect(saved().keeps(AT - 9 * day, now + 5 * MINUTE)).toBe(true);
    const back = now + 5 * MINUTE + 1, late = saved();
    for (let hour = -1; hour < 25; hour++) late.save([{ ...aBoard, scheduledAt: AT - 9 * day + hour * 60 * MINUTE }], back);
    for (const at of [back, back + MINUTE]) {
      expect(late.keeps(AT - 9 * day, at)).toBe(false);
      expect(late.keeps(back - 9 * day - 1, at)).toBe(false);
      expect(late.keeps(back - 9 * day + MINUTE, at)).toBe(true);
      late.checkIn(at);
    }
    expect(late.keeps(back - 9 * day, back + MINUTE)).toBe(true);
    // This Worker's own 30 days still end it.
    run(AT + 21 * day);
    expect(board.keeps(AT - 9 * day, now)).toBe(true);
    expect(board.keeps(AT - 9 * day, now + 1)).toBe(false);
  });

  it('CR15 LGW merges both nested failures and reports the end of the outage', () => {
    const { storage } = sqlite(), state = health();
    const board = new GhostBoardStore(storage, () => true, state);
    board.failed(AT + 5 * MINUTE);
    board.failed(AT + 25 * MINUTE);
    expect(state.failures).toHaveLength(2);
    board.failed(AT, AT + 50 * MINUTE);
    expect(state.failures).toEqual([[AT, AT + 50 * MINUTE]]);
    expect(board.lastFailureAt).toBe(AT + 50 * MINUTE);
  });
});

describe('CodeRabbit round three on #428', () => {
  const vehiclePacket = (count: number, padding = '') => bindings.transit_realtime.FeedMessage.encode({
    header: { gtfsRealtimeVersion: '2.0', timestamp: AT / 1000 },
    entity: Array.from({ length: count + 1 }, (_, i) => ({
      id: `SYNTH_ENTITY_${i}`,
      vehicle: {
        trip: { tripId: i ? 'SYNTH_WITHOUT_MATCH' + (i === 1 ? padding : '') : TRIP, routeId: 'fake-route', startDate: date },
        vehicle: { id: i ? `SYNTH_UNMATCHED_${'V'.repeat(22)}${String(i).padStart(4, '0')}` : VEHICLE },
        position: { latitude: 1.23456789, longitude: -2.34567891 },
        timestamp: AT / 1000,
      },
    })),
  }).finish();

  it('journals a full census and matched evidence when only the ghost coordinates exceed the batch cap', () => {
    const ds = fixture(), { db, storage } = sqlite();
    const normalize = createNormalizer(ds), packet = vehiclePacket(3000);
    const feed = normalize(packet, 'vehicles', AT, true);
    const bare = normalize(packet, 'vehicles', AT);
    expect(feed.presence).toHaveLength(3001);
    expect(feed.presence?.[1]).toHaveProperty('lat');
    expect(encode(feed.presence).byteLength).toBeGreaterThan(MAX_BATCH_BYTES);
    expect(encode(bare.presence).byteLength).toBeLessThan(MAX_BATCH_BYTES);

    const journal = new HistoryJournal(storage, ds, ds.meta.feedVersion, true);
    journal.setEnabled(true, AT);
    const attempt = journal.beginAttempt(AT)!;
    const prediction = { stopIndex: 0, at: AT + MINUTE, observedAt: AT, kind: 'departure' as const };
    journal.complete(attempt, feed, AT, { feed: feed.feed, observations: [],
      updates: [{ tripInstanceId: instance, observedAt: AT, cancelled: false, skippedStops: [], predictions: [prediction] }] });
    const body = String(db.prepare('SELECT body FROM dale_history_batches').get()?.body);
    const archived = JSON.parse(body);
    expect(encode(archived).byteLength).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(archived.census).toEqual(bare.presence);
    expect(archived.records).toEqual([expect.objectContaining({ observation: feed.observations[0] })]);
    expect(archived.tripChanges[0]).not.toHaveProperty('predictionRows');
    expect(archived.tripChanges[0]).not.toHaveProperty('predictions');
    expect(archived.omissionReason).toBe('predictions-payload-limit');
    expect(archived.quality).toMatchObject({ censusAvailable: true, ghostFixesOmitted: true });
    const work = newWork(), publicOnly = newWork(), window = dayWindow(date), context = matchContext(ds);
    const record = vi.fn();
    const replay = readBatch(archived, attempt);
    foldPoll(work, window, attempt, replay, context, { record, troubleStart: window.start, earlyStart: window.start });
    foldPoll(publicOnly, window, attempt, replay, context);
    flushGhostFixes(work, record);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ vehicleId: VEHICLE, tripInstanceId: instance }), AT);
    expect(work).toEqual({ ...publicOnly, ghostFixes: {}, ghostHasGap: true });
  });

  it('keeps live matched observations when only the ghost coordinates exceed the normalized cap', () => {
    const normalize = createNormalizer(fixture()), packet = vehiclePacket(4000);
    const bare = normalize(packet, 'vehicles', AT);
    expect(bare.observations).toEqual([expect.objectContaining({ vehicleId: VEHICLE })]);
    const enriched = normalize(vehiclePacket(1), 'vehicles', AT, true);
    const fix = enriched.presence?.[1]!;
    expect(fix).toHaveProperty('lat');
    const wouldOverflow = { ...bare, presence: bare.presence?.map(row =>
      row.qualification === 'unmatched' ? { ...row, lat: fix.lat, lon: fix.lon } : row) };
    expect(encode(wouldOverflow).byteLength).toBeGreaterThan(NORMALIZED_MAX_BYTES);
    const omitted = vi.fn();
    const trimmed = normalize(packet, 'vehicles', AT, true, omitted);
    expect(trimmed).toEqual(bare);
    expect(omitted).toHaveBeenCalledOnce();
    expect(encode(trimmed).byteLength).toBeLessThanOrEqual(NORMALIZED_MAX_BYTES);
    expect(normalize(vehiclePacket(4500), 'vehicles', AT, true).feed.state).toBe('invalid');
  });

  it.each(['early', 'overnight'] as const)('marks a collector interruption in the %s ghost window while keeping fixes', (windowName) => {
    const ds = schedule(), window = dayWindow(date), context = matchContext(ds);
    const early = windowName === 'early', earlyStart = window.start - MINUTE;
    const receiptEnd = window.end + LIVE_MAX_AGE_MS;
    const first = (early ? earlyStart : receiptEnd) + 5_000;
    const work = newWork();
    work.through = receiptEnd;
    if (!early) work.ghostEarlyDone = true;
    const record = vi.fn(), ghost = { record, troubleStart: window.start, earlyStart };
    const usable = (at: number) => batch(ds, at, [], [], { census: [{ ...point(at), ...fix(at, 0.6) }] });
    const progress = () => early ? work.ghostEarlyThrough : work.ghostThrough;
    foldPoll(work, window, first, usable(first), context, ghost);
    expect(work.ghostHasGap).toBeUndefined();
    expect(progress()).toBe(first);
    const next = first + 10_000;
    const interrupted = usable(next);
    interrupted.quality.collectorInterruptions = { count: 1 };
    foldPoll(work, window, next, interrupted, context, ghost);
    flushGhostFixes(work, record);
    expect(progress()).toBe(next);
    expect(record).toHaveBeenCalledTimes(2);
    expect(work.ghostHasGap).toBe(true);
    expect(work.polls).toBe(0);
  });

  it('CR6 keeps a near-cap vehicle feed live and signals its omitted coordinates to the journal', async () => {
    const ds = fixture(), { db, storage } = sqlite(), { bucket } = fakeR2();
    const normalize = createNormalizer(ds);
    const size = (count: number) => encode(normalize(vehiclePacket(count), 'vehicles', AT)).byteLength;
    const perRow = size(2) - size(1);
    let count = Math.floor((NORMALIZED_MAX_BYTES - size(1) - 10) / perRow) + 1;
    while (normalize(vehiclePacket(count), 'vehicles', AT).feed.state === 'invalid' || size(count) > NORMALIZED_MAX_BYTES - 10) count--;
    const packet = vehiclePacket(count, 'p'.repeat(NORMALIZED_MAX_BYTES - 10 - size(count)));
    const bare = normalize(packet, 'vehicles', AT);
    expect(encode(bare).byteLength).toBe(NORMALIZED_MAX_BYTES - 10);
    const empty = bindings.transit_realtime.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0', timestamp: AT / 1000 } }).finish();
    const fetchImpl: typeof fetch = async url => new Response(new Uint8Array(String(url).endsWith('getVehiclePositions') ? packet : empty));
    const rawArchive = { ...newRawArchiveState(), reason: 'free-storage-budget', budgetAt: AT };
    await storage.put('state-v1', { transportVersion: 2, feedVersion: ds.meta.feedVersion, authAt: AT, pollAt: 0, rawArchive,
      token: { value: 'synthetic-g2-token', expiresAt: AT + MINUTE } });
    const Feed = createFeedClass(ds, fetchImpl, () => AT);
    const env = { NJT_API_USERNAME: '', NJT_API_PASSWORD: '', HISTORY_COLLECTION: 'enabled', HISTORY_ARCHIVE: bucket,
      TRANSIT_TROUBLE: 'on', BUSDV_RAW: 'enabled', RAW_ARCHIVE: 'enabled', FEED: { idFromName: () => 'synthetic', get: () => feed } };
    let demandWork: Promise<unknown> | undefined;
    const feed = new Feed({ storage, blockConcurrencyWhile: fn => fn(), waitUntil: work => { demandWork = work; } }, env);
    const response = await feed.fetch(new Request('https://worker.invalid/v1/status'));
    expect(await response.json()).toMatchObject({ vehicles: { state: 'ok' }, reportingBuses: 1, exampleTrip: instance });
    await demandWork;
    const saved = await storage.get<{ vehicles: Record<string, unknown> }>('state-v1');
    expect(saved?.vehicles).not.toHaveProperty('ghostFixesOmitted');
    const archived = JSON.parse(String(db.prepare('SELECT body FROM dale_history_batches').get()?.body));
    expect(readBatch(archived, AT)?.quality.ghostFixesOmitted).toBe(true);
  });

  function recordCappedBatch(feed: NormalizedFeed, updates?: NormalizedFeed) {
    const ds = fixture(), { db, storage } = sqlite();
    const journal = new HistoryJournal(storage, ds, ds.meta.feedVersion, true, true);
    journal.setEnabled(true, AT);
    journal.complete(journal.beginAttempt(AT)!, feed, AT, updates);
    return String(db.prepare('SELECT body FROM dale_history_batches').get()?.body);
  }

  it.each([100, 1])('CR7 keeps census and trip changes with %i bytes left before recording the omission', slack => {
    const normalize = createNormalizer(fixture()), feed = normalize(vehiclePacket(3000), 'vehicles', AT, true);
    const bare = normalize(vehiclePacket(3000), 'vehicles', AT);
    const cancel = { tripInstanceId: instance, observedAt: AT, cancelled: true, skippedStops: [0],
      predictions: [{ stopIndex: 0, at: AT + MINUTE, observedAt: AT, kind: 'departure' as const }] };
    const changes = { feed: feed.feed, observations: [], updates: [cancel] };
    const censusOnly = { ...bare, observations: [] };
    const small = JSON.parse(recordCappedBatch(censusOnly, changes));
    const { predictionRows: _predictionRows, ...event } = small.tripChanges[0];
    const eventBytes = encode(event).byteLength + 1;
    const n = Math.floor((MAX_BATCH_BYTES - slack - encode({ ...small, tripChanges: [] }).byteLength) / eventBytes);
    const expectedChanges = Array.from({ length: n }, () => event);
    const room = MAX_BATCH_BYTES - encode({ ...small, tripChanges: expectedChanges }).byteLength - slack;
    for (const census of [feed.presence!, bare.presence!]) census[1]!.tripId = (census[1]!.tripId ?? '') + 'p'.repeat(room);
    const updates = { ...changes, updates: Array.from({ length: n }, () => cancel) };
    const body = recordCappedBatch(feed, updates);
    const archived = JSON.parse(body), replay = readBatch(archived, AT);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(archived.census).toEqual(bare.presence);
    expect(archived.tripChanges).toEqual(expectedChanges);
    expect(archived.records).toEqual([]);
    expect(archived.omissionReason).toBe('payload-limit');
    expect(replay?.quality.ghostFixesOmitted).toBe(true);
  });

  it('CR7 omission metadata fits even when the bare batch has ten bytes left', () => {
    const normalize = createNormalizer(fixture());
    // With prediction saving on, every batch keeps room for the prediction marker, so its evidence cap is that much lower.
    const cap = MAX_BATCH_BYTES - Buffer.byteLength(',"omissionReason":"predictions-payload-limit"');
    const batchBytes = (count: number) => Buffer.byteLength(recordCappedBatch(normalize(vehiclePacket(count), 'vehicles', AT)));
    const small = batchBytes(3000);
    const perRow = batchBytes(3001) - small;
    let count = 3000 + Math.floor((cap - 10 - small) / perRow);
    while (batchBytes(count) > cap - 10) count--;
    const padding = cap - 10 - batchBytes(count);
    const packet = vehiclePacket(count, 'p'.repeat(padding)), feed = normalize(packet, 'vehicles', AT, true);
    const bare = normalize(packet, 'vehicles', AT);
    expect(Buffer.byteLength(recordCappedBatch(bare))).toBe(cap - 10);
    expect(feed.presence?.[1]).toHaveProperty('lat');
    const stored = recordCappedBatch(feed);
    const archived = JSON.parse(stored);
    expect(Buffer.byteLength(stored)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(archived.census).toEqual(bare.presence);
    expect(archived.records).toHaveLength(1);
    expect(archived.omissionReason).toBeUndefined();
    expect(readBatch(archived, AT)?.quality).toMatchObject({ censusAvailable: true, ghostFixesOmitted: true });
  });

  it('CR15 LGh keeps conflict markers that fit after trimming unmatched coordinates', () => {
    const bare = Array.from({ length: 8 }, (_, n) => ({
      vehicleId: `SYNTH_UNMATCHED_${n}`, tripId: 'synthetic-unmatched', observedAt: AT, qualification: 'unmatched' as const,
    }));
    const feed = { feed: { state: 'ok' as const, timestamp: AT }, updates: [],
      observations: [{ ...fix(AT, 0.6), tripInstanceId: instance }, { ...fix(AT, 0), tripInstanceId: instance }] };
    const small = recordCappedBatch({ ...feed, presence: bare });
    const markers = [[VEHICLE, AT]];
    expect(JSON.parse(small).ghostConflicts).toEqual(markers);
    bare[0]!.tripId += 'p'.repeat(MAX_BATCH_BYTES - Buffer.byteLength(small) - 8);
    const presence = bare.map(row => ({ ...row, lat: latitudeFor500m, lon: 0 }));
    const body = recordCappedBatch({ ...feed, presence });
    const saved = JSON.parse(body);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(saved.census).toEqual(bare);
    expect(saved.ghostConflicts).toEqual(markers);
    expect(readBatch(saved, AT)?.quality.ghostFixesOmitted).toBe(true);
  });
});

describe('Ghost rollup round four', () => {
  it('CR1 attributes an exact fix only to its assigned run when board numbers overlap', () => {
    const trips = planned(), outbound = trips[instance]!, inbound = trips[`synthetic-return@${date}`]!;
    matchGhostBoards(trips, [{ ...aBoard, stop: 'PABT', direction: 1 }]);
    testFix(trips, AT, 0.6);
    expect([ghostBucket(outbound), ghostBucket(inbound)]).toEqual(['moved', 'boardNoGps']);
    testFix(trips, AT, 0.6, VEHICLE, 'synthetic-other-day@20261130');
    expect(ghostBucket(inbound)).toBe('boardNoGps');
    testFix(trips, AT, 0.6, VEHICLE, null);
    expect(ghostBucket(inbound)).toBe('moved');
  });


  it.each([0, 0.6])('CR2 drops both positions split across replay checkpoints (first %s km)', async first => {
    const h = replayHarness(), second = first === 0 ? 0.6 : 0;
    h.board.save([aBoard], AT);
    for (let i = 31; i >= 1; i--) {
      const at = AT - i * 30_000;
      h.seal(at, batch(h.ds, at));
    }
    for (const [at, km] of [[AT, first], [AT + 30_000, second]] as const) {
      h.seal(at, batch(h.ds, at, [], [], { census: [{ ...fix(AT, km, VEHICLE, null), qualification: 'unmatched' }] }));
    }
    for (let step = 0; step < 8; step++) await h.start().step(nextMorning + step * MINUTE, 5000);
    const saved = JSON.parse(new TextDecoder().decode(h.available.get(rollupKey(rollupDate)))) as GhostRollup;
    expect(saved.groups.find(group => group.route === '166' && group.direction === 0))
      .toMatchObject({ boardNoGps: 1, moved: 0, gpsNotMoved: 0 });
    expect(h.bucket.list.mock.calls.some(([query]) => query.startAfter?.includes(String(AT)))).toBe(true);
  });

  it.each([['weekday', '2027-01-09'], ['holiday', '2028-01-09']] as const)(
    'CR3 retires %s flags after the inclusive limit at Eastern midnight even when the archive stops', async (kind, today) => {
      const { bucket } = fakeR2(), runs: GhostRuns = {};
      for (const n of [2, 3, 4]) {
        const value = day(n, 'boardNoGps', 'moved');
        value.trips[0]!.key[5] = kind;
        appendGhostRuns(runs, value);
      }
      // Dec 4, 2026 + 35 days = Jan 8, 2027, and +400 days = Jan 8, 2028.
      const boundary = east('00:00:00', today);
      const flags = async (now: number) => (await (await readOwnerRoutes(bucket, schedule(), { route: '166', days: 1 },
        now, undefined, { runs, through: '2026-12-04', rule: GHOST_MISS_RULE, ruleSince: '2025-01-01', ruleThrough: '2026-12-04' })).json()).oftenMissing;
      expect(await flags(boundary)).toHaveLength(1);
      expect(await flags(boundary + 86_400_000)).toEqual([]);
      expect(Object.values(runs).some(group => group.runs.length === 3)).toBe(true);
    });

  it('CR4 applies newer fetched days in order without reapplying or mutating the checkpoint', async () => {
    const { bucket, available } = fakeR2(), runs: GhostRuns = {};
    for (const n of [5, 6, 7, 8]) {
      const value = day(n, n === 8 ? 'moved' : 'boardNoGps', 'moved');
      value.trips[0]!.scheduledAt = east('08:10:00', value.date);
      available.set(rollupKey(value.date), encode(value));
      if (n <= 6) appendGhostRuns(runs, value);
    }
    const original = structuredClone(runs);
    const query = { route: '166', days: 2 } as const;
    const response = await readOwnerRoutes(bucket, schedule(), query, east('00:05:00', '2026-12-09'),
      undefined, { runs, through: '2026-12-06', rule: GHOST_MISS_RULE, ruleSince: '2025-01-01', ruleThrough: '2026-12-06' });
    expect(await response.json()).toMatchObject({ days: [{ date: '2026-12-08' }, { date: '2026-12-07' }], oftenMissingHistoryIncomplete: false, oftenMissing: [{
      scheduledAt: east('08:10:00', '2026-12-08'), datesMissed: ['2026-12-07', '2026-12-06', '2026-12-05'],
    }] });
    expect(bucket.get).toHaveBeenCalledTimes(2);
    expect(runs).toEqual(original);
    // Runs saved under the old miss rule are not yet judged again, so the history is marked incomplete (Neon 23n).
    // Their flags are not mixed with newer days either: only the two newer archive days fold, too few to flag (Neon #525 round 3).
    for (const extra of [{}, { rule: GHOST_MISS_RULE, ruleSince: '2025-01-01', ruleThrough: '2026-12-05' }]) {
      const stale = await readOwnerRoutes(bucket, schedule(), query, east('00:05:00', '2026-12-09'), undefined, { runs, through: '2026-12-06', ...extra });
      expect(await stale.json()).toMatchObject({ oftenMissingHistoryIncomplete: true, oftenMissing: [] });
    }
    // A restarted history with a key whose erased runs could still hide a miss is incomplete.
    const restarted = await readOwnerRoutes(bucket, schedule(), query, east('00:05:00', '2026-12-09'), undefined,
      { runs, through: '2026-12-06', rule: GHOST_MISS_RULE, ruleSince: '2026-11-04', ruleThrough: '2026-12-06', pending: { '["166"]': '2026-11-03' } });
    expect(await restarted.json()).toMatchObject({ oftenMissingHistoryIncomplete: true });
    // Another route's pending key says nothing about this route's history.
    const elsewhere = await readOwnerRoutes(bucket, schedule(), query, east('00:05:00', '2026-12-09'), undefined,
      { runs, through: '2026-12-08', rule: GHOST_MISS_RULE, ruleSince: '2026-11-04', ruleThrough: '2026-12-08', pending: { '["190"]': '2026-11-03' } });
    expect(await elsewhere.json()).toMatchObject({ oftenMissingHistoryIncomplete: false });
  });

  it.each(['paused', 'empty', 'malformed', 'zero board share', 'between board samples'] as const)('tracks board coverage for a %s sample without blocking raw saving', async kind => {
    const paused = kind === 'paused';
    const ds = schedule(), { storage } = sqlite(), { bucket, available } = fakeR2();
    const rawArchive = newRawArchiveState(), busDv = newBusDvState();
    busDv.locations = [STOP];
    busDv.token = { value: 'synthetic-busdv-token', mintedAt: AT - MINUTE };
    if (paused) Object.assign(rawArchive, { reason: 'free-storage-budget', budgetAt: AT });
    if (kind === 'zero board share' || kind === 'between board samples') {
      busDv.lastPollAt = busDv.pabtAskedAt = AT - 30_000;
      busDv.budget.hours[Math.floor(AT / 3_600_000)] = BUSDV_REQUEST_LIMIT - (kind === 'zero board share' ? 40 : 12_500);
    }
    await storage.put('state-v1', { transportVersion: 2, feedVersion: ds.meta.feedVersion, authAt: AT, pollAt: 0,
      token: { value: 'synthetic-g2-token', expiresAt: AT + MINUTE }, rawArchive, busDv,
      ghostBoardHealth: { since: AT - 2 * 60 * MINUTE, samplingSince: AT - 2 * 60 * MINUTE, failures: [], rawCollector: true } });
    const packet = bindings.transit_realtime.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0', timestamp: AT / 1000 } }).finish();
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/getBusDV')) return Response.json({ DVTrip: kind === 'malformed' ? 'invalid' : [] });
      if (String(url).includes('/BUSDV2/')) return Response.json([]);
      return new Response(new Uint8Array(packet));
    });
    const Feed = createFeedClass(ds, fetchImpl, () => AT);
    const env = { NJT_API_USERNAME: 'synthetic-user', NJT_API_PASSWORD: 'synthetic-password', HISTORY_COLLECTION: 'enabled',
      HISTORY_ARCHIVE: bucket, TRANSIT_TROUBLE: 'on', BUSDV_RAW: 'enabled', RAW_ARCHIVE: 'enabled',
      FEED: { idFromName: () => 'synthetic', get: () => feed } };
    const feed = new Feed({ storage, blockConcurrencyWhile: fn => fn() }, env);
    await feed.alarm();
    const saved = await storage.get<{ ghostBoardHealth: ReturnType<typeof health> }>('state-v1');
    const usedBoard = fetchImpl.mock.calls.some(([url]) => String(url).endsWith('/getBusDV'));
    expect(usedBoard).toBe(kind === 'empty' || kind === 'malformed');
    // Every poll saves how far back the board rows are kept, even one whose saving is paused.
    expect(saved!.ghostBoardHealth).toMatchObject({ kept: { from: AT - 9 * 24 * 60 * MINUTE, at: AT } });
    const board = new GhostBoardStore(storage, () => true, saved!.ghostBoardHealth);
    expect(board.coverage(planned(), AT)).toBe(kind === 'empty' || kind === 'between board samples' ? 'complete' : 'partial');
    expect([...available.keys()].some(key => key.includes('/getVehiclePositions/') && key.endsWith('.pb.gz'))).toBe(true);
    expect([...available.keys()].some(key => key.includes('/busdv-poll/') && key.endsWith('.json.gz'))).toBe(!paused);
  });

  it.each([false, true])('CR6-1 matches across midnight with an exact trip assignment of %s', async exact => {
    const ds = schedule(24 * 3600 + 10 * 60);
    ds.trips[1] = service(20 * 60, 'synthetic-return', 'opposite');
    const h = replayHarness(ds), at = east('00:15:00', '2026-12-02');
    const boards = [
      { ...aBoard, scheduledAt: at - 5 * MINUTE, seenAt: at - 6 * MINUTE },
      { ...aBoard, stop: 'PABT', direction: 1 as const, scheduledAt: at + 5 * MINUTE, seenAt: at - MINUTE },
    ];
    h.board.save(boards, at);
    const ambiguous = { ...fix(at, 0.6, VEHICLE, null), qualification: 'unmatched' };
    const assigned = { ...point(at), ...fix(at, 0.6) };
    h.seal(at, batch(ds, at, [], [], { census: [exact ? assigned : ambiguous] }));
    // A unique board-only fix just before the following service-date window still counts on its own day.
    const uniqueAt = at - 10 * MINUTE;
    h.seal(uniqueAt, batch(ds, uniqueAt, [], [], { census: [{ ...fix(uniqueAt, 0, VEHICLE, null), qualification: 'unmatched' }] }));
    const buckets: (GhostBucket | undefined)[] = [];
    for (const [atStart, iso, direction] of [[at + 40 * MINUTE, rollupDate, 0], [at + 24 * 60 * MINUTE + 40 * MINUTE, '2026-12-02', 1]] as const) {
      for (let step = 0; step < 8; step++) await h.start().step(atStart + step * MINUTE, 5000);
      const saved = JSON.parse(new TextDecoder().decode(h.available.get(rollupKey(iso)))) as GhostRollup;
      buckets.push(saved.trips.find(trip => trip.key[1] === direction)?.bucket);
    }
    expect(buckets).toEqual([exact ? 'moved' : 'gpsNotMoved', 'boardNoGps']);
  });

  it('CR6-3 keeps pending rollup evidence and replacement carry within the shared scratch limit', async () => {
    const h = replayHarness();
    h.board.save([aBoard], AT);
    const get = h.bucket.get.getMockImplementation()!;
    let rejectRollup = true;
    h.bucket.get.mockImplementation(async key => {
      if (rejectRollup && key === rollupKey(rollupDate)) throw new Error('synthetic rollup outage');
      return get(key);
    });
    let now = nextMorning;
    for (let step = 0; step < 8; step++, now += MINUTE) {
      await h.start().step(now, 5000);
      if (h.control().job?.finished) break;
    }
    const control = h.control();
    expect(control.job?.finished).toBe(true);
    const rows = h.db.prepare("SELECT body FROM dale_trouble_scratch WHERE kind='work' ORDER BY part").all();
    const work = JSON.parse(rows.map(row => row.body).join(''));
    // Inflate the finished public work and its retained stop independently without using any captured data.
    work.stops[JSON.stringify(['synthetic@20261201', 0])] = { bus: VEHICLE, at: dayWindow(date).end, stop: 's'.repeat(6_000_000), delay: null, group: '', rush: false };
    work.uncertain['s'.repeat(5_000_000)] = true;
    const parts = JSON.stringify(work).match(/.{1,250000}/g)!;
    h.db.prepare("DELETE FROM dale_trouble_scratch WHERE kind='work'").run();
    const putPart = h.db.prepare('INSERT INTO dale_trouble_scratch(method,kind,part,body) VALUES(?,?,?,?)');
    parts.forEach((part, index) => putPart.run(METHOD_VERSION, 'work', index, part));
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify({ ...control, workRows: parts.length }), METHOD_VERSION);
    await h.start().step(now + MINUTE, 5000);
    expect(await h.latest()).toBe(rollupDate);
    expect(h.control().ghostPending?.date).toBe(date);
    const scratch = h.db.prepare('SELECT SUM(LENGTH(CAST(body AS BLOB))) AS bytes FROM dale_trouble_scratch').get();
    expect(scratch?.bytes).toBeLessThanOrEqual(TROUBLE_LIMITS.scratch);
    expect(h.control().carryBytes).toBeGreaterThan(6_000_000);

    const following = east('00:15:00', '2026-12-03');
    const trouble = h.start();
    for (let step = 0; step < 8; step++) await trouble.step(following + step * MINUTE, 5000);
    expect(await h.latest()).toBe('2026-12-02');
    expect(h.control().ghostPending?.date).toBe(date);
    rejectRollup = false;
    await h.start().step(following + 8 * MINUTE, 5000);
    expect(h.control().ghostPending).toBeUndefined();
    expect(readGhostRuns(h.storage)?.through).toBe(rollupDate);
    const day = JSON.parse(new TextDecoder().decode(h.available.get(rollupKey(rollupDate)))) as GhostRollup;
    expect(day).toMatchObject({ gpsCoverage: 'missing', boardCoverage: 'complete', trips: [
      expect.objectContaining({ bucket: 'boardNoGps' }), expect.objectContaining({ bucket: 'neither' }),
    ] });
  });

  it('CR8 bounds failed private reads across restarts and still publishes the next public day', async () => {
    const h = replayHarness();
    const get = h.bucket.get.getMockImplementation()!;
    h.bucket.get.mockImplementation(async key => {
      if (key === rollupKey(rollupDate)) throw new Error('synthetic private R2 outage');
      return get(key);
    });
    let trouble = h.start();
    for (let step = 0; step < 8; step++) await trouble.step(nextMorning + step * MINUTE, 5000);
    expect(await h.latest()).toBe(rollupDate);
    const afterReset = east('19:05:00', '2026-12-02');
    h.bucket.get.mockClear();
    // 280 one-minute steps from 7:05 PM stay before the next Eastern day's 12:15 AM replay start.
    for (let step = 0; step < 280; step++) {
      if (step === 4 || step === 100) trouble = h.start();
      await trouble.step(afterReset + step * MINUTE, 5000);
      // Most of the day's private steps are already used, so the rest run out inside this loop.
      if (step === 0) h.db.prepare("UPDATE dale_trouble_control SET body=json_set(body,'$.ghostSteps',?)").run(TROUBLE_LIMITS.ghostSteps - 199);
    }
    expect.soft(h.bucket.get.mock.calls.filter(([key]) => key === rollupKey(rollupDate))).toHaveLength(200);
    expect.soft(h.control().steps).toBe(0);
    expect.soft(h.control().ghostSteps).toBe(TROUBLE_LIMITS.ghostSteps);
    h.bucket.get.mockImplementation(get);
    const following = east('00:15:00', '2026-12-03');
    for (let step = 0; step < 8; step++) await trouble.step(following + step * MINUTE, 5000);
    expect(await h.latest()).toBe('2026-12-02');
    expect(h.control().steps).toBeLessThanOrEqual(TROUBLE_LIMITS.steps);
  });

  // Neon 23n and Codex #525: run history saved under an older rule, or added by an older Worker, restarts under
  // the current rule at the next saved day. No archive read is needed; the archived rollups stay as they are.
  it.each(['old rule', 'rolled back'] as const)('a checkpoint from an %s restarts its runs at the next saved day', async kind => {
    const h = replayHarness();
    h.board.save([aBoard], AT);
    const old = { ...day(1, 'neither', 'moved'), date: '2026-11-30' };
    h.available.set(rollupKey(old.date), encode(old));
    const key = JSON.stringify(old.trips[0]!.key);
    const saved = { through: old.date, runs: { [key]: { key: old.trips[0]!.key, scheduledAt: old.trips[0]!.scheduledAt,
      runs: [[old.date, false], ['2026-11-27', true]] } },
      // An earlier restart's key that never ran again is retired by now and settles at this save.
      pending: { [JSON.stringify(['999', 'x', 'a', 'b', 0, 'weekday'])]: '2026-01-01' },
      // An older Worker kept the rule fields while adding Nov 30 under its own rule.
      ...(kind === 'rolled back' ? { rule: GHOST_MISS_RULE, ruleSince: '2026-11-01', ruleThrough: '2026-11-27' } : {}) };
    const trouble = h.start();
    h.db.exec('CREATE TABLE IF NOT EXISTS dale_trouble_scratch (method INTEGER, kind TEXT, part INTEGER, body TEXT NOT NULL, PRIMARY KEY(method,kind,part)) WITHOUT ROWID');
    h.db.prepare("INSERT INTO dale_trouble_scratch(method,kind,part,body) VALUES(?,'ghost-runs',0,?)").run(METHOD_VERSION, JSON.stringify(saved));
    for (let step = 0, now = nextMorning; step < 12 && readGhostRuns(h.storage)?.through !== rollupDate; step++, now += MINUTE) await trouble.step(now, 5000);
    const checkpoint = readGhostRuns(h.storage)!;
    expect(checkpoint).toMatchObject({ through: rollupDate, rule: GHOST_MISS_RULE, ruleSince: rollupDate, ruleThrough: rollupDate });
    // The erased key stays pending, so the list is not claimed complete (Codex #525 round 4).
    expect(checkpoint.pending).toEqual({ [key]: old.date });
    expect(Object.keys(checkpoint.runs).length).toBeGreaterThan(0);
    expect(Object.values(checkpoint.runs).every(group => group.runs.length === 1 && group.runs[0]![0] === rollupDate)).toBe(true);
    expect(h.bucket.get.mock.calls.filter(([read]) => read === rollupKey(old.date))).toHaveLength(0);
  });

  it('CR5-1 recovers an archived day once and reports the skipped private day as missing', async () => {
    const h = replayHarness();
    h.board.save([aBoard], AT);
    const put = h.bucket.put.getMockImplementation()!;
    h.bucket.put.mockImplementationOnce(async (...args) => { await put(...args); throw new Error('synthetic lost acknowledgement'); });
    let trouble = h.start();
    for (let step = 0; step < 8 && !h.available.has(rollupKey(rollupDate)); step++) await trouble.step(nextMorning + step * MINUTE, 5000);
    expect(h.control().ghostPending).toMatchObject({ date });
    expect(readGhostRuns(h.storage)).toBeUndefined();
    const original = h.available.get(rollupKey(rollupDate))!.slice();
    const following = east('00:15:00', '2026-12-03');
    trouble = h.start();
    // The pending day gets the first try. This read fails, so Dec 2 starts right away without its private count.
    const get = h.bucket.get.getMockImplementation()!;
    h.bucket.get.mockImplementation(async key => { if (key === rollupKey(rollupDate)) throw new Error('synthetic R2 outage'); return get(key); });
    await trouble.step(following, 5000);
    h.bucket.get.mockImplementation(get);
    expect(h.control().ghostPending?.date).toBe(date);
    for (let step = 1; step < 8; step++) await trouble.step(following + step * MINUTE, 5000);
    expect(await h.latest()).toBe('2026-12-02');
    // The recovered day is done. What may be pending now is Dec 2's own second try.
    expect(h.control().ghostPending?.date).not.toBe(date);
    const checkpoint = readGhostRuns(h.storage);
    expect(checkpoint?.through).toBe(rollupDate);
    expect(Object.values(checkpoint!.runs).find(group => group.key[1] === 0)?.runs).toEqual([[rollupDate, true]]);
    expect(h.bucket.put.mock.calls.map(([key]) => key)).toEqual([rollupKey(rollupDate)]);
    expect(h.available.get(rollupKey(rollupDate))).toEqual(original);
    const upstream = vi.fn(async () => { throw new Error('unexpected synthetic upstream call'); });
    const Feed = createFeedClass(h.ds, upstream, () => following + 8 * MINUTE);
    const feed = new Feed({ storage: h.storage, blockConcurrencyWhile: fn => fn() }, {
      NJT_API_USERNAME: '', NJT_API_PASSWORD: '', HISTORY_COLLECTION: 'enabled', HISTORY_ARCHIVE: h.bucket, OWNER_HISTORY_SECRET: SECRET,
      FEED: { idFromName: () => 'synthetic', get: () => feed },
    });
    const response = await feed.fetch(new Request('https://worker.invalid/v1/owner/routes?route=166&days=2',
      { headers: { authorization: `Bearer ${SECRET}` } }));
    expect(response.status).toBe(200);
    expect((await response.json()).days).toEqual([
      { date: '2026-12-02', status: 'missing', reason: 'prior-rollup-pending' },
      expect.objectContaining({ date: rollupDate, status: 'available' }),
    ]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('NEON-u counts pending private ghost work in the scratch budget before a repair starts', async () => {
    const h = replayHarness();
    const limit = h.archive.status(AT).rawByteLimit;
    expect(h.archive.reserveRaw(limit - 1, 0, 0, 1, AT)).toBeUndefined();
    const trouble = h.start();
    let now = nextMorning;
    for (let step = 0; step < 8; step++, now += MINUTE) {
      await trouble.step(now, 5000);
      if (h.control().ghostPending) break;
    }
    expect(h.control().ghostPending?.rows).toBeGreaterThan(0);
    // Trailing JSON whitespace keeps the pending work readable while filling the 16 MB scratch budget.
    h.db.prepare('INSERT INTO dale_trouble_scratch(method,kind,part,body) VALUES(?,?,?,?)').run(METHOD_VERSION, 'ghost-pending', 999, ' '.repeat(16_000_000));
    h.db.prepare('UPDATE dale_trouble_days SET repair_at=? WHERE method=? AND day=?').run(now, METHOD_VERSION, rollupDate);
    let at = now + 30_000;
    for (let step = 0; step < 6 && trouble.health(at).reason !== 'storage-limit'; step++, at += MINUTE) await trouble.step(at, 5000);
    expect(trouble.health(at).reason).toBe('storage-limit');
    expect(h.control().job?.repairing).toBe(true);
    expect(h.control().ghostPending?.date).toBe(date);
  });

  it.each([false, true])('NEON-t holds a repair during transient backoff and permits it when private storage is full (%s)', async full => {
    const h = replayHarness();
    if (full) {
      const limit = h.archive.status(AT).rawByteLimit;
      expect(h.archive.reserveRaw(limit - 1, 0, 0, 1, AT)).toBeUndefined();
    } else h.bucket.get.mockRejectedValueOnce(new Error('synthetic private read error'));
    const trouble = h.start();
    let now = nextMorning;
    for (let step = 0; step < 8; step++, now += MINUTE) {
      await trouble.step(now, 5000);
      if (h.control().ghostPending) break;
    }
    expect(h.control().ghostPending?.date).toBe(date);
    expect(trouble.health(now).reason).toBe(full ? 'r2-budget' : 'rollup-archive-retry');
    h.db.prepare('UPDATE dale_trouble_days SET repair_at=? WHERE method=? AND day=?').run(now, METHOD_VERSION, rollupDate);
    await trouble.step(now + 30_000, 5000);
    if (full) {
      expect(h.control().job?.repairing).toBe(true);
      expect(h.control().ghostPending?.date).toBe(date);
    } else {
      expect(h.control().job).toBeUndefined();
      expect(h.control().ghostPending?.date).toBe(date);
      await trouble.step(now + MINUTE, 5000);
      expect(h.control().ghostPending).toBeUndefined();
      expect(readGhostRuns(h.storage)).toBeDefined();
      await trouble.step(now + 90_000, 5000);
      expect(h.control().job?.repairing).toBe(true);
    }
  });
});

describe('Ghost rollup round five', () => {
  it('CR5-2 treats a board-only fix shared by overlapping runs as uncertain', () => {
    const ds = schedule(), window = dayWindow(date);
    const returnAt = AT + 15 * MINUTE;
    ds.trips[1] = service(8 * 3600 + 25 * 60, 'synthetic-return', 'opposite');
    const trips = ghostSchedule(ds, date), context = matchContext(ds);
    matchGhostBoards(trips, [aBoard, { ...aBoard, stop: 'PABT', direction: 1, scheduledAt: returnAt }]);
    const record = ghostFixRecorder(trips), work = newWork();
    const at = AT + 10 * MINUTE;
    const poll = batch(ds, at, [], [], { census: [{ ...fix(at, 0.6, VEHICLE, null), qualification: 'unmatched' }] });
    foldPoll(work, window, at, poll, context, { record, troubleStart: window.start, earlyStart: window.start });
    flushGhostFixes(work, record);
    expect(Object.values(trips).map(ghostBucket)).toEqual(['boardNoGps', 'boardNoGps']);
    expect(work.ghostHasGap).toBe(true);
    testFix(trips, AT + 31 * MINUTE, 0.6, VEHICLE, null);
    expect(Object.values(trips).map(ghostBucket)).toEqual(['boardNoGps', 'moved']);
  });

  it('CR5-3 clears a journaled fix contradicted at the same source time', () => {
    const ds = schedule(), trips = ghostSchedule(ds, date), { db, storage } = sqlite();
    const returnId = 'synthetic-return', returnInstance = `${returnId}@${date}`;
    matchGhostBoards(trips, [aBoard]);
    const journal = new HistoryJournal(storage, ds, ds.meta.feedVersion);
    journal.setEnabled(true, AT);
    const census = [point(AT), point(AT, date, returnId, alternateBus)] as NonNullable<NormalizedFeed['presence']>;
    for (const [at, km] of [[AT, 0.6], [AT + 30_000, 0]] as const) {
      const stopCall = at === AT ? undefined : { status: 'stopped_at' as const, stopIndex: 0, stopId: secondStop };
      journal.complete(journal.beginAttempt(at)!, { feed: { state: 'ok', timestamp: at }, updates: [], presence: census,
        observations: [{ ...fix(AT, km), tripInstanceId: instance }, { ...fix(AT, 0.6, alternateBus), tripInstanceId: returnInstance, stopCall }] }, at);
    }
    const work = newWork(), window = dayWindow(date), record = ghostFixRecorder(trips), context = matchContext(ds);
    const rows = db.prepare('SELECT attempt, body FROM dale_history_batches ORDER BY attempt').all();
    expect(rows).toHaveLength(2);
    expect(JSON.parse(String(rows[1]!.body))).toMatchObject({ quality: { conflicts: 2 }, census, records: [] });
    for (const row of rows) {
      const at = Number(row.attempt);
      foldPoll(work, window, at, readBatch(JSON.parse(String(row.body)), at), context,
        { record, troubleStart: window.start, earlyStart: window.start });
    }
    flushGhostFixes(work, record);
    expect(Object.values(trips).map(ghostBucket)).toEqual(['boardNoGps', 'moved']);
    expect(work.ghostHasGap).toBe(true);
  });

  it.each([
    ['20260307', '2026-03-08T01:30:00-05:00', '2026-03-08T03:30:00-04:00'],
    ['20261031', '2026-11-01T01:30:00-04:00', '2026-11-01T03:30:00-05:00'],
  ])('CR5-5 converts overnight wall-clock arrival on %s independently of departure', (serviceDate, start, end) => {
    const ds = schedule(25.5 * 3600);
    ds.trips[0]!.times[1] = 27.5 * 3600;
    const id = `${TRIP}@${serviceDate}`;
    const gtfs = ghostSchedule(ds, serviceDate)[id]!;
    expect(gtfs.endsAt - gtfs.scheduledAt).toBe(120 * MINUTE);
    ds.meta.transcribed = { issued: serviceDate, documentId: 'synthetic-print' };
    const wall = ghostSchedule(ds, serviceDate)[id]!;
    expect(wall.scheduledAt).toBe(Date.parse(start));
    expect(wall.endsAt).toBe(Date.parse(end));
  });

  it('CR5-6 records an interrupted board reservation at its original time without replaying it', async () => {
    const ds = schedule(), { storage } = sqlite(), { bucket, available } = fakeR2();
    const busDv = newBusDvState(), nextStop = 'SYNTH_NEXT_BOARD';
    busDv.locations = [STOP, nextStop, 'SYNTH_LAST_BOARD'];
    busDv.token = { value: 'synthetic-busdv-token', mintedAt: AT - MINUTE };
    type SavedPoll = { busDv: BusDvState; ghostBoardHealth: { since: number; samplingSince?: number; failures: [number, number][]; rawCollector: true } };
    await storage.put('state-v1', { transportVersion: 2, feedVersion: ds.meta.feedVersion, authAt: AT, pollAt: 0,
      token: { value: 'synthetic-g2-token', expiresAt: AT + 60 * MINUTE }, rawArchive: newRawArchiveState(), busDv,
      ghostBoardHealth: { since: AT - 2 * 60 * MINUTE, samplingSince: AT - 2 * 60 * MINUTE, failures: [], rawCollector: true } });
    let now = AT;
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
      if (String(url).endsWith('/getBusDV')) return Response.json({ DVTrip: [] });
      if (String(url).includes('/BUSDV2/')) return Response.json([]);
      const packet = bindings.transit_realtime.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0', timestamp: now / 1000 } }).finish();
      return new Response(new Uint8Array(packet));
    });
    const Feed = createFeedClass(ds, fetchImpl, () => now);
    const env = { NJT_API_USERNAME: 'synthetic-user', NJT_API_PASSWORD: 'synthetic-password', HISTORY_COLLECTION: 'enabled',
      HISTORY_ARCHIVE: bucket, TRANSIT_TROUBLE: 'on', BUSDV_RAW: 'enabled', RAW_ARCHIVE: 'enabled',
      FEED: { idFromName: () => 'synthetic', get: () => feed } };
    let feed = new Feed({ storage, blockConcurrencyWhile: fn => fn() }, env);
    const put = storage.put;
    const interrupted = vi.spyOn(storage, 'put').mockImplementation(async (key, value) => {
      await put(key, value);
      if (key === 'state-v1' && (value as SavedPoll).busDv.pending !== undefined) throw new Error('synthetic restart before I/O');
    });
    await expect(feed.alarm()).rejects.toThrow('synthetic restart before I/O');
    interrupted.mockRestore();
    expect(fetchImpl).not.toHaveBeenCalled();
    const saved = (await storage.get<SavedPoll>('state-v1'))!;
    expect(saved.busDv.cursor).toBe(1);
    const reserved = Object.values(saved.busDv.budget.hours).reduce((total, count) => total + count, 0);
    expect(reserved).toBeGreaterThan(0);

    now += 11 * MINUTE;
    feed = new Feed({ storage, blockConcurrencyWhile: fn => fn() }, env);
    await feed.alarm();
    const recovered = (await storage.get<SavedPoll>('state-v1'))!;
    expect(recovered.ghostBoardHealth.failures).toEqual([[AT, AT]]);
    expect(saved.busDv.pending).toMatchObject({ at: AT, board: true });
    expect(recovered.busDv.pending).toBeUndefined();
    expect(recovered.busDv.cursor).toBe(2);
    expect(Object.values(recovered.busDv.budget.hours).reduce((total, count) => total + count, 0)).toBeGreaterThan(reserved);
    const stops = fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/getBusDV')).map(([, init]) => (init?.body as FormData).get('stop'));
    expect(stops).toEqual(['PABT', nextStop]);
    expect([...available.keys()].some(key => key.includes('/getVehiclePositions/') && key.endsWith('.pb.gz'))).toBe(true);
    expect([...available.keys()].some(key => key.includes('/busdv-poll/') && key.endsWith('.json.gz'))).toBe(true);
  });

  // The second is what NJ Transit sent for a minute at 5:37 AM on Dec 31, 2026.
  it.each([['an error', () => new Response('', { status: 503 })], ['no board in it', () => Response.json({ message: null, DVTrip: null })]])('one board answered with %s is asked again and is not a gap in the count; the round goes on', async (_, silent) => {
    const ds = schedule(), { storage } = sqlite(), { bucket } = fakeR2(), busDv = newBusDvState(), nextStop = 'SYNTH_NEXT_BOARD';
    busDv.locations = [STOP, nextStop, 'SYNTH_LAST_BOARD'];
    busDv.pabtAskedAt = AT;
    busDv.token = { value: 'synthetic-busdv-token', mintedAt: AT - MINUTE };
    await storage.put('state-v1', { transportVersion: 2, feedVersion: ds.meta.feedVersion, authAt: AT, pollAt: 0,
      token: { value: 'synthetic-g2-token', expiresAt: AT + 60 * MINUTE }, rawArchive: newRawArchiveState(), busDv,
      ghostBoardHealth: { since: AT - 2 * 60 * MINUTE, samplingSince: AT - 2 * 60 * MINUTE, failures: [], rawCollector: true } });
    let now = AT;
    const boards: string[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith('/getBusDV')) {
        boards.push(String((init?.body as FormData).get('stop')));
        return boards.length === 1 ? silent() : Response.json({ DVTrip: [] });
      }
      if (String(url).includes('/BUSDV2/')) return Response.json([]);
      const packet = bindings.transit_realtime.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0', timestamp: now / 1000 } }).finish();
      return new Response(new Uint8Array(packet));
    });
    const Feed = createFeedClass(ds, fetchImpl, () => now);
    const feed = new Feed({ storage, blockConcurrencyWhile: fn => fn() }, { NJT_API_USERNAME: 'synthetic-user',
      NJT_API_PASSWORD: 'synthetic-password', HISTORY_COLLECTION: 'enabled', HISTORY_ARCHIVE: bucket, TRANSIT_TROUBLE: 'on',
      BUSDV_RAW: 'enabled', RAW_ARCHIVE: 'enabled', FEED: { idFromName: () => 'synthetic', get: () => feed } });
    type SavedPoll = { busDv: BusDvState; ghostBoardHealth: { failures: [number, number][]; ownAt?: number }; feedFailures?: unknown };
    await feed.alarm();
    const first = structuredClone((await storage.get<SavedPoll>('state-v1'))!);
    expect(boards).toEqual([STOP]);
    expect(first.busDv.boardsAgain).toEqual([STOP]);
    expect(first.ghostBoardHealth.failures).toEqual([]);
    expect(first.ghostBoardHealth.ownAt).toBeUndefined();
    now += MINUTE;
    await feed.alarm();
    const second = (await storage.get<SavedPoll>('state-v1'))!;
    expect(boards.filter(stop => stop === STOP)).toHaveLength(2);
    expect(second.busDv.boardsAgain).toBeUndefined();
    expect(second.ghostBoardHealth.failures).toEqual([]);
  });

  it('CR6-4 recovers an in-flight board gap from the halfway positions checkpoint', async () => {
    const ds = schedule(), { storage } = sqlite(), { bucket, available } = fakeR2();
    const busDv = newBusDvState(), nextStop = 'SYNTH_NEXT_BOARD';
    busDv.locations = [STOP, nextStop, 'SYNTH_LAST_BOARD'];
    busDv.pabtAskedAt = AT;
    busDv.token = { value: 'synthetic-busdv-token', mintedAt: AT - MINUTE };
    await storage.put('state-v1', { transportVersion: 2, feedVersion: ds.meta.feedVersion, authAt: AT, pollAt: 0,
      token: { value: 'synthetic-g2-token', expiresAt: AT + 60 * MINUTE }, rawArchive: newRawArchiveState(), busDv,
      ghostBoardHealth: { since: AT - 2 * 60 * MINUTE, samplingSince: AT - 2 * 60 * MINUTE, failures: [], rawCollector: true } });
    let now = AT;
    let markBoardStarted!: () => void, releaseBoard!: () => void;
    const boardStarted = new Promise<void>(resolve => { markBoardStarted = resolve; });
    const boardResponse = new Promise<void>(resolve => { releaseBoard = resolve; });
    const requestedStops: FormDataEntryValue[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith('/getBusDV')) {
        const stop = (init?.body as FormData).get('stop')!;
        requestedStops.push(stop);
        if (stop === STOP) { markBoardStarted(); await boardResponse; }
        return Response.json({ DVTrip: [] });
      }
      if (String(url).includes('/BUSDV2/')) return Response.json([]);
      const packet = bindings.transit_realtime.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0', timestamp: now / 1000 } }).finish();
      return new Response(new Uint8Array(packet));
    });
    const Feed = createFeedClass(ds, fetchImpl, () => now);
    const env = { NJT_API_USERNAME: 'synthetic-user', NJT_API_PASSWORD: 'synthetic-password', HISTORY_COLLECTION: 'enabled',
      HISTORY_ARCHIVE: bucket, TRANSIT_TROUBLE: 'on', BUSDV_RAW: 'enabled', RAW_ARCHIVE: 'enabled',
      FEED: { idFromName: () => 'synthetic', get: () => feed } };
    const feed = new Feed({ storage, blockConcurrencyWhile: fn => fn() }, env);
    const poll = feed.alarm();
    type SavedPoll = { midPollAt?: number; busDv: BusDvState; ghostBoardHealth: ReturnType<typeof health> };
    let halfway: SavedPoll | undefined;
    try {
      await boardStarted;
      now = AT + 15_000;
      await feed.alarm();
      halfway = await storage.get<SavedPoll>('state-v1');
    } finally { releaseBoard(); await poll; }
    expect(halfway?.midPollAt).toBe(AT);
    expect(halfway?.ghostBoardHealth.failures).toEqual([]);
    expect((await storage.get<SavedPoll>('state-v1'))?.busDv.boardPendingAt).toBeUndefined();
    expect([...available.keys()].some(key => key.includes('/busdv-poll/') && key.endsWith('.json.gz'))).toBe(true);

    // Restart from the exact snapshot that was durable before the board replied.
    const restarted = sqlite().storage;
    await restarted.put('state-v1', halfway);
    now = AT + 11 * MINUTE;
    const recovered = new Feed({ storage: restarted, blockConcurrencyWhile: fn => fn() }, env);
    await recovered.alarm();
    const saved = await restarted.get<SavedPoll>('state-v1');
    expect(requestedStops).toEqual([STOP, 'PABT', nextStop]);
    expect(saved?.ghostBoardHealth.failures).toEqual([[AT, AT]]);
  });
});

describe('Ghost rollup round seven', () => {
  const readRollup = (h: ReturnType<typeof replayHarness>, day = rollupDate) =>
    JSON.parse(new TextDecoder().decode(h.available.get(rollupKey(day)))) as GhostRollup;
  const run = async (h: ReturnType<typeof replayHarness>, now = nextMorning, steps = 8) => {
    for (let i = 0; i < steps; i++) await h.start().step(now + i * MINUTE, 5000);
  };

  it('CR7-1 publishes the public day when only the private roster exceeds scratch space', async () => {
    const h = replayHarness();
    await h.start().step(nextMorning, 5000);
    const control = h.control();
    delete control.job;
    control.workRows = 0;
    control.ghostRunBytes = TROUBLE_LIMITS.scratch - 400;
    h.db.prepare("DELETE FROM dale_trouble_scratch WHERE kind='work'").run();
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(control), METHOD_VERSION);
    h.seal(AT, batch(h.ds, AT));
    await run(h, nextMorning + MINUTE);
    expect(await h.latest()).toBe(rollupDate);
    // There was no room on its second try either, and there is no third.
    for (let step = 0; step < 4; step++) {
      await run(h, nextMorning + (20 + step) * MINUTE, 1);
      expect(h.control().ghostPending).toBeUndefined();
    }
    expect(h.control().ghostSkippedDays).toEqual([{ date: rollupDate, reason: 'storage-limit', retriedAt: expect.any(Number), recounted: true, at: expect.any(Number) }]);
    expect(h.start().health(nextMorning)).toMatchObject({ ghostDaysSkipped: [{ date: rollupDate, reason: 'storage-limit', retriedAt: expect.any(Number) }] });
    expect(h.available.has(rollupKey(rollupDate))).toBe(false);
  });

  it('CR7-2 flags an unrecognized board envelope, accepts an explicitly empty board, and waits on when NJ Transit gives none', () => {
    for (const [body, gap, answered] of [[{ status: 'ok' }, true, false], [{ DVTrip: 'x' }, true, false], [{ DVTrip: null }, false, false], [{ DVTrip: [] }, false, true]] as const) {
      const noteGap = vi.fn(), sampled = vi.fn();
      expect(busDvBoardSightings([{ method: 'getBusDV', status: 'ok', receivedAt: AT, stop: STOP, text: JSON.stringify(body) }], noteGap, sampled)).toEqual([]);
      expect(noteGap.mock.calls.length > 0).toBe(gap);
      expect(sampled.mock.calls.length > 0).toBe(answered);
    }
  });

  it('CR7-3 marks a checkpointed join partial when raw recovery adds a board row', async () => {
    const h = replayHarness();
    h.seal(AT, batch(h.ds, AT));
    await h.start().step(nextMorning, 5000);
    expect(h.control().job).toMatchObject({ date, boardCoverage: 'complete' });
    h.board.save([aBoard], nextMorning + MINUTE);
    await run(h, nextMorning + MINUTE);
    // The rollup redoes the board join with the recovered row (CR12-3) and stays partial.
    expect(readRollup(h)).toMatchObject({
      boardCoverage: 'partial',
      trips: [expect.objectContaining({ bucket: 'boardNoGps' }), expect.objectContaining({ bucket: 'neither' })],
    });
  });

  it.each([false, true])('CR7-4 publishes the public day before ghost-only archive input resolves (timeout %s)', async timeout => {
    const ds = schedule(24 * 3600 + 20 * 60), h = replayHarness(ds);
    const late = east('00:31:00', '2026-12-02'), now = east('01:00:00', '2026-12-02');
    h.seal(AT, batch(ds, AT));
    h.db.prepare('INSERT INTO dale_history_batches(attempt,received_at,feed_version,bytes,body) VALUES(?,?,?,?,?)')
      .run(late, late, ds.meta.feedVersion, 2, '{}');
    await run(h, now);
    expect(await h.latest()).toBe(rollupDate);
    expect(h.control().ghostPending).toMatchObject({ date, replay: expect.any(Object) });
    expect(h.available.has(rollupKey(rollupDate))).toBe(false);
    if (timeout) {
      await run(h, east('07:00:00', '2026-12-02'));
      expect(h.control().ghostSkippedDays).toContainEqual({ date: rollupDate, reason: 'archive-timeout', at: expect.any(Number) });
      expect(h.available.has(rollupKey(rollupDate))).toBe(false);
    } else {
      h.seal(late, batch(ds, late, [], [], { census: [{ ...point(late), ...fix(late, 0.6) }] }));
      h.db.prepare("UPDATE dale_history_batches SET archive_receipt='fixture' WHERE attempt=?").run(late);
      await run(h, now + 9 * MINUTE);
      expect(readRollup(h).trips[0]?.bucket).toBe('moved');
      expect(readGhostRuns(h.storage)?.through).toBe(rollupDate);
    }
    expect(h.control().ghostPending).toBeUndefined();
    expect(await h.latest()).toBe(rollupDate);
  });

  it.each(['early', 'overnight'])('CR7-5 retains a late %s fix without using it for GPS continuity', edge => {
    const window = dayWindow(date), ds = schedule(), work = newWork(), context = matchContext(ds);
    const attempt = edge === 'early' ? window.start - MINUTE : window.end + LIVE_MAX_AGE_MS + 30_000;
    const receivedAt = attempt + MAX_POLL_GAP + 1;
    const trips = planned();
    trips[instance]!.scheduledAt = receivedAt;
    const ghost = { record: ghostFixRecorder(trips), earlyStart: window.start - MINUTE, troubleStart: window.start };
    work.through = attempt - 30_000;
    const data = batch(ds, receivedAt, [], [], { census: [{ ...point(receivedAt), ...fix(receivedAt, 0.6) }] });
    foldPoll(work, window, attempt, readBatch({ ...data, v: 1 }, attempt), context, ghost);
    flushGhostFixes(work, ghost.record);
    expect(ghostBucket(trips[instance]!)).toBe('moved');
    expect(work.ghostHasGap).toBe(true);
    expect(edge === 'early' ? work.ghostEarlyThrough : work.ghostThrough).toBeUndefined();
  });

  it('CR7-6 reports observed GPS with unknown movement when the origin is missing', () => {
    const trips = planned();
    delete trips[instance]!.origin;
    testFix(trips, AT, 0.6);
    expect(trips[instance]!.gps?.vehicles[':' + VEHICLE]).toMatchObject({ inWindow: true });
    expect(trips[instance]!.gps?.maxKm).toBeUndefined();
    const report = makeGhostRollup(rollupDate, trips, 'complete', 'complete');
    expect(report).toMatchObject({ gpsCoverage: 'partial', trips: [
      expect.objectContaining({ bucket: 'gpsUnknown' }), expect.objectContaining({ bucket: 'neither' }),
    ] });
    expect(report.groups.find(group => group.route === '166' && group.direction === 0)).toMatchObject({
      scheduled: 1, gpsUnknown: 1, gpsNotMoved: 0, moved: 0,
    });
    const measured = planned();
    testFix(measured, AT);
    expect(ghostBucket(measured[instance]!)).toBe('gpsNotMoved');
  });

  it.each([false, true])('CR7-7 assigns one midnight board row across both service dates (rollover %s)', async rollover => {
    const prior = schedule();
    prior.trips = [service(24 * 3600 + 10 * 60 + 30), service(10 * 60, 'synthetic-early')];
    const next = structuredClone(prior);
    if (rollover) {
      prior.trips.pop();
      next.trips.shift();
      next.meta.feedVersion = 'synthetic-midnight-rollover';
    }
    const h = replayHarness(next), at = east('00:10:00', '2026-12-02');
    journalContext(prior, h)(AT, batch(prior, AT));
    h.seal(at, batch(next, at, [], [], { census: [{ ...fix(at, 0.6, VEHICLE, null), qualification: 'unmatched' }] }));
    h.board.save([{ ...aBoard, scheduledAt: at, seenAt: at - MINUTE }], at);
    await run(h, at + 50 * MINUTE);
    await run(h, east('01:00:00', '2026-12-03'));
    expect(readRollup(h).trips.find(trip => trip.key[4] === '24:10:30')?.bucket).toBe('neither');
    expect(readRollup(h, '2026-12-02').trips.find(trip => trip.key[4] === '00:10')?.bucket).toBe('moved');
  });

  it('CR7-8 saves the gap at the reserved time when the raw capture checkpoint rejects', async () => {
    const ds = schedule(), { storage } = sqlite(), { bucket, available } = fakeR2();
    const busDv = newBusDvState(), nextStop = 'SYNTH_NEXT_BOARD';
    busDv.locations = [STOP, nextStop, 'SYNTH_LAST_BOARD'];
    busDv.pabtAskedAt = AT;
    busDv.token = { value: 'synthetic-busdv-token', mintedAt: AT - MINUTE };
    await storage.put('state-v1', { transportVersion: 2, feedVersion: ds.meta.feedVersion, authAt: AT, pollAt: 0,
      token: { value: 'synthetic-g2-token', expiresAt: AT + 60 * MINUTE }, rawArchive: newRawArchiveState(), busDv,
      ghostBoardHealth: { since: AT - 2 * MINUTE, samplingSince: AT - 2 * MINUTE, failures: [], rawCollector: true } });
    let now = AT;
    const requested: FormDataEntryValue[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith('/getBusDV')) {
        requested.push((init?.body as FormData).get('stop')!);
        return Response.json({ DVTrip: [] });
      }
      if (String(url).includes('/BUSDV2/')) return Response.json([]);
      return new Response(new Uint8Array(bindings.transit_realtime.FeedMessage.encode({
        header: { gtfsRealtimeVersion: '2.0', timestamp: now / 1000 },
      }).finish()));
    });
    const Feed = createFeedClass(ds, fetchImpl, () => now);
    const env = { NJT_API_USERNAME: 'synthetic-user', NJT_API_PASSWORD: 'synthetic-password', HISTORY_COLLECTION: 'enabled',
      HISTORY_ARCHIVE: bucket, TRANSIT_TROUBLE: 'on', BUSDV_RAW: 'enabled', RAW_ARCHIVE: 'enabled',
      FEED: { idFromName: () => 'synthetic', get: () => feed } };
    let feed = new Feed({ storage, blockConcurrencyWhile: fn => fn() }, env);
    const put = storage.put;
    let rejected = false;
    type Saved = { rawArchive?: ReturnType<typeof newRawArchiveState>; busDv?: BusDvState; ghostBoardHealth?: ReturnType<typeof health> };
    const fault = vi.spyOn(storage, 'put').mockImplementation(async (key, value) => {
      if (!rejected && key === 'state-v1' && (value as Saved).rawArchive?.pending.some(item => item.manifest.feed === 'busdv-poll')) {
        rejected = true;
        throw new Error('synthetic raw checkpoint interruption');
      }
      await put(key, value);
    });
    await feed.alarm();
    fault.mockRestore();
    expect(rejected).toBe(true);
    const saved = await storage.get<Saved>('state-v1');
    expect(saved?.ghostBoardHealth?.failures).toEqual([[AT, AT]]);
    expect(saved?.busDv?.boardPendingAt).toBeUndefined();
    expect([...available.keys()].some(key => key.includes('/busdv-poll/') && key.endsWith('.json.gz'))).toBe(false);
    now += 11 * MINUTE;
    feed = new Feed({ storage, blockConcurrencyWhile: fn => fn() }, env);
    await feed.alarm();
    expect(requested.filter(stop => stop !== 'PABT')).toEqual([STOP, nextStop]);
    expect([...available.keys()].some(key => key.includes('/busdv-poll/') && key.endsWith('.json.gz'))).toBe(true);
  });

  it.each([
    ['the same runs', () => {}, true],
    ['a run at another time', (ds: ReturnType<typeof schedule>) => { ds.trips[1]!.arrivals = ds.trips[1]!.times = ds.trips[1]!.times.map(at => at + 60); }, false],
    ['a run that ends later', (ds: ReturnType<typeof schedule>) => { ds.trips[1]!.arrivals = ds.trips[1]!.times = ds.trips[1]!.times.map((at, i, all) => i === all.length - 1 ? at + 60 : at); }, false],
    ['a run dropped', (ds: ReturnType<typeof schedule>) => { ds.trips.pop(); }, false],
    ['a run added', (ds: ReturnType<typeof schedule>) => { ds.trips.push({ ...ds.trips[1]!, id: 'synthetic-extra' }); }, false],
    ['a run in the other direction', (ds: ReturnType<typeof schedule>) => {
      const pattern = ds.patterns.find(pattern => pattern.id === ds.trips[1]!.patternId)!;
      pattern.directionId = pattern.directionId === 1 ? 0 : 1;
    }, false],
    ['its runs on another route', (ds: ReturnType<typeof schedule>) => { ds.routes[0]!.shortName = '165'; }, false],
    ['another first stop', (ds: ReturnType<typeof schedule>) => {
      ds.stops.push({ ...ds.stops[0]!, id: 'synthetic-first' });
      ds.patterns[0]!.stopIds = ['synthetic-first', secondStop];
    }, false],
    ['another last stop', (ds: ReturnType<typeof schedule>) => {
      ds.stops.push({ ...ds.stops[1]!, id: 'synthetic-last' });
      ds.patterns[0]!.stopIds = [STOP, 'synthetic-last'];
    }, false],
    ['another gate of the same terminal', (ds: ReturnType<typeof schedule>) => {
      ds.stops.push({ ...ds.stops[1]!, id: 'synthetic-gate' });
      ds.patterns[1]!.stopIds = ['synthetic-gate', STOP];
    }, true],
    ['a new trip ID for a run out at the time', (ds: ReturnType<typeof schedule>) => { ds.trips[1]!.id = 'synthetic-renamed'; }, false],
    ['a first stop moved 300 m', (ds: ReturnType<typeof schedule>) => { ds.stops[0]!.lat = latitudeFor500m * 0.6; }, false],
    ['a first stop without a place', (ds: ReturnType<typeof schedule>) => { delete ds.stops[0]!.lat; delete ds.stops[0]!.lon; }, false],
    ['another board number at the first stop', (ds: ReturnType<typeof schedule>) => { ds.stops[0]!.code = 'SYNTH_OTHER_CODE'; }, false],
    ['a first stop that is no longer at the terminal', (ds: ReturnType<typeof schedule>) => { delete ds.stops[1]!.terminal; }, false],
    ['a first stop corrected by 10 m and renamed', (ds: ReturnType<typeof schedule>) => {
      ds.stops[0]!.name = 'Synthetic new name'; ds.stops[0]!.lat = latitudeFor500m * 0.02;
    }, true],
  ] as const)('a schedule switched during the day, with %s in the new file', async (_, change, counts) => {
    const before = schedule(), after = schedule(), reverse = Object.keys(planned()).find(id => id !== instance)!;
    after.meta.feedVersion = 'synthetic-switch';
    after.meta.builtAt = new Date(nextMorning - MINUTE).toISOString();
    change(after);
    expect(() => parseDataset(JSON.parse(JSON.stringify(after)))).not.toThrow();
    const h = replayHarness(after), sealOld = journalContext(before, h), sealNew = journalContext(after, h);
    sealOld(AT, batch(before, AT, [], [], { census: [{ ...point(AT), ...fix(AT, 0.6) }] }));
    for (const at of [AT + MINUTE, AT + 2 * MINUTE])
      sealNew(at, batch(after, at, [], [], { census: [{ ...point(at), ...fix(at, at === AT + MINUTE ? 0 : 0.9, alternateBus, reverse) }] }));
    await run(h);
    expect(await h.latest()).toBe(rollupDate);
    expect(h.available.has(rollupKey(rollupDate))).toBe(counts);
    // One run was seen before the switch and the other only after it.
    if (counts) expect(readRollup(h).trips.map(trip => trip.bucket)).toEqual(['moved', 'moved']);
    expect(h.control().ghostSkippedDays ?? []).toEqual(counts ? []
      : [{ date: rollupDate, reason: 'schedule-context-unavailable', schedulesCompared: 2, at: expect.any(Number) }]);
  });

  it.each([['only in the new file', true, false], ['only in the old file', false, true], ['under another trip ID', true, true]] as const)(
    'a schedule switched during the day still counts it when a run hours later is %s', async (_, isNew, isOld) => {
      const before = schedule(), after = schedule(), reverse = Object.keys(planned()).find(id => id !== instance)!;
      after.meta.feedVersion = 'synthetic-switch';
      after.meta.builtAt = new Date(nextMorning - MINUTE).toISOString();
      for (const [ds, has, id] of [[before, isOld, 'synthetic-late-old'], [after, isNew, 'synthetic-late-new']] as const)
        if (has) ds.trips.push(service(12 * 3600, id, 'opposite'));
      const h = replayHarness(after), sealOld = journalContext(before, h), sealNew = journalContext(after, h);
      sealOld(AT, batch(before, AT, [], [], { census: [{ ...point(AT), ...fix(AT, 0.6) }] }));
      for (const at of [AT + MINUTE, AT + 2 * MINUTE])
        sealNew(at, batch(after, at, [], [], { census: [{ ...point(at), ...fix(at, at === AT + MINUTE ? 0 : 0.9, alternateBus, reverse) }] }));
      await run(h);
      expect(readRollup(h).trips.map(trip => trip.bucket)).toEqual(['moved', 'moved', ...isOld ? ['neither'] : []]);
      expect(h.control().ghostSkippedDays ?? []).toEqual([]);
    });

  it('counts a day by the schedule that came on before its first buses, with new trip IDs in the new file', async () => {
    const before = schedule(), after = schedule(), night = east('03:10:00');
    before.trips.forEach(trip => { trip.id += '-old'; });
    after.meta.feedVersion = 'synthetic-switch';
    after.meta.builtAt = new Date(nextMorning - MINUTE).toISOString();
    const h = replayHarness(after), sealOld = journalContext(before, h), sealNew = journalContext(after, h);
    sealOld(night, batch(before, night));
    for (const at of [AT, AT + MINUTE]) sealNew(at, batch(after, at, [], [], { census: [{ ...point(at), ...fix(at, at === AT ? 0 : 0.9) }] }));
    await run(h);
    expect(readRollup(h).trips.map(trip => trip.bucket).sort()).toEqual(['moved', 'neither']);
    expect(h.control().ghostSkippedDays ?? []).toEqual([]);
  });

  it.each([false, true])('CR7-9 uses the archived service-date schedule after rollover (missing context %s)', async missing => {
    const old = schedule(), installed = schedule();
    installed.meta.feedVersion = 'synthetic-rollover';
    installed.meta.builtAt = new Date(nextMorning - MINUTE).toISOString();
    installed.trips.shift();
    const h = replayHarness(installed), seal = journalContext(old, h);
    seal(AT, batch(old, AT, [], [], { census: [{ ...point(AT), ...fix(AT, 0.6) }] }));
    if (missing) {
      for (const key of h.available.keys()) if (key.startsWith('v1/schedules/')) h.available.delete(key);
    }
    await run(h);
    expect(await h.latest()).toBe(rollupDate);
    if (missing) {
      expect(h.available.has(rollupKey(rollupDate))).toBe(false);
      expect(h.control().ghostSkippedDays).toContainEqual({ date: rollupDate, reason: 'schedule-context-unavailable', schedulesCompared: 2, at: expect.any(Number) });
    } else {
      expect(readRollup(h).trips).toEqual([
        expect.objectContaining({ scheduledAt: AT, bucket: 'moved', key: expect.arrayContaining([STOP]) }),
        expect.objectContaining({ scheduledAt: AT, bucket: 'neither' }),
      ]);
    }
  });
});

describe('Ghost rollup round eight', () => {
  it.each(['corrupt', 'timeout'])('CR8-1 serves the requested rollup when older flag history is %s', async failure => {
    const { bucket, available } = fakeR2(), ds = schedule();
    for (const n of [5, 6, 8]) {
      const value = day(n, 'boardNoGps');
      available.set(rollupKey(value.date), encode(value));
    }
    const badKey = rollupKey('2026-12-07');
    const now = east('09:00:00', '2026-12-09');
    const read = (days: number) => readOwnerRoutes(bucket, ds, { route: '166', days }, now);
    if (failure === 'corrupt') available.set(badKey, encode({ invalid: true }));
    else {
      const get = bucket.get.getMockImplementation()!;
      bucket.get.mockImplementation(key => key === badKey ? new Promise(() => {}) : get(key));
    }
    vi.useFakeTimers();
    try {
      const optional = read(1), required = read(2);
      await vi.advanceTimersByTimeAsync(4_000);
      const response = await optional;
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ days: [{ date: '2026-12-08', status: 'available' }],
        oftenMissingHistoryIncomplete: true, oftenMissing: [] });
      expect((await required).status).toBe(503);
    } finally { vi.useRealTimers(); }
  });

  it.each([1, 2])('CR8-2 discards old board health after %i failed startup state writes with collection off', async failures => {
    const ds = schedule(), { storage } = sqlite(), { bucket } = fakeR2();
    await storage.put('state-v1', { transportVersion: 2, authAt: AT, pollAt: 0,
      ghostBoardHealth: { since: AT - 3 * MINUTE, samplingSince: AT - 3 * MINUTE, failures: [], rawCollector: true } });
    let now = AT;
    const fetch = vi.fn(async () => { throw new Error('unexpected synthetic upstream call'); });
    const Feed = createFeedClass(ds, fetch, () => now);
    const start = (HISTORY_COLLECTION: string) => new Feed({ storage, blockConcurrencyWhile: fn => fn() }, {
      NJT_API_USERNAME: '', NJT_API_PASSWORD: '', HISTORY_COLLECTION, HISTORY_ARCHIVE: bucket,
      OWNER_HISTORY_SECRET: SECRET, TRANSIT_TROUBLE: 'on', RAW_ARCHIVE: 'enabled', BUSDV_RAW: 'enabled',
      FEED: { idFromName: () => 'synthetic', get: () => { throw new Error('unexpected synthetic routing'); } },
    });
    const get = async (feed: ReturnType<typeof start>) => (await feed.fetch(new Request('https://worker.invalid/v1/owner/routes?route=166&days=1',
      { headers: { authorization: `Bearer ${SECRET}` } }))).json();
    const put = storage.put.bind(storage);
    let attempts = 0;
    const failingPut = vi.spyOn(storage, 'put').mockImplementation(async (key, value) => {
      if (key === 'state-v1' && ++attempts <= failures) throw new Error('synthetic startup write failure');
      await put(key, value);
    });
    const alarm = vi.spyOn(storage, 'setAlarm');
    await start('off').alarm();
    expect(alarm).not.toHaveBeenCalled();
    if (failures === 1) expect(await storage.get('state-v1')).not.toHaveProperty('ghostBoardHealth');
    failingPut.mockRestore();
    now += 3 * MINUTE;
    expect(await get(start('enabled'))).toMatchObject({ boardIndexFailureTrackedSince: now });
    const since = now;
    now += MINUTE;
    expect(await get(start('enabled'))).toMatchObject({ boardIndexFailureTrackedSince: since });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('CR8-3 finds an overnight receipt that names the service date after an unrelated receipt at rollover', async () => {
    const old = schedule(24 * 3600 + 10 * 60), installed = schedule();
    installed.meta.feedVersion = 'synthetic-overnight-rollover';
    installed.meta.builtAt = new Date(nextMorning - MINUTE).toISOString();
    const h = replayHarness(installed), seal = journalContext(old, h);
    const named = east('00:10:00', '2026-12-02');
    for (let at = east('00:00:00', '2026-12-02'); at < named; at += 30_000) {
      h.seal(at, batch(installed, at, [point(at, '20261202')]));
    }
    seal(named, batch(old, named, [], [], { census: [{ ...point(named), ...fix(named, 0.6) }] }));

    const worker = h.start();
    await worker.step(nextMorning, 5_000);
    const { a, b, steps, job } = h.control();
    expect(job.ghostFeedVersion).toBe(old.meta.feedVersion);
    expect(h.bucket.list.mock.calls.length).toBeLessThanOrEqual(a);
    expect(h.bucket.get.mock.calls.length).toBeLessThanOrEqual(b);
    expect(steps).toBe(0); // Private probing and roster checkpointing spend no public step.
    for (let i = 1; i <= 35; i++) await worker.step(nextMorning + i * MINUTE, 5_000);
    expect(await h.latest()).toBe(rollupDate);
    const raw = h.available.get(rollupKey(rollupDate));
    expect(raw, JSON.stringify(h.control())).toBeDefined();
    const rollup = JSON.parse(new TextDecoder().decode(raw)) as GhostRollup;
    expect(rollup.trips).toEqual([
      expect.objectContaining({ key: expect.arrayContaining(['24:10']), scheduledAt: named, bucket: 'moved' }),
      expect.objectContaining({ key: expect.arrayContaining(['24:10']), scheduledAt: named, bucket: 'neither' }),
    ]);
  });

  it('waits for the read allowance when it runs out before the overnight search, and never calls it a size limit', async () => {
    const old = schedule(24 * 3600 + 10 * 60), installed = schedule();
    installed.meta.feedVersion = 'synthetic-overnight-allowance';
    installed.meta.builtAt = new Date(nextMorning - MINUTE).toISOString();
    const h = replayHarness(installed), seal = journalContext(old, h);
    const named = east('00:10:00', '2026-12-02');
    // An unrelated receipt comes first, so the day's own schedule needs the overnight search.
    const other = east('00:00:00', '2026-12-02');
    h.seal(other, batch(installed, other, [point(other, '20261202')]));
    seal(named, batch(old, named, [], [], { census: [{ ...point(named), ...fix(named, 0.6) }] }));
    const stops: string[] = [];
    const worker = new TransitTrouble(h.storage, h.journal, h.bucket,
      { ds: installed, board: h.board, archive: h.archive, bucket: h.bucket }, reason => stops.push(reason));
    // The first try only meets a slow read, so the day waits with its search still to do.
    const slow = vi.spyOn(TroubleArchive.prototype, 'firstContext').mockRejectedValueOnce(new ArchiveFailure('step-limit', 'io-timeout'));
    try { await worker.step(nextMorning, 5_000); } finally { slow.mockRestore(); }
    stops.length = 0;
    // Every step starts with room for one public page or the first three dates, but not for the overnight search after them.
    const almostSpent = h.db.prepare("UPDATE dale_trouble_control SET body=json_set(body,'$.b',?)");
    for (let i = 5; i < 15 && !stops.length; i++) {
      almostSpent.run(TROUBLE_LIMITS.b - 12 - (2 * BATCHES_PER_STEP + 2));
      await worker.step(nextMorning + i * MINUTE, 5_000);
    }
    expect(stops).toEqual(['r2-budget']);
    expect(h.control().job?.ghostSkip).toBeUndefined();
    expect(h.control().ghostPending).toMatchObject({ date });
    // The allowance is back the next UTC day, and the day is counted.
    for (let i = 0; i <= 40; i++) await worker.step(nextMorning + 24 * 60 * MINUTE + i * MINUTE, 5_000);
    expect(h.available.get(rollupKey(rollupDate)), JSON.stringify(h.control())).toBeDefined();
  });
});

it('CR9-1 marks known skipped days inside a last-seven-runs window as incomplete', async () => {
  const { bucket, available } = fakeR2(), runs: GhostRuns = {};
  for (const n of [1, 2, 3, 4, 8]) {
    const value = day(n, n <= 3 ? 'boardNoGps' : 'moved', 'moved');
    appendGhostRuns(runs, value);
    available.set(rollupKey(value.date), encode(value));
  }
  const skipped = ['2026-12-05', '2026-12-06', '2026-12-07'];
  const read = async (through: string, today: string) => {
    const response = await readOwnerRoutes(bucket, schedule(), { route: '166', days: 1 },
      east('09:00:00', today), undefined, { runs, through, rule: GHOST_MISS_RULE, ruleSince: '2025-01-01', ruleThrough: through }, skipped);
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await read('2026-12-08', '2026-12-09')).toMatchObject({ days: [{ date: '2026-12-08', status: 'available' }],
    oftenMissingHistoryIncomplete: true, oftenMissing: [{ datesMissed: ['2026-12-03', '2026-12-02', '2026-12-01'] }] });

  // Seven newer runs make the skipped days irrelevant to these keys. They cannot rule out an unseen key.
  for (let n = 9; n <= 14; n++) {
    const value = day(n, 'moved', 'moved');
    appendGhostRuns(runs, value);
    available.set(rollupKey(value.date), encode(value));
  }
  expect(await read('2026-12-14', '2026-12-15')).toMatchObject({ days: [{ date: '2026-12-14', status: 'available' }],
    oftenMissingHistoryIncomplete: true, oftenMissing: [] });
});

it('CR10-1 releases an oversized unwritten rollup and publishes the next private day', async () => {
  const h = replayHarness();
  let now = nextMorning;
  for (let step = 0; step < 8; step++) {
    await h.start().step(now, 5000);
    now += MINUTE;
    if (h.control().job?.finished) break;
  }
  const control = h.control();
  expect(control.job?.finished).toBe(true);
  const work = JSON.parse(String(h.db.prepare("SELECT body FROM dale_trouble_scratch WHERE kind='work' AND part=0").get()?.body));
  const template = planned()[instance]!;
  const trips = Object.fromEntries(Array.from({ length: 1800 }, (_, i) => {
    const key: typeof template.key = ['166', 0, 's'.repeat(240) + i, 'e'.repeat(240), '08:10', 'weekday'];
    return [`synthetic-${i}@${date}`, { ...template, key }];
  }));
  expect(encode(makeGhostRollup(rollupDate, trips, 'missing', 'complete')).byteLength).toBeGreaterThan(GHOST_ROLLUP_MAX_BYTES);
  work.ghost = trips;
  const parts = JSON.stringify(work).match(/.{1,250000}/g)!;
  const putPart = h.db.prepare('INSERT OR REPLACE INTO dale_trouble_scratch(method,kind,part,body) VALUES(?,?,?,?)');
  parts.forEach((part, index) => putPart.run(METHOD_VERSION, 'work', index, part));
  h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify({ ...control, workRows: parts.length }), METHOD_VERSION);

  await h.start().step(now, 5000);
  expect(await h.latest()).toBe(rollupDate);
  expect(h.bucket.put).not.toHaveBeenCalled();
  expect(h.control().ghostPending).toBeUndefined();
  expect(h.control().ghostSkippedDays).toContainEqual({ date: rollupDate, reason: 'storage-limit', at: expect.any(Number) });
  expect(h.db.prepare("SELECT body FROM dale_trouble_scratch WHERE kind='ghost-pending'").all()).toEqual([]);

  const following = east('00:15:00', '2026-12-03');
  for (let step = 0; step < 8; step++) await h.start().step(following + step * MINUTE, 5000);
  expect(await h.latest()).toBe('2026-12-02');
  expect(h.bucket.put.mock.calls.map(([key]) => key)).toEqual([rollupKey('2026-12-02')]);
});

it('CR10-2 reports skipped Mondays that could hide a whole group', async () => {
  const { bucket, available } = fakeR2(), runs: GhostRuns = {};
  const skipped = ['2026-11-23', '2026-11-30', '2026-12-07'];
  const checkpoint = { runs, through: undefined as string | undefined, rule: GHOST_MISS_RULE, ruleSince: '2025-01-01', ruleThrough: undefined as string | undefined };
  const read = async () => (await readOwnerRoutes(bucket, schedule(), { route: '166', days: 1 },
    east('09:00:00', '2026-12-08'), undefined, checkpoint, skipped)).json();
  expect(await read()).toMatchObject({ days: [{ date: skipped[2], status: 'missing' }],
    oftenMissingHistoryIncomplete: true, oftenMissing: [] });
  for (const date of skipped.slice(1)) available.set(rollupKey(date), encode(makeGhostRollup(date, {}, 'complete', 'complete', 2)));
  expect(await read()).toMatchObject({ oftenMissingHistoryIncomplete: true });
  // The prior Mondays lie outside the one-day read. Their stored runs prove their rosters were applied.
  checkpoint.through = checkpoint.ruleThrough = '2026-12-06';
  for (const date of skipped.slice(0, 2)) appendGhostRuns(runs, { ...day(1, 'moved'), date });
  expect(await read()).toMatchObject({ days: [{ date: skipped[2], status: 'available' }],
    oftenMissingHistoryIncomplete: false, oftenMissing: [] });
  // Counted late, after a newer day was already added: its count shows, but the run history never saw it.
  checkpoint.through = checkpoint.ruleThrough = '2026-12-07';
  expect(await read()).toMatchObject({ days: [{ date: skipped[2], status: 'available' }], oftenMissingHistoryIncomplete: true });
});

it('CR11-1 expires a skipped day only after the 400-day retirement horizon', async () => {
  const { bucket, available } = fakeR2(), skipped = ['2026-12-01'];
  // Both read windows hold valid rollups with no trips, so only the old skipped day is in question.
  for (let n = 1; n <= 15; n++) {
    const date = isoDate(addDays('20280107', -n));
    available.set(rollupKey(date), encode(makeGhostRollup(date, {}, 'complete', 'complete', 2)));
  }
  const read = async (today: string) => {
    const completed = isoDate(addDays(today.replaceAll('-', ''), -1));
    const response = await readOwnerRoutes(bucket, schedule(), { route: '166', days: 1 }, east('00:05:00', today),
      undefined, { runs: {}, through: completed, rule: GHOST_MISS_RULE, ruleSince: '2025-01-01', ruleThrough: completed }, skipped);
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await read('2028-01-06')).toMatchObject({ days: [{ date: '2028-01-05' }], oftenMissingHistoryIncomplete: true });
  expect(await read('2028-01-07')).toMatchObject({ days: [{ date: '2028-01-06' }], oftenMissingHistoryIncomplete: false });
});

it.each([256, 257])('CR16-4 archives a valid schedule with a %i-character stop ID', async length => {
  const archived = schedule(), h = replayHarness();
  archived.meta.feedVersion = 'synthetic-long-stop';
  const longer = 's'.repeat(length);
  archived.stops[0]!.id = longer;
  for (const pattern of archived.patterns) pattern.stopIds = pattern.stopIds.map(id => id === STOP ? longer : id);
  journalContext(parseDataset(archived), h)(AT, batch(archived, AT));

  for (let step = 0; step < 8; step++) await h.start().step(nextMorning + step * MINUTE, 5000);
  expect(await h.latest()).toBe(rollupDate);
  const bytes = h.available.get(rollupKey(rollupDate));
  expect(bytes, JSON.stringify(h.control().ghostSkippedDays)).toBeDefined();
  expect(bytes!.byteLength).toBeLessThan(GHOST_ROLLUP_MAX_BYTES);
  expect(readGhostRuns(h.storage)?.through).toBe(rollupDate);
  const rollup = parseGhostRollup(JSON.parse(new TextDecoder().decode(bytes)), rollupDate, 2)!;
  const trip = rollup.trips.find(trip => trip.key[1] === 0)!;
  expect(trip.key[2]).toBe(longer);
  trip.key[2] = ' \t ';
  expect(parseGhostRollup(rollup, rollupDate, 2)).toBeUndefined();
});

it.each([['23:45:00', 'missing', 'neither'], ['23:57:00', 'partial', 'moved']] as const)(
  'CR11-3 a %s exact fix for a 00:05 trip gives %s GPS coverage', async (time, gpsCoverage, bucket) => {
    const h = replayHarness(schedule(5 * 60)), at = east(time, '2026-11-30');
    h.seal(at, batch(h.ds, at, [], [], { census: [{ ...point(at), ...fix(at, 0.6) }] }));
    for (let step = 0; step < 8; step++) await h.start().step(nextMorning + step * MINUTE, 5000);
    expect((await readTrouble(h.storage).json()).latestDay.coverage.status).toBe('missing');
    const raw = h.available.get(rollupKey(rollupDate));
    expect(raw).toBeDefined();
    expect(JSON.parse(new TextDecoder().decode(raw))).toMatchObject({ gpsCoverage, trips: [{ bucket }, { bucket: 'neither' }] });
  });

it('CR10-4 resets board coverage even when the disabling journal write rejects', async () => {
  const ds = schedule(), { storage } = sqlite(), { bucket } = fakeR2();
  let now = AT;
  const fetch = vi.fn(async () => { throw new Error('unexpected synthetic upstream call'); });
  const Feed = createFeedClass(ds, fetch, () => now);
  const start = (HISTORY_COLLECTION: string) => new Feed({ storage, blockConcurrencyWhile: fn => fn() }, {
    NJT_API_USERNAME: '', NJT_API_PASSWORD: '', HISTORY_COLLECTION, HISTORY_ARCHIVE: bucket,
    OWNER_HISTORY_SECRET: SECRET, TRANSIT_TROUBLE: 'on', RAW_ARCHIVE: 'enabled', BUSDV_RAW: 'enabled',
    FEED: { idFromName: () => 'synthetic', get: () => { throw new Error('unexpected synthetic routing'); } },
  });
  const get = async (feed: ReturnType<typeof start>) => (await feed.fetch(new Request('https://worker.invalid/v1/owner/routes?route=166&days=1',
    { headers: { authorization: `Bearer ${SECRET}` } }))).json();
  expect(await get(start('enabled'))).toMatchObject({ boardIndexFailureTrackedSince: AT });
  const exec = storage.sql.exec;
  let rejected = false;
  const fault = vi.spyOn(storage.sql, 'exec').mockImplementation((query, ...args) => {
    if (query.startsWith('INSERT INTO dale_history_meta') && JSON.parse(String(args[0])).enabled === false) {
      rejected = true;
      throw new Error('synthetic disabling SQL write failure');
    }
    return exec(query, ...args);
  });
  now += MINUTE;
  await start('off').alarm();
  fault.mockRestore();
  expect(rejected).toBe(true);
  now += MINUTE;
  const since = now;
  expect(await get(start('enabled'))).toMatchObject({ boardIndexFailureTrackedSince: since });
  now += MINUTE;
  expect(await get(start('enabled'))).toMatchObject({ boardIndexFailureTrackedSince: since });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['added outside range', 'inactive inside range'])('CR10-5 accepts archived schedule context when %s', async kind => {
  const archived = schedule(), installed = schedule();
  installed.meta.feedVersion = 'synthetic-installed';
  installed.meta.builtAt = new Date(nextMorning).toISOString();
  const calendar = archived.calendars.calendar!;
  calendar.days = [false, false, false, false, false, false, false];
  if (kind === 'added outside range') { calendar.end = '20261130'; calendar.added = [date]; }
  const h = replayHarness(installed);
  journalContext(archived, h)(AT, batch(archived, AT));
  for (let step = 0; step < 8; step++) await h.start().step(nextMorning + step * MINUTE, 5000);
  expect(await h.latest()).toBe(rollupDate);
  const raw = h.available.get(rollupKey(rollupDate));
  expect(raw).toBeDefined();
  const rollup = JSON.parse(new TextDecoder().decode(raw)) as GhostRollup;
  expect(rollup.trips.map(trip => trip.scheduledAt)).toEqual(kind === 'added outside range' ? [AT, AT] : []);
});

describe('Deferred ghost rollups', () => {
  async function finishReplay(h: ReturnType<typeof replayHarness>, now: number, steps = 8) {
    for (let i = 0; i < steps; i++) await h.start().step(now + i * MINUTE, 5000);
  }

  function readRollup(h: ReturnType<typeof replayHarness>) {
    const raw = h.available.get(rollupKey(rollupDate));
    expect(raw, JSON.stringify(h.control())).toBeDefined();
    return JSON.parse(new TextDecoder().decode(raw)) as GhostRollup;
  }

  it.each([true, false])('CR11-4 uses an already-flushed public-phase board fix (row at seed %s)', async atSeed => {
    const ds = schedule(24 * 3600 + 5 * 60);
    ds.trips[1] = service(24 * 3600 + 30 * 60, 'synthetic-return', 'opposite');
    const h = replayHarness(ds), departure = east('00:05:00', '2026-12-02');
    const at = east('23:58:00'), flushAt = east('00:01:00', '2026-12-02');
    const census = [{ ...fix(at, 0.6, VEHICLE, null), qualification: 'unmatched' }];
    h.seal(at, batch(ds, at, [], [], { census }));
    h.seal(at + MINUTE, batch(ds, at + MINUTE, [], [], { census }));
    h.seal(flushAt, batch(ds, flushAt));
    const seenAt = departure - MINUTE;
    const addBoard = () => h.board.save([{ ...aBoard, scheduledAt: departure, seenAt }], seenAt);
    if (atSeed) addBoard();

    await finishReplay(h, nextMorning, 6);
    expect(await h.latest()).toBe(rollupDate);
    expect(h.control().ghostPending?.replay.start).toBeGreaterThan(flushAt);
    expect(h.available.has(rollupKey(rollupDate))).toBe(false);
    if (!atSeed) addBoard();

    const ready = east('01:04:00', '2026-12-02');
    await finishReplay(h, ready, 1);
    const rows = h.db.prepare("SELECT body FROM dale_trouble_scratch WHERE kind='ghost-pending' ORDER BY part").all();
    const pending = JSON.parse(rows.map(row => String(row.body)).join(''));
    expect(pending.deferredBoardFixes).toEqual([[expect.objectContaining({ vehicleId: VEHICLE, observedAt: at }), at]]);

    await finishReplay(h, ready + MINUTE);
    expect(readRollup(h)).toMatchObject({ boardCoverage: 'complete', trips: [{ bucket: 'moved' }, { bucket: 'neither' }] });
    expect(Object.values(readGhostRuns(h.storage)!.runs).find(run => run.key[1] === 0)?.runs).toEqual([[rollupDate, false]]);
    expect(h.bucket.put.mock.calls.map(([key]) => key)).toEqual([rollupKey(rollupDate)]);
  });

  it.each([1, 2, 33])('CR10-3 keeps a board-only fix when its first board row arrives on poll %i', async polls => {
    const h = replayHarness(schedule(24 * 3600 + 30 * 60));
    const departure = east('00:30:00', '2026-12-02');
    await finishReplay(h, nextMorning, 6);
    expect(h.control().ghostPending).toMatchObject({ date, replay: expect.any(Object) });
    const last = departure + (polls - 1) * 10_000 + (polls > 1 ? LIVE_MAX_AGE_MS : 0);
    for (let i = 0; i < polls; i++) {
      const at = i === polls - 1 ? last : departure + i * 10_000;
      const census = i === 0 ? [{ ...fix(at, 0.6, VEHICLE, null), qualification: 'unmatched' }] : [];
      h.seal(at, batch(h.ds, at, [], [], { census }));
    }
    let recovered = false;
    const get = h.bucket.get.getMockImplementation()!;
    h.bucket.get.mockImplementation(key => {
      if (!recovered && key.includes(`/batches/${last}-`)) {
        const seenAt = departure - MINUTE;
        h.board.save([{ ...aBoard, scheduledAt: departure, seenAt }], seenAt);
        recovered = true;
      }
      return get(key);
    });
    const now = east('01:04:00', '2026-12-02');
    if (polls === 33) {
      await finishReplay(h, now, 1);
      expect(h.control().ghostPending.replay.after).toBeDefined();
      expect(recovered).toBe(false);
    }
    await finishReplay(h, now + MINUTE);
    expect(recovered).toBe(true);
    expect(readRollup(h)).toMatchObject({ boardCoverage: 'complete', trips: [{ bucket: 'moved' }, { bucket: 'neither' }] });
    expect(Object.values(readGhostRuns(h.storage)!.runs).find(run => run.key[1] === 0)?.runs).toEqual([[rollupDate, false]]);
    expect(h.bucket.put.mock.calls.map(([key]) => key)).toEqual([rollupKey(rollupDate)]);
  });

  it.each([false, true])('joins an overnight board sighting collected after the seed step (GPS %s)', async withGps => {
    const h = replayHarness(schedule(24 * 3600 + 30 * 60));
    const departure = east('00:30:00', '2026-12-02'), seen = departure - 5 * MINUTE;
    await finishReplay(h, nextMorning, 6);
    expect(await h.latest()).toBe(rollupDate);
    expect(h.control().ghostPending).toMatchObject({ date, replay: expect.any(Object) });
    expect(h.available.has(rollupKey(rollupDate))).toBe(false);
    h.board.save([{ ...aBoard, scheduledAt: departure, seenAt: seen }], seen);
    if (withGps) h.seal(departure, batch(h.ds, departure, [], [], {
      census: [{ ...fix(departure, 0.6, VEHICLE, null), qualification: 'unmatched' }],
    }));

    await finishReplay(h, east('01:03:00', '2026-12-02'));
    expect(readRollup(h)).toMatchObject({ boardCoverage: 'complete', trips: [
      expect.objectContaining({ bucket: withGps ? 'moved' : 'boardNoGps' }), expect.objectContaining({ bucket: 'neither' }),
    ] });
  });

  it.each([
    ['Neon k P2 keeps complete overnight GPS coverage after a late board row', 'complete', 'moved', false],
    ['Neon k P2 marks a failed board refresh partial', 'partial', 'moved', true],
    ['CR15 HBG marks an in-window legacy GPS poll partial without changing public coverage', 'partial', 'boardNoGps', false],
    ['one missed daytime poll leaves the day complete but its ghost count partial', 'partial', 'moved', false, 1],
  ] as const)('%s', async (_label, gpsCoverage, bucket, failed, gaps: number = 0) => {
    const departure = east('00:45:00', '2026-12-02'), fixAt = departure - 5 * MINUTE;
    const receiptEnd = dayWindow(date).end + LIVE_MAX_AGE_MS;
    const ds = schedule(24 * 3600 + 45 * 60);
    ds.trips[1] = service(8 * 3600, 'synthetic-return', 'opposite');
    const h = replayHarness(ds);
    h.seal(AT, batch(ds, AT));
    await h.start().step(nextMorning, 5000);
    const seeded = h.control().job;
    expect(seeded).toMatchObject({ boardCoverage: 'complete', ghostReplayFrom: receiptEnd + 1 });

    let now = nextMorning + MINUTE;
    while (now < nextMorning + 8 * MINUTE && !h.control().job?.finished) {
      await h.start().step(now, 5000);
      now += MINUTE;
    }
    expect(h.control().job?.finished).toBe(true);
    // Use a complete daytime checkpoint, so only the overnight replay can lower GPS coverage.
    const saved = h.db.prepare("SELECT body FROM dale_trouble_scratch WHERE kind='work' AND part=0").get()!;
    const work = JSON.parse(String(saved.body));
    Object.assign(work, { gaps, holes: 0, missedMs: gaps * 30_000, through: receiptEnd, lastGood: receiptEnd });
    h.db.prepare("UPDATE dale_trouble_scratch SET body=? WHERE kind='work' AND part=0").run(JSON.stringify(work));
    await h.start().step(now, 5000);
    expect((await readTrouble(h.storage).json()).latestDay.coverage.status).toBe('complete');
    expect(h.control().ghostPending).toMatchObject({ boardEvidence: seeded.boardEvidence, replay: { start: receiptEnd + 1 } });

    for (let at = receiptEnd + 30_000; at <= seeded.ghostEnd; at += 30_000) {
      const legacy = at === fixAt && bucket === 'boardNoGps';
      const census = at === fixAt ? [legacy
        ? { vehicleId: VEHICLE, observedAt: at, qualification: 'unmatched' }
        : { ...fix(at, 0.6, VEHICLE, null), qualification: 'unmatched' }] : [];
      const poll = batch(ds, at, [], [], { census });
      if (legacy) delete poll.quality.ghostFixesOmitted;
      h.seal(at, poll);
    }
    h.board.save([{ ...aBoard, scheduledAt: departure, seenAt: departure }], departure);
    if (failed) vi.spyOn(h.board, 'sightings').mockImplementationOnce(() => { throw new Error('synthetic board read failure'); });

    await finishReplay(h, seeded.ghostReadyAt + MINUTE);
    expect(readRollup(h)).toMatchObject({
      boardCoverage: 'complete', gpsCoverage,
      trips: expect.arrayContaining([expect.objectContaining({ scheduledAt: departure, bucket })]),
    });
  });

  it.each([['complete', {}], ['partial', { gaps: 1, missedMs: 30_000 }], ['partial', { archiveGaps: 1, missedMs: 30_000 }]] as const)(
    'gives a day with no overnight trips %s ghost coverage after %j', async (gpsCoverage, missed) => {
      const receiptEnd = dayWindow(date).end + LIVE_MAX_AGE_MS, h = replayHarness(schedule());
      h.seal(AT, batch(h.ds, AT));
      let now = nextMorning;
      do { await h.start().step(now, 5000); now += MINUTE; } while (now < nextMorning + 9 * MINUTE && !h.control().job?.finished);
      const work = JSON.parse(String(h.db.prepare("SELECT body FROM dale_trouble_scratch WHERE kind='work' AND part=0").get()!.body));
      Object.assign(work, { gaps: 0, archiveGaps: 0, holes: 0, missedMs: 0, through: receiptEnd, lastGood: receiptEnd, ghostHasGap: false, ...missed });
      h.db.prepare("UPDATE dale_trouble_scratch SET body=? WHERE kind='work' AND part=0").run(JSON.stringify(work));
      await finishReplay(h, now);
      expect((await readTrouble(h.storage).json()).latestDay.coverage.status).toBe('complete');
      expect(readRollup(h)).toMatchObject({ gpsCoverage });
    });

  it.each(['board-only', 'recovered during replay', 'exact'] as const)('joins a late next-date boarding with overlapping %s GPS', async evidence => {
    const ds = schedule(24 * 3600 + 30 * 60);
    ds.trips[1] = service(40 * 60, 'synthetic-return', 'opposite');
    const h = replayHarness(ds), departure = east('00:30:00', '2026-12-02');
    await finishReplay(h, nextMorning, 6);
    const next = departure + 10 * MINUTE, seenAt = next - MINUTE;
    const neighbor = { ...aBoard, stop: 'PABT', direction: 1 as const, scheduledAt: next, seenAt };
    h.board.save([{ ...aBoard, scheduledAt: departure, seenAt: departure - MINUTE }], seenAt);
    if (evidence === 'recovered during replay') {
      const get = h.bucket.get.getMockImplementation()!;
      h.bucket.get.mockImplementation(key => {
        if (key.includes(`/batches/${next}-`)) h.board.save([neighbor], seenAt);
        return get(key);
      });
    } else h.board.save([neighbor], seenAt);
    const exact = evidence === 'exact';
    const census = exact ? { ...point(next), ...fix(next, 0.6) }
      : { ...fix(next, 0.6, VEHICLE, null), qualification: 'unmatched' };
    h.seal(next, batch(ds, next, [], [], { census: [census] }));

    await finishReplay(h, east('01:03:00', '2026-12-02'), 1);
    expect(h.available.has(rollupKey(rollupDate))).toBe(false);
    await finishReplay(h, east('01:13:00', '2026-12-02'));
    expect(readRollup(h)).toMatchObject({ boardCoverage: 'complete', trips: [
      expect.objectContaining({ bucket: exact ? 'moved' : 'boardNoGps' }), expect.objectContaining({ bucket: 'neither' }),
    ] });
  });

  it.each([
    ['different bus', alternateBus, null, 'moved'],
    ['same bus', VEHICLE, null, 'gpsNotMoved'],
    ['exact trip', VEHICLE, instance, 'moved'],
  ] as const)('CR9-2 reconciles deferred GPS fixes when the recovered board names a %s', async (_kind, returnBus, assignment, bucket) => {
    const ds = schedule(24 * 3600 + 30 * 60);
    ds.trips[1] = service(24 * 3600 + 40 * 60, 'synthetic-return', 'opposite');
    const h = replayHarness(ds), departure = east('00:30:00', '2026-12-02');
    await finishReplay(h, nextMorning, 6);
    expect(h.control().ghostPending).toMatchObject({ date, replay: expect.any(Object) });
    h.board.save([{ ...aBoard, scheduledAt: departure, seenAt: departure - MINUTE }], departure - MINUTE);
    const early = departure - 2 * MINUTE, later = departure + MINUTE;
    for (const [at, km, tripInstance] of [[early, 0.1, null], [later, 0.6, assignment]] as const) {
      const census = tripInstance ? { ...point(at), ...fix(at, km) }
        : { ...fix(at, km, VEHICLE, null), qualification: 'unmatched' };
      h.seal(at, batch(ds, at, [], [], { census: [census] }));
    }
    const get = h.bucket.get.getMockImplementation()!;
    h.bucket.get.mockImplementation(key => {
      if (key.includes(`/batches/${later}-`)) h.board.save([{ ...aBoard, stop: 'PABT', bus: returnBus,
        scheduledAt: departure + 10 * MINUTE, seenAt: later }], later);
      return get(key);
    });

    await finishReplay(h, east('01:15:00', '2026-12-02'));
    expect(await h.latest()).toBe(rollupDate);
    expect(readRollup(h)).toMatchObject({ boardCoverage: 'complete', trips: [{ bucket }, { bucket: 'boardNoGps' }] });
  });

  it.each([[false, 'complete'], [true, 'partial']] as const)('a day finished while some saves had not reached the archive (%s) is %s', async (backlog, status) => {
    const h = replayHarness(schedule(5 * 60));
    h.seal(AT, batch(h.ds, AT));
    let now = nextMorning;
    do { await h.start().step(now, 5000); now += MINUTE; } while (now < nextMorning + 8 * MINUTE && !h.control().job?.finished);
    const control = h.control(), end = dayWindow(date).end + LIVE_MAX_AGE_MS;
    expect(control.job?.finished).toBe(true);
    control.job.backlog = backlog;
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(control), METHOD_VERSION);
    const row = h.db.prepare("SELECT body FROM dale_trouble_scratch WHERE kind='work' AND part=0").get()!;
    h.db.prepare("UPDATE dale_trouble_scratch SET body=? WHERE kind='work' AND part=0").run(JSON.stringify({
      ...JSON.parse(String(row.body)), polls: 2800, usablePolls: 2800, gaps: 0, archiveGaps: 0, holes: 0, missedMs: 0, through: end, lastGood: end }));
    await h.start().step(now, 5000);
    expect((await readTrouble(h.storage).json()).latestDay.coverage).toMatchObject({ status, archiveGaps: Number(backlog) });
  });

  it.each(['missing', 'complete'] as const)('uses the trip roster to qualify %s GPS coverage after a deferred replay', async status => {
    const h = replayHarness(schedule(5 * 60));
    const early = east('23:57:00', '2026-11-30');
    if (status === 'missing') h.seal(early, batch(h.ds, early, [], [], { census: [{ ...point(early), ...fix(early, 0.6) }] }));
    await h.start().step(nextMorning, 5000);
    const control = h.control();
    // Model a checkpoint resuming from the start of the private replay after early input cleared its backlog.
    control.job.ghostReplayFrom = control.job.ghostStart;
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(control), METHOD_VERSION);
    let now = nextMorning + MINUTE;
    while (now < nextMorning + 8 * MINUTE && !h.control().job?.finished) {
      await h.start().step(now, 5000);
      now += MINUTE;
    }
    expect(h.control().job?.finished).toBe(true);
    if (status === 'complete') {
      // A synthetic complete public checkpoint avoids generating an entire day's polls. The private replay has no early receipt.
      const row = h.db.prepare("SELECT body FROM dale_trouble_scratch WHERE kind='work' AND part=0").get()!;
      const work = JSON.parse(String(row.body));
      work.usablePolls = 1;
      work.through = work.lastGood = dayWindow(date).end + LIVE_MAX_AGE_MS;
      Object.assign(work, { gaps: 0, holes: 0, missedMs: 0 });
      h.db.prepare("UPDATE dale_trouble_scratch SET body=? WHERE kind='work' AND part=0").run(JSON.stringify(work));
    }

    await finishReplay(h, now);
    expect((await readTrouble(h.storage).json()).latestDay.coverage.status).toBe(status);
    expect(readRollup(h)).toMatchObject({ gpsCoverage: 'partial', boardCoverage: 'complete', trips: [
      expect.objectContaining({ bucket: status === 'missing' ? 'moved' : 'neither' }), expect.objectContaining({ bucket: 'neither' }),
    ] });
  });
});

describe('Ghost rollup round twelve (CodeRabbit, #428)', () => {
  const readRollup = (h: ReturnType<typeof replayHarness>) =>
    JSON.parse(new TextDecoder().decode(h.available.get(rollupKey(rollupDate)))) as GhostRollup;
  const run = async (h: ReturnType<typeof replayHarness>, now = nextMorning, steps = 8) => {
    for (let i = 0; i < steps; i++) await h.start().step(now + i * MINUTE, 5000);
  };

  it('CR12-1 skips the private probe instead of spending the public page\'s last R2 credits', async () => {
    const h = replayHarness();
    h.seal(AT, batch(h.ds, AT));
    // Exactly the private probe's 12 Class A operations are left before Stats' own ledger limit.
    h.db.prepare('INSERT INTO dale_archive_days(day,class_a,class_b) VALUES(?,?,?)')
      .run(utcDate(nextMorning), TROUBLE_LEDGER_LIMITS.a - 12, 0);
    await run(h);
    expect(await h.latest()).toBe(rollupDate);
    expect(h.available.has(rollupKey(rollupDate))).toBe(false);
  });

  it('CR12-2 keeps a board-only fix only inside some trip window, not in the hours between trips', () => {
    const trips = planned(), ids = Object.keys(trips);
    trips[ids[0]!]!.scheduledAt = AT;
    trips[ids[1]!]!.scheduledAt = AT + 12 * 3600_000;
    const target: Parameters<typeof retainGhostBoardFixes>[1] = {};
    const keep = retainGhostBoardFixes(trips, target);
    const times = [AT - 10 * MINUTE, AT + 30 * MINUTE, AT + 31 * MINUTE, AT + 6 * 3600_000,
      AT + 12 * 3600_000 - 10 * MINUTE - 1_000, AT + 12 * 3600_000 - 10 * MINUTE, AT - 10 * MINUTE - 1_000];
    type Row = Parameters<typeof keep>[0];
    for (const at of times) keep({ ...fix(at, 0.6), tripInstanceId: undefined } as unknown as Row, at);
    expect((target.deferredBoardFixes ?? []).map(([row]) => row.observedAt))
      .toEqual([AT - 10 * MINUTE, AT + 30 * MINUTE, AT + 12 * 3600_000 - 10 * MINUTE]);
  });

  it.each([false, true])('CR12-3 redoes the board join before writing when board rows change (changed %s)', async changed => {
    const h = replayHarness();
    h.seal(AT, batch(h.ds, AT));
    h.board.save([aBoard], aBoard.seenAt);
    await h.start().step(nextMorning, 5000);
    expect(h.control().job).toMatchObject({ date, boardCoverage: 'complete' });
    // The row the earlier join used is gone from the current board evidence.
    if (changed) vi.spyOn(h.board, 'sightings').mockReturnValue([]);
    await run(h, nextMorning + MINUTE);
    expect(readRollup(h)).toMatchObject({
      boardCoverage: changed ? 'partial' : 'complete',
      trips: [expect.objectContaining({ bucket: changed ? 'neither' : 'boardNoGps' }), expect.objectContaining({ bucket: 'neither' })],
    });
  });
});

describe('Ghost rollup round thirteen (CodeRabbit, #428)', () => {
  it.each(['known trip', 'shared route only'] as const)('CR15 HBC keeps 165 board GPS with a %s', hint => {
    const ds = fixture('synthetic-shared-route', [service(8 * 3600 + 10 * 60)]);
    const shared = 'synthetic-shared-feed-route';
    ds.routes[0]!.feedRouteId = shared;
    ds.routes.push({ ...ds.routes[0]!, id: 'synthetic-variant', shortName: '165T' });
    Object.assign(ds.stops[0]!, { lat: 0, lon: 0 });
    const trips = ghostSchedule(ds, date), trip = trips[instance]!;
    matchGhostBoards(trips, [{ ...aBoard, route: '165' }]);
    expect(ghostBucket(trip)).toBe('boardNoGps');
    const window = dayWindow(date), work = newWork(), record = ghostFixRecorder(trips);
    const row = { ...fix(AT, 0.6, VEHICLE, null), routeId: shared,
      ...(hint === 'known trip' ? { tripId: TRIP } : {}), qualification: 'unmatched' };
    foldPoll(work, window, AT, batch(ds, AT, [], [], { census: [row] }), matchContext(ds),
      { record, troubleStart: window.start, earlyStart: window.start });
    flushGhostFixes(work, record);
    expect(ghostBucket(trip)).toBe('moved');
  });

  it('CR13-2 keeps departures within the same minute as separate recurring runs', () => {
    const at = 8 * 3600 + 10 * 60;
    const ds = fixture('synthetic-ghost', [service(at), service(at + 30, 'synthetic-half-minute')]);
    ds.routes[0]!.shortName = '166';
    const trips = ghostSchedule(ds, date);
    expect(trips[instance]!.key[4]).toBe('08:10');
    expect(trips[`synthetic-half-minute@${date}`]!.key[4]).toBe('08:10:30');
    const rollup = makeGhostRollup(rollupDate, trips, 'complete', 'complete');
    expect(parseGhostRollup(JSON.parse(JSON.stringify(rollup)), rollupDate)).toBeDefined();
    const recent: GhostRuns = {};
    appendGhostRuns(recent, rollup);
    expect(Object.keys(recent)).toHaveLength(2);
  });

  it('CR13-4 marks a pending day newer than the checkpoint as incomplete history', async () => {
    const { bucket, available } = fakeR2(), runs: GhostRuns = {};
    // Every read day up to 2026-12-06 is folded; 2026-12-07 is still waiting for its rollup.
    for (let n = 1; n <= 6; n++) {
      const value = day(n, 'moved');
      appendGhostRuns(runs, value);
      available.set(rollupKey(value.date), encode(value));
    }
    const read = async () => (await readOwnerRoutes(bucket, schedule(), { route: '166', days: 1 },
      east('09:00:00', '2026-12-08'), undefined, { runs, through: '2026-12-06', rule: GHOST_MISS_RULE, ruleSince: '2025-01-01', ruleThrough: '2026-12-06' }, [])).json();
    expect(await read()).toMatchObject({ days: [{ date: '2026-12-07', status: 'missing' }], oftenMissingHistoryIncomplete: true });
    // A valid archived day with no trips is complete history.
    available.set(rollupKey('2026-12-07'), encode(makeGhostRollup('2026-12-07', {}, 'complete', 'complete', 2)));
    expect(await read()).toMatchObject({ days: [{ date: '2026-12-07', status: 'available' }], oftenMissingHistoryIncomplete: false });
  });

  it('CR13-6 treats an unreadable receipt as an incomplete predicate scan, and a verified mismatch as absent', async () => {
    const r2 = fakeR2(), ds = schedule(), seal = journalContext(ds, r2);
    seal(AT, batch(ds, AT));
    const second = seal(AT + MINUTE, batch(ds, AT + MINUTE));
    const archive = new TroubleArchive(r2.bucket);
    const scan = () => archive.firstContext(AT - MINUTE, AT + 2 * MINUTE, performance.now() + 5000, () => false);
    expect(await scan()).toBeUndefined();
    // One receipt's compressed bytes are lost: it might have matched, so the scan is not proof of absence.
    r2.available.delete(second.manifest.slice(0, -'.manifest.json'.length));
    expect(await scan()).toBe('unavailable');
  });

  it('CR13-5 flags an unrecognized member of a mixed board response and keeps the other member rows', () => {
    const row = { public_route: '166', sched_dep_time: '12/01/2026 08:10:00 AM', vehicle_id: VEHICLE };
    for (const [body, gap] of [[[{ DVTrip: [row] }, { status: 'ok' }], true], [[{ DVTrip: [row] }, { DVTrip: [] }], false], [[], true]] as const) {
      const noteGap = vi.fn();
      const sightings = busDvBoardSightings([{ method: 'getBusDV', status: 'ok', receivedAt: AT, stop: STOP, text: JSON.stringify(body) }], noteGap);
      expect(sightings).toHaveLength(body.length ? 1 : 0);
      expect(noteGap.mock.calls.length > 0).toBe(gap);
    }
  });

  it('CR13-7 applies the board metadata cap after recovery frees pending receipts', async () => {
    const { storage } = sqlite(), { bucket } = fakeR2();
    const board = new GhostBoardStore(storage, () => true, health()), rawState = newRawArchiveState();
    const index = { save: vi.fn((rows: ReturnType<typeof busDvBoardSightings>, now: number) => board.save(rows, now) === 'saved'), failed: vi.fn() };
    const start = (state: typeof rawState) => new RawArchive(state, { reserveRaw: () => undefined }, bucket, async () => {}, index);
    // Each bundle carries about 40 KB of board rows, so two never fit the 64 KB checkpoint cap together.
    const big = (at: number) => {
      const base = bundle(at);
      const boardSightings = Array.from({ length: 300 }, (_, i) => ({ ...base.boardSightings[0]!, scheduledAt: AT + i * MINUTE }));
      return { ...base, boardSightings };
    };
    const put = bucket.put.getMockImplementation()!;
    bucket.put.mockImplementation(async (...args) => {
      if (args[0].endsWith('manifest.json')) throw new Error('synthetic manifest failure');
      await put(...args);
    });
    await start(rawState).capture([big(AT)], AT, []);
    expect(rawState.pending).toHaveLength(1);
    bucket.put.mockImplementation(put);
    const restarted = structuredClone(rawState), archive = start(restarted);
    index.failed.mockClear();
    await archive.capture([big(AT + MINUTE)], AT + MINUTE, []);
    // Recovery acknowledged the first receipt in this poll, so the second one's rows fit and are indexed.
    expect(index.failed).not.toHaveBeenCalled();
    expect(index.save.mock.calls.map(([rows]) => rows[0]!.seenAt)).toEqual([AT, AT + MINUTE]);
    expect(restarted.pending).toEqual([]);
  });

  it('CR13-1 keeps the public replay inside its own window when an archived after-midnight read fails', async () => {
    const ds = schedule(24 * 3600 + 20 * 60), h = replayHarness(ds);
    const late = east('00:31:00', '2026-12-02'), now = east('07:00:00', '2026-12-02');
    h.seal(AT, batch(ds, AT));
    h.db.prepare('INSERT INTO dale_history_batches(attempt,received_at,feed_version,bytes,body) VALUES(?,?,?,?,?)')
      .run(late, late, ds.meta.feedVersion, 2, '{}');
    h.seal(late, batch(ds, late, [], [], { census: [{ ...point(late), ...fix(late, 0.6) }] }));
    h.db.prepare("UPDATE dale_history_batches SET archive_receipt='fixture' WHERE attempt=?").run(late);
    // The schedule probe reads the late receipt once; every later read of it fails.
    const get = h.bucket.get.getMockImplementation()!;
    let lateReads = 0;
    h.bucket.get.mockImplementation(async key => {
      if (key.startsWith(`v1/${utcDate(late)}/batches/${late}-`) && key.endsWith('.json.gz') && lateReads++) throw new Error('R2 unavailable');
      return get(key);
    });
    for (let i = 0; i < 8; i++) await h.start().step(now + i * MINUTE, 5000);
    expect(await h.latest()).toBe(rollupDate);
    expect(h.control().ghostPending).toMatchObject({ date, replay: expect.any(Object) });
  });

  it('CR13-3 debits a rollup\'s bytes once when a put that created nothing is retried', async () => {
    const h = replayHarness();
    h.seal(AT, batch(h.ds, AT));
    const before = h.archive.status(nextMorning).reservedBytes;
    h.bucket.put.mockImplementationOnce(async () => { throw new Error('synthetic put failure'); });
    let now = nextMorning;
    for (let step = 0; step < 12 && !h.available.has(rollupKey(rollupDate)); step++, now += MINUTE) await h.start().step(now, 5000);
    expect(h.bucket.put).toHaveBeenCalledTimes(2);
    expect(h.archive.status(now).reservedBytes - before).toBe(h.available.get(rollupKey(rollupDate))!.byteLength);
  });

  it('CR13-9 rejoins again when the board changes during the second rollup digest', async () => {
    const h = replayHarness();
    h.seal(AT, batch(h.ds, AT));
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let rollupDigests = 0;
    const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
      const result = await digest(algorithm, data);
      if (ArrayBuffer.isView(data) && new TextDecoder().decode(data).includes(`"date":"${rollupDate}"`)) {
        rollupDigests++;
        if (rollupDigests === 1) h.board.revision++;
        if (rollupDigests === 2) h.board.save([aBoard], nextMorning);
      }
      return result;
    });
    let now = nextMorning;
    for (let step = 0; step < 12 && !h.available.has(rollupKey(rollupDate)); step++, now += MINUTE) await h.start().step(now, 5000);
    spy.mockRestore();
    expect(rollupDigests).toBeGreaterThanOrEqual(3);
    const rollup = JSON.parse(new TextDecoder().decode(h.available.get(rollupKey(rollupDate)))) as GhostRollup;
    expect(rollup.trips.find(trip => trip.key[1] === 0)?.bucket).toBe('boardNoGps');
  });

  it('CR13-8 keeps board-linked GPS that still belongs to the same trip after a rejoin', async () => {
    const h = replayHarness(), seen = AT + 5 * MINUTE;
    h.board.save([aBoard], AT);
    const boardOnly = { ...point(seen, date, 'unknown', VEHICLE), ...fix(seen, 0.6, VEHICLE, null), qualification: 'unmatched' };
    h.seal(seen, batch(h.ds, seen, [], [], { census: [boardOnly] }));
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let bumped = false;
    const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
      const result = await digest(algorithm, data);
      // A board revision during the digest forces the rejoin without changing who boarded.
      if (!bumped && ArrayBuffer.isView(data) && new TextDecoder().decode(data).includes(`"date":"${rollupDate}"`)) bumped = !!++h.board.revision;
      return result;
    });
    let now = nextMorning;
    for (let step = 0; step < 12 && !h.available.has(rollupKey(rollupDate)); step++, now += MINUTE) await h.start().step(now, 5000);
    spy.mockRestore();
    const rollup = JSON.parse(new TextDecoder().decode(h.available.get(rollupKey(rollupDate)))) as GhostRollup;
    expect(rollup.boardCoverage).toBe('partial');
    expect(rollup.trips.find(trip => trip.key[1] === 0)?.bucket).toBe('moved');
  });

  it.each([['outside', 'boardNoGps'], ['fake-route', 'moved'], [undefined, 'moved']] as const)(
    'CR13-11 keeps a board-only fix from route %s off another route\'s board run', (routeId, bucket) => {
      const window = dayWindow(date), ds = schedule(), work = newWork(), context = matchContext(ds), trips = planned();
      matchGhostBoards(trips, [aBoard]);
      const ghost = { record: ghostFixRecorder(trips), earlyStart: window.start, troubleStart: window.start };
      const row: Record<string, unknown> = { ...point(AT, date, 'unknown', VEHICLE), ...fix(AT, 0.6, VEHICLE, null), qualification: 'unmatched', routeId };
      work.through = AT - 30_000;
      foldPoll(work, window, AT, readBatch({ ...batch(ds, AT, [], [], { census: [row] }), v: 1 }, AT), context, ghost);
      flushGhostFixes(work, ghost.record);
      expect(ghostBucket(trips[instance]!)).toBe(bucket);
    });

  it.each([true, false])('CR13-12 drops an earlier fix when a capped batch keeps only its conflict count (markers kept %s)', markers => {
    const ds = schedule(), trips = ghostSchedule(ds, date), { db, storage } = sqlite();
    const journal = new HistoryJournal(storage, ds, ds.meta.feedVersion);
    journal.setEnabled(true, AT);
    const small = [point(AT)] as NonNullable<NormalizedFeed['presence']>;
    // Enough matched census rows that even the bare capped batch cannot hold them.
    const huge = Array.from({ length: 6000 }, (_, i) => point(AT, date, TRIP, `BUS${i}`)) as NonNullable<NormalizedFeed['presence']>;
    for (const [at, km, presence] of [[AT, 0.6, small], [AT + 30_000, 0, huge]] as const) {
      journal.complete(journal.beginAttempt(at)!, { feed: { state: 'ok', timestamp: at }, updates: [], presence,
        observations: [{ ...fix(AT, km), tripInstanceId: instance }] }, at);
    }
    const rows = db.prepare('SELECT attempt, body FROM dale_history_batches ORDER BY attempt').all();
    const capped = JSON.parse(String(rows[1]!.body));
    expect(capped).toMatchObject({ quality: { conflicts: 1, censusAvailable: false }, omissionReason: 'payload-limit' });
    expect(readBatch(capped, AT + 30_000)?.quality.ghostFixesOmitted).toBe(false);
    expect(capped.ghostConflicts).toEqual([[VEHICLE, AT]]);
    if (!markers) delete capped.ghostConflicts;
    const work = newWork(), window = dayWindow(date), record = ghostFixRecorder(trips), context = matchContext(ds);
    for (const [i, body] of [JSON.parse(String(rows[0]!.body)), capped].entries()) {
      const at = Number(rows[i]!.attempt);
      foldPoll(work, window, at, readBatch(body, at), context, { record, troubleStart: window.start, earlyStart: window.start });
    }
    flushGhostFixes(work, record);
    expect(ghostBucket(trips[instance]!)).toBe('neither');
    expect(work.ghostHasGap).toBe(true);
  });

  it.each([
    ['CR13-10 long outage', 60 * MINUTE, undefined, true, [[AT - 60 * MINUTE, AT]]],
    ['CR13-10 ordinary gap', 5 * MINUTE, undefined, true, []],
    ['CR14-5 recent position poll but missed board rotation', 30_000, AT - 2 * 60 * MINUTE, true, [[AT - 2 * 60 * MINUTE, AT]]],
    ['CR14-5 exactly one scheduled rotation', 30_000, AT - 15 * MINUTE, true, []],
    ['CR14-12 unavailable BUS roster and successful PABT board', 30_000, undefined, false, [[AT - 30_000, AT]]],
  ] as const)('%s tracks board coverage without interrupting raw capture', async (_label, since, rotationAt, hasLocations, failures) => {
    const ds = schedule(), { storage } = sqlite(), { bucket, available } = fakeR2();
    const busDv = newBusDvState();
    if (hasLocations) {
      busDv.locations = [STOP];
      busDv.pabtAskedAt = AT;
    }
    busDv.boardRotationAt = rotationAt;
    busDv.lastPollAt = AT - since;
    busDv.token = { value: 'synthetic-busdv-token', mintedAt: AT - MINUTE };
    await storage.put('state-v1', { transportVersion: 2, feedVersion: ds.meta.feedVersion, authAt: AT, pollAt: AT - since,
      token: { value: 'synthetic-g2-token', expiresAt: AT + 60 * MINUTE }, rawArchive: newRawArchiveState(), busDv,
      ghostBoardHealth: { since: AT - 3 * 60 * MINUTE, samplingSince: AT - 3 * 60 * MINUTE, failures: [], rawCollector: true } });
    const now = AT;
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/getBusDV')) return Response.json({ DVTrip: [] });
      if (String(url).includes('/BUSDV2/')) return Response.json([]);
      const packet = bindings.transit_realtime.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0', timestamp: now / 1000 } }).finish();
      return new Response(new Uint8Array(packet));
    });
    const Feed = createFeedClass(ds, fetchImpl, () => now);
    const env = { NJT_API_USERNAME: 'synthetic-user', NJT_API_PASSWORD: 'synthetic-password', HISTORY_COLLECTION: 'enabled',
      HISTORY_ARCHIVE: bucket, TRANSIT_TROUBLE: 'on', BUSDV_RAW: 'enabled', RAW_ARCHIVE: 'enabled',
      FEED: { idFromName: () => 'synthetic', get: () => feed } };
    const feed = new Feed({ storage, blockConcurrencyWhile: fn => fn() }, env);
    await feed.alarm();
    const saved = await storage.get<{ ghostBoardHealth: ReturnType<typeof health>; busDv: BusDvState }>('state-v1');
    expect(saved?.ghostBoardHealth.failures).toEqual(failures);
    expect(new GhostBoardStore(storage, () => true, saved!.ghostBoardHealth).coverage(planned(), AT)).toBe(failures.length ? 'partial' : 'complete');
    expect(saved?.busDv.boardRotationAt).toBe(hasLocations ? AT : undefined);
    expect([...available.keys()].some(key => key.includes('/busdv-poll/') && key.endsWith('.json.gz'))).toBe(true);
    if (!hasLocations) expect(fetchImpl.mock.calls.some(([url]) => String(url).endsWith('/getBusDV'))).toBe(true);
  });

  it.each([
    ['CR15 LGN marks a slow rotation partial despite one reserved board each poll', 300, 32],
    ['CR15 LGN keeps a timely full rotation complete and checkpoints only a full wrap', 3, 3],
    ['CR16-5 marks a 29-minute terminal gap partial despite timely sweeps and successful polls', 2, 59],
  ] as const)('%s', async (_label, terminalCount, polls) => {
    const ds = schedule(), { storage } = sqlite(), { bucket } = fakeR2();
    const busDv = newBusDvState(), slow = terminalCount === 300, uneven = terminalCount === 2;
    const firstPoll = uneven ? east('07:45:00') : AT;
    const start = firstPoll - (slow ? 2 * HISTORY_INTERVAL_MS : 0);
    busDv.locations = uneven ? [STOP, secondStop] : [...Array.from({ length: terminalCount - 1 }, (_, n) => `SYNTH_TERMINAL_${n}`), STOP];
    busDv.lastPollAt = firstPoll - HISTORY_INTERVAL_MS;
    if (slow) {
      busDv.cursor = 2;
      busDv.boardSweepAt = start;
    }
    busDv.token = { value: 'synthetic-rotation-token', mintedAt: firstPoll - MINUTE };
    const hourMs = 60 * MINUTE;
    for (const mode of VEHICLE_MODES) for (const method of ['getLocations', 'getBusRoutes'] as const)
      busDv.ok[`${method}:${mode}`] = firstPoll;
    const state = { transportVersion: 2, feedVersion: ds.meta.feedVersion, authAt: firstPoll, pollAt: busDv.lastPollAt,
      token: { value: 'synthetic-gtfs-token', expiresAt: firstPoll + hourMs }, rawArchive: newRawArchiveState(), busDv,
      ghostBoardHealth: { since: AT - 3 * hourMs, samplingSince: AT - 3 * hourMs, failures: [] as [number, number][], rawCollector: true } };
    let checkpoint = state, now = firstPoll;
    const requested: string[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith('/getBusDV')) {
        requested.push(String((init?.body as FormData).get('stop')));
        return Response.json({ DVTrip: [] });
      }
      if (String(url).includes('/BUSDV2/')) return Response.json([]);
      const packet = bindings.transit_realtime.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0', timestamp: now / 1000 } }).finish();
      return new Response(new Uint8Array(packet));
    });
    const Feed = createFeedClass(ds, fetchImpl, () => now);
    for (let i = 0; i < polls; i++) {
      now = firstPoll + i * HISTORY_INTERVAL_MS;
      // Pace the uneven rotation to one slot every 14.5 minutes. Other polls still have a nonzero board budget.
      const credit = uneven && i % 29 !== 0 ? 0.5 : 1.5, hour = Math.floor(now / hourMs);
      const horizon = (hour + 25) * hourMs - now;
      const future = VEHICLE_MODES.length * Math.ceil(horizon / HISTORY_INTERVAL_MS) + 12 * Math.ceil(horizon / hourMs) + 3;
      checkpoint.busDv.budget.hours = { [hour]: BUSDV_REQUEST_LIMIT - future - Math.ceil(credit * horizon / HISTORY_INTERVAL_MS) };
      checkpoint.busDv.boardFraction = 0;
      await storage.put('state-v1', checkpoint);
      const env = { NJT_API_USERNAME: 'synthetic-user', NJT_API_PASSWORD: 'synthetic-password', HISTORY_COLLECTION: 'enabled',
        HISTORY_ARCHIVE: bucket, TRANSIT_TROUBLE: 'on', BUSDV_RAW: 'enabled', RAW_ARCHIVE: 'enabled',
        FEED: { idFromName: () => 'synthetic', get: () => feed } };
      const feed = new Feed({ storage, blockConcurrencyWhile: fn => fn() }, env);
      await feed.alarm();
      checkpoint = (await storage.get<typeof state>('state-v1'))!;
      if (i === 0 && !slow) expect(checkpoint.busDv.boardRotationAt).toBeUndefined();
      if (!uneven && now - start === BOARD_GAP_MS) expect(checkpoint.ghostBoardHealth.failures).toEqual([]);
    }
    const rotated = requested.filter(stop => stop !== 'PABT');
    if (uneven) {
      expect(rotated).toEqual([STOP, secondStop, STOP]);
      expect(now).toBe(east('08:14:00'));
      expect(now - checkpoint.busDv.boardSweepAt!).toBe(14.5 * MINUTE);
      expect(new GhostBoardStore(storage, () => true, checkpoint.ghostBoardHealth).coverage(planned(), now)).toBe('partial');
      expect(checkpoint.ghostBoardHealth.failures).toEqual([[start, now]]);
      return;
    }
    expect(rotated).toEqual(busDv.locations.slice(slow ? 2 : 0, slow ? 2 + polls : undefined));
    expect(new GhostBoardStore(storage, () => true, checkpoint.ghostBoardHealth).coverage(planned(), now)).toBe(slow ? 'partial' : 'complete');
    expect(checkpoint.ghostBoardHealth.failures).toEqual(slow ? [[start, now]] : []);
    expect(checkpoint.busDv.boardRotationAt).toBe(slow ? undefined : now);
    expect(checkpoint.busDv.boardSweepAt).toBe(slow ? start : now);
  });
});

describe('Ghost rollup round fourteen', () => {
  const run = async (h: ReturnType<typeof replayHarness>, now: number, steps = 10) => {
    const reasons: string[] = [];
    for (let i = 0; i < steps; i++) {
      const worker = h.start(), at = now + i * MINUTE;
      await worker.step(at, 5000);
      reasons.push(worker.health(at).reason);
    }
    return reasons;
  };
  const archived = (h: ReturnType<typeof replayHarness>) =>
    JSON.parse(new TextDecoder().decode(h.available.get(rollupKey(rollupDate)))) as GhostRollup;

  it('CR14-3 reads just one requested day when the checkpoint is absent or behind', async () => {
    const { bucket, available } = fakeR2(), value = day(8, 'moved');
    available.set(rollupKey(value.date), encode(value));
    for (const checkpoint of [undefined, { through: '2026-12-06', runs: {}, rule: GHOST_MISS_RULE, ruleSince: '2025-01-01', ruleThrough: '2026-12-06' }]) {
      bucket.get.mockClear();
      const response = await readOwnerRoutes(bucket, schedule(), { route: '166', days: 1 },
        east('00:05:00', '2026-12-09'), undefined, checkpoint);
      expect(await response.json()).toMatchObject({ days: [{ date: value.date, status: 'available' }],
        oftenMissingHistoryIncomplete: true, oftenMissing: [] });
      expect(bucket.get.mock.calls).toEqual([[rollupKey(value.date)]]);
    }
  });

  it.each(['returned to zero', 'identical repeat', 'distinct times', 'census without a second position'] as const)(
    'CR14-6 checks competing exact assignments at one source time (%s)', kind => {
      const ds = schedule(), work = newWork(), trips = planned(), window = dayWindow(date), record = ghostFixRecorder(trips);
      const context = matchContext(ds);
      const one = { ...point(AT), ...fix(AT, 0.6) };
      const time = kind === 'distinct times' ? AT + 30_000 : AT;
      const bus = kind === 'identical repeat' ? VEHICLE : alternateBus;
      const two = kind === 'census without a second position' ? point(time, date, TRIP, bus)
        : { ...point(time, date, TRIP, bus), ...fix(time, bus === VEHICLE ? 0.6 : 0, bus) };
      for (const [i, row] of [one, two].entries()) {
        const at = AT + i * 30_000;
        foldPoll(work, window, at, batch(ds, at, [], [], { census: [row] }), context,
          { record, troubleStart: window.start, earlyStart: window.start });
      }
      flushGhostFixes(work, record);
      const competing = kind === 'returned to zero' || kind === 'census without a second position';
      expect(ghostBucket(trips[instance]!)).toBe(competing ? 'neither' : 'moved');
      expect(Boolean(work.ghostHasGap)).toBe(competing);
    });

  it('CR14-10 invalidates a fresh correction older than the public watermark', () => {
    const ds = schedule(), { storage, db } = sqlite(), journal = new HistoryJournal(storage, ds, ds.meta.feedVersion);
    journal.setEnabled(true, AT);
    for (const [i, source, km] of [[0, AT, 0.6], [1, AT + 30_000, 0], [2, AT, 0]] as const) {
      const at = AT + i * 30_000;
      journal.complete(journal.beginAttempt(at)!, { feed: { state: 'ok', timestamp: at }, observations: [
        { ...fix(source, km), tripInstanceId: instance },
      ], updates: [], presence: [point(source) as NonNullable<NormalizedFeed['presence']>[number]] }, at);
    }
    const work = newWork(), trips = planned(), window = dayWindow(date), record = ghostFixRecorder(trips);
    const rows = db.prepare('SELECT attempt, body FROM dale_history_batches ORDER BY attempt').all();
    for (const row of rows) {
      const at = Number(row.attempt), value = JSON.parse(String(row.body));
      if (at > AT + 30_000) expect(value).toMatchObject({ quality: { outOfOrder: 1 }, records: [] });
      foldPoll(work, window, at, readBatch(value, at), matchContext(ds), { record, troubleStart: window.start, earlyStart: window.start });
    }
    flushGhostFixes(work, record);
    expect(ghostBucket(trips[instance]!)).toBe('gpsNotMoved');
    expect(work.ghostHasGap).toBe(true);
  });

  it('CR14-11 carries the known route when an invalid date leaves the trip unresolved', () => {
    const ds = schedule(), route = { ...ds.routes[0]!, id: 'synthetic-other', feedRouteId: 'synthetic-other', shortName: '161' };
    const pattern = { ...ds.patterns[0]!, id: 'synthetic-other', routeId: route.id };
    ds.routes.push(route);
    ds.patterns.push(pattern);
    ds.trips.push({ ...ds.trips[0]!, id: 'synthetic-161-trip', patternId: pattern.id });
    const packet = bindings.transit_realtime.FeedMessage.encode({
      header: { gtfsRealtimeVersion: '2.0', timestamp: AT / 1000 },
      entity: [{ id: 'synthetic-fix', vehicle: { trip: { tripId: 'synthetic-161-trip', startDate: 'bad-date' },
        timestamp: AT / 1000, position: { latitude: latitudeFor500m * 2, longitude: 0.0005 }, vehicle: { id: VEHICLE } } }],
    }).finish();
    const normalized = createNormalizer(ds)(packet, 'vehicles', AT, true);
    expect(normalized.observations).toEqual([]);
    expect(normalized.presence).toMatchObject([{ tripId: 'synthetic-161-trip', qualification: 'unmatched',
      observedAt: AT, lat: expect.any(Number), lon: expect.any(Number) }]);
    const trips = planned(), work = newWork(), window = dayWindow(date);
    matchGhostBoards(trips, [aBoard]);
    const record = vi.fn(ghostFixRecorder(trips));
    foldPoll(work, window, AT, batch(ds, AT, [], [], { census: normalized.presence! }), matchContext(ds),
      { record, troubleStart: window.start, earlyStart: window.start });
    flushGhostFixes(work, record);
    expect(ghostBucket(trips[instance]!)).toBe('boardNoGps');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ routes: ['161'] }), AT);
  });

  it('CR14-13 drops a capped repeat without coordinates and keeps another bus fix', () => {
    const ds = schedule(), window = dayWindow(date), trips = planned(), work = newWork();
    matchGhostBoards(trips, [aBoard]);
    const record = ghostFixRecorder(trips), context = matchContext(ds), ghost = { record, troubleStart: window.start, earlyStart: window.start };
    const unmatched = { ...fix(AT, 0.6, VEHICLE, null), qualification: 'unmatched' };
    const other = { ...point(AT, date, 'synthetic-return', alternateBus), ...fix(AT, 0.6, alternateBus, 'synthetic-return@' + date) };
    foldPoll(work, window, AT, batch(ds, AT, [], [], { census: [unmatched, other] }), context, ghost);
    const at = AT + 30_000;
    const { lat: _lat, lon: _lon, ...capped } = unmatched;
    const next = batch(ds, at, [], [], { census: [capped] });
    next.quality = { ...next.quality, ghostFixesOmitted: true };
    foldPoll(work, window, at, next, context, ghost);
    flushGhostFixes(work, record);
    expect(Object.values(trips).map(ghostBucket)).toEqual(['boardNoGps', 'moved']);
    expect(work.ghostHasGap).toBe(true);
  });

  it('CR14-14 fills a route on an identical repeat before joining by bus', () => {
    const ds = schedule(), route = { ...ds.routes[0]!, id: 'synthetic-161', feedRouteId: 'synthetic-161', shortName: '161' };
    ds.routes.push(route);
    const trips = planned(), window = dayWindow(date), work = newWork(), context = matchContext(ds);
    matchGhostBoards(trips, [aBoard]);
    const record = ghostFixRecorder(trips), ghost = { record, troubleStart: window.start, earlyStart: window.start };
    const row = { ...fix(AT, 0.6, VEHICLE, null), qualification: 'unmatched' };
    foldPoll(work, window, AT, batch(ds, AT, [], [], { census: [row] }), context, ghost);
    const at = AT + 30_000;
    foldPoll(work, window, at, batch(ds, at, [], [], { census: [{ ...row, routeId: route.id }] }), context, ghost);
    flushGhostFixes(work, record);
    expect(ghostBucket(trips[instance]!)).toBe('boardNoGps');
  });

  it.each([
    ['read allowance', null, 'context-limit'],
    ['schedule size', new ArchiveFailure('context-limit'), 'context-limit'],
    ['unreadable schedule', 'unavailable', 'schedule-context-unavailable'],
  ] as const)('records a ghost skip for %s and keeps the reason on restart', async (_, answer, reason) => {
    const h = replayHarness();
    const probe = vi.spyOn(TroubleArchive.prototype, 'firstContext').mockImplementationOnce(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
    try { await h.start().step(nextMorning, 5000); } finally { probe.mockRestore(); }
    const control = h.control();
    expect(control.job?.ghostSkip).toBe(reason);
    // Old checkpoints could still contain plain dates instead of reason records.
    control.ghostSkippedDays = ['2026-11-30'];
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(control), METHOD_VERSION);
    const restarted = h.start();
    let at = nextMorning + MINUTE;
    for (; at <= nextMorning + 10 * MINUTE && !(h.control().ghostSkippedDays ?? []).some((day: unknown) => typeof day === 'object'); at += MINUTE)
      await restarted.step(at, 5000);
    expect(h.start().health(at)).toMatchObject({ ghostDaysSkipped: [{ date: rollupDate, reason }] });
  });

  it.each([
    ['a slow read of the day itself', '2026-12-01', new ArchiveFailure('step-limit', 'io-timeout')],
    ['a read limit on the next day', '2026-12-02', null],
    ['a read limit on the day before', '2026-11-30', null],
    ['a schedule over the size limit on the next day', '2026-12-02', new ArchiveFailure('context-limit')],
    ['a schedule over the size limit on the day before', '2026-11-30', new ArchiveFailure('context-limit')],
  ] as const)('still counts a ghost day after %s', async (_, probed, answer) => {
    // The day's own schedule is looked for from 4 AM, after the nightly switch.
    const h = replayHarness(), at0 = dayWindow(probed.replaceAll('-', '')).start + (probed === rollupDate ? 4 * 60 * MINUTE : 0);
    h.seal(AT, batch(h.ds, AT, [], [], { census: [{ ...point(AT), ...fix(AT, 0.6) }] }));
    const real = TroubleArchive.prototype.firstContext;
    let hit = 0;
    const probe = vi.spyOn(TroubleArchive.prototype, 'firstContext').mockImplementation(function (this: TroubleArchive, ...args) {
      // The slow read happens once; a read or size limit is met every time.
      if (args[0] !== at0 || (hit++ && answer?.reason === 'step-limit')) return real.apply(this, args);
      return answer ? Promise.reject(answer) : Promise.resolve(answer);
    });
    try {
      // Checked after every step: a day skipped and then tried again would look fine at the end.
      for (let step = 0; step < 10; step++) {
        await run(h, nextMorning + step * 2 * 60_000, 1);
        expect(h.control().ghostSkippedDays ?? []).toEqual([]);
      }
      expect(hit).toBeGreaterThan(0);
      expect(archived(h)).toMatchObject({ trips: [{ bucket: 'moved' }, { bucket: 'neither' }] });
    } finally { probe.mockRestore(); }
  });

  it('CR14-7 checkpoints a failed private schedule probe and recovers after the public day', async () => {
    const h = replayHarness(), get = h.bucket.get.getMockImplementation()!;
    h.seal(AT, batch(h.ds, AT, [], [], { census: [{ ...point(AT), ...fix(AT, 0.6) }] }));
    let probeFailed = false;
    h.bucket.get.mockImplementation(async key => {
      if (key.startsWith('v1/schedules/') && !probeFailed) {
        probeFailed = true;
        throw new Error('synthetic schedule read outage');
      }
      return get(key);
    });
    await h.start().step(nextMorning, 5000);
    expect(probeFailed).toBe(true);
    expect(h.control()).toMatchObject({ steps: 1, ghostSteps: 1, ghostPending: { date, probePreroll: 45 * MINUTE } });
    expect(h.control().job.retryAt).toBeUndefined();
    let at = nextMorning + MINUTE;
    for (; at < nextMorning + 6 * MINUTE && await h.latest() !== rollupDate; at += MINUTE) {
      const worker = h.start();
      await worker.step(at, 5000);
      expect(worker.health(at).reason).not.toBe('archive-retry');
    }
    expect(await h.latest()).toBe(rollupDate);
    expect(h.control().ghostPending).toMatchObject({ date, probePreroll: 45 * MINUTE });
    const publicSteps = h.control().steps;
    await run(h, at);
    expect(archived(h)).toMatchObject({ gpsCoverage: 'partial', trips: [{ bucket: 'moved' }, { bucket: 'neither' }] });
    expect(readGhostRuns(h.storage)?.through).toBe(rollupDate);
    expect(h.control().steps).toBe(publicSteps);
    expect(h.control().ghostPending).toBeUndefined();
  });

  it('finishes a real-size night past 3:30 AM inside one day of private steps', async () => {
    // Live weekday schedule, Dec 24, 2026: the last tracked bus starts at 3:35 AM, so about 500 polls follow midnight.
    const ds = schedule(27 * 3600 + 35 * 60), h = replayHarness(ds), pad = 'x'.repeat(168_000);
    const { end } = dayWindow(date), last = east('04:07:00', '2026-12-02');
    let polls = 0;
    for (let at = end - 5 * MINUTE; at <= last; at += 30_000, polls++) h.seal(at, batch(ds, at, [], [], { pad } as Partial<TroubleBatch>));
    expect(polls).toBeGreaterThan(490);
    await run(h, nextMorning, 600);
    expect(archived(h)).toMatchObject({ date: rollupDate });
    expect(h.control().ghostPending).toBeUndefined();
    // The old cap of eight could never finish this night; two such nights fit the new one.
    expect(h.control().ghostSteps).toBeGreaterThan(8);
    expect(h.control().ghostSteps * 2).toBeLessThanOrEqual(TROUBLE_LIMITS.ghostSteps);
  });

  it('writes every day of a backlog instead of skipping the days behind a pending one', async () => {
    const ds = schedule(26 * 3600), h = replayHarness(ds);
    // A first look before 12:15 AM work fixes the oldest unfinished day; then nothing runs for three days.
    await h.start().step(nextMorning, 5000);
    expect(h.control().nextDate).toBe(date);
    const reasons = await run(h, east('07:00:00', '2026-12-05'), 60);
    expect(reasons).not.toContain('step-failed');
    expect(await h.latest()).toBe('2026-12-04');
    expect(h.control().ghostSkippedDays ?? []).toEqual([]);
    for (const day of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'])
      expect(h.available.has(rollupKey(day)), day).toBe(true);
    expect(readGhostRuns(h.storage)?.through).toBe('2026-12-04');
  });

  it('counts the first night after the update even with a carry saved before the limit (Neon, #548)', async () => {
    const ds = schedule(26 * 3600), h = replayHarness(ds);
    await run(h, east('07:00:00', '2026-12-02'), 30);
    expect(await h.latest()).toBe(rollupDate);
    expect(h.control().ghostPending).toBeUndefined();
    // Put back a carry as the old code saved it: a whole earlier day of finished trips, over half the workspace.
    const stops = Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [JSON.stringify([`old-${i >> 6}@20261130`, i & 63]),
      { bus: ':' + VEHICLE, at: east('12:00:00', '2026-11-30'), stop: 'a stop', delay: 60_000, group: '165|0|weekday', rush: false }]));
    const parts = JSON.stringify(stops).match(/.{1,250000}/g)!, state = h.control();
    delete state.carryLimitedDate;
    h.db.prepare("DELETE FROM dale_trouble_scratch WHERE kind='carry'").run();
    parts.forEach((part, i) => h.db.prepare('INSERT INTO dale_trouble_scratch(method,kind,part,body) VALUES(?,?,?,?)').run(METHOD_VERSION, 'carry', i, part));
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?')
      .run(JSON.stringify({ ...state, carryRows: parts.length, carryBytes: parts.join('').length }), METHOD_VERSION);
    expect(2 * parts.join('').length).toBeGreaterThan(TROUBLE_LIMITS.scratch);
    await run(h, east('07:00:00', '2026-12-03'), 30);
    expect(await h.latest()).toBe('2026-12-02');
    expect(h.control().ghostSkippedDays ?? []).toEqual([]);
    expect(h.available.has(rollupKey('2026-12-02'))).toBe(true);
  });

  it('a broken pending ghost day never holds the late-bus summary back during a backlog', async () => {
    const ds = schedule(26 * 3600), h = replayHarness(ds), get = h.bucket.get.getMockImplementation()!;
    h.bucket.get.mockImplementation(async key => {
      if (key === rollupKey(rollupDate)) throw new Error('synthetic private R2 outage');
      return get(key);
    });
    await h.start().step(nextMorning, 5000);
    await run(h, east('07:00:00', '2026-12-05'), 60);
    expect(await h.latest()).toBe('2026-12-04');
    expect(h.control().ghostPending?.date).toBe(date);
  });

  /** Four days counted, except the first (its private write kept failing) and the days skipped behind it. */
  async function skippedDays() {
    const ds = schedule(), h = replayHarness(ds), get = h.bucket.get.getMockImplementation()!;
    // A real bus on two of the days, so a counted day differs from an empty one.
    for (const day of ['2026-12-01', '2026-12-02']) for (let i = 0; i < 3; i++) {
      const at = east('08:10:00', day) + i * MINUTE;
      h.seal(at, batch(ds, at, [], [], { census: [{ ...point(at), ...fix(at, i * 0.4), tripInstanceId: `${TRIP}@${day.replaceAll('-', '')}` }] }));
    }
    let broken = true;
    h.bucket.get.mockImplementation(async key => {
      if (broken && key === rollupKey(rollupDate)) throw new Error('synthetic private R2 outage');
      return get(key);
    });
    await h.start().step(nextMorning, 5000);
    await run(h, east('07:00:00', '2026-12-04'), 60);
    expect(await h.latest()).toBe('2026-12-03');
    const dates = () => (h.control().ghostSkippedDays ?? []).map((day: { date: string }) => day.date);
    expect(dates()).toEqual(['2026-12-02', '2026-12-03']);
    return { ...h, dates, mend: () => { broken = false; } };
  }

  it.each([['before', '2026-12-04'], ['after', '2026-12-05']])('counts the days skipped behind a stuck one from the saved originals, %s a newer day is counted', async (order, on) => {
    const h = await skippedDays(), at = east('09:00:00', on);
    expect(h.start().health(at)).toMatchObject({ ghostPendingDate: rollupDate });
    h.mend();
    await run(h, at, 90);
    for (const day of ['2026-12-01', '2026-12-02', '2026-12-03']) expect(h.available.has(rollupKey(day)), day).toBe(true);
    const saved = JSON.parse(new TextDecoder().decode(h.available.get(rollupKey('2026-12-02')) as Uint8Array));
    expect(saved.trips.map((trip: { bucket: string }) => trip.bucket)).toContain('moved');
    // A count made this way never claims to be complete.
    expect(saved.gpsCoverage).toBe('partial');
    expect(h.start().health(at)).toMatchObject({ ghostDaysSkipped: [], ghostPendingDate: null });
    // The older days also join the rebuilt history.
    expect(h.dates()).toEqual([]);
    expect(readGhostRuns(h.storage)?.through).toBe(order === 'before' ? '2026-12-03' : '2026-12-04');
  });

  it('retries a context-limited ghost day from a pre-upgrade checkpoint with board coverage', async () => {
    const h = await skippedDays(), at = east('09:00:00', '2026-12-04');
    h.mend();
    const state = h.control();
    state.ghostSkippedDays[0].reason = 'context-limit';
    state.ghostSkippedDays.push('2026-11-30');
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(state), METHOD_VERSION);
    await run(h, at, 90);
    expect(h.available.has(rollupKey('2026-12-02'))).toBe(true);
  });

  it('counts the space a second try needs toward the peak the check warns about', async () => {
    const h = await skippedDays(), at = east('09:00:00', '2026-12-04');
    h.mend();
    const state = h.control();
    delete state.scratchPeak;
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(state), METHOD_VERSION);
    let most = 0, private_ = 0;
    for (let i = 0; i < 30; i++) {
      await run(h, at + i * MINUTE, 1);
      const held = h.db.prepare('SELECT kind, SUM(LENGTH(CAST(body AS BLOB))) AS n FROM dale_trouble_scratch GROUP BY kind').all() as { kind: string; n: number }[];
      const total = held.reduce((sum, { n }) => sum + n, 0);
      if (total > most) { most = total; private_ = held.find(({ kind }) => kind === 'ghost-old')?.n ?? 0; }
    }
    expect(private_).toBeGreaterThan(0);
    expect(h.start().health(at + 30 * MINUTE)).toMatchObject({ scratch: { peakBytes: most } });
  });

  it('gives a skipped day one more try and recounts pruned boards as partial when the bundles are absent', async () => {
    const h = await skippedDays(), at = east('09:00:00', '2026-12-04');
    h.mend();
    const state = h.control();
    Object.assign(state.ghostSkippedDays[0], { retriedAt: at - MINUTE, recounted: true });
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(state), METHOD_VERSION);
    vi.spyOn(h.board, 'keeps').mockImplementation(from => from < east('00:00:00', '2026-12-03') - 2 * 60 * MINUTE);
    await run(h, at, 30);
    expect(h.available.has(rollupKey('2026-12-02'))).toBe(false);
    expect(h.available.has(rollupKey('2026-12-03'))).toBe(true);
    expect((await readGhostRollup(h.bucket, '2026-12-03'))?.boardCoverage).toBe('partial');
    expect(h.dates()).toEqual(['2026-12-02']);
  });

  it('tries the oldest skipped day first, whatever order the days were skipped in', async () => {
    const h = await skippedDays(), at = east('09:00:00', '2026-12-04');
    h.mend();
    const state = h.control();
    state.ghostSkippedDays.reverse();
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(state), METHOD_VERSION);
    const tried: string[] = [];
    for (let i = 0; i < 60; i++) {
      await run(h, at + i * MINUTE, 1);
      const day = h.control().ghostOld?.date;
      if (day && day !== date && day !== tried.at(-1)) tried.push(day);
    }
    expect(tried).toEqual(['20261202', '20261203']);
  });

  it('starts no second try when it would leave fewer than 500 ghost steps', async () => {
    const h = await skippedDays(), at = east('09:00:00', '2026-12-04');
    h.mend();
    await run(h, at, 1);
    expect(h.control().ghostPending).toBeUndefined();
    const state = h.control();
    state.ghostSteps = TROUBLE_LIMITS.ghostSteps - 500;
    delete state.ghostNewestCounted;
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(state), METHOD_VERSION);
    await run(h, at + MINUTE, 5);
    expect(h.control().ghostPending).toBeUndefined();
    expect(h.dates()).toHaveLength(2);
  });

  it('CR14-budget lets the last reserved private step finish its immutable write', async () => {
    const h = replayHarness();
    h.bucket.put.mockImplementationOnce(async () => { throw new Error('synthetic put failure'); });
    await run(h, nextMorning, 4);
    expect(await h.latest()).toBe(rollupDate);
    expect(h.control().ghostPending).toBeDefined();
    const state = h.control();
    state.ghostSteps = TROUBLE_LIMITS.ghostSteps - 1;
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(state), METHOD_VERSION);

    await run(h, nextMorning + 4 * MINUTE, 1);
    expect(h.control()).toMatchObject({ steps: state.steps, ghostSteps: TROUBLE_LIMITS.ghostSteps });
    expect(readGhostRuns(h.storage)?.through).toBe(rollupDate);
    expect(h.control().ghostPending).toBeUndefined();
  });

  it.each([false, true])('CR14-15 keeps the private preroll out of public replay (unreadable %s)', async unreadable => {
    const ds = schedule(0), h = replayHarness(ds), window = dayWindow(date);
    const publicStart = window.start - 5 * MINUTE, prefix = publicStart - 2 * MINUTE;
    h.seal(prefix, batch(ds, prefix, [], [], { census: [{ ...point(prefix), ...fix(prefix, 0.6) }] }));
    h.seal(window.start, batch(ds, window.start));
    // Start with the previous day's completed carry and no active job.
    await new TransitTrouble(h.storage, new HistoryJournal(h.storage, ds, ds.meta.feedVersion), h.bucket).step(nextMorning, 5000);
    const seeded = h.control();
    delete seeded.job;
    seeded.carryDate = addDays(date, -1);
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(seeded), METHOD_VERSION);
    const get = h.bucket.get.getMockImplementation()!;
    let prefixReads = 0;
    h.bucket.get.mockImplementation(async key => {
      if (key.includes('/batches/' + prefix + '-') && key.endsWith('.json.gz')) {
        prefixReads++;
        // The previous-day schedule probe can read the first receipt. Fail any later attempt.
        if (unreadable && prefixReads > 1) throw new Error('synthetic preroll outage');
      }
      return get(key);
    });
    expect(await run(h, nextMorning, 4)).not.toContain('archive-retry');
    expect(await h.latest()).toBe(rollupDate);
    expect(prefixReads).toBe(2);
    await run(h, nextMorning + 4 * MINUTE);
    expect(archived(h)).toMatchObject({ gpsCoverage: 'partial',
      trips: [{ bucket: unreadable ? 'neither' : 'moved' }, { bucket: 'neither' }] });
  });

  it('CR14-8 publishes on the public bound when the receipt 30 minutes later is unreadable', async () => {
    const ds = schedule(24 * 3600 + 20 * 60), h = replayHarness(ds), end = dayWindow(date).end + LIVE_MAX_AGE_MS;
    const late = end + 30 * MINUTE, now = end + 75 * MINUTE;
    h.seal(AT, batch(ds, AT));
    h.seal(end - MINUTE, batch(ds, end - MINUTE));
    h.seal(late, batch(ds, late, [], [], { census: [{ ...point(late), ...fix(late, 0.6) }] }));
    const get = h.bucket.get.getMockImplementation()!;
    const failures: (string | undefined)[] = [];
    h.bucket.get.mockImplementation(async key => {
      if (key.includes('/batches/' + late + '-')) {
        failures.push(await h.latest());
        throw new Error('synthetic private tail outage');
      }
      return get(key);
    });
    expect(await run(h, now, 8)).not.toContain('archive-retry');
    expect(await h.latest()).toBe(rollupDate);
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every(day => day === rollupDate)).toBe(true);
    expect(h.control().ghostPending).toMatchObject({ date, replay: { start: end + 1 } });
  });

  it('CR14-9 rejoins a fix from the public hours when its board row arrives during publication', async () => {
    const h = replayHarness();
    h.seal(AT, batch(h.ds, AT, [], [], { census: [{ ...fix(AT, 0.6, VEHICLE, null), qualification: 'unmatched' }] }));
    const get = h.bucket.get.getMockImplementation()!;
    h.bucket.get.mockImplementation(async key => {
      if (key === rollupKey(rollupDate)) h.board.save([aBoard], nextMorning);
      return get(key);
    });
    await run(h, nextMorning);
    expect(archived(h)).toMatchObject({ trips: [{ bucket: 'moved' }, { bucket: 'neither' }] });
    expect(Object.values(readGhostRuns(h.storage)!.runs).find(group => group.key[1] === 0)?.runs).toEqual([[rollupDate, false]]);
  });
});

describe('Ghost rollup round sixteen', () => {
  it.each([true, false])('CR16-2 restores conflict markers that fit after dropping predictions (fit %s)', fits => {
    const ds = schedule(), trips = planned(), window = dayWindow(date), work = newWork();
    const at = AT + HISTORY_INTERVAL_MS;
    const conflicting = { ...fix(AT, 0.6, alternateBus), tripInstanceId: instance };
    const prediction = { stopIndex: 1, at: at + MINUTE, observedAt: at, kind: 'arrival' as const };
    const updates: NormalizedFeed = { feed: { state: 'ok', timestamp: at }, observations: [], updates: [{
      tripInstanceId: instance, observedAt: at, cancelled: false, skippedStops: [],
      predictions: Array.from({ length: Math.ceil(MAX_BATCH_BYTES / 8) }, () => prediction),
    }] };
    const poll: NormalizedFeed = {
      feed: { state: 'ok', timestamp: at }, updates: [], presence: [],
      observations: [conflicting, { ...conflicting, lat: 0 }],
    };
    // Fill the reduced body to its cap without the conflict list in the fallback case.
    if (!fits) poll.presence!.push({ ...point(at, date, TRIP, 'SYNTH_PADDING_BUS'), qualification: 'matched' });
    const record = (input: NormalizedFeed) => {
      const { storage, db } = sqlite(), journal = new HistoryJournal(storage, ds, ds.meta.feedVersion, true);
      journal.setEnabled(true, at);
      journal.complete(journal.beginAttempt(at)!, input, at, updates);
      return JSON.parse(String(db.prepare('SELECT body FROM dale_history_batches').get()!.body));
    };
    if (!fits) {
      const reduced = record(poll);
      delete reduced.ghostConflicts;
      poll.presence![0]!.tripId += 'p'.repeat(MAX_BATCH_BYTES - encode(reduced).byteLength);
    }
    const saved = record(poll);
    expect(saved.omissionReason).toBe('predictions-payload-limit');
    expect(saved.tripChanges).toEqual([{ tripInstanceId: instance, observedAt: at, cancelled: false, skippedStops: [] }]);
    expect(saved.ghostConflicts).toEqual(fits ? [[alternateBus, AT]] : undefined);
    expect(encode(saved).byteLength).toBeLessThanOrEqual(MAX_BATCH_BYTES);

    matchGhostBoards(trips, [aBoard]);
    const recordFix = ghostFixRecorder(trips), context = matchContext(ds);
    const ghost = { record: recordFix, troubleStart: window.start, earlyStart: window.start };
    const other = { ...fix(AT, 0.6, VEHICLE, null), qualification: 'unmatched' };
    foldPoll(work, window, AT, batch(ds, AT, [], [], { census: [other] }), context, ghost);
    foldPoll(work, window, at, readBatch(saved, at), context, ghost);
    flushGhostFixes(work, recordFix);
    expect(ghostBucket(trips[instance]!)).toBe(fits ? 'moved' : 'boardNoGps');
    expect(work.ghostHasGap).toBe(true);
  });

  it.each(['outside', 'fake-route', undefined])('CR16-3 checks a known trip before retaining unmatched GPS (reported %s)', routeId => {
    const ds = schedule(), trips = planned(), window = dayWindow(date), work = newWork();
    const packet = bindings.transit_realtime.FeedMessage.encode({
      header: { gtfsRealtimeVersion: '2.0', timestamp: AT / 1000 },
      entity: [{ id: 'synthetic-fix', vehicle: {
        trip: { tripId: TRIP, routeId, startDate: 'synthetic-unresolved-date' },
        timestamp: AT / 1000, position: { latitude: latitudeFor500m * 2, longitude: 0 }, vehicle: { id: VEHICLE },
      } }],
    }).finish();
    const feed = createNormalizer(ds)(packet, 'vehicles', AT, true);
    expect(feed.observations).toEqual([]);
    expect(feed.presence).toMatchObject([{ tripId: TRIP, qualification: 'unmatched' }]);
    matchGhostBoards(trips, [aBoard]);
    const record = ghostFixRecorder(trips);
    foldPoll(work, window, AT, batch(ds, AT, [], [], { census: feed.presence }), matchContext(ds),
      { record, troubleStart: window.start, earlyStart: window.start });
    flushGhostFixes(work, record);
    expect(ghostBucket(trips[instance]!)).toBe(routeId === 'outside' ? 'boardNoGps' : 'moved');
  });

  it.each([
    ['165', undefined, 'moved'],
    ['165T', undefined, 'moved'],
    ['166', undefined, 'boardNoGps'],
    ['165', 'synthetic-165t-feed', 'boardNoGps'],
    ['165T', 'synthetic-165t-feed', 'moved'],
    ['165', 'outside', 'boardNoGps'],
  ] as const)('CR16-6 constrains a shared route at the final board join (%s, repeat %s)', async (route, repeat, bucket) => {
    const ds = schedule(), shared = 'synthetic-shared-feed';
    ds.routes.push(
      { ...ds.routes[0]!, id: 'synthetic-165', shortName: '165', feedRouteId: shared },
      { ...ds.routes[0]!, id: 'synthetic-165t', shortName: '165T', feedRouteId: shared },
      { ...ds.routes[0]!, id: 'synthetic-165t-alt', shortName: '165T', feedRouteId: 'synthetic-165t-feed' },
    );
    ds.patterns[0]!.routeId = route === '166' ? 'fake-route' : route === '165' ? 'synthetic-165' : 'synthetic-165t';
    const replay = replayHarness(ds), at = AT + HISTORY_INTERVAL_MS;
    const row = { ...fix(AT, 0.6, VEHICLE, null), qualification: 'unmatched', routeId: shared };
    replay.seal(AT, batch(ds, AT, [], [], { census: [row] }));
    if (repeat) replay.seal(at, batch(ds, at, [], [], { census: [{ ...row, routeId: repeat }] }));
    replay.board.save([{ ...aBoard, route }], AT);
    for (let i = 0; i < 8; i++) await replay.start().step(nextMorning + i * MINUTE, 5000);
    const rollup = JSON.parse(new TextDecoder().decode(replay.available.get(rollupKey(rollupDate)))) as GhostRollup;
    expect(rollup.trips.find(trip => trip.key[1] === 0)).toMatchObject({ bucket });
  });

  it.each([false, true])('CR16-7 includes the last fresh overnight GPS receipt and ignores later unarchived receipts (legacy %s)', async legacy => {
    const start = 24 * 3600 + 20 * 60, ds = schedule(start);
    ds.trips[0]!.times[1] = ds.trips[0]!.arrivals![1] = start + 3600;
    ds.trips[1] = service(8 * 3600, 'synthetic-return', 'opposite');
    const h = replayHarness(ds);
    const observed = east('00:50:00', '2026-12-02'), lastReceipt = east('00:52:00', '2026-12-02');
    const pendingAt = east('01:05:00', '2026-12-02');
    const journal = new HistoryJournal(h.storage, ds, ds.meta.feedVersion);
    journal.complete(journal.beginAttempt(pendingAt)!, { feed: { state: 'ok', timestamp: pendingAt }, observations: [], updates: [], presence: [] }, pendingAt);
    expect(journal.oldestUnarchivedAt()).toBe(pendingAt);
    h.seal(AT, batch(ds, AT));
    h.seal(lastReceipt, batch(ds, lastReceipt, [], [], { census: [{ ...point(observed), ...fix(observed, 0.6) }] }));
    for (let i = 0; i < 8; i++) await h.start().step(nextMorning + i * MINUTE, 5000);
    const checkpoint = h.control();
    expect(checkpoint.ghostPending.ghostEnd).toBe(lastReceipt);
    if (legacy) {
      checkpoint.ghostPending.ghostEnd = checkpoint.ghostPending.ghostReadyAt = east('01:22:00', '2026-12-02');
      h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(checkpoint), METHOD_VERSION);
    }
    const now = pendingAt + MINUTE;
    for (let i = 0; i < 12; i++) await h.start().step(now + i * MINUTE, 5000);
    expect(await h.latest()).toBe(rollupDate);
    const bytes = h.available.get(rollupKey(rollupDate));
    expect(bytes, JSON.stringify(h.control().ghostPending)).toBeDefined();
    const rollup = JSON.parse(new TextDecoder().decode(bytes)) as GhostRollup;
    expect(rollup.trips.find(trip => trip.key[1] === 0)).toMatchObject({ bucket: 'moved' });
    expect(journal.oldestUnarchivedAt()).toBe(pendingAt);
  });
});

describe('Often missing restart (Codex #525 round 4)', () => {
  const weekday = JSON.stringify(['166', 'weekday', 'a', 'b', 0, 'weekday']), holiday = JSON.stringify(['166', 'x', 'a', 'b', 0, 'holiday']);
  const runsOf = (id: string, dates: string[]) => ({ [id]: { key: JSON.parse(id), scheduledAt: 0, runs: dates.map(date => [date, false] as [string, boolean]) } }) as GhostRuns;
  const days = (from: string, n: number, step = 1) => Array.from({ length: n }, (_, i) => isoDate(addDays(from.replaceAll('-', ''), -i * step)));
  it('keeps the newest erased date when a second restart comes before the first settles', () => {
    const checkpoint: GhostRunsCheckpoint = { through: '2026-12-01', runs: runsOf(weekday, ['2026-12-01']), pending: { [weekday]: '2026-11-20', [holiday]: '2025-11-27' } };
    restartGhostRuns(checkpoint, '2026-12-02');
    expect(checkpoint).toMatchObject({ runs: {}, rule: GHOST_MISS_RULE, ruleSince: '2026-12-02', pending: { [weekday]: '2026-12-01', [holiday]: '2025-11-27' } });
  });
  const missOn = (runs: GhostRuns, id: string, n: number) => { runs[id]!.runs.slice(0, n).forEach(run => { run[1] = true; }); return runs; };
  it('clears a key once its last seven runs are all new', () => {
    const checkpoint: GhostRunsCheckpoint = { through: '2026-12-10', runs: missOn(runsOf(weekday, days('2026-12-10', 6)), weekday, 2), pending: { [weekday]: '2026-12-01' } };
    settleGhostPending(checkpoint, '2026-12-10');
    expect(ghostRunsComplete({ ...checkpoint, rule: GHOST_MISS_RULE, ruleSince: '2026-12-02', ruleThrough: '2026-12-10' })).toBe(false);
    checkpoint.runs = missOn(runsOf(weekday, days('2026-12-11', 7)), weekday, 2);
    settleGhostPending(checkpoint, '2026-12-11');
    expect(checkpoint.pending).toEqual({});
  });
  // With 3 misses of 7 needed, k new runs with m misses leave 7 - k places for erased runs. A trip already flagged by
  // its new runs stays pending, since erased misses could still add dates to it (Codex #528).
  it.each([[4, 0, true], [5, 0, false], [5, 1, true], [6, 1, false], [6, 2, true], [2, 2, true], [3, 3, true], [6, 6, true], [7, 3, false], [1, 0, true]] as const)(
    '%i new runs with %i misses: still pending %s', (runs, misses, kept) => {
      const checkpoint: GhostRunsCheckpoint = { through: '2026-12-10', runs: missOn(runsOf(weekday, days('2026-12-10', runs)), weekday, misses), pending: { [weekday]: '2026-12-01' } };
      settleGhostPending(checkpoint, '2026-12-10');
      expect(weekday in checkpoint.pending!).toBe(kept);
    });
  it('a holiday key settles after five clean holidays instead of waiting years for seven', () => {
    const checkpoint: GhostRunsCheckpoint = { through: '2027-07-04', runs: runsOf(holiday, ['2027-07-04', '2027-05-31', '2027-02-15', '2027-01-01', '2026-12-25']), pending: { [holiday]: '2026-11-26' } };
    settleGhostPending(checkpoint, '2027-07-04');
    expect(checkpoint.pending).toEqual({});
  });
  it('counts a pending key only against its own route, and an unreadable one against every route', () => {
    const other = JSON.stringify(['190', 'x', 'a', 'b', 0, 'holiday']);
    const checkpoint: GhostRunsCheckpoint = { through: '2026-12-10', runs: {}, rule: GHOST_MISS_RULE, ruleSince: '2026-12-02', ruleThrough: '2026-12-10', pending: { [other]: '2026-11-26' } };
    expect([ghostRunsComplete(checkpoint, '166'), ghostRunsComplete(checkpoint, '190'), ghostRunsComplete(checkpoint)]).toEqual([true, false, false]);
    checkpoint.pending = { 'not json': '2026-11-26' };
    expect([ghostRunsComplete(checkpoint, '166'), ghostRunsComplete(checkpoint)]).toEqual([false, false]);
    checkpoint.pending = {};
    expect([ghostRunsComplete(checkpoint, '166'), ghostRunsComplete(checkpoint)]).toEqual([true, true]);
  });
  it('keeps a holiday key that ran three new times, so its older misses could still count', () => {
    const checkpoint: GhostRunsCheckpoint = { through: '2027-12-25', runs: runsOf(holiday, ['2027-12-25', '2027-11-25', '2027-07-04']), pending: { [holiday]: '2026-11-26' } };
    settleGhostPending(checkpoint, '2027-12-25');
    expect(checkpoint.pending).toEqual({ [holiday]: '2026-11-26' });
  });
  it.each([[400, true], [401, false]] as const)('a holiday key that runs again after %i days stays pending: %s', (gap, kept) => {
    const back = isoDate(addDays('20260101', gap));
    const checkpoint: GhostRunsCheckpoint = { through: back, runs: runsOf(holiday, [back]), pending: { [holiday]: '2026-01-01' } };
    settleGhostPending(checkpoint, back);
    expect(holiday in checkpoint.pending!).toBe(kept);
  });
  it('keeps a holiday key that ran again inside its window, even once its erased date is 400 days back', () => {
    const back = isoDate(addDays('20260101', 300)), today = isoDate(addDays('20260101', 401));
    const checkpoint: GhostRunsCheckpoint = { through: today, runs: runsOf(holiday, [back]), pending: { [holiday]: '2026-01-01' } };
    settleGhostPending(checkpoint, today);
    expect(checkpoint.pending).toEqual({ [holiday]: '2026-01-01' });
  });
  it.each(['constructor', '["166"]', 'not json'])('an odd pending key %s never throws and keeps the longer window', id => {
    const checkpoint: GhostRunsCheckpoint = { through: '2026-12-01', runs: {}, pending: { [id]: '2026-01-01' } };
    expect(() => settleGhostPending(checkpoint, '2026-12-01')).not.toThrow();
    expect(checkpoint.pending).toEqual({ [id]: '2026-01-01' });
  });
  it.each([[weekday, 35, true], [weekday, 36, false], [holiday, 400, true], [holiday, 401, false]] as const)(
    'a key that never ran again stays pending only within its retirement window (%s, %i days)', (id, gap, kept) => {
      const date = isoDate(addDays('20260101', gap));
      const checkpoint: GhostRunsCheckpoint = { through: date, runs: {}, pending: { [id]: '2026-01-01' } };
      settleGhostPending(checkpoint, date);
      expect(id in checkpoint.pending!).toBe(kept);
    });
});

describe('recount from saved originals', () => {
  type Harness = ReturnType<typeof replayHarness>;
  const oldNow = east('08:00:00', '2026-12-14');
  const setControl = (h: Harness, state: ReturnType<Harness['control']>) =>
    h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(state), METHOD_VERSION);
  const read = async (h: Harness, day = rollupDate) => readGhostRollup(h.bucket, day);
  const old = async (h: Harness, now = oldNow, day = rollupDate) => {
    await h.start().step(nextMorning, 5000);
    const state = h.control();
    delete state.job;
    state.workRows = 0;
    state.nextDate = utcDate(now).replaceAll('-', '');
    state.ghostSkippedDays = [{ date: day, reason: 'prior-rollup-pending' }];
    h.db.exec("DELETE FROM dale_trouble_scratch WHERE kind IN ('work','ghost-pending')");
    delete state.ghostPending;
    setControl(h, state);
  };
  const ticks = async (h: Harness, now: number, limit: number, done = () => h.available.has(rollupKey(rollupDate))) => {
    for (let i = 0; i < limit && !done(); i++) await h.start().step(now + i * MINUTE, 5000);
  };
  type RawMember = { method: string; stop?: string; mode?: string; status: string; receivedAt: number; text: string };
  const raw = (h: Harness, at: number, responses: RawMember[], padding?: string) => {
    const bytes = encode({ v: 1, source: 'NJ Transit BUSDV2', responses, padding }), zipped = new Uint8Array(gzipSync(bytes));
    const sha256 = sha(bytes), key = `raw/v1/${utcDate(at)}/busdv-poll/${at}-${sha256}.json.gz`;
    h.available.set(key, zipped);
    h.available.set(key + '.manifest.json', encode({ v: 1, feed: 'busdv-poll', receivedAt: at, count: 1, rawBytes: bytes.byteLength,
      gzipBytes: zipped.byteLength, sha256, gzipSHA256: sha(zipped), identical: 0, upstreamHeaderTimestamp: null }));
    return { key, rawBytes: bytes.byteLength, gzipBytes: zipped.byteLength };
  };
  const boardMember = (at: number, stop: string, rows: object[] = []): RawMember =>
    ({ method: 'getBusDV', stop, status: 'ok', receivedAt: at, text: JSON.stringify({ DVTrip: rows }) });
  const boardRow = (scheduled: string, vehicle = VEHICLE) => ({ public_route: '166', sched_dep_time: scheduled, vehicle_id: vehicle });
  const feedMember = (at: number, rows: object[]): RawMember =>
    ({ method: 'getVehicleLocations', mode: 'BUS', status: 'ok', receivedAt: at, text: JSON.stringify(rows) });
  const vehicle = (lat: number, id = VEHICLE, trip = TRIP) =>
    ({ VehicleID: id, VehicleRoute: '166', VehicleInternalTripNumber: trip, VehicleLat: lat, VehicleLong: 0 });
  const fillBoardWindow = (h: Harness, from: number, to: number, dayTime: string, neighbor?: string) => {
    const keys: string[] = [];
    for (let at = from; at <= to; at += 30_000) keys.push(raw(h, at, [
      boardMember(at, STOP, at === from + 5 * MINUTE ? [boardRow(dayTime, neighbor ? alternateBus : VEHICLE), ...(neighbor ? [boardRow(neighbor, alternateBus)] : [])] : []),
      boardMember(at, 'PABT'),
    ]).key);
    return keys;
  };

  it('rebuilds pruned boards to the same count and keeps the span across a restart', async () => {
    const baseline = replayHarness(), rebuilt = replayHarness();
    for (const h of [baseline, rebuilt]) {
      await old(h);
      h.seal(AT, batch(h.ds, AT, [], [], { census: [{ ...point(AT, date, 'other'), ...fix(AT, 0.6, VEHICLE, null), qualification: 'unmatched' }] }));
    }
    vi.spyOn(baseline.board, 'keeps').mockReturnValue(true);
    baseline.board.save([aBoard], AT);
    const originals = fillBoardWindow(rebuilt, AT - 60 * MINUTE, AT + 30 * MINUTE, '12/01/2026 08:10:00 AM');
    await ticks(rebuilt, oldNow, 12, () => !!rebuilt.control().ghostOld?.rebuilt);
    expect(rebuilt.control().ghostOld).toMatchObject({ rebuilt: { from: AT - 60 * MINUTE, to: AT + 30 * MINUTE, complete: true } });
    await ticks(rebuilt, oldNow + 15 * MINUTE, 20);
    await ticks(baseline, oldNow, 35);
    expect(await read(rebuilt)).toEqual(await read(baseline));
    expect((await read(rebuilt))?.trips[0]).toMatchObject({ bucket: 'moved' });
    expect(originals.every(key => rebuilt.available.has(key) && rebuilt.available.has(key + '.manifest.json'))).toBe(true);
    expect(rebuilt.bucket.put.mock.calls.map(([key]) => key)).toEqual([rollupKey(rollupDate)]);
  });

  it('takes its next step at once while the day moves, to the same count, and stops asking when it cannot move', async () => {
    const paced = replayHarness(), quick = replayHarness();
    for (const h of [paced, quick]) {
      await old(h);
      h.seal(AT, batch(h.ds, AT, [], [], { census: [{ ...point(AT, date, 'other'), ...fix(AT, 0.6, VEHICLE, null), qualification: 'unmatched' }] }));
      fillBoardWindow(h, AT - 60 * MINUTE, AT + 30 * MINUTE, '12/01/2026 08:10:00 AM');
    }
    await ticks(paced, oldNow, 40);
    const job = quick.start(), steps: number[] = [];
    for (let i = 0; i < 40 && !quick.available.has(rollupKey(rollupDate)); i++) {
      let ran = 1;
      while (await job.step(oldNow + i * MINUTE, 5000)) expect(++ran).toBeLessThan(60);
      steps.push(ran);
    }
    expect(await read(quick)).toEqual(await read(paced));
    expect(Math.max(...steps)).toBeGreaterThan(3);
    expect(steps.length).toBeLessThan(paced.control().ghostSteps / 2);

    // Nothing left to count: one look a minute, as before.
    let idle = 0;
    for (let i = 60; i < 70; i++) while (await job.step(oldNow + i * MINUTE, 5000)) idle++;
    expect(idle).toBeLessThan(3);

    const held = replayHarness();
    await old(held);
    await held.start().step(oldNow, 5000);
    const state = held.control();
    state.ghostB = TROUBLE_LIMITS.b;
    state.b = TROUBLE_LIMITS.b;
    setControl(held, state);
    const waiting = held.start();
    expect(await waiting.step(oldNow + MINUTE, 5000)).toBe(false);
    const lists = held.bucket.list.mock.calls.length;
    expect(await waiting.step(oldNow + MINUTE, 5000)).toBe(false);
    expect(held.bucket.list).toHaveBeenCalledTimes(lists);
  });

  it.each(['manifest', 'checksum', 'both objects'] as const)('retries an interrupted transaction and marks a %s loss partial without skipping a bundle', async loss => {
    const h = replayHarness();
    await old(h);
    h.seal(AT, batch(h.ds, AT));
    const keys = fillBoardWindow(h, AT - 60 * MINUTE, AT + 30 * MINUTE, '12/01/2026 08:10:00 AM');
    if (loss === 'manifest') h.available.delete(keys[33]! + '.manifest.json');
    else if (loss === 'checksum') h.available.set(keys[33]!, new Uint8Array([1, 2, 3]));
    else {
      h.available.delete(keys[33]!);
      h.available.delete(keys[33]! + '.manifest.json');
    }
    await ticks(h, oldNow, 4, () => !!h.control().ghostOld?.rebuild);
    const before = h.control().ghostOld.rebuild.cursor, original = h.storage.sql.exec;
    let interrupted = false;
    const exec = vi.spyOn(h.storage.sql, 'exec').mockImplementation((sql, ...args) => {
      if (!interrupted && sql.startsWith('INSERT INTO dale_trouble_control')
        && JSON.parse(String(args[1])).ghostOld?.rebuild?.cursor.after) {
        interrupted = true;
        throw new Error('synthetic interrupted transaction');
      }
      return original(sql, ...args);
    });
    try { await h.start().step(oldNow + 5 * MINUTE, 5000); } finally { exec.mockRestore(); }
    expect(interrupted).toBe(true);
    expect(h.control().ghostOld.rebuild.cursor).toEqual(before);
    expect(h.board.sightings(planned(), oldNow)).toHaveLength(0);
    await ticks(h, oldNow + 6 * MINUTE, 30);
    expect(h.board.sightings(planned(), oldNow)).toHaveLength(1);
    expect(await read(h)).toMatchObject({ boardCoverage: 'partial', trips: [{ bucket: 'boardNoGps' }, { bucket: 'neither' }] });
  });

  it('reports partial boards when an origin did not answer within the live interval', async () => {
    const h = replayHarness();
    await old(h);
    h.seal(AT, batch(h.ds, AT));
    for (let at = AT - 60 * MINUTE; at <= AT + 30 * MINUTE; at += 30_000) {
      raw(h, at, [boardMember(at, STOP)]);
    }
    await ticks(h, oldNow, 14, () => !!h.control().ghostOld?.rebuilt);
    expect(h.start().health(oldNow)).toMatchObject({ ghostOldProgress: { lastArchiveError: 'board-gap' } });
    await ticks(h, oldNow + 20 * MINUTE, 20);
    expect(await read(h)).toMatchObject({ boardCoverage: 'partial' });
  });

  it('certifies only the rebuilt span and only while its oldest rows are inside retention', () => {
    const h = replayHarness(), span = { from: AT - 60 * MINUTE, to: AT + 30 * MINUTE, complete: true };
    expect(h.board.coverage(planned(), oldNow, [], span)).toBe('complete');
    expect(h.board.coverage(ghostSchedule(h.ds, '20261202'), oldNow, [], span)).toBe('partial');
    expect(h.board.coverage(planned(), span.from + BOARD_KEEP_MS + 1, [], span)).toBe('partial');
  });

  it('includes a 35-minute neighbor across midnight and keeps its bus off the current trip', async () => {
    const ds = schedule(5 * 60), h = replayHarness(ds), start = dayWindow(date).start, departure = start + 5 * MINUTE;
    ds.trips = [ds.trips[0]!, { ...service(23 * 3600 + 30 * 60, 'synthetic-prior'), serviceId: 'previous' }];
    ds.calendars.calendar!.removed = ['20261130', '20261202'];
    ds.calendars.previous = { ...ds.calendars.calendar!, start: '20261130', end: '20261130', removed: [] };
    const seal = journalContext(ds, h);
    seal(start - 2 * MINUTE, batch(ds, start - 2 * MINUTE, [], [], {
      census: [{ ...point(start - 2 * MINUTE, date, 'unmatched', alternateBus), ...fix(start - 2 * MINUTE, 0.6, alternateBus, null), qualification: 'unmatched' }],
    }));
    seal(departure, batch(ds, departure));
    await old(h);
    fillBoardWindow(h, start - 90 * MINUTE, start + 35 * MINUTE, '12/01/2026 12:05:00 AM', '11/30/2026 11:30:00 PM');
    await ticks(h, oldNow, 40);
    expect(await read(h)).toMatchObject({ boardCoverage: 'complete', trips: [{ bucket: 'boardNoGps' }] });
  });

  it('counts every listing of a crowded quarter against the archive allowance', async () => {
    const h = replayHarness();
    await old(h);
    h.seal(AT, batch(h.ds, AT));
    fillBoardWindow(h, AT - 60 * MINUTE, AT + 30 * MINUTE, '12/01/2026 08:10:00 AM');
    await ticks(h, oldNow, 4, () => !!h.control().ghostOld?.rebuild);
    const list = h.bucket.list.getMockImplementation()!;
    h.bucket.list.mockImplementation(query => list({ ...query, limit: query.prefix.startsWith('raw/') ? 10 : query.limit }));
    const before = h.control(), worker = h.start();
    h.bucket.list.mockClear();
    await worker.step(oldNow + 5 * MINUTE, 5000);
    const listed = h.bucket.list.mock.calls.filter(([query]) => query.prefix.startsWith('raw/')).length;
    expect(listed).toBeGreaterThan(2);
    expect(h.control().a - before.a).toBeGreaterThanOrEqual(h.bucket.list.mock.calls.length);
    expect(h.control().ghostOld.rebuild.cursor).not.toEqual(before.ghostOld.rebuild.cursor);
  });

  it('saves a reported pack even when the place in the archive stays the same', async () => {
    const h = replayHarness();
    await old(h);
    h.seal(AT, batch(h.ds, AT));
    fillBoardWindow(h, AT - 60 * MINUTE, AT + 30 * MINUTE, '12/01/2026 08:10:00 AM');
    await ticks(h, oldNow, 4, () => !!h.control().ghostOld?.rebuild);
    const before = h.control().ghostOld.rebuild.cursor, bad = ['a'.repeat(64)];
    const step = vi.spyOn(GhostOriginals.prototype, 'step').mockImplementation(async (_range, cursor, _deadline, take) => {
      await take(AT, 'bundle-missing');
      return { done: false, processed: 1, cursor: { ...cursor, bad } };
    });
    try {
      await h.start().step(oldNow + 5 * MINUTE, 5000);
      expect(step).toHaveBeenCalled();
      expect(h.control().ghostOld.rebuild.cursor).toEqual({ ...before, bad });
    } finally { step.mockRestore(); }
  });

  it('keeps the cursor when write units are refused and advances past an oversized board', async () => {
    const h = replayHarness();
    await old(h);
    h.seal(AT, batch(h.ds, AT));
    const from = AT - 60 * MINUTE;
    fillBoardWindow(h, from, AT + 30 * MINUTE, '12/01/2026 08:10:00 AM');
    raw(h, from + 10_000, [boardMember(from + 10_000, STOP,
      Array.from({ length: 513 }, (_, i) => boardRow('12/01/2026 08:10:00 AM', 'SYNTH_ROW_' + i)))]);
    await ticks(h, oldNow, 4, () => !!h.control().ghostOld?.rebuild);
    const before = h.control().ghostOld.rebuild.cursor, reserve = h.journal.reserveSpareWrites.bind(h.journal);
    const debit = vi.spyOn(h.journal, 'reserveSpareWrites').mockImplementationOnce(reserve).mockReturnValue(false);
    const waiting = h.start();
    await waiting.step(oldNow + 5 * MINUTE, 5000);
    expect(waiting.health(oldNow + 5 * MINUTE)).toMatchObject({ ghostOldProgress: { phase: 'boards', allowance: 'database-writes' } });
    expect(h.control().ghostOld.rebuild.cursor).toEqual(before);
    expect(h.control().ghostOld.archiveFailures).toBeUndefined();
    debit.mockRestore();
    await ticks(h, oldNow + 6 * MINUTE, 30);
    expect(await read(h)).toMatchObject({ boardCoverage: 'partial', trips: [{ bucket: 'boardNoGps' }, { bucket: 'neither' }] });
    expect(h.board.sightings(planned(), oldNow)).toHaveLength(1);
  });

  it.each(['public day', 'old day'] as const)('asks for spare database writes again a minute later, not at the reset: %s', async kind => {
    const h = replayHarness();
    if (kind === 'old day') {
      await old(h);
      await ticks(h, oldNow, 4, () => !!h.control().ghostOld?.rebuild);
    } else await h.start().step(oldNow, 5000);
    const stopped = vi.fn(), at = oldNow + 5 * MINUTE;
    const job = new TransitTrouble(h.storage, h.journal, h.bucket, { ds: h.ds, board: h.board, archive: h.archive, bucket: h.bucket }, stopped);
    job.health(at);
    const reads = h.bucket.list.mock.calls.length + h.bucket.get.mock.calls.length;
    const before = JSON.stringify(h.control());
    const debit = vi.spyOn(h.journal, 'reserveSpareWrites').mockReturnValue(false);
    await job.step(at, 5000);
    // Only the public day's wait is a stopped job. An old day waiting its turn raises no limit warning (Neon on #569).
    if (kind === 'public day') {
      expect(job.health(at).reason).toBe('sql-budget');
      expect(stopped).toHaveBeenCalledWith('sql-budget', at);
    } else {
      expect(job.health(at)).toMatchObject({ reason: 'waiting', ghostOldProgress: { allowance: 'database-writes' } });
      expect(stopped).not.toHaveBeenCalled();
    }
    debit.mockRestore();
    // The same running job, a minute later the same UTC day.
    await job.step(at + MINUTE, 5000);
    expect(job.health(at + MINUTE).reason).not.toBe('sql-budget');
    expect(JSON.stringify(h.control())).not.toBe(before);
    expect(h.bucket.list.mock.calls.length + h.bucket.get.mock.calls.length).toBeGreaterThan(reads);
  });

  it.each([
    ['ghostSteps', TROUBLE_LIMITS.ghostSteps - 500, 'ghost-steps'],
    ['writes', TROUBLE_LIMITS.writes - 5500 - 1, 'database-writes'],
    ['a', TROUBLE_LIMITS.a - 1000 - 2, 'class-a'],
    ['b', TROUBLE_LIMITS.b - 35000 - 66, 'class-b'],
  ] as const)('reserves the newest day share of %s before the old day can read or step', async (field, used, allowance) => {
    const h = replayHarness(), beforeDue = east('00:05:00', '2026-12-14');
    await old(h, beforeDue);
    const due = h.control();
    due.nextDate = '20261213';
    setControl(h, due);
    await h.start().step(beforeDue, 5000);
    const state = h.control();
    state[field] = used;
    setControl(h, state);
    h.bucket.list.mockClear();
    const waiting = h.start();
    await waiting.step(beforeDue + MINUTE, 5000);
    expect(waiting.health(beforeDue + MINUTE)).toMatchObject({ ghostOldProgress: { allowance } });
    expect(h.bucket.list).not.toHaveBeenCalled();
    expect(h.control().ghostOld.probePreroll).toBeDefined();
    // The same running job counts the newest day, then goes on with the old one the same UTC day, not at the reset (Neon on #569).
    let at = beforeDue + 10 * MINUTE;
    for (; at < beforeDue + 35 * MINUTE && !h.available.has(rollupKey('2026-12-13')); at += MINUTE) await waiting.step(at, 5000);
    expect(await read(h, '2026-12-13')).toMatchObject({ version: 2 });
    for (const end = at + 5 * MINUTE; at < end; at += MINUTE) await waiting.step(at, 5000);
    expect(utcDate(at)).toBe(utcDate(beforeDue));
    expect(h.control().ghostOld?.probePreroll).toBeUndefined();
  });

  it.each([false, true])('an old job with a board cursor yields to two newer days, with scratch pressure %s', async pressure => {
    const h = replayHarness();
    await old(h);
    h.seal(AT, batch(h.ds, AT));
    fillBoardWindow(h, AT - 60 * MINUTE, AT + 30 * MINUTE, '12/01/2026 08:10:00 AM');
    await ticks(h, oldNow, 14, () => pressure ? !!h.control().ghostOld?.rebuilt : !!h.control().ghostOld?.rebuild?.cursor.after);
    const state = h.control(), span = state.ghostOld.rebuilt, cursor = state.ghostOld.rebuild?.cursor;
    expect(pressure ? span?.complete : cursor?.after).toBeTruthy();
    if (pressure) {
      // Simulate old replay occupying almost all shared scratch before foreground work arrives.
      state.ghostOldBytes = TROUBLE_LIMITS.scratch;
      setControl(h, state);
    }
    let now = oldNow + 20 * MINUTE;
    for (const day of ['2026-12-14', '2026-12-15']) {
      now = east('00:15:00', isoDate(addDays(day.replaceAll('-', ''), 1)));
      await ticks(h, now, 20, () => h.available.has(rollupKey(day)));
      expect(await read(h, day)).toMatchObject({ version: 2 });
      expect(h.control().ghostSkippedDays.map((d: {date: string}) => d.date)).toEqual([rollupDate]);
      expect(h.control().ghostOld.rebuilt).toEqual(span);
      expect(h.control().ghostOld.rebuild?.cursor).toEqual(cursor);
    }
    expect(!!h.control().ghostOldEvicted).toBe(pressure);
    h.bucket.get.mockClear();
    await ticks(h, now + 30 * MINUTE, 35);
    expect(await read(h)).toMatchObject({ boardCoverage: 'complete' });
    expect(h.bucket.get.mock.calls.some(([key]) => key.startsWith('raw/'))).toBe(!pressure);
  });

  it('discovers and migrates one v1 date per UTC day after skipped jobs', async () => {
    const h = replayHarness();
    await old(h);
    const state = h.control();
    state.ghostSkippedDays = [];
    setControl(h, state);
    vi.spyOn(h.board, 'keeps').mockReturnValue(true);
    for (const n of [1, 2]) {
      const value = day(n, 'neither'), { secondFeedRuns: _second, ...legacy } = value;
      legacy.trips = legacy.trips.map(({ key, scheduledAt, bucket }) => ({ key, scheduledAt, bucket }));
      h.available.set(rollupKey(value.date, 1), encode(legacy));
    }
    await ticks(h, oldNow, 30, () => false);
    expect(await read(h)).toMatchObject({ version: 2 });
    expect(await read(h, '2026-12-02')).toMatchObject({ version: 1 });
    const legacy = h.available.get(rollupKey(rollupDate, 1));
    await ticks(h, oldNow + 86_400_000, 40, () => h.available.has(rollupKey('2026-12-02')));
    expect(await read(h, '2026-12-02')).toMatchObject({ version: 2 });
    expect(h.available.get(rollupKey(rollupDate, 1))).toBe(legacy);
  });

  it.each([true, false])('a recount of a first count dropped after failed readbacks gets one more turn (archive back: %s)', async back => {
    const h = replayHarness();
    await old(h);
    const state = h.control();
    state.ghostSkippedDays = [];
    setControl(h, state);
    vi.spyOn(h.board, 'keeps').mockReturnValue(true);
    h.seal(AT, batch(h.ds, AT));
    const { secondFeedRuns: _second, ...legacy } = day(1, 'neither');
    legacy.trips = legacy.trips.map(({ key, scheduledAt, bucket }) => ({ key, scheduledAt, bucket }));
    h.available.set(rollupKey(rollupDate, 1), encode(legacy));
    const get = h.bucket.get.getMockImplementation()!;
    let broken = true, at = oldNow;
    h.bucket.get.mockImplementation(key => broken && h.available.has(key) && key === rollupKey(rollupDate) ? Promise.reject(new Error('synthetic readback failure')) : get(key));
    const compact = rollupDate.replaceAll('-', ''), dropped = () => h.control().ghostRecountsDropped?.[0];
    const run = async (until: () => boolean) => {
      for (let i = 0; i < 400 && !until(); i++) {
        await h.start().step(at, 5000);
        at = Math.max(at + MINUTE, h.control().ghostOld?.archiveRetryAt ?? 0);
      }
      expect(until()).toBe(true);
    };
    await run(() => !!dropped());
    const { againAt } = dropped();
    expect(h.control().ghostV2Dates ?? []).not.toContain(rollupDate);
    expect(againAt).toBeGreaterThan(at + 23 * 60 * MINUTE);
    await h.start().step(againAt - MINUTE, 5000);
    expect(h.control().ghostOld?.date).not.toBe(compact);
    broken = !back;
    at = againAt;
    await run(() => h.control().ghostOld?.date === compact);
    expect(h.start().health(at)).toMatchObject({ ghostOldDate: rollupDate, ghostOldSince: expect.any(Number) });
    if (back) {
      // The count that was saved all along joins the run history, and nothing is reported any more.
      await run(() => !!h.control().ghostV2Dates?.includes(rollupDate));
      expect(h.control().ghostRecountsDropped).toEqual([]);
      return;
    }
    await run(() => !h.control().ghostOld);
    expect(h.control().ghostRecountsDropped).toEqual([{ date: rollupDate, reason: 'archive-errors', at: expect.any(Number), againAt: 0 }]);
    for (let day = 1; day <= 3; day++) {
      await h.start().step(at + day * 24 * 60 * MINUTE, 5000);
      expect(h.control().ghostOld?.date).not.toBe(compact);
    }
  });

  it('reports a recount that was given up while the day keeps its first count', async () => {
    const h = replayHarness();
    await old(h);
    const state = h.control();
    state.ghostSkippedDays = [];
    setControl(h, state);
    // No saved original can be read for the boards, so the first count is the better one.
    vi.spyOn(h.board, 'keeps').mockReturnValue(false);
    const { secondFeedRuns: _second, ...legacy } = day(1, 'neither');
    legacy.trips = legacy.trips.map(({ key, scheduledAt, bucket }) => ({ key, scheduledAt, bucket }));
    h.available.set(rollupKey(rollupDate, 1), encode(legacy));
    await ticks(h, oldNow, 60, () => !!h.control().ghostRecountsDropped);
    expect(await read(h)).toMatchObject({ version: 1 });
    expect(h.start().health(oldNow)).toMatchObject({ ghostDaysSkipped: [], ghostOldDate: null,
      ghostRecountsDropped: [{ date: rollupDate, reason: 'archive-timeout', at: expect.any(Number) }] });
    expect(h.control().ghostRecountsDropped[0].at).toBeGreaterThanOrEqual(oldNow);
  });

  it('gives a try an older Worker left running a start time, so a stuck one is still reported', async () => {
    const h = replayHarness();
    await old(h);
    const state = h.control();
    Object.assign(state.ghostSkippedDays[0], { retriedAt: oldNow - MINUTE });
    state.ghostPending = { date: rollupDate.replaceAll('-', ''), backlog: false, rows: 0, unarchived: false };
    setControl(h, state);
    await ticks(h, oldNow, 1, () => !!h.control().ghostOld);
    expect(h.control().ghostPending).toBeUndefined();
    expect(h.start().health(oldNow)).toMatchObject({ ghostOldDate: rollupDate, ghostOldSince: oldNow });
  });

  it.each(['failed', 'filled'] as const)('recounts a day an older Worker already tried, once, when that try %s', async outcome => {
    const h = replayHarness();
    await old(h);
    vi.spyOn(h.board, 'keeps').mockReturnValue(true);
    h.seal(AT, batch(h.ds, AT));
    const state = h.control();
    Object.assign(state.ghostSkippedDays[0], { retriedAt: oldNow - MINUTE, ...(outcome === 'filled' ? { filled: true } : {}) });
    setControl(h, state);
    if (outcome === 'filled') {
      const { secondFeedRuns: _second, ...legacy } = day(1, 'neither');
      legacy.trips = legacy.trips.map(({ key, scheduledAt, bucket }) => ({ key, scheduledAt, bucket }));
      h.available.set(rollupKey(rollupDate, 1), encode(legacy));
    }
    await ticks(h, oldNow, 40);
    expect(await read(h)).toMatchObject({ version: 2 });
    await ticks(h, oldNow + 86_400_000, 20, () => false);
    expect(h.control().ghostOld).toBeUndefined();
    expect(h.bucket.put.mock.calls.filter(([key]) => key === rollupKey(rollupDate))).toHaveLength(1);
  });

  it.each([1, 2])('restarts history in date order with a Dec 24 version %i checkpoint', async version => {
    const h = replayHarness(), date8 = '2026-12-08', date24 = '2026-12-24', now = east('08:00:00', '2026-12-26');
    await old(h, now, date8);
    vi.spyOn(h.board, 'keeps').mockReturnValue(true);
    const newer = day(24, 'moved'), history: GhostRuns = {};
    if (version === 1) h.available.set(rollupKey(date24, 1), encode(makeGhostRollup(date24, planned(), 'complete', 'complete')));
    else h.available.set(rollupKey(date24), encode(newer));
    newer.trips[0]!.stopNames = ['Synthetic newer origin', 'Synthetic newer terminus'];
    appendGhostRuns(history, newer);
    if (version === 2) h.available.set(rollupKey(date24), encode(newer));
    const erased = { [JSON.stringify(['999', 1, 'x', 'y', '09:00', 'weekday'])]: '2026-12-07' };
    const checkpoint = { through: date24, ruleThrough: date24, ruleSince: date24, rule: version === 1 ? GHOST_MISS_RULE - 1 : GHOST_MISS_RULE, runs: history,
      ...(version === 2 ? { pending: erased } : {}) };
    h.db.prepare("INSERT INTO dale_trouble_scratch VALUES(?,'ghost-runs',0,?)").run(METHOD_VERSION, JSON.stringify(checkpoint));
    const state = h.control();
    state.ghostRunRows = 1; state.ghostRunBytes = encode(checkpoint).byteLength;
    if (version === 2) state.ghostV2Dates = [date24];
    setControl(h, state);
    await ticks(h, now, 30, () => h.available.has(rollupKey(date8)));
    if (version === 1) {
      expect(readGhostRuns(h.storage)).toMatchObject({ through: date8, rule: GHOST_MISS_RULE });
      const response = await readOwnerRoutes(h.bucket, h.ds, { route: '166', days: 1 }, east('08:00:00', '2026-12-25'), undefined, checkpoint);
      expect(await response.json()).toMatchObject({ days: [{ version: 1, label: 'Counted before the second feed' }],
        notCovered: [date24], oftenMissing: [], oftenMissingHistoryIncomplete: true });
    } else {
      expect(readGhostRuns(h.storage)).toEqual(checkpoint);
      expect(h.control().ghostRunRebuild).toBeDefined();
      await h.start().step(now + 35 * MINUTE, 5000);
      expect(h.control().ghostRunRebuild.through).toBe(date8);
      expect(readGhostRuns(h.storage)).toEqual(checkpoint);
      await h.start().step(now + 36 * MINUTE, 5000);
      // A run the replaced history erased may still hide a miss, so the owner page keeps saying so (Neon on #569).
      expect(readGhostRuns(h.storage)).toMatchObject({ through: date24, ruleSince: date8, pending: erased });
      const run = Object.values(readGhostRuns(h.storage)!.runs).find(run => run.key[1] === 0);
      expect(run).toMatchObject({ runs: [[date24, false], [date8, false]], stopNames: newer.trips[0]!.stopNames });
      expect(h.control().ghostSkippedDays).toEqual([]);
    }
  });

  it('keeps the active history through a new count saved while the shadow history catches up', async () => {
    const h = replayHarness(), date8 = '2026-12-08', date24 = '2026-12-24', date26 = '2026-12-26';
    const now = east('08:00:00', '2026-12-26');
    await old(h, now, date8);
    vi.spyOn(h.board, 'keeps').mockReturnValue(true);
    const newer = day(24, 'moved'), history: GhostRuns = {};
    h.available.set(rollupKey(date24), encode(newer));
    appendGhostRuns(history, newer);
    const active = { through: date24, ruleThrough: date24, ruleSince: date24, rule: GHOST_MISS_RULE, runs: history };
    h.db.prepare("INSERT INTO dale_trouble_scratch VALUES(?,'ghost-runs',0,?)").run(METHOD_VERSION, JSON.stringify(active));
    const state = h.control();
    state.ghostRunRows = 1; state.ghostRunBytes = encode(active).byteLength; state.ghostV2Dates = [date24];
    setControl(h, state);
    await ticks(h, now, 30, () => h.available.has(rollupKey(date8)));
    await h.start().step(now + 31 * MINUTE, 5000);
    expect(h.control().ghostRunRebuild.through).toBe(date8);

    const next = east('00:15:00', '2026-12-27');
    await ticks(h, next, 15, () => h.available.has(rollupKey(date26)));
    expect(readGhostRuns(h.storage)).toMatchObject({ through: date26, ruleSince: date24 });
    expect(h.control().ghostRunRebuild.through).toBe(date8);
    await ticks(h, next + 20 * MINUTE, 5, () => !h.control().ghostRunRebuild);
    expect(readGhostRuns(h.storage)).toMatchObject({ through: date26, ruleSince: date8 });
    const run = Object.values(readGhostRuns(h.storage)!.runs).find(run => run.key[1] === 0);
    // Dec 26 is a Saturday fixture and therefore a separate recurring key.
    expect(run?.runs.map(([day]) => day)).toEqual([date24, date8]);
    expect(Object.values(readGhostRuns(h.storage)!.runs).some(run => run.runs[0]?.[0] === date26)).toBe(true);
  });

  it('uses a movement from the first bundle after restart and lets main reports win by bus and trip', async () => {
    const ds = schedule(24 * 3600 + 10 * 60), h = replayHarness(ds);
    const base = east('00:00:00', '2026-12-02'), scheduled = base + 10 * MINUTE;
    ds.trips = [ds.trips[0]!, service(12 * 3600, 'synthetic-day'), service(24 * 3600 + 11 * 60, 'synthetic-duplicate'),
      service(24 * 3600 + 12 * 60, 'synthetic-block-bus'), service(24 * 3600 + 13 * 60, 'synthetic-block-trip'),
      service(24 * 3600 + 14 * 60, 'synthetic-main')];
    const seal = journalContext(ds, h), buses = ['SYNTH_DUPE_A', 'SYNTH_DUPE_B', 'SYNTH_REASSIGNED', 'SYNTH_OTHER', 'SYNTH_MAIN'];
    seal(AT, batch(ds, AT));
    for (let n = 0; n <= 23; n++) {
      const at = base - 2 * MINUTE + n * 30_000;
      const lat = n < 20 ? 0.00001 : 0.03;
      raw(h, at, [feedMember(at, [vehicle(lat), vehicle(lat, buses[0], 'synthetic-duplicate'), vehicle(lat, buses[1], 'synthetic-duplicate'),
        vehicle(lat, buses[2], 'synthetic-block-bus'), vehicle(lat, buses[3], 'synthetic-block-trip'), vehicle(lat, buses[4], 'synthetic-main')])]);
      if (n === 19 || n === 20) {
        const reports = [
          { ...point(at, date, 'synthetic-day', buses[2]), qualification: 'invalid-position-or-time' },
          { ...point(at, date, 'synthetic-block-trip', 'SYNTH_POSITIONLESS'), qualification: 'invalid-position-or-time' },
          { ...point(at, date, 'synthetic-main', buses[4]), lat: 0, lon: 0 },
        ];
        seal(at, batch(ds, at, [], [], { census: n === 19 ? reports : [] }));
      }
    }
    // There is real movement during the daytime too. The recount does not read those answers.
    const daytime = east('12:00:00');
    raw(h, daytime, [feedMember(daytime, [vehicle(0.01, 'SYNTH_DAY', 'synthetic-day')])]);
    raw(h, daytime + 30_000, [feedMember(daytime + 30_000, [vehicle(0.05, 'SYNTH_DAY', 'synthetic-day')])]);
    await ticks(h, scheduled + 55 * MINUTE, 35);
    expect(await read(h)).toMatchObject({ secondFeedRuns: 1, trips: [
      { bucket: 'moved', via: 'busdv2' }, { bucket: 'neither' }, { bucket: 'neither' },
      { bucket: 'neither' }, { bucket: 'neither' }, { bucket: 'gpsNotMoved' },
    ] });
    expect(h.bucket.get.mock.calls.filter(([key]) => key.startsWith('raw/')).every(([key]) => key.startsWith('raw/v1/2026-12-02/'))).toBe(true);
  });

  describe('when the second feed cannot be read for the newest day', () => {
    const now = east('01:10:00', '2026-12-02');
    const failRaw = (h: Harness) => {
      const list = h.bucket.list.getMockImplementation()!;
      h.bucket.list.mockImplementation(query => query.prefix.startsWith('raw/')
        ? Promise.reject(new Error('synthetic archive I/O failure')) : list(query));
    };
    const counted = async (h: Harness) => {
      expect(h.control().ghostSkippedDays ?? []).toEqual([]);
      expect(await read(h)).toMatchObject({ gpsCoverage: 'partial', secondFeedRuns: 0 });
    };

    it('gives up only the second feed after five failures, then counts the day', async () => {
      const ds = schedule(5 * 60), h = replayHarness(ds), first = east('00:03:00');
      h.seal(first, batch(ds, first));
      failRaw(h);
      await ticks(h, now, 60);
      await counted(h);
      expect(h.control().ghostPending).toBeUndefined();
    });

    it('waits for the next allowance, and never gives the feed up, when a crowded quarter needs a listing it cannot pay for', async () => {
      const ds = schedule(5 * 60), h = replayHarness(ds), first = east('00:03:00');
      h.seal(first, batch(ds, first));
      raw(h, first, [feedMember(first, [vehicle(0.0001, VEHICLE, TRIP)])]);
      raw(h, first + 30_000, [feedMember(first + 30_000, [vehicle(0.03, VEHICLE, TRIP)])]);
      const paid: boolean[] = [], failures: unknown[] = [], real = GhostOriginals.prototype.step;
      const step = vi.spyOn(GhostOriginals.prototype, 'step').mockImplementation(async function (this: GhostOriginals, range, cursor, deadline, take, listMore) {
        failures.push(h.control().ghostPending.archiveFailures);
        if (paid.length >= 8) return real.call(this, range, cursor, deadline, take, listMore);
        vi.spyOn(h.journal, 'reserveSpareWrites').mockReturnValueOnce(false);
        paid.push(listMore!());
        return { done: false, cursor, processed: 0, error: undefined };
      });
      try { await ticks(h, now, 90); } finally { step.mockRestore(); }
      expect(paid).toEqual(Array(8).fill(false));
      expect(failures.filter(count => count !== undefined)).toEqual([]);
      expect(await read(h)).toMatchObject({ secondFeedRuns: 1 });
    });

    it('counts the day when the saved schedule for the second feed is gone', async () => {
      const ds = schedule(5 * 60), h = replayHarness(ds), first = east('00:03:00');
      h.seal(first, batch(ds, first));
      const get = h.bucket.get.getMockImplementation()!;
      let list = 0;
      h.bucket.get.mockImplementation(async key => key.startsWith('v1/schedules/') && h.control().ghostPending && !h.control().ghostPending.replay && ++list ? null : get(key));
      await ticks(h, now, 60);
      expect(list).toBeGreaterThan(0);
      await counted(h);
    });
  });

  it('keeps main GPS when a fresh board join gives that run a main fix after second-feed replay', () => {
    const trips = planned(), second = planned();
    testFix(trips, AT, 0.1);
    testFix(second, AT, 0.9);
    trips[instance]!.secondGps = second[instance]!.gps;
    expect(makeGhostRollup(rollupDate, trips, 'complete', 'complete', 2)).toMatchObject({
      secondFeedRuns: 0, trips: [{ bucket: 'gpsNotMoved' }, { bucket: 'neither' }],
    });
  });

  it('walks both overnight ranges without opening the raw originals between them', async () => {
    const ds = schedule(5 * 60), h = replayHarness(ds);
    ds.trips = [ds.trips[0]!, service(24 * 3600 + 10 * 60, 'synthetic-late')];
    const seal = journalContext(ds, h);
    seal(AT, batch(ds, AT));
    const first = east('00:03:00'), last = east('00:10:00', '2026-12-02');
    for (const [at, named] of [[first, TRIP], [last, 'synthetic-late']] as const) {
      raw(h, at, [feedMember(at, [vehicle(0.0001, VEHICLE, named)])]);
      raw(h, at + 30_000, [feedMember(at + 30_000, [vehicle(0.03, VEHICLE, named)])]);
    }
    const midday = raw(h, AT, [feedMember(AT, [])]);
    await ticks(h, last + 55 * MINUTE, 35);
    expect(await read(h)).toMatchObject({ secondFeedRuns: 2, trips: [{ via: 'busdv2' }, { via: 'busdv2' }] });
    expect(h.bucket.get.mock.calls.flat()).not.toContain(midday.key);
  });

  it.each(['ghostPending', 'ghostOld'] as const)('waits for held BUSDV through the end of the second-feed range in %s', async slot => {
    const scheduled = east('23:50:00'), rangeEnd = scheduled + 30 * MINUTE + ARCHIVE_TURN_MS;
    let held = true;
    const heldBusDv = vi.fn((from: number, to: number) => held && from <= rangeEnd && to >= rangeEnd);
    const ds = schedule(23 * 3600 + 50 * 60), h = replayHarness(ds, heldBusDv);
    const now = slot === 'ghostOld' ? oldNow : east('01:10:00', '2026-12-02');
    if (slot === 'ghostOld') await old(h, now);
    h.seal(AT, batch(ds, AT));
    const step = vi.spyOn(GhostOriginals.prototype, 'step');
    try {
      await ticks(h, now, 35, () => heldBusDv.mock.results.some(result => result.value === true));
      expect(step.mock.calls.some(([range]) => range.to === rangeEnd)).toBe(false);
      expect(heldBusDv).toHaveBeenCalledWith(scheduled - 12 * MINUTE, rangeEnd);
      expect(h.control()[slot].secondDone).toBeUndefined();
      held = false;
      raw(h, scheduled, [feedMember(scheduled, [vehicle(0.0001)])]);
      raw(h, scheduled + 30_000, [feedMember(scheduled + 30_000, [vehicle(0.03)])]);
      await ticks(h, now + 36 * MINUTE, 35);
      expect((await read(h))?.secondFeedRuns).toBe(1);
    } finally { step.mockRestore(); }
  });

  it('never folds three v1 misses into the owner flags', async () => {
    const { bucket, available } = fakeR2();
    for (const n of [6, 7, 8]) {
      const value = day(n, 'boardNoGps'), { secondFeedRuns: _second, ...legacy } = value;
      legacy.trips = legacy.trips.map(({ key, scheduledAt, bucket }) => ({ key, scheduledAt, bucket }));
      available.set(rollupKey(value.date, 1), encode(legacy));
    }
    const result = await readOwnerRoutes(bucket, schedule(), { route: '166', days: 3 }, east('08:00:00', '2026-12-09'));
    expect(await result.json()).toMatchObject({ days: [{ version: 1 }, { version: 1 }, { version: 1 }],
      notCovered: ['2026-12-08', '2026-12-07', '2026-12-06'], oftenMissing: [] });
  });

  it('preserves public summaries and skipped dates while excluding the wrong Christmas trip names', async () => {
    const ds = schedule(24 * 3600 + 5 * 60), h = replayHarness(ds), now = east('02:00:00', '2026-12-26');
    ds.trips[0]!.serviceId = 'ORADELL-synthetic';
    ds.calendars['ORADELL-synthetic'] = ds.calendars.calendar!;
    const seal = journalContext(ds, h);
    const christmas = east('08:05:00', '2026-12-25');
    seal(christmas, batch(ds, christmas, [], [], { census: [{ ...point(christmas, '20261225'), lat: 0.03, lon: 0 }] }));
    await old(h, now);
    const state = h.control();
    state.nextDate = '20261225';
    state.ghostSkippedDays = ['2026-12-06', { date: '2026-12-08', reason: 'schedule-context-unavailable' }];
    setControl(h, state);
    await ticks(h, now, 30, () => h.available.has(rollupKey('2026-12-25')));
    expect(await read(h, '2026-12-25')).toMatchObject({ version: 2, trips: [{ key: ['166', 1, secondStop, STOP, '24:05', 'holiday'] }] });
    expect(await h.latest()).toBe('2026-12-25');
    expect(h.control().ghostSkippedDays).toEqual(state.ghostSkippedDays);
    expect(h.start().health(now).methodVersion).toBe(2);
  });
  it.each([['the same runs', ''], ['the same runs, compared by the old rule', 'compared'], ['other runs', 'runs'], ['no readable copy of the new schedule', 'copy']] as const)('a day an older Worker skipped for its schedule switch gets one more try: %s', async (_, differs) => {
    const after = schedule();
    after.meta.feedVersion = 'synthetic-switch';
    if (differs === 'runs') after.trips.pop();
    const h = replayHarness(), kept = new Set(h.available.keys()), sealNew = journalContext(after, h);
    if (differs === 'copy') for (const key of h.available.keys()) if (!kept.has(key)) h.available.delete(key);
    await old(h);
    const skipped = { date: rollupDate, reason: 'schedule-context-unavailable', at: nextMorning, retriedAt: nextMorning, recounted: true,
      ...(differs === 'compared' ? { schedulesCompared: true } : {}) };
    setControl(h, { ...h.control(), ghostSkippedDays: [skipped] });
    h.seal(AT, batch(h.ds, AT, [], [], { census: [{ ...point(AT), ...fix(AT, 0) }] }));
    sealNew(AT + MINUTE, batch(after, AT + MINUTE, [], [], { census: [{ ...point(AT + MINUTE), ...fix(AT + MINUTE, 0.9) }] }));
    const day = () => h.control().ghostSkippedDays?.find((day: { date: string }) => day.date === rollupDate);
    await ticks(h, oldNow, 40, () => h.available.has(rollupKey(rollupDate)) || day()?.schedulesCompared === 2 && !h.control().ghostOld);
    if (!differs || differs === 'compared') {
      expect((await read(h))?.trips.find(trip => trip.bucket === 'moved')).toMatchObject({ scheduledAt: AT });
      return;
    }
    expect(day()).toMatchObject({ reason: 'schedule-context-unavailable', schedulesCompared: 2 });
    const { at } = day();
    await ticks(h, oldNow + 60 * MINUTE, 20);
    expect(day().at).toBe(at);
    expect(h.available.has(rollupKey(rollupDate))).toBe(false);
  });
  it('waits 1, 2, 4, 8 and 16 minutes after consecutive archive errors, then gives up', async () => {
    const h = replayHarness();
    await old(h);
    h.seal(AT, batch(h.ds, AT));
    await ticks(h, oldNow, 4, () => !!h.control().ghostOld?.rebuild);
    const list = h.bucket.list.getMockImplementation()!;
    h.bucket.list.mockImplementation(query => query.prefix.startsWith('raw/')
      ? Promise.reject(new Error('synthetic archive I/O failure')) : list(query));
    const at = oldNow + 5 * MINUTE;
    let elapsed = 0;
    for (const [index, delay] of [1, 2, 4, 8, 16].entries()) {
      const time = at + elapsed * MINUTE;
      await h.start().step(time, 5000);
      expect(h.control().ghostOld).toMatchObject({ archiveFailures: index + 1, archiveRetryAt: time + delay * MINUTE, issue: 'archive-retry' });
      if (delay > 1) {
        const before = h.bucket.list.mock.calls.length;
        await h.start().step(time + MINUTE, 5000);
        expect(h.bucket.list.mock.calls.length).toBe(before);
      }
      elapsed += delay;
    }
    await h.start().step(at + elapsed * MINUTE, 5000);
    expect(h.control().ghostOld).toBeUndefined();
    expect(h.control().ghostSkippedDays).toMatchObject([{ date: rollupDate, reason: 'archive-errors' }]);
  });

  it.each([[7, true], [10, false]] as const)('after %i failed readbacks of a count that may be saved, the day is still being read: %s', async (failures, kept) => {
    const h = replayHarness();
    await old(h);
    vi.spyOn(h.board, 'keeps').mockReturnValue(true);
    h.seal(AT, batch(h.ds, AT));
    const get = h.bucket.get.getMockImplementation()!;
    let broken = true;
    h.bucket.get.mockImplementation(key => broken && h.available.has(key) && key === rollupKey(rollupDate) ? Promise.reject(new Error('synthetic readback failure')) : get(key));
    let at = oldNow;
    for (let i = 0; i < 200 && (h.control().ghostOld?.archiveFailures ?? 0) < failures; i++) {
      await h.start().step(at, 5000);
      at = Math.max(at + MINUTE, h.control().ghostOld?.archiveRetryAt ?? 0);
    }
    expect(h.available.has(rollupKey(rollupDate))).toBe(true);
    // Nothing was missing from the second feed, so its failures are the archive's and the day is not marked partial.
    expect(h.control().ghostOld).toMatchObject({ secondDone: true, archivePutAttempted: true });
    expect(h.control().ghostOld.secondPartial).toBeUndefined();
    broken = !kept;
    // The last waits run into the next day, whose own count goes first.
    await ticks(h, at, 40, () => !h.control().ghostOld);
    expect(h.control().ghostOld).toBeUndefined();
    if (kept) expect(h.control().ghostV2Dates).toEqual([rollupDate]);
    else expect(h.control().ghostSkippedDays).toContainEqual(expect.objectContaining({ date: rollupDate, reason: 'archive-errors' }));
  });

  it.each([true, false])('a day dropped after failed readbacks gets one more turn a day later (archive back: %s)', async back => {
    const h = replayHarness();
    await old(h);
    vi.spyOn(h.board, 'keeps').mockReturnValue(true);
    h.seal(AT, batch(h.ds, AT));
    const get = h.bucket.get.getMockImplementation()!;
    let broken = true;
    h.bucket.get.mockImplementation(key => broken && h.available.has(key) && key === rollupKey(rollupDate) ? Promise.reject(new Error('synthetic readback failure')) : get(key));
    const skipped = () => (h.control().ghostSkippedDays ?? []).find((day: { date: string }) => day.date === rollupDate);
    let at = oldNow;
    const run = async (until: () => boolean) => {
      for (let i = 0; i < 400 && !until(); i++) {
        await h.start().step(at, 5000);
        at = Math.max(at + MINUTE, h.control().ghostOld?.archiveRetryAt ?? 0);
      }
      expect(until()).toBe(true);
    };
    await run(() => skipped()?.reason === 'archive-errors');
    const { againAt } = skipped();
    expect(againAt).toBeGreaterThan(at + 23 * 60 * MINUTE);
    expect(h.start().health(at)).toMatchObject({ ghostDaysSkipped: [expect.objectContaining({ date: rollupDate, againAt })] });
    // Not before its time, so an archive that is still down is not asked all day long.
    await h.start().step(againAt - MINUTE, 5000);
    expect(h.control().ghostOld?.date).not.toBe(rollupDate.replaceAll('-', ''));
    broken = !back;
    at = againAt;
    await run(() => h.control().ghostOld?.date === rollupDate.replaceAll('-', ''));
    if (back) {
      await run(() => !!h.control().ghostV2Dates?.includes(rollupDate));
      return;
    }
    await run(() => !h.control().ghostOld && skipped()?.reason === 'archive-errors');
    expect(skipped().againAt).toBe(0);
    // The time it was given up for good, which the real-data check goes by, not the day it counts.
    expect(skipped().at).toBeGreaterThanOrEqual(againAt);
    expect(h.start().health(at)).toMatchObject({ ghostDaysSkipped: [{ date: rollupDate, reason: 'archive-errors', at: skipped().at }] });
    for (let day = 1; day <= 3; day++) {
      await h.start().step(at + day * 24 * 60 * MINUTE, 5000);
      expect(h.control().ghostOld?.date).not.toBe(rollupDate.replaceAll('-', ''));
    }
  });

  it('starts the public day while a second-feed retry waits out its backoff', async () => {
    const ds = schedule(5 * 60), h = replayHarness(ds), first = east('00:03:00');
    h.seal(first, batch(ds, first));
    await h.start().step(nextMorning, 5000);
    await ticks(h, east('01:10:00', '2026-12-02'), 40, () => !!h.control().ghostPending && !h.control().ghostPending.replay);
    const state = h.control(), behind = east('00:15:00', '2026-12-03');
    expect(state.nextDate).toBe('20261202');
    Object.assign(state.ghostPending, { archiveFailures: 5, archiveRetryAt: behind + 16 * MINUTE });
    setControl(h, state);
    await h.start().step(behind, 5000);
    expect(h.control().ghostPending).toMatchObject({ date, archiveFailures: 5 });
    expect(h.control().job?.date).toBe('20261202');
  });

  it('starts the public day while a second-feed read waits for its pack', async () => {
    const ds = schedule(5 * 60), h = replayHarness(ds, () => true), first = east('00:03:00');
    h.seal(first, batch(ds, first));
    await h.start().step(nextMorning, 5000);
    await ticks(h, east('01:10:00', '2026-12-02'), 40, () => !!h.control().ghostPending && !h.control().ghostPending.replay);
    expect(h.control().nextDate).toBe('20261202');
    expect(h.control().ghostPending.secondDone).toBeUndefined();
    await h.start().step(east('00:15:00', '2026-12-03'), 5000);
    expect(h.control().ghostPending).toMatchObject({ date });
    expect(h.control().job?.date).toBe('20261202');
  });

  describe('a saved count the run-history rebuild cannot read', () => {
    const dates = ['2026-12-08', '2026-12-10', '2026-12-24'] as const, now = east('08:00:00', '2026-12-26');
    const rebuilding = async (saved: readonly string[]) => {
      const h = replayHarness();
      await old(h, now, saved[0]);
      const state = h.control();
      Object.assign(state, { ghostSkippedDays: [], ghostV2Dates: saved, ghostRunRebuild: { rows: 0, bytes: 0 }, ghostV1On: utcDate(now) });
      setControl(h, state);
      for (const date of saved) h.available.set(rollupKey(date), encode(day(Number(date.slice(8)), 'moved')));
      return h;
    };

    it.each([['gone', 1], ['not JSON', 1], ['another day', 1], ['gone', 2], ['empty', 2]] as const)('leaves out a %s file at place %i and finishes with the others', async (kind, place) => {
      const h = await rebuilding(dates), bad = dates[place], good = dates.filter(date => date !== bad);
      if (kind === 'gone') h.available.delete(rollupKey(bad));
      else h.available.set(rollupKey(bad), kind === 'not JSON' ? new Uint8Array([0xff, 0x7b]) : kind === 'empty' ? new Uint8Array() : encode(day(8, 'moved')));
      await ticks(h, now, 12, () => !h.control().ghostRunRebuild);
      expect(h.control().ghostRunRebuild).toBeUndefined();
      expect(h.control().ghostV2Dates).toEqual(good);
      expect(h.control().ghostSkippedDays).toEqual([{ date: bad, reason: 'rollup-invalid', at: expect.any(Number) }]);
      const history = readGhostRuns(h.storage)!;
      expect(history).toMatchObject({ through: good.at(-1), ruleSince: good[0] });
      expect(Object.values(history.runs).find(run => run.key[1] === 0)?.runs.map(([date]) => date)).toEqual([...good].reverse());
    });

    it('ends the rebuild when no readable count is left', async () => {
      const h = await rebuilding(['2026-12-08']);
      h.available.delete(rollupKey('2026-12-08'));
      await h.start().step(now, 5000);
      expect(h.control()).toMatchObject({ ghostV2Dates: [], ghostSkippedDays: [{ date: '2026-12-08', reason: 'rollup-invalid' }] });
      expect(h.control().ghostRunRebuild).toBeUndefined();
    });

    it('keeps the day when only the read failed', async () => {
      const h = await rebuilding(dates), get = h.bucket.get.getMockImplementation()!;
      let broken = true;
      h.bucket.get.mockImplementation(key => broken && key === rollupKey(dates[1]) ? Promise.reject(new Error('synthetic read failure')) : get(key));
      await ticks(h, now, 10, () => false);
      expect(h.control()).toMatchObject({ ghostV2Dates: dates, ghostSkippedDays: [], ghostRunRebuild: { through: dates[0] } });
      broken = false;
      await ticks(h, now + 10 * MINUTE, 5, () => !h.control().ghostRunRebuild);
      expect(readGhostRuns(h.storage)).toMatchObject({ through: dates[2], ruleSince: dates[0] });
    });
  });

  it('a rebuilt board keeps the first sighting and a direction named later, like the live index', () => {
    const live = replayHarness(), rebuilt = replayHarness();
    const rows = [{ ...aBoard }, { ...aBoard, direction: 1 as const, seenAt: AT }, { ...aBoard, direction: null, seenAt: AT + MINUTE }];
    for (const row of rows) expect(live.board.save([row], AT)).toBe('saved');
    expect(rebuilt.board.save(rows, AT, { reserve: () => true, checkpoint: () => {} })).toBe('saved');
    const read = (h: Harness) => h.db.prepare('SELECT * FROM dale_ghost_board').all();
    expect(read(rebuilt)).toEqual(read(live));
    expect(read(rebuilt)).toMatchObject([{ direction: 1, first_seen: AT - MINUTE }]);
  });

  it('moves an old retry saved in the previous Worker slot without losing its replay checkpoint', async () => {
    const h = replayHarness();
    await old(h);
    vi.spyOn(h.board, 'keeps').mockReturnValue(true);
    h.seal(AT, batch(h.ds, AT));
    await ticks(h, oldNow, 5, () => !!h.control().ghostOld?.replay);
    const state = h.control(), pending = state.ghostOld;
    h.db.exec("UPDATE dale_trouble_scratch SET kind='ghost-pending' WHERE kind='ghost-old'");
    state.ghostPending = pending;
    delete state.ghostOld;
    delete state.ghostOldRows;
    delete state.ghostOldBytes;
    setControl(h, state);
    const before = h.bucket.put.mock.calls.length;
    await h.start().step(oldNow + 10 * MINUTE, 5000);
    expect(h.control().ghostPending).toBeUndefined();
    expect(h.control().ghostOld).toMatchObject({ date });
    await ticks(h, oldNow + 11 * MINUTE, 20);
    expect(h.control().ghostPending).toBeUndefined();
    expect(h.control().ghostOld).toBeUndefined();
    expect(h.bucket.put.mock.calls.slice(before).map(([key]) => key)).toEqual([rollupKey(rollupDate)]);
  });

  it('measures a full-size synthetic service day against the existing caps', async () => {
    const ds = schedule(), h = replayHarness(ds), window = dayWindow(date);
    // 856 scheduled runs, one original per 30 seconds, about 700 KB per raw bundle and 168 KB per tidy poll.
    ds.trips = Array.from({ length: 856 }, (_, i) => service(5 * 60 + i * 101, 'synthetic-run-' + i));
    ds.calendars.calendar!.start = date;
    ds.calendars.calendar!.end = date;
    const rawPad = 'x'.repeat(699_600), tidyPad = 'x'.repeat(167_600), seal = journalContext(ds, h);
    const rawFrom = window.start - 55 * MINUTE, rawTo = window.start + (5 * 60 + 855 * 101) * 1000 + 30 * MINUTE;
    let rawBytes = 0, gzipBytes = 0, tidyBytes = 0, originals = 0, tripIndex = 0;
    const boardTime = (seconds: number) => {
      const instant = new Date(Date.UTC(2026, 11, 1) + seconds * 1000).toISOString();
      const hour = Number(instant.slice(11, 13));
      return `${instant.slice(5, 7)}/${instant.slice(8, 10)}/2026 ${String(hour % 12 || 12).padStart(2, '0')}:${instant.slice(14, 19)} ${hour < 12 ? 'AM' : 'PM'}`;
    };
    for (let at = rawFrom; at <= rawTo + 30_000; at += 30_000) {
      const next = ds.trips[tripIndex]?.times[0], rows = [];
      if (next !== undefined && at >= window.start + (next - 600) * 1000) {
        for (let i = 0; i < 3; i++) rows.push(boardRow(boardTime(next), `SYNTH_BOARD_${tripIndex}_${i}`));
        tripIndex++;
      }
      const saved = raw(h, at, [boardMember(at, STOP, rows), feedMember(at, [])], rawPad);
      rawBytes += saved.rawBytes; gzipBytes += saved.gzipBytes; originals++;
      if (at < window.start - 45 * MINUTE) continue;
      const tidy = seal(at, batch(ds, at, [], [], { pad: tidyPad } as Partial<TroubleBatch>));
      const info = JSON.parse(new TextDecoder().decode(h.available.get(tidy.manifest)));
      tidyBytes += info.rawBytes;
    }
    await old(h);
    // The public summary is caught up. Its newest v2 count has already been written on this UTC date.
    const state = h.control();
    state.ghostNewestCounted = '2026-12-13';
    setControl(h, state);
    // Run continuously within one UTC day and restart the Worker repeatedly along the way.
    let turns = 0, oldBoards = 0, replay = 0, second = 0, lastSteps = 0;
    let job = h.start();
    for (; turns < 800 && !h.available.has(rollupKey(rollupDate)); turns++) {
      if (turns % 23 === 0) job = h.start();
      const prior = h.control().ghostOld;
      await job.step(oldNow + turns * MINUTE, 5000);
      const steps = h.control().ghostSteps ?? 0;
      if (prior?.rebuild) oldBoards += steps - lastSteps;
      else if (prior?.replay) replay += steps - lastSteps;
      else if (prior && !prior.probePreroll && !prior.secondDone) second += steps - lastSteps;
      lastSteps = steps;
    }
    const result = await read(h);
    expect(result).toMatchObject({ version: 2, boardCoverage: 'complete', secondFeedRuns: 0 });
    expect(result?.trips).toHaveLength(856);
    const measured = h.control();
    expect(measured.ghostSteps).toBeLessThanOrEqual(TROUBLE_LIMITS.ghostSteps);
    expect(measured.writes).toBeLessThanOrEqual(TROUBLE_LIMITS.writes);
    expect(measured.a).toBeLessThanOrEqual(TROUBLE_LIMITS.a);
    expect(measured.b).toBeLessThanOrEqual(TROUBLE_LIMITS.b);
    const boardRows = h.db.prepare('SELECT COUNT(*) AS n FROM dale_ghost_board').get()!.n;
    expect(boardRows).toBe(3 * 856);
    // Fixed counters only. This output records local measurements for the task summary.
    console.info('Synthetic recount measurement', { originals, rawBytes, gzipBytes, tidyBytes, boardRows, turns, oldBoards, replay, second,
      steps: measured.ghostSteps, writes: measured.writes, classA: measured.a, classB: measured.b,
      scratchBytes: measured.scratchPeak.bytes, rollupBytes: h.available.get(rollupKey(rollupDate))!.byteLength });
  }, 120_000);

});
