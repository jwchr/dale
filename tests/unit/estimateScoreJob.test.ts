import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { checkedEstimates, usualEstimateMinutes } from '../../src/domain/estimateDay';
import { NJT_HORIZONS } from '../../src/domain/etaBacktest';
import { EstimateReplay, serviceSpan, tripOver } from '../../src/domain/estimateScore';
import type { Dataset } from '../../src/domain/types';
import { runEtaBacktest, type EtaBacktestReader } from '../../scripts/eta-backtest-core';
import { EstimateScore, ESTIMATE_SCORE_LIMITS as LIMITS, readEstimateScores } from '../../worker/estimate-score';
import { HistoryArchive, type HistoryBucket } from '../../worker/history-archive';
import { HistoryJournal } from '../../worker/history-journal';
import type { RawHeldStorage } from '../../worker/raw-held';
import { TroubleArchive } from '../../worker/transit-trouble-archive';

const date = '20261229', day = '2026-12-29', MINUTE = 60_000, HOUR = 60 * MINUTE;
const east = (time: string, on = day) => Date.parse(`${on}T${time}-05:00`);
const FIRST = east('03:00'), LAST = east('08:15', '2026-12-30'), morning = LAST + 15 * MINUTE;
const sha = (body: string | Uint8Array) => createHash('sha256').update(body).digest('hex');
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const STOPS = 6, LEG = 5 * 60;

/** Made-up places on a straight line, one bus an hour on each of two routes from 4 AM to 4 AM. */
function timetable(feedVersion = 'synthetic'): Dataset {
  const stops = Array.from({ length: STOPS }, (_, i) => ({ id: `s${i}`, name: `Stop ${i}`, lat: 12.34567, lon: 23.1234 + i * 0.02 }));
  return {
    meta: { feedVersion, demo: false, source: 'Synthetic', timezone: 'America/New_York', builtAt: day },
    routes: ['165T', '166'].map(shortName => ({ id: shortName, shortName, longName: '' })), stops,
    patterns: ['165T', '166'].map(routeId => ({ id: routeId, routeId, directionId: 0, headsign: 'End', stopIds: stops.map(stop => stop.id) })),
    trips: Array.from({ length: 50 }, (_, i) => ({ id: `trip-${i}`, patternId: i % 2 ? '166' : '165T', serviceId: 'daily',
      times: stops.map((_, n) => 4 * 3600 + i * 1760 + n * LEG) })),
    calendars: { daily: { start: '20261201', end: '20270131', days: [true, true, true, true, true, true, true], added: [], removed: [] } },
  };
}

