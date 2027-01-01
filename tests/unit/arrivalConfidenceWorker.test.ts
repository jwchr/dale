import { ArrivalConfidence, arrivalSamples, batchSamples, CATCH_UP_MS, MAX_CONFIDENCE_BYTES } from '../../worker/arrival-confidence';
import { A_LIMIT, B_LIMIT } from '../../worker/history-archive';
import type { HistoryStorage } from '../../worker/history-journal';
import { scheduleCopies } from '../../worker/schedule-copy';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { FOLD_MS } from '../../worker/arrival-confidence';
import { parseBackfillLease } from '../../src/domain/backfillLease';
import { ArrivalBackfill, BACKFILL_B_LIMIT, BACKFILL_STEP_OBJECTS } from '../../worker/arrival-backfill';
import { createFeedClass, createRouter } from '../../worker/service';
import { cellId, type ArrivalEvent, type ConfidenceCell, type ConfidenceKey } from '../../src/domain/arrivalConfidence';
import { packArrival } from '../../src/domain/arrivalDays';
import * as arrivalDomain from '../../src/domain/arrivalConfidence';
import { archive, at, body, databases, harness, insert, record } from '../helpers/arrivalHistory';
import { liveDataset as ds, NOW } from '../helpers/liveBus';

// Synthetic batches only: invented trips, a fake vehicle id and fake coordinates that must never reach any output.
const DAILY_WRITE_BUDGET = 1_000_000;
const key: ConfidenceKey = { route: '165', direction: 0, stopId: '1', schedMinute: 420, dayType: 'weekday' };
const WEEKDAYS = ['20261102', '20261103', '20261104', '20261105', '20261106', '20261109'];
/** One weekday morning: moving at 6:58, first seen stopped at stop 1 at 7:03 (three minutes late). */
const morning = (db: DatabaseSync, date: string, late = '07:03') => {
  insert(db, at(date, '06:58'), [record(`T1@${date}`, at(date, '06:58'))]);
  insert(db, at(date, late), [record(`T1@${date}`, at(date, late), [0, '1'])]);
};
const PRIVATE = /SECRET|40\.91|74\.05|T1@|vehicle|"lat"|"lon"|tripInstance|v1\/20/;

/** The same arrivals in both histories, the way a fold saves them. */
function seedPool(storage: HistoryStorage) {
  const arrivals = (k: ConfidenceKey, dates: string[]) => dates.map((serviceDate): ArrivalEvent => ({ key: k, serviceDate, delaySeconds: 180, serviceId: 'WK', schedSecond: 0,
    how: 'stop-call', arrivedAt: at(serviceDate, '07:03') + (k.schedMinute - key.schedMinute) * 60_000 }));
  const neighbor = { ...key, schedMinute: 435 };
  expect(new ArrivalConfidence(storage, ds, 'ctx').apply([...arrivals(key, WEEKDAYS.slice(0, 3)), ...arrivals(neighbor, WEEKDAYS.slice(2, 5)), ...arrivals({ ...neighbor, stopId: '3' }, WEEKDAYS),
    ...arrivals({ ...key, schedMinute: 450 }, WEEKDAYS), ...arrivals({ ...key, schedMinute: 480 }, WEEKDAYS)], NOW, () => true)).not.toBe(false);
}

