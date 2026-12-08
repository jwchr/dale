import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { parseStats, YESTERDAY_ROUTES } from '../../src/domain/stats';
import { createFeedClass, createRouter } from '../../worker/service';
import { StatsStore } from '../../worker/stats-store';
import { HistoryJournal } from '../../worker/history-journal';
import { GHOST_BUCKETS, TROUBLE_ROUTES, type GhostRollup, type TripKey } from '../../worker/ghost-rollup';
import { rollupKey } from '../../worker/owner-routes';
import { METHOD_VERSION, updateSummary } from '../../worker/transit-trouble-summary';
import type { DayReport } from '../../worker/transit-trouble-reducer';
import { binaryFeed, liveDataset as ds } from '../helpers/liveBus';
import { bus, giveAnswer, STATS_NOW } from '../helpers/stats';

const databases: DatabaseSync[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of databases.splice(0)) db.close(); });

function harness(start = STATS_NOW) {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const values = new Map<string, unknown>(), objects = new Map<string, ArrayBuffer>(), upstream: string[] = [];
  let alarm: number | null = null, now = start, failStatsPut = false, failGhostRead = false, failTroubleRead = false;
  let count = 1;
  const put = vi.fn(async (key: string, data: unknown) => {
    if (key === 'stats-v1' && failStatsPut) throw new Error('fixture put refused');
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
      const rows = db.prepare(query).all(...parameters);
      return { toArray: () => rows };
    } },
    transactionSync<T>(fn: () => T): T {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    get: async <T,>(key: string) => structuredClone(values.get(key)) as T | undefined, put,
    getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; }, deleteAlarm: async () => { alarm = null; },
  };
  const bucket = { get, put: async (key: string, bytes: ArrayBuffer) => { if (!objects.has(key)) objects.set(key, bytes.slice(0)); } };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const method = new URL(String(url)).pathname.split('/').pop()!;
    upstream.push(method);
    if (method === 'authenticateUser') return Response.json({ Authenticated: 'True', UserToken: 'synthetic-token' });
    if (method === 'getVehicleLocations') {
      if (!(init?.body instanceof FormData)) throw new Error('expected a BUS form');
      const length = init.body.get('mode') === 'BUS' ? count : 10;
      return Response.json(Array.from({ length }, (_, n) => bus(String(98132300 + n))));
    }
    if (method === 'getVehiclePositions' || method === 'getTripUpdates') {
      return new Response(new Uint8Array(binaryFeed([], { timestamp: now / 1000 })).buffer);
    }
    return Response.json([]);
  };
  const Feed = createFeedClass(ds, fetch, () => now), router = createRouter(ds);
  const ctx = { storage, blockConcurrencyWhile: async <T,>(fn: () => Promise<T>) => fn() };
  const env = {
    HISTORY_COLLECTION: 'enabled', RAW_ARCHIVE: 'enabled', BUSDV_RAW: 'enabled', TRANSIT_TROUBLE: 'on',
    NJT_API_USERNAME: 'synthetic', NJT_API_PASSWORD: 'synthetic', HISTORY_ARCHIVE: bucket,
    FEED: { idFromName: () => 'one', get: () => actor },
  };
  let actor = new Feed(ctx, env);
  const request = (path = '/v1/stats') => router.fetch(new Request(`https://worker.invalid${path}`, { headers: { origin: 'https://jwchr.github.io' } }), env);
  const json = async () => {
    const response = await request();
    expect(response.status).toBe(200);
    return response.json();
  };
  return { db, storage, bucket, upstream, get, put, objects, request, json,
    time: (at: number) => { now = at; }, count: (n: number) => { count = n; },
    alarm: async () => { await actor.alarm(); }, restart: (paused = false) => {
      actor = new Feed(ctx, { ...env, HISTORY_COLLECTION: paused ? 'disabled' : 'enabled' });
    },
    failGhost: () => { failGhostRead = true; }, failTrouble: () => { failTroubleRead = true; },
    failPut: () => { failStatsPut = true; },
  };
}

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
    JSON.stringify({ through: '2026-12-06', runs: { SYNTH_REFERENCE: run } }));
  for (let i = 1; i <= 7; i++) {
    const date = new Date(Date.parse('2026-12-07T00:00:00Z') - i * 86400_000).toISOString().slice(0, 10);
    const moves = [{ key, scheduledAt: STATS_NOW, bucket: 'moved' as const }];
    const extra = GHOST_BUCKETS.slice(1).map((bucket, index) => ({
      key: ['165', 0, 'SYNTH_FIRST_' + index, 'SYNTH_LAST', '07:42', 'weekday'] as TripKey, scheduledAt: STATS_NOW, bucket,
    }));
    const rollup: GhostRollup = { date, gpsCoverage: 'complete', boardCoverage: 'complete', trips: [...moves, ...extra],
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

it('collects only from the BUS answer, shares status headers, caches and projects aggregate data only', async () => {
  const h = harness();
  seedHistory(h);
  const status = await h.request('/v1/status');
  const stats = await h.request();
  expect(stats.status).toBe(200);
  expect(Object.fromEntries(stats.headers)).toEqual(Object.fromEntries(status.headers));
  const json = await stats.json();
  expect(json).toMatchObject({
    regions: { nj: { now: 1 }, north: { now: 0 }, bergen: { now: 0 }, lines: { now: 1 } },
    yesterday: { partial: false, routes: { '165': { runsChecked: 19, late5: 4, late10: 1, worstDelayMs: 660_000,
      rush: { runsChecked: 10 }, normal: { runsChecked: 9 } } } },
    ghost: { through: '2026-12-06', latest: 3, week: { scheduled: 35, moved: 7, gpsNotMoved: 7, boardNoGps: 7, neither: 7 },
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
  expect(h.get.mock.calls.filter(([key]) => key.startsWith('rollups/'))).toHaveLength(8);
  const completedToday = JSON.parse(new TextDecoder().decode(h.objects.get(rollupKey('2026-12-06'))));
  completedToday.date = '2026-12-07';
  h.objects.set(rollupKey(completedToday.date), new TextEncoder().encode(JSON.stringify(completedToday)).buffer);
  h.time(STATS_NOW + 900_000);
  expect((await h.json()).ghost).toMatchObject({ through: '2026-12-07', latest: 3 });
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

it('keeps totals after spare-write refusal, checkpoints at most every five minutes, and restores', async () => {
  const h = harness(), original = HistoryJournal.prototype.reserveSpareWrites;
  let refuse = true;
  const reserve = vi.spyOn(HistoryJournal.prototype, 'reserveSpareWrites').mockImplementation(function (this: HistoryJournal, units, at, keep) {
    return keep === 2500 && refuse ? false : original.call(this, units, at, keep);
  });
  await h.alarm();
  expect((await h.json()).regions.nj.hourly[11]).toBe(1);
  expect(h.put.mock.calls.filter(([key]) => key === 'stats-v1')).toHaveLength(0);
  expect(reserve).toHaveBeenCalledWith(1, STATS_NOW, 2500);
  refuse = false;
  h.time(STATS_NOW + 60_000); h.count(2); await h.alarm();
  expect((await h.json()).regions.nj.hourly[11]).toBe(2);
  h.time(STATS_NOW + 120_000); h.count(3); await h.alarm();
  expect((await h.json()).regions.nj.hourly[11]).toBe(3);
  expect(h.put.mock.calls.filter(([key]) => key === 'stats-v1')).toHaveLength(1);
  h.restart();
  expect((await h.json()).regions.nj.hourly[11]).toBe(2);
  h.time(STATS_NOW + 360_000); h.count(3); await h.alarm();
  expect(h.put.mock.calls.filter(([key]) => key === 'stats-v1')).toHaveLength(2);
});

it('retries a refused day insert after restart without replacing an already finished day', async () => {
  const start = Date.parse('2026-12-07T07:59:30Z'), end = start + 60_000;
  const h = harness(start);
  let refuseDays = true, spareAttempts = 0;
  const budget = { reserveReadWrites: () => true, reserveSpareWrites: () => ++spareAttempts !== 2 || !refuseDays };
  const tally = new StatsStore(h.storage, budget, start);
  tally.addVehicleAnswer(giveAnswer([bus('1'), bus('2')]), start);
  tally.addVehicleAnswer(giveAnswer([bus('2')]), end);
  await tally.save(end);
  expect(h.db.prepare("SELECT name FROM sqlite_master WHERE name='dale_stats_days'").all()).toHaveLength(1);
  expect(h.db.prepare('SELECT day FROM dale_stats_days').all()).toHaveLength(0);
  const restarted = new StatsStore(h.storage, budget, end + 300_000);
  await restarted.restore(end + 300_000);
  refuseDays = false;
  await restarted.save(end + 300_000);
  const saved = h.db.prepare('SELECT day, body FROM dale_stats_days').all() as { day: string, body: string }[];
  expect(saved.map(r => [r.day, JSON.parse(r.body).regions.nj.distinct])).toEqual([['2026-12-06', 2]]);
  // That day began before the tally started, so it is partial and never counts as a record.
  expect(JSON.parse(await restarted.body(end + 300_000)).records.busiestDay).toBeNull();
  // Simulate a lost checkpoint acknowledgement; replay must leave the completed row byte-for-byte intact.
  const row = h.db.prepare('SELECT body FROM dale_stats_days').get();
  const replay = new StatsStore(h.storage, budget, end + 600_000);
  replay.addVehicleAnswer(giveAnswer([bus('3')]), start);
  replay.addVehicleAnswer(giveAnswer([bus('4')]), end);
  h.failPut();
  await replay.save(end + 600_000);
  expect(h.db.prepare('SELECT body FROM dale_stats_days').all()).toEqual([row]);
  expect(JSON.parse(await replay.body(end + 600_000)).regions.nj.now).toBe(1);
});

it('takes busiest day and most miles only from days with no missing GPS', async () => {
  const h = harness();
  const store = new StatsStore(h.storage, { reserveReadWrites: () => true, reserveSpareWrites: () => true }, STATS_NOW);
  store.addVehicleAnswer(giveAnswer([bus('1')]), STATS_NOW);
  await store.save(STATS_NOW);
  const day = (date: string, partial: boolean, distinct: number, miles: number) => JSON.stringify({ date, partial,
    regions: { nj: { peak: 1, peakAt: null, miles, distinct }, north: null, bergen: null, lines: null } });
  h.db.exec('CREATE TABLE IF NOT EXISTS dale_stats_days(day TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID');
  const insert = h.db.prepare('INSERT INTO dale_stats_days VALUES(?,?)');
  insert.run('2026-12-03', day('2026-12-03', true, 900, 900));
  insert.run('2026-12-04', day('2026-12-04', false, 100, 80));
  insert.run('2026-12-05', day('2026-12-05', false, 90, 95));
  const { records } = JSON.parse(await store.body(STATS_NOW));
  expect(records).toMatchObject({ busiestDay: { date: '2026-12-04', distinct: 100 }, mostMiles: { date: '2026-12-05', miles: 95 } });
});

it.each([
  ['the latest rollup two days back', ['2026-12-06'], { through: '2026-12-05', latest: 3,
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
  store.addVehicleAnswer(giveAnswer([bus('1', -74.0434, 40.8859), bus('2', -74.1645, 40.7342), bus('3', -73.9903, 40.757)]), STATS_NOW);
  const regions = JSON.parse(await store.body(STATS_NOW)).regions;
  expect([regions.nj.now, regions.north.now, regions.bergen.now]).toEqual([3, 2, 1]);
});
