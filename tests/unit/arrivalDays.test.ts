import { describe, expect, it } from 'vitest';
import { addToCell, arrivalEvents, summarize, type ArrivalEvent, type ConfidenceCell, type ConfidenceKey, type ServiceDayType } from '../../src/domain/arrivalConfidence';
import { addArrival, addScheduled, cellFromDays, compareArrivals, dayArrivalOf, daysRowId, emptyDaysRow, packArrival, readSlot, scheduledDays,
  type DayArrival, type DaysRow, type SlotMonth } from '../../src/domain/arrivalDays';
import { addDays, serviceTimeToInstant, weekdayType } from '../../src/domain/time';
import { liveDataset as ds } from '../helpers/liveBus';

// Synthetic only.
const NY = 'America/New_York', SLOT = '420|1';
const key = (dayType: ServiceDayType, schedMinute = 420): ConfidenceKey => ({ route: '165', direction: 0, stopId: '1', schedMinute, dayType });
const SERVICE = { weekday: 'W', saturday: 'A', sunday: 'S' } as const;
const typeOf = (_date: string, service: string): ServiceDayType | undefined => ({ W: 'weekday', A: 'saturday', S: 'sunday' } as const)[service as 'W'];
const arrival = (day: number, delaySeconds: number, more: Partial<DayArrival> = {}): DayArrival => ({ day, method: 'g', second: 0, delaySeconds, ...more });
const read = (row: DaysRow, month = '202612', slot = SLOT): SlotMonth => readSlot(month, row.svc, row.slots[slot])!;
/** Stored and loaded again, as the Worker does. */
const saved = (row: DaysRow): DaysRow => JSON.parse(JSON.stringify(row));
/** A small repeatable generator, so a failure can be run again. */
const random = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

function event(serviceDate: string, delaySeconds: number, second: number, schedMinute = 420, windowSeconds?: number): ArrivalEvent {
  const dayType = weekdayType(serviceDate);
  return { key: key(dayType, schedMinute), serviceDate, delaySeconds, serviceId: SERVICE[dayType], schedSecond: second, how: 'between-fixes',
    arrivedAt: serviceTimeToInstant(serviceDate, schedMinute * 60 + second + delaySeconds, NY), ...(windowSeconds !== undefined ? { windowSeconds } : {}) };
}
function byDay(events: readonly ArrivalEvent[]) {
  const rows = new Map<string, DaysRow>();
  for (const e of events) {
    const { month } = daysRowId(e.key, e.serviceDate), row = rows.get(month) ?? emptyDaysRow(), { slot, service, arrival } = dayArrivalOf(e)!;
    rows.set(month, row);
    addArrival(row, slot, service, arrival);
  }
  return [...rows].map(([month, row]) => [month, saved(row)] as const);
}
const months = (rows: ReturnType<typeof byDay>, slot = SLOT) => rows.map(([month, row]) => readSlot(month, row.svc, row.slots[slot])!);
const oldCell = (events: readonly ArrivalEvent[], dayType: ServiceDayType) =>
  events.filter(e => e.key.dayType === dayType).reduce<ConfidenceCell | undefined>((cell, e) => addToCell(cell, e), undefined);