describe('live fold inside the collector', () => {
  it('folds private hot batches into aggregates, seeds on the first retained minutes and counts a date once', () => {
    const h = harness();
    // The oldest retained batch: a bus already stopped here is continuity only, never a new arrival.
    insert(h.db, at('20261102', '06:50'), [record('T1@20261102', at('20261102', '06:50'), [0, '1'])]);
    for (const date of WEEKDAYS) morning(h.db, date);
    h.confidence.fold(NOW, h.spare);
    const answer = h.confidence.answer(key);
    expect(answer).toMatchObject({ state: 'ready', samples: 5, firstServiceDate: '2026-11-03', lastServiceDate: '2026-11-09' });
    if (answer.state === 'ready') expect(answer.oneMinute.find((b) => b.fromMinute === 3)?.count).toBe(5);
    const status = h.confidence.status();
    expect(status).toMatchObject({ available: true, reason: 'ready', folds: 1, arrivals: 5, rows: 1, cells: 1, possibleGaps: 0 });
    expect(JSON.stringify(status)).not.toMatch(PRIVATE);
    // Later the same trip shows up stopped at the same stop again: the trip already arrived there, still one sample.
    insert(h.db, at('20261109', '09:00'), [record('T1@20261109', at('20261109', '09:00'), [0, '1'])]);
    h.confidence.fold(NOW, h.spare);
    expect(h.confidence.status()).toMatchObject({ folds: 1 });
    h.confidence.fold(NOW + FOLD_MS, h.spare);
    expect(h.confidence.status()).toMatchObject({ folds: 2, arrivals: 5 });
    expect(h.confidence.answer(key)).toMatchObject({ samples: 5 });
    const stored = JSON.stringify(h.db.prepare('SELECT * FROM dale_arrival_rows').all()) + JSON.stringify(h.db.prepare('SELECT * FROM dale_arrival_meta').all());
    expect(stored).not.toMatch(/SECRET|40\.91|74\.05|vehicle|"lat"|"lon"/);
  });
  it('keeps when buses reached Port Authority in the history by day only, and counts them per day (D148)', async () => {
    const h = harness(), end = { lat: 40.75621, lon: -73.991 }, across = { lat: 40.77, lon: -74.03 }, ramp = { lat: 40.7575, lon: -73.997 }, inside = { lat: 40.7575, lon: -73.9932 };
    const first = { lat: 40.9, lon: -74.1 }, pattern = ds.patterns.find(p => p.id === 'P1')!, last = pattern.stopIds.at(-1)!;
    const terminalDs = { ...ds, stops: ds.stops.map(stop => stop.id === last ? { ...stop, ...end, terminal: 'PABT' } : { ...stop, ...first }) };
    const confidence = new ArrivalConfidence(h.storage, terminalDs, 'ctx'), trip = ds.trips.find(t => t.id === 'T1')!, due = at('20261110', '00:00') + trip.times.at(-1)! * 1000;
    const put = (time: number, place: { lat: number; lon: number }, id = 'T1@20261110') => insert(h.db, time, [{ ...record(id, time), observation: { ...record(id, time).observation, ...place } }]);
    insert(h.db, due - 3600_000, []);
    put(due - 120_000, across); put(due - 60_000, ramp); confidence.fold(due, h.spare);
    // The bus is on its way in: kept for the next fold, and never told to anyone.
    expect(JSON.parse(String(h.db.prepare('SELECT body FROM dale_arrival_meta WHERE id=1').get()!.body)).terminal).toBeDefined();
    expect(confidence.status()).not.toHaveProperty('terminal');
    put(due - 20_000, inside); confidence.fold(due + FOLD_MS, h.spare);
    expect(confidence.status()).toMatchObject({ arrivals: 0, rows: 0, failures: 0, days: { arrivals: 1, atTerminal: { 20261110: 1 } } });
    const saved = String(h.db.prepare('SELECT body FROM dale_arrival_days').get()!.body);
    expect(saved).toMatch(/"At/); expect(saved).not.toMatch(PRIVATE);
    // A recount of the same day from the archive adds nothing and counts nothing twice.
    const a = archive(); for (const row of h.db.prepare('SELECT attempt,body FROM dale_history_batches ORDER BY attempt').all()) a.putBatch(Number(row.attempt), JSON.parse(String(row.body)).records, 'ctx');
    const redo = new ArrivalBackfill(h.storage, confidence, a.reader, terminalDs, 'ctx', `apply:${due + 48 * 3600_000}`);
    await runToEnd(redo, h.spare, due + 24 * 3600_000);
    expect(redo.status()).toMatchObject({ state: 'done', batchesReplayed: 4, dayArrivals: 0, arrivalsDerived: 1 });
    expect(redo.status()).not.toHaveProperty('terminal');
    expect(confidence.status().days).toMatchObject({ arrivals: 1, atTerminal: { 20261110: 1 } });
  });
  it('counts a trip as timed at Port Authority when its entrance time takes the place of a GPS arrival there, once (D148)', () => {
    const h = harness(), confidence = new ArrivalConfidence(h.storage, ds, 'ctx');
    const event = (how: 'at-stop' | 'terminal', delaySeconds: number): ArrivalEvent => ({ key, serviceDate: '20261110', delaySeconds, serviceId: 'WK', schedSecond: 0, how, arrivedAt: at('20261110', '07:00') + delaySeconds * 1000 });
    confidence.apply([event('at-stop', 90)], NOW, h.spare);
    expect(confidence.status().days).toMatchObject({ arrivals: 1 }); expect(confidence.status().days).not.toHaveProperty('atTerminal');
    for (const events of [[event('terminal', 40)], [event('terminal', 40)], [event('terminal', 30), event('at-stop', 90)]]) {
      confidence.apply(events, NOW, h.spare);
      expect(confidence.status().days).toMatchObject({ arrivals: 1, atTerminal: { 20261110: 1 } });
    }
    // Both in one save, as when the two rules see the same bus.
    confidence.apply([event('at-stop', 90), event('terminal', 40)].map(e => Object.assign(e, { serviceDate: '20261112' })), NOW, h.spare);
    expect(confidence.status().days).toMatchObject({ arrivals: 2, atTerminal: { 20261110: 1, 20261112: 1 } });
  });
  it('times a bus silent on the ramp once, through a refused save and a restart, and keeps the first of two buses (D148)', () => {
    const h = harness(), end = { lat: 40.75621, lon: -73.991 }, across = { lat: 40.77, lon: -74.03 }, ramp = { lat: 40.7575, lon: -73.997 }, inside = { lat: 40.7575, lon: -73.9932 };
    const first = { lat: 40.9, lon: -74.1 }, last = ds.patterns.find(p => p.id === 'P1')!.stopIds.at(-1)!;
    const terminalDs = { ...ds, stops: ds.stops.map(stop => stop.id === last ? { ...stop, ...end, terminal: 'PABT' } : { ...stop, ...first }) };
    const due = at('20261110', '00:00') + ds.trips.find(t => t.id === 'T1')!.times.at(-1)! * 1000, id = 'T1@20261110';
    const seen = (time: number, place: { lat: number; lon: number }, vehicleId: string) => ({ ...record(id, time), observation: { ...record(id, time).observation, ...place, vehicleId } });
    insert(h.db, due - 3600_000, []);
    insert(h.db, due - 120_000, [seen(due - 120_000, across, 'SECRET-A')]);
    insert(h.db, due - 60_000, [seen(due - 60_000, ramp, 'SECRET-A')]);
    // A second bus under the same trip goes in three minutes behind, and goes on being heard elsewhere. The first stays silent.
    for (let t = due; t < due + 120_000; t += 60_000) insert(h.db, t, [seen(t, across, 'SECRET-B')]);
    for (let t = due + 120_000; t <= due + 9 * 60_000; t += 60_000) insert(h.db, t, [seen(t, inside, 'SECRET-B')]);
    const days = () => h.db.prepare('SELECT body FROM dale_arrival_days').all().map(row => String(row.body)).join(), live = () => new ArrivalConfidence(h.storage, terminalDs, 'ctx');
    const upTo = (time: number) => h.db.prepare('SELECT attempt,body FROM dale_history_batches WHERE attempt>?').all(time);
    const later = upTo(due + 180_000); h.db.prepare('DELETE FROM dale_history_batches WHERE attempt>?').run(due + 180_000);
    live().fold(due + 180_000, h.spare);
    expect(live().status()).toMatchObject({ days: { arrivals: 1, atTerminal: { 20261110: 1 } } });
    const second = days();
    for (const row of later) insert(h.db, Number(row.attempt), JSON.parse(String(row.body)).records);
    // The save is refused: neither the time nor the end of the wait is kept, so the next start works both out again.
    live().fold(due + 20 * 60_000, () => false);
    expect(days()).toBe(second);
    live().fold(due + 40 * 60_000, h.spare);
    expect(days()).not.toBe(second);
    expect(live().status()).toMatchObject({ failures: 0, days: { arrivals: 1, atTerminal: { 20261110: 1 } } });
    const cell = Object.values(JSON.parse(days()).slots as Record<string, [string]>)[0]![0];
    expect(cell.slice(0, 6)).toBe(packArrival({ day: 10, method: 't', second: 0, delaySeconds: -43 }).slice(0, 6));
  });
  it('streams three batches into the same stored weekday aggregate and checkpoints another schedule', () => {
    const h = harness();
    insert(h.db, at(WEEKDAYS[0]!, '06:50'), [record(`T1@${WEEKDAYS[0]!}`, at(WEEKDAYS[0]!, '06:50'), [0, '1'])]);
    insert(h.db, at(WEEKDAYS[5]!, '07:03'), WEEKDAYS.slice(1).map(date => record(`T1@${date}`, at(date, '07:03'), [0, '1'])));
    const last = at('20261110', '07:03');
    insert(h.db, last, [record('T1@20261110', last, [0, '1'])], 'older-schedule');
    h.confidence.fold(NOW, h.spare);
    h.confidence.fold(NOW + CATCH_UP_MS, h.spare);
    const answer = h.confidence.answer(key);
    expect(answer).toMatchObject({ state: 'ready', samples: 5, firstServiceDate: '2026-11-03', lastServiceDate: '2026-11-09',
      oneMinute: expect.arrayContaining([expect.objectContaining({ fromMinute: 3, count: 5 })]) });
    expect(h.confidence.status()).toMatchObject({ folds: 2, arrivals: 5, rows: 1, cells: 1, otherSchedule: 1, checkpointAt: last });
  });
  it('a refused write budget keeps the checkpoint and the next fold catches up; other schedules are skipped and counted', () => {
    const h = harness();
    insert(h.db, at('20261101', '06:00'), []);
    for (const date of WEEKDAYS) morning(h.db, date);
    insert(h.db, at('20261110', '07:03'), [record('T1@20261110', at('20261110', '07:03'), [0, '1'])], 'older-schedule');
    h.confidence.fold(NOW, () => false);
    expect(h.confidence.status()).toMatchObject({ checkpointAt: null, folds: 0, arrivals: 0, reason: 'waiting' });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM dale_arrival_rows').get()!.n).toBe(0);
    h.confidence.fold(NOW + FOLD_MS, h.spare);
    h.confidence.fold(NOW + FOLD_MS + CATCH_UP_MS, h.spare);
    expect(h.confidence.status()).toMatchObject({ folds: 2, arrivals: 6, otherSchedule: 1, reason: 'ready' });
    expect(h.confidence.answer(key)).toMatchObject({ samples: 6 });
  });
  describe('a schedule switch between two folds', () => {
    // Three mornings saved under the earlier schedule, where the bus was due 5 minutes earlier, two under the live one.
    const switched = (missing = false) => {
      const h = harness(), a = archive(), older = a.putSchedule('older-version', copy => {
        const trip = copy.trips.find(t => t.id === 'T1')!; trip.times = trip.times.map(t => t === null ? t : t - 300); delete trip.arrivals;
      }), stopped = vi.fn();
      if (missing) a.objects.clear();
      insert(h.db, at('20261101', '06:00'), [], older);
      WEEKDAYS.slice(0, 5).forEach((date, i) => {
        const key = i < 3 ? older : 'ctx';
        insert(h.db, at(date, '06:58'), [record(`T1@${date}`, at(date, '06:58'))], key);
        insert(h.db, at(date, '07:03'), [record(`T1@${date}`, at(date, '07:03'), [0, '1'])], key);
      });
      return { h, a, stopped, confidence: new ArrivalConfidence(h.storage, ds, 'ctx', undefined, undefined, scheduleCopies(h.storage, a.reader, stopped)) };
    };
    it('counts the batches from before it with the schedule they were saved under, and reads that schedule once', async () => {
      const { h, a, confidence } = switched();
      await confidence.foldAll(NOW, h.spare);
      expect(confidence.status()).toMatchObject({ folds: 1, arrivals: 3, otherSchedule: 0, failures: 0, checkpointAt: at(WEEKDAYS[2]!, '07:03') });
      expect(a.counts()).toEqual({ lists: 0, gets: 2 });
      expect(h.db.prepare('SELECT SUM(class_b) AS b FROM dale_archive_days').get()!.b).toBe(2);
      await confidence.foldAll(NOW + CATCH_UP_MS, h.spare);
      expect(confidence.status()).toMatchObject({ folds: 2, arrivals: 5, otherSchedule: 0, possibleGaps: 0 });
      const { cells } = JSON.parse(String(h.db.prepare('SELECT body FROM dale_arrival_rows WHERE hour=7').get()!.body)) as { cells: Record<string, ConfidenceCell> };
      expect(cells[cellId(key)]).toMatchObject({ f: '20261105', l: '20261106' });
      const earlier = JSON.parse(String(h.db.prepare('SELECT body FROM dale_arrival_rows WHERE hour=6').get()!.body)) as { cells: Record<string, ConfidenceCell> };
      expect(earlier.cells[cellId({ ...key, schedMinute: 415 })]).toMatchObject({ f: '20261102', l: '20261104' });
      expect(a.counts()).toEqual({ lists: 0, gets: 2 });
    });
    it('waits when the archive does not answer or the request limit is reached, and loses nothing', async () => {
      const { h, a, stopped, confidence } = switched();
      a.hooks.onGet = () => Promise.reject(new Error('r2 down'));
      await confidence.foldAll(NOW, h.spare);
      expect(confidence.status()).toMatchObject({ folds: 0, arrivals: 0, failures: 1, checkpointAt: null });
      delete a.hooks.onGet;
      const { gets } = a.counts();
      await confidence.foldAll(NOW + CATCH_UP_MS - 1, h.spare);
      expect(a.counts().gets).toBe(gets);
      h.db.prepare('UPDATE dale_archive_days SET class_b=?').run(B_LIMIT - 1);
      await confidence.foldAll(NOW + CATCH_UP_MS, h.spare);
      expect(a.counts().gets).toBe(gets);
      expect(stopped).toHaveBeenCalledExactlyOnceWith('r2-budget', NOW + CATCH_UP_MS);
      h.db.prepare('UPDATE dale_archive_days SET class_b=0').run();
      await confidence.foldAll(NOW + 2 * CATCH_UP_MS, h.spare);
      expect(confidence.status()).toMatchObject({ arrivals: 3, otherSchedule: 0, failures: 2 });
    });
    it('reads and writes nothing when the spare write budget is used up', async () => {
      const { h, a, stopped, confidence } = switched(), ledger = () => h.db.prepare('SELECT COUNT(*) AS n FROM dale_archive_days').get()!.n;
      await confidence.foldAll(NOW, () => false);
      expect(a.counts().gets).toBe(0);
      expect(ledger()).toBe(0);
      expect(stopped).toHaveBeenCalledExactlyOnceWith('write-budget', NOW);
      expect(confidence.status()).toMatchObject({ folds: 0, checkpointAt: null });
      await confidence.foldAll(NOW + CATCH_UP_MS, h.spare);
      expect(confidence.status()).toMatchObject({ arrivals: 3, otherSchedule: 0 });
    });
    it('skips and counts batches whose schedule has no valid copy, and goes on', async () => {
      const { h, confidence } = switched(true);
      await confidence.foldAll(NOW, h.spare);
      expect(confidence.status()).toMatchObject({ folds: 1, arrivals: 0, otherSchedule: 7, failures: 0 });
      await confidence.foldAll(NOW + CATCH_UP_MS, h.spare);
      expect(confidence.status()).toMatchObject({ folds: 2, arrivals: 2, otherSchedule: 7 });
    });
  });
  it('names the storage cap when new rows would pass it, not the write budget (Neon DEEP Nov 26)', () => {
    const h = harness();
    insert(h.db, at('20261101', '06:00'), []);
    morning(h.db, WEEKDAYS[0]!);
    h.confidence.fold(NOW, h.spare);
    expect(h.confidence.status()).toMatchObject({ folds: 1, reason: 'ready' });
    // Under the cap by one byte, so only the new rows' size can pass it.
    const meta = h.db.prepare('SELECT body FROM dale_arrival_meta WHERE id=1').get();
    h.db.prepare('UPDATE dale_arrival_meta SET body=? WHERE id=1').run(JSON.stringify({ ...JSON.parse(String(meta!.body)), bytes: MAX_CONFIDENCE_BYTES - 1 }));
    for (const date of WEEKDAYS.slice(1)) morning(h.db, date);
    h.confidence.fold(NOW + FOLD_MS, h.spare);
    expect(h.confidence.status()).toMatchObject({ folds: 1, reason: 'storage-limit' });
  });
  it('spare writes leave every remaining normal poll, the rollover margin and the caller keep untouched', () => {
    const h = harness();
    // Every other optional use also leaves statewide raw saving its 6 writes per remaining poll (Jeff's P0, Nov 26).
    const normal = Math.ceil((Date.parse('2026-11-05T00:00:00Z') - NOW) / 30_000) * (24 + 6) + 16;
    const room = DAILY_WRITE_BUDGET - h.journal.status(NOW).reservedWrites - normal;
    expect(h.journal.reserveSpareWrites(room - 10, NOW, 11)).toBe(false);
    expect(h.journal.reserveSpareWrites(room - 10, NOW, 10)).toBe(true);
    expect(h.journal.reserveSpareWrites(11, NOW)).toBe(false);
    expect(h.journal.reserveSpareWrites(10, NOW)).toBe(true);
    expect(h.journal.reserveSpareWrites(0, NOW)).toBe(false);
    const off = harness(); off.journal.setEnabled(false, NOW);
    expect(off.journal.reserveSpareWrites(1, NOW)).toBe(false);
  });
  it('statewide raw saving may use the lane every other optional use leaves free, never the normal polls (P0, Nov 26)', () => {
    const h = harness();
    const intervals = Math.ceil((Date.parse('2026-11-05T00:00:00Z') - NOW) / 30_000);
    const room = DAILY_WRITE_BUDGET - h.journal.status(NOW).reservedWrites - (intervals * 24 + 16);
    expect(h.journal.reserveSpareWrites(room - intervals * 6, NOW)).toBe(true);
    expect(h.journal.reserveSpareWrites(1, NOW)).toBe(false);
    expect(h.journal.reserveRawWrites(intervals * 6 + 1, NOW)).toBe(false);
    expect(h.journal.reserveRawWrites(intervals * 6, NOW)).toBe(true);
    expect(h.journal.reserveRawWrites(1, NOW)).toBe(false);
    const off = harness(); off.journal.setEnabled(false, NOW);
    expect(off.journal.reserveRawWrites(1, NOW)).toBe(false);
  });
});

describe('public arrival confidence endpoint', () => {
  const query = 'route=165&stop=1&dir=0&sched=07:00&day=weekday';
  it('answers from the history by day alone and performs no write with or without pooling', () => {
    const h = harness();
    seedPool(h.storage);
    const sql = vi.spyOn(h.storage.sql, 'exec');
    expect(h.confidence.answer(key)).toMatchObject({ state: 'insufficient', samples: 3 });
    expect(h.confidence.answer(key, true)).toMatchObject({ state: 'ready', scope: 'hour', hour: 7, samples: 6, days: 5 });
    const asked = sql.mock.calls.map(([q]) => q);
    expect(asked.some(q => q.includes('dale_arrival_days'))).toBe(true);
    for (const q of asked) { expect(q).toMatch(/^SELECT /); expect(q).not.toContain('dale_arrival_rows'); }
  });
  it('can go back to the old table, which still holds the same arrivals', () => {
    const h = harness();
    seedPool(h.storage);
    const old = new ArrivalConfidence(h.storage, ds, 'ctx', undefined, false), sql = vi.spyOn(h.storage.sql, 'exec');
    expect(old.answer(key)).toMatchObject({ state: 'insufficient', samples: 3 });
    expect(old.answer(key, true)).toMatchObject({ state: 'ready', scope: 'hour', hour: 7, samples: 6, days: 5 });
    expect(sql.mock.calls).toEqual(Array.from({ length: 2 }, () => [
      'SELECT body FROM dale_arrival_rows WHERE route=? AND direction=? AND day_type=? AND hour=?', '165', 0, 'weekday', 7,
    ]));
  });
  it('the router refuses bad input without waking the Durable Object, and caches only a good answer', async () => {
    const router = createRouter(ds);
    let forwarded = 0, status = 200;
    const env = { ARRIVAL_CONFIDENCE: 'public', FEED: { idFromName: () => 'one', get: () => ({ fetch: async () => { forwarded++; return Response.json({ v: 1, state: 'insufficient' }, { status }); } }) } };
    const off = await router.fetch(new Request(`https://worker.test/v1/arrival-confidence?${query}`), { ...env, ARRIVAL_CONFIDENCE: undefined } as never);
    expect(off.status).toBe(404);
    expect(forwarded).toBe(0);
    const get = (q: string) => router.fetch(new Request(`https://worker.test/v1/arrival-confidence?${q}`), env as never);
    for (const bad of ['', 'route=165', `${query}&vehicle=1`, `${query}&pool=trip`, query.replace('07:00', '7am'), query.replace('stop=1', 'stop=9'), `${query}&pad=${'x'.repeat(600)}`]) {
      const response = await get(bad);
      expect(response.status, bad).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    expect(forwarded).toBe(0);
    const good = await get(query);
    expect(good.status).toBe(200);
    expect(good.headers.get('cache-control')).toBe('public, max-age=600');
    expect(good.headers.get('access-control-allow-origin')).toBe('https://jwchr.github.io');
    status = 503;
    expect((await get(query)).headers.get('cache-control')).toBe('no-store');
    expect(forwarded).toBe(2);
    // A 200 whose body fails to read is a 503 that is never cacheable.
    const broken = { ...env, FEED: { idFromName: () => 'one', get: () => ({ fetch: async () => new Response(new ReadableStream({ start(c) { c.error(new Error('cut')); } }), { status: 200 }) }) } };
    const failed = await router.fetch(new Request(`https://worker.test/v1/arrival-confidence?${query}`), broken as never);
    expect(failed.status).toBe(503);
    expect(failed.headers.get('cache-control')).toBe('no-store');
    expect((await router.fetch(new Request(`https://worker.test/v1/arrival-confidence?${query}`, { method: 'POST' }), env as never)).status).toBe(405);
  });
  it('the Durable Object answers from SQLite only: no NJ Transit call, and health shows counts but no ids', async () => {
    const db = new DatabaseSync(':memory:'); databases.push(db);
    const calls: string[] = [], saved = new Map<string, unknown>();
    const storage = {
      sql: { get databaseSize() { return 4096; }, exec(q: string, ...b: (string | number | null)[]) { const rows = db.prepare(q).all(...b) as Record<string, unknown>[]; return { toArray: () => rows }; } },
      transactionSync<T>(callback: () => T): T { db.exec('BEGIN'); try { const r = callback(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } },
      get: async <T,>(k: string) => structuredClone(saved.get(k)) as T | undefined, put: async (k: string, v: unknown) => { saved.set(k, structuredClone(v)); },
      getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {},
    };
    const net = (async (url: RequestInfo | URL) => { calls.push(String(url)); throw new Error('no network in this test'); }) as typeof fetch;
    // These dates are from before the ones checked by hand, so their weather comes from the saved rows.
    db.exec('CREATE TABLE dale_weather_days (date TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID');
    for (const date of WEEKDAYS) db.prepare('INSERT INTO dale_weather_days(date,body) VALUES(?,?)').run(date, JSON.stringify({ v: 1, warnings: [], quarters: '1'.repeat(68) }));
    const Feed = createFeedClass(ds, net, () => at('20261110', '12:00'));
    const object = new Feed({ storage, blockConcurrencyWhile: async <T,>(cb: () => Promise<T>) => cb() }, {
      NJT_API_USERNAME: 'synthetic', NJT_API_PASSWORD: 'synthetic', HISTORY_COLLECTION: 'enabled', FEED: { idFromName: () => 'one', get: () => object } } as never);
    const answer = await object.fetch(new Request(`https://do.test/v1/arrival-confidence?${query}`));
    expect(answer.status).toBe(200);
    expect(answer.headers.get('cache-control')).toBe('public, max-age=600');
    expect(await answer.json()).toEqual({ v: 1, state: 'insufficient', samples: 0, minimumSamples: 5,
      query: { route: '165', direction: 0, stopId: '1', scheduled: '07:00', dayType: 'weekday' }, compared: 'ordinary' });
    expect((await object.fetch(new Request('https://do.test/v1/arrival-confidence?route=165'))).status).toBe(400);
    seedPool(storage);
    const router = createRouter(ds);
    const env = { ARRIVAL_CONFIDENCE: 'public', FEED: { idFromName: () => 'one', get: () => object } };
    const sql = vi.spyOn(storage.sql, 'exec');
    const exact = await router.fetch(new Request(`https://worker.test/v1/arrival-confidence?${query}`), env as never);
    const pooled = await router.fetch(new Request(`https://worker.test/v1/arrival-confidence?${query}&pool=hour`), env as never);
    expect(await exact.json()).toMatchObject({ state: 'insufficient', samples: 3 });
    expect(pooled.status).toBe(200);
    const pooledBody = await pooled.text();
    expect(JSON.parse(pooledBody)).toMatchObject({ state: 'ready', scope: 'hour', hour: 7, samples: 6, days: 5 });
    expect(pooledBody).not.toMatch(/"(?:worst|best|earliest|trips|arrivedAt)"/);
    expect(pooledBody).not.toMatch(PRIVATE);
    for (const [q] of sql.mock.calls) { expect(q).toMatch(/^SELECT /); expect(q).not.toContain('dale_arrival_rows'); }
    const health = await (await object.fetch(new Request('https://do.test/v1/collection'))).json() as { arrivalConfidence: Record<string, unknown> };
    expect(health.arrivalConfidence).toMatchObject({ available: true, minimumSamples: 5, backfill: { configured: false } });
    // Nov 8 and 9 are checked by hand and clear.
    expect(health.arrivalConfidence).toMatchObject({ leftOutDates: 0, unknownDates: 0 });
    expect(health.arrivalConfidence).not.toHaveProperty('continuity');
    // A storm row takes its day out of the next answer. An ordinary date is never asked by name.
    db.prepare('UPDATE dale_weather_days SET body=? WHERE date=?').run(JSON.stringify({ v: 1, warnings: ['Coastal Flood Warning'], quarters: '1'.repeat(68) }), WEEKDAYS[0]!);
    db.prepare('INSERT INTO dale_weather_days(date,body) VALUES(?,?)').run('20261110', JSON.stringify({ v: 1, warnings: ['Flash Flood Warning'], quarters: '1'.repeat(29).padEnd(68, '0') }));
    const restarted = new Feed({ storage, blockConcurrencyWhile: async <T,>(cb: () => Promise<T>) => cb() }, { NJT_API_USERNAME: 'synthetic', NJT_API_PASSWORD: 'synthetic', HISTORY_COLLECTION: 'enabled' } as never);
    const ask = async (more = '') => (await restarted.fetch(new Request(`https://do.test/v1/arrival-confidence?${query}${more}`)));
    expect(await (await ask()).json()).toMatchObject({ state: 'insufficient', samples: 2, compared: 'ordinary', stormDate: '20261110' });
    expect((await ask('&date=20261104')).status).toBe(400);
    expect(calls).toEqual([]);
  });
});

const BACKFILL_DATES = ['20261109', '20261110', '20261111', '20261112', '20261113'];
const LATER = Date.parse('2026-11-14T15:00:00Z');
async function runToEnd(backfill: ArrivalBackfill, spare: (u: number, n: number, k?: number) => boolean, start = LATER) {
  for (let i = 0; i < 60; i++) {
    await backfill.step(start + i * 60_000, spare);
    const state = backfill.status().state;
    if (state === 'done' || state === 'expired') return i + 1;
  }
  throw new Error('backfill did not finish');
}

describe('archive backfill (manual, bounded, idempotent)', () => {
  it('dry-run writes no aggregate rows; apply adds; a replayed lease adds nothing', async () => {
    const h = harness(), a = archive();
    const oldContext = a.putSchedule('older-version');
    for (const date of BACKFILL_DATES) {
      const context = date === '20261113' ? oldContext : 'ctx';
      a.putBatch(at(date, '06:58'), [record(`T1@${date}`, at(date, '06:58'))], context, context === 'ctx' ? ds.meta.feedVersion : 'older-version');
      a.putBatch(at(date, '07:04'), [record(`T1@${date}`, at(date, '07:04'), [0, '1'])], context, context === 'ctx' ? ds.meta.feedVersion : 'older-version');
    }
    // An altered object: its bytes no longer match the checksum in its key.
    const tampered = a.putBatch(at('20261110', '08:00'), [], 'ctx');
    a.objects.set(tampered, gzipSync(Buffer.from('{"changed":true}')));
    const lease = (mode: string, offset: number) => `${mode}:${LATER + 24 * 3600_000 + offset}`;

    const dry = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', lease('dry-run', 0));
    await runToEnd(dry, h.spare);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM dale_arrival_rows').get()!.n).toBe(0);
    const dryStatus = dry.status();
    expect(dryStatus).toMatchObject({ configured: true, mode: 'dry-run', state: 'done', newArrivals: 5, alreadyCounted: 0, checksumFailures: 1, contextsRead: 1, contextUnavailable: 0 });
    expect(JSON.stringify(dryStatus)).not.toMatch(PRIVATE);

    const apply = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', lease('apply', 1));
    await runToEnd(apply, h.spare);
    expect(apply.status()).toMatchObject({ mode: 'apply', state: 'done', newArrivals: 5, alreadyCounted: 0, batchesReplayed: 10 });
    expect(h.confidence.answer(key)).toMatchObject({ state: 'ready', samples: 5, firstServiceDate: '2026-11-09', lastServiceDate: '2026-11-13' });

    const again = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', lease('apply', 2));
    await runToEnd(again, h.spare);
    expect(again.status()).toMatchObject({ state: 'done', newArrivals: 0, alreadyCounted: 5 });
    expect(h.confidence.answer(key)).toMatchObject({ samples: 5 });
    // The R2 operation ledger is shared with the archive and was charged for every step.
    const ledger = h.db.prepare('SELECT SUM(class_a) AS a, SUM(class_b) AS b FROM dale_archive_days').get()!;
    expect(Number(ledger.a)).toBe(a.counts().lists);
    expect(Number(ledger.b)).toBeGreaterThanOrEqual(a.counts().gets);
  });
  it('says another step can follow only while its lease runs without trouble or a limit', async () => {
    const h = harness(), a = archive(), lease = `apply:${LATER + 24 * 3600_000}`;
    for (const date of BACKFILL_DATES) a.putBatch(at(date, '07:04'), [record(`T1@${date}`, at(date, '07:04'), [0, '1'])], 'ctx');
    const redo = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', lease);
    // One step after the other at the same moment, as one wake runs them.
    let steps = 1;
    while (await redo.step(LATER, h.spare)) { if (++steps > 60) throw new Error('never stopped'); }
    expect(redo.status()).toMatchObject({ state: 'done', newArrivals: 5, batchesReplayed: 5 });
    expect(await redo.step(LATER, h.spare)).toBe(false);
    // No lease (an unfinished one is still saved), no write budget, and R2 trouble all end it.
    const next = `apply:${LATER + 24 * 3600_000 + 1}`;
    expect(await new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', next).step(LATER, h.spare)).toBe(true);
    expect(await new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', undefined).step(LATER, h.spare)).toBe(false);
    expect(await new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', next).step(LATER, () => false)).toBe(false);
    const down = { ...a.reader, list: async () => { throw new Error('r2 down'); } };
    expect(await new ArrivalBackfill(h.storage, h.confidence, down, ds, 'ctx', next).step(LATER, h.spare)).toBe(false);
  });
  it('never reads more than four batches at once, even when one step follows another at once', async () => {
    const h = harness(), a = archive(), old = a.putSchedule('older-version'), date = BACKFILL_DATES[0]!;
    a.putBatch(at(date, '07:00'), [], 'ctx');
    for (const minute of ['01', '02', '03', '04', '05', '06']) a.putBatch(at(date, `07:${minute}`), [], old, 'older-version');
    let open = 0, most = 0, reads = 0;
    // The first two batches come at once; the ones read ahead of them are still on their way when the step stops for the schedule.
    const slow = { ...a.reader, get: async (key: string) => {
      const wait = key.includes('/schedules/') ? 0 : ++reads > 2 ? 30 : 0;
      open++; most = Math.max(most, open);
      try { if (wait) await new Promise(done => setTimeout(done, wait)); return await a.reader.get(key); } finally { open--; }
    } };
    const redo = new ArrivalBackfill(h.storage, h.confidence, slow, ds, 'ctx', `dry-run:${LATER + 24 * 3600_000}`);
    while (await redo.step(LATER, h.spare)) { /* one after the other */ }
    expect(redo.status()).toMatchObject({ state: 'done', batchesReplayed: 7, contextsRead: 1 });
    expect(most).toBe(4);
  });
  it('holds one old schedule at a time, and still remembers which could not be read', async () => {
    const h = harness(), a = archive(), keys = ['first', 'second', 'third'].map(v => a.putSchedule(v));
    const used = [keys[0]!, keys[1]!, 'gone:' + '0'.repeat(64), keys[2]!];
    for (const [i, context] of used.entries())
      a.putBatch(at(BACKFILL_DATES[i]!, '07:04'), [record(`T1@${BACKFILL_DATES[i]}`, at(BACKFILL_DATES[i]!, '07:04'), [0, '1'])], context, context.slice(0, context.lastIndexOf(':')));
    const redo = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `dry-run:${LATER + 24 * 3600_000}`);
    const kept = (redo as unknown as { contexts: Map<string, unknown> }).contexts;
    let most = 0;
    for (let more = true; more;) { more = await redo.step(LATER, h.spare); most = Math.max(most, [...kept.values()].filter(Boolean).length); }
    expect(redo.status()).toMatchObject({ state: 'done', batchesReplayed: 3, contextUnavailable: 1, contextsRead: 4 });
    expect(most).toBe(1);
    expect([...kept.keys()].sort()).toEqual([used[2], used[3]].sort());
  });
  it('keeps backfilling once raw saving has used more than half of the Class A cap (Neon DEEP Nov 26, B1-4)', async () => {
    const h = harness(), a = archive();
    a.putBatch(at('20261109', '07:04'), [record('T1@20261109', at('20261109', '07:04'), [0, '1'])], 'ctx');
    const backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `apply:${LATER + 24 * 3600_000 + 3}`);
    h.db.prepare('INSERT INTO dale_archive_days(day,class_a,class_b) VALUES(?,?,?)').run(new Date(LATER).toISOString().slice(0, 10), A_LIMIT / 2 + 1000, 0);
    await runToEnd(backfill, h.spare);
    expect(a.counts().lists).toBeGreaterThan(0);
  });
  it('keeps backfilling once live saving has used more than half of the Class B cap, and stops at three quarters (Jan 1, 2027)', async () => {
    // On Jan 1, 2027 live saving alone had read 4,500,211 of 9,000,000, and the fill of past days stood still at half.
    const today = new Date(LATER).toISOString().slice(0, 10), lease = `apply:${LATER + 24 * 3600_000 + 5}`;
    const h = harness(), a = archive();
    a.putBatch(at('20261109', '07:04'), [record('T1@20261109', at('20261109', '07:04'), [0, '1'])], 'ctx');
    const backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', lease);
    h.db.prepare('INSERT INTO dale_archive_days(day,class_a,class_b) VALUES(?,?,?)').run(today, 0, B_LIMIT / 2 + 1000);
    await runToEnd(backfill, h.spare);
    expect(a.counts().lists).toBeGreaterThan(0);
    // A quarter is always left to live saving: one read short of three quarters, a step's 201 reads no longer fit.
    const full = harness(), b = archive(), stopped = vi.fn();
    b.putBatch(at('20261109', '07:04'), [record('T1@20261109', at('20261109', '07:04'), [0, '1'])], 'ctx');
    const held = new ArrivalBackfill(full.storage, full.confidence, b.reader, ds, 'ctx', lease, undefined, stopped);
    full.db.prepare('INSERT INTO dale_archive_days(day,class_a,class_b) VALUES(?,?,?)').run(today, 0, BACKFILL_B_LIMIT - BACKFILL_STEP_OBJECTS);
    await held.step(LATER, full.spare);
    await held.step(LATER + 1, full.spare);
    expect(b.counts().lists).toBe(0);
    expect(stopped).toHaveBeenCalledWith('r2-budget', expect.any(Number));
    expect(BACKFILL_B_LIMIT).toBe(6_750_000);
  });
  it('a finished or expired lease never restarts; a lease beyond 48 hours or malformed never starts', async () => {
    const h = harness(), a = archive();
    a.putBatch(at('20261109', '07:04'), [record('T1@20261109', at('20261109', '07:04'), [0, '1'])], 'ctx');
    expect(parseBackfillLease('apply:123')).toBeUndefined();
    expect(parseBackfillLease('delete:1763000000000')).toBeUndefined();
    const far = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `apply:${LATER + 49 * 3600_000}`);
    await far.step(LATER, h.spare);
    expect(far.status()).toEqual({ configured: true, state: 'not-started' });
    const short = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `apply:${LATER + 90_000}`);
    await short.step(LATER, h.spare);
    await short.step(LATER + 120_000, h.spare);
    expect(short.status()).toMatchObject({ state: 'expired' });
    const steps = (short.status() as { steps?: number }).steps;
    await short.step(LATER + 180_000, h.spare);
    expect(short.status()).toMatchObject({ state: 'expired', steps });
    expect(a.counts().lists).toBe(1);
  });
  it('loads a new archived schedule only first in a step and resumes the rest next step without losing a batch', async () => {
    const h = harness(), a = archive();
    ['a', 'b', 'c'].forEach((v, i) => a.putBatch(at('20261109', `07:0${i + 1}`), [], a.putSchedule(`old-${v}`), `old-${v}`));
    a.putBatch(at('20261109', '07:09'), [], a.putSchedule('old-missing').replace(/[a-f0-9]{64}$/, '0'.repeat(64)), 'old-missing');
    const backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `dry-run:${LATER + 3600_000}`);
    await backfill.step(LATER, h.spare); // 2026-11-08 has no batches
    await backfill.step(LATER + 1000, h.spare);
    expect(backfill.status()).toMatchObject({ day: '2026-11-09', contextsRead: 1, batchesReplayed: 1 });
    await runToEnd(backfill, h.spare, LATER + 60_000);
    expect(backfill.status()).toMatchObject({ state: 'done', contextsRead: 4, objectsRead: 4, batchesReplayed: 3, contextUnavailable: 1 });
    // Four batches, four schedules, and three batches read ahead that a stop at a new schedule left for the next step.
    expect(a.counts().gets).toBe(11);
  });
  it('reads four batches at once and replays them in order, whichever answers first', async () => {
    const run = async (slow: boolean) => {
      const h = harness(), a = archive();
      const times = Array.from({ length: 12 }, (_, i) => at('20261109', '06:58') + i * 60_000);
      const keys = times.map(time => a.putBatch(time, [record('T1@20261109', time, time < at('20261109', '07:04') ? undefined : [0, '1'])], 'ctx', ds.meta.feedVersion));
      let open = 0, most = 0;
      if (slow) a.hooks.onGet = async key => {
        most = Math.max(most, ++open);
        await new Promise(resolve => setTimeout(resolve, 14 - keys.indexOf(key)));
        open--;
      };
      await runToEnd(new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `apply:${LATER + 24 * 3600_000}`), h.spare);
      return { most, gets: a.counts().gets, rows: h.db.prepare('SELECT * FROM dale_arrival_rows').all() };
    };
    const together = await run(true), plain = await run(false);
    expect(together.most).toBe(4);
    expect(together.gets).toBe(12);
    expect(together.rows).toEqual(plain.rows);
    expect(together.rows.length).toBeGreaterThan(0);
  });
  it('records a failed derivation and advances to the next verified batch', async () => {
    const h = harness(), a = archive(), day = '20261109';
    a.putBatch(at(day, '07:01'), [], 'ctx');
    a.putBatch(at(day, '07:02'), [], 'ctx');
    const backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `dry-run:${LATER + 3600_000}`);
    const derive = vi.spyOn(arrivalDomain, 'deriveArrivals').mockImplementationOnce(() => { throw new Error('synthetic reducer failure'); });
    try { await runToEnd(backfill, h.spare); } finally { derive.mockRestore(); }
    expect(backfill.status()).toMatchObject({ state: 'done', objectsRead: 2, unreadable: 1, batchesReplayed: 1 });
  });
  it('a transient schedule read failure keeps the cursor, backs off, and the lease still finishes with every arrival', async () => {
    const h = harness(), a = archive();
    const old = a.putSchedule('older-version');
    for (const date of BACKFILL_DATES) {
      a.putBatch(at(date, '06:58'), [record(`T1@${date}`, at(date, '06:58'))], old, 'older-version');
      a.putBatch(at(date, '07:04'), [record(`T1@${date}`, at(date, '07:04'), [0, '1'])], old, 'older-version');
    }
    let failures = 1;
    a.hooks.onGet = (k) => k.startsWith('v1/schedules/') && failures-- > 0 ? Promise.reject(new Error('synthetic R2 outage')) : undefined;
    const backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `apply:${LATER + 24 * 3600_000}`);
    await backfill.step(LATER, h.spare); // 2026-11-08 has no batches
    await backfill.step(LATER + 1000, h.spare);
    expect(backfill.status()).toMatchObject({ day: '2026-11-09', retryableFailures: 1, retries: 1, batchesReplayed: 0, contextUnavailable: 0, retryAt: LATER + 61_000 });
    const listed = a.counts().lists;
    await backfill.step(LATER + 30_000, h.spare); // still backing off: no R2 call
    expect(a.counts().lists).toBe(listed);
    await runToEnd(backfill, h.spare, LATER + 61_000);
    expect(backfill.status()).toMatchObject({ state: 'done', newArrivals: 5, retries: 0, contextUnavailable: 0, retryableFailures: 1 });
    expect(h.confidence.answer(key)).toMatchObject({ state: 'ready', samples: 5 });
  });
  it('one step-wide deadline covers listing, batch reads and the schedule load', async () => {
    const h = harness(), a = archive();
    const old = a.putSchedule('older-version');
    a.putBatch(at('20261109', '07:04'), [record('T1@20261109', at('20261109', '07:04'), [0, '1'])], old, 'older-version');
    let clock = 0, hang = true;
    a.hooks.onList = () => { clock += 4_990; }; // a slow listing uses almost the whole step
    a.hooks.onGet = (k) => k.startsWith('v1/schedules/') && hang ? new Promise<never>(() => {}) : undefined;
    const backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `dry-run:${LATER + 24 * 3600_000}`, () => clock);
    await backfill.step(LATER, h.spare); // 2026-11-08
    const started = Date.now();
    await backfill.step(LATER + 1000, h.spare);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(backfill.status()).toMatchObject({ day: '2026-11-09', retryableFailures: 1, batchesReplayed: 0, contextsRead: 1 });
    a.hooks.onList = undefined; hang = false;
    await runToEnd(backfill, h.spare, LATER + 61_000);
    expect(backfill.status()).toMatchObject({ state: 'done', batchesReplayed: 1, newArrivals: 1 });
  });
  it('running out of step time after some batches ends the step normally: no back-off, the next step resumes (Neon DEEP Nov 26, C1-1)', async () => {
    const h = harness(), a = archive();
    const old = a.putSchedule('older-version');
    ['07:01', '07:02', '07:03'].forEach((t) => a.putBatch(at('20261109', t), [record('T1@20261109', at('20261109', t), [0, '1'])], old, 'older-version'));
    let clock = 0, batchReads = 0;
    // The second batch arrives after the first is counted, with the step's time used up.
    a.hooks.onGet = (k) => k.includes('/batches/') && ++batchReads === 2
      ? new Promise<void>(resolve => setTimeout(() => { clock += 5_000; resolve(); }, 30)) : undefined;
    const backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `dry-run:${LATER + 24 * 3600_000}`, () => clock);
    await backfill.step(LATER, h.spare); // 2026-11-08
    await backfill.step(LATER + 1000, h.spare);
    expect(backfill.status()).toMatchObject({ day: '2026-11-09', batchesReplayed: 1, retries: 0, retryableFailures: 0 });
    expect('retryAt' in backfill.status()).toBe(false);
    await backfill.step(LATER + 2000, h.spare); // resumes right away, at the batch that ran out of time
    expect(backfill.status()).toMatchObject({ batchesReplayed: 3, retries: 0 });
    await runToEnd(backfill, h.spare, LATER + 3000);
    expect(backfill.status()).toMatchObject({ state: 'done', batchesReplayed: 3, retryableFailures: 0 });
  });
  it('an R2 error after some batches still backs off: only running out of step time ends a step normally (Neon Nov26 h)', async () => {
    const h = harness(), a = archive();
    const old = a.putSchedule('older-version');
    ['07:01', '07:02', '07:03'].forEach((t) => a.putBatch(at('20261109', t), [record('T1@20261109', at('20261109', t), [0, '1'])], old, 'older-version'));
    let batchReads = 0;
    a.hooks.onGet = (k) => k.includes('/batches/') && ++batchReads === 2 ? Promise.reject(new Error('backfill-timeout')) : undefined; // an R2 error, even one worded like a timeout
    const backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `dry-run:${LATER + 24 * 3600_000}`);
    await backfill.step(LATER, h.spare); // 2026-11-08
    await backfill.step(LATER + 1000, h.spare);
    expect(backfill.status()).toMatchObject({ day: '2026-11-09', batchesReplayed: 1, retries: 1, retryableFailures: 1, retryAt: LATER + 61_000 });
    await runToEnd(backfill, h.spare, LATER + 61_000);
    expect(backfill.status()).toMatchObject({ state: 'done', batchesReplayed: 3 });
  });
  it('reserves at least every row it writes, in the live fold and in both backfill modes', async () => {
    const h = harness(), a = archive();
    for (const date of BACKFILL_DATES) {
      a.putBatch(at(date, '06:58'), [record(`T1@${date}`, at(date, '06:58'))], 'ctx');
      a.putBatch(at(date, '07:04'), [record(`T1@${date}`, at(date, '07:04'), [0, '1'])], 'ctx');
    }
    h.journal.reserveSpareWrites(1, LATER); // roll the budget day so the deltas below are same-day
    const reserved = () => h.journal.status(LATER).reservedWrites;
    const written = () => Number(h.db.prepare('SELECT total_changes() AS n').get()!.n);
    const measure = async (work: () => Promise<unknown> | unknown) => {
      const r = reserved(), w = written(); await work(); return { reserved: reserved() - r, written: written() - w };
    };
    for (const [n, mode] of ['dry-run', 'apply', 'apply'].entries()) {
      const backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `${mode}:${LATER + 24 * 3600_000 + n}`);
      // Every single step, not only the total.
      for (let i = 0; i < 60 && !['done', 'expired'].includes(String(backfill.status().state)); i++) {
        const step = await measure(() => backfill.step(LATER + i * 60_000, h.spare));
        expect(step.written, `${mode} step ${i}`).toBeLessThanOrEqual(step.reserved);
        expect(step.written, `${mode} step ${i}`).toBeGreaterThan(0);
      }
      expect(backfill.status().state).toBe('done');
    }
    for (const date of WEEKDAYS) morning(h.db, date);
    const live = await measure(() => h.confidence.fold(LATER + 3600_000, h.spare));
    expect(live.written).toBeGreaterThan(0);
    expect(live.written).toBeLessThanOrEqual(live.reserved);
    const refused = await measure(() => h.confidence.fold(LATER + 2 * 3600_000, (u, n, k) => u <= 2 && h.spare(u, n, k)));
    expect(refused.written).toBeLessThanOrEqual(refused.reserved);
  });
  it('waits instead of reading when spare writes are not available', async () => {
    const h = harness(), a = archive();
    a.putBatch(at('20261109', '07:04'), [record('T1@20261109', at('20261109', '07:04'), [0, '1'])], 'ctx');
    const backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `apply:${LATER + 3600_000}`);
    await backfill.step(LATER, () => false);
    expect(a.counts()).toEqual({ lists: 0, gets: 0 });
    expect(backfill.status()).toEqual({ configured: true, state: 'not-started' });
  });
});

