import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { ESTIMATE_MIN_CHECKED, parseStats, STATS_ESTIMATES_ACCEPT, STATS_TRAINS_ACCEPT, YESTERDAY_ROUTES, type TerminalStats } from '../../src/domain/stats';
import { railLines } from '../../src/domain/railLines';
import { createTrainLatenessState, finishTrainDay, type TrainDayRow } from '../../src/domain/trainLateness';
import { FLEET2_PATH, FLEET3_PATH, FLEET_START_PATH, FLEET_CACHE_S, FLEET_SOURCE, FLEET_TRAIN_SOURCE, FLEET_MAX_AGE_MS, FLEET_PATH, readFleet, readFleet2 } from '../../src/domain/fleet';
import { LIVE_ANSWERED_AT_HEADER } from '../../src/domain/serverClock';
import { LIVE_PATH, LIVE_PATH_SOURCE, parseLivePath, type LivePathReading } from '../../src/domain/livePath';
import { LIVE_TRAINS_PATH, LIVE_TRAINS_SOURCE, parseLiveTrains } from '../../src/domain/liveTrains';
import { createFeedClass, createRouter } from '../../worker/service';
import { DATABASE_HEADROOM_BYTES } from '../../worker/arrival-confidence';
import { StatsStore } from '../../worker/stats-store';
import { TRAIN_LATENESS_METHOD } from '../../worker/train-lateness';
import { HistoryJournal } from '../../worker/history-journal';
import { PATH_CHECKPOINT_KEY as PATH_KEY, type SavedReading } from '../../worker/latest-readings';
import { GHOST_BUCKETS, GHOST_MISS_RULE, TROUBLE_ROUTES, type GhostRollup, type TripKey } from '../../worker/ghost-rollup';
import { rollupKey } from '../../worker/owner-routes';
import { METHOD_VERSION, updateSummary } from '../../worker/transit-trouble-summary';
import type { DayReport } from '../../worker/transit-trouble-reducer';
import { binaryFeed, liveDataset as ds } from '../helpers/liveBus';
import { bus, giveAnswer, STATS_NOW } from '../helpers/stats';

// Tests count their own days; the days recounted from the originals are added only where a test needs them.
const recounted = vi.hoisted((): [string, number, number][] => []);
vi.mock('../../worker/stats-recount', () => ({ RECOUNTED_DAYS: recounted }));

const databases: DatabaseSync[] = [];
const TRAIN_UPDATES_KEY = 'live-trains-v1';
const PATH_AT = STATS_NOW - 76_000;
const pathFixture = (headSign = 'Hoboken', at = PATH_AT) => JSON.stringify({
  results: [{ consideredStation: '33S', destinations: [{ label: 'ToNJ', messages: [
    { target: 'HOB', headSign, secondsToArrival: '123', lastUpdated: new Date(at).toISOString(), arrivalTimeMessage: '2 min',
      lineColor: 'test color', vehicleId: 'private fixture id' },
    { target: 'JSQ', headSign: 'Journal Square', secondsToArrival: '10', lastUpdated: new Date(at).toISOString() },
  ] }] }],
});
afterEach(() => { recounted.length = 0; vi.restoreAllMocks(); for (const db of databases.splice(0)) db.close(); });

function harness(start = STATS_NOW, railEnabled = false, trafficEnabled = false, troubleEnabled = true) {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const values = new Map<string, unknown>(), objects = new Map<string, ArrayBuffer>(), upstream: string[] = [];
  let alarm: number | null = null, now = start, failStatsPut = false, failStatsGet = false, failGhostRead = false, failTroubleRead = false;
  let count = 1, lon = 0.1, railInBus = false, mainBuses = 0;
  let railAnswer: 'train' | 'garbage' | 'failed' | 'empty' = 'train', busFails = false;
  let trainUpdate: 'empty' | 'train' | 'garbage' | 'failed' = 'empty', trainFeedAt: number | undefined;
  let pathText: string | null = pathFixture(), failPathPut = false;
  let onTrainUpdatesPut: (() => Promise<void>) | undefined;
  let onStatsPut: (() => Promise<void>) | undefined;
  const dayInserts: string[] = [];
  const put = vi.fn(async (key: string, data: unknown) => {
    if (key === 'stats-v1') {
      await onStatsPut?.();
      if (failStatsPut) throw new Error('fixture put refused');
    }
    if (key === TRAIN_UPDATES_KEY) await onTrainUpdatesPut?.();
    if (key === PATH_KEY && failPathPut) throw new Error('fixture PATH put refused');
    values.set(key, structuredClone(data));
  });
  const get = vi.fn(async (key: string) => {
    if (key.startsWith('rollups/') && failGhostRead) throw new Error('fixture ghost read refused');
    const data = objects.get(key);
    return data ? { size: data.byteLength, arrayBuffer: async () => data.slice(0) } : null;
  });
  const storage = {
    sql: { get databaseSize() { return 64_000; }, exec(query: string, ...parameters: (string | number | null)[]) {
      if (query.startsWith('SELECT body FROM dale_trouble_days') && failTroubleRead) throw new Error('fixture trouble read refused');
      if (query.startsWith('INSERT INTO dale_stats_days(')) dayInserts.push(String(parameters[0]));
      const rows = db.prepare(query).all(...parameters);
      return { toArray: () => rows };
    } },
    transactionSync<T>(fn: () => T): T {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    get: async <T,>(key: string) => {
      if (key === 'stats-v1' && failStatsGet) throw new Error('fixture checkpoint read refused');
      return structuredClone(values.get(key)) as T | undefined;
    }, put,
    getAlarm: async () => alarm, setAlarm: vi.fn(async (at: number) => { alarm = at; }),
    deleteAlarm: vi.fn(async () => { alarm = null; }),
  };
  const bucket = { get, put: async (key: string, bytes: ArrayBuffer) => { if (!objects.has(key)) objects.set(key, bytes.slice(0)); } };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const target = new URL(String(url)), method = target.pathname.split('/').pop()!;
    upstream.push(method);
    if (method === 'ridepath.json') return pathText === null ? new Response(null, { status: 500 }) : new Response(pathText);
    if (method === 'crossingtimesapi.json') return Response.json([{ crossingDisplayName: 'Test Crossing', routeTravelTime: 12 + (now - start) / 60_000 }]);
    if (method === 'everbridge' || method === 'incidents') return Response.json({ data: [] });
    if (method.endsWith('.xml') || method.startsWith('RSS')) return new Response('<rss><channel></channel></rss>');
    if (method === 'authenticateUser') return Response.json({ Authenticated: 'True', UserToken: 'synthetic-token' });
    if (railEnabled && target.pathname.startsWith('/api/GTFSRT/')) {
      if (method === 'getToken') return Response.json({ Authenticated: 'True', UserToken: 'synthetic-rail-token' });
      if (method === 'getVehiclePositions' && railAnswer === 'failed') return new Response(null, { status: 500 });
      if (method === 'getVehiclePositions' && railAnswer === 'garbage') return new Response(Uint8Array.of(255));
      if (method === 'getTripUpdates') {
        if (trainUpdate === 'failed') return new Response(null, { status: 500 });
        if (trainUpdate === 'garbage') return new Response(Uint8Array.of(255));
        const feedAt = trainFeedAt ?? now;
        return new Response(new Uint8Array(binaryFeed(trainUpdate === 'empty' ? [] : [{
          id: '00991', tripUpdate: { trip: { routeId: '14', startDate: '20261207', tripId: 'private-trip' },
            vehicle: { id: 'private-train' }, stopTimeUpdate: [{ stopId: '913', departure: { time: feedAt / 1000 + 300, delay: 45 } }] },
        }], { timestamp: feedAt / 1000 })).buffer);
      }
      const entity = method === 'getVehiclePositions' && railAnswer === 'train' ? [{ id: 'synthetic-entity', vehicle: {
        trip: { routeId: '14' }, timestamp: now / 1000 - 40, position: { latitude: 0.25, longitude: -0.5 }, vehicle: { id: 'synthetic-train-id' },
      } }] : [];
      return new Response(new Uint8Array(binaryFeed(entity, { timestamp: now / 1000 })).buffer);
    }
    if (method === 'getVehicleLocations') {
      if (busFails) return new Response(null, { status: 500 });
      if (!(init?.body instanceof FormData)) throw new Error('expected a BUS form');
      const isBus = init.body.get('mode') === 'BUS';
      const rows = Array.from({ length: isBus ? count : 10 }, (_, n) => bus(String(98132300 + n), lon));
      if (isBus && railInBus) rows.push(bus('fixture-rail-17', lon, 0, 'HBLR'));
      return Response.json(rows);
    }
    if (method === 'getVehiclePositions' || method === 'getTripUpdates') {
      return new Response(new Uint8Array(binaryFeed(method === 'getTripUpdates' ? [] : Array.from({ length: mainBuses }, (_, n) => ({
        id: `main-${n}`, vehicle: { trip: { routeId: '165' }, vehicle: { id: String(98132300 + n) }, timestamp: now / 1000 - 20, position: { latitude: 0, longitude: lon } },
      })), { timestamp: now / 1000 })).buffer);
    }
    return Response.json([]);
  };
  const Feed = createFeedClass(ds, fetch, () => now), router = createRouter(ds);
  let demandWork: Promise<unknown> | undefined;
  const ctx = {
    storage, blockConcurrencyWhile: async <T,>(fn: () => Promise<T>) => fn(),
    waitUntil: (work: Promise<unknown>) => { demandWork = work; },
  };
  const env = {
    HISTORY_COLLECTION: 'enabled', RAW_ARCHIVE: 'enabled', BUSDV_RAW: 'enabled', TRANSIT_TROUBLE: troubleEnabled ? 'on' : 'off',
    ...(railEnabled ? { RAIL_GTFSRT_RAW: 'enabled' } : {}),
    ...(trafficEnabled ? { TRAFFIC_RAW: 'enabled' } : {}),
    NJT_API_USERNAME: 'synthetic', NJT_API_PASSWORD: 'synthetic', HISTORY_ARCHIVE: bucket,
    PUBLIC_READS: { limit: vi.fn(async () => ({ success: true })) },
    FEED: { idFromName: () => 'one', get: () => actor },
  };
  let actor = new Feed(ctx, env);
  const request = (path = '/v1/stats', method = 'GET', accept = '*/*') => router.fetch(new Request(`https://worker.invalid${path}`,
    { method, headers: { origin: 'https://jwchr.github.io', 'cf-connecting-ip': '192.0.2.1', accept } }), env);
  const json = async () => {
    const response = await request();
    expect(response.status).toBe(200);
    return response.json();
  };
  return { db, storage, bucket, upstream, get, put, objects, request, json, dayInserts, rateLimit: env.PUBLIC_READS.limit,
    finishDemand: async () => { await demandWork; },
    checkpoint: async () => JSON.parse((await storage.get<{ tally: string }>('stats-v1'))!.tally),
    time: (at: number) => { now = at; }, count: (n: number) => { count = n; },
    fix: (longitude: number) => { lon = longitude; },
    includeRailInBus: () => { railInBus = true; },
    railAnswer: (answer: typeof railAnswer) => { railAnswer = answer; },
    trainUpdate: (answer: typeof trainUpdate, at?: number) => { trainUpdate = answer; trainFeedAt = at; },
    pathAnswer: (answer: string | null) => { pathText = answer; },
    failPathSave: () => { failPathPut = true; },
    beforeTrainUpdatesPut: (fn: () => Promise<void>) => { onTrainUpdatesPut = fn; },
    busFails: (fails = true) => { busFails = fails; }, mainBuses: (n: number) => { mainBuses = n; },
    alarm: async () => { await actor.alarm(); }, restart: (paused = false) => {
      actor = new Feed(ctx, { ...env, HISTORY_COLLECTION: paused ? 'disabled' : 'enabled' });
    },
    failGhost: (fail = true) => { failGhostRead = fail; }, failTrouble: () => { failTroubleRead = true; },
    failPut: (fail = true) => { failStatsPut = fail; }, failGet: (fail = true) => { failStatsGet = fail; },
    beforeStatsPut: (fn: () => Promise<void>) => { onStatsPut = fn; },
  };
}

