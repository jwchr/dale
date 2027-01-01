import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import bindings from 'gtfs-realtime-bindings';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Dataset } from '../../src/domain/types';
import { HistoryArchive } from '../../worker/history-archive';
import { HistoryJournal, historyContextKey, type HistoryStorage } from '../../worker/history-journal';
import { createFeedClass, createRouter } from '../../worker/service';
import { RAW_FIRST, readTrouble, TransitTrouble, TROUBLE_LEDGER_LIMITS, TROUBLE_LIMITS } from '../../worker/transit-trouble';
import { TroubleArchive } from '../../worker/transit-trouble-archive';
import { GhostBoardStore } from '../../worker/ghost-board-store';
import { readGhostRollup, rollupKey } from '../../worker/owner-routes';
import { dayWindow, utcDate, type TroubleBatch, type TroubleWork } from '../../worker/transit-trouble-reducer';
import { METHOD_VERSION, parseTroubleSummary, TROUBLE_PATH } from '../../worker/transit-trouble-summary';
import { batch, date, east, fixture, gpsBatch, gpsFixture, LOCATION, point, SECRET, service, STOP, TRIP, VEHICLE } from '../helpers/transitTrouble';

const hashes = (body: Uint8Array | string) => createHash('sha256').update(body).digest('hex');
const utf8 = (body: object) => new TextEncoder().encode(JSON.stringify(body));
const SENTINELS = [SECRET, VEHICLE, TRIP, STOP, LOCATION, 'private-archive-key', 'lat', 'lon', 'tripInstanceId', 'vehicleId'];
const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fakeR2() {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const usage = { a: 0, b: 0, collectorA: 0, collectorB: 0, puts: 0 };
  let failList = false, replay = false, pageSize = Infinity, onList: (() => void) | undefined, onGet: (() => void) | undefined;
  const bucket = {
    async put(key: string, body: ArrayBuffer) {
      usage.collectorA++; usage.puts++;
      if (!objects.has(key)) objects.set(key, new Uint8Array(body));
    },
    async get(key: string) {
      if (replay) { usage.b++; onGet?.(); }
      else usage.collectorB++;
      const found = objects.get(key);
      return found ? { size: found.byteLength, arrayBuffer: async () => found.slice().buffer } : null;
    },
    async list({ prefix, limit, startAfter }: { prefix: string; limit: number; startAfter?: string }) {
      replay = true; usage.a++;
      onList?.();
      if (failList) throw new Error(SECRET);
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix) && (!startAfter || key > startAfter)).sort();
      const count = Math.min(limit, pageSize);
      return { objects: keys.slice(0, count).map((key) => ({ key, size: objects.get(key)!.byteLength })), truncated: keys.length > count };
    },
  };
  function seal(body: object, kind: 'batch' | 'schedule', path: string, feedVersion: string, attempt?: number, contextManifestKey?: string) {
    const raw = utf8(body), compressed = new Uint8Array(gzipSync(raw)), hash = hashes(raw);
    const key = path + hash + '.json.gz';
    const receipt = { v: 1, kind, feedVersion, attempt, contextManifestKey,
      rawSHA256: hash, rawBytes: raw.length, gzipSHA256: hashes(compressed), gzipBytes: compressed.length };
    objects.set(key, compressed);
    objects.set(key + '.manifest.json', utf8(receipt));
    return { key, hash, receipt, manifest: key + '.manifest.json' };
  }
  function context(ds: Dataset) {
    const version = ds.meta.feedVersion;
    const receipt = seal(ds, 'schedule', 'v1/schedules/' + hashes(version).slice(0, 24) + '/', version);
    return { ...receipt, contextKey: version + ':' + receipt.hash };
  }
  function poll(attempt: number, payload: TroubleBatch, ctx: ReturnType<typeof context>) {
    return seal({ ...payload, contextKey: ctx.contextKey, v: 1 },
      'batch', `v1/${utcDate(attempt)}/batches/${attempt}-`, payload.feedVersion, attempt, ctx.manifest);
  }
  return { bucket, objects, usage, context, poll, collector: () => { replay = false; },
    failList: (fail: boolean) => { failList = fail; }, onList: (handler: () => void) => { onList = handler; }, onGet: (handler: () => void) => { onGet = handler; },
    limitPage: (size: number) => { pageSize = size; } };
}