// GPS stop passes (docs/plans/2026-12-03-gps-arrivals.md): NJ Transit never sends STOPPED_AT, so the only
// arrivals are worked out from the coordinates each batch keeps. Fixture stops: 2 at 40.87,-74.04; Port Authority (3) at 40.757,-73.991.
describe('GPS stop passes reach the counts through the real batch path', () => {
  const gpsRecord = (trip: string, observedAt: number, lat: number, lon: number) => ({ source: 'synthetic', route: '165', direction: 0,
    observation: { tripInstanceId: trip, vehicleId: 'SECRET-BUS-4417', observedAt, lat, lon } });
  const terminalKey: ConfidenceKey = { route: '165', direction: 0, stopId: '3', schedMinute: 460, dayType: 'weekday' };
  // Saved carries are keyed by trip and a stop-sequence fingerprint; the tests look them up by trip.
  const savedGps = (db: DatabaseSync, id: number): Record<string, unknown> => Object.fromEntries(Object.entries(
    JSON.parse(String(db.prepare('SELECT body FROM dale_arrival_meta WHERE id=?').get(id)!.body)).gps ?? {}).map(([k, v]) => [k.split('\u0000')[0]!, v]));
  const GPS_PRIVATE = /SECRET|40\.87|74\.04|40\.75|73\.99|vehicle|"lat"|"lon"/;
  it('the live fold counts a bus seen at Port Authority, with no stop call at all, and stores no coordinates', () => {
    const h = harness();
    insert(h.db, at('20261102', '06:00'), [gpsRecord('T0@20261102', at('20261102', '06:00'), 40.87, -74.04)]);
    for (const date of WEEKDAYS) {
      insert(h.db, at(date, '07:20'), [gpsRecord(`T1@${date}`, at(date, '07:20'), 40.87, -74.04)]);
      insert(h.db, at(date, '07:43'), [gpsRecord(`T1@${date}`, at(date, '07:43'), 40.7571, -73.9911)]);
    }
    h.confidence.fold(NOW, h.spare);
    const answer = h.confidence.answer(terminalKey);
    expect(answer).toMatchObject({ state: 'ready', samples: 6, measurement: 'stop-sample-or-gps-estimate' });
    if (answer.state === 'ready') expect(answer.oneMinute.find((b) => b.fromMinute === 3)?.count).toBe(6);
    const stored = JSON.stringify(h.db.prepare('SELECT * FROM dale_arrival_rows').all()) + JSON.stringify(h.db.prepare('SELECT * FROM dale_arrival_meta').all());
    expect(stored).not.toMatch(GPS_PRIVATE);
    expect(JSON.stringify(h.confidence.status())).not.toMatch(GPS_PRIVATE);
    // The next fold continues from a saved position, never coordinates: [time, position along the trip, stop reached].
    const carry = savedGps(h.db, 1)['T1@20261109'];
    expect(carry).toEqual([at('20261109', '07:43'), expect.any(Number), 2]);
  });
  it('the archive backfill replays the same batches into the same GPS arrivals', async () => {
    const h = harness(), a = archive();
    for (const date of BACKFILL_DATES) {
      a.putBatch(at(date, '07:20'), [gpsRecord(`T1@${date}`, at(date, '07:20'), 40.87, -74.04)], 'ctx');
      a.putBatch(at(date, '07:43'), [gpsRecord(`T1@${date}`, at(date, '07:43'), 40.7571, -73.9911)], 'ctx');
    }
    const apply = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', `apply:${LATER + 24 * 3600_000}`);
    await runToEnd(apply, h.spare);
    expect(apply.status()).toMatchObject({ state: 'done', newArrivals: 5 });
    expect(JSON.stringify(apply.status())).not.toMatch(GPS_PRIVATE);
    expect(h.confidence.answer(terminalKey)).toMatchObject({ state: 'ready', samples: 5 });
    expect(savedGps(h.db, 2)['T1@20261113']).toEqual([at('20261113', '07:43'), expect.any(Number), 2]);
  });
  const standIn = (trip: string, observedAt: number, lat: number, lon: number) => ({ tripInstanceId: trip, vehicleId: 'SECRET-BUS-4417', observedAt, lat, lon, via: 'busdv2' });
  it('goes on with a bus the main feed dropped, from its second-feed positions, live and in the replay', async () => {
    const live = harness(), a = archive(), replay = harness(), alone = harness();
    insert(live.db, at('20261102', '06:00'), [gpsRecord('T0@20261102', at('20261102', '06:00'), 40.87, -74.04)]);
    insert(alone.db, at('20261102', '06:00'), [gpsRecord('T0@20261102', at('20261102', '06:00'), 40.87, -74.04)]);
    for (const date of BACKFILL_DATES) {
      const start = [gpsRecord(`T1@${date}`, at(date, '07:20'), 40.87, -74.04)], end = [standIn(`T1@${date}`, at(date, '07:43'), 40.7571, -73.9911)];
      for (const h of [live, alone]) insert(h.db, at(date, '07:20'), start);
      insert(live.db, at(date, '07:43'), [], 'ctx', end);
      insert(alone.db, at(date, '07:43'), []);
      a.putBatch(at(date, '07:20'), start, 'ctx');
      a.putBatch(at(date, '07:43'), [], 'ctx', undefined, end);
    }
    live.confidence.fold(LATER, live.spare); alone.confidence.fold(LATER, alone.spare);
    expect(alone.confidence.answer(terminalKey).state).not.toBe('ready');
    const answer = live.confidence.answer(terminalKey);
    expect(answer).toMatchObject({ state: 'ready', samples: 5 });
    const apply = new ArrivalBackfill(replay.storage, replay.confidence, a.reader, ds, 'ctx', `apply:${LATER + 24 * 3600_000}`);
    await runToEnd(apply, replay.spare);
    expect(replay.confidence.answer(terminalKey)).toEqual(answer);
    // The same position of the same bus gives the same arrival whichever feed named it.
    const main = harness();
    insert(main.db, at('20261102', '06:00'), [gpsRecord('T0@20261102', at('20261102', '06:00'), 40.87, -74.04)]);
    for (const date of BACKFILL_DATES) {
      insert(main.db, at(date, '07:20'), [gpsRecord(`T1@${date}`, at(date, '07:20'), 40.87, -74.04)]);
      insert(main.db, at(date, '07:43'), [gpsRecord(`T1@${date}`, at(date, '07:43'), 40.7571, -73.9911)]);
    }
    main.confidence.fold(LATER, main.spare);
    expect(main.confidence.answer(terminalKey)).toEqual(answer);
    expect(JSON.stringify(live.db.prepare('SELECT * FROM dale_arrival_meta').all())).not.toMatch(GPS_PRIVATE);
  });
  it('reads second-feed positions only from their own field, and skips malformed rows', () => {
    const good = standIn('T1@20261102', at('20261102', '07:43'), 40.7571, -73.9911), main = record('T1@20261102', at('20261102', '07:20'));
    const batch = { records: [main], standIns: [good, null, 7, { ...good, via: undefined }, { ...good, lat: 0, lon: 0 }, { ...good, lat: 95 },
      { ...good, observedAt: 1.5 }, { ...good, tripInstanceId: 5 }, { ...good, vehicleId: '' }, { ...good, vehicleId: undefined }] };
    // The estimate scorer reads the main feed's records alone.
    expect(batchSamples(batch)).toHaveLength(1);
    const [, second, ...rest] = arrivalSamples(batch);
    expect(rest).toEqual([]);
    expect(second).toEqual({ tripInstanceId: good.tripInstanceId, vehicleId: expect.any(String), observedAt: good.observedAt, lat: good.lat, lon: good.lon });
    expect(JSON.stringify(second)).not.toContain('SECRET');
    for (const standIns of [undefined, null, 'x', {}]) expect(arrivalSamples({ records: [], standIns })).toEqual([]);
  });
  it('gives the same arrivals live and in the replay when a position arrives out of order (Neon #661)', async () => {
    const live = harness(), a = archive(), replay = harness(), main = harness();
    for (const h of [live, main]) insert(h.db, at('20261102', '06:00'), [gpsRecord('T0@20261102', at('20261102', '06:00'), 40.87, -74.04)]);
    for (const date of BACKFILL_DATES) {
      const end = [gpsRecord(`T1@${date}`, at(date, '07:43'), 40.7571, -73.9911)], older = [standIn(`T1@${date}`, at(date, '07:41'), 40.7571, -73.9911)];
      for (const h of [live, main]) insert(h.db, at(date, '07:43'), end);
      insert(live.db, at(date, '07:44'), [], 'ctx', older);
      a.putBatch(at(date, '07:43'), end, 'ctx'); a.putBatch(at(date, '07:44'), [], 'ctx', undefined, older);
    }
    for (const h of [live, main]) h.confidence.fold(LATER, h.spare);
    await runToEnd(new ArrivalBackfill(replay.storage, replay.confidence, a.reader, ds, 'ctx', `apply:${LATER + 24 * 3600_000}`), replay.spare);
    expect(main.confidence.answer(terminalKey)).toMatchObject({ state: 'ready', samples: 5 });
    expect(live.confidence.answer(terminalKey)).toEqual(main.confidence.answer(terminalKey));
    expect(replay.confidence.answer(terminalKey)).toEqual(main.confidence.answer(terminalKey));
  });
  it('keeps a later main-feed arrival after a stand-in that was off the route (Codex #662)', async () => {
    const live = harness(), a = archive(), replay = harness();
    insert(live.db, at('20261102', '06:00'), [gpsRecord('T0@20261102', at('20261102', '06:00'), 40.87, -74.04)]);
    for (const date of BACKFILL_DATES) {
      const start = [gpsRecord(`T1@${date}`, at(date, '07:20'), 40.87, -74.04)], off = [standIn(`T1@${date}`, at(date, '07:43'), 41.2, -74.9)];
      const end = [gpsRecord(`T1@${date}`, at(date, '07:42'), 40.7571, -73.9911)];
      insert(live.db, at(date, '07:20'), start); insert(live.db, at(date, '07:43'), [], 'ctx', off); insert(live.db, at(date, '07:44'), end);
      a.putBatch(at(date, '07:20'), start, 'ctx'); a.putBatch(at(date, '07:43'), [], 'ctx', undefined, off); a.putBatch(at(date, '07:44'), end, 'ctx');
    }
    live.confidence.fold(LATER, live.spare);
    await runToEnd(new ArrivalBackfill(replay.storage, replay.confidence, a.reader, ds, 'ctx', `apply:${LATER + 24 * 3600_000}`), replay.spare);
    expect(live.confidence.answer(terminalKey)).toMatchObject({ state: 'ready', samples: 5 });
    expect(replay.confidence.answer(terminalKey)).toEqual(live.confidence.answer(terminalKey));
  });
});
