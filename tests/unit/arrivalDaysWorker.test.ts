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
    const byDay = stored('dale_arrival_days') + stored('dale_arrival_dates');
    expect(status.days.bytes).toBe(byDay);
    expect(status.bytes).toBe(stored('dale_arrival_rows') + byDay);
    const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_arrival_meta').get()!.body));
    meta.days.bytes = MAX_CONFIDENCE_BYTES - meta.bytes - 5;
    h.db.prepare('UPDATE dale_arrival_meta SET body=?').run(JSON.stringify(meta));
    const before = dump(h.db);
    const reserve = vi.fn(yes);
    expect(h.confidence.apply([event('20261105', 60, { key: { ...key, stopId: '3' } })], NOW, reserve)).toBeUndefined();
    expect(refusalOf(h.confidence)).toBe('storage-limit');
    expect(reserve).not.toHaveBeenCalled(); // a refusal known beforehand costs no writes
    expect(dump(h.db)).toBe(before);
    // Room for the old history alone is not enough: the rows kept by day undo the whole change.
    meta.days.bytes = MAX_CONFIDENCE_BYTES - meta.bytes - 20;
    h.db.prepare('UPDATE dale_arrival_meta SET body=?').run(JSON.stringify(meta));
    expect(h.confidence.apply([event('20261105', 60)], NOW, reserve)).toBeUndefined();
    expect(reserve).toHaveBeenCalledTimes(1);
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

  it('after midnight, at a month\'s end and on both clock-change days, each arrival and stop time stays with its service date', () => {
    const wide = structuredClone(ds);
    wide.calendars = { WK: { ...ds.calendars.WK!, days: [true, true, true, true, true, true, true] as never, start: '20260301', end: '20261231' } };
    wide.trips = [{ ...ds.trips.find(t => t.id === 'T2')!, id: 'LATE', serviceId: 'WK', times: [7200, 90_000, 90_600], arrivals: [7200, 90_000, 90_600] }];
    const pattern = wide.patterns.find(p => p.id === wide.trips[0]!.patternId)!, h = harness();
    for (const date of ['20260308', '20261101', '20261130', '20261231']) {
      const events = arrivalEvents(wide, [0, 1].map(stopIndex => ({ tripInstanceId: `LATE@${date}`, stopIndex, stopId: pattern.stopIds[stopIndex]!, how: 'stop-call' as const,
        observedAt: serviceTimeToInstant(date, wide.trips[0]!.times[stopIndex]!, NY) + 120_000 }))).events;
      expect(events.map(e => [e.serviceDate, e.key.schedMinute, e.delaySeconds])).toEqual([[date, 120, 120], [date, 1500, 120]]);
      expect(h.confidence.apply(events, NOW, yes)).toMatchObject({ dayArrivals: 2 });
      expect(noteAll(h.confidence, date, wide)).toBe('saved');
      for (const e of events) {
        const hour = e.key.schedMinute / 60, stored = h.db.prepare('SELECT month FROM dale_arrival_days WHERE hour=? AND body LIKE ?').all(hour, `%"${e.key.schedMinute}|${e.key.stopId}"%`);
        expect(stored.map(r => r.month)).toContain(date.slice(0, 6));
        const month = slotOf(h.db, date, e.key)!, day = +date.slice(6);
        expect(month.arrivals.find(a => a.day === day)).toMatchObject({ delaySeconds: 120 });
        expect(month.services.get(day)).toBe('WK');
      }
    }
    expect(h.db.prepare('SELECT DISTINCT month FROM dale_arrival_days ORDER BY month').all().map(r => r.month)).toEqual(['202603', '202611', '202612']);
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

  it('a new schedule later today is noted too, and only then; yesterday keeps the one it ran under', () => {
    const h = harness(), next = structuredClone(ds), extra = { ...key, schedMinute: 1560 };
    next.trips = [...next.trips, { ...next.trips[0]!, id: 'LATE', serviceId: 'WK', times: next.trips[0]!.times.map(t => t! - next.trips[0]!.times[0]! + 93_600), arrivals: undefined }];
    for (let i = 0; i < 3; i++) h.confidence.noteToday(NOW + i, yes);
    const first = dates(h.db);
    expect(first['20261104']).toMatchObject({ done: 1, context: 'ctx' });
    expect(slotOf(h.db, '20261104', extra)).toBeUndefined();
    const after = new ArrivalConfidence(h.storage, next, 'new'), reserve = vi.fn(yes);
    for (let i = 0; i < 3; i++) after.noteToday(NOW + i, reserve);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(dates(h.db)['20261104']).toMatchObject({ done: 1, context: 'new' });
    expect(dates(h.db)['20261104'].lastAt).toBeGreaterThan(first['20261104'].lastAt);
    expect(dates(h.db)['20261103']).toEqual(first['20261103']);
    expect([...slotOf(h.db, '20261104', extra)!.services]).toEqual([[4, 'WK']]);
    expect([...slotOf(h.db, '20261104')!.services]).toEqual([[3, 'WK'], [4, 'WK']]);
    // A replay finds the date done, whichever schedule it was noted under.
    expect(noteAll(after, '20261104', ds, 'ctx')).toBe('done');
  });

  it('a date that lost stop times under one schedule stays incomplete under the next', () => {
    const h = harness(), id = daysRowId(key, '20261104');
    h.db.prepare('INSERT INTO dale_arrival_days VALUES(?,?,?,?,?)').run(id.route, id.direction, id.hour, id.month, '{"v":1,"svc":');
    for (let i = 0; i < 3; i++) h.confidence.noteToday(NOW + i, yes);
    expect(dates(h.db)['20261104']).toMatchObject({ done: 2, gaps: 1 });
    const other = { ...ds, trips: ds.trips.map(t => ({ ...t, times: t.times.map(x => x === null ? x : x + 7200), arrivals: undefined })) } as Dataset;
    const after = new ArrivalConfidence(h.storage, other, 'new');
    for (let i = 0; i < 3; i++) after.noteToday(NOW + i, yes);
    expect(dates(h.db)['20261104']).toMatchObject({ done: 2, gaps: 1, context: 'new' });
  });

  it('a date marked complete turns incomplete when a replay cannot read another of its schedules', () => {
    const h = harness();
    expect(noteAll(h.confidence, '20261104')).toBe('saved');
    expect(dates(h.db)['20261104']).toMatchObject({ done: 1, context: 'ctx' });
    const before = dates(h.db)['20261104'], rows = h.db.prepare('SELECT * FROM dale_arrival_days').all();
    const replay = () => h.confidence.noteDate(ds, 'ctx', '20261104', NOW, yes, { recheck: true, incomplete: true });
    expect(replay()).toBe('saved');
    expect(dates(h.db)['20261104']).toEqual({ ...before, done: 2, gaps: 1 });
    expect(h.db.prepare('SELECT * FROM dale_arrival_days').all()).toEqual(rows);
    expect(h.confidence.status()).toMatchObject({ days: { scheduledDates: 0, incompleteDates: 1 } });
    // Once is enough, and a later note without the flag does not make it complete again.
    const marked = dump(h.db);
    expect([replay(), noteAll(h.confidence, '20261104')]).toEqual(['done', 'done']);
    expect(dump(h.db)).toBe(marked);
  });

  it('a date whose row is full or unreadable finishes as incomplete, never as a fully known schedule', () => {
    for (const body of [JSON.stringify({ v: 1, svc: ['WK'], slots: { ['x'.repeat(MAX_ROW_BYTES - 40)]: [''] } }), '{"v":1,"svc":']) {
      const h = harness(), id = daysRowId(key, '20261104');
      h.db.prepare('INSERT INTO dale_arrival_days VALUES(?,?,?,?,?)').run(id.route, id.direction, id.hour, id.month, body);
      expect(noteAll(h.confidence, '20261104')).toBe('saved');
      expect(h.db.prepare('SELECT COUNT(*) AS n FROM dale_arrival_days WHERE body=?').get(body)!.n).toBe(1);
      expect(dates(h.db)['20261104']).toMatchObject({ done: 2, gaps: 1 });
      expect(h.confidence.status()).toMatchObject({ days: { scheduledDates: 0, incompleteDates: 1 } });
      // It holds nothing up, and a later arrival of a new service does not turn it into a complete date.
      expect(noteAll(h.confidence, '20261104')).toBe('done');
      h.confidence.apply([event('20261104', 60, { serviceId: 'NEW', key: { ...key, route: '166' } })], NOW, yes);
      expect(dates(h.db)['20261104']).toMatchObject({ done: 2, gaps: 1, types: { NEW: 'weekday' } });
      expect(noteAll(h.confidence, '20261105')).toBe('saved');
    }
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
    const reserve = vi.fn(yes);
    expect(h.confidence.noteDate(ds, 'ctx', '20261104', NOW, reserve)).toBe('refused');
    expect(refusalOf(h.confidence)).toBe('storage-limit');
    expect(reserve).not.toHaveBeenCalled();
    // Each day's note waits an hour at a limit instead of trying at every check.
    h.confidence.noteToday(NOW, reserve);
    h.db.prepare('UPDATE dale_arrival_meta SET body=?').run(meta);
    h.confidence.noteToday(NOW + FOLD_MS - 1, reserve);
    expect(reserve).not.toHaveBeenCalled();
    h.confidence.noteToday(NOW + FOLD_MS, reserve);
    expect(reserve).toHaveBeenCalledTimes(1);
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
    // A failure never reaches the collector, waits an hour, and is counted apart from the live fold's.
    const broken = new ArrivalConfidence(h.storage, { ...ds, meta: { ...ds.meta, timezone: 'Not/AZone' } }, 'ctx');
    const { reason, failures } = h.confidence.status();
    for (const at of [NOW, NOW + FOLD_MS - 1]) expect(() => broken.noteToday(at, yes)).not.toThrow();
    expect(h.confidence.status()).toMatchObject({ reason, failures, days: { noteFailures: 1 } });
    broken.noteToday(NOW + FOLD_MS, yes);
    expect(h.confidence.status()).toMatchObject({ days: { noteFailures: 2 } });
  });
});