describe('arrival history by day: format', () => {
  it('gives back every field of an arrival, at both ends of each range', () => {
    const all = [arrival(1, -3600, { second: 0, gapSeconds: 0 }), arrival(15, 0, { method: 's', second: 30 }), arrival(31, 10_800, { second: 59, gapSeconds: 1800 })];
    const row = emptyDaysRow();
    for (const a of [all[1]!, all[2]!, all[0]!]) expect(addArrival(row, SLOT, 'W', a)).toBe(true);
    expect(read(saved(row)).arrivals).toEqual(all);
    expect(row.slots[SLOT]![0]).toHaveLength(27);
  });

  it('refuses an arrival outside the ranges and keeps a gap of days as not known', () => {
    for (const bad of [arrival(0, 0), arrival(32, 0), arrival(1, -3601), arrival(1, 10_801), arrival(1, 0.5), arrival(1, 0, { second: 60 }), arrival(1, 0, { method: 'x' as 'g' })]) {
      const row = emptyDaysRow();
      expect(() => addArrival(row, SLOT, 'W', bad)).toThrow(RangeError);
      expect(row).toEqual(emptyDaysRow());
    }
    expect(packArrival(arrival(1, 0, { gapSeconds: 300_000 }))).toBe(packArrival(arrival(1, 0)));
  });

  it('reads anything malformed as nothing, never a guess', () => {
    const good = packArrival(arrival(2, 60)), later = packArrival(arrival(3, 60)), W = ['W'];
    expect(readSlot('202612', W, [good + later, 0, 6])?.arrivals).toHaveLength(2);
    for (const [svc, body] of [
      [W, undefined], [W, []], [W, [5, 0, 6]], [W, [good.slice(1), 0, 6]], [W, [good, 0]], [W, [later + good, 0, 6]], [W, [good + good, 0, 6]],
      [W, [good, 1, 6]], [W, [good, 0, 0]], [W, [good, 0, 1]], [W, [good, 0, 2 ** 31]], [W, [good, 0, 6, 0, 6]], [W, [good.replace('g', 'x'), 0, 6]],
      [W, [' ' + good.slice(1), 0, 6]], [W, [good.slice(0, 3) + '___' + good.slice(6), 0, 6]], [W, [good, '0', 6]], ['W', [good, 0, 6]], [['W', 'W'], [good, 0, 6]], [[1], [good, 0, 6]],
    ] as const) expect(readSlot('202612', svc, body), JSON.stringify([svc, body])).toBeUndefined();
    expect(readSlot('202613', W, [good, 0, 6])).toBeUndefined();
    // February 2027 has 28 days.
    expect(readSlot('202702', W, ['', 0, 2 ** 28 - 1])).toBeDefined();
    expect(readSlot('202702', W, ['', 0, 2 ** 28])).toBeUndefined();
  });

  it('keeps one entry per date by method, arrival time, scheduled second and gap, in any order', () => {
    const ranked = [arrival(4, 90, { method: 's' }), arrival(4, 15, { second: 0 }), arrival(4, 60, { second: 0, gapSeconds: 20 }),
      arrival(4, 60, { second: 0 }), arrival(4, 15, { second: 45, gapSeconds: 5 }), arrival(4, 15, { second: 45, gapSeconds: 9 })];
    for (let i = 0; i < ranked.length; i++) for (let j = 0; j < ranked.length; j++) {
      expect(Math.sign(compareArrivals(ranked[i]!, ranked[j]!))).toBe(Math.sign(i - j));
      const row = emptyDaysRow();
      addArrival(row, SLOT, 'W', arrival(3, 1)); addArrival(row, SLOT, 'W', arrival(5, 2));
      addArrival(row, SLOT, 'W', ranked[i]!); addArrival(row, SLOT, 'W', ranked[j]!);
      expect(read(saved(row)).arrivals).toEqual([arrival(3, 1), ranked[Math.min(i, j)], arrival(5, 2)]);
      expect(addArrival(row, SLOT, 'W', ranked[j]!)).toBe(false);
    }
  });

  it('says when a scheduled day is new, and keeps one across two services', () => {
    const row = emptyDaysRow();
    expect(addScheduled(row, SLOT, 'W', 31)).toBe(true);
    expect(addScheduled(row, SLOT, 'W', 31)).toBe(false);
    expect(addScheduled(row, SLOT, 'B', 31)).toBe(true);
    expect(addScheduled(row, SLOT, 'W', 1)).toBe(true);
    // An arrival already held still notes a second service on its date.
    expect(addArrival(row, SLOT, 'W', arrival(1, 5))).toBe(true);
    expect(addArrival(row, SLOT, 'C', arrival(1, 5))).toBe(true);
    expect([...read(saved(row)).services].sort(([a], [b]) => a - b)).toEqual([[1, 'C'], [31, 'B']]);
  });
});

