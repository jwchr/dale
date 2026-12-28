import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { cellId, parseConfidenceAnswer, type ArrivalEvent, type ConfidenceKey } from '../../src/domain/arrivalConfidence';
import { addArrival, emptyDaysRow, packArrival, readSlot, type DaysRow } from '../../src/domain/arrivalDays';
import { checkArrival } from '../../src/domain/arrivalDaysCompare';
import { serviceTimeToInstant } from '../../src/domain/time';
import { ArrivalBackfill } from '../../worker/arrival-backfill';
import { ArrivalConfidence } from '../../worker/arrival-confidence';
import { COMPARE_HOURS } from '../../worker/arrival-days';
import { archive, at, harness, insert, record } from '../helpers/arrivalHistory';
import { liveDataset as ds, NOW } from '../helpers/liveBus';

// Synthetic only.
const NY = 'America/New_York', yes = () => true;
const key: ConfidenceKey = { route: '165', direction: 0, stopId: '1', schedMinute: 420, dayType: 'weekday' };
const event = (serviceDate: string, delaySeconds: number, more: Partial<ArrivalEvent> = {}): ArrivalEvent => {
  const k = more.key ?? key;
  return { key: k, serviceDate, delaySeconds, serviceId: k.dayType, schedSecond: 0, how: 'stop-call',
    arrivedAt: serviceTimeToInstant(serviceDate, k.schedMinute * 60 + delaySeconds, NY), ...more };
};
const PRIVATE = /SECRET|40\.91|74\.05|T[1-4]@|vehicle|"lat"|"lon"|tripInstance/;