type Fault = (kind: 'page' | 'final', position: 'before' | 'after') => void;
function sqlite() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  let alarmAt: number | null = null, databaseSize: number | undefined, fault: Fault | undefined, committing: 'page' | 'final' | undefined;
  const usage = { sqlCalls: 0, resultRows: 0, rowWrites: 0, indexWrites: 0, featureWrites: 0, summaryReads: 0, kvWrites: 0, alarms: 0 };
  const values = new Map<string, unknown>();
  const changes = () => Number(db.prepare('SELECT total_changes() AS n').get()!.n);
  const storage = {
    sql: {
      get databaseSize() { return databaseSize ?? Number(db.prepare('PRAGMA page_count').get()!.page_count) * 4096; },
      exec(query: string, ...bindings: (string | number | null)[]) {
        usage.sqlCalls++;
        if (query.startsWith('SELECT body FROM dale_trouble_summary')) usage.summaryReads++;
        const writes = /^(INSERT|UPDATE|DELETE) /.test(query), before = writes ? changes() : 0;
        const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
        usage.resultRows += rows.length;
        if (writes) {
          const written = changes() - before;
          usage.rowWrites += written;
          if (query.startsWith('INSERT INTO dale_trouble_days')) usage.indexWrites += 2;
          if (query.includes('dale_trouble_')) usage.featureWrites += written;
        }
        if (query.startsWith('INSERT INTO dale_trouble_summary')) committing = 'final';
        else if (query.startsWith('INSERT INTO dale_trouble_scratch')) committing ??= 'page';
        return { toArray: () => rows };
      },
    },
    transactionSync<T>(callback: () => T): T {
      db.exec('BEGIN');
      committing = undefined;
      let result: T;
      try {
        result = callback();
        if (committing) fault?.(committing, 'before');
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      if (committing) fault?.(committing, 'after');
      return result;
    },
    get: async <T,>(key: string) => structuredClone(values.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => { usage.kvWrites++; values.set(key, structuredClone(value)); },
    getAlarm: async () => alarmAt,
    setAlarm: async (at: number) => { usage.alarms++; alarmAt = at; },
    deleteAlarm: async () => { alarmAt = null; },
  } satisfies HistoryStorage & Record<string, unknown>;
  return { db, storage, usage, setFault: (fn: Fault) => { fault = fn; }, setDatabaseSize: (size: number) => { databaseSize = size; },
    alarmAt: () => alarmAt, consumeAlarm: () => { alarmAt = null; } };
}

function jobHarness(ds = fixture()) {
  const h = sqlite(), r2 = fakeR2();
  const journal = new HistoryJournal(h.storage, ds, ds.meta.feedVersion);
  journal.setEnabled(true, east('00:00:00'));
  new HistoryArchive(h.storage, journal, r2.bucket);
  const startJob = () => new TransitTrouble(h.storage, journal, r2.bucket);
  return { ...h, r2, journal, startJob, job: startJob(), ctx: r2.context(ds), ds };
}
type Harness = ReturnType<typeof jobHarness>;
const nextMorning = east('00:15:00', '2026-12-02');
const statusKeys = ['operation', 'methodVersion', 'reason', 'pendingDate', 'lastAttemptAt', 'lastSuccessAt', 'retryAt', 'stale', 'coverage', 'budget', 'scratch', 'ghostDaysSkipped', 'ghostRecountsDropped', 'ghostPendingDate', 'ghostOldDate', 'ghostOldSince', 'ghostOldProgress', 'ghostProgress', 'ghostRunHistoryRebuilding', 'replay'].sort();

function summary(h: Pick<Harness, 'db'>) {
  const exists = h.db.prepare("SELECT name FROM sqlite_master WHERE name='dale_trouble_summary'").get();
  return exists ? parseTroubleSummary(h.db.prepare('SELECT body FROM dale_trouble_summary WHERE method=?').get(METHOD_VERSION)?.body) : undefined;
}
function privacy(value: unknown) {
  const text = JSON.stringify(value);
  expect(text).toBeDefined();
  for (const marker of SENTINELS.filter((s) => s !== 'lat' && s !== 'lon')) expect(text).not.toContain(marker);
  expect(text).not.toMatch(/"(lat|lon|contextKey|after|cursor|observation)"\s*:/);
}
function scanStored(h: Pick<Harness, 'db'>) {
  const publicSummary = summary(h);
  expect(publicSummary).toBeDefined();
  privacy(publicSummary);
  const rows = h.db.prepare('SELECT body,bytes FROM dale_trouble_days').all();
  for (const row of rows) {
    const report = JSON.parse(String(row.body));
    // Apply the same recursive public field allowlist to every daily row, current or historical.
    expect(parseTroubleSummary(JSON.stringify({ ...publicSummary, latestDay: report }))).toBeDefined();
    expect(Number(row.bytes)).toBeLessThanOrEqual(16_384);
    privacy(report);
  }
  return publicSummary!;
}
function populate(h: Harness, first: number, n: number, context = h.ctx, d = date) {
  for (let i = 0; i < n; i++) {
    const t = first + i * 30_000, p = point(t, d);
    h.r2.poll(t, batch(h.ds, t, [p], i > 0 ? [p] : []), context);
  }
}
async function finish(h: Harness, now: number, wantedDate: string, max = 30) {
  for (let i = 0; i < max; i++) {
    await h.job.step(now + i * 60_000, 5000);
    if (summary(h)?.latestDay.date === wantedDate) return;
  }
  throw new Error('synthetic job did not finish');
}

describe('Transit Trouble replay and endpoint with real SQLite', () => {
  it('restores GPS carry from SQLite after each archived poll page', async () => {
    const ds = gpsFixture(), h = jobHarness(ds), at = east('08:06:45');
    h.r2.limitPage(1);
    for (const [i, position] of [0.6, 1.4, 2].entries()) {
      const time = at + i * 30_000;
      h.r2.poll(time, gpsBatch(ds, time, position), h.ctx);
    }
    for (let i = 0; i < 12 && !summary(h); i++) await h.startJob().step(nextMorning + i * 60_000, 5000);
    expect(scanStored(h).latestDay).toMatchObject({ stopSamples: 2, measuredBuses: 1, worstDelayMs: 360_000, late5: 1 });
  });

  it.each(['a pending earlier rollup', 'an active ghost roster'] as const)('restarts an old mid-day checkpoint with %s', async (scenario) => {
    const ds = gpsFixture(), previousDay = '2026-11-30', earlierKey = rollupKey(previousDay), at = east('08:06:45');
    const make = async () => {
      const h = jobHarness(ds), now = east('00:15:00');
      let blocked = scenario === 'a pending earlier rollup';
      const bucket = { ...h.r2.bucket, async put(key: string, body: ArrayBuffer) {
        if (blocked && key === earlierKey) throw new Error('synthetic rollup write failure');
        await h.r2.bucket.put(key, body);
      } };
      const archive = new HistoryArchive(h.storage, h.journal, bucket);
      const board = new GhostBoardStore(h.storage, () => true, { since: east('00:00:00', previousDay), failures: [] });
      const start = () => new TransitTrouble(h.storage, h.journal, bucket, { ds, board, archive, bucket });
      const control = () => JSON.parse(String(h.db.prepare('SELECT body FROM dale_trouble_control WHERE method=?').get(METHOD_VERSION)!.body));
      const scratch = (kind: string) => h.db.prepare('SELECT body FROM dale_trouble_scratch WHERE method=? AND kind=? ORDER BY part')
        .all(METHOD_VERSION, kind).map(row => String(row.body)).join('');
      populate(h, east('08:00:00', previousDay), 1, h.ctx, '20261130');
      await finish({ ...h, job: start() }, now, previousDay);
      expect(Boolean(control().ghostPending)).toBe(blocked);
      for (const [i, position] of [0.6, 1.4, 2, 2.3].entries())
        h.r2.poll(at + i * 30_000, gpsBatch(ds, at + i * 30_000, position), h.ctx);
      return { ...h, start, control, scratch, unblock: () => { blocked = false; } };
    };
    const baseline = await make(), h = await make();
    const prior = h.control().ghostPending;
    const priorScratch = h.scratch(prior ? 'ghost-pending' : 'ghost-runs');
    expect(priorScratch).not.toBe('');
    h.r2.limitPage(2);
    let now = nextMorning;
    for (let page = 0; page < 8; page++, now += 60_000) {
      await h.start().step(now, 5000);
      const work = h.scratch('work');
      if (work && JSON.parse(work).lastAttempt >= at + 30_000) break;
    }
    expect(h.control().job).toMatchObject({ date, after: expect.any(String) });
    const { gps, ...legacy } = JSON.parse(h.scratch('work')) as TroubleWork;
    expect(legacy.lastAttempt).toBe(at + 30_000);
    expect(Boolean(legacy.ghost)).toBe(!prior);
    expect(Object.values(gps).some(([, clean]) => clean)).toBe(true);
    expect(Object.values(legacy.stops)).toEqual(expect.arrayContaining([expect.objectContaining({ gps: true, delay: 360_000 })]));
    legacy.stops = {};
    h.db.prepare('UPDATE dale_trouble_scratch SET body=? WHERE method=? AND kind=? AND part=0')
      .run(JSON.stringify(legacy), METHOD_VERSION, 'work');
    h.r2.limitPage(Infinity);
    // An old deferral must not outlive the restart, and the restart commits in a step of its own (Neon, #519).
    const old = h.control();
    if (old.job.ghostStart !== undefined) {
      old.job.ghostReplayFrom = old.job.ghostStart;
      h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(old), METHOD_VERSION);
    }
    await h.start().step(now, 5000);
    now += 60_000;
    const reset = JSON.parse(h.scratch('work')) as TroubleWork, cursor = h.control().job;
    expect(reset).toMatchObject({ gps: {}, polls: 0, lastAttempt: 0 });
    expect(Boolean(reset.ghost)).toBe(!prior);
    expect(cursor).toMatchObject({ date, partition: '2026-12-01' });
    expect(cursor.after).toBeUndefined();
    expect(cursor.ghostReplayFrom).toBeUndefined();
    await finish({ ...baseline, job: baseline.start() }, nextMorning, '2026-12-01');
    await finish({ ...h, job: h.start() }, now, '2026-12-01');
    const actual = scanStored(h), expected = scanStored(baseline);
    expect(actual.latestDay).toEqual(expected.latestDay);
    expect(actual.running).toEqual(expected.running);
    expect(actual).toMatchObject({ methodVersion: 2, latestDay: { stopSamples: 2, measuredBuses: 1, late5: 1 },
      running: { firstDate: previousDay, busDays: 2 } });
    if (prior) {
      expect(h.control().ghostPending).toEqual(prior);
      expect(h.scratch('ghost-pending')).toBe(priorScratch);
      h.unblock();
      await h.start().step(now + 30 * 60_000, 5000);
      expect(h.control().ghostPending).toBeUndefined();
      expect(await readGhostRollup(h.r2.bucket, previousDay)).toMatchObject({ date: previousDay });
      expect(JSON.parse(h.scratch('ghost-runs')).through).toBe(previousDay);
    } else {
      const rollup = await readGhostRollup(h.r2.bucket, '2026-12-01');
      expect(rollup).toMatchObject({ date: '2026-12-01' });
      expect(rollup).toEqual(await readGhostRollup(baseline.r2.bucket, '2026-12-01'));
      expect(JSON.parse(h.scratch('ghost-runs')).through).toBe('2026-12-01');
    }
  });

  it.each(['before', 'after'] as const)('5: aborts %s every page and final commit, then resumes from the same archive', async (position) => {
    const baseline = jobHarness(), h = jobHarness(), at = east('08:04:30');
    for (const fixture of [baseline, h]) populate(fixture, at, 70);
    await finish(baseline, nextMorning, '2026-12-01');
    const originals = [...h.r2.objects.entries()];
    const fired = new Set<string>();
    const beforeFault = (kind: 'page' | 'final', where: 'before' | 'after') => {
      if (position !== where) return;
      const checkpoint = h.db.prepare('SELECT body FROM dale_trouble_control WHERE method=?').get(METHOD_VERSION);
      const job = JSON.parse(String(checkpoint!.body)).job;
      const key = kind === 'final' ? 'final' : JSON.stringify([job.partition, job.after, job.finished]);
      if (fired.has(key)) return;
      fired.add(key);
      throw new Error(SECRET);
    };
    h.setFault(beforeFault);
    for (let i = 0; i < 20 && !summary(h); i++) {
      await h.startJob().step(nextMorning + i * 60_000, 5000);
    }
    const expected = scanStored(baseline), actual = scanStored(h);
    expect(actual.latestDay).toEqual(expected.latestDay);
    expect(actual.running).toEqual(expected.running);
    expect(actual.running.busDays).toBe(1);
    expect(fired.size).toBeGreaterThanOrEqual(4);
    expect(fired).toContain('final');
    expect([...h.r2.objects.entries()]).toEqual(originals);
    expect(h.r2.usage.puts).toBe(0);
  });

  it('5: exact archived schedules through rollover, ambiguous receipts, missing and corrupt originals', async () => {
    const h = jobHarness(), pinned = fixture('synthetic-prior', [service(7 * 3600 + 55 * 60)]);
    const older = h.r2.context(pinned), changed = h.r2.context(h.ds), at = east('08:05:00');
    h.r2.poll(at - 30_000, batch(pinned, at - 30_000), older);
    h.r2.poll(at, batch(pinned, at, [point(at)], [point(at)]), older);
    h.r2.poll(at + 30_000, batch(h.ds, at + 30_000, [point(at + 30_000)], [point(at + 30_000)]), changed);
    const badAt = at + 60_000, p = point(badAt, date, 'other', 'SYNTH_SECOND_BUS');
    h.r2.poll(badAt, batch(h.ds, badAt, [p]), changed);
    h.r2.poll(badAt, batch(h.ds, badAt, []), changed);
    const absent = h.r2.poll(at + 90_000, batch(h.ds, at + 90_000), changed);
    h.r2.objects.delete(absent.key);
    const corrupt = h.r2.poll(at + 120_000, batch(h.ds, at + 120_000), changed);
    h.r2.objects.set(corrupt.key, new Uint8Array([15, 20]));
    const wrongContext = h.r2.poll(at + 150_000, batch(h.ds, at + 150_000), changed);
    h.r2.objects.set(wrongContext.manifest, utf8({ ...wrongContext.receipt, contextManifestKey: older.manifest }));
    await finish(h, nextMorning, '2026-12-01');
    expect(scanStored(h).latestDay).toMatchObject({ busesSeen: 1, worstDelayMs: 600_000, stopSamples: 1,
      coverage: { archiveGaps: 4, status: 'partial' } });
  });

  it('5: a short R2 page that separates a body from its manifest still consumes the receipt once', async () => {
    const h = jobHarness(), at = east('08:05:00');
    h.r2.limitPage(1);
    populate(h, at - 30_000, 4);
    await finish(h, nextMorning, '2026-12-01');
    expect(scanStored(h).latestDay).toMatchObject({ busesSeen: 1, stopSamples: 1, worstDelayMs: 300_000, coverage: { archiveGaps: 0 } });
    expect(h.r2.usage.a).toBeLessThanOrEqual(10);
  });

  it('5: wait for known backlog, finalize after six hours and revise totals and maxima after late input', async () => {
    const h = jobHarness(), at = east('08:10:00');
    populate(h, at - 30_000, 35);
    const late = at - 5 * 60_000;
    const pending = h.db.prepare('INSERT INTO dale_history_batches(attempt,received_at,feed_version,context_key,bytes,body) VALUES(?,?,?,?,?,?)');
    pending.run(late, late, h.ds.meta.feedVersion, h.ctx.contextKey, 2, '{}');
    await h.job.step(nextMorning - 1, 5000);
    expect(summary(h)).toBeUndefined();
    expect(h.r2.usage.a).toBe(0);
    await h.job.step(nextMorning, 5000);
    expect(h.job.health(nextMorning)).toMatchObject({ reason: 'archive-pending', pendingDate: '2026-12-01' });
    expect(h.startJob().health(nextMorning)).toMatchObject({ reason: 'archive-pending', pendingDate: '2026-12-01' });
    expect(h.r2.usage.a).toBe(0);
    const sixHours = east('06:00:00', '2026-12-02');
    await finish(h, sixHours, '2026-12-01');
    expect(summary(h)?.running).toMatchObject({ busDays: 1, late10BusDays: 1, worstDelayMs: 600_000, partialDays: 1 });
    h.r2.poll(late - 30_000, batch(h.ds, late - 30_000), h.ctx);
    h.r2.poll(late, batch(h.ds, late, [point(late)], [point(late)]), h.ctx);
    h.db.prepare("UPDATE dale_history_batches SET archive_receipt='fixture' WHERE attempt=?").run(late);
    const afterMissedAlarm = east('07:00:00', '2026-12-04');
    await finish(h, afterMissedAlarm, '2026-12-03');
    // Pretend the following day finished complete: a changed repair must still queue it again.
    const nextRepair = h.db.prepare("SELECT repair_at AS r FROM dale_trouble_days WHERE day='2026-12-02'");
    h.db.prepare("UPDATE dale_trouble_days SET repair_at=NULL WHERE day='2026-12-02'").run();
    for (let i = 0; i < 15; i++) await h.job.step(afterMissedAlarm + (30 + i) * 60_000, 5000);
    expect(nextRepair.get()!.r).toBeGreaterThan(afterMissedAlarm);
    const out = scanStored(h);
    expect(out.running).toMatchObject({ busDays: 1, late5BusDays: 1, late10BusDays: 0, worstDelayMs: 300_000,
      includedDays: 1, missingDays: 2, missingRanges: [{ first: '2026-12-02', last: '2026-12-03' }] });
    expect(out.latestDay).toMatchObject({ date: '2026-12-03', busesSeen: null });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM dale_trouble_days').get()!.n).toBe(3);
    expect(h.r2.usage.puts).toBe(0);
  });

  it('stops at its own ledger limit while raw saving still has room, for both operation classes', async () => {
    for (const kind of ['a', 'b'] as const) {
      const h = jobHarness();
      populate(h, east('08:05:00'), 2);
      h.job.health(nextMorning);
      const at = { a: 0, b: 0, [kind]: TROUBLE_LEDGER_LIMITS[kind] };
      h.db.prepare('INSERT INTO dale_archive_days(day,class_a,class_b) VALUES(?,?,?)').run(utcDate(nextMorning), at.a, at.b);
      await h.job.step(nextMorning, 5000);
      expect(h.job.health(nextMorning).reason, kind).toBe('r2-budget');
      expect(h.r2.usage.a, kind).toBe(0);
      const raw = { a: 1, b: 1, [kind]: RAW_FIRST[kind] };
      expect(new HistoryArchive(h.storage, h.journal, h.r2.bucket).reserveRaw(1000, raw.a, raw.b, 1, nextMorning), kind).toBeUndefined();
    }
  });

  it('5 and 7: refuses exhausted SQL/shared R2/daily budgets and recovers without submitting network writes', async () => {
    const h = jobHarness();
    populate(h, east('08:05:00'), 2);
    h.job.health(nextMorning);
    const spy = h.journal.reserveSpareWrites.bind(h.journal);
    h.journal.reserveSpareWrites = () => false;
    await h.job.step(nextMorning, 5000);
    expect(h.job.health(nextMorning).reason).toBe('sql-budget');
    expect(h.r2.usage.a).toBe(0);
    h.journal.reserveSpareWrites = spy;
    h.db.prepare('INSERT INTO dale_archive_days(day,class_a,class_b) VALUES(?,?,0)').run(utcDate(nextMorning), TROUBLE_LEDGER_LIMITS.a);
    await h.job.step(nextMorning + 60_000, 5000);
    expect(h.job.health(nextMorning + 60_000).reason).toBe('r2-budget');
    expect(h.r2.usage.a).toBe(0);
    h.db.prepare('DELETE FROM dale_archive_days').run();
    h.db.prepare("UPDATE dale_trouble_control SET body=json_set(body,'$.writes',?)").run(TROUBLE_LIMITS.writes);
    const restarted = h.startJob();
    await restarted.step(nextMorning + 120_000, 5000);
    expect(restarted.health(nextMorning + 120_000).reason).toBe('sql-budget');
    expect(h.r2.usage.a).toBe(0);
    h.db.prepare("UPDATE dale_trouble_control SET body=json_set(body,'$.writes',0,'$.steps',?)").run(TROUBLE_LIMITS.steps);
    const stepsOnly = h.startJob();
    await stepsOnly.step(nextMorning + 180_000, 5000);
    expect(stepsOnly.health(nextMorning + 180_000)).toMatchObject({ reason: 'step-limit', budget: {
      steps: TROUBLE_LIMITS.steps, limits: { steps: TROUBLE_LIMITS.steps, sqlWritesReserved: TROUBLE_LIMITS.writes,
        classAReserved: TROUBLE_LIMITS.a, classBReserved: TROUBLE_LIMITS.b },
    } });
    expect(h.r2.usage.a).toBe(0);
    const nextUtc = Date.parse('2026-12-03T00:00:02Z');
    await finish({ ...h, job: restarted }, nextUtc, '2026-12-01');
    expect(scanStored(h).latestDay.busesSeen).toBe(1);
  });

  /** Saved days as they were written before the carry was limited: two whole earlier days, more than half the workspace. */
  const oldStops = (day: string) => Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [JSON.stringify([`old-${i >> 6}@${day.replaceAll('-', '')}`, i & 63]),
    { bus: ':' + VEHICLE, at: east('12:00:00', day), stop: 'a stop', delay: 60_000, group: '165|0|weekday', rush: false }]));
  const scratchOf = (h: Pick<Harness, 'db'>) => ({
    control: () => JSON.parse(String(h.db.prepare('SELECT body FROM dale_trouble_control').get()!.body)),
    save: (state: unknown) => h.db.prepare('UPDATE dale_trouble_control SET body=?').run(JSON.stringify(state)),
    read: (kind: string) => h.db.prepare('SELECT body FROM dale_trouble_scratch WHERE method=? AND kind=? ORDER BY part')
      .all(METHOD_VERSION, kind).map(row => String(row.body)).join(''),
    write: (kind: string, body: string) => {
      h.db.prepare('DELETE FROM dale_trouble_scratch WHERE method=? AND kind=?').run(METHOD_VERSION, kind);
      const parts = body.match(/.{1,250000}/g)!;
      parts.forEach((part, i) => h.db.prepare('INSERT INTO dale_trouble_scratch(method,kind,part,body) VALUES(?,?,?,?)').run(METHOD_VERSION, kind, i, part));
      return parts.length;
    },
  });
  /** Put back a carry an older Worker saved after a rollback: `days` whole days of stops, last limited on an earlier day. */
  const unlimitCarry = (h: Pick<Harness, 'db'>, ...days: string[]) => {
    const s = scratchOf(h), state = s.control();
    const carry = JSON.stringify(Object.assign(JSON.parse(s.read('carry')) as object, ...days.map(oldStops)));
    s.save({ ...state, carryLimitedDate: '20261120', carryRows: s.write('carry', carry), carryBytes: carry.length });
    return carry.length;
  };

  it('repairs an old day while a carry from before the limit fills the workspace (Neon, #548)', async () => {
    const h = jobHarness();
    populate(h, east('08:04:30'), 40);
    await finish(h, nextMorning, '2026-12-01');
    const s = scratchOf(h), day = () => h.db.prepare("SELECT repair_at, repairs FROM dale_trouble_days WHERE day='2026-12-01'").get()!;
    expect(unlimitCarry(h, '2026-11-29', '2026-11-30')).toBeGreaterThan(TROUBLE_LIMITS.scratch);
    s.save({ ...s.control(), nextDate: '20261220' });
    const due = Number(day().repair_at), job = h.startJob();
    for (let i = 0; i < 10 && day().repairs !== 1; i++) await job.step(due + i * 60_000, 5000);
    expect(day().repairs).toBe(1);
    expect(s.control().carryBytes).toBe(s.read('carry').length);
    expect(s.control().carryBytes).toBeLessThan(10_000);
  });

  it('gets past a day whose saved work and carry hold two whole earlier days', async () => {
    // Stuck on Dec 21, 2026: every step read a page, found no room to save it, and read it again.
    const h = jobHarness(), clean = jobHarness(), at = east('08:04:30');
    for (const x of [h, clean]) {
      x.r2.limitPage(2);
      populate(x, east('08:00:00', '2026-11-30'), 1, x.ctx, '20261130');
      await finish(x, east('00:15:00'), '2026-11-30');
      populate(x, at, 40);
    }
    for (let i = 0; i < 4; i++) for (const x of [h, clean]) await x.job.step(nextMorning + i * 60_000, 5000);
    const { read, write, control, save } = scratchOf(h), earlier = oldStops('2026-11-29');
    expect(control().job.date).toBe(date);
    const carryLength = unlimitCarry(h, '2026-11-29');
    expect(2 * carryLength).toBeGreaterThan(TROUBLE_LIMITS.scratch);
    const work = JSON.parse(read('work')) as TroubleWork, state = control();
    save({ ...state, workRows: write('work', JSON.stringify({ ...work, stops: { ...earlier, ...work.stops } })) });
    const stuckAt = state.job.after;
    const job = h.startJob();
    // One step limits the saved carry; the next finds room, limits the work and moves on.
    for (let i = 0; i < 2; i++) await job.step(nextMorning + 4 * 60_000 + i, 5000);
    expect(job.health(nextMorning + 4 * 60_000 + 1).reason).not.toBe('storage-limit');
    expect(control().job.after).not.toBe(stuckAt);
    expect(control().carryBytes).toBe(read('carry').length);
    expect(control().carryBytes).toBeLessThan(10_000);
    for (const x of [{ ...h, job }, clean]) await finish(x, nextMorning + 5 * 60_000, '2026-12-01', 60);
    expect(scanStored(h).latestDay).toEqual(scanStored(clean).latestDay);
  }, 60_000);

  it('reports the most scratch a day needed, and keeps it while the next, smaller day is in work', async () => {
    const h = jobHarness(), { read, control } = scratchOf(h), at = nextMorning;
    h.r2.limitPage(2);
    populate(h, east('08:00:00'), 12);
    const used = async (now: number) => { await h.job.step(now, 5000); return read('work').length + (read('work') ? control().carryBytes : 0); };
    let most = 0;
    for (let i = 0; i < 40 && !summary(h); i++) most = Math.max(most, await used(at + i * 60_000));
    expect(summary(h)?.latestDay.date).toBe('2026-12-01');
    expect(most).toBeGreaterThan(0);
    // The day is finished and its work is gone, but the check must still see how close it came.
    expect(h.startJob().health(at + 86_400_000)).toMatchObject({ scratch: { peakBytes: most, byteLimit: TROUBLE_LIMITS.scratch } });
    for (let i = 0; i < 3; i++) await h.job.step(at + 86_400_000 + i * 60_000, 5000);
    const peak = control().scratchPeak;
    expect(peak).toMatchObject({ day: '2026-12-03', before: most });
    expect(peak.bytes).toBeLessThan(most);
    expect(h.job.health(at + 86_400_000 + 180_000)).toMatchObject({ scratch: { peakBytes: most, byteLimit: TROUBLE_LIMITS.scratch } });
  });

  it('7: bounds context/scratch/database size, retries archive errors with fixed health codes', async () => {
    const h = jobHarness(), at = east('08:05:00'), now = nextMorning;
    populate(h, at, 3);
    h.setDatabaseSize(TROUBLE_LIMITS.database);
    await h.job.step(now, 5000);
    expect(h.job.health(now).reason).toBe('storage-limit');
    h.setDatabaseSize(8192);
    h.r2.failList(true);
    await h.job.step(now + 60_000, 5000);
    expect(h.job.health(now + 60_000)).toMatchObject({ reason: 'archive-retry', retryAt: now + 120_000 });
    h.r2.failList(false);
    h.r2.objects.set(h.ctx.manifest, utf8({ ...h.ctx.receipt, rawBytes: 16_000_001 }));
    await h.job.step(now + 120_000, 5000);
    const health = h.job.health(now + 120_000);
    expect(health).toMatchObject({ reason: 'context-limit', pendingDate: '2026-12-01', retryAt: now + 240_000 });
    expect(Object.keys(health).sort()).toEqual(statusKeys);
    privacy(health);
    h.r2.objects.set(h.ctx.manifest, utf8(h.ctx.receipt));
    h.db.prepare("UPDATE dale_trouble_control SET body=json_set(body,'$.carryBytes',?)").run(TROUBLE_LIMITS.scratch);
    await h.job.step(now + 240_000, 5000);
    expect(h.job.health(now + 240_000).reason).toBe('storage-limit');
    expect(summary(h)).toBeUndefined();
    const checkpoint = JSON.parse(String(h.db.prepare('SELECT body FROM dale_trouble_control').get()!.body));
    expect(checkpoint.job.after).toBeUndefined();
    h.db.prepare("UPDATE dale_trouble_control SET body=json_set(body,'$.carryBytes',0)").run();
    await finish(h, now + 300_000, '2026-12-01');
    expect(scanStored(h).latestDay.busesSeen).toBe(1);
  });

  it('5 and 7: serves one summary read, refuses poisoned results and upgrades no route into a trigger', async () => {
    const h = jobHarness(), at = east('08:05:00');
    populate(h, at, 2);
    await finish(h, nextMorning, '2026-12-01');
    const request = new Request('https://worker.invalid' + TROUBLE_PATH);
    const net = async () => { throw new Error('external fetch forbidden'); };
    const actor = new (createFeedClass(h.ds, net, () => nextMorning))({
      storage: h.storage, blockConcurrencyWhile: async (fn) => fn(),
    }, { TRANSIT_TROUBLE: 'on', HISTORY_COLLECTION: 'disabled' } as never);
    // Finish unrelated actor startup first, then meter exactly the read path.
    const paused = await (await actor.fetch(new Request('https://worker.invalid/v1/collection'))).json() as { transitTrouble: unknown };
    expect(paused.transitTrouble).toEqual({ operation: 'transit-trouble', methodVersion: 2, reason: 'paused' });
    let forwarded = 0;
    const router = createRouter(h.ds);
    const env = { TRANSIT_TROUBLE: 'on', FEED: { idFromName: () => 'corridor-v1', get: () => ({ fetch: (r: Request) => { forwarded++; return actor.fetch(r); } }) } };
    const before = { ...h.usage }, r2 = { ...h.r2.usage };
    for (const flag of [undefined, 'off', 'ON', 'enabled', ' on']) {
      const off = await router.fetch(request, { ...env, TRANSIT_TROUBLE: flag } as never);
      expect(off.status).toBe(503);
      expect(await off.json()).toEqual({ status: 'not-ready' });
    }
    expect(forwarded).toBe(0);
    expect((await router.fetch(new Request(request.url, { method: 'POST' }), env as never)).status).toBe(405);
    expect((await router.fetch(new Request(request.url + '?bus=synthetic'), env as never)).status).toBe(400);
    const reply = await router.fetch(request, env as never);
    expect(reply.status).toBe(200);
    expect(reply.headers.get('cache-control')).toBe('public, max-age=600');
    expect(reply.headers.get('access-control-allow-origin')).toBe('https://jwchr.github.io');
    const payload = await reply.json();
    expect(payload).toMatchObject({ methodVersion: 2, latestDay: { date: '2026-12-01' },
      weather: { status: 'unavailable' }, miles: { status: 'unavailable' }, source: { en: expect.any(String), es: expect.any(String) } });
    privacy(payload);
    expect(h.usage.sqlCalls - before.sqlCalls).toBe(1);
    expect(h.usage.summaryReads - before.summaryReads).toBe(1);
    expect(h.usage.rowWrites).toBe(before.rowWrites);
    expect(h.usage.kvWrites).toBe(before.kvWrites);
    expect(h.r2.usage).toEqual(r2);
    expect(forwarded).toBe(1);
    h.db.prepare("UPDATE dale_trouble_summary SET body=json_set(body,'$.latestDay.coverage.secret',?)").run(SECRET);
    const rejected = await router.fetch(request, env as never);
    expect(rejected.status).toBe(503);
    expect(rejected.headers.get('cache-control')).toBe('no-store');
    expect(await rejected.json()).toEqual({ status: 'not-ready' });
    const broken = { ...h.storage, sql: { databaseSize: 0, exec: () => { throw new Error(SECRET); } } };
    expect(await readTrouble(broken).json()).toEqual({ status: 'not-ready' });
  });
});