interface Options { skip?: (at: number) => boolean; omit?: (at: number) => boolean; swapAt?: number; secondBus?: (trip: number) => boolean }
/** A day of saves a minute apart: each bus runs late by its own amount, and NJ Transit's estimate misses by its own amount. */
function dayOfSaves(options: Options = {}) {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const seal = (value: unknown, prefix: string, more: object) => {
    const raw = bytes(value), gzip = new Uint8Array(gzipSync(raw, { level: 1 })), key = prefix + sha(raw) + '.json.gz';
    objects.set(key, gzip);
    objects.set(key + '.manifest.json', bytes({ v: 1, rawSHA256: sha(raw), rawBytes: raw.length, gzipSHA256: sha(gzip), gzipBytes: gzip.length, ...more }));
    return { key, hash: sha(raw) };
  };
  const schedules = ['synthetic', 'synthetic-next'].map(version => {
    const dataset = timetable(version), { key, hash } = seal(dataset, `v1/schedules/${sha(version).slice(0, 24)}/`, { kind: 'schedule', feedVersion: version });
    return { dataset, version, contextKey: `${version}:${hash}`, pointer: key + '.manifest.json' };
  });
  const midnight = east('00:00');
  const late = (trip: number) => (trip * 97) % 400, miss = (trip: number, stop: number) => (trip * 53 + stop * 71) % 500 - 120;
  for (let at = FIRST - 10 * MINUTE; at <= LAST + 10 * MINUTE; at += MINUTE) {
    if (options.skip?.(at)) continue;
    const { dataset, version, contextKey, pointer } = schedules[options.swapAt !== undefined && at >= options.swapAt ? 1 : 0]!;
    const records: unknown[] = [], tripChanges: unknown[] = [];
    dataset.trips.forEach(({ id, times }, trip) => {
      const arrival = (stop: number) => midnight + (times[stop]! + late(trip)) * 1000;
      if (at < arrival(0) - 35 * MINUTE || at > arrival(STOPS - 1) + 4 * MINUTE) return;
      const tripInstanceId = `${id}@${date}`, place = (when: number) => 23.1234 + Math.max(0, Math.min(STOPS - 1, (when - arrival(0)) / (LEG * 1000))) * 0.02;
      const fix = (vehicleId: string, lon: number) => records.push({ observation: { observedAt: at - 7000, tripInstanceId, vehicleId, lat: 12.34567, lon } });
      fix(`bus-${trip}`, place(at));
      if (options.secondBus?.(trip)) fix(`other-${trip}`, place(at - 2 * MINUTE));
      const rows = times.flatMap((_, stop) => {
        const seconds = Math.round((arrival(stop) - at) / 1000) - miss(trip, stop);
        return seconds > 0 ? [[stop, seconds, 0]] : [];
      });
      tripChanges.push({ tripInstanceId, observedAt: at, ...(options.omit?.(at) ? {} : { predictionRows: rows }) });
    });
    // Another service day's bus is in every save too, and must never be counted with this one.
    tripChanges.push({ tripInstanceId: 'trip-3@20261230', observedAt: at, predictionRows: [[1, 600, 0]] });
    seal({ v: 2, records, tripChanges, receivedAt: at, quality: {}, feedVersion: version, contextKey, ...(options.omit?.(at) ? { omissionReason: 'predictions-payload-limit' } : {}) },
      `v1/${new Date(at).toISOString().slice(0, 10)}/batches/${at}-`, { kind: 'batch', feedVersion: version, attempt: at, contextManifestKey: pointer });
  }
  return objects;
}

const databases: DatabaseSync[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of databases.splice(0)) db.close(); });

