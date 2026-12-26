import { gzipSync } from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { cellFromDays, daysRowId, lineSchedule, linesOn, readSlot, scheduledDays, type DaysRow } from '../../src/domain/arrivalDays';
import { arrivalEvents, summarize, type ArrivalEvent, type ConfidenceCell, type ConfidenceKey, type ServiceDayType } from '../../src/domain/arrivalConfidence';
import { serviceTimeToInstant } from '../../src/domain/time';
import type { Dataset } from '../../src/domain/types';
import { ArrivalBackfill } from '../../worker/arrival-backfill';
import { ArrivalConfidence, FOLD_MS, MAX_CONFIDENCE_BYTES } from '../../worker/arrival-confidence';
import { MAX_ROW_BYTES } from '../../worker/arrival-days';
import { archive, at, harness, insert, record } from '../helpers/arrivalHistory';
import { liveDataset as ds, NOW } from '../helpers/liveBus';

// Synthetic only.
const NY = 'America/New_York', SLOT = '420|1';
const key: ConfidenceKey = { route: '165', direction: 0, stopId: '1', schedMinute: 420, dayType: 'weekday' };
const yes = () => true;
const PRIVATE = /SECRET|40\.91|74\.05|T[1-4]@|vehicle|"lat"|"lon"|tripInstance/;
const event = (serviceDate: string, delaySeconds: number, more: Partial<ArrivalEvent> = {}): ArrivalEvent => ({ key, serviceDate, delaySeconds, serviceId: 'WK', schedSecond: 0,
  how: 'stop-call', arrivedAt: serviceTimeToInstant(serviceDate, 25_200 + delaySeconds, NY), ...more });
const dayRow = (db: DatabaseSync, date: string, k: ConfidenceKey = key): DaysRow | undefined => {
  const id = daysRowId(k, date), found = db.prepare('SELECT body FROM dale_arrival_days WHERE route=? AND direction=? AND hour=? AND month=?').get(id.route, id.direction, id.hour, id.month);
  return found && JSON.parse(String(found.body)) as DaysRow;
};
const slotOf = (db: DatabaseSync, date: string, k: ConfidenceKey = key) => {
  const row = dayRow(db, date, k), slot = `${k.schedMinute}|${k.stopId}`;
  return row && readSlot(date.slice(0, 6), row.svc, row.slots[slot]);
};
const dates = (db: DatabaseSync) => Object.fromEntries((db.prepare('SELECT date,done,body FROM dale_arrival_dates ORDER BY date').all()).map(r => [String(r.date), { done: r.done, ...JSON.parse(String(r.body)) }]));
const dump = (db: DatabaseSync) => JSON.stringify([db.prepare('SELECT * FROM dale_arrival_days ORDER BY route,direction,hour,month').all(), db.prepare('SELECT * FROM dale_arrival_dates ORDER BY date').all()]);
const oldCell = (db: DatabaseSync, k: ConfidenceKey = key) => {
  const found = db.prepare('SELECT body FROM dale_arrival_rows WHERE route=? AND direction=? AND day_type=? AND hour=?').get(k.route, k.direction, k.dayType, Math.floor(k.schedMinute / 60));
  return found && (JSON.parse(String(found.body)) as { cells: Record<string, ConfidenceCell> }).cells[SLOT];
};
const refusalOf = (c: ArrivalConfidence) => (c as unknown as { refusal: string }).refusal;
const noteAll = (c: ArrivalConfidence, date: string, data: Dataset = ds, context = 'ctx') => {
  for (let i = 0; i < 20; i++) { const r = c.noteDate(data, context, date, NOW, yes); if (r !== 'more') return r; }
  throw new Error('noting did not finish');
};
/** A schedule large enough to be noted in several parts: `count` weekday trips on each line. */
function bigSchedule(lines: string[], count: number): Dataset {
  const big = structuredClone(ds);
  big.routes = lines.map((shortName, i) => ({ ...ds.routes[0]!, id: `R${i}`, shortName }));
  big.patterns = lines.map((_, i) => ({ ...ds.patterns[0]!, id: `Q${i}`, routeId: `R${i}` }));
  big.trips = lines.flatMap((_, i) => Array.from({ length: count }, (_x, n) => ({ id: `B${i}-${n}`, patternId: `Q${i}`, serviceId: 'WK', times: [n * 25, n * 25 + 600, n * 25 + 1200], arrivals: [n * 25, n * 25 + 600, n * 25 + 1200] })));
  return big;
}