function runningCollector(ds: Dataset, r2: ReturnType<typeof fakeR2>, start: number, flag?: string) {
  const h = sqlite();
  let now = start, duration = 0;
  const calls: string[] = [], alarmTimes: number[] = [];
  const net: typeof fetch = async (url) => {
    const name = String(url).split('/').pop()!;
    calls.push(name);
    now += duration;
    if (name === 'authenticateUser') return Response.json({ Authenticated: 'True', UserToken: SECRET });
    const message = bindings.transit_realtime.FeedMessage.encode({
      header: { gtfsRealtimeVersion: '2.0', timestamp: Math.floor(now / 1000) },
      entity: [],
    }).finish();
    return new Response(new Uint8Array(message).buffer);
  };
  const actor = new (createFeedClass(ds, net, () => now))({ storage: h.storage, blockConcurrencyWhile: async (fn) => fn() }, {
    HISTORY_COLLECTION: 'enabled', HISTORY_ARCHIVE: r2.bucket, TRANSIT_TROUBLE: flag,
    NJT_API_USERNAME: SECRET, NJT_API_PASSWORD: SECRET,
  } as never);
  const health = async () => (await actor.fetch(new Request('https://worker.invalid/v1/collection'))).json();
  const alarm = async () => {
    now = Math.max(h.alarmAt() ?? now, now);
    alarmTimes.push(now);
    h.consumeAlarm();
    r2.collector();
    await actor.alarm();
  };
  return { ...h, calls, health, alarm, alarmTimes, slow: (ms: number) => { duration = ms; } };
}