describe('arrival history by day: same answers as before', () => {
  const next = random(20261225), events: ArrivalEvent[] = [];
  // 80 days over four months and the November clock change, with some days not measured.
  for (let i = 0; i < 80; i++) if (next() < 0.8)
    events.push(event(addDays('20261025', i), Math.floor(next() * 3000) - 900, next() < 0.5 ? 0 : Math.floor(next() * 60), 420, next() < 0.7 ? Math.floor(next() * 1800) : undefined));

  it('builds the same histogram, records and dates for all three day types, whatever the order', () => {
    const orders = [events, [...events].reverse(), [...events].sort((a, b) => a.delaySeconds - b.delaySeconds)];
    for (const order of orders) for (const dayType of ['weekday', 'saturday', 'sunday'] as const) {
      const cell = cellFromDays(months(byDay(order)), key(dayType), typeOf, NY), old = oldCell(events, dayType);
      expect(cell).toEqual(old);
      expect(summarize(cell as ConfidenceCell, key(dayType), 'x')).toEqual(summarize(old, key(dayType), 'x'));
    }
    expect(oldCell(events, 'weekday')!.c.filter(Boolean).length).toBeGreaterThan(10);
  });

  it('shows a planted wrong delay, and two days with their delays exchanged', () => {
    const weekdays = events.filter(e => e.key.dayType === 'weekday');
    const one = weekdays.find(e => e.delaySeconds > 0 && e.delaySeconds < 900)!;
    const wrong = events.map(e => e === one ? event(e.serviceDate, e.delaySeconds + 60, e.schedSecond!, 420, e.windowSeconds) : e);
    expect(cellFromDays(months(byDay(wrong)), key('weekday'), typeOf, NY)).not.toEqual(oldCell(events, 'weekday'));
    // Middle delays, so the histogram and all three records stay the same: only the day-by-day entries can tell.
    const byDelay = [...weekdays].sort((a, b) => a.delaySeconds - b.delaySeconds), [a, b] = [byDelay.at(-6)!, byDelay.at(-5)!];
    const swapped = events.map(e => e === a ? { ...event(e.serviceDate, b.delaySeconds, e.schedSecond!, 420, e.windowSeconds) }
      : e === b ? { ...event(e.serviceDate, a.delaySeconds, e.schedSecond!, 420, e.windowSeconds) } : e);
    expect(cellFromDays(months(byDay(swapped)), key('weekday'), typeOf, NY)).toEqual(oldCell(events, 'weekday'));
    expect(months(byDay(swapped))).not.toEqual(months(byDay(events)));
  });

  it('moves a date to its corrected day type without changing the history', () => {
    const christmasEve = event('20261224', 120, 0), rows = byDay([christmasEve]);
    expect(cellFromDays(months(rows), key('weekday'), () => 'sunday', NY)).toBeUndefined();
    expect(cellFromDays(months(rows), key('weekday'), typeOf, NY)).toEqual(oldCell([christmasEve], 'weekday'));
    expect(cellFromDays(months(rows), key('weekday'), () => undefined, NY)).toBe('unavailable');
  });

  it('keeps the clock time right after midnight on the last day of a month and on both clock changes', () => {
    for (const [date, minute, iso] of [['20261130', 1450, '2026-12-01T00:11:30-05:00'], ['20261101', 420, '2026-11-01T07:01:30-05:00'], ['20270314', 420, '2027-03-14T07:01:30-04:00']] as const) {
      const e = event(date, 60, 30, minute), rows = byDay([e]);
      expect(rows[0]![0]).toBe(date.slice(0, 6));
      const cell = cellFromDays(months(rows, `${minute}|1`), key(weekdayType(date), minute), typeOf, NY) as ConfidenceCell;
      expect(cell.w).toEqual([60, date, Date.parse(iso)]);
    }
  });

  it('takes the service and scheduled second from the schedule, and the method from the evidence', () => {
    const copy = structuredClone(ds), trip = copy.trips.find(t => t.id === 'T1')!;
    trip.times[0] = 7 * 3600 + 45;
    const observedAt = Date.parse('2026-11-04T07:02:00-05:00'), seen = { tripInstanceId: 'T1@20261104', stopId: '1', stopIndex: 0, observedAt, notBefore: observedAt - 30_000 };
    const { events: [bus, gps] } = arrivalEvents(copy, [{ ...seen, how: 'stop-call' }, { ...seen, how: 'at-stop' }]);
    expect(dayArrivalOf(bus!)).toEqual({ slot: SLOT, service: trip.serviceId, arrival: { day: 4, method: 's', second: 45, delaySeconds: 75, gapSeconds: 30 } });
    expect(dayArrivalOf(gps!)!.arrival.method).toBe('g');
    expect(dayArrivalOf({ ...bus! })).toBeUndefined();
  });
});