describe('the check before answers move to the days', () => {
  const LATER = Date.parse('2026-11-14T15:00:00Z'), DATES = ['20261109', '20261110', '20261111', '20261112', '20261113'], LATE = ['07:01', '07:03', '07:04', '07:09', '07:22'];
  let lease = 0;
  const leaseFor = (mode: string, from = '') => `${mode}:${LATER + 24 * 3600_000 + ++lease}${from && ':' + from}`;
  const fill = (a: ReturnType<typeof archive>) => DATES.forEach((date, i) => {
    a.putBatch(at(date, '06:58'), [record(`T1@${date}`, at(date, '06:58'))], 'ctx');
    a.putBatch(at(date, LATE[i]!), [record(`T1@${date}`, at(date, LATE[i]!), [0, '1'])], 'ctx');
  });
  async function run(h: ReturnType<typeof harness>, a: ReturnType<typeof archive>, setting: string, restart = false) {
    let backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', setting);
    for (let i = 0; i < 80; i++) {
      if (restart) backfill = new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', setting);
      await backfill.step(LATER + i * 60_000, h.spare);
      if (backfill.status().state === 'done') return backfill.status() as unknown as { check: Record<string, unknown> & { histories: Record<string, unknown> } };
    }
    throw new Error('check did not finish');
  }
  /** Both histories filled from the archive, and the live fold standing at `checkpoint`. */
  async function filled(checkpoint = LATER) {
    const h = harness(), a = archive();
    fill(a);
    await run(h, a, leaseFor('apply'));
    const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_arrival_meta WHERE id=1').get()!.body));
    h.db.prepare('UPDATE dale_arrival_meta SET body=? WHERE id=1').run(JSON.stringify({ ...meta, checkpoint }));
    return { h, a };
  }
  const dump = (db: DatabaseSync) => JSON.stringify(['dale_arrival_days', 'dale_arrival_dates', 'dale_arrival_rows'].map(t => db.prepare(`SELECT * FROM ${t}`).all()));
  function change(db: DatabaseSync, edit: (row: DaysRow) => void) {
    const row = JSON.parse(String(db.prepare("SELECT body FROM dale_arrival_days WHERE route='165' AND direction=0 AND hour=7").get()!.body)) as DaysRow;
    edit(row);
    db.prepare("UPDATE dale_arrival_days SET body=? WHERE route='165' AND direction=0 AND hour=7").run(JSON.stringify(row));
  }
  const SLOT = '420|1', clean = { same: 5, kept: 0, missing: 0, different: 0, completeFrom: '20261108', completeTo: '20261111', totalsDiffer: {} };
  /** Read one slot, change its arrivals and pack them again. */
  const repack = (db: DatabaseSync, edit: (a: NonNullable<ReturnType<typeof readSlot>>['arrivals']) => NonNullable<ReturnType<typeof readSlot>>['arrivals']) =>
    change(db, row => { row.slots[SLOT]![0] = edit(readSlot('202611', row.svc, row.slots[SLOT])!.arrivals).map(packArrival).join(''); });

  it('finds every arrival in its place and both histories the same, and changes neither', async () => {
    const { h, a } = await filled(), before = dump(h.db);
    const status = await run(h, a, leaseFor('check'));
    expect(status.check).toMatchObject({ ...clean, histories: { slots: 1, same: 1, changed: 0, datesDiffer: 0, onlyOld: 0, onlyNew: 0, unavailable: 0, onlyOldDates: {}, onlyNewDates: {} } });
    expect(dump(h.db)).toBe(before);
    expect(JSON.stringify(status)).not.toMatch(PRIVATE);
    expect(status).not.toHaveProperty('countFrom');
  });

  it('a restart at every step gives the same result', async () => {
    const { h, a } = await filled(), setting = leaseFor('check');
    expect((await run(h, a, setting, true)).check).toMatchObject(clean);
  });

  it('two buses in one slot at the same second are one entry, also when a later step reads the second one', async () => {
    const { h, a } = await filled(), twin = at('20261110', LATE[1]!);
    // A schedule not read before starts a new step.
    const other = a.putSchedule('fixture-twin', copy => { copy.trips.find(t => t.id === 'T1')!.id = 'T9'; });
    a.putBatch(twin + 10_000, [record('T9@20261110', twin, [0, '1'])], other, 'fixture-twin');
    // The same step reads on for more than half an hour, as a full one does.
    a.putBatch(twin + 40 * 60_000, [], other, 'fixture-twin');
    for (const restart of [false, true]) expect((await run(h, a, leaseFor('check'), restart)).check).toMatchObject({ ...clean, kept: 1 });
    // Counted twice, it would hide an entry nobody measured.
    change(h.db, row => { row.slots['421|1'] = [packArrival({ day: 10, method: 's', second: 0, delaySeconds: 0 }), 0, 1 << 9]; });
    const status = await run(h, a, leaseFor('check'), true);
    expect(status.check).toMatchObject({ same: 5, kept: 1, totalsDiffer: { 20261110: { saved: 2, replayed: 1 } } });
    expect(JSON.stringify(status)).not.toContain('420|1');
  });

  it('the live fold moving on during a check does not count a date twice', async () => {
    const { h, a } = await filled(at('20261112', '12:00')), setting = leaseFor('check');
    const move = (checkpoint: number) => {
      const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_arrival_meta WHERE id=1').get()!.body));
      h.db.prepare('UPDATE dale_arrival_meta SET body=? WHERE id=1').run(JSON.stringify({ ...meta, checkpoint }));
    };
    await new ArrivalBackfill(h.storage, h.confidence, a.reader, ds, 'ctx', setting).step(LATER, h.spare);
    move(LATER);
    expect((await run(h, a, setting)).check).toMatchObject({ same: 4, checkedTo: at('20261112', '07:09'), totalsDiffer: {} });
  });

  it('a first day that has not come still compares both histories', async () => {
    const { h, a } = await filled();
    expect((await run(h, a, leaseFor('check', '2026-11-20'))).check).toMatchObject({ same: 0, histories: { slots: 1, same: 1 } });
  });

  it('a gap too long to keep makes no difference', () => {
    const row = emptyDaysRow(), arrival = { day: 10, method: 'g' as const, second: 0, delaySeconds: 60, gapSeconds: 300_000 };
    addArrival(row, SLOT, 'WK', arrival);
    expect(checkArrival(row, '202611', SLOT, arrival)).toBe('same');
    expect(checkArrival(row, '202611', SLOT, { ...arrival, delaySeconds: 61 })).toBe('kept');
  });

  it('finds a missing arrival', async () => {
    const { h, a } = await filled();
    repack(h.db, list => list.filter(x => x.day !== 11));
    expect((await run(h, a, leaseFor('check'))).check).toMatchObject({ same: 4, missing: 1, different: 0, totalsDiffer: {},
      histories: { same: 0, datesDiffer: 1, onlyOldDates: { 20261111: 1 }, onlyNewDates: {} } });
  });

  it('finds a wrong delay, and two days with their delays exchanged, which the old counts alone cannot show', async () => {
    const { h, a } = await filled();
    repack(h.db, list => list.map(x => x.day === 11 ? { ...x, delaySeconds: x.delaySeconds + 60 } : x));
    expect((await run(h, a, leaseFor('check'))).check).toMatchObject({ same: 4, different: 1 });
    const other = await filled();
    // 7:03 and 7:04 fall in different places of the sorted days but give the same histogram.
    repack(other.h.db, list => list.map(x => x.day === 10 ? { ...x, delaySeconds: 240 } : x.day === 11 ? { ...x, delaySeconds: 180 } : x));
    const { check } = await run(other.h, other.a, leaseFor('check'));
    expect(check).toMatchObject({ same: 3, histories: { same: 1, changed: 0, datesDiffer: 0 } });
    expect(Number(check.kept) + Number(check.different)).toBe(2);
    expect(check.different).toBeGreaterThan(0);
    expect(check.totalsDiffer).toEqual({ 20261110: { saved: 1, replayed: 0 }, 20261111: { saved: 1, replayed: 0 } });
  });

  it('finds an arrival nobody measured, and a slot that cannot be read', async () => {
    const { h, a } = await filled();
    change(h.db, row => { row.slots['421|1'] = [packArrival({ day: 10, method: 's', second: 0, delaySeconds: 0 }), 0, 1 << 9]; });
    expect((await run(h, a, leaseFor('check'))).check).toMatchObject({ same: 5, missing: 0, totalsDiffer: { 20261110: { saved: 2, replayed: 1 } },
      histories: { slots: 2, same: 1, onlyNew: 1, onlyNewDates: { 20261110: 1 } } });
    change(h.db, row => { row.slots[SLOT] = ['short', 0, 1]; });
    expect((await run(h, a, leaseFor('check'))).check).toMatchObject({ same: 0, different: 5, histories: { unavailable: 1 } });
  });

  it('an unreadable row in either history counts once and holds up no other hour', async () => {
    for (const [table, text] of [['dale_arrival_rows', '{"v":1,'], ['dale_arrival_days', '{"v":1,'], ['dale_arrival_rows', '{"v":1}'], ['dale_arrival_rows', '{"v":2,"cells":{}}']] as const) {
      const { h, a } = await filled();
      h.confidence.apply([event('20261104', 60, { key: { ...key, route: '166' } })], NOW, yes);
      h.db.prepare(`UPDATE ${table} SET body=? WHERE route='165' AND direction=0 AND hour=7`).run(text);
      const status = await run(h, a, leaseFor('check'));
      expect(status).toMatchObject({ state: 'done', check: { histories: { slots: 2, same: 1, unavailable: 1 } } });
    }
  });

  it('finds a slot the days never got', async () => {
    const { h, a } = await filled();
    h.db.exec('DELETE FROM dale_arrival_days');
    expect((await run(h, a, leaseFor('check'))).check).toMatchObject({ same: 0, missing: 5, histories: { slots: 1, onlyOld: 1, same: 0 } });
  });

  it('stops where the live fold stands: a later arrival is not saved yet and is not called missing', async () => {
    const { h, a } = await filled(at('20261112', '12:00'));
    repack(h.db, list => list.filter(x => x.day !== 13));
    expect((await run(h, a, leaseFor('check'))).check).toMatchObject({ same: 4, missing: 0, checkedTo: at('20261112', '07:09'), completeTo: '20261110', totalsDiffer: {} });
  });

  it('with a first day it judges only the dates it read from the start', async () => {
    const { h, a } = await filled();
    expect((await run(h, a, leaseFor('check', '2026-11-11'))).check).toMatchObject({ same: 3, missing: 0, completeFrom: '20261111', totalsDiffer: {}, histories: { same: 1 } });
  });

  it('compares every hour once when there are more than one step takes', async () => {
    const h = harness(), hours = COMPARE_HOURS * 2 + 3;
    for (let i = 0; i < hours; i++) h.confidence.apply([event('20261104', i * 7, { key: { ...key, route: i % 2 ? '165' : '166', schedMinute: 60 * i + 5 } })], NOW, yes);
    const a = archive();
    const { check } = await run(h, a, leaseFor('check'), true);
    expect(check.histories).toMatchObject({ slots: hours, same: hours });
  });
});