describe('arrival history by day in the Worker: arrivals', () => {
  it('a live fold writes both histories, and the days answer exactly as the old counts do', () => {
    const h = harness(), late = ['07:01', '07:03', '07:03', '07:09', '07:22', '07:05'];
    insert(h.db, at('20261101', '06:00'), []); // the first minutes only show where buses already were
    ['20261102', '20261103', '20261104', '20261105', '20261106', '20261109'].forEach((date, i) => {
      insert(h.db, at(date, '06:58'), [record(`T1@${date}`, at(date, '06:58'))]);
      insert(h.db, at(date, late[i]!), [record(`T1@${date}`, at(date, late[i]!), [0, '1'])]);
    });
    h.confidence.fold(NOW, h.spare);
    const month = slotOf(h.db, '20261104')!, typeOf = (): ServiceDayType => 'weekday';
    expect(month.arrivals.map(a => a.day)).toEqual([2, 3, 4, 5, 6, 9]);
    const answerOf = (cell: ReturnType<typeof cellFromDays>) => summarize(cell as ConfidenceCell, key, 'synthetic');
    const answer = answerOf(cellFromDays([month], key, typeOf, NY));
    expect(answer).toEqual(answerOf(oldCell(h.db)));
    expect(answer).toMatchObject({ samples: 6 });
    // The check can fail: one arrival a minute off gives another answer.
    const moved = { ...month, arrivals: month.arrivals.map((a, i) => i === 3 ? { ...a, delaySeconds: a.delaySeconds + 60 } : a) };
    expect(answerOf(cellFromDays([moved], key, typeOf, NY))).not.toEqual(answer);
    expect(h.confidence.status()).toMatchObject({ arrivals: 6, days: { arrivals: 6, rows: 1, slots: 1, refusedRowLimit: 0, unreadableRows: 0 } });
    expect(dump(h.db)).not.toMatch(PRIVATE);
    expect(JSON.stringify(h.confidence.status())).not.toMatch(PRIVATE);
  });

  it('the same arrivals again add nothing, and a better measurement replaces the day without counting twice', () => {
    const h = harness();
    const guess = event('20261104', 240, { how: 'between-fixes', windowSeconds: 90 });
    expect(h.confidence.apply([guess], NOW, yes)).toMatchObject({ dayArrivals: 1 });
    const once = dump(h.db);
    expect(h.confidence.countNew([guess])).toMatchObject({ dayArrivals: 0 });
    expect(h.confidence.apply([guess], NOW, yes)).toMatchObject({ dayArrivals: 0 });
    expect(dump(h.db)).toBe(once);
    expect(h.confidence.apply([event('20261104', 180)], NOW, yes)).toMatchObject({ dayArrivals: 0 });
    expect(slotOf(h.db, '20261104')!.arrivals).toEqual([{ day: 4, method: 's', second: 0, delaySeconds: 180 }]);
    expect(h.confidence.status()).toMatchObject({ days: { arrivals: 1 } });
  });

  it('a crash inside the write leaves neither history changed', () => {
    const h = harness(), before = dump(h.db);
    expect(() => h.confidence.apply([event('20261104', 180)], NOW, yes, { commit: () => { throw new Error('synthetic crash'); } })).toThrow('synthetic crash');
    expect(dump(h.db)).toBe(before);
    expect(oldCell(h.db)).toBeUndefined();
    expect(h.confidence.status()).toMatchObject({ arrivals: 0, days: { arrivals: 0, bytes: 0 } });
    expect(h.confidence.apply([event('20261104', 180)], NOW, yes)).toMatchObject({ arrivals: 1, dayArrivals: 1 });
  });

  it('counts its bytes with the old history and stops both at the shared cap', () => {
    const h = harness();
    h.confidence.apply([event('20261104', 180)], NOW, yes);
    const stored = (t: string) => Number(h.db.prepare(`SELECT SUM(LENGTH(CAST(body AS BLOB))) AS n FROM ${t}`).get()!.n);
    const status = h.confidence.status() as { bytes: number; days: { bytes: number } };
    expect(status.days.bytes).toBe(stored('dale_arrival_days'));
    expect(status.bytes).toBe(stored('dale_arrival_rows') + stored('dale_arrival_days'));
    const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_arrival_meta').get()!.body));
    meta.days.bytes = MAX_CONFIDENCE_BYTES - meta.bytes - 5;
    h.db.prepare('UPDATE dale_arrival_meta SET body=?').run(JSON.stringify(meta));
    const before = dump(h.db);
    expect(h.confidence.apply([event('20261105', 60)], NOW, yes)).toBeUndefined();
    expect(refusalOf(h.confidence)).toBe('storage-limit');
    expect(dump(h.db)).toBe(before);
    expect(summarize(oldCell(h.db), key, 'synthetic')).toMatchObject({ samples: 1 });
  });

  it('a full row and an unreadable row are left as they are, and hold up nothing else', () => {
    const h = harness(), other = { ...key, schedMinute: 1440 }, third = { ...key, schedMinute: 460, stopId: '3', route: '165T' };
    const put = (k: ConfidenceKey, text: string) => { const id = daysRowId(k, '20261104'); h.db.prepare('INSERT INTO dale_arrival_days VALUES(?,?,?,?,?)').run(id.route, id.direction, id.hour, id.month, text); };
    const full = JSON.stringify({ v: 1, svc: ['WK'], slots: { ['x'.repeat(MAX_ROW_BYTES - 40)]: [''] } });
    put(key, full); put(other, '{"v":1,"svc":');
    const result = h.confidence.apply([event('20261104', 180), event('20261104', 60, { key: other }), event('20261104', 0, { key: third })], NOW, yes);
    expect(result).toMatchObject({ arrivals: 3, dayArrivals: 1 });
    expect(h.confidence.status()).toMatchObject({ days: { arrivals: 1, refusedRowLimit: 1, unreadableRows: 1 } });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM dale_arrival_days WHERE body IN (?,?)').get(full, '{"v":1,"svc":')!.n).toBe(2);
    expect(slotOf(h.db, '20261104', third)!.arrivals).toHaveLength(1);
  });

  it('never writes more rows than it reserved', () => {
    const h = harness(), asked: number[] = [];
    const rows = () => Number(h.db.prepare('SELECT total_changes() AS n').get()!.n);
    const reserve = (units: number) => { asked.push(units); return true; };
    const events = [event('20261104', 180), event('20261130', 60), event('20261201', 60), event('20261104', 0, { key: { ...key, schedMinute: 1440 } })];
    let before = rows();
    h.confidence.apply(events, NOW, reserve);
    expect(asked.at(-1)! - (rows() - before)).toBeGreaterThanOrEqual(1); // the reservation itself is a row too
    before = rows();
    h.confidence.noteDate(ds, 'ctx', '20261104', NOW, reserve);
    expect(asked.at(-1)! - (rows() - before)).toBeGreaterThanOrEqual(1);
  });
});

describe('arrival history by day in the Worker: scheduled stop times', () => {
  it('notes the slots the arrival rules would fill, no others, with each service and day type', () => {
    for (const date of ['20261104', '20261126']) {
      const noted = linesOn(ds, date).flatMap(line => lineSchedule(ds, date, line).rows.flatMap(r => r.slots.map(([slot, service]) => `${line.line} ${r.direction} ${slot} ${service}`)));
      const measured = ds.trips.flatMap(trip => ds.patterns.find(p => p.id === trip.patternId)!.stopIds.flatMap((stopId, stopIndex) =>
        arrivalEvents(ds, [{ tripInstanceId: `${trip.id}@${date}`, stopIndex, stopId, observedAt: serviceTimeToInstant(date, trip.times[stopIndex]!, NY), how: 'stop-call' }]).events))
        .map(e => `${e.key.route} ${e.key.direction} ${e.key.schedMinute}|${e.key.stopId} ${e.serviceId}`);
      expect(measured.length).toBeGreaterThan(1);
      expect(noted.sort()).toEqual(measured.sort());
    }
    expect(linesOn(ds, '20261107')).toEqual([]); // a Saturday with no trips
  });

  it('a stop time with no arrival is known as scheduled, so a missed day is not a day off', () => {
    const h = harness();
    expect(noteAll(h.confidence, '20261104')).toBe('saved');
    expect(noteAll(h.confidence, '20261105')).toBe('saved');
    h.confidence.apply([event('20261104', 180)], NOW, yes);
    const month = slotOf(h.db, '20261104')!;
    expect(month.arrivals.map(a => a.day)).toEqual([4]);
    expect(scheduledDays([month], 'weekday', () => 'weekday', { since: '20261104', to: '20261105', missing: [] })).toEqual({ measured: 1, scheduled: 2, from: '20261104', to: '20261105' });
    expect(h.confidence.status()).toMatchObject({ days: { scheduledDates: 2, firstScheduledDate: '20261104', lastScheduledDate: '20261105', arrivals: 1 } });
    expect(dates(h.db)['20261104']).toMatchObject({ done: 1, types: { WK: 'weekday' } });
    // The last stop time that day is 1:00 AM the next morning; it can still be measured three hours later.
    expect(dates(h.db)['20261104'].lastAt).toBe(at('20261105', '01:00') + 3 * 3600_000);
    expect(noteAll(h.confidence, '20261104')).toBe('done');
    expect(noteAll(h.confidence, '20261107')).toBe('not-covered');
    expect(dates(h.db)['20261107']).toBeUndefined();
  });

  it('a holiday keeps the day type of its own schedule', () => {
    const h = harness();
    h.confidence.apply([event('20261126', 60, { serviceId: 'HOL', key: { ...key, dayType: 'weekday' } })], NOW, yes);
    noteAll(h.confidence, '20261126');
    expect(dates(h.db)['20261126'].types).toEqual({ HOL: lineSchedule(ds, '20261126', linesOn(ds, '20261126')[0]!).types.HOL });
  });

  it('a long date is noted in parts, and a restart between parts carries on to the same result', () => {
    const big = bigSchedule(['163', '164', '165'], 3000), whole = harness(), cut = harness();
    expect(whole.confidence.noteDate(big, 'ctx', '20261104', NOW, yes)).toBe('more');
    expect(noteAll(whole.confidence, '20261104', big)).toBe('saved');
    expect(cut.confidence.noteDate(big, 'ctx', '20261104', NOW, yes)).toBe('more');
    expect(cut.confidence.status()).toMatchObject({ days: { scheduledDates: 0 } });
    expect(noteAll(new ArrivalConfidence(cut.storage, big, 'ctx'), '20261104', big)).toBe('saved');
    expect(dump(cut.db)).toBe(dump(whole.db));
    expect(new Set((cut.db.prepare('SELECT route FROM dale_arrival_days').all()).map(r => r.route))).toEqual(new Set(['163', '164', '165']));
  });

  it('a new schedule in the middle starts the date over, and keeps what was noted once', () => {
    const big = bigSchedule(['163', '164', '165'], 3000), h = harness();
    h.confidence.noteDate(big, 'old', '20261104', NOW, yes);
    expect(noteAll(h.confidence, '20261104', ds, 'new')).toBe('saved');
    expect(dates(h.db)['20261104']).toMatchObject({ done: 1, context: 'new' });
    expect([...slotOf(h.db, '20261104')!.services]).toEqual([[4, 'WK']]);
    expect(dayRow(h.db, '20261104', { ...key, route: '163', schedMinute: 0 })).toBeDefined();
  });

  it('a refused write budget or a full history notes nothing, and the next try does it', () => {
    const h = harness(), before = dump(h.db);
    expect(h.confidence.noteDate(ds, 'ctx', '20261104', NOW, () => false)).toBe('refused');
    expect(refusalOf(h.confidence)).toBe('write-budget');
    expect(dump(h.db)).toBe(before);
    h.confidence.apply([event('20261103', 0)], NOW, yes);
    const meta = String(h.db.prepare('SELECT body FROM dale_arrival_meta').get()!.body), full = JSON.parse(meta);
    full.days.bytes = MAX_CONFIDENCE_BYTES;
    h.db.prepare('UPDATE dale_arrival_meta SET body=?').run(JSON.stringify(full));
    expect(h.confidence.noteDate(ds, 'ctx', '20261104', NOW, yes)).toBe('refused');
    expect(refusalOf(h.confidence)).toBe('storage-limit');
    h.db.prepare('UPDATE dale_arrival_meta SET body=?').run(meta);
    expect(noteAll(h.confidence, '20261104')).toBe('saved');
  });

  it('each morning notes yesterday if it is missing, then today, and then waits', () => {
    const h = harness(), reserve = vi.fn(yes);
    for (let i = 0; i < 3; i++) h.confidence.noteToday(NOW + i, reserve);
    expect(Object.keys(dates(h.db))).toEqual(['20261103', '20261104']);
    expect(reserve).toHaveBeenCalledTimes(2);
    h.confidence.noteToday(NOW + FOLD_MS, reserve);
    expect(reserve).toHaveBeenCalledTimes(2);
    // A failure never reaches the collector, and is counted.
    const broken = new ArrivalConfidence(h.storage, { ...ds, meta: { ...ds.meta, timezone: 'Not/AZone' } }, 'ctx');
    expect(() => broken.noteToday(NOW, yes)).not.toThrow();
    expect(h.confidence.status()).toMatchObject({ failures: 1 });
  });
});

describe('arrival history by day in the Worker: replay from the archive', () => {
  const LATER = Date.parse('2026-11-14T15:00:00Z'), DATES = ['20261109', '20261110', '20261111', '20261112', '20261113'];
  let lease = 0;
  const leaseFor = (mode: string, from = '') => `${mode}:${LATER + 24 * 3600_000 + ++lease}${from && ':' + from}`;
  const fill = (a: ReturnType<typeof archive>, context: string, version?: string) => {
    for (const date of DATES) {
      a.putBatch(at(date, '06:58'), [record(`T1@${date}`, at(date, '06:58'))], context, version);
      a.putBatch(at(date, '07:04'), [record(`T1@${date}`, at(date, '07:04'), [0, '1'])], context, version);
    }
  };
  async function run(h: ReturnType<typeof harness>, a: ReturnType<typeof archive>, setting: string, restart = false) {
    let backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', setting);
    for (let i = 0; i < 80; i++) {
      if (restart) backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', setting);
      await backfill.step(LATER + i * 60_000, h.spare);
      if (backfill.status().state === 'done') return backfill.status();
    }
    throw new Error('replay did not finish');
  }

  it('a dry run counts and writes nothing; apply fills the days with each day\'s own schedule; again adds nothing', async () => {
    const h = harness(), a = archive(), old = a.putSchedule('older-version');
    fill(a, old, 'older-version');
    expect(await run(h, a, leaseFor('dry-run'))).toMatchObject({ dayArrivals: 5, datesNoted: 0, datesWithoutSchedule: 0 });
    expect(dump(h.db)).toBe('[[],[]]');
    const status = await run(h, a, leaseFor('apply'));
    // 2026-11-08 has no batches, so its schedule is not known.
    expect(status).toMatchObject({ dayArrivals: 5, newArrivals: 5, datesNoted: 5, datesWithoutSchedule: 1 });
    expect(JSON.stringify(status)).not.toMatch(PRIVATE);
    expect(JSON.stringify(status)).not.toContain('older-version');
    expect(slotOf(h.db, '20261109')!.arrivals.map(x => x.day)).toEqual([9, 10, 11, 12, 13]);
    expect(Object.entries(dates(h.db)).map(([d, r]) => [d, r.done, r.context])).toEqual(DATES.map(d => [d, 1, old]));
    const once = dump(h.db);
    expect(await run(h, a, leaseFor('apply'))).toMatchObject({ dayArrivals: 0, newArrivals: 0, datesNoted: 5 });
    expect(dump(h.db)).toBe(once);
  });

  it('a restart at every step gives the same history', async () => {
    const one = harness(), many = harness(), a = archive();
    fill(a, 'ctx');
    const setting = leaseFor('apply');
    await run(one, a, setting); await run(many, a, setting, true);
    expect(dump(many.db)).toBe(dump(one.db));
  });

  it('with a first day it starts there, and a bus already at its stop then is not a new arrival', async () => {
    const h = harness(), a = archive();
    fill(a, 'ctx');
    // 7:00 PM Eastern on Nov 10 is the start of Nov 11 in the archive.
    a.putBatch(at('20261110', '18:55'), [record('T2@20261110', at('20261110', '18:55'), [0, '1'])], 'ctx');
    a.putBatch(at('20261110', '19:01'), [record('T2@20261110', at('20261110', '19:01'), [0, '1'])], 'ctx');
    const status = await run(h, a, leaseFor('apply', '2026-11-11'));
    expect(status).toMatchObject({ dayArrivals: 3, datesNoted: 3, datesWithoutSchedule: 0 });
    expect(slotOf(h.db, '20261111')!.arrivals.map(x => x.day)).toEqual([11, 12, 13]);
    expect(Object.keys(dates(h.db))).toEqual(['20261111', '20261112', '20261113']);
    expect(status).not.toHaveProperty('countFrom');
    expect(status).not.toHaveProperty('dayContexts');
  });

  it('a schedule that no longer has the day gives way to that day\'s last one; with none, the day is counted as without', async () => {
    const h = harness(), a = archive();
    const cover = structuredClone(ds); cover.calendars.WK = { ...cover.calendars.WK!, end: '20261110' };
    const raw = Buffer.from(JSON.stringify({ ...cover, meta: { ...cover.meta, feedVersion: 'short' } })), { createHash } = await import('node:crypto');
    const sha = (x: Buffer | string) => createHash('sha256').update(x).digest('hex');
    a.objects.set(`v1/schedules/${sha('short').slice(0, 24)}/${sha(raw)}.json.gz`, gzipSync(raw));
    const short = `short:${sha(raw)}`;
    a.putBatch(at('20261111', '06:00'), [], short, 'short');
    a.putBatch(at('20261111', '07:04'), [], 'ctx');
    a.putBatch(at('20261112', '06:00'), [], short, 'short');
    const status = await run(h, a, leaseFor('apply', '2026-11-11'));
    expect(status).toMatchObject({ datesNoted: 1, datesWithoutSchedule: 2 });
    expect(Object.entries(dates(h.db)).map(([d, r]) => [d, r.context])).toEqual([['20261111', 'ctx']]);
  });
});