describe('scheduled days', () => {
  /** Every weekday from Nov 2 to Dec 25 scheduled; measured on the given dates. */
  const history = (measured: string[], scheduled = (date: string) => weekdayType(date) === 'weekday') => {
    const rows = new Map<string, DaysRow>();
    for (let date = '20261102'; date <= '20261225'; date = addDays(date, 1)) {
      const month = date.slice(0, 6), row = rows.get(month) ?? emptyDaysRow();
      rows.set(month, row);
      if (scheduled(date)) addScheduled(row, SLOT, SERVICE[weekdayType(date)], +date.slice(6));
      if (measured.includes(date)) addArrival(row, SLOT, SERVICE[weekdayType(date)], arrival(+date.slice(6), 0));
    }
    return [...rows].map(([month, row]) => read(saved(row), month));
  };
  const span = { since: '20261109', to: '20261225', missing: [] as string[] };

  it('counts measured and scheduled dates of the day type from the first covered date', () => {
    expect(scheduledDays(history(['20261106', '20261109', '20261225']), 'weekday', typeOf, span)).toEqual({ measured: 2, scheduled: 35, from: '20261109', to: '20261225' });
    expect(scheduledDays(history([]), 'saturday', typeOf, span)).toBeUndefined();
  });

  it('counts only Fridays for a Friday trip, and a holiday under the service that ran', () => {
    const fridays = history(['20261211'], date => (Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6)) / 86_400_000 + 4) % 7 === 5);
    expect(scheduledDays(fridays, 'weekday', typeOf, span)).toMatchObject({ measured: 1, scheduled: 7 });
    const sundayOnChristmas = (date: string, service: string) => date === '20261225' ? 'sunday' : typeOf(date, service);
    expect(scheduledDays(fridays, 'weekday', sundayOnChristmas, span)).toMatchObject({ scheduled: 6 });
    expect(scheduledDays(fridays, 'sunday', sundayOnChristmas, span)).toMatchObject({ measured: 0, scheduled: 1 });
  });

  it('looks back 60 dates and starts after the newest date without a schedule', () => {
    const all = history([]);
    expect(scheduledDays(all, 'weekday', typeOf, { since: '20260101', to: '20261225', missing: ['20261016'] })?.from).toBe('20261027');
    expect(scheduledDays(all, 'weekday', typeOf, { ...span, missing: ['20261215', '20261210'] })).toEqual({ measured: 0, scheduled: 8, from: '20261216', to: '20261225' });
    expect(scheduledDays(all, 'weekday', typeOf, { ...span, missing: ['20261225'] })).toBeUndefined();
    expect(scheduledDays(all, 'weekday', () => undefined, span)).toBeUndefined();
  });
});