describe('answers from the days', () => {
  const both = () => { const h = harness(); return { h: { ...h, confidence: new ArrivalConfidence(h.storage, ds, 'ctx', undefined, false) }, days: new ArrivalConfidence(h.storage, ds, 'ctx', undefined, true) }; };
  const bare = (answer: unknown) => { const { scheduledDays: _s, ...rest } = answer as Record<string, unknown>; return rest; };
  const events: ArrivalEvent[] = [];
  // Seven of each day type over a month end and a clock change (November 1), early, late and after midnight.
  const start = Date.parse('2026-10-20T12:00:00Z');
  for (let i = 0; i < 40; i++) {
    const day = new Date(start + i * 86400_000), date = day.toISOString().slice(0, 10).replaceAll('-', ''), w = day.getUTCDay();
    const dayType = w === 0 ? 'sunday' : w === 6 ? 'saturday' : 'weekday';
    // The fourth moves from week to week, so each of its times has too few days alone.
    for (const [n, schedMinute] of [420, 425, 1450, 480 + Math.floor(i / 4)].entries()) events.push(event(date, ((i * 97 + n * 41) % 900) - 60, { key: { ...key, dayType, schedMinute }, schedSecond: n * 15,
      arrivedAt: serviceTimeToInstant(date, schedMinute * 60 + n * 15 + ((i * 97 + n * 41) % 900) - 60, NY), ...(n === 1 ? { how: 'between-fixes' as const, windowSeconds: 30 + i } : {}) }));
  }

  it('are the same as the old ones for every day type, for one bus and for its hour', () => {
    const { h, days } = both();
    h.confidence.apply(events, NOW, yes);
    let ready = 0, pooled = 0;
    for (const dayType of ['weekday', 'saturday', 'sunday'] as const) for (const schedMinute of [420, 425, 430, 480, 482, 1450]) for (const pool of [false, true]) {
      const asked = { ...key, dayType, schedMinute }, old = h.confidence.answer(asked, pool), now = days.answer(asked, pool);
      expect(bare(now)).toEqual(old);
      if (old.state === 'ready') { ready++; if (old.scope === 'hour') pooled++; }
    }
    expect(ready).toBeGreaterThan(6); expect(pooled).toBeGreaterThan(1);
  });

  it('say on how many scheduled days the bus was measured, from the day after the line was first saved', () => {
    const { h, days } = both();
    const note = (date: string) => { for (let i = 0; i < 20; i++) if (h.confidence.noteDate(ds, 'ctx', date, NOW, yes) !== 'more') return; };
    // Monday to Friday: the synthetic schedule has no weekend service, and a date it cannot note would shorten the span.
    const weekdays = ['20261102', '20261103', '20261104', '20261105', '20261106'];
    weekdays.forEach(note);
    h.confidence.apply(weekdays.filter(d => d !== '20261105').map(d => event(d, 120, { serviceId: 'WK' })), NOW, yes);
    // The live fold has not passed any finished date yet.
    expect(days.answer(key)).not.toHaveProperty('scheduledDays');
    insert(h.db, at('20261107', '12:00'), []);
    h.confidence.fold(NOW, yes);
    // Nov 2 is the line's first, partial day. Of Nov 3 to 6, Nov 5 was not measured.
    expect(days.answer(key)).toMatchObject({ samples: 4, scheduledDays: { measured: 3, scheduled: 4, from: '2026-11-03', to: '2026-11-06' } });
    // A storm day is in neither number.
    expect(days.answer(key, false, { weather: d => d === '20261104' ? 'left_out' : 'clear' })).toMatchObject({ samples: 3, scheduledDays: { measured: 2, scheduled: 3, from: '2026-11-03', to: '2026-11-06' } });
    expect(h.confidence.answer(key)).not.toHaveProperty('scheduledDays');
    expect(days.answer({ ...key, schedMinute: 421 })).not.toHaveProperty('scheduledDays');
    // The span starts after a date whose schedule is incomplete or missing.
    h.db.prepare("UPDATE dale_arrival_dates SET done=2 WHERE date='20261104'").run();
    expect(days.answer(key)).toMatchObject({ scheduledDays: { measured: 1, scheduled: 2, from: '2026-11-05', to: '2026-11-06' } });
    h.db.prepare("DELETE FROM dale_arrival_dates WHERE date='20261105'").run();
    expect(days.answer(key)).toMatchObject({ scheduledDays: { measured: 1, scheduled: 1, from: '2026-11-06', to: '2026-11-06' } });
    // Never an older span when the newest date is the one that is incomplete.
    h.db.prepare("UPDATE dale_arrival_dates SET done=2 WHERE date='20261106'").run();
    expect(days.answer(key)).not.toHaveProperty('scheduledDays');
  });

  it('say nothing about scheduled days once the newest noted date is old', () => {
    const { h, days } = both(), weekdays = ['20261102', '20261103', '20261104'];
    for (const date of weekdays) for (let i = 0; i < 20 && h.confidence.noteDate(ds, 'ctx', date, NOW, yes) === 'more'; i++);
    h.confidence.apply(weekdays.map(d => event(d, 120, { serviceId: 'WK' })), NOW, yes);
    insert(h.db, at('20261106', '12:00'), []); h.confidence.fold(NOW, yes);
    expect(days.answer(key)).toMatchObject({ scheduledDays: { measured: 2, scheduled: 2, to: '2026-11-04' } });
    insert(h.db, at('20261107', '12:00'), []); h.confidence.fold(NOW + 2 * 3600_000, yes);
    expect(days.answer(key)).not.toHaveProperty('scheduledDays');
  });

  it('are never a guess: a slot that cannot be read, or a date with no day type, is an error', () => {
    const { h, days } = both();
    h.confidence.apply(events, NOW, yes);
    h.db.prepare("DELETE FROM dale_arrival_dates WHERE date='20261103'").run();
    expect(() => days.answer(key)).toThrow('arrival-days-type-unknown');
    const again = both();
    again.h.confidence.apply(events, NOW, yes);
    const row = JSON.parse(String(again.h.db.prepare("SELECT body FROM dale_arrival_days WHERE hour=7 AND month='202611'").get()!.body)) as DaysRow;
    row.slots[cellId(key)]![0] += 'x';
    again.h.db.prepare("UPDATE dale_arrival_days SET body=? WHERE hour=7 AND month='202611'").run(JSON.stringify(row));
    expect(() => again.days.answer(key)).toThrow('arrival-days-slot-invalid');
    expect(again.days.answer({ ...key, schedMinute: 1450 })).toMatchObject({ state: 'ready' });
  });

  it('read as valid in the app', () => {
    const { h, days } = both();
    h.confidence.apply(events, NOW, yes);
    const answer = days.answer(key);
    expect(parseConfidenceAnswer(JSON.parse(JSON.stringify(answer)), key)).toBeDefined();
  });
});