// Node runs DecompressionStream on a helper thread, so this thread's CPU clock would leave archive
// decompression out; Cloudflare runs it inside the request and counts it. Decompress on this thread
// here so the CPU budget below includes it (Codex review of #456).
let inlineGunzips = 0;
class InlineGunzip extends TransformStream<Uint8Array, Uint8Array> {
  constructor() {
    const parts: Uint8Array[] = [];
    super({ transform: (chunk) => { parts.push(chunk); },
      flush: (out) => { inlineGunzips++; out.enqueue(new Uint8Array(gunzipSync(Buffer.concat(parts)))); } });
  }
}

describe('Transit Trouble measured on the existing alarm', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it('7: replays a full 25-hour day alongside collection within measured limits and with unchanged alarm/request traces', async () => {
    vi.stubGlobal('DecompressionStream', InlineGunzip);
    inlineGunzips = 0;
    const date = '20271107', { start, end } = dayWindow(date);
    const ds = fixture(), r2 = fakeR2(), ctx = r2.context(ds);
    // Distinct 01:30 instants, a valid stopped observation, and duplicate census entities.
    const extra = new Set([Date.parse('2027-11-07T01:30:00-04:00'), Date.parse('2027-11-07T01:30:00-05:00')]);
    const late = Date.parse('2027-11-07T08:10:00-05:00');
    for (let at = start - 30_000; at <= end + 120_000; at += 30_000) {
      const p = point(at, date);
      r2.poll(at, batch(ds, at, [p, p, ...(extra.has(at) ? [point(at, date, 'other', 'SYNTH_SECOND_BUS')] : [])], at === late ? [p] : []), ctx);
    }
    const originals = new Map(r2.objects), baselineArchive = fakeR2();
    for (const [key, value] of originals) baselineArchive.objects.set(key, value);
    const before = runningCollector(ds, baselineArchive, end + 15 * 60_000);
    const enabled = runningCollector(ds, r2, end + 15 * 60_000, 'on');
    await Promise.all([before.health(), enabled.health()]);
    let workerMs = 0, cpuMs = 0, heapGrowth = 0, pendingVisible = false;
    let replayWrites = 0, replayCalls = 0, replayRows = 0, stepWall = 0, stepCpu = 0, stepHeap = 0;
    let stepStart: number | undefined, stepBaseline: typeof enabled.usage | undefined, startCpu: NodeJS.CpuUsage | undefined, startHeap = 0;
    // Peak memory during a replay step, sampled at every archive read: JavaScript heap plus external
    // (ArrayBuffer) memory, so decompressed archive bodies count (CodeRabbit on #380).
    const memory = () => { const m = process.memoryUsage(); return m.heapUsed + m.external; };
    // CPU of this JavaScript thread only, like the Worker's own CPU limit. process.cpuUsage() also counts
    // Node's garbage-collector and I/O helper threads, which tipped a busy CI runner to 100.04 ms (Dec 13).
    const threadCpu = (since?: NodeJS.CpuUsage) => process.threadCpuUsage(since);
    r2.onGet(() => { if (stepStart !== undefined) stepHeap = Math.max(stepHeap, memory() - startHeap); });
    r2.onList(() => {
      expect(enabled.alarmAt()).not.toBeNull();
      stepStart = performance.now();
      startCpu = threadCpu();
      startHeap = memory();
      stepBaseline = { ...enabled.usage };
      pendingVisible = true;
    });
    for (let alarms = 0; alarms < 240 && !summary(enabled); alarms++) {
      await before.alarm();
      stepStart = undefined;
      const wall = performance.now(), cpu = threadCpu(), heap = process.memoryUsage().heapUsed;
      await enabled.alarm();
      workerMs = Math.max(workerMs, performance.now() - wall);
      const elapsed = threadCpu(cpu);
      cpuMs = Math.max(cpuMs, (elapsed.user + elapsed.system) / 1000);
      heapGrowth = Math.max(heapGrowth, process.memoryUsage().heapUsed - heap);
      if (stepStart !== undefined && stepBaseline && startCpu) {
        const used = threadCpu(startCpu);
        stepCpu = Math.max(stepCpu, (used.user + used.system) / 1000);
        stepWall = Math.max(stepWall, performance.now() - stepStart);
        stepHeap = Math.max(stepHeap, memory() - startHeap);
        replayWrites += enabled.usage.rowWrites - stepBaseline.rowWrites;
        replayCalls += enabled.usage.sqlCalls - stepBaseline.sqlCalls;
        replayRows += enabled.usage.resultRows - stepBaseline.resultRows;
      }
    }
    expect(pendingVisible).toBe(true);
    expect(enabled.alarmTimes).toEqual(before.alarmTimes);
    expect(enabled.alarmAt()).toBe(before.alarmAt());
    expect(enabled.calls).toEqual(before.calls);
    expect(enabled.calls.filter((key) => key === 'getVehiclePositions').length).toBeGreaterThan(90);
    expect(r2.usage.puts).toBe(baselineArchive.usage.puts);
    expect(baselineArchive.usage.a).toBe(0);
    expect(before.usage.featureWrites).toBe(0);
    expect(before.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'dale_trouble_%'").get()!.n).toBe(0);
    for (const [key, value] of originals) expect(r2.objects.get(key)).toBe(value);
    const out = scanStored(enabled);
    expect(out.latestDay).toMatchObject({ date: '2027-11-07', busesSeen: 2, peak: 2, late5: 1, late10: 1, worstDelayMs: 600_000,
      coverage: { status: 'complete', polls: 3000, usablePolls: 3000, gaps: 0, archiveGaps: 0 } });
    const health = (await enabled.health()).transitTrouble;
    expect(Object.keys(health).sort()).toEqual(statusKeys);
    privacy(health);
    expect(r2.usage.a).toBeLessThanOrEqual(health.budget.classAReserved);
    expect(r2.usage.a).toBeLessThanOrEqual(TROUBLE_LIMITS.steps);
    expect(r2.usage.b).toBeLessThanOrEqual(health.budget.classBReserved);
    expect(health.budget.classBReserved).toBeLessThanOrEqual(TROUBLE_LIMITS.b);
    const writeDelta = enabled.usage.rowWrites + enabled.usage.indexWrites - before.usage.rowWrites - before.usage.indexWrites;
    expect(writeDelta).toBeLessThanOrEqual(health.budget.sqlWritesReserved);
    expect(health.budget.sqlWritesReserved).toBeLessThanOrEqual(TROUBLE_LIMITS.writes);
    expect(workerMs).toBeLessThan(TROUBLE_LIMITS.wallMs);
    expect(cpuMs).toBeLessThan(TROUBLE_LIMITS.cpuMs);
    expect(stepWall).toBeLessThan(TROUBLE_LIMITS.wallMs);
    expect(stepCpu).toBeLessThan(TROUBLE_LIMITS.cpuMs);
    expect(inlineGunzips).toBeGreaterThan(0);
    expect(stepHeap).toBeLessThan(TROUBLE_LIMITS.scratch);
    // Local SQL calls and rows returned are measured. Physical scans and allocator behavior on Cloudflare need live qualification.
    const addedCalls = enabled.usage.sqlCalls - before.usage.sqlCalls;
    const addedRows = enabled.usage.resultRows - before.usage.resultRows;
    expect(addedCalls).toBeGreaterThan(0);
    expect(addedRows).toBeGreaterThan(0);
    if (process.env.TRANSIT_TROUBLE_METER === '1') console.info('Transit Trouble synthetic meter', JSON.stringify({
      count: out.latestDay.coverage.polls, alarms: enabled.alarmTimes.length, requests: enabled.calls.length, workerMs, cpuMs, heapGrowth,
      stepWall, stepCpu, stepHeap, replayWrites, replayCalls, replayRows, writeDelta, addedCalls, addedRows,
      lists: r2.usage.a, gets: r2.usage.b, budget: health.budget, scheduledDelayMs: 0,
    }));
  }, 30_000);

  it('7: a slow existing poll still arms its next run and skips optional replay', async () => {
    const ds = fixture(), r2 = fakeR2(), h = runningCollector(ds, r2, nextMorning, 'on');
    await h.health();
    h.slow(6_000);
    await h.alarm();
    expect(h.calls).toEqual(['authenticateUser', 'getVehiclePositions', 'getTripUpdates']);
    expect(h.alarmAt()).not.toBeNull();
    expect(r2.usage.a).toBe(0);
    expect(h.usage.featureWrites).toBe(0);
  });
});

