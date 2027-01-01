import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import bindings from 'gtfs-realtime-bindings';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { packRawAnswers, rawPackName, RAW_PACK_QUARTER_MS } from '../../src/domain/rawPack';
import { createTrainLatenessState, finishTrainDay, foldTrainUpdates, trainLatenessWindow } from '../../src/domain/trainLateness';
import { DATABASE_HEADROOM_BYTES } from '../../worker/arrival-confidence';
import { HistoryArchive, type HistoryBucket } from '../../worker/history-archive';
import { EstimateScore } from '../../worker/estimate-score';
import { HistoryJournal, type HistoryStorage } from '../../worker/history-journal';
import { createFeedClass } from '../../worker/service';
import { decodeTrainLatenessFeed } from '../../worker/train-lateness-feed';
import { readTrainLateness, TrainLateness, TRAIN_LATENESS_FEED as FEED, TRAIN_LATENESS_LIMITS as LIMITS } from '../../worker/train-lateness';
import { TransitTrouble, TROUBLE_LEDGER_LIMITS } from '../../worker/transit-trouble';
import { isoDate, utcDate } from '../../worker/transit-trouble-reducer';
import { METHOD_VERSION as BUS_METHOD } from '../../worker/transit-trouble-summary';
import { fixture, SECRET } from '../helpers/transitTrouble';

const date = '20261201', day = isoDate(date), window = trainLatenessWindow(date);
const MINUTE = 60_000, DAY = 1440 * MINUTE;
const morning = window.cutoff + 15 * MINUTE;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const rt = bindings.transit_realtime;
type Entity = bindings.transit_realtime.IFeedEntity;
const train = (id: number, at: number, date: string | null, offset = 0): Entity => ({
  id: `SYNTH_TRAIN_${id}`,
  tripUpdate: { trip: { tripId: 'synthetic', ...(date && { startDate: date }), routeId: '1' }, stopTimeUpdate: [{
    stopId: 'SYNTH_TERMINAL', arrival: { time: at / 1000 + offset, scheduledTime: at / 1000 - 361, delay: 361 + offset },
  }] },
});
function answer(at: number, entity: Entity[] = [], timestamp = at / 1000) {
  const raw = new Uint8Array(rt.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0', timestamp }, entity }).finish());
  return receipt(at, raw, timestamp);
}
function receipt(at: number, raw: Uint8Array<ArrayBuffer>, timestamp: number) {
  const gzip = new Uint8Array(gzipSync(raw));
  return { raw, gzip, manifest: { v: 1 as const, feed: FEED, receivedAt: at, sha256: sha(raw), rawBytes: raw.byteLength,
    gzipBytes: gzip.byteLength, gzipSHA256: sha(gzip), count: 1, upstreamHeaderTimestamp: timestamp, identical: 0 } };
}
type Answer = ReturnType<typeof answer>;

const databases: DatabaseSync[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of databases.splice(0)) db.close(); });

function harness() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  let peak = 0, alarm: number | null = null;
  const kv = new Map<string, unknown>();
  const beforeSql = vi.fn<(query: string) => void>();
  const storage = {
    sql: {
      get databaseSize() { return Number(db.prepare('PRAGMA page_count').get()!.page_count) * 4096; },
      exec(query: string, ...args: (string | number | null)[]) {
        beforeSql(query);
        if (query.startsWith('INSERT INTO dale_train_checkpoints')) peak = Math.max(peak, Buffer.byteLength(String(args[2])));
        const rows = db.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    },
    transactionSync<T>(fn: () => T) {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    get: async <T,>(key: string) => structuredClone(kv.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); },
    getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; }, deleteAlarm: async () => { alarm = null; },
  } satisfies HistoryStorage & Record<string, unknown>;
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const bucket = {
    get: vi.fn(async (key: string) => {
      const data = objects.get(key);
      return data ? { size: data.byteLength, arrayBuffer: async () => data.slice().buffer } : null;
    }),
    list: vi.fn(async ({ prefix, startAfter, limit }: { prefix: string; startAfter?: string; limit: number }) => {
      const keys = [...objects.keys()].filter(key => key.startsWith(prefix) && (!startAfter || key > startAfter)).sort();
      return { objects: keys.slice(0, limit).map(key => ({ key, size: objects.get(key)!.byteLength })), truncated: keys.length > limit };
    }),
    put: vi.fn(async (key: string, data: ArrayBuffer, options: Parameters<HistoryBucket['put']>[2]) => {
      expect(options.onlyIf).toEqual({ etagDoesNotMatch: '*' });
      expect(options.httpMetadata).toEqual({ contentType: 'application/json', cacheControl: 'private, no-store' });
      expect(Buffer.from(options.sha256!).toString('hex')).toBe(sha(new Uint8Array(data)));
      if (!objects.has(key)) objects.set(key, new Uint8Array(data));
    }),
  };
  const prefix = (at: number) => `raw/v1/${utcDate(at)}/${FEED}/`;
  const single = ({ manifest, gzip }: Answer) => {
    const key = prefix(manifest.receivedAt) + `${manifest.receivedAt}-${manifest.sha256}.pb.gz`;
    objects.set(key, gzip);
    objects.set(key + '.manifest.json', bytes(manifest));
    return key;
  };
  const pack = (answers: Answer[]) => {
    const data = packRawAnswers(answers);
    const key = prefix(answers[0]!.manifest.receivedAt) + rawPackName(answers, sha(data));
    objects.set(key, data);
    return key;
  };
  const ds = fixture(), journal = new HistoryJournal(storage, ds, ds.meta.feedVersion);
  journal.setEnabled(true, morning);
  const archive = new HistoryArchive(storage, journal, bucket, undefined, () => morning);
  const notice = vi.fn();
  const make = () => new TrainLateness(storage, journal, bucket, archive, notice);
  const job = make();
  const read = (from = day, to = from) => readTrainLateness(storage, from, to);
  const checkpoint = (dayToRead = day) =>
    db.prepare('SELECT body FROM dale_train_checkpoints WHERE day=?').get(dayToRead)?.body as string | undefined;
  const files = () => [...objects.keys()].filter(key => key.startsWith('rollups/v1/trains/'));
  const writes = () => Number(db.prepare('SELECT total_changes() AS n').get()!.n);
  return { storage, db, objects, bucket, beforeSql, journal, archive, ds, make, job, notice, read, checkpoint, files, single, pack,
    writes, peak: () => peak };
}