describe('arrival history by day in the Worker: replay from the archive', () => {
  const LATER = Date.parse('2026-11-15T15:00:00Z'), DATES = ['20261109', '20261110', '20261111', '20261112', '20261113'];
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

  it('a crash inside any one transaction is undone whole, and the repeat gives the same history and counts', async () => {
    const clean = harness(), a = archive();
    fill(a, 'ctx');
    const expected = await run(clean, a, leaseFor('apply')) as unknown as Record<string, number>;
    let crashed = 0;
    for (let nth = 1; nth <= 40; nth++) {
      const h = harness();
      let calls = 0;
      const storage = { ...h.storage, sql: h.storage.sql, transactionSync: <T,>(change: () => T): T => h.storage.transactionSync(() => {
        const result = change();
        if (++calls === nth) { crashed++; throw new Error('synthetic crash'); }
        return result;
      }) };
      const status = await run({ ...h, storage, confidence: new ArrivalConfidence(storage, ds, 'ctx') }, a, leaseFor('apply'));
      expect(dump(h.db)).toBe(dump(clean.db));
      expect(status).toMatchObject({ dayArrivals: expected.dayArrivals, newArrivals: expected.newArrivals, datesNoted: 5, datesWithoutSchedule: expected.datesWithoutSchedule });
    }
    expect(crashed).toBeGreaterThan(20);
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

  it('a schedule that no longer has the day gives way to that day\'s next one; with none, the day is counted as without', async () => {
    const h = harness(), a = archive();
    const short = a.putSchedule('short', s => { s.calendars.WK = { ...s.calendars.WK!, end: '20261110' }; });
    a.putBatch(at('20261111', '06:00'), [], short, 'short');
    a.putBatch(at('20261111', '07:04'), [], 'ctx');
    a.putBatch(at('20261111', '08:00'), [], `gone:${'0'.repeat(64)}`, 'gone'); // the last one is not in the archive
    a.putBatch(at('20261112', '06:00'), [], short, 'short');
    const status = await run(h, a, leaseFor('apply', '2026-11-11'));
    expect(status).toMatchObject({ datesNoted: 1, datesWithoutSchedule: 2 });
    // One of that day's schedules could not be read, so the day never counts as fully known. Again changes nothing.
    expect(Object.entries(dates(h.db)).map(([d, r]) => [d, r.context, r.done, r.gaps])).toEqual([['20261111', 'ctx', 2, 1]]);
    const once = dump(h.db);
    await run(h, a, leaseFor('apply', '2026-11-11'));
    expect(dump(h.db)).toBe(once);
  });

  it.each([[['short', 'gone']], [['gone']]])('a date marked complete turns incomplete when the replay reads only %s of its schedules', async names => {
    const h = harness(), a = archive();
    const keys: Record<string, string> = { gone: `gone:${'0'.repeat(64)}`,
      short: a.putSchedule('short', s => { s.calendars.WK = { ...s.calendars.WK!, end: '20261110' }; }) };
    expect(noteAll(h.confidence, '20261111')).toBe('saved');
    const before = dates(h.db)['20261111'], rows = h.db.prepare('SELECT * FROM dale_arrival_days').all();
    expect(before).toMatchObject({ done: 1, context: 'ctx' });
    names.forEach((name, i) => a.putBatch(at('20261111', `0${6 + i}:00`), [], keys[name]!, name));
    expect(await run(h, a, leaseFor('apply', '2026-11-11'))).toMatchObject({ state: 'done' });
    expect(dates(h.db)['20261111']).toEqual({ ...before, done: 2, gaps: 1 });
    expect(h.db.prepare('SELECT * FROM dale_arrival_days').all()).toEqual(rows);
    const once = dump(h.db);
    await run(h, a, leaseFor('apply', '2026-11-11'));
    expect(dump(h.db)).toBe(once);
  });

  /** The usual schedule plus one 165 trip leaving stop 1 at `hour`. */
  const withTrip = (id: string, hour: number) => (s: Dataset) => {
    const base = s.trips[0]!, by = hour * 3600 - base.times[0]!;
    s.trips = [...s.trips, { ...base, id, serviceId: 'WK', times: base.times.map(t => t === null ? t : t + by), arrivals: undefined }];
  };
  it('a date gets every schedule in force on it, by its Eastern date, and none from the evening before', async () => {
    const h = harness(), many = harness(), a = archive();
    const before = a.putSchedule('before', withTrip('OLD', 20)), after = a.putSchedule('after', withTrip('NEW', 25));
    a.putBatch(at('20261110', '08:00'), [], before, 'before');
    // The switch comes at 10:26 PM on Nov 10, already Nov 11 in the archive's own days.
    a.putBatch(at('20261110', '22:25'), [], before, 'before');
    a.putBatch(at('20261110', '22:26'), [], after, 'after');
    a.putBatch(at('20261111', '08:00'), [], after, 'after');
    const setting = leaseFor('apply', '2026-11-10');
    expect(await run(h, a, setting)).toMatchObject({ datesNoted: 2, datesWithoutSchedule: 2 });
    const old = { ...key, schedMinute: 1200 }, late = { ...key, schedMinute: 1500 };
    expect([...slotOf(h.db, '20261110', old)!.services]).toEqual([[10, 'WK']]);
    expect([...slotOf(h.db, '20261110', late)!.services]).toEqual([[10, 'WK'], [11, 'WK']]);
    const saved = dates(h.db);
    expect(Object.entries(saved).map(([d, r]) => [d, r.context, r.done, r.gaps])).toEqual([['20261110', after, 1, undefined], ['20261111', after, 1, undefined]]);
    expect(saved['20261110'].lastAt).toBeGreaterThan(serviceTimeToInstant('20261110', 25 * 3600, NY));
    await run(many, a, setting, true);
    expect(dump(many.db)).toBe(dump(h.db));
    const once = dump(h.db);
    await run(h, a, leaseFor('apply', '2026-11-10'));
    expect(dump(h.db)).toBe(once);
  });

  it('the live collector and the replay never start each other over, on a day or evening after a schedule switch', async () => {
    const big = bigSchedule(['163', '164', '165'], 3000);
    // 3 PM, and 8 PM Eastern, which is already the next day in the archive.
    for (const start of [Date.parse('2026-11-12T20:00:00Z'), Date.parse('2026-11-13T01:00:00Z')]) {
      const h = harness(), a = archive(), before = a.putSchedule('before', s => { Object.assign(s, { routes: big.routes, patterns: big.patterns, trips: big.trips }); });
      for (const date of ['20261110', '20261111', '20261112']) {
        a.putBatch(at(date, '08:00'), [], before, 'before');
        a.putBatch(at(date, '12:00'), [], 'live');
      }
      const live = new ArrivalConfidence(h.storage, big, 'live');
      const replay = new ArrivalBackfill(h.storage, live, a.reader, big, 'live', `apply:${start + 24 * 3600_000}:2026-11-10`);
      let alarms = 0;
      for (; alarms < 60 && replay.status().state !== 'done'; alarms++) {
        live.noteToday(start + alarms * 30_000, yes);
        await replay.step(start + alarms * 30_000, yes);
      }
      expect(alarms).toBeLessThan(40);
      expect(replay.status()).toMatchObject({ state: 'done', datesNoted: 1, datesWithoutSchedule: 0 });
      expect(Object.entries(dates(h.db)).map(([d, r]) => [d, r.done, r.context])).toEqual([['20261110', 1, 'live'], ['20261111', 1, 'live'], ['20261112', 1, 'live']]);
    }
  });

  it('a schedule that fails to load while its date is noted is tried again, and the date waits for it', async () => {
    const h = harness(), a = archive(), before = a.putSchedule('before', withTrip('OLD', 20));
    a.putBatch(at('20261112', '08:00'), [], before, 'before');
    a.putBatch(at('20261112', '09:00'), [], 'ctx');
    const setting = leaseFor('apply', '2026-11-12'), copy = [...a.objects.keys()].find(k => k.startsWith('v1/schedules/'))!, saved = a.objects.get(copy)!;
    const fresh = () => new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', setting);
    let step = 0;
    while (!JSON.stringify(h.confidence.readExtra() ?? {}).includes('"noting"')) await fresh().step(LATER + step++ * 60_000, h.spare);
    a.objects.delete(copy);
    await fresh().step(LATER + step++ * 60_000, h.spare);
    expect(fresh().status()).toMatchObject({ state: 'running', retryableFailures: 1, datesNoted: 0 });
    expect(dates(h.db)).toEqual({});
    a.objects.set(copy, saved);
    expect(await run(h, a, setting)).toMatchObject({ datesNoted: 1 });
    expect(dates(h.db)['20261112']).toMatchObject({ done: 1, context: 'ctx' });
    expect(slotOf(h.db, '20261112', { ...key, schedMinute: 1200 })).toBeDefined();
  });
});