it('caps repairs of a permanently incomplete day, including after a cold start', async () => {
  const h = jobHarness();
  await finish(h, nextMorning, '2026-12-01');
  const day = () => h.db.prepare("SELECT repair_at, repairs FROM dale_trouble_days WHERE day='2026-12-01'").get()!;
  expect(day()).toMatchObject({ repairs: 0, repair_at: expect.any(Number) });
  const readControl = () => JSON.parse(String(h.db.prepare('SELECT body FROM dale_trouble_control').get()!.body));
  const writeControl = (state: unknown) => h.db.prepare('UPDATE dale_trouble_control SET body=?').run(JSON.stringify(state));
  writeControl({ ...readControl(), nextDate: '20261220' });
  for (const repairs of [1, 2]) {
    const due = Number(day().repair_at), job = h.startJob();
    for (let i = 0; i < 10 && day().repairs !== repairs; i++) await job.step(due + i * 60_000, 5000);
    expect(day().repairs).toBe(repairs);
  }
  expect(day().repair_at).toBeNull();
  const lists = h.r2.usage.a;
  await h.startJob().step(east('00:30:00', '2026-12-06'), 5000);
  expect(h.r2.usage.a).toBe(lists);
});

it('caches health reads until a write and reports an invalid control row with exponential retry', async () => {
  const h = jobHarness();
  await finish(h, nextMorning, '2026-12-01');
  const checks: string[] = [], exec = h.storage.sql.exec;
  h.storage.sql.exec = (sql, ...args) => { checks.push(sql); return exec(sql, ...args); };
  const job = h.startJob();
  expect(job.health(nextMorning).reason).toBe('ready');
  expect(job.health(nextMorning + 1).reason).toBe('ready');
  expect(checks.filter(sql => sql.startsWith('SELECT body FROM dale_trouble_control'))).toHaveLength(1);
  const original = String(h.db.prepare('SELECT body FROM dale_trouble_control').get()!.body);
  h.db.prepare('UPDATE dale_trouble_control SET body=?').run('{ malformed');
  const time = nextMorning + 60_000;
  await job.step(time, 5000);
  expect(job.health(time)).toMatchObject({ reason: 'control-invalid', retryAt: time + 60_000 });
  await job.step(time + 60_000, 5000);
  expect(job.health(time + 60_000)).toMatchObject({ reason: 'control-invalid', retryAt: time + 180_000 });
  h.db.prepare('UPDATE dale_trouble_control SET body=?').run(original);
  await job.step(time + 180_000, 5000);
  expect(job.health(time + 180_000).reason).toBe('ready');
});