function harness(saves: Map<string, Uint8Array<ArrayBuffer>>) {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const objects = new Map(saves);
  const storage = {
    sql: {
      get databaseSize() { return Number(db.prepare('PRAGMA page_count').get()!.page_count) * 4096; },
      exec(query: string, ...args: (string | number | ArrayBuffer | null)[]) {
        const rows = db.prepare(query).all(...args.map(arg => arg instanceof ArrayBuffer ? new Uint8Array(arg) : arg)) as Record<string, unknown>[];
        return { toArray: () => rows.map(row => Object.fromEntries(Object.entries(row).map(([name, value]) =>
          [name, value instanceof Uint8Array ? value.slice().buffer : value]))) };
      },
    },
    transactionSync<T>(fn: () => T) {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  } as unknown as RawHeldStorage;
  let failing = false;
  const sorted = [...objects.keys()].sort();
  const bucket = {
    get: async (key: string) => {
      if (failing) throw new Error('unavailable');
      const data = objects.get(key);
      return data ? { size: data.byteLength, arrayBuffer: async () => data.slice().buffer } : null;
    },
    list: async ({ prefix, startAfter = '', limit = 1000 }: { prefix: string; startAfter?: string; limit?: number }) => {
      const keys = sorted.filter(key => key.startsWith(prefix) && key > startAfter);
      return { objects: keys.slice(0, limit).map(key => ({ key, size: objects.get(key)!.byteLength })), truncated: keys.length > limit };
    },
    put: vi.fn(async (key: string, data: ArrayBuffer) => { objects.set(key, new Uint8Array(data)); }),
  };
  const ds = timetable(), journal = new HistoryJournal(storage, ds, ds.meta.feedVersion);
  journal.setEnabled(true, morning);
  const archive = new HistoryArchive(storage, journal, bucket as unknown as HistoryBucket, undefined, () => morning);
  const notice = vi.fn();
  const make = (unsaved = false) => new EstimateScore(storage, journal, bucket as unknown as HistoryBucket & typeof bucket, archive,
    new TroubleArchive(bucket), notice, () => unsaved);
  return { db, objects, bucket, make, notice, storage, fail: (on: boolean) => { failing = on; },
    saved: () => db.prepare("SELECT 1 FROM sqlite_master WHERE name='dale_estimate_days'").get()
      ? db.prepare('SELECT body FROM dale_estimate_days WHERE day=?').get(day)?.body as string | undefined : undefined,
    checkpoint: () => db.prepare('SELECT body FROM dale_estimate_checkpoints WHERE day=?').get(day)?.body as Uint8Array | undefined };
}

async function run(h: ReturnType<typeof harness>, restart = false) {
  let job = h.make(), steps = 0;
  for (; steps < 300 && !h.saved(); steps++) {
    await job.step(morning, 5000);
    const health = job.health(morning);
    expect(health.retryAt, JSON.stringify(health)).toBeNull();
    if (restart) job = h.make();
  }
  expect(h.saved()).toBeDefined();
  return { steps, report: JSON.parse(h.saved()!) };
}

/** The offline tool's own answer on the same saves. */
async function offline(objects: Map<string, Uint8Array<ArrayBuffer>>) {
  const reader: EtaBacktestReader = {
    list: async prefix => ({ objects: [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, body]) => [key, body.length] as const) }),
    get: async key => objects.get(key),
  };
  return (await runEtaBacktest(reader, '2026-12-29', '2026-12-30')).njtEstimates.betweenFixes.byRoute;
}

const saves = dayOfSaves();

it('gives the offline scorer own counts for every route and lead time, with a new start after every step', async () => {
  const h = harness(saves), { report, steps } = await run(h, true), expected = await offline(saves);
  expect(report).toMatchObject({ date: day, unreadable: 0, withoutEstimates: 0, trips: 0, ofTrips: 50 });
  expect(report.leftOut).toBeUndefined();
  expect(steps).toBeGreaterThan(30);
  expect(Object.keys(report.routes).sort()).toEqual(['165T', '166']);
  for (const route of ['165T', '166']) NJT_HORIZONS.forEach((lead, i) => {
    const mine = report.routes[route][i], theirs = expected[route]![lead]!;
    const checked = checkedEstimates(mine);
    expect(checked, `${route} ${lead}`).toBe(theirs.scored);
    expect(mine.within3 / checked).toBe(theirs.within3Min);
    expect(mine.unchecked).toEqual([theirs.abstained['passed-first'], theirs.abstained['skipped-over'], theirs.abstained.none]);
    if (checked % 2) {
      const median = theirs.medianSeconds!, minutes = Math.abs(median) < 60 ? 0 : Math.round(Math.abs(median) / 60);
      expect(usualEstimateMinutes(mine)).toBe(median < 0 ? -minutes || 0 : minutes);
    }
  });
  expect(checkedEstimates(report.routes['166'][1])).toBeGreaterThan(40);
  // The result is in the archive under its own hash, and nothing of the working state is left.
  const file = [...h.objects.keys()].find(key => key.startsWith('rollups/v1/estimates/'))!;
  expect(file).toBe(`rollups/v1/estimates/${day}/m1-${sha(h.objects.get(file)!)}.json`);
  expect(JSON.parse(Buffer.from(h.objects.get(file)!).toString())).toEqual({ methodVersion: 1, ...report });
  expect(h.checkpoint()).toBeUndefined();
  expect(readEstimateScores(h.storage, 28)).toEqual([report]);
  expect(h.make().health(morning)).toMatchObject({ newestCountedDay: day, countedDays: 1, leftOut: [] });
}, 60_000);