function saveTrainDay(db: DatabaseSync, date: string, {
  partial = false, unknownLine = 0, lineRows = {}, method = TRAIN_LATENESS_METHOD,
}: { partial?: boolean; unknownLine?: number; lineRows?: Record<string, Partial<TrainDayRow>>; method?: number } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS dale_train_control(method INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS dale_train_days(method INTEGER, day TEXT, body TEXT NOT NULL, PRIMARY KEY(method,day)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS dale_train_lines(method INTEGER, day TEXT, line TEXT, body TEXT NOT NULL, PRIMARY KEY(method,day,line)) WITHOUT ROWID;`);
  const { rows } = finishTrainDay(createTrainLatenessState(date.replaceAll('-', '')));
  db.prepare('INSERT INTO dale_train_days VALUES(?,?,?)').run(method, date, JSON.stringify({ date, unknownLine,
    completeness: { complete: !partial, hours: 24, coveredHours: partial ? 20 : 24, missingStartDates: 0 }, unreadable: 0,
    archiveKey: 'SYNTH_ONLY_ARCHIVE', hash: 'SYNTH_ONLY_HASH', health: 'SYNTH_ONLY_HEALTH' }));
  const insert = db.prepare('INSERT INTO dale_train_lines VALUES(?,?,?,?)');
  for (const row of rows) insert.run(method, date, row.line, JSON.stringify({ ...row, ...lineRows[row.line],
    trainNumber: 'SYNTH_ONLY_TRAIN', stopId: 'SYNTH_ONLY_STOP' }));
}

const trainBins = (counts: Record<number, number>) => Array.from({ length: 123 }, (_, bin) => counts[bin] ?? 0);

it('serves two train windows from committed days, while old clients keep the exact bus-only answer', async () => {
  const h = harness(STATS_NOW, false, false, false);
  await h.alarm();
  const legacy = await h.json();
  const ask = () => h.request('/v1/stats', 'GET', STATS_TRAINS_ACCEPT);
  expect(await (await ask()).json()).toEqual(legacy);
  saveTrainDay(h.db, '2026-11-28', { partial: true, unknownLine: 2, lineRows: {
    NEC: { knowledge: 'known', measured: 5, cutShort: 1, canceled: 1, histogram: trainBins({ 0: 4, 122: 1 }) },
    PRIN: { knowledge: 'not-known', notMeasured: 6 },
    NJCL: { notMeasured: 1 },
    // The same line's second code: riders see one North Jersey Coast Line, counted once a day.
    NJCLL: { knowledge: 'known', measured: 2, canceled: 1, histogram: trainBins({ 3: 1, 10: 1 }) },
  } });
  saveTrainDay(h.db, '2026-11-22', { unknownLine: 1, lineRows: {
    NEC: { knowledge: 'known', measured: 11, notMeasured: 1, histogram: trainBins({ 6: 3, 7: 8 }) },
  } });
  saveTrainDay(h.db, '2026-11-21', { unknownLine: 10 });
  saveTrainDay(h.db, '2026-12-06', { unknownLine: 100, method: TRAIN_LATENESS_METHOD + 1 });
  h.time(STATS_NOW + 60_000);
  const reads = vi.spyOn(h.storage.sql, 'exec');
  const upstream = [...h.upstream], puts = h.put.mock.calls.length, gets = h.get.mock.calls.length;
  const response = await ask();
  expect(response.status).toBe(200);
  expect(response.headers.get('vary')?.split(',').map(v => v.trim().toLowerCase())).toContain('accept');
  expect((await h.request()).headers.get('vary')?.toLowerCase()).toContain('accept');
  const body = await response.text(), json = JSON.parse(body), { trains, ...bus } = json;
  expect(await h.json()).toEqual(bus);
  expect(parseStats(json)).toEqual(json);
  expect(trains).toEqual({
    yesterday: { date: '2026-11-28', partial: true, unknownLine: 2, lines: [
      { line: 'NEC', measured: 5, notMeasured: 0, cutShort: 1, canceled: 1, knownDays: 1, allDays: 1,
        onTimeShare: 4 / 5, median: 'early', nineInTen: 'over' },
      { line: 'NJCL', measured: 2, notMeasured: 1, cutShort: 0, canceled: 1, knownDays: 1, allDays: 1,
        onTimeShare: 1 / 2, median: 2, nineInTen: 10 },
      { line: 'PRIN', measured: 0, notMeasured: 6, cutShort: 0, canceled: 0, knownDays: 0, allDays: 1,
        onTimeShare: null, median: null, nineInTen: null, zeroOnly: true },
    ] },
    week: { from: '2026-11-22', through: '2026-11-28', countedDays: 2, partial: 1, unknownLine: 3, lines: [
      { line: 'NEC', measured: 16, notMeasured: 1, cutShort: 1, canceled: 1, knownDays: 2, allDays: 2,
        onTimeShare: 7 / 16, median: 6, nineInTen: 7 },
      { line: 'NJCL', measured: 2, notMeasured: 1, cutShort: 0, canceled: 1, knownDays: 1, allDays: 2,
        onTimeShare: 1 / 2, median: 2, nineInTen: 10 },
      { line: 'PRIN', measured: 0, notMeasured: 6, cutShort: 0, canceled: 0, knownDays: 0, allDays: 2,
        onTimeShare: null, median: null, nineInTen: null, zeroOnly: true },
    ] },
  });
  expect(body).not.toMatch(/SYNTH_ONLY_|trainNumber|stopId|histogram|archiveKey|hash|allowance|health/i);
  const trainRowReads = () => reads.mock.calls.filter(([query]) => query.startsWith('SELECT body FROM dale_train_lines')).length;
  expect(await (await ask()).text()).toBe(body);
  h.time(STATS_NOW + 121_000);
  expect((await (await ask()).json()).trains).toEqual(trains);
  expect(trainRowReads()).toBe(1);
  expect(h.upstream).toEqual(upstream);
  expect(h.put).toHaveBeenCalledTimes(puts);
  expect(h.get).toHaveBeenCalledTimes(gets);
  expect(reads.mock.calls.every(([sql]) => sql.startsWith('SELECT '))).toBe(true);

  saveTrainDay(h.db, '2026-11-24', { unknownLine: 1 });
  h.time(STATS_NOW + 182_000);
  expect((await (await ask()).json()).trains.week).toMatchObject({ through: '2026-11-28', countedDays: 3, unknownLine: 4 });
  expect(trainRowReads()).toBe(2);

  saveTrainDay(h.db, '2026-11-29', { unknownLine: 2 });
  h.time(STATS_NOW + 243_000);
  expect((await (await ask()).json()).trains.yesterday).toEqual({ date: '2026-11-29', partial: false, lines: [], unknownLine: 2 });
  expect(trainRowReads()).toBe(3);
});

it('keeps the last counted train day when newer days hold no train data', async () => {
  const h = harness(STATS_NOW, false, false, false);
  await h.alarm();
  saveTrainDay(h.db, '2026-11-21', { lineRows: { NEC: { knowledge: 'known', measured: 5, histogram: trainBins({ 2: 5 }) } } });
  // The nightly job marks a day it read but found no train answers in; a week of them must not push the real day out.
  const empty = h.db.prepare('INSERT INTO dale_train_days VALUES(?,?,?)');
  for (let day = 22; day <= 29; day++) empty.run(TRAIN_LATENESS_METHOD, `2026-11-${day}`, JSON.stringify({ date: `2026-11-${day}`, empty: true }));
  const { trains } = await (await h.request('/v1/stats', 'GET', STATS_TRAINS_ACCEPT)).json();
  expect(trains.yesterday).toMatchObject({ date: '2026-11-21', partial: false, lines: [{ line: 'NEC', measured: 5 }] });
  expect(trains.week).toMatchObject({ through: '2026-11-21', countedDays: 1 });
});

it('adds the estimate score only for an app that asks, as totals for the rider own lines', async () => {
  const h = harness(STATS_NOW, false, false, false);
  await h.alarm();
  h.db.exec('CREATE TABLE dale_estimate_control(method INTEGER PRIMARY KEY, body TEXT)');
  h.db.exec('CREATE TABLE dale_estimate_days(method INTEGER, day TEXT, body TEXT, PRIMARY KEY(method,day))');
  const none = { late: [], early: [], within3: 0, unchecked: [0, 0, 0] };
  const save = (date: string, routes: Record<string, [late: number[], early: number[], within3: number]>, more = {}) =>
    h.db.prepare('INSERT INTO dale_estimate_days VALUES(1,?,?)').run(date, JSON.stringify({ date, saves: 9, unreadable: 0, withoutEstimates: 0, trips: 1, ofTrips: 9,
      routes: Object.fromEntries(Object.entries(routes).map(([route, [late, early, within3]]) =>
        [route, [none, { late, early, within3, unchecked: [1, 2, 3] }, none, none, none]])), ...more }));
  const ask = async () => (await h.request('/v1/stats', 'GET', STATS_ESTIMATES_ACCEPT)).json();
  expect((await ask()).estimates).toBeUndefined();
  save('2026-11-01', { 165: [[500], [], 500] }); // 29 days before the newest one.
  save('2026-11-28', { 165: [[0, 0, 300], [10], 310], 161: [[9], [], 9] });
  save('2026-11-29', { 165: [[0, 0, 0, 0, 0, 0, 0, 500], [], 0] }, { leftOut: 'gap' });
  save('2026-11-30', { 165: [[], [0, 0, 60], 60], 166: [[3], [], 3] });
  h.time(STATS_NOW + 61_000);
  const answer = await ask();
  expect(parseStats(answer)).toEqual(answer);
  expect(answer.estimates).toEqual({ date: '2026-11-30', from: '2026-11-28', days: 2, routes: {
    163: { day: null, recent: null }, 164: { day: null, recent: null }, '165T': { day: null, recent: null },
    165: { day: { checked: 60, within3: 60, usual: -1 }, recent: { checked: 370, within3: 370, usual: 1 } },
    166: { day: { checked: 3, within3: 3, usual: 0 }, recent: { checked: 3, within3: 3, usual: 0 } },
  } });
  expect(ESTIMATE_MIN_CHECKED).toBe(100);
  // Other apps keep their exact answers.
  for (const accept of [STATS_TRAINS_ACCEPT, 'application/json']) expect(await (await h.request('/v1/stats', 'GET', accept)).json()).not.toHaveProperty('estimates');
  // A wrong part never costs the page its bus numbers.
  const wrong = structuredClone(answer);
  wrong.estimates.routes[165].day.within3 = 61;
  const { estimates: _, ...rest } = answer;
  expect(parseStats(wrong)).toEqual(rest);
  h.db.exec("UPDATE dale_estimate_days SET body='{'");
  h.restart();
  expect(await ask()).toEqual(rest);
});

it('bounds the train answer to the rail catalog and keeps buses if private train rows cannot be read', async () => {
  const h = harness(STATS_NOW, false, false, false);
  await h.alarm();
  saveTrainDay(h.db, '2026-12-06', { lineRows: Object.fromEntries(railLines().map(({ code }) =>
    [code, { knowledge: 'known', measured: 141, notMeasured: 2, cutShort: 1, canceled: 3, histogram: trainBins({ 4: 103, 7: 38 }) }])) });
  const ask = () => h.request('/v1/stats', 'GET', STATS_TRAINS_ACCEPT);
  const answer = await (await ask()).json();
  expect(parseStats(answer)).toEqual(answer);
  expect(answer.trains.yesterday.lines).toHaveLength(new Set(railLines().map(line => line.name)).size);
  expect(answer.trains.week.lines).toHaveLength(answer.trains.yesterday.lines.length);
  expect(Buffer.byteLength(JSON.stringify(answer.trains))).toBeLessThan(5_000);
  h.db.prepare('UPDATE dale_train_lines SET body=?').run('invalid JSON');
  h.restart();
  expect(await (await ask()).json()).toEqual(await h.json());
});

it('serves fleet from the checkpoint on a cold wake without any NJ Transit request', async () => {
  const h = harness();
  h.includeRailInBus();
  expect((await h.request(FLEET_PATH)).status).toBe(404);
  expect(h.upstream).toEqual([]);

  await h.alarm();
  const calls = [...h.upstream];
  h.restart();
  const response = await h.request(FLEET_PATH);
  expect(response.status).toBe(200);
  // A copy a cache keeps to its last second must still be inside the two-minute limit (D115).
  const maxAge = Number(/^public, max-age=(\d+), must-revalidate$/.exec(response.headers.get('cache-control') ?? '')?.[1]);
  expect(maxAge).toBe(FLEET_CACHE_S);
  expect(FLEET_MAX_AGE_MS + maxAge * 1000).toBeLessThanOrEqual(120_000);
  expect(response.headers.get('access-control-allow-origin')).toBe('https://jwchr.github.io');
  const json = await response.json(), fleet = readFleet(json);
  expect(fleet).toEqual(json);
  expect(fleet).toMatchObject({ source: FLEET_SOURCE, sourceAt: STATS_NOW, receivedAt: STATS_NOW });
  expect(fleet?.vehicles.map(v => [v.route, v.kind]).sort()).toEqual([['165', 'bus'], ['HBLR', 'lightrail']]);
  expect(JSON.stringify(json)).not.toMatch(/98132300|fixture-rail-17/);
  expect((await h.request(FLEET_PATH, 'POST')).status).toBe(405);
  expect((await h.request(FLEET_PATH, 'OPTIONS')).status).toBe(204);
  expect((await h.request(`${FLEET_PATH}?route=165`)).status).toBe(400);
  expect((await h.request(`${FLEET_PATH}?`)).status).toBe(400);

  h.time(STATS_NOW + FLEET_MAX_AGE_MS + 1);
  expect(await (await h.request(FLEET_PATH)).json()).toMatchObject({ sourceAt: STATS_NOW, vehicles: [] });
  expect(h.upstream).toEqual(calls);
});

it('answers 404 for fleet with Stats disabled and 503 with retry instructions for unreadable storage', async () => {
  const h = harness();
  await h.alarm();
  const calls = [...h.upstream];
  h.restart(true);
  const off = await h.request(FLEET_PATH);
  expect(off.status).toBe(404);
  expect(off.headers.get('cache-control')).toBe('no-store');
  h.restart();
  h.failGet();
  const unavailable = await h.request(FLEET_PATH);
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get('retry-after')).toBe('60');
  expect(unavailable.headers.get('cache-control')).toBe('no-store');
  h.failGet(false);
  expect((await h.request(FLEET_PATH)).status).toBe(200);
  // A damaged saved copy never replaces the list already in memory; after a restart there is no list until a fresh answer.
  await h.storage.put('stats-v1', { at: STATS_NOW, tally: 'malformed' });
  expect((await h.request(FLEET_PATH)).status).toBe(200);
  h.restart();
  expect((await h.request(FLEET_PATH)).status).toBe(404);
  expect(h.upstream).toEqual(calls);
});

it('still lists trains after the Worker restarts between answers, without any NJ Transit request', async () => {
  const h = harness(STATS_NOW, true);
  await h.alarm();
  const calls = [...h.upstream];
  h.restart();
  const fleet = readFleet2(await (await h.request(FLEET2_PATH)).json());
  expect(fleet?.sources.train).toEqual({ source: FLEET_TRAIN_SOURCE, sourceAt: STATS_NOW });
  expect(fleet?.vehicles.filter(vehicle => vehicle.kind === 'train').map(vehicle => vehicle.route)).toEqual(['PASC']);
  expect(h.upstream).toEqual(calls);
  // A damaged saved train list is dropped whole; buses still answer.
  const saved = (await h.storage.get<Record<string, unknown>>('stats-v1'))!;
  await h.storage.put('stats-v1', { ...saved, trains: { sourceAt: STATS_NOW, fixes: [{ id: 'synthetic', route: 'NOPE', lat: 0, lon: 0, at: STATS_NOW }] } });
  h.restart();
  const after = readFleet2(await (await h.request(FLEET2_PATH)).json());
  expect(after?.sources).not.toHaveProperty('train');
  expect(after?.vehicles.some(vehicle => vehicle.kind === 'bus')).toBe(true);
  // A saved train with a place or time that is not a real number must not reach the rider's packet, which would then be refused whole.
  for (const bad of [{ lat: NaN }, { lon: Infinity }, { at: 0 }, { at: NaN }]) {
    await h.storage.put('stats-v1', { ...saved, trains: { sourceAt: STATS_NOW, fixes: [{ id: 'synthetic', route: 'PASC', lat: 40.9, lon: -74, at: STATS_NOW - 1000, ...bad }] } });
    h.restart();
    const answer = readFleet2(await (await h.request(FLEET2_PATH)).json());
    expect(answer?.sources).not.toHaveProperty('train');
    expect(answer?.vehicles.some(vehicle => vehicle.kind === 'bus')).toBe(true);
  }
});

it('saves a new train answer even when the bus feed fails on that wake', async () => {
  const h = harness(STATS_NOW, true);
  await h.alarm();
  // The Worker left memory in between, so this wake starts without the checkpoint read.
  h.restart();
  h.busFails();
  h.time(STATS_NOW + 30_000);
  await h.alarm();
  h.restart();
  const fleet = readFleet2(await (await h.request(FLEET2_PATH)).json());
  expect(fleet?.sources.train?.sourceAt).toBe(STATS_NOW + 30_000);
});

it('still serves saved trains after a restart when no bus answer has ever arrived', async () => {
  const h = harness(STATS_NOW, true);
  h.busFails();
  await h.alarm();
  h.restart();
  const fleet = readFleet2(await (await h.request(FLEET2_PATH)).json());
  expect(fleet?.sources.train?.sourceAt).toBe(STATS_NOW);
  expect(fleet?.vehicles.some(vehicle => vehicle.kind === 'train')).toBe(true);
});

it('serves train and bus positions in v2 with v1 headers and no read-triggered collection', async () => {
  const h = harness(STATS_NOW, true);
  const prerun = await h.request(FLEET2_PATH);
  expect(prerun.status).toBe(404);
  expect(prerun.headers.get('cache-control')).toBe('no-store');
  expect(h.upstream).toEqual([]);
  h.includeRailInBus();
  await h.alarm();
  const calls = [...h.upstream];
  const [legacy, response] = await Promise.all([h.request(FLEET_PATH), h.request(FLEET2_PATH)]);
  expect(response.status).toBe(200);
  const v1 = readFleet(await legacy.json()), json = await response.json(), v2 = readFleet2(json);
  expect(v2).toEqual(json);
  expect(v2?.sources).toEqual({
    bus: { source: FLEET_SOURCE, sourceAt: STATS_NOW }, lightrail: { source: FLEET_SOURCE, sourceAt: STATS_NOW },
    train: { source: FLEET_TRAIN_SOURCE, sourceAt: STATS_NOW },
  });
  expect(v2?.vehicles).toEqual([...v1!.vehicles, { key: expect.any(String), kind: 'train', route: 'PASC', at: STATS_NOW - 40_000, lat: 0.25, lon: -0.5 }]);
  expect(JSON.stringify(json)).not.toMatch(/synthetic-train-id|synthetic-entity/);
  for (const header of ['cache-control', 'access-control-allow-origin', 'access-control-expose-headers']) {
    expect(response.headers.get(header)).toBe(legacy.headers.get(header));
  }
  expect(response.headers.get(LIVE_ANSWERED_AT_HEADER)).toMatch(/^\d+$/);
  const denied = await h.request(FLEET2_PATH, 'POST');
  expect(denied.status).toBe(405);
  expect(denied.headers.get('allow')).toBe('GET');
  expect((await h.request(FLEET2_PATH, 'OPTIONS')).status).toBe(204);
  expect((await h.request(`${FLEET2_PATH}?route=165`)).status).toBe(400);
  expect((await h.request(`${FLEET2_PATH}?`)).status).toBe(400);

  expect(h.upstream).toEqual(calls);
});

it('serves a train over two minutes old only on the newest list, so an older app copy never gets one it would reject (D118)', async () => {
  const h = harness(STATS_NOW, true);
  expect((await h.request(FLEET3_PATH)).status).toBe(404);
  await h.alarm();
  const calls = [...h.upstream];
  // The synthetic train reported 40 seconds before its answer; 80 seconds later the answer is fresh and the report is not.
  h.time(STATS_NOW + 80_000);
  const [older, newest] = await Promise.all([h.request(FLEET2_PATH), h.request(FLEET3_PATH)]);
  const v2 = readFleet2(await older.json()), v3 = readFleet2(await newest.json());
  expect(v2?.sources.train?.sourceAt).toBe(STATS_NOW);
  expect(v2?.vehicles.some(vehicle => vehicle.kind === 'train')).toBe(false);
  expect(v3?.vehicles.filter(vehicle => vehicle.kind === 'train')).toEqual([expect.objectContaining({ route: 'PASC', at: STATS_NOW - 40_000 })]);
  expect(newest.headers.get('cache-control')).toBe(older.headers.get('cache-control'));
  expect(h.upstream).toEqual(calls);
  expect((await h.request(FLEET3_PATH, 'POST')).status).toBe(405);
  expect((await h.request(FLEET3_PATH, 'OPTIONS')).status).toBe(204);
  expect((await h.request(`${FLEET3_PATH}?route=165`)).status).toBe(400);
  // The list for a map just opened is the same one, with earlier places.
  const start = await h.request(FLEET_START_PATH);
  expect(start.headers.get('cache-control')).toBe(newest.headers.get('cache-control'));
  expect(readFleet2(await start.json())?.vehicles.map(({ was: _, ...vehicle }) => vehicle)).toEqual(v3?.vehicles);
  expect((await h.request(FLEET_START_PATH, 'POST')).status).toBe(405);
  expect((await h.request(`${FLEET_START_PATH}?route=165`)).status).toBe(400);
  // Past the two-minute answer rule neither list carries the train answer.
  h.time(STATS_NOW + FLEET_MAX_AGE_MS + 1);
  expect(readFleet2(await (await h.request(FLEET3_PATH)).json())?.sources).not.toHaveProperty('train');
});

it('keeps the last train answer on decode and fetch failure, ages it out, and recognizes an empty answer', async () => {
  const h = harness(STATS_NOW, true);
  await h.alarm();
  for (const [elapsed, failure] of [[30_000, 'garbage'], [60_000, 'failed']] as const) {
    h.time(STATS_NOW + elapsed);
    h.railAnswer(failure);
    await h.alarm();
    const kept = readFleet2(await (await h.request(FLEET2_PATH)).json());
    expect(kept?.sources.train?.sourceAt).toBe(STATS_NOW);
    expect(kept?.vehicles.some(vehicle => vehicle.kind === 'train')).toBe(true);
  }
  h.time(STATS_NOW + FLEET_MAX_AGE_MS + 1);
  expect(readFleet2(await (await h.request(FLEET2_PATH)).json())?.sources).not.toHaveProperty('train');
  h.time(STATS_NOW + 120_000);
  h.railAnswer('empty');
  await h.alarm();
  const empty = readFleet2(await (await h.request(FLEET2_PATH)).json());
  expect(empty?.sources.train?.sourceAt).toBe(STATS_NOW + 120_000);
  expect(empty?.vehicles.some(vehicle => vehicle.kind === 'train')).toBe(false);

  h.restart();
  h.failGet();
  const unavailable = await h.request(FLEET2_PATH);
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get('retry-after')).toBe('60');
  expect(unavailable.headers.get('cache-control')).toBe('no-store');
});

function seedHistory(h: ReturnType<typeof harness>, coverage: DayReport['coverage']['status'] = 'complete') {
  const report: DayReport = {
    date: '2026-12-06', busesSeen: 200, measuredBuses: 19, unknownLatenessBuses: 0, peak: 20,
    worstDelayMs: 660_000, worstDelayMinutes: 11, late5: 4, late10: 1, stopSamples: 19,
    coverage: { status: coverage, polls: 500, usablePolls: 500, gaps: 0, exclusions: 0, predictionOmissions: 0, archiveGaps: 0, continuity: 'seeded' },
    rush: [{ route: '165', direction: 0, dayType: 'weekday', comparison: 'ready', rushLate5Rate: 0.3,
      rushLate10Rate: 0.1, normalLate5Rate: 0.2, normalLate10Rate: 0,
      rush: { measuredBuses: 10, late5: 3, late10: 1, worstDelayMs: 660_000 },
      normal: { measuredBuses: 9, late5: 1, late10: 0, worstDelayMs: 360_000 } }],
  };
  h.db.exec(`CREATE TABLE dale_trouble_days(method INTEGER, day TEXT, body TEXT, worst INTEGER);
    CREATE TABLE dale_trouble_summary(method INTEGER, body TEXT);
    CREATE TABLE dale_trouble_scratch(method INTEGER, kind TEXT, part INTEGER, body TEXT);`);
  h.db.prepare('INSERT INTO dale_trouble_days VALUES(?,?,?,?)').run(METHOD_VERSION, report.date, JSON.stringify(report), report.worstDelayMs);
  h.db.prepare('INSERT INTO dale_trouble_summary VALUES(?,?)').run(METHOD_VERSION,
    JSON.stringify(updateSummary(undefined, report, undefined, STATS_NOW, { peak: 20, worstDelayMs: 660_000 })));
  const key: TripKey = ['165', 0, 'SYNTH_FIRST', 'SYNTH_LAST', '07:42', 'weekday'];
  const run = { key, scheduledAt: STATS_NOW - 1000, stopNames: ['SYNTH_FIRST_NAME', 'SYNTH_LAST_NAME'],
    runs: [['2026-12-06', true], ['2026-12-05', false], ['2026-12-04', true], ['2026-12-03', true]] };
  h.db.prepare('INSERT INTO dale_trouble_scratch VALUES(?,?,?,?)').run(METHOD_VERSION, 'ghost-runs', 0,
    JSON.stringify({ through: '2026-12-06', runs: { SYNTH_REFERENCE: run }, rule: GHOST_MISS_RULE, ruleSince: '2026-11-01', ruleThrough: '2026-12-06' }));
  for (let i = 1; i <= 7; i++) {
    const date = new Date(Date.parse('2026-12-07T00:00:00Z') - i * 86400_000).toISOString().slice(0, 10);
    const moves = [{ key, scheduledAt: STATS_NOW, bucket: 'moved' as const }];
    const extra = GHOST_BUCKETS.slice(1).map((bucket, index) => ({
      key: ['165', 0, 'SYNTH_FIRST_' + index, 'SYNTH_LAST', '07:42', 'weekday'] as TripKey, scheduledAt: STATS_NOW, bucket,
    }));
    const rollup: GhostRollup = { date, gpsCoverage: 'complete', boardCoverage: 'complete', secondFeedRuns: 0,
      trips: [...moves, ...extra].map(trip => ({ ...trip, stopNames: ['Synthetic first', 'Synthetic last'] })),
      groups: TROUBLE_ROUTES.flatMap(route => ([0, 1] as const).map(direction => {
        const num = route === '165' && direction === 0 ? 1 : 0;
        return { route, direction, scheduled: 5 * num, moved: num, gpsNotMoved: num, boardNoGps: num, neither: num, gpsUnknown: num };
      })),
    };
    h.objects.set(rollupKey(date), new TextEncoder().encode(JSON.stringify(rollup)).buffer);
  }
}

it('serves off without polling before the first answer and while collection is disabled', async () => {
  const h = harness();
  expect(await h.json()).toEqual({ statsVersion: 1, state: 'off' });
  expect(h.upstream).toEqual([]);
  await h.alarm();
  expect(await h.json()).not.toHaveProperty('state');
  h.restart(true);
  expect(await h.json()).toEqual({ statsVersion: 1, state: 'off' });
});

it('collects only from the BUS answer, caches and projects aggregate data only', async () => {
  const h = harness();
  seedHistory(h);
  const status = await h.request('/v1/status');
  await h.finishDemand();
  const stats = await h.request();
  expect(stats.status).toBe(200);
  expect(stats.headers.get('cache-control')).toBe('public, max-age=60');
  expect(status.headers.get('cache-control')).toBe('no-store');
  expect(stats.headers.get('vary')).toBe('Origin, Accept');
  const json = await stats.json();
  expect(json).toMatchObject({
    regions: { nj: { now: 1 }, north: { now: 0 }, bergen: { now: 0 }, lines: { now: 1 } },
    yesterday: { partial: false, routes: { '165': { runsChecked: 19, late5: 4, late10: 1, worstDelayMs: 660_000,
      rush: { runsChecked: 10 }, normal: { runsChecked: 9 } } } },
    ghost: { through: '2026-12-06', latest: 2, week: { scheduled: 35, moved: 7, gpsNotMoved: 7, boardNoGps: 7, neither: 7 },
      oftenMissing: [{ route: '165', scheduledAt: STATS_NOW - 1000, to: 'SYNTH_LAST_NAME', runs: [true, true, false, true] }], partial: true },
    records: { worstDelay: { delayMs: 660_000, since: '2026-12-06' }, busiestDay: null, mostMiles: null },
  });
  function inspect(value: unknown) {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      expect(key).not.toMatch(/vehicle.?id|^lat(?:itude)?$|^lon(?:gitude)?$|trip.*id|position/i);
      inspect(child);
    }
  }
  inspect(json);
  expect(JSON.stringify(json)).not.toMatch(/98132300|SYNTH_FIRST|SYNTH_REFERENCE|synthetic-token/);
  expect(parseStats(json)).toBeDefined();
  const calls = h.upstream.length;
  h.time(STATS_NOW + 30_000);
  expect(await h.json()).toEqual(json);
  expect(h.upstream).toHaveLength(calls);
  h.time(STATS_NOW + 60_000);
  expect((await h.json()).generatedAt).toBe(STATS_NOW + 60_000);
  expect(h.get.mock.calls.filter(([key]) => key.startsWith('rollups/'))).toHaveLength(9);
  const completedToday = JSON.parse(new TextDecoder().decode(h.objects.get(rollupKey('2026-12-06'))));
  completedToday.date = '2026-12-07';
  h.objects.set(rollupKey(completedToday.date), new TextEncoder().encode(JSON.stringify(completedToday)).buffer);
  h.time(STATS_NOW + 900_000);
  expect((await h.json()).ghost).toMatchObject({ through: '2026-12-07', latest: 2 });
});

it.each([['partial', true], ['complete', false]] as const)('labels a %s Transit Trouble day', async (coverage, partial) => {
  const h = harness(); seedHistory(h, coverage);
  await h.alarm();
  expect((await h.json()).yesterday).toMatchObject({ date: '2026-12-06', partial, routes: { '165': { runsChecked: 19 } } });
});

it('shows no yesterday when Transit Trouble missed the day', async () => {
  const h = harness(); seedHistory(h, 'missing');
  await h.alarm();
  expect((await h.json()).yesterday).toBeNull();
});

it.each(['ghost', 'trouble'])('keeps the other section after the %s read fails', async failing => {
  const h = harness(); seedHistory(h);
  if (failing === 'ghost') h.failGhost(); else h.failTrouble();
  await h.alarm();
  const body = await h.json();
  expect(body.regions.nj.now).toBe(1);
  expect(body[failing === 'ghost' ? 'ghost' : 'yesterday']).toBeNull();
  expect(body[failing === 'ghost' ? 'yesterday' : 'ghost']).not.toBeNull();
});

// The seeded trip keeps runs from Dec 3 to Dec 6, so only a skipped day in that span can change its row.
it.each([
  ['before every kept run', { date: '2026-12-02', reason: 'archive-timeout' }, true],
  ['as an old plain date', '2026-11-20', true],
  ['inside the kept runs', { date: '2026-12-04', reason: 'archive-timeout' }, false],
  ['on the oldest kept run', '2026-12-03', false],
])('a skipped ghost day %s decides whether Often missing shows', async (_, skipped, shown) => {
  const h = harness(); seedHistory(h);
  h.db.exec('CREATE TABLE IF NOT EXISTS dale_trouble_control (method INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  h.db.prepare('INSERT INTO dale_trouble_control VALUES(?,?)').run(METHOD_VERSION,
    JSON.stringify({ nextDate: '2026-12-07', ghostSkippedDays: [skipped] }));
  await h.alarm();
  const { ghost } = await h.json();
  if (shown) expect(ghost.oftenMissing).toHaveLength(1); else expect(ghost.oftenMissing).toBeNull();
});

// Codex #525: the list waits for runs judged by the current rule, and a day with no GPS record counts only board trips.
it.each([
  ['an old-rule checkpoint', { rule: undefined }],
  ['days an older Worker added', { ruleThrough: '2026-12-05' }],
])('hides Often missing for %s', async (_, change) => {
  const h = harness(); seedHistory(h);
  const row = h.db.prepare("SELECT body FROM dale_trouble_scratch WHERE kind='ghost-runs'").get() as { body: string };
  h.db.prepare("UPDATE dale_trouble_scratch SET body=? WHERE kind='ghost-runs'").run(JSON.stringify({ ...JSON.parse(row.body), ...change }));
  await h.alarm();
  expect((await h.json()).ghost).toMatchObject({ through: '2026-12-06', latest: 2, oftenMissing: null });
});

it.each([
  ['an erased key still pending', { '["166"]': '2026-12-01' }, null],
  ['every erased key settled', {}, []],
] as const)('an empty Often missing list with %s shows as %j', async (_, pending, expected) => {
  const h = harness(); seedHistory(h);
  const row = h.db.prepare("SELECT body FROM dale_trouble_scratch WHERE kind='ghost-runs'").get() as { body: string };
  h.db.prepare("UPDATE dale_trouble_scratch SET body=? WHERE kind='ghost-runs'").run(JSON.stringify({ ...JSON.parse(row.body), runs: {}, pending }));
  await h.alarm();
  expect((await h.json()).ghost).toMatchObject({ through: '2026-12-06', oftenMissing: expected });
});

it('counts only board-listed trips in the headline on a day with no bus GPS record', async () => {
  const h = harness(); seedHistory(h);
  const latest = JSON.parse(new TextDecoder().decode(h.objects.get(rollupKey('2026-12-06'))));
  h.objects.set(rollupKey('2026-12-06'), new TextEncoder().encode(JSON.stringify({ ...latest, gpsCoverage: 'missing' })).buffer);
  await h.alarm();
  const ghost = (await h.json()).ghost;
  expect(ghost).toMatchObject({ through: '2026-12-06', latest: 1, partial: true });
  // The week's row leaves the same trips out, so it cannot jump by a whole day's unlisted schedule.
  expect(ghost.week).toEqual({ scheduled: 35, moved: 7, gpsNotMoved: 7, boardNoGps: 7, neither: 6 });
});

function refuseStatsWrites(shouldRefuse: (units: number) => boolean) {
  const original = HistoryJournal.prototype.reserveSpareWrites;
  return vi.spyOn(HistoryJournal.prototype, 'reserveSpareWrites').mockImplementation(function (this: HistoryJournal, units, at, keep) {
    return keep === 2500 && shouldRefuse(units) ? false : original.call(this, units, at, keep);
  });
}

it.each(['reservation refusal', 'put failure'])('keeps counting through %s and saves at most once per poll', async failure => {
  const start = Date.parse('2026-12-07T03:00:00-05:00'), h = harness(start);
  let refuse = false;
  const reserve = refuseStatsWrites(() => refuse);
  await h.alarm();
  const saved = await h.checkpoint();
  for (let at = start + 5_000; at < start + 20_000; at += 5_000) {
    h.time(at); h.count(2); await h.alarm();
  }
  expect(await h.checkpoint()).toEqual(saved);
  const refusedAt = start + 60_000;
  refuse = failure === 'reservation refusal';
  h.failPut(failure === 'put failure');
  h.time(refusedAt); h.count(3); await h.alarm();
  expect(await h.json()).toMatchObject({ sourceAt: refusedAt, gaps: [], regions: { nj: { now: 3 } } });
  expect(await h.checkpoint()).toEqual(saved);
  expect(reserve).toHaveBeenCalledWith(1, refusedAt, 2500);

  refuse = false; h.failPut(false);
  for (let at = refusedAt + 60_000; at <= refusedAt + 120_000; at += 60_000) {
    h.time(at); h.count(1); await h.alarm();
  }
  const resumedAt = refusedAt + 120_000;
  expect(await h.json()).toMatchObject({ sourceAt: resumedAt, gaps: [], regions: { nj: { now: 1, peak: { count: 3 } } } });
  expect((await h.checkpoint()).private.nj.dayIds).toHaveLength(3);
  h.restart();
  expect((await h.json()).sourceAt).toBe(resumedAt);
});

it('leaves no hole when the Worker restarts after every answer', async () => {
  const start = Date.parse('2026-12-07T03:00:00-05:00'), h = harness(start);
  await h.alarm();
  for (let at = start + 30_000; at <= start + 300_000; at += 30_000) {
    h.time(at); h.count(2); await h.alarm(); h.restart();
  }
  expect(await h.json()).toMatchObject({ sourceAt: start + 300_000, gaps: [], regions: { nj: { now: 2 } } });
});

it('gives a map that opens each vehicle\'s last places though the Worker restarted after every answer (Neon on #692)', async () => {
  const start = Date.parse('2026-12-07T09:00:00-05:00'), h = harness(start, true);
  for (const i of [0, 1, 2]) { h.time(start + i * 30_000); h.fix(0.1 + i / 1000); await h.alarm(); h.restart(); }
  const list = readFleet2(await (await h.request(FLEET_START_PATH)).json())!, kinds = Object.fromEntries(list.vehicles.map(vehicle => [vehicle.kind, vehicle.was]));
  expect(kinds.bus?.map(([, lon, at]) => [lon, at])).toEqual([[0.1, start], [0.101, start + 30_000]]);
  // The synthetic train stands still and reports 40 seconds late: one place, from when it was first there.
  expect(kinds.train).toEqual([[0.25, -0.5, start - 40_000]]);
});

it('shows buses where the main GPS feed has them, from the halfway answer too, though the Worker restarted after every answer (Jeff, Dec 29, 2026)', async () => {
  const start = Date.parse('2026-12-07T09:00:00-05:00'), h = harness(start);
  h.count(2); h.mainBuses(2);
  for (const i of [0, 1, 2, 3]) { h.time(start + i * 15_000); h.fix(0.1 + i / 1000); await h.alarm(); h.restart(); }
  const asked = h.upstream.length, answer = await (await h.request(FLEET_START_PATH)).json(), list = readFleet2(answer)!;
  expect(list).toEqual(answer);
  expect(list.vehicles).toHaveLength(2);
  // Each main answer's reports are 20 seconds old, and said to be.
  for (const vehicle of list.vehicles) {
    expect(vehicle).toMatchObject({ lon: 0.103, at: start + 25_000 });
    expect(vehicle.was?.map(([, lon, at]) => [lon, at])).toEqual([[0.1, start - 20_000], [0.101, start - 5_000], [0.102, start + 10_000]].slice(-vehicle.was!.length));
    expect(vehicle.was!.length).toBeGreaterThanOrEqual(2);
  }
  // No request more than the poll and its halfway answer already made, and Stats counts from the list as before.
  expect(h.upstream).toHaveLength(asked);
  expect(h.upstream.filter(method => method === 'getVehiclePositions')).toHaveLength(4);
  expect(await h.json()).toMatchObject({ sourceAt: start + 30_000, regions: { nj: { now: 2 } } });
});

it('counts from the main GPS feed while the list of every bus fails, so a slow answer leaves no hole', async () => {
  const start = Date.parse('2026-12-07T03:00:00-05:00'), h = harness(start);
  h.count(2); h.mainBuses(3);
  await h.alarm();
  // Dec 28, 2026: the list timed out four times in a row while the main feed answered every time.
  h.busFails();
  for (let at = start + 30_000; at <= start + 150_000; at += 30_000) { h.time(at); await h.alarm(); h.restart(); }
  expect(await h.json()).toMatchObject({ sourceAt: start + 150_000, gaps: [], regions: { nj: { now: 3, peak: { count: 3 } } }, lines: { 165: { now: 3 } } });
  // Each bus shows the age of its own report, never the time of the answer.
  const fleet = readFleet(await (await h.request(FLEET_PATH)).json())!;
  expect(fleet.vehicles).toHaveLength(3);
  expect(fleet.vehicles.map(v => v.at)).toEqual(Array(3).fill(start + 130_000));
  h.busFails(false); h.time(start + 180_000); await h.alarm(); h.restart();
  expect(await h.json()).toMatchObject({ sourceAt: start + 180_000, gaps: [], regions: { nj: { now: 2 } } });
});

it('takes an empty list of every bus as no answer while the main GPS feed names buses', async () => {
  const start = Date.parse('2026-12-07T03:00:00-05:00'), h = harness(start);
  h.count(2); h.mainBuses(3); await h.alarm();
  h.count(0); h.time(start + 30_000); await h.alarm(); h.restart();
  expect(await h.json()).toMatchObject({ sourceAt: start + 30_000, gaps: [], regions: { nj: { now: 3 } } });
  // With no bus in either, nothing is running.
  h.mainBuses(0); h.time(start + 60_000); await h.alarm(); h.restart();
  expect(await h.json()).toMatchObject({ sourceAt: start + 60_000, regions: { nj: { now: 0 } } });
});

it('still shows the hole when neither feed has a current bus', async () => {
  const start = Date.parse('2026-12-07T03:00:00-05:00'), h = harness(start);
  await h.alarm(); h.busFails();
  for (let at = start + 30_000; at <= start + 150_000; at += 30_000) { h.time(at); await h.alarm(); }
  h.busFails(false); h.time(start + 180_000); await h.alarm();
  expect(await h.json()).toMatchObject({ gaps: [{ from: start, to: start + 180_000 }] });
});

it.each([DATABASE_HEADROOM_BYTES, NaN])('keeps counting at database size %s without reserving writes', async bytes => {
  const start = Date.parse('2026-12-07T03:00:00-05:00'), h = harness(start);
  const size = vi.spyOn(h.storage.sql, 'databaseSize', 'get');
  const reserveSpareWrites = vi.fn(() => true);
  const store = new StatsStore(h.storage, { reserveReadWrites: () => true, reserveSpareWrites }, start);
  await store.addVehicleAnswer(giveAnswer([bus('1')]), start);
  const saved = await h.checkpoint(), refusedAt = start + 300_000;
  size.mockReturnValue(bytes);
  await store.addVehicleAnswer(giveAnswer([bus('1'), bus('2')]), refusedAt);
  expect(JSON.parse((await store.body(refusedAt))!)).toMatchObject({ sourceAt: refusedAt, regions: { nj: { now: 2 } } });
  expect(await h.checkpoint()).toEqual(saved);
  expect(reserveSpareWrites).toHaveBeenCalledTimes(1);
  expect(h.put).toHaveBeenCalledTimes(1);

  const resumedAt = refusedAt + 300_000;
  size.mockReturnValue(DATABASE_HEADROOM_BYTES - 1);
  await store.addVehicleAnswer(giveAnswer([bus('1'), bus('3')]), resumedAt);
  expect((await h.checkpoint()).public.sourceAt).toBe(resumedAt);
  expect((await h.checkpoint()).private.nj.dayIds).toHaveLength(3);
  expect(reserveSpareWrites).toHaveBeenCalledTimes(2);
});

it('checks database size again after a refused stats table create and after a successful create', async () => {
  const start = Date.parse('2026-12-07T02:59:30-05:00'), h = harness(start);
  const size = vi.spyOn(h.storage.sql, 'databaseSize', 'get');
  const reserveSpareWrites = vi.fn(() => true);
  const store = new StatsStore(h.storage, { reserveReadWrites: () => true, reserveSpareWrites }, start);
  const answer = giveAnswer([bus('1')]);
  await store.addVehicleAnswer(answer, start);
  await store.addVehicleAnswer(answer, start + 60_000);
  const [pending] = (await h.checkpoint()).pending;
  expect(pending).toMatchObject({ date: '2026-12-06' });
  const tableExists = () => h.db.prepare("SELECT 1 FROM sqlite_master WHERE name='dale_stats_days'").get() !== undefined;

  // The create is refused, but space is available by the time the checkpoint is considered.
  reserveSpareWrites.mockClear();
  size.mockReturnValueOnce(DATABASE_HEADROOM_BYTES).mockReturnValue(DATABASE_HEADROOM_BYTES - 1);
  await store.addVehicleAnswer(answer, start + 360_000);
  expect(tableExists()).toBe(false);
  expect(reserveSpareWrites.mock.calls).toEqual([[1, start + 360_000, 2500]]);
  expect((await h.checkpoint()).pending).toEqual([pending]);

  // The create fits but the insert does not. The checkpoint still carries the pending day.
  reserveSpareWrites.mockClear();
  size.mockReturnValueOnce(DATABASE_HEADROOM_BYTES - 1).mockReturnValueOnce(DATABASE_HEADROOM_BYTES);
  await store.addVehicleAnswer(answer, start + 660_000);
  expect(tableExists()).toBe(true);
  expect(h.dayInserts).toEqual([]);
  expect(reserveSpareWrites.mock.calls).toEqual([[1, start + 660_000, 2500], [1, start + 660_000, 2500]]);
  expect((await h.checkpoint()).pending).toEqual([pending]);

  await store.addVehicleAnswer(answer, start + 960_000);
  expect(h.dayInserts).toEqual([pending.date]);
  const row = h.db.prepare('SELECT body FROM dale_stats_days').get();
  expect(JSON.parse(String(row?.body))).toEqual(pending);
  expect((await h.checkpoint()).pending).toEqual([]);
});

it('checks each finished day separately and retries only the day blocked by database growth', async () => {
  const start = Date.parse('2026-12-07T02:59:30-05:00'), h = harness(start);
  const reserveSpareWrites = vi.fn(() => true);
  const store = new StatsStore(h.storage, { reserveReadWrites: () => true, reserveSpareWrites }, start);
  const answer = giveAnswer([bus('1')]);
  await store.addVehicleAnswer(answer, start);
  await store.addVehicleAnswer(answer, start + 60_000);
  reserveSpareWrites.mockReturnValueOnce(false); // Keep the first finished day pending through the next rollover.
  const rollover = start + 86_400_000 + 60_000;
  await store.addVehicleAnswer(answer, rollover);
  const saved = await h.checkpoint();
  expect(saved.pending.map((day: { date: string }) => day.date)).toEqual(['2026-12-06', '2026-12-07']);
  const size = vi.spyOn(h.storage.sql, 'databaseSize', 'get');
  const exec = h.storage.sql.exec;
  const growOnInsert = vi.spyOn(h.storage.sql, 'exec').mockImplementation((query, ...params) => {
    const result = exec(query, ...params);
    if (query.startsWith('INSERT INTO dale_stats_days')) size.mockReturnValue(DATABASE_HEADROOM_BYTES);
    return result;
  });
  reserveSpareWrites.mockClear();
  const blockedAt = rollover + 300_000;
  await store.addVehicleAnswer(answer, blockedAt);
  expect(h.dayInserts).toEqual(['2026-12-06']);
  expect(reserveSpareWrites.mock.calls).toEqual([[1, blockedAt, 2500], [1, blockedAt, 2500]]);
  expect(await h.checkpoint()).toEqual(saved);

  growOnInsert.mockRestore();
  size.mockReturnValue(DATABASE_HEADROOM_BYTES - 1);
  await store.addVehicleAnswer(answer, rollover + 600_000);
  expect(h.dayInserts).toEqual(['2026-12-06', '2026-12-07']);
  expect((await h.checkpoint()).pending).toEqual([]);
});

it('adds the times at Port Authority only for a page that asks, works them out once an hour, and never lets them cost the rest', async () => {
  const h = harness(), line = { trips: 20, usual: 13 }, none = { morning: null, evening: null, other: null };
  const terminal: TerminalStats = { from: '2026-11-09', to: '2026-12-04', days: 15, routes: { 163: none, 164: none, 165: { ...none, morning: line }, '165T': none, 166: none } };
  const work = vi.fn((_now: number): TerminalStats | undefined => terminal);
  const store = new StatsStore(h.storage, { reserveReadWrites: () => true, reserveSpareWrites: () => true }, STATS_NOW, undefined, false, undefined, work);
  await store.addVehicleAnswer(giveAnswer([bus('1')]), STATS_NOW);
  const ask = async (at: number, parts?: 'bus' | 'trains' | 'estimates' | 'terminal') => JSON.parse((await store.body(at, parts))!);
  for (const parts of ['bus', 'trains', 'estimates'] as const) expect(await ask(STATS_NOW, parts)).not.toHaveProperty('terminal');
  expect(work).not.toHaveBeenCalled();
  const first = await ask(STATS_NOW, 'terminal');
  expect(first.terminal).toEqual(terminal);
  expect(parseStats(first)).toEqual(first);
  await ask(STATS_NOW + 3_540_000, 'terminal');
  expect(work).toHaveBeenCalledTimes(1);
  work.mockImplementation(() => { throw new Error('fixture history read refused'); });
  const without = await ask(STATS_NOW + 3_660_000, 'terminal');
  expect(without).not.toHaveProperty('terminal');
  // Still a whole page: everything but that part is there and reads.
  expect(parseStats(without)).toEqual(without);
  expect(Object.keys(without)).toEqual(Object.keys(first).filter(key => key !== 'terminal'));
  expect(without.regions).toEqual(first.regions);
  expect(work).toHaveBeenCalledTimes(2);
});

it('serves in-memory counts while the checkpoint put is pending', async () => {
  const h = harness();
  await h.alarm();
  const nextAt = STATS_NOW + 300_000;
  let entered!: () => void, release!: () => void;
  const putStarted = new Promise<void>(resolve => { entered = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  h.beforeStatsPut(() => { entered(); return hold; });
  h.time(nextAt); h.count(2);
  const alarm = h.alarm();
  await Promise.race([putStarted, alarm]);
  try {
    expect((await h.json())).toMatchObject({ sourceAt: nextAt, regions: { nj: { now: 2 } } });
    expect((await h.checkpoint()).public.sourceAt).toBe(STATS_NOW);
  } finally {
    release();
    await alarm;
  }
  h.time(nextAt + 60_000); // Let the 60-second public cache expire.
  expect(await h.json()).toMatchObject({ sourceAt: nextAt, regions: { nj: { now: 2 } } });
});

it('ignores duplicate and older answers without reserving or saving another checkpoint', async () => {
  const h = harness();
  const budget = { reserveReadWrites: () => true, reserveSpareWrites: vi.fn(() => true) };
  const store = new StatsStore(h.storage, budget, STATS_NOW);
  await store.addVehicleAnswer(giveAnswer([bus('1')]), STATS_NOW);
  const saved = await h.checkpoint(), body = JSON.parse((await store.body(STATS_NOW))!);
  const replay = giveAnswer([bus('2'), bus('3')]);
  await store.addVehicleAnswer(replay, STATS_NOW);
  await store.addVehicleAnswer(replay, STATS_NOW - 60_000);
  expect(await h.checkpoint()).toEqual(saved);
  expect(budget.reserveSpareWrites).toHaveBeenCalledTimes(1);
  const later = STATS_NOW + 60_000;
  expect(JSON.parse((await store.body(later))!)).toEqual({ ...body, generatedAt: later });
});

it.each(['reservation refusal', 'put failure'])('keeps the restart mark from a save without bus places through %s', async failure => {
  const start = Date.parse('2026-12-07T03:00:00-05:00'), h = harness(start);
  let refuse = false;
  refuseStatsWrites(() => refuse);
  await h.alarm();
  const old = (await h.storage.get<{ at: number; tally: string }>('stats-v1'))!, tally = JSON.parse(old.tally);
  delete tally.fixes;
  await h.storage.put('stats-v1', { ...old, tally: JSON.stringify(tally) });
  h.restart();
  const restartAt = start + 60_000;
  h.time(restartAt); h.count(2);
  refuse = failure === 'reservation refusal';
  h.failPut(failure === 'put failure');
  await h.alarm();
  expect((await h.json()).milesRestartAt).toBe(restartAt);
  h.time(start + 300_000); await h.alarm();
  expect((await h.checkpoint()).public.sourceAt).toBe(start);
  refuse = false; h.failPut(false);
  const nextAt = start + 600_000;
  h.time(nextAt); h.fix(0.11); h.count(1); await h.alarm();
  expect(await h.json()).toMatchObject({ sourceAt: nextAt, milesRestartAt: restartAt,
    regions: { nj: { now: 1, miles: 0 } } });
  expect((await h.checkpoint()).public.milesRestartAt).toBe(restartAt);
});

it('keeps the finished day with its successful rollover when the earlier rollover put failed', async () => {
  const start = Date.parse('2026-12-07T02:59:30-05:00'), h = harness(start);
  h.count(2); await h.alarm();
  h.time(start + 60_000); h.count(1); h.failPut(); await h.alarm();
  expect((await h.json()).serviceDay).toBe('2026-12-07');
  expect((await h.checkpoint()).pending).toEqual([]);
  expect(h.dayInserts).toEqual([]);
  h.restart();
  h.failPut(false); h.time(start + 120_000); await h.alarm();
  const [row] = (await h.checkpoint()).pending;
  expect(row).toMatchObject({ date: '2026-12-06', milesPartial: false, regions: { nj: { distinct: 2 } } });
  expect((await h.checkpoint()).public.serviceDay).toBe('2026-12-07');
  expect(h.dayInserts).toEqual([]);
  h.time(start + 420_000); await h.alarm();
  expect(h.dayInserts).toEqual(['2026-12-06']);
  const saved = h.db.prepare('SELECT body FROM dale_stats_days').get();
  expect(JSON.parse(String(saved?.body))).toEqual(row);
  expect((await h.checkpoint()).pending).toEqual([]);
});

it('removes a committed day from memory even when the next checkpoint put fails', async () => {
  const start = Date.parse('2026-12-07T02:59:30-05:00'), h = harness(start);
  h.count(2); await h.alarm();
  h.time(start + 60_000); h.count(1); await h.alarm();
  expect(h.dayInserts).toEqual([]);
  expect((await h.checkpoint()).pending).toHaveLength(1);
  h.time(start + 360_000); h.failPut(); await h.alarm();
  expect(h.dayInserts).toEqual(['2026-12-06']);
  const row = h.db.prepare('SELECT body FROM dale_stats_days').get();
  expect((await h.checkpoint()).pending).toHaveLength(1); // Still in the previous durable checkpoint.
  h.time(start + 660_000); h.failPut(false); await h.alarm();
  expect(h.dayInserts).toEqual(['2026-12-06']);
  expect((await h.checkpoint()).pending).toEqual([]);
  expect(h.db.prepare('SELECT body FROM dale_stats_days').all()).toEqual([row]);
});

it('retries a refused day insert after restart without replacing an already finished day', async () => {
  const start = Date.parse('2026-12-07T02:59:30-05:00'), h = harness(start);
  let attempts = 0;
  const reserve = refuseStatsWrites(() => ++attempts === 4);
  h.count(2); await h.alarm();
  h.time(start + 60_000); h.count(1); await h.alarm();
  h.time(start + 360_000); await h.alarm(); // Creates the table but refuses the day reservation.
  expect(h.dayInserts).toEqual([]);
  expect((await h.checkpoint()).pending).toHaveLength(1);
  expect(reserve.mock.calls.filter(([, , keep]) => keep === 2500).map(([units]) => units)).toEqual([1, 1, 1, 1, 1]);
  expect(h.db.prepare('SELECT day FROM dale_stats_days').all()).toHaveLength(0);
  const health = await (await h.request('/v1/collection')).json();
  expect(health.limits.lastLimit).toEqual({ job: 'stats', reason: 'write-budget', at: start + 360_000 });
  h.time(start + 660_000); h.restart(); h.failPut(); await h.alarm();
  const row = h.db.prepare('SELECT body FROM dale_stats_days').get();
  expect(JSON.parse(String(row?.body)).regions.nj.distinct).toBe(2);
  h.time(start + 960_000); h.restart(); h.failPut(false); await h.alarm();
  expect(h.dayInserts).toEqual(['2026-12-06', '2026-12-06']);
  expect(reserve.mock.calls.filter(([, , keep]) => keep === 2500)).toHaveLength(9); // Existing table needs no new reservation.
  expect(h.db.prepare('SELECT body FROM dale_stats_days').all()).toEqual([row]);
  expect((await h.checkpoint()).pending).toEqual([]);
});

it('saves whole no-GPS days as partial SQLite rows with no totals, and records still come only from complete days', async () => {
  const start = Date.parse('2026-12-05T02:59:30-05:00'), h = harness(start);
  h.db.exec('CREATE TABLE dale_stats_days(day TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID');
  h.db.prepare('INSERT INTO dale_stats_days VALUES(?,?)').run('2026-12-01', JSON.stringify({ date: '2026-12-01', partial: false, milesPartial: false,
    regions: { nj: { peak: 5, peakAt: null, miles: 7, distinct: 5 }, north: null, bergen: null, lines: null } }));
  h.count(2); await h.alarm();
  const resumed = Date.parse('2026-12-07T03:00:30-05:00');
  h.time(resumed); await h.alarm(); // Rolls over: Dec 4 plus the GPS-less Dec 5 and Dec 6.
  h.time(resumed + 300_000); await h.alarm(); // Saves the finished days.
  const rows = h.db.prepare("SELECT day, body FROM dale_stats_days WHERE day > '2026-12-01' ORDER BY day").all()
    .map(row => ({ day: row.day, body: JSON.parse(String(row.body)) }));
  expect(rows.map(row => row.day)).toEqual(['2026-12-04', '2026-12-05', '2026-12-06']);
  for (const { body } of rows.slice(1)) expect(body).toEqual({ date: body.date, partial: true, milesPartial: true, regions: { nj: null, north: null, bergen: null, lines: null } });
  expect((await h.json()).records).toMatchObject({ busiestDay: { date: '2026-12-01', distinct: 5 }, mostMiles: { date: '2026-12-01', miles: 7 } });
});

it('lets a miles-partial day set busiest day and a legacy complete row set most miles', async () => {
  const h = harness();
  const day = (date: string, partial: boolean, distinct: number, miles: number, milesPartial?: boolean) => JSON.stringify({ date, partial, milesPartial,
    regions: { nj: { peak: 1, peakAt: null, miles, distinct }, north: null, bergen: null, lines: null } });
  h.db.exec('CREATE TABLE dale_stats_days(day TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID');
  const insert = h.db.prepare('INSERT INTO dale_stats_days VALUES(?,?)');
  insert.run('2026-12-03', day('2026-12-03', true, 900, 900));
  insert.run('2026-12-04', day('2026-12-04', false, 100, 180, true));
  insert.run('2026-12-05', day('2026-12-05', false, 90, 95));
  insert.run('2026-12-06', day('2026-12-06', false, 80, 80, false));
  await h.alarm();
  expect((await h.json()).records).toMatchObject({ busiestDay: { date: '2026-12-04', distinct: 100 },
    mostMiles: { date: '2026-12-05', miles: 95 } });
});

it('takes records from the days counted again from the originals instead of the rows saved for them', async () => {
  const h = harness();
  const day = (date: string, distinct: number, miles: number) => JSON.stringify({ date, partial: false, milesPartial: false,
    regions: { nj: { peak: 1, peakAt: null, miles, distinct }, north: null, bergen: null, lines: null } });
  h.db.exec('CREATE TABLE dale_stats_days(day TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID');
  const insert = h.db.prepare('INSERT INTO dale_stats_days VALUES(?,?)');
  insert.run('2026-12-03', day('2026-12-03', 5_000, 5_000));
  insert.run('2026-12-05', day('2026-12-05', 80, 300));
  recounted.push(['2026-12-02', 70, 200], ['2026-12-03', 90, 250], ['2026-12-04', 90, 240]);
  await h.alarm();
  expect((await h.json()).records).toMatchObject({ since: '2026-12-02',
    busiestDay: { date: '2026-12-03', distinct: 90 }, mostMiles: { date: '2026-12-05', miles: 300 } });
});

it('shows the days counted again before Stats has saved a day of its own', async () => {
  const h = harness();
  recounted.push(['2026-12-02', 70, 200], ['2026-12-03', 90, 150]);
  await h.alarm();
  expect((await h.json()).records).toMatchObject({ busiestDay: { date: '2026-12-03', distinct: 90 }, mostMiles: { date: '2026-12-02', miles: 200 } });
});

it.each([
  ['the latest rollup two days back', ['2026-12-06'], { through: '2026-12-05', latest: 2,
    week: { scheduled: 35, moved: 7, gpsNotMoved: 7, boardNoGps: 7, neither: 7 } }],
  ['no rollup in the last three days (only on day four)', ['2026-12-06', '2026-12-05'], null],
])('reads ghost counts from %s', async (_, missing, expected) => {
  const h = harness(); seedHistory(h);
  for (const date of missing) h.objects.delete(rollupKey(date));
  // An eighth older day, so a week ending on the latest rollup is complete.
  const older = JSON.parse(new TextDecoder().decode(h.objects.get(rollupKey('2026-11-30'))));
  older.date = '2026-11-29';
  h.objects.set(rollupKey(older.date), new TextEncoder().encode(JSON.stringify(older)).buffer);
  await h.alarm();
  const { ghost } = await h.json();
  if (expected === null) expect(ghost).toBeNull(); else expect(ghost).toMatchObject(expected);
});

it('offers yesterday chips for exactly the Transit Trouble routes', () => {
  expect([...YESTERDAY_ROUTES].sort()).toEqual([...TROUBLE_ROUTES].sort());
});

it('counts a Bergen bus in North Jersey and Bergen, and a New York bus only in All NJ Transit', async () => {
  const h = harness();
  const store = new StatsStore(h.storage, { reserveReadWrites: () => true, reserveSpareWrites: () => true }, STATS_NOW);
  // Hackensack (Bergen), Newark (Essex), Port Authority Bus Terminal (New York).
  await store.addVehicleAnswer(giveAnswer([bus('1', -74.0434, 40.8859), bus('2', -74.1645, 40.7342), bus('3', -73.9903, 40.757)]), STATS_NOW);
  const regions = JSON.parse((await store.body(STATS_NOW))!).regions;
  expect([regions.nj.now, regions.north.now, regions.bergen.now]).toEqual([3, 2, 1]);
});

it('never replaces the saved checkpoint while it cannot be read, and resumes from it once it can', async () => {
  const h = harness();
  h.count(3); await h.alarm();
  const saved = await h.checkpoint();
  expect(saved.public.regions.nj.peak.count).toBe(3);
  h.failGet(); h.restart();
  h.time(STATS_NOW + 60_000); h.count(1); await h.alarm();
  h.failGet(false);
  expect(await h.checkpoint()).toEqual(saved);
  h.time(STATS_NOW + 300_000); await h.alarm();
  const resumed = await h.checkpoint();
  expect(resumed.public).toMatchObject({ since: saved.public.since, regions: { nj: { now: 1, peak: { count: 3 } } } });
});

it('answers 503 (not "off") while the saved checkpoint cannot be read, then the saved numbers once it can', async () => {
  const h = harness();
  h.count(3); await h.alarm();
  h.failGet(); h.restart();
  const refused = await h.request();
  expect(refused.status).toBe(503);
  expect(refused.headers.get('access-control-allow-origin')).toBe('https://jwchr.github.io');
  h.failGet(false);
  expect((await h.json()).regions.nj).toMatchObject({ now: 3, peak: { count: 3 } });
});

it('shares one checkpoint read between a page request and a bus answer that arrive together', async () => {
  const h = harness();
  h.count(3); await h.alarm();
  const reads = vi.spyOn(h.storage, 'get');
  const store = new StatsStore(h.storage, { reserveReadWrites: () => true, reserveSpareWrites: () => true }, STATS_NOW);
  const [body] = await Promise.all([store.body(STATS_NOW + 60_000), store.addVehicleAnswer(giveAnswer([bus('9', -74.0434, 40.8859)]), STATS_NOW + 60_000)]);
  expect(reads.mock.calls.filter(([key]) => key === 'stats-v1')).toHaveLength(1);
  expect(JSON.parse(body!).regions.nj.peak.count).toBe(3);
});

it('keeps the checkpoint when the startup read only succeeds hours after the store was made', async () => {
  const h = harness();
  const later = STATS_NOW + 3 * 3_600_000;
  h.time(later); h.count(3); await h.alarm();
  // The store was made at STATS_NOW; its checkpoint is three hours newer than that, but not newer than the retry time.
  const store = new StatsStore(h.storage, { reserveReadWrites: () => true, reserveSpareWrites: () => true }, STATS_NOW);
  expect(JSON.parse((await store.body(later + 60_000))!).regions.nj.peak.count).toBe(3);
});

it('keeps a checkpoint saved shortly before a backward clock correction', async () => {
  const h = harness();
  h.count(3); await h.alarm();
  h.restart(); h.time(STATS_NOW - 10 * 60_000); h.count(1); await h.alarm();
  // The saved answer looks newer than the corrected clock: no answer the page would have to reject.
  expect((await h.request()).status).toBe(503);
  h.time(STATS_NOW + 60_000); await h.alarm();
  expect((await h.json()).regions.nj).toMatchObject({ now: 1, peak: { count: 3 } });
});

it('searches ghost rollups from the Eastern calendar date, not the 3 AM stats day', async () => {
  const h = harness(Date.parse('2026-12-08T01:00:00-05:00')); seedHistory(h);
  h.objects.delete(rollupKey('2026-12-06'));
  await h.alarm();
  const body = await h.json();
  expect(body.serviceDay).toBe('2026-12-07');
  // Yesterday (Dec 7) and the day before (Dec 6) have no rollup, so there is no ghost section.
  expect(body.ghost).toBeNull();
});

it('retries an unavailable ghost section after one minute while keeping the good result cached', async () => {
  const h = harness();
  seedHistory(h);
  h.failGhost();
  await h.alarm();
  expect((await h.json()).ghost).toBeNull();
  const calls = h.get.mock.calls.length;
  h.failGhost(false);
  h.time(STATS_NOW + 59_999);
  expect((await h.json()).ghost).toBeNull();
  expect(h.get.mock.calls).toHaveLength(calls);
  h.time(STATS_NOW + 60_000);
  expect((await h.json()).ghost).toMatchObject({ latest: 2 });
  const refreshed = h.get.mock.calls.length;
  h.time(STATS_NOW + 120_000);
  expect((await h.json()).ghost).toMatchObject({ latest: 2 });
  expect(h.get.mock.calls).toHaveLength(refreshed);
});

const trainWrites = (h: ReturnType<typeof harness>) => h.put.mock.calls.filter(([key]) => key === TRAIN_UPDATES_KEY);

it('serves live train times across a restart with fleet headers and no extra agency requests', async () => {
  const h = harness(STATS_NOW, true);
  const missing = await h.request(LIVE_TRAINS_PATH);
  expect(missing.status).toBe(200);
  expect(missing.headers.get('cache-control')).toBe('no-store');
  expect(await missing.json()).toEqual({
    v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: null, feedAt: null, state: 'unavailable', trains: [],
  });
  expect(h.upstream).toEqual([]);
  h.trainUpdate('train');
  await h.alarm();
  expect(h.upstream.filter(method => method === 'getTripUpdates')).toHaveLength(2); // One bus and one rail.
  const calls = [...h.upstream];
  expect(trainWrites(h)).toHaveLength(1);
  h.restart();
  const response = await h.request(LIVE_TRAINS_PATH), fleet = await h.request(FLEET3_PATH);
  const body = await response.json();
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('public, max-age=15');
  for (const header of ['access-control-allow-origin', 'vary', 'x-content-type-options', 'access-control-expose-headers']) {
    expect(response.headers.get(header)).toBe(fleet.headers.get(header));
  }
  expect(response.headers.get(LIVE_ANSWERED_AT_HEADER)).toMatch(/^\d+$/);
  expect(parseLiveTrains(body)).toEqual(body);
  expect(body).toEqual({
    v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: STATS_NOW, feedAt: STATS_NOW, state: 'live',
    trains: [{ n: '991', d: '20261207', s: [['913', 300, 45]] }],
  });
  expect(await h.storage.get(TRAIN_UPDATES_KEY)).toEqual(body);
  expect(h.upstream).toEqual(calls);
});

it('rejects train endpoint queries and wrong methods and applies the fleet rate limiter', async () => {
  const h = harness();
  expect((await h.request(LIVE_TRAINS_PATH + '?station=pond')).status).toBe(400);
  expect((await h.request(LIVE_TRAINS_PATH + '?')).status).toBe(400);
  for (const method of ['POST', 'HEAD', 'DELETE']) {
    const denied = await h.request(LIVE_TRAINS_PATH, method);
    expect(denied.status).toBe(405);
    expect(denied.headers.get('allow')).toBe('GET');
  }
  expect((await h.request(LIVE_TRAINS_PATH, 'OPTIONS')).status).toBe(204);
  h.rateLimit.mockResolvedValueOnce({ success: false });
  const limited = await h.request(LIVE_TRAINS_PATH);
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('60');
  expect(h.upstream).toEqual([]);
});

it('ages train times from the feed header even when the same answer is fetched twice', async () => {
  const h = harness(STATS_NOW, true);
  const feedAt = STATS_NOW - 120_000;
  h.trainUpdate('train', feedAt);
  await h.alarm();
  h.time(STATS_NOW + 30_000);
  await h.alarm();
  expect(trainWrites(h)).toHaveLength(1);
  h.time(feedAt + 300_000);
  expect((await (await h.request(LIVE_TRAINS_PATH)).json()).state).toBe('live');
  h.time(feedAt + 300_001);
  const stale = await h.request(LIVE_TRAINS_PATH);
  expect(stale.headers.get('cache-control')).toBe('no-store');
  expect(await stale.json()).toEqual({
    v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: STATS_NOW, feedAt, state: 'unavailable', trains: [],
  });
  h.restart();
  expect((await (await h.request(LIVE_TRAINS_PATH)).json()).state).toBe('unavailable');
});

it('refuses a corrupt train-time row even on a cold read', async () => {
  const h = harness(STATS_NOW, true);
  h.trainUpdate('train');
  await h.alarm();
  const value = await h.storage.get<{ trains: { n: string }[] }>(TRAIN_UPDATES_KEY);
  expect(value?.trains[0]?.n).toBe('991');
  await h.storage.put(TRAIN_UPDATES_KEY, { ...value, trains: [{ ...value?.trains[0], n: 'bad' }] });
  const calls = [...h.upstream];
  h.restart();
  const response = await h.request(LIVE_TRAINS_PATH);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toMatchObject({ state: 'unavailable', trains: [] });
  expect(h.upstream).toEqual(calls);
});

it('still serves new train times from memory when the spare-write budget runs out', async () => {
  const h = harness(STATS_NOW, true);
  const reserve = vi.spyOn(HistoryJournal.prototype, 'reserveSpareWrites').mockReturnValue(false);
  h.trainUpdate('train');
  await h.alarm();
  expect(reserve).toHaveBeenCalled();
  expect(trainWrites(h)).toHaveLength(0);
  expect(await (await h.request(LIVE_TRAINS_PATH)).json()).toMatchObject({ state: 'live', feedAt: STATS_NOW });
  reserve.mockRestore();
  h.time(STATS_NOW + 30_000);
  // The write can catch up even if the agency returns the same snapshot.
  h.trainUpdate('train', STATS_NOW);
  await h.alarm();
  expect(trainWrites(h)).toHaveLength(1);
  h.restart();
  expect(await (await h.request(LIVE_TRAINS_PATH)).json()).toMatchObject({ state: 'live', feedAt: STATS_NOW });
});

it('keeps buses and raw collection working when reading or saving train times fails', async () => {
  const h = harness(STATS_NOW, true);
  h.trainUpdate('train');
  await h.alarm();
  const first = await (await h.request(LIVE_TRAINS_PATH)).json();
  for (const [elapsed, failure] of [[30_000, 'garbage'], [60_000, 'failed'], [90_000, 'train']] as const) {
    h.time(STATS_NOW + elapsed);
    h.trainUpdate(failure, failure === 'train' ? STATS_NOW - 1000 : undefined);
    await h.alarm();
    expect(await (await h.request(LIVE_TRAINS_PATH)).json()).toEqual(first);
    expect(readFleet2(await (await h.request(FLEET3_PATH)).json())?.vehicles.some(vehicle => vehicle.kind === 'bus')).toBe(true);
  }
  expect(trainWrites(h)).toHaveLength(1);
  h.beforeTrainUpdatesPut(async () => { throw new Error('synthetic put failure'); });
  h.time(STATS_NOW + 120_000);
  h.trainUpdate('train');
  await h.alarm();
  expect(await (await h.request(LIVE_TRAINS_PATH)).json()).toMatchObject({ state: 'live', feedAt: STATS_NOW + 120_000 });
  expect(readFleet2(await (await h.request(FLEET3_PATH)).json())?.vehicles.some(vehicle => vehicle.kind === 'bus')).toBe(true);
  expect([...h.objects.keys()].some(key => key.includes('/rail-getTripUpdates/'))).toBe(true);
  expect(trainWrites(h)).toHaveLength(2);
  h.restart();
  expect(await (await h.request(LIVE_TRAINS_PATH)).json()).toEqual(first);
});

it('does not hold the alarm open while saving the derived train row', async () => {
  const h = harness(STATS_NOW, true);
  h.trainUpdate('train');
  let release: () => void = () => {};
  h.beforeTrainUpdatesPut(() => new Promise<void>(resolve => { release = resolve; }));
  try {
    await h.alarm();
    expect(trainWrites(h)).toHaveLength(1);
    expect(await h.storage.get(TRAIN_UPDATES_KEY)).toBeUndefined();
    expect(await (await h.request(LIVE_TRAINS_PATH)).json()).toMatchObject({ state: 'live', feedAt: STATS_NOW });
    h.time(STATS_NOW + 30_000);
    await h.alarm();
    expect(trainWrites(h)).toHaveLength(1);
    expect(await (await h.request(LIVE_TRAINS_PATH)).json()).toMatchObject({ state: 'live', feedAt: STATS_NOW + 30_000 });
  } finally { release(); }
});

const pathWrites = (h: ReturnType<typeof harness>) => h.put.mock.calls.filter(([key]) => key === PATH_KEY);

it('serves only the PATH allowlist across restart and reuses the unchanged raw traffic archive and cadence', async () => {
  const h = harness(STATS_NOW, true, true);
  const missing = await h.request(LIVE_PATH);
  expect(missing.headers.get('cache-control')).toBe('no-store');
  expect(await missing.json()).toEqual({ v: 1, source: LIVE_PATH_SOURCE, receivedAt: null, state: 'unavailable', trains: [] });
  expect(h.upstream).toEqual([]);
  h.pathAnswer(pathFixture().replace('Journal Square', 'Unknown Fixture'));
  await h.alarm();
  expect(pathWrites(h)).toHaveLength(1);
  const calls = [...h.upstream];
  expect(calls.filter(name => name === 'ridepath.json')).toHaveLength(1);
  const key = [...h.objects.keys()].find(key => key.includes('/traffic-poll/') && key.endsWith('.json.gz'))!;
  expect(key).toBeDefined();
  const bundle = JSON.parse(gunzipSync(new Uint8Array(h.objects.get(key)!)).toString());
  expect(bundle.responses.find((row: { source: string }) => row.source === 'pathArrivals').text)
    .toBe(pathFixture().replace('Journal Square', 'Unknown Fixture'));

  h.time(STATS_NOW + 45_000);
  h.restart();
  const response = await h.request(LIVE_PATH), rail = await h.request(LIVE_TRAINS_PATH);
  expect(response.status).toBe(200);
  for (const header of ['access-control-allow-origin', 'vary', 'cache-control', 'x-content-type-options', 'access-control-expose-headers', 'content-type']) {
    expect(response.headers.get(header)).toBe(rail.headers.get(header));
  }
  expect(response.headers.get(LIVE_ANSWERED_AT_HEADER)).toMatch(/^\d+$/);
  const body = await response.json();
  expect(parseLivePath(body)).toEqual(body);
  expect(body).toEqual({
    v: 1, source: LIVE_PATH_SOURCE, receivedAt: STATS_NOW, state: 'live', omitted: 1,
    trains: [{ station: '33S', direction: 'NJ', target: 'HOB', viaHoboken: false, at: PATH_AT / 1000, expectedAt: PATH_AT / 1000 + 123 }],
  });
  // Walk every public field, including rows, independently of the production parser.
  const fields = (value: unknown, prefix = ''): string[] =>
    value && typeof value === 'object' ? Object.entries(value).flatMap(([key, child]) => fields(child, prefix + key + '.'))
      : [prefix.slice(0, -1)];
  expect(fields(body).sort()).toEqual([
    'omitted', 'receivedAt', 'source', 'state', 'trains.0.at', 'trains.0.direction', 'trains.0.expectedAt', 'trains.0.station',
    'trains.0.target', 'trains.0.viaHoboken', 'v',
  ]);
  const latest = await (await h.request('/v1/latest')).json();
  expect(latest.sources.find((source: { name: string }) => source.name === 'pathArrivals').items[0]).toEqual({
    consideredStation: '33S', label: 'ToNJ', headSign: 'Hoboken', arrivalTimeMessage: '2 min', lastUpdated: new Date(PATH_AT).toISOString(),
  });
  expect(h.upstream).toEqual(calls);
  await h.alarm();
  expect(h.upstream.filter(name => name === 'ridepath.json')).toHaveLength(1);
  expect(pathWrites(h)).toHaveLength(1);
});

it('can rebuild PATH from the original seconds in a legacy latest row', async () => {
  const h = harness();
  await h.storage.put(PATH_KEY, { receivedAt: STATS_NOW, text: pathFixture() });
  h.restart();
  expect(await (await h.request(LIVE_PATH)).json()).toMatchObject({
    state: 'live', receivedAt: STATS_NOW, trains: [{ expectedAt: PATH_AT / 1000 + 123 }, { expectedAt: PATH_AT / 1000 + 10 }],
  });
  expect(h.upstream).toEqual([]);
});

it('rejects PATH queries and wrong methods and shares the public rate limit', async () => {
  const h = harness();
  for (const query of ['?station=33S', '?']) expect((await h.request(LIVE_PATH + query)).status).toBe(400);
  for (const method of ['POST', 'HEAD', 'DELETE']) {
    const response = await h.request(LIVE_PATH, method);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
  }
  expect((await h.request(LIVE_PATH, 'OPTIONS')).status).toBe(204);
  h.rateLimit.mockResolvedValueOnce({ success: false });
  const limited = await h.request(LIVE_PATH);
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('60');
  expect(h.upstream).toEqual([]);
});

it('serves past PATH rows for five minutes after the newest one, however recently PATH repeated them', async () => {
  const h = harness(STATS_NOW, false, true);
  await h.alarm();
  h.time(PATH_AT + 300_000);
  expect(await (await h.request(LIVE_PATH)).json()).toMatchObject({
    receivedAt: STATS_NOW, state: 'live', trains: [{ expectedAt: PATH_AT / 1000 + 123 }, { expectedAt: PATH_AT / 1000 + 10 }],
  });
  h.time(PATH_AT + 300_001);
  h.restart();
  const stale = await h.request(LIVE_PATH);
  expect(stale.headers.get('cache-control')).toBe('no-store');
  expect(await stale.json()).toEqual({ v: 1, source: LIVE_PATH_SOURCE, receivedAt: STATS_NOW, state: 'unavailable', trains: [] });
});

it('keeps the newer PATH board when a later answer holds an older one', async () => {
  const h = harness(STATS_NOW, false, true);
  await h.alarm();
  const first = await (await h.request(LIVE_PATH)).json();
  h.pathAnswer(pathFixture('Hoboken', PATH_AT - 35_000));
  h.time(STATS_NOW + 60_000);
  await h.alarm();
  expect(await (await h.request(LIVE_PATH)).json()).toEqual(first);
  h.pathAnswer(pathFixture('Hoboken', PATH_AT + 60_000));
  h.time(STATS_NOW + 120_000);
  await h.alarm();
  expect(await (await h.request(LIVE_PATH)).json()).toMatchObject({ state: 'live', receivedAt: STATS_NOW + 120_000 });
});

it('refuses a corrupt PATH checkpoint on restart', async () => {
  const h = harness(STATS_NOW, false, true);
  await h.alarm();
  const saved = (await h.storage.get<SavedReading>(PATH_KEY))!;
  const path = saved.path as LivePathReading;
  expect(path.trains).toHaveLength(2);
  await h.storage.put(PATH_KEY, { ...saved, path: { ...path, trains: [{ ...path.trains[0], station: 'WTC' }] } });
  h.restart();
  expect(await (await h.request(LIVE_PATH)).json()).toMatchObject({ state: 'unavailable', trains: [] });
  expect(h.upstream.filter(name => name === 'ridepath.json')).toHaveLength(1);
});

it('serves PATH from memory when the spare budget is spent and checkpoints an unchanged reply when budget returns', async () => {
  const h = harness(STATS_NOW, false, true);
  await h.alarm();
  expect(pathWrites(h)).toHaveLength(1);
  const reserve = vi.spyOn(HistoryJournal.prototype, 'reserveSpareWrites').mockReturnValue(false);
  h.time(STATS_NOW + 60_000);
  await h.alarm();
  expect(reserve).toHaveBeenCalledWith(1, STATS_NOW + 60_000);
  expect(pathWrites(h)).toHaveLength(1);
  expect(await (await h.request(LIVE_PATH)).json()).toMatchObject({ state: 'live', receivedAt: STATS_NOW + 60_000 });
  reserve.mockRestore();
  h.time(STATS_NOW + 120_000);
  await h.alarm();
  expect(pathWrites(h)).toHaveLength(2);
  h.restart();
  expect(await (await h.request(LIVE_PATH)).json()).toMatchObject({ state: 'live', receivedAt: STATS_NOW + 120_000 });
});

it('keeps the last good PATH reading through collection, parsing, and save failures', async () => {
  const h = harness(STATS_NOW, true, true);
  h.trainUpdate('train');
  await h.alarm();
  const first = await (await h.request(LIVE_PATH)).json();
  for (const [elapsed, input] of [[60_000, null], [120_000, '{"results":[]}']] as const) {
    h.pathAnswer(input);
    h.time(STATS_NOW + elapsed);
    await h.alarm();
    h.restart();
    expect(await (await h.request(LIVE_PATH)).json()).toEqual(first);
    expect(await (await h.request(LIVE_TRAINS_PATH)).json()).toMatchObject({ state: 'live' });
    expect(readFleet2(await (await h.request(FLEET3_PATH)).json())?.vehicles.some(vehicle => vehicle.kind === 'bus')).toBe(true);
    const latest = await (await h.request('/v1/latest')).json();
    expect(latest.sources.find((source: { name: string }) => source.name === 'crossingTimes').receivedAt).toBe(STATS_NOW + elapsed);
  }
  expect([...h.objects.keys()].filter(key => key.includes('/traffic-poll/') && key.endsWith('.json.gz'))).toHaveLength(3);
  h.failPathSave();
  h.pathAnswer(pathFixture());
  h.time(STATS_NOW + 180_000);
  await h.alarm();
  expect(await (await h.request(LIVE_PATH)).json()).toMatchObject({ state: 'live', receivedAt: STATS_NOW + 180_000 });
  h.restart();
  expect(await (await h.request(LIVE_PATH)).json()).toEqual(first);
});