it('does not start an old day recount while that Eastern day still has held BUSDV answers', async () => {
  const h = jobHarness(), now = nextMorning + 30 * 60_000;
  await finish(h, nextMorning, '2026-12-01');
  const read = () => JSON.parse(String(h.db.prepare('SELECT body FROM dale_trouble_control WHERE method=?').get(METHOD_VERSION)!.body));
  const state = read();
  state.ghostSkippedDays = [{ date: '2026-11-30', reason: 'prior-rollup-pending' }];
  h.db.prepare('UPDATE dale_trouble_control SET body=? WHERE method=?').run(JSON.stringify(state), METHOD_VERSION);
  const board = new GhostBoardStore(h.storage, () => true, { since: now, failures: [] });
  const archive = new HistoryArchive(h.storage, h.journal, h.r2.bucket);
  const heldAt = dayWindow('20261130').start + 30_000;
  let held = true;
  const startJob = () => new TransitTrouble(h.storage, h.journal, h.r2.bucket, { ds: h.ds, board, archive, bucket: h.r2.bucket }, undefined,
    (from, to) => held && from <= heldAt && to >= heldAt);
  await startJob().step(now, 5000);
  expect(read().ghostOld).toBeUndefined();
  expect(read().ghostSkippedDays[0].recounted).toBeUndefined();
  held = false;
  await startJob().step(now + 60_000, 5000);
  expect(read().ghostOld).toMatchObject({ date: '20261130' });
  expect(read().ghostSkippedDays[0].recounted).toBe(true);
});