it('notices when NJ Transit own numbers move: the comparison is not with itself', async () => {
  const moved = new Map(saves), key = [...moved.keys()].filter(name => name.includes('/batches/') && name.endsWith('.gz'));
  for (const name of key.slice(300, 900)) moved.delete(name);
  expect(await offline(moved)).not.toEqual(await offline(saves));
}, 60_000);

it('goes on through a new timetable in the middle of the day', async () => {
  const swapped = dayOfSaves({ swapAt: east('14:00') }), { report } = await run(harness(swapped)), expected = await offline(swapped);
  expect(report.leftOut).toBeUndefined();
  expect(checkedEstimates(report.routes['166'][1])).toBe(expected['166']![10]!.scored);
  expect(report.routes['166'][1].within3).toBe(Math.round(expected['166']![10]!.within3Min! * expected['166']![10]!.scored));
}, 60_000);

it.each([
  ['a stop of over 10 minutes', { skip: (at: number) => at > east('12:00') && at < east('12:12') }, 'gap'],
  ['saves that end early', { skip: (at: number) => at > east('02:00', '2026-12-30') }, 'gap'],
  ['too many saves without estimates', { omit: (at: number) => at > east('08:00') && at < east('10:00') }, 'no-estimates'],
  ['too many trips with two buses', { secondBus: (trip: number) => trip % 10 === 0 }, 'two-buses'],
] satisfies [string, Options, string][])('leaves out a day with %s, whole, and says so', async (_, options, reason) => {
  const h = harness(dayOfSaves(options)), { report } = await run(h);
  expect(report.leftOut).toBe(reason);
  expect(readEstimateScores(h.storage, 28)).toEqual([]);
  expect(h.make().health(morning).leftOut).toEqual([{ day, reason }]);
}, 60_000);

it('keeps a day with a short stop, a few saves without estimates, and a stop after the last bus', async () => {
  const h = harness(dayOfSaves({ skip: at => at > east('12:00') && at < east('12:10') || at > east('05:30', '2026-12-30'),
    omit: at => at > east('08:00') && at < east('09:00') })), { report } = await run(h);
  expect(report.leftOut).toBeUndefined();
  expect(report.withoutEstimates).toBe(59);
}, 60_000);

it('waits for saves still on their way, and for the whole day to be in', async () => {
  const h = harness(saves);
  expect(h.make(true).hasWork(morning)).toBe(true); // Its tables are made first.
  await h.make(true).step(morning, 5000);
  expect(h.make(true).hasWork(morning)).toBe(false);
  expect(h.make(true).health(morning).reason).toBe('archive-pending');
  await h.make().step(morning, 5000);
  expect(h.make().health(morning).inProgress?.day).toBe(day);
  // A minute before, the newest whole day is the 28th, which has nothing saved at all.
  expect(h.make().health(morning - MINUTE).inProgress).toBeNull();
});

it('starts a day again when its saved work is damaged, and says so', async () => {
  const h = harness(saves), job = h.make();
  for (let i = 0; i < 4; i++) await job.step(morning, 5000);
  const before = JSON.parse(gunzipSync(h.checkpoint()!).toString());
  expect(before.saves).toBeGreaterThan(60);
  h.db.prepare('UPDATE dale_estimate_checkpoints SET body=?').run(h.checkpoint()!.slice(0, 500));
  await job.step(morning, 5000);
  expect(job.health(morning).lastFailure?.reason).toBe('checkpoint-invalid');
  expect(JSON.parse(gunzipSync(h.checkpoint()!).toString()).saves).toBeLessThanOrEqual(32);
});

it('backs off when the archive fails and loses nothing', async () => {
  const h = harness(saves), job = h.make();
  for (let i = 0; i < 3; i++) await job.step(morning, 5000);
  const before = h.checkpoint();
  h.fail(true);
  await job.step(morning, 5000);
  expect(job.health(morning)).toMatchObject({ state: 'retrying', reason: 'archive-retry' });
  expect(h.checkpoint()).toEqual(before);
  h.fail(false);
  await job.step(morning + 2 * MINUTE, 5000);
  expect(job.health(morning + 2 * MINUTE).retryAt).toBeNull();
  expect(h.checkpoint()).not.toEqual(before);
});