type Harness = ReturnType<typeof harness>;

async function finish(h: Harness, clock = morning, target = day, restart = false) {
  const now = clock;
  for (let n = 0; n < LIMITS.steps && h.read(target).days.length === 0; n++) {
    const job = restart ? h.make() : h.job;
    await job.step(now, 5000);
    const health = job.health(now);
    expect(health.retryAt, JSON.stringify(health)).toBeNull();
  }
  expect(h.read(target).days).toHaveLength(1);
}

function direct(date: string, answers: Answer[]) {
  let state = createTrainLatenessState(date);
  for (const item of answers) state = foldTrainUpdates(state, decodeTrainLatenessFeed(item.raw, item.manifest.receivedAt)!);
  const result = finishTrainDay(state);
  return { date: isoDate(date), ...result, rows: [...result.rows].sort((a, b) => a.line.localeCompare(b.line)) };
}

function sameDay(h: Harness, expected: ReturnType<typeof direct>, unreadable = 0) {
  const { rows, ...oneDay } = expected;
  expect(h.read(expected.date)).toEqual({ days: [{ ...oneDay, unreadable }], rows });
  const file = h.files().find(key => key.includes(expected.date));
  expect(file).toBeDefined();
  expect(file).toBe(`rollups/v1/trains/${expected.date}/m1-${sha(h.objects.get(file!)!)}.json`);
  expect(JSON.parse(new TextDecoder().decode(h.objects.get(file!)))).toMatchObject({ methodVersion: 1, ...oneDay, unreadable });
}

function seed(h: Harness, answers: Answer[], mode: 'single' | 'packed' | 'mixed') {
  const packs = new Map<number, Answer[]>();
  for (const [i, item] of answers.entries()) {
    if (mode === 'single' || mode === 'mixed' && i % 2 === 0) { h.single(item); continue; }
    const quarter = Math.floor(item.manifest.receivedAt / RAW_PACK_QUARTER_MS);
    if (!packs.has(quarter)) packs.set(quarter, []);
    packs.get(quarter)!.push(item);
  }
  for (const group of packs.values()) h.pack(group);
}