it('reads four batches at once, hands them over in order, and reports a bad read only when its turn comes', async () => {
  const h = jobHarness(), at = east('12:00:00');
  const times = Array.from({ length: 10 }, (_, i) => at + i * 30_000);
  for (const time of times) h.r2.poll(time, batch(h.ds, time, [point(time, date)], []), h.ctx);
  let open = 0, most = 0, broken: string | undefined;
  const bucket = { list: h.r2.bucket.list, get: async (key: string) => {
    most = Math.max(most, ++open);
    // Later files answer first, as they can on the live archive.
    const turn = times.findIndex(time => key.includes(`/${time}-`));
    await new Promise(resolve => setTimeout(resolve, turn < 0 ? 1 : 12 - turn));
    open--;
    if (broken && key.includes(broken)) throw new Error('synthetic R2 failure');
    return h.r2.bucket.get(key);
  } };
  const readAll = async () => {
    const page = new TroubleArchive(bucket).page(at, times.at(-1)!, performance.now() + 5000), seen: number[] = [];
    const { rows } = await page.list(utcDate(at));
    page.readAhead(rows);
    try {
      for (const row of rows) {
        const value = await page.read(row);
        expect(value?.context).toBeDefined();
        expect(value?.batch.contextKey).toBe(h.ctx.contextKey);
        seen.push(row.attempt);
      }
    } catch (error) { return { seen, error }; }
    return { seen, loads: page.stats().contextLoads };
  };
  expect(await readAll()).toEqual({ seen: times, loads: 1 });
  expect(most).toBe(4);
  broken = `/${times[3]}-`;
  const failed = await readAll();
  expect(failed.seen).toEqual(times.slice(0, 3));
  expect(failed.error).toMatchObject({ reason: 'archive-retry' });
  // Reads begun and not taken end quietly.
  await new Promise(resolve => setTimeout(resolve, 40));
  expect(open).toBe(0);
});

it('starts both neighboring-date archive probes together, after the day itself from 4 AM and from midnight', async () => {
  const h = jobHarness(), at = east('12:00:00', '2026-12-02');
  const archive = new HistoryArchive(h.storage, h.journal, h.r2.bucket);
  const board = new GhostBoardStore(h.storage, () => true, { since: at, failures: [] });
  const job = new TransitTrouble(h.storage, h.journal, h.r2.bucket, { ds: h.ds, board, archive, bucket: h.r2.bucket });
  const queried: number[] = [];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const probe = vi.spyOn(TroubleArchive.prototype, 'firstContext').mockImplementation(async start => {
    queried.push(start);
    if (queried.length > 2) await hold;
    return undefined;
  });
  const run = job.step(at, 5000);
  try {
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    expect(queried).toEqual([east('04:00:00'), ...['20261201', '20261202', '20261130'].map(day => dayWindow(day).start)]);
    expect(job.health(at)).toMatchObject({ budget: { classAReserved: 16, classBReserved: 16 } });
  } finally {
    release();
    await run;
    probe.mockRestore();
  }
});

it('7: a statewide-size day of polls finishes inside one UTC day of step budget, with room to catch up', async () => {
  // Live hot batches averaged about 168 KB raw on Dec 15, 2026 (119,354,647 bytes over 710 batches),
  // so one replay page stops near 29 polls at its 5 MB raw cap. readBatch ignores the padding field.
  const h = jobHarness(), pad = 'x'.repeat(168_000), { start, end } = dayWindow(date);
  for (let at = start - 30_000; at <= end + 120_000; at += 30_000) {
    const p = point(at, date);
    h.r2.poll(at, batch(h.ds, at, [p], [p], { pad } as Partial<TroubleBatch>), h.ctx);
  }
  const polls = Math.floor((end + 120_000 - start) / 30_000) + 2;
  expect(polls).toBeGreaterThan(2_799); // Dec 7, 2026 had 2,799 live polls.
  // One step a minute from 12:15 AM ET until just before the next UTC midnight.
  const lastStep = Date.parse(utcDate(nextMorning) + 'T23:59:00Z');
  let now = nextMorning;
  for (; now < lastStep && summary(h)?.latestDay.date !== '2026-12-01'; now += 60_000) await h.job.step(now, 5000);
  expect(summary(h)?.latestDay).toMatchObject({ date: '2026-12-01', coverage: { status: 'complete' } });
  const health = h.job.health(now);
  if (!('replay' in health)) throw new Error('Transit Trouble health has no replay counters');
  const { budget } = health;
  expect(budget.steps).toBeLessThanOrEqual(TROUBLE_LIMITS.steps);
  expect(budget.classAReserved).toBeLessThanOrEqual(TROUBLE_LIMITS.a);
  expect(budget.classBReserved).toBeLessThanOrEqual(TROUBLE_LIMITS.b);
  expect(budget.sqlWritesReserved).toBeLessThanOrEqual(TROUBLE_LIMITS.writes);
  // The daily budget covers at least four such days, so a restarted or repaired day never leaves the summary stuck.
  expect(budget.steps * 4).toBeLessThanOrEqual(TROUBLE_LIMITS.steps);
  expect(budget.classAReserved * 4).toBeLessThanOrEqual(TROUBLE_LIMITS.a);
  expect(budget.classBReserved * 4).toBeLessThanOrEqual(TROUBLE_LIMITS.b);
  expect(budget.sqlWritesReserved * 4).toBeLessThanOrEqual(TROUBLE_LIMITS.writes);
  // The public step counters account for every replay step and every batch, and name the 5 MB page cap as the usual stop.
  // The budget also counts the few steps that are not replay pages (such as finishing the day).
  const { replay } = health;
  expect(replay.steps).toBeLessThanOrEqual(budget.steps);
  expect(replay.steps).toBeGreaterThanOrEqual(budget.steps - 3);
  expect(Object.values(replay.ends).reduce((sum, n) => sum + n, 0)).toBe(replay.steps);
  expect(replay.batches).toBeGreaterThanOrEqual(polls - 4);
  expect(replay.batches).toBeLessThanOrEqual(polls + 8);
  expect(replay.rawBytes).toBeGreaterThan(replay.batches * 168_000);
  expect(replay.ends['raw-cap']).toBeGreaterThan(replay.steps / 2);
  expect(replay.ends['archive-retry']).toBe(0);
  expect(replay.contextLoads).toBeGreaterThanOrEqual(1);
  expect(replay.ms).toBeGreaterThanOrEqual(0);
  privacy(replay);
}, 120_000);