it('fits a whole day, twice, in its own daily allowance', async () => {
  const h = harness(saves);
  await run(h);
  const { used } = h.make().health(morning).budget;
  // These saves are a minute apart; the real ones are 30 seconds apart.
  for (const kind of ['steps', 'a', 'b', 'writes'] as const) expect(used[kind] * 2 * 2, kind).toBeLessThanOrEqual(LIMITS[kind]);
}, 60_000);

it('closes a trip half an hour after its bus went quiet past the last stop, and every trip after three', () => {
  const ds = timetable(), end = east('04:25'), over = (at: number, last?: number, id = 'trip-0') => tripOver(ds, date, at)(`${id}@${date}`, last);
  expect(serviceSpan(ds, date)).toEqual({ from: east('04:00'), to: east('04:22:20', '2026-12-30') });
  expect(over(end + 31 * MINUTE, end)).toBe(true);
  expect(over(end + 30 * MINUTE, end)).toBe(false);
  expect(over(end + 40 * MINUTE, end + 15 * MINUTE)).toBe(false);
  expect(over(end + 2 * HOUR)).toBe(false);
  expect(over(end + 3 * HOUR + 1, end + 3 * HOUR)).toBe(true);
  expect(over(end + 9 * HOUR, undefined, 'gone')).toBe(false);
  expect(over(end + 4 * HOUR, end, 'gone')).toBe(true);
});

it('scores a day the same in one go and when saved, closed and picked up again at any save', () => {
  // The unit under the job: a save in the middle of a GPS bracket, with an estimate frozen and a pass waiting.
  const ds = timetable(), id = `trip-0@${date}`, at = east('04:00');
  const feed = (replay: EstimateReplay, pause: boolean) => {
    const step = (fn: (r: EstimateReplay) => void) => { fn(replay); if (pause) replay = EstimateReplay.restore(JSON.parse(JSON.stringify(replay.save(date)))); };
    step(r => r.updates([{ tripInstanceId: id, observedAt: at, predictionRows: [[1, 300, 0], [2, 600, 0], [3, 900, 1]] }], false, ds, at, date));
    for (const [stop, seconds] of [[1, 340], [2, 560], [3, 1300]] as const) step(r => r.pass({
      key: { route: '165T', stopId: `s${stop}`, direction: 0, schedMinute: 240, dayType: 'weekday' }, serviceDate: date,
      arrivedAt: at + seconds * 1000, delaySeconds: 0, how: 'between-fixes' },
    { tripInstanceId: id, stopId: `s${stop}`, stopIndex: stop, observedAt: at + seconds * 1000, notBefore: at + (seconds - 20) * 1000,
      notAfter: at + (seconds + 20) * 1000 }, at, date, 'bus'));
    step(r => r.advance(at + 15 * MINUTE, {}));
    step(r => r.advance(at + 40 * MINUTE, {}));
    step(r => r.closeTrips(date, () => true));
    step(r => r.updates([{ tripInstanceId: id, observedAt: at + HOUR, predictionRows: [[4, 300, 0]] }], false, ds, at + HOUR, date));
    replay.closeDates('99999999', new Map());
    return replay.dayCounts(date);
  };
  const whole = feed(new EstimateReplay(), false);
  expect(feed(new EstimateReplay(), true)).toEqual(whole);
  expect(whole).toMatchObject({ trips: 0, ofTrips: 1 });
  const [five, ten, fifteen] = whole.routes['165T']!;
  expect(five!.late).toEqual([0, 1]);
  expect(ten!.early).toEqual([0, 1]);
  expect(fifteen!.late).toEqual([...Array(13).fill(0), 1]);
  expect([five!.within3, ten!.within3, fifteen!.within3]).toEqual([1, 1, 0]);
});