describe('nightly train lateness', () => {
  it.each(['single', 'packed', 'mixed'] as const)('folds a full 2,880-answer, 750-train day through %s across restarts', async mode => {
    const h = harness();
    const answers = Array.from({ length: 2880 }, (_, i) => {
      const at = window.start + (i + 1) * 30_000, id = i % 750;
      // One undated entity per answer makes a duplicate fold observable; each archive answer has its own feed time.
      return answer(at, [train(id, at, date, -1 * (id % 8)), train(900, at, null)]);
    });
    const expected = direct(date, answers);
    seed(h, answers, mode);
    const before = h.writes();
    await finish(h, morning, day, true);
    sameDay(h, expected);
    expect(expected.completeness.missingStartDates).toBe(2880);
    expect(expected.rows.reduce((sum, row) => sum + row.measured, 0)).toBe(750);
    expect(h.checkpoint()).toBeUndefined();
    expect(h.files()).toHaveLength(1);
    const used = h.make().health(morning).budget.used;
    expect(h.bucket.get.mock.calls.length).toBeLessThanOrEqual(used.b);
    const originals = h.bucket.get.mock.calls.map(([key]) => key).filter(key => key.endsWith('.pb.gz') || key.endsWith('.pb.gz.manifest.json'));
    expect(new Set(originals).size).toBe(originals.length);
    if (mode === 'single') expect(originals).toHaveLength(2 * answers.length);
    expect(h.bucket.list.mock.calls.length + 1).toBeLessThanOrEqual(used.a);
    expect(h.writes() - before).toBeLessThanOrEqual(used.writes);
    if (process.env.TRAIN_LATENESS_METER === '1') console.info('train meter', JSON.stringify({
      mode, checkpointBytes: h.peak(), gets: h.bucket.get.mock.calls.length, lists: h.bucket.list.mock.calls.length,
      puts: h.bucket.put.mock.calls.length, sqliteRowWrites: h.writes() - before, used,
    }));
  }, 45_000);

  it('counts bad .pb.gz receipts, bodies, hashes and protobuf once, leaving the gap to the domain', async () => {
    const h = harness(), at = window.start;
    const a = answer(at), good = answer(at + 7 * MINUTE, [train(10, at + 7 * MINUTE, date)]);
    h.single(a); h.single(good);
    for (let i = 1; i <= 6; i++) {
      const savedAt = at + i * MINUTE;
      const item = i === 5 ? receipt(savedAt, Uint8Array.of(255, 255), savedAt / 1000) : answer(savedAt);
      const key = h.single(item);
      if (i === 1) h.objects.delete(key + '.manifest.json');
      if (i === 2) h.objects.delete(key);
      if (i === 3) h.objects.set(key, new Uint8Array(item.gzip.byteLength));
      if (i === 4) h.objects.set(key + '.manifest.json', bytes({ ...item.manifest, sha256: '0'.repeat(64) }));
      if (i === 6) {
        const broken = new Uint8Array(item.gzip.byteLength);
        h.objects.set(key, broken);
        h.objects.set(key + '.manifest.json', bytes({ ...item.manifest, gzipSHA256: sha(broken) }));
      }
    }
    // A manifest whose upstream clock disagrees with the verified bytes is also unreadable.
    const wrongClock = answer(at + 8 * MINUTE);
    h.single({ ...wrongClock, manifest: { ...wrongClock.manifest, upstreamHeaderTimestamp: wrongClock.manifest.upstreamHeaderTimestamp + 1 } });
    const wrongGzipHash = answer(at + 9 * MINUTE);
    h.single({ ...wrongGzipHash, manifest: { ...wrongGzipHash.manifest, gzipSHA256: '0'.repeat(64) } });
    const tail = Array.from({ length: 144 }, (_, i) => answer(at + (i + 1) * 10 * MINUTE));
    seed(h, tail, 'single');
    await finish(h);
    sameDay(h, direct(date, [a, good, ...tail]), 8);
    expect(h.read().days[0]!.completeness.complete).toBe(true);
  });

  it('handles a corrupt pack once and never folds a receipt found both in a pack and on its own', async () => {
    const h = harness(), at = window.start;
    const common = answer(at + MINUTE, [train(99, at + MINUTE, null)]);
    const earlier = answer(at + 30_000);
    h.single(common); h.pack([earlier, common]);
    const key = h.pack([answer(at + 5 * MINUTE)]);
    h.objects.set(key, new Uint8Array(h.objects.get(key)!.byteLength));
    await finish(h, morning, day, true);
    sameDay(h, direct(date, [earlier, common]), 1);
  });

  it.each([['rejection', 0], ['rejection', 2], ['timeout', 0], ['timeout', 2]] as const)(
    'keeps what it read before a temporary R2 %s after %i files', async (type, before) => {
    const h = harness(), at = window.start;
    const answers = Array.from({ length: 75 }, (_, i) => answer(at + i * 30_000, [train(100 + i, at + i * 30_000, date)]));
    seed(h, answers, 'single');
    await h.job.step(morning, 5000);
    const checkpoint = h.checkpoint(), { progress } = h.db.prepare('SELECT progress FROM dale_train_checkpoints').get()!;
    const get = h.bucket.get.getMockImplementation()!;
    const failing = `${answers[40 + before]!.manifest.receivedAt}-`;
    h.bucket.get.mockImplementation(key => {
      if (!key.includes(failing)) return get(key);
      if (type === 'rejection') return Promise.reject(new Error('SYNTH_PRIVATE_ERROR'));
      return new Promise(() => {});
    });
    await h.job.step(morning, type === 'timeout' ? 300 : 5000);
    if (before) expect(h.db.prepare('SELECT progress FROM dale_train_checkpoints').get()!.progress).toBe(Number(progress) + before * 30_000);
    else expect(h.checkpoint()).toBe(checkpoint);
    // Out of time after some files is an ordinary end of a step, so the next one goes straight on.
    const waits = type === 'rejection' || !before;
    if (waits) expect(h.job.health(morning)).toMatchObject({ state: 'retrying',
      lastFailure: { reason: type === 'timeout' ? 'archive-timeout' : 'archive-retry', at: morning } });
    else expect(h.job.health(morning)).toMatchObject({ retryAt: null, lastFailure: null });
    expect(JSON.stringify(h.job.health(morning))).not.toContain('SYNTH_PRIVATE_ERROR');
    if (waits) {
      // Every step lists first. A read the failed step had already started may still be finishing, so gets don't count.
      h.bucket.list.mockClear();
      await h.job.step(morning + MINUTE - 1, 5000);
      expect(h.bucket.list).not.toHaveBeenCalled();
    }
    h.bucket.get.mockImplementation(get);
    await finish(h, waits ? morning + MINUTE : morning);
    sameDay(h, direct(date, answers));
  });

  it('reads a full step of single files in time when every archive read is slow, and never more than it reserved', async () => {
    const h = harness(), at = window.start;
    const answers = Array.from({ length: 50 }, (_, i) => answer(at + i * 30_000, [train(100 + i, at + i * 30_000, date)]));
    seed(h, answers, 'single');
    const get = h.bucket.get.getMockImplementation()!;
    let open = 0, most = 0;
    h.bucket.get.mockImplementation(async key => {
      most = Math.max(most, ++open);
      await new Promise(resolve => setTimeout(resolve, 20));
      open--;
      return get(key);
    });
    // One read after another needs 80 x 20 ms.
    await h.job.step(morning, 1200);
    expect(most).toBe(4);
    expect(h.bucket.get).toHaveBeenCalledTimes(80);
    expect(h.job.health(morning).budget.used.b).toBe(80);
    expect(Number(h.db.prepare('SELECT progress FROM dale_train_checkpoints').get()!.progress)).toBe(answers[39]!.manifest.receivedAt);
    h.bucket.get.mockImplementation(get);
    await finish(h);
    sameDay(h, direct(date, answers));
  });

  it('restarts the whole day when the saved state or cursor cannot be read and reports the reset', async () => {
    const h = harness(), item = answer(window.start, [train(42, window.start, date)]);
    h.single(item);
    await h.job.step(morning, 5000);
    expect(h.checkpoint()).toBeDefined();
    h.db.prepare("UPDATE dale_train_checkpoints SET body=json_set(body,'$.state.trains',123)").run();
    await finish(h, morning, day, true);
    expect(h.make().health(morning).lastFailure).toEqual({ reason: 'checkpoint-invalid', at: morning });
    sameDay(h, direct(date, [item]));
  });

  it.each([['single', 40], ['packed', 100]] as const)('bounds each %s step to %s answers', async (mode, limit) => {
    const h = harness();
    const answers = Array.from({ length: limit + 1 }, (_, i) => {
      const at = window.start + i * 5000;
      return answer(at, [train(50, at, null)]);
    });
    seed(h, answers, mode);
    await h.job.step(morning, 5000);
    expect(JSON.parse(h.checkpoint()!).state.missingStartDates).toBe(limit);
    await finish(h, morning, day, true);
    sameDay(h, direct(date, answers));
  });

  it('reserves reads only for the packs a step can open when a single file sits later in the day', async () => {
    const h = harness();
    const packed = Array.from({ length: 24 }, (_, i) => answer(window.start + i * RAW_PACK_QUARTER_MS, [train(i, window.start + i * RAW_PACK_QUARTER_MS, date)]));
    const alone = answer(window.start + 25 * RAW_PACK_QUARTER_MS, [train(90, window.start + 25 * RAW_PACK_QUARTER_MS, date)]);
    seed(h, packed, 'packed');
    h.single(alone);
    await h.job.step(morning, 5000);
    expect(h.bucket.get).toHaveBeenCalledTimes(3);
    expect(h.job.health(morning).budget.used.b).toBe(3);
    await finish(h, morning, day, true);
    sameDay(h, direct(date, [...packed, alone]));
  });

  it('remembers across a restart that there was no room for the checkpoint, so it does not read the page again', async () => {
    const h = harness(), item = answer(window.start, [train(24, window.start, date)]);
    h.single(item);
    await h.make().step(morning, 5000);
    h.db.exec('DELETE FROM dale_train_checkpoints');
    const room = vi.spyOn(h.storage.sql, 'databaseSize', 'get').mockReturnValue(DATABASE_HEADROOM_BYTES - 1);
    await h.make().step(morning + MINUTE, 5000);
    expect(h.checkpoint()).toBeUndefined();
    const lists = h.bucket.list.mock.calls.length;
    expect(h.make().health(morning + MINUTE)).toMatchObject({ state: 'limited', reason: 'database-size' });
    await h.make().step(morning + MINUTE + 1, 5000);
    expect(h.bucket.list).toHaveBeenCalledTimes(lists);
    room.mockRestore();
    await finish(h, morning + 3 * MINUTE, day, true);
    sameDay(h, direct(date, [item]));
  });

  it('clears the lines of an earlier count when a recount finds nothing saved', async () => {
    const h = harness(), item = answer(window.start, [train(24, window.start, date)]);
    const key = h.single(item);
    await finish(h);
    expect(h.read().rows.length).toBeGreaterThan(0);
    h.db.exec('DELETE FROM dale_train_days');
    h.objects.delete(key); h.objects.delete(key + '.manifest.json');
    for (let n = 0; n < 8; n++) await h.make().step(morning, 5000);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM dale_train_days WHERE day=?').get(day)!.n).toBe(1);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM dale_train_lines WHERE day=?').get(day)!.n).toBe(0);
  });

  it('counts a leftover day and the next full day of single files inside one UTC day of its own limits', async () => {
    // Dec 27, 2026: Dec 25 finished late, and Dec 26 then stopped at 94% on the daily read limit.
    const h = harness(), next = '20261202', nextWindow = trainLatenessWindow(next);
    const polls = (service: string, { start, cutoff }: typeof window) => {
      for (let at = start; at <= cutoff; at += 30_000) h.single(answer(at, [train(at % 750, at, service)]));
    };
    polls(date, window); polls(next, nextWindow);
    await h.job.step(morning, 5000);
    await h.job.step(morning, 5000);
    expect(h.read().days).toHaveLength(0);
    const utcMidnight = Date.parse('2026-12-03T00:00:00Z');
    await finish(h, utcMidnight);
    await finish(h, nextWindow.cutoff + 15 * MINUTE, isoDate(next));
    const { used } = h.job.health(nextWindow.cutoff + 15 * MINUTE).budget;
    expect(used.b).toBeGreaterThan(12_000);
    expect(h.notice).not.toHaveBeenCalled();
  }, 60_000);

  it('tries again at once when a Worker with another limit starts, and keeps waiting under the same one', async () => {
    const h = harness(), item = answer(window.start, [train(24, window.start, date)]);
    h.single(item);
    await h.job.step(morning, 5000);
    await h.job.step(morning, 5000);
    h.db.prepare("UPDATE dale_train_control SET body=json_set(body, '$.used.b', ?)").run(LIMITS.b);
    await h.job.step(morning, 5000);
    expect(h.job.health(morning)).toMatchObject({ state: 'limited', reason: 'class-b' });
    expect(h.job.health(morning).lastRefusedLimit).toEqual({ reason: 'class-b', at: morning });
    const calls = h.bucket.list.mock.calls.length;
    await h.make().step(morning + MINUTE, 5000);
    expect(h.bucket.list).toHaveBeenCalledTimes(calls);
    // The stop left by the Worker before this one: 7,200 reads used, and no note of the limit that stopped it.
    h.db.prepare("UPDATE dale_train_control SET body=json_remove(json_set(body, '$.used.b', 7190), '$.lastLimit.allowed')").run();
    const updated = h.make();
    expect(updated.hasWork(morning + MINUTE)).toBe(true);
    for (let n = 0; n < 5 && !h.read().days.length; n++) await updated.step(morning + MINUTE, 5000);
    sameDay(h, direct(date, [item]));
  });

  it('coalesces overlapping steps', async () => {
    const h = harness();
    h.single(answer(window.start));
    await Promise.all([h.job.step(morning, 5000), h.job.step(morning, 5000)]);
    expect(h.bucket.list).toHaveBeenCalledTimes(1);
    expect(h.job.health(morning).budget.used.steps).toBe(1);
  });

  it.each(['steps', 'class-a', 'class-b', 'writes', 'spare-writes', 'archive-space', 'database-size', 'shared-a', 'shared-b'] as const)(
    'refuses %s before I/O or a checkpoint write and resumes with the bus allowance intact', async limit => {
      const h = harness(), first = answer(window.start, [train(24, window.start, date)]);
      h.single(first);
      // After 6:15 AM the next UTC day begins before the newest eligible service date changes.
      await h.job.step(morning, 5000);
      if (limit === 'archive-space' || limit === 'class-b' || limit === 'shared-b') await h.job.step(morning, 5000);
      // Finalization reserves the result-file read even when the last replay partition was empty.
      const before = h.checkpoint(), counts = () => [h.bucket.list.mock.calls.length, h.bucket.get.mock.calls.length, h.bucket.put.mock.calls.length];
      h.db.exec('CREATE TABLE dale_trouble_control(method INTEGER PRIMARY KEY, body TEXT)');
      h.db.prepare('INSERT INTO dale_trouble_control VALUES(?,?)').run(BUS_METHOD, '{"a":4,"b":6,"steps":2,"writes":7}');
      const bus = h.db.prepare('SELECT body FROM dale_trouble_control');
      const busBefore = bus.get();
      const ownFields: Partial<Record<typeof limit, keyof typeof LIMITS>> = { steps: 'steps', 'class-a': 'a', 'class-b': 'b', writes: 'writes' };
      const field = ownFields[limit];
      if (field) h.db.prepare("UPDATE dale_train_control SET body=json_set(body, ?, ?)").run('$.used.' + field, LIMITS[field]);
      if (limit === 'shared-a' || limit === 'shared-b') {
        const a = limit === 'shared-a';
        h.db.prepare(`UPDATE dale_archive_days SET ${a ? 'class_a' : 'class_b'}=?`).run(a ? TROUBLE_LEDGER_LIMITS.a : TROUBLE_LEDGER_LIMITS.b);
      }
      const noSpace = limit === 'archive-space' ? vi.spyOn(h.archive, 'reserveDerivedBytes').mockReturnValue(false) : undefined;
      const noWrites = limit === 'spare-writes' ? vi.spyOn(h.journal, 'reserveSpareWrites').mockReturnValue(false) : undefined;
      const noDb = limit === 'database-size' ? vi.spyOn(h.storage.sql, 'databaseSize', 'get').mockReturnValue(DATABASE_HEADROOM_BYTES) : undefined;
      const beforeCalls = counts();
      await h.job.step(morning, 5000);
      const after = counts(), reason = limit === 'shared-a' ? 'class-a' : limit === 'shared-b' ? 'class-b' : limit;
      expect(h.job.health(morning)).toMatchObject({ state: 'limited', reason, lastRefusedLimit: { reason, at: morning } });
      expect(h.notice).toHaveBeenCalledTimes(1);
      expect(after).toEqual(limit === 'archive-space' ? [beforeCalls[0], beforeCalls[1]! + 1, beforeCalls[2]] : beforeCalls);
      expect(h.checkpoint()).toBe(before);
      expect(h.files()).toHaveLength(0);
      noSpace?.mockRestore(); noWrites?.mockRestore(); noDb?.mockRestore();
      if (limit === 'shared-a' || limit === 'shared-b') h.db.exec('DELETE FROM dale_archive_days');
      const retry = reason === 'spare-writes' || reason === 'database-size' ? morning + MINUTE : Date.parse(utcDate(morning) + 'T00:00:00Z') + DAY;
      await h.job.step(retry - 1, 5000);
      expect(counts()).toEqual(after);
      await finish(h, retry);
      expect(bus.get()).toEqual(busBefore);
      sameDay(h, direct(date, [first]));
    },
  );

  it.each(['before rows', 'before checkpoint delete'] as const)('recovers a crash %s with one verified file and atomic rows', async where => {
    const h = harness(), item = answer(window.start, [train(24, window.start, date)]);
    h.single(item);
    await h.job.step(morning, 5000);
    await h.job.step(morning, 5000);
    const failAt = where === 'before rows' ? 'DELETE FROM dale_train_lines' : 'DELETE FROM dale_train_checkpoints';
    h.beforeSql.mockImplementation(query => { if (query.startsWith(failAt)) throw new Error('synthetic crash'); });
    await h.job.step(morning, 5000);
    expect(h.job.health(morning).lastFailure?.reason).toBe('step-failed');
    expect(h.read()).toEqual({ days: [], rows: [] });
    expect(h.checkpoint()).toBeDefined();
    expect(h.files()).toHaveLength(1);
    expect(h.bucket.put).toHaveBeenCalledTimes(1);
    h.beforeSql.mockReset();
    await finish(h, morning, day, true);
    sameDay(h, direct(date, [item]));
    expect(h.checkpoint()).toBeUndefined();
    expect(h.bucket.put).toHaveBeenCalledTimes(1);
  });

  it('reuses an identical file on a rerun and keeps a changed file alongside it', async () => {
    const h = harness(), a = answer(window.start, [train(24, window.start, date)]);
    h.single(a);
    await finish(h);
    const firstFile = h.files()[0]!, original = h.objects.get(firstFile);
    const replay = () => h.db.exec('DELETE FROM dale_train_days'); // Ask for a rerun, leaving prior line rows to replace.
    replay();
    await finish(h);
    expect(h.files()).toEqual([firstFile]);
    expect(h.bucket.put).toHaveBeenCalledTimes(1);
    const b = answer(window.start + MINUTE, [train(25, window.start + MINUTE, date)]);
    h.single(b);
    replay();
    await finish(h);
    expect(h.files()).toHaveLength(2);
    expect(h.objects.get(firstFile)).toBe(original);
    expect(h.bucket.put).toHaveBeenCalledTimes(2);
    expect(h.read().rows.reduce((sum, row) => sum + row.measured, 0)).toBe(2);
    expect(h.read().rows).toHaveLength(finishTrainDay(createTrainLatenessState(date)).rows.length);
  });

  it('requires verified readback, retries an ambiguous put without double-reserving bytes', async () => {
    const h = harness(), item = answer(window.start);
    h.single(item);
    await h.job.step(morning, 5000);
    await h.job.step(morning, 5000);
    const put = h.bucket.put.getMockImplementation()!;
    const reserve = vi.spyOn(h.archive, 'reserveDerivedBytes');
    h.bucket.put.mockRejectedValueOnce(new Error('lost before write'));
    await h.job.step(morning, 5000);
    h.bucket.put.mockImplementationOnce(async (...args) => {
      await put(...args);
      h.bucket.get.mockResolvedValueOnce(null);
    });
    const retry = morning + MINUTE;
    await h.job.step(retry, 5000);
    expect(h.job.health(retry).lastFailure?.reason).toBe('result-readback');
    expect(h.read().days).toHaveLength(0);
    expect(reserve).toHaveBeenCalledTimes(1);
    await finish(h, retry + 2 * MINUTE);
    expect(h.bucket.put).toHaveBeenCalledTimes(2);
    expect(h.files()).toHaveLength(1);
  });

  it('takes the newest ready day first, then resumes the older one, then every day before it with no wait between', async () => {
    const h = harness(), nextDate = '20261202', next = isoDate(nextDate);
    const later = trainLatenessWindow(nextDate);
    const previous = '2026-11-30', prev = answer(trainLatenessWindow('20261130').start + 30_000);
    seed(h, [prev], 'single');
    const older = answer(trainLatenessWindow('20261128').start + 30_000);
    seed(h, [older], 'packed');
    const answers = Array.from({ length: 65 }, (_, i) => answer(window.start + i * 30_000));
    seed(h, answers, 'single');
    const nextAnswer = answer(later.start, [train(8, later.start, nextDate)]);
    h.pack([nextAnswer]);
    await h.job.step(morning, 5000);
    const ready = later.cutoff + 15 * MINUTE;
    await h.job.step(ready - 1, 5000);
    expect(h.checkpoint(next)).toBeUndefined();
    const preempted = h.checkpoint();
    await h.job.step(ready, 5000);
    expect(h.checkpoint()).toBe(preempted);
    await finish(h, ready, next);
    sameDay(h, direct(nextDate, [nextAnswer]));
    expect(h.checkpoint()).toBe(preempted);

    await finish(h, ready);
    sameDay(h, direct(date, answers));
    expect(h.read(day, next).days.map(row => row.date)).toEqual([day, next]);
    expect(h.read(day, next).rows).toHaveLength(2 * h.read(day).rows.length);
    // Single files need no packing first, and the same day goes on to the next older one.
    await finish(h, ready, previous, true);
    sameDay(h, direct('20261130', [prev]));
    // 11/29 is empty: it is passed, not shown, and the day before it is still reached.
    await finish(h, ready, '2026-11-28', true);
    sameDay(h, direct('20261128', [older]));
    expect(h.read('2026-11-29')).toEqual({ days: [], rows: [] });
    expect(h.make().health(ready).countedDays).toBe(4);
    for (let i = 0; i < 30; i++) await h.make().step(ready, 5000);
    // Rail saving began on 11/25, so nothing before that service day is ever looked for.
    expect(h.db.prepare('SELECT MIN(day) AS day FROM dale_train_days').get()!.day).toBe('2026-11-25');
    expect(h.bucket.list.mock.calls.every(([o]) => !o.prefix.includes('2026-11-24'))).toBe(true);
    expect(h.make().hasWork(ready)).toBe(false);
  });

  it('starts an older day only with room for all of it, so filling in never hits a limit', async () => {
    for (const [field, room] of [['steps', 150], ['a', 200], ['b', 8_000], ['writes', 1_000]] as const) {
      const h = harness(), older = '2026-11-30';
      seed(h, [answer(trainLatenessWindow('20261130').start + 30_000)], 'single');
      seed(h, [answer(window.start)], 'single');
      await finish(h);
      const use = (used: number) => h.db.prepare("UPDATE dale_train_control SET body=json_set(body, ?, ?)").run('$.used.' + field, used);
      use(LIMITS[field] - 2 * room + 1);
      expect(h.make().hasWork(morning), field).toBe(false);
      for (let i = 0; i < 3; i++) await h.make().step(morning, 5000);
      expect(h.checkpoint(older)).toBeUndefined();
      expect(h.make().health(morning)).toMatchObject({ state: 'waiting', reason: 'waiting', lastRefusedLimit: null });
      use(LIMITS[field] - 2 * room);
      expect(h.make().hasWork(morning), field).toBe(true);
      // A day already begun goes on, even with less left.
      await h.make().step(morning, 5000);
      expect(h.checkpoint(older)).toBeDefined();
      use(LIMITS[field] - room);
      expect(h.make().hasWork(morning), field).toBe(true);
      expect(h.notice).not.toHaveBeenCalled();
      // The next UTC day has its room back.
      use(LIMITS[field]);
      await finish(h, morning + DAY, older);
    }
  });

  it('counts a day only after its waiting answers reach the archive, and lets the bus job run meanwhile', async () => {
    const h = harness(), answers = [answer(window.start), answer(window.start + 30_000, [train(4, window.start + 30_000, date)])];
    seed(h, [answers[0]!], 'single');
    let waiting = true;
    const unsaved = vi.fn((from: number, to: number) => waiting && from === window.start && to === window.cutoff);
    const make = () => new TrainLateness(h.storage, h.journal, h.bucket, h.archive, h.notice, unsaved);
    for (let i = 0; i < 5; i++) {
      await make().step(morning, 5000);
      expect(make().hasWork(morning)).toBe(false);
    }
    expect(h.bucket.list).not.toHaveBeenCalled();
    expect(h.read().days).toEqual([]);
    expect(make().health(morning)).toMatchObject({ state: 'waiting', reason: 'archive-pending', retryAt: null });
    seed(h, [answers[1]!], 'packed');
    waiting = false;
    expect(make().hasWork(morning)).toBe(true);
    for (let i = 0; i < 8; i++) await make().step(morning, 5000);
    sameDay(h, direct(date, answers));
  });

  it.each(['pack', 'overflow', 'pending', 'stuck'] as const)('sees a rail answer still waiting as %s on the real actor', async where => {
    for (const at of [window.start, window.cutoff + 1]) {
      const h = harness();
      h.single(answer(window.start));
      await h.job.step(morning, 5000);
      if (where === 'pack') {
        h.db.exec(`CREATE TABLE dale_raw_packing (feed TEXT, quarter INTEGER, received_at INTEGER, label TEXT, piece INTEGER, gzip BLOB, manifest TEXT)`);
        h.db.prepare('INSERT INTO dale_raw_packing VALUES(?,?,?,?,0,?,?)').run(FEED, at - at % RAW_PACK_QUARTER_MS, at, '', new Uint8Array(1), '{}');
      } else if (where === 'overflow') {
        h.db.exec('CREATE TABLE dale_raw_overflow(key TEXT PRIMARY KEY, feed TEXT NOT NULL, received_at INTEGER NOT NULL, manifest TEXT NOT NULL)');
        h.db.prepare('INSERT INTO dale_raw_overflow VALUES(?,?,?,?)').run('synthetic', FEED, at, '{}');
      } else {
        const { newRawArchiveState } = await import('../../worker/raw-archive');
        const { manifest } = answer(at);
        await h.storage.put('state-v1', { authAt: 0, pollAt: 0, transportVersion: 2, rawArchive: { ...newRawArchiveState(), [where]: [{ key: 'synthetic', manifest }] } });
      }
      const actor = new (createFeedClass(h.ds, vi.fn(), () => morning))({ storage: { ...h.storage, kv: { get: vi.fn(), put: vi.fn() } } as never, blockConcurrencyWhile: async fn => fn() }, {
        HISTORY_COLLECTION: 'enabled', HISTORY_ARCHIVE: h.bucket, TRANSIT_TROUBLE: 'on',
      } as never);
      const { trainLateness } = await (await actor.fetch(new Request('https://worker.invalid/v1/collection'))).json();
      expect(trainLateness.reason).toBe(at === window.start ? 'archive-pending' : 'counting');
    }
  });

  it.each([['20270313', 23], ['20271106', 25]] as const)('uses Eastern wall times for the %s clock change (%s hours)', async (date, hours) => {
    const h = harness(), { start, end, cutoff } = trainLatenessWindow(date);
    const answers = Array.from({ length: hours * 6 + 1 }, (_, i) => answer(start + i * 10 * MINUTE));
    expect(answers.at(-1)!.manifest.receivedAt).toBe(end);
    seed(h, answers, 'single');
    await finish(h, cutoff + 15 * MINUTE, isoDate(date));
    expect(h.read(isoDate(date)).days[0]?.completeness).toEqual({ complete: true, hours, coveredHours: hours, missingStartDates: 0 });
  });

  it('counts answers after 4 AM only while a train from that day remains, through 6 AM at the latest', async () => {
    const h = harness(), { start, end, cutoff } = window;
    const ends = [answer(start), answer(end, [train(20, end, date, 120)]),
      answer(end + 120_000, [train(20, end + 120_000, date), train(30, end + 120_000, date, 300)]),
      answer(cutoff, [train(30, cutoff, date, 600), train(40, cutoff, date)]),
      answer(cutoff + 30_000, [train(30, cutoff + 30_000, date)])];
    seed(h, ends, 'single');
    await finish(h);
    sameDay(h, direct(date, ends.slice(0, -1)));
    expect(h.bucket.get.mock.calls.some(([key]) => key.includes(String(cutoff + 30_000)))).toBe(false);

    const endsEarly = harness(), final = answer(end + 120_000, [train(20, end + 120_000, date)]);
    const ignored = answer(end + 3 * MINUTE, [train(31, end + 3 * MINUTE, date)]);
    seed(endsEarly, [ends[0]!, ends[1]!, final, ignored], 'single');
    await finish(endsEarly);
    sameDay(endsEarly, direct(date, [ends[0]!, ends[1]!, final]));
  });

  it('gives the bus newest day priority, yields for trains, and alternates after noon on real actor wakes', async () => {
    const h = harness();
    let now = morning;
    const runs: string[] = [];
    let done = false, trains = true, estimates = false;
    vi.spyOn(TransitTrouble.prototype, 'newestDayDone').mockImplementation(() => done);
    vi.spyOn(TransitTrouble.prototype, 'step').mockImplementation(async () => { runs.push('bus'); return false; });
    vi.spyOn(TrainLateness.prototype, 'hasWork').mockImplementation(() => trains);
    vi.spyOn(TrainLateness.prototype, 'step').mockImplementation(async () => { runs.push('train'); });
    vi.spyOn(EstimateScore.prototype, 'hasWork').mockImplementation(() => estimates);
    vi.spyOn(EstimateScore.prototype, 'step').mockImplementation(async () => { runs.push('estimates'); });
    const net: typeof fetch = async url => String(url).endsWith('authenticateUser')
      ? Response.json({ Authenticated: 'True', UserToken: SECRET }) : new Response(answer(now).raw.buffer);
    const actor = new (createFeedClass(h.ds, net, () => now))({ storage: h.storage, blockConcurrencyWhile: async fn => fn() }, {
      HISTORY_COLLECTION: 'enabled', HISTORY_ARCHIVE: h.bucket, TRANSIT_TROUBLE: 'on', EARLIER_BUSES: 'public',
      NJT_API_USERNAME: SECRET, NJT_API_PASSWORD: SECRET,
    } as never);
    const wake = async (job: string) => {
      const length = runs.length;
      now = Math.max(now, (await h.storage.getAlarm()) ?? now);
      await h.storage.deleteAlarm();
      await actor.alarm();
      expect(runs.slice(length)).toEqual([job]);
    };
    await actor.fetch(new Request('https://worker.invalid/v1/collection'));
    await wake('bus');
    estimates = true;
    await wake('bus');
    done = true;
    await wake('train');
    trains = false;
    await wake('estimates');
    estimates = false;
    await wake('bus');
    done = false; trains = true; estimates = true;
    now = Date.parse('2026-12-02T11:59:00-05:00');
    await wake('bus');
    now = Date.parse('2026-12-02T12:00:00-05:00');
    await wake('train');
    await wake('bus');
    await wake('train');
    // The score never starts while the newest bus day is unfinished, however late it gets.
    trains = false;
    await wake('bus');
  });

  it.each([[true, 3_000, 4], [true, 9_000, 3], [false, 3_000, 1]] as const)(
    'one wake gives an old bus day whole steps while it moves (%s, %i ms each): %i, all before the next wake', async (moves, took, steps) => {
      const h = harness();
      let now = morning, ran = 0;
      const lefts: number[] = [];
      vi.spyOn(TransitTrouble.prototype, 'newestDayDone').mockReturnValue(true);
      vi.spyOn(TrainLateness.prototype, 'hasWork').mockReturnValue(false);
      vi.spyOn(EstimateScore.prototype, 'hasWork').mockReturnValue(false);
      vi.spyOn(TransitTrouble.prototype, 'step').mockImplementation(async (_, left) => { ran++; lefts.push(left); now += took; return moves; });
      const net: typeof fetch = async url => String(url).endsWith('authenticateUser')
        ? Response.json({ Authenticated: 'True', UserToken: SECRET }) : new Response(answer(now).raw.buffer);
      const actor = new (createFeedClass(h.ds, net, () => now))({ storage: h.storage, blockConcurrencyWhile: async fn => fn() }, {
        HISTORY_COLLECTION: 'enabled', HISTORY_ARCHIVE: h.bucket, TRANSIT_TROUBLE: 'on',
        NJT_API_USERNAME: SECRET, NJT_API_PASSWORD: SECRET,
      } as never);
      await actor.fetch(new Request('https://worker.invalid/v1/collection'));
      now = Math.max(now, (await h.storage.getAlarm()) ?? now);
      await h.storage.deleteAlarm();
      await actor.alarm();
      expect(ran).toBe(steps);
      expect(lefts.every(left => left >= 5_000)).toBe(true);
      expect(now).toBeLessThan((await h.storage.getAlarm())!);
    });

  it('requires the public bus day and the newest ghost count when the ghost reader is enabled', () => {
    const h = harness();
    const publicOnly = new TransitTrouble(h.storage, h.journal, h.bucket);
    const withGhost = new TransitTrouble(h.storage, h.journal, h.bucket, { ds: h.ds, archive: h.archive, bucket: h.bucket, board: {} as never });
    expect(publicOnly.newestDayDone(morning)).toBe(false);
    h.db.exec('CREATE TABLE dale_trouble_control(method INTEGER PRIMARY KEY, body TEXT)');
    h.db.exec('CREATE TABLE dale_trouble_days(method INTEGER, day TEXT)');
    const save = (state: object) => h.db.prepare('INSERT OR REPLACE INTO dale_trouble_control VALUES(?,?)').run(BUS_METHOD, JSON.stringify(state));
    save({ nextDate: '20261201', ghostNewestCounted: day });
    expect(withGhost.newestDayDone(morning)).toBe(false);
    save({ nextDate: '20261202' });
    expect(publicOnly.newestDayDone(morning)).toBe(false);
    h.db.prepare('INSERT INTO dale_trouble_days VALUES(?,?)').run(BUS_METHOD, day);
    expect(publicOnly.newestDayDone(morning)).toBe(true);
    expect(withGhost.newestDayDone(morning)).toBe(false);
    save({ nextDate: '20261202', ghostNewestCounted: day });
    expect(withGhost.newestDayDone(morning)).toBe(true);
  });

  it('limits collection health to aggregate diagnostics and exposes no private archive identifiers', async () => {
    const h = harness(), key = h.single(answer(window.start, [train(42, window.start, date)]));
    await h.job.step(morning, 5000);
    const actor = new (createFeedClass(h.ds, vi.fn(), () => morning))({ storage: h.storage, blockConcurrencyWhile: async fn => fn() }, {
      HISTORY_COLLECTION: 'enabled', HISTORY_ARCHIVE: h.bucket, TRANSIT_TROUBLE: 'on',
    } as never);
    const response = await actor.fetch(new Request('https://worker.invalid/v1/collection'));
    const { trainLateness } = await response.json();
    expect(trainLateness).toMatchObject({ methodVersion: 1, state: 'counting', inProgress: { day, percent: expect.any(Number) },
      budget: { used: { steps: 1 }, allowed: LIMITS }, lastFailure: null, lastRefusedLimit: null });
    const packet = JSON.stringify(trainLateness);
    expect(packet).not.toMatch(/SYNTH_TRAIN|raw\/v1|rollups\/v1|[0-9a-f]{64}/);
    expect(packet).not.toContain(key);
  });
});