it('7b: the step counters name a deadline stop and reset at UTC midnight', async () => {
  const h = jobHarness(), { start, end } = dayWindow(date);
  for (let at = start - 30_000; at <= end + 120_000; at += 30_000) {
    const p = point(at, date);
    h.r2.poll(at, batch(h.ds, at, [p], [p]), h.ctx);
  }
  const realNow = performance.now.bind(performance);
  let calls = 0;
  // Each clock read moves 100 ms, so the 5-second page runs out of time after a few batches.
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + 100 * calls++);
  try { await h.job.step(nextMorning, 5000); } finally { clock.mockRestore(); }
  const first = h.job.health(nextMorning);
  if (!('replay' in first)) throw new Error('Transit Trouble health has no replay counters');
  expect(first.replay.steps).toBe(1);
  expect(first.replay.ends.deadline + first.replay.ends['io-timeout']).toBe(1);
  expect(first.replay.batches).toBeGreaterThan(0);
  expect(first.replay.batches).toBeLessThan(32);
  const tomorrow = Date.parse(utcDate(nextMorning) + 'T00:00:00Z') + 86_400_000 + 60_000;
  const later = h.job.health(tomorrow);
  if (!('replay' in later)) throw new Error('Transit Trouble health has no replay counters');
  expect(later.replay).toMatchObject({ steps: 0, batches: 0, rawBytes: 0, ms: 0, contextLoads: 0 });
  // The first step of the new day starts its counters from zero, not from the day before (Neon on #531).
  await h.job.step(tomorrow, 5000);
  const fresh = h.job.health(tomorrow);
  if (!('replay' in fresh)) throw new Error('Transit Trouble health has no replay counters');
  expect(fresh.replay.steps).toBe(1);
  // Yesterday's end counts are not carried over either (Codex on #531).
  expect(Object.values(fresh.replay.ends).reduce((sum, n) => sum + n, 0)).toBe(1);
});

it('7b2: a page too slow to read anything is retried and never noted as a spent day allowance', async () => {
  const h = jobHarness(), at = dayWindow(date).start + 60_000, p = point(at, date), stops: string[] = [];
  h.r2.poll(at, batch(h.ds, at, [p], [p]), h.ctx);
  const realNow = performance.now.bind(performance);
  let late = 0;
  // The first listing uses up the whole step.
  const slow = { ...h.r2.bucket, list: async (...args: Parameters<typeof h.r2.bucket.list>) => { late = 10_000; return h.r2.bucket.list(...args); } };
  const job = new TransitTrouble(h.storage, h.journal, slow, undefined, reason => stops.push(reason));
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + late);
  try { await job.step(nextMorning, 5000); } finally { clock.mockRestore(); }
  const health = job.health(nextMorning);
  if (!('replay' in health)) throw new Error('Transit Trouble health has no replay counters');
  expect(health.replay).toMatchObject({ steps: 1, batches: 0 });
  expect(health).toMatchObject({ reason: 'archive-retry', retryAt: nextMorning + 60_000 });
  expect(stops).toEqual([]);
});

it('7c: a damaged saved step counter never stops the next step (Codex on #531)', async () => {
  const h = jobHarness(), { start, end } = dayWindow(date);
  for (let at = start - 30_000; at <= end + 120_000; at += 30_000) {
    const p = point(at, date);
    h.r2.poll(at, batch(h.ds, at, [p], [p]), h.ctx);
  }
  await h.job.step(nextMorning, 5000);
  const row = h.storage.sql.exec('SELECT body FROM dale_trouble_control').toArray()[0] as { body: string };
  const control = JSON.parse(row.body);
  expect(control.replay.steps).toBe(1);
  control.replay = { steps: 'many', ends: null };
  h.storage.sql.exec('UPDATE dale_trouble_control SET body=?', JSON.stringify(control));
  await h.job.step(nextMorning + 60_000, 5000);
  const health = h.job.health(nextMorning + 60_000);
  if (!('replay' in health)) throw new Error('Transit Trouble health has no replay counters');
  expect(health.replay.steps).toBe(1);
  expect(Object.values(health.replay.ends).reduce((sum, n) => sum + n, 0)).toBe(1);
});

it('7d: a page whose save rolls back is not counted, and skipped conflicting polls are not batches (Codex on #531)', async () => {
  const h = jobHarness(), { start } = dayWindow(date);
  for (let k = 1; k <= 5; k++) {
    const at = start + 3_600_000 + k * 30_000, p = point(at, date);
    h.r2.poll(at, batch(h.ds, at, [p], [p]), h.ctx);
    // A second, different poll for the same attempt makes that receipt conflict, so replay skips its body.
    if (k === 3) { const q = point(at + 1, date); h.r2.poll(at, batch(h.ds, at, [q], [q]), h.ctx); }
  }
  const job = h.job as unknown as { writeScratch: (...args: unknown[]) => number };
  const write = job.writeScratch.bind(h.job);
  let fail = true;
  job.writeScratch = (...args: unknown[]) => { if (fail && args[0] === 'work') throw new Error('disk'); return write(...args); };
  await h.job.step(nextMorning, 5000).catch(() => undefined);
  const saved = JSON.parse((h.storage.sql.exec('SELECT body FROM dale_trouble_control').toArray()[0] as { body: string }).body);
  expect(saved.replay?.steps ?? 0).toBe(0);
  fail = false;
  // One archive read fails partway through a page, so that page is replayed again after its backoff.
  let gets = 0;
  h.r2.onGet(() => { if (++gets === 4) throw new Error('read'); });
  for (let i = 1; i <= 10; i++) await h.job.step(nextMorning + i * 60 * 60_000, 5000);
  expect(gets).toBeGreaterThan(4);
  const health = h.job.health(nextMorning + 11 * 60 * 60_000);
  if (!('replay' in health)) throw new Error('Transit Trouble health has no replay counters');
  expect(health.replay.batches).toBe(4);
  // The failed page is still counted as a step that ended for its retry (Neon on #531).
  expect(health.replay.ends['archive-retry']).toBe(1);
  // Every counted step has exactly one end, so the failed page also counts as a step (Codex on #531).
  expect(health.replay.steps).toBe(Object.values(health.replay.ends).reduce((sum, n) => sum + n, 0));
  expect(health.replay.steps).toBeGreaterThanOrEqual(2);
});
