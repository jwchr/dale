import { describe, expect, it } from 'vitest';
import { addToCell, alreadyCounted, arrivalEvents, bucketIndex, confidenceKeyFor, confidenceQueryString, dayTypeOf, deriveArrivals, parseConfidenceAnswer, parseConfidenceQuery, poolCells, summarize, BUCKET_COUNT, MIN_CONFIDENCE_SAMPLES,
  type ArrivalEvent, type ConfidenceCell, type ConfidenceKey } from '../../src/domain/arrivalConfidence';
import { MIN_HISTORY } from '../../src/domain/etaBacktest';
import type { VehicleObservation } from '../../src/domain/lock';
import type { ServiceCalendar } from '../../src/domain/types';
import { liveDataset as ds } from '../helpers/liveBus';

// Synthetic only. T1 (route 165) is scheduled at stop "1" at 7:00 AM and stop "3" at 7:40 AM on weekdays.
const at = (date: string, hhmmss: string) => Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T${hhmmss}-05:00`);
const stopped = (trip: string, observedAt: number, stopIndex: number, stopId: string, patch: Partial<VehicleObservation> = {}): VehicleObservation =>
  ({ tripInstanceId: trip, vehicleId: 'SECRET-BUS-4417', observedAt, lat: 40.912345, lon: -74.054321, stopCall: { status: 'stopped_at', stopId, stopIndex }, ...patch });
const moving = (trip: string, observedAt: number): VehicleObservation => ({ tripInstanceId: trip, vehicleId: 'SECRET-BUS-4417', observedAt, lat: 40.9, lon: -74.05 });
const key: ConfidenceKey = { route: '165', direction: 0, stopId: '1', schedMinute: 7 * 60, dayType: 'weekday' };
const event = (serviceDate: string, delaySeconds: number, arrivedAt = at(serviceDate, '07:00:00') + delaySeconds * 1000): ArrivalEvent =>
  ({ key, serviceDate, arrivedAt, delaySeconds });
const fill = (events: ArrivalEvent[]) => events.reduce<ConfidenceCell | undefined>((cell, e) => addToCell(cell, e), undefined)!;
const WEEKDAYS = ['20261102', '20261103', '20261104', '20261105', '20261106', '20261109', '20261110'];
const trip = ds.trips.find(t => t.id === 'T1')!;
const pattern = ds.patterns.find(p => p.id === trip.patternId)!;
const route = ds.routes.find(r => r.id === pattern.routeId)!;
const serviceDate = '20261104';
const scheduledAt = at(serviceDate, '07:00:00');
const departure = { tripId: trip.id, serviceDate, route, pattern, stopIndex: 0 };
const observation = { tripInstanceId: 'T1@20261104', observedAt: scheduledAt, stopId: '1', stopIndex: 0 };
const withTripTimes = (times: number[]) => ({ ...ds, trips: ds.trips.map(t => t === trip ? { ...t, times } : t) });
const gpsFixture = () => {
  const copy = structuredClone(ds);
  copy.trips.find(t => t.id === trip.id)!.estimated = [];
  for (const stop of copy.stops) {
    stop.lat = 40;
    stop.lon = -74 + Number(stop.id) / 100;
  }
  return copy;
};
const gpsFix = (time: number, lon: number) => ({ ...moving(observation.tripInstanceId, time), lat: 40, lon });

describe('GPS stop passes across schedules (Codex review on #383)', () => {
  it('carries both sides of a GPS bracket and leaves both absent without an earlier fix', () => {
    const copy = structuredClone(ds);
    copy.trips.find(trip => trip.id === 'T1')!.estimated = [];
    for (const stop of copy.stops) {
      stop.lat = 40;
      stop.lon = -74 + Number(stop.id) / 100;
    }
    const start = at('20261104', '07:10:00');
    const fix = (offsetMs: number, lon: number): VehicleObservation =>
      ({ ...moving('T1@20261104', start + offsetMs), lat: 40, lon });
    const earlier = fix(0, -73.982), atStop = fix(61_000, -73.98), later = fix(91_000, -73.976);

    const between = deriveArrivals(copy, [earlier, later]).events;
    expect(between).toHaveLength(1);
    expect(between[0]).toMatchObject({ arrivedAt: start + 30_333, windowSeconds: 30, lateSeconds: 61 });
    const stopped = deriveArrivals(copy, [earlier, atStop]).events;
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({ arrivedAt: start + 61_000, windowSeconds: 61 });
    expect(stopped[0]).not.toHaveProperty('lateSeconds');
    const unbounded = deriveArrivals(copy, [atStop]).events;
    expect(unbounded).toHaveLength(1);
    expect(unbounded[0]).not.toHaveProperty('windowSeconds');
    expect(unbounded[0]).not.toHaveProperty('lateSeconds');
  });

  it('supplies exact offline join keys through the observer without adding them to the Worker result', () => {
    const copy = gpsFixture(), start = at('20261104', '07:39:30');
    const samples = [gpsFix(start, -73.982), gpsFix(start + 91_000, -73.976)];
    const baseline = deriveArrivals(copy, samples);
    const seen: unknown[] = [];
    const result = deriveArrivals(copy, samples, {}, {}, (event, observed, scheduled) => seen.push({ event, observed, scheduled }));
    expect(seen).toEqual([{ event: result.events[0], observed: expect.objectContaining({ tripInstanceId: observation.tripInstanceId,
      stopIndex: 1, notBefore: start, notAfter: start + 91_000 }), scheduled: expect.any(Number) }]);
    expect(JSON.stringify(result.events)).toBe(JSON.stringify(baseline.events));
    expect(result.events[0]).not.toHaveProperty('tripInstanceId');
    expect(result.events[0]).not.toHaveProperty('stopIndex');
  });

  it('a carried GPS position is never read against a schedule with a different stop sequence', () => {
    // A stationary bus between stops 1 and 2. The next schedule inserts stop 0 before stop 1, so the old
    // position (about 0.5) would land before stop 1 on the new line and the same spot two minutes later
    // would bracket stop 1 as an invented arrival.
    const bus = (observedAt: number): VehicleObservation => ({ tripInstanceId: 'T1@20261104', vehicleId: 'bus', observedAt, lat: 40.875, lon: -74.0425 });
    const t0 = at('20261104', '07:05:00');
    const first = deriveArrivals(ds, [bus(t0)]);
    expect(Object.keys(first.gps)).toHaveLength(1);
    const p1 = ds.patterns.find((p) => p.id === 'P1')!;
    const inserted = { ...ds, stops: [...ds.stops, { id: '0', name: 'Inserted stop', lat: 40.89, lon: -74.05 }],
      patterns: ds.patterns.map((p) => p.id === 'P1' ? { ...p, stopIds: ['0', ...p1.stopIds] } : p),
      trips: ds.trips.map((t) => t.patternId === 'P1' ? { ...t, times: [t.times[0]! - 120, ...t.times], ...(t.arrivals ? { arrivals: [null, ...t.arrivals] } : {}) } : t) };
    const second = deriveArrivals(inserted, [bus(t0 + 2 * 60_000)], {}, first.gps);
    expect(second.events).toEqual([]);
    expect(second.skipped).toEqual({});
    // Same schedule: the carry still applies, so a real move past stop 2 counts.
    const moved = deriveArrivals(ds, [{ ...bus(t0 + 2 * 60_000), lat: 40.865, lon: -74.0375 }], {}, first.gps);
    // (The fixture's time at stop 2 is a build estimate, so the derived pass is skipped for that reason.)
    expect(moved.skipped).toEqual({ 'estimated-time': 1 });
  });
});

describe('arrival confidence buckets', () => {
  it('puts early, on-time, late and overflow delays in the right one-minute bucket', () => {
    expect(BUCKET_COUNT).toBe(32);
    expect([-3600, -601, -600, -61, -60, -1, 0, 59, 60, 299, 300, 1199, 1200, 10_800].map(bucketIndex))
      .toEqual([0, 0, 1, 9, 10, 10, 11, 11, 12, 15, 16, 30, 31, 31]);
  });
  it('summarizes one- and five-minute shares, records and uncertainty from the same counts', () => {
    const cell = fill([event(WEEKDAYS[0]!, -700), event(WEEKDAYS[1]!, -30), event(WEEKDAYS[2]!, 0), event(WEEKDAYS[3]!, 240),
      { ...event(WEEKDAYS[4]!, 310), windowSeconds: 30 }, { ...event(WEEKDAYS[5]!, 1260), windowSeconds: 50 }]);
    const answer = summarize(cell, key, 'synthetic');
    expect(answer).toMatchObject({ state: 'ready', scope: 'trip' });
    if (answer.state !== 'ready' || answer.scope !== 'trip') return;
    expect(answer.samples).toBe(6);
    expect(answer.oneMinute).toHaveLength(32);
    expect(answer.oneMinute[0]).toEqual({ fromMinute: null, toMinute: -10, count: 1 });
    expect(answer.oneMinute.find((b) => b.fromMinute === -1)).toEqual({ fromMinute: -1, toMinute: 0, count: 1 });
    expect(answer.oneMinute[31]).toEqual({ fromMinute: 20, toMinute: null, count: 1 });
    expect(answer.fiveMinute.map((b) => [b.fromMinute, b.count])).toEqual([[null, 1], [-10, 0], [-5, 1], [0, 2], [5, 1], [10, 0], [15, 0], [20, 1]]);
    expect(answer.oneMinute.reduce((a, b) => a + b.count, 0)).toBe(6);
    expect(answer.fiveMinute.reduce((a, b) => a + b.count, 0)).toBe(6);
    expect(answer.worst).toMatchObject({ minutes: 21, delaySeconds: 1260, serviceDate: '2026-11-09' });
    expect(answer.best).toMatchObject({ minutes: 0, delaySeconds: 0, serviceDate: '2026-11-04' });
    expect(answer.earliest).toMatchObject({ minutes: -11, delaySeconds: -700, serviceDate: '2026-11-02' });
    expect(answer.worst.arrivedAt).toBe(at('20261109', '07:21:00'));
    expect(answer).toMatchObject({ firstServiceDate: '2026-11-02', lastServiceDate: '2026-11-09', query: { scheduled: '07:00', dayType: 'weekday' },
      uncertainty: { boundedSamples: 2, meanWindowSeconds: 40 }, measurement: 'stop-sample-or-gps-estimate' });
  });
  it('answers insufficient below the backtest minimum, with no histogram or record', () => {
    expect(MIN_CONFIDENCE_SAMPLES).toBe(MIN_HISTORY);
    expect(MIN_CONFIDENCE_SAMPLES).toBe(5);
    expect(summarize(undefined, key, 'synthetic')).toEqual({ v: 1, state: 'insufficient', samples: 0, minimumSamples: 5,
      query: { route: '165', direction: 0, stopId: '1', scheduled: '07:00', dayType: 'weekday' } });
    const four = summarize(fill(WEEKDAYS.slice(0, 4).map((d) => event(d, 60))), key, 'synthetic');
    expect(four).toMatchObject({ state: 'insufficient', samples: 4 });
    expect(four).not.toHaveProperty('worst');
    expect(summarize(fill(WEEKDAYS.slice(0, 5).map((d) => event(d, 60))), key, 'synthetic').state).toBe('ready');
  });
  it('counts a service date once and gives the same records in any order', () => {
    const events = [event(WEEKDAYS[0]!, 120), event(WEEKDAYS[1]!, 120), event(WEEKDAYS[2]!, -120), event(WEEKDAYS[3]!, 120), event(WEEKDAYS[4]!, 900)];
    const cell = fill(events);
    expect(addToCell(cell, event(WEEKDAYS[0]!, 1500))).toBe(cell);
    expect(alreadyCounted(cell, WEEKDAYS[0]!)).toBe(true);
    expect(alreadyCounted(cell, WEEKDAYS[6]!)).toBe(false);
    expect(fill([...events].reverse())).toEqual(cell);
    expect(cell.b[1]).toBe(WEEKDAYS[0]);
  });
});

describe('scheduled match and day type', () => {
  it('uses the schedule calendar: weekday flags, holiday-only dates, a dates-only majority, else the date', () => {
    const cal = (days: boolean[], added: string[] = []): ServiceCalendar => ({ days: days as ServiceCalendar['days'], start: '20261101', end: '20270430', added, removed: [] });
    expect(dayTypeOf(ds.calendars.WK!, '20261104')).toBe('weekday');
    expect(dayTypeOf(ds.calendars.HOL!, '20261126')).toBe('sunday');
    expect(dayTypeOf(cal([false, false, false, false, false, true, false]), '20261107')).toBe('saturday');
    expect(dayTypeOf(cal([false, false, false, false, false, false, false], ['20261102', '20261103', '20261104', '20261108']), '20261108')).toBe('weekday');
    expect(dayTypeOf(cal([false, false, false, false, false, false, false], ['20261101', '20261108', '20261115', '20261126']), '20261126')).toBe('sunday');
    expect(dayTypeOf(cal([true, true, true, true, true, true, true]), '20261107')).toBe('saturday');
  });
  it('keeps the days around a holiday on their own weekday, and the holiday itself on Sunday', () => {
    const only = (...added: string[]): ServiceCalendar => ({ days: [false, false, false, false, false, false, false], start: '99999999', end: '00000000', added, removed: [] });
    expect(dayTypeOf(only('20261224'), '20261224')).toBe('weekday');
    expect(dayTypeOf(only('20261231'), '20261231')).toBe('weekday');
    expect(dayTypeOf(only('20261224', '20261231'), '20261231')).toBe('weekday');
    expect(dayTypeOf(only('20261226'), '20261226')).toBe('saturday');
    // Christmas 2026 is a Friday, so it is also "the Friday before New Year's": still the holiday.
    expect(dayTypeOf(only('20261225'), '20261225')).toBe('sunday');
    // New Year's Day runs Saturday service (NJ Transit's holiday table), unlike Thanksgiving and Christmas.
    expect(dayTypeOf(only('20270101'), '20270101')).toBe('saturday');
    expect(dayTypeOf(only('20261225', '20270101'), '20261225')).toBe('sunday');
  });
  it('matches arrivals to NJ Transit scheduled times only, and counts every exclusion', () => {
    const base = { stopIndex: 0, stopId: '1' };
    const copy = structuredClone(ds);
    copy.routes.push({ id: '99', shortName: '999', longName: 'Elsewhere' });
    copy.patterns.push({ id: 'P9', routeId: '99', directionId: 0, headsign: 'x', stopIds: ['1'] });
    copy.trips.push({ id: 'T9', patternId: 'P9', serviceId: 'WK', times: [25200] });
    const { events, skipped } = arrivalEvents(copy, [
      { tripInstanceId: 'T1@20261104', observedAt: at('20261104', '07:02:30'), ...base, notBefore: at('20261104', '07:02:00') },
      { tripInstanceId: 'T2@20261104', observedAt: Date.parse('2026-11-05T05:15:00Z'), ...base },
      { tripInstanceId: 'T1@20261104', observedAt: at('20261104', '07:20:00'), stopIndex: 1, stopId: '2' },
      { tripInstanceId: 'T9@20261104', observedAt: at('20261104', '07:00:00'), ...base },
      { tripInstanceId: 'T1@20261104', observedAt: at('20261104', '07:00:00'), stopIndex: 0, stopId: '3' },
      { tripInstanceId: 'T1@20261126', observedAt: at('20261126', '07:00:00'), ...base },
      { tripInstanceId: 'T1@20261104', observedAt: at('20261104', '11:00:00'), stopIndex: 2, stopId: '3' },
      { tripInstanceId: 'NOPE@20261104', observedAt: 1, ...base },
    ]);
    expect(events).toEqual([
      { key, serviceDate: '20261104', arrivedAt: at('20261104', '07:02:30'), delaySeconds: 150, windowSeconds: 30 },
      { key: { ...key, schedMinute: 24 * 60 + 10 }, serviceDate: '20261104', arrivedAt: Date.parse('2026-11-05T05:15:00Z'), delaySeconds: 300 },
    ]);
    expect(skipped).toEqual({ 'estimated-time': 1, 'outside-corridor': 1, 'stop-mismatch': 1, 'inactive-date': 1, 'implausible-delay': 1, 'unknown-trip': 1 });
  });
  it('clamps a negative late window to zero and keeps the earlier-window eligibility rule', () => {
    const observedAt = at('20261104', '07:02:30');
    const arrival = { tripInstanceId: 'T1@20261104', stopIndex: 0, stopId: '1', observedAt, notAfter: observedAt - 2000 };
    const { events } = arrivalEvents(ds, [
      { ...arrival, notBefore: observedAt },
      { ...arrival, notBefore: observedAt + 2000 },
    ]);
    expect(events[0]).toMatchObject({ windowSeconds: 0, lateSeconds: 0 });
    expect(events[1]).not.toHaveProperty('windowSeconds');
    expect(events[1]).not.toHaveProperty('lateSeconds');
  });
  it('reuses the backtest arrival rule: the first stopped sample counts, and a bus still stopped across folds counts once', () => {
    const trip = 'T1@20261104';
    const first = deriveArrivals(ds, [moving(trip, at('20261104', '06:58:00')), stopped(trip, at('20261104', '06:59:30'), 0, '1'), stopped(trip, at('20261104', '07:00:00'), 0, '1')]);
    expect(first.events).toHaveLength(1);
    expect(first.events[0]).toMatchObject({ delaySeconds: -30 });
    expect(first.events[0]).not.toHaveProperty('windowSeconds');
    // Next fold: still stopped at stop 1 (not new), then first seen stopped at stop 3.
    const second = deriveArrivals(ds, [stopped(trip, at('20261104', '07:01:00'), 0, '1'), moving(trip, at('20261104', '07:30:00')), stopped(trip, at('20261104', '07:41:00'), 2, '3')], first.continuity);
    expect(second.events).toEqual([{ key: { ...key, stopId: '3', schedMinute: 460 }, serviceDate: '20261104', arrivedAt: at('20261104', '07:41:00'), delaySeconds: 60, windowSeconds: 2400 }]);
    // A position without a stop call never becomes an arrival.
    expect(deriveArrivals(ds, [moving(trip, at('20261104', '07:00:00'))]).events).toEqual([]);
  });
});

describe('same-hour confidence', () => {
  const overnight = { ...key, schedMinute: 1450 };
  const exact = fill([event(WEEKDAYS[0]!, 300), { ...event(WEEKDAYS[1]!, -120), windowSeconds: 30 }, event(WEEKDAYS[2]!, 300)]);
  const neighbor = fill([event(WEEKDAYS[1]!, 120), event(WEEKDAYS[3]!, -120), { ...event(WEEKDAYS[4]!, 300), windowSeconds: 50 }]);
  const otherStop = fill(WEEKDAYS.map((date) => event(date, 1200)));
  const empty = { ...otherStop, c: Array<number>(BUCKET_COUNT).fill(0) };
  const row = { '1450|1': exact, '1470|1': neighbor, '1475|3': otherStop, '1476|11': otherStop, '1480|1': empty, '1485|1': otherStop };

  it('combines buckets, bounds and windows (never records) in either order without mutating either cell', () => {
    const before = structuredClone(row);
    const reverse = Object.fromEntries(Object.entries(row).reverse());
    const pool = poolCells(row, key.stopId)!;
    expect(poolCells(reverse, key.stopId)).toEqual(pool);
    expect(row).toEqual(before);
    expect(pool).toMatchObject({ f: WEEKDAYS[0], l: WEEKDAYS[4], u: [2, 80] });
    for (const recordField of ['w', 'b', 'e']) expect(pool).not.toHaveProperty(recordField);
    const expectedBuckets = Array<number>(BUCKET_COUNT).fill(0);
    expectedBuckets[9] = 2; expectedBuckets[13] = 1; expectedBuckets[16] = 3;
    expect(pool.c).toEqual(expectedBuckets);
    expect(poolCells({ '1475|3': otherStop, '1480|1': empty }, '1')).toBeUndefined();
    const answer = summarize(exact, overnight, 'synthetic', row);
    expect(answer).toMatchObject({ scope: 'hour', state: 'ready', samples: 6, days: 5, hour: 24,
      firstServiceDate: '2026-11-02', lastServiceDate: '2026-11-06', uncertainty: { boundedSamples: 2, meanWindowSeconds: 40 } });
    expect(answer).toEqual(summarize(undefined, overnight, 'synthetic', reverse));
    for (const privateField of ['worst', 'best', 'earliest', 'trips']) expect(answer).not.toHaveProperty(privateField);
  });

  it('gives the same pool in either order when separate trips tie on both delay and observed time', () => {
    const time = at(WEEKDAYS[1]!, '07:00:00');
    const a = fill([event(WEEKDAYS[1]!, -60, time)]), b = fill([event(WEEKDAYS[1]!, 60, time)]);
    expect(poolCells({ '430|1': a, '432|1': b }, '1')).toEqual(poolCells({ '432|1': b, '430|1': a }, '1'));
  });

  it('requires five distinct dates, leaving the exact count if five buses ran on one date or dates overlap', () => {
    const saturday = { ...key, dayType: 'saturday' as const };
    const oneDay = fill([event('20261107', 60)]);
    const fiveTrips = Object.fromEntries([420, 430, 440, 450, 460].map((minute) => [`${minute}|1`, oneDay]));
    expect(summarize(oneDay, saturday, 'synthetic', fiveTrips)).toEqual(summarize(oneDay, saturday, 'synthetic'));
    const overlap = fill([event(WEEKDAYS[0]!, 60), event(WEEKDAYS[1]!, 60), event(WEEKDAYS[3]!, 60)]);
    expect(summarize(exact, overnight, 'synthetic', { ...row, '1470|1': overlap })).toEqual(summarize(exact, overnight, 'synthetic'));
    expect(summarize(exact, overnight, 'synthetic')).toMatchObject({ state: 'insufficient', samples: 3 });
  });

  it('uses only the exact trip once it reaches the minimum, and never pools without an opted-in row', () => {
    const enough = fill(WEEKDAYS.slice(0, 5).map((date) => event(date, 0)));
    const trip = summarize(enough, overnight, 'synthetic');
    expect(trip).toMatchObject({ state: 'ready', scope: 'trip', samples: 5 });
    expect(summarize(enough, overnight, 'synthetic', { ...row, '1450|1': enough })).toEqual(trip);
    expect(summarize(undefined, overnight, 'synthetic')).toMatchObject({ state: 'insufficient', samples: 0 });
  });

  it('uses one readiness test: a cell counted ready on its own is never pooled, even if its dates look short', () => {
    // Defensive (Neon plan review P2-1): addToCell keeps one arrival per date, but a hand-built cell
    // with 6 arrivals on 3 dates must still be either exact-ready or pooled, never both.
    const threeDays = fill([event(WEEKDAYS[0]!, 0), event(WEEKDAYS[1]!, 0), event(WEEKDAYS[2]!, 0)]);
    const first = threeDays.c.findIndex((n) => n > 0);
    const odd = { ...threeDays, c: threeDays.c.map((n, i) => (i === first ? n + 3 : n)) };
    const cells = { '1450|1': odd, '1470|1': neighbor };
    expect(summarize(odd, overnight, 'synthetic', cells)).toMatchObject({ state: 'ready', scope: 'trip', samples: 6 });
    expect(poolCells(cells, '1')).toEqual({ c: neighbor.c, d: neighbor.d, f: neighbor.f, l: neighbor.l, u: neighbor.u });
  });

  it('never uses a sibling that independently qualifies, even if it would supply missing days', () => {
    const readySibling = fill(WEEKDAYS.slice(1, 6).map((date) => event(date, 1200)));
    const cells = { '1450|1': exact, '1460|1': readySibling };
    expect(poolCells(cells, '1')).toEqual({ c: exact.c, d: exact.d, f: exact.f, l: exact.l, u: exact.u });
    expect(summarize(exact, overnight, 'synthetic', cells)).toEqual(summarize(exact, overnight, 'synthetic'));
  });
});

describe('arrival confidence query and privacy', () => {
  const q = (s: string) => parseConfidenceQuery(new URLSearchParams(s), ds);
  it('accepts exactly route, stop, dir, sched and day', () => {
    expect(q('route=165&stop=1&dir=0&sched=07:00&day=weekday')).toEqual(key);
    expect(q('route=165T&stop=3&dir=0&sched=24:10&day=sunday')).toEqual({ route: '165T', direction: 0, stopId: '3', schedMinute: 1450, dayType: 'sunday' });
    for (const bad of ['', 'route=165&stop=1&dir=0&sched=07:00', 'route=165&stop=1&dir=0&sched=07:00&day=weekday&x=1',
      'route=165&route=165&stop=1&dir=0&sched=07:00&day=weekday', 'route=999&stop=1&dir=0&sched=07:00&day=weekday',
      'route=165&stop=1&dir=1&sched=07:00&day=weekday', 'route=165&stop=1&dir=2&sched=07:00&day=weekday',
      'route=165&stop=1&dir=0&sched=48:00&day=weekday', 'route=165&stop=1&dir=0&sched=7:00&day=weekday', 'route=165&stop=1&dir=0&sched=07:60&day=weekday',
      'route=165&stop=1&dir=0&sched=07:00&day=holiday', 'route=165T&stop=2&dir=0&sched=07:00&day=weekday', 'route=165&stop=nope&dir=0&sched=07:00&day=weekday',
      'route=165&stop=__proto__&dir=0&sched=07:00&day=weekday'])
      expect(q(bad), bad).toBeUndefined();
  });
  it('allows only the optional trailing pool=hour, preserving the exact query by default', () => {
    const query = confidenceQueryString(key);
    expect(confidenceQueryString(key, true)).toBe(`${query}&pool=hour`);
    expect(q(`${query}&pool=hour`)).toEqual({ ...key, pool: true });
    for (const extra of ['pool=trip', 'pool=', 'pool=HOUR', 'pool=hour&pool=hour', 'pool=hour&vehicle=1', 'scope=hour'])
      expect(q(`${query}&${extra}`), extra).toBeUndefined();
    expect(q(`pool=hour&${query}`)).toBeUndefined();
  });
  it('never carries a vehicle id, coordinate or trip id into stored cells or answers', () => {
    const trip = 'T1@20261104', samples: VehicleObservation[] = [];
    for (const date of WEEKDAYS) samples.push(moving(`T1@${date}`, at(date, '06:58:00')), stopped(`T1@${date}`, at(date, '07:03:00'), 0, '1'));
    const { events, continuity } = deriveArrivals(ds, samples);
    const cell = fill(events), answer = summarize(cell, key, 'synthetic');
    const pooled = summarize(undefined, key, 'synthetic', { '421|1': fill(events.slice(0, 3)), '422|1': fill(events.slice(3)) });
    expect(answer.state).toBe('ready');
    expect(pooled).toMatchObject({ state: 'ready', scope: 'hour' });
    const text = JSON.stringify([events, cell, answer, pooled]);
    for (const secret of ['SECRET-BUS', '40.9', '-74.05', 'lat', 'lon', 'vehicle', trip, 'T1@']) expect(text).not.toContain(secret);
    expect(JSON.stringify(continuity)).not.toMatch(/SECRET|40\.9|74\.05/);
    const allowed = new Set(['v', 'state', 'samples', 'minimumSamples', 'query', 'route', 'direction', 'stopId', 'scheduled', 'dayType', 'measurement', 'source',
      'firstServiceDate', 'lastServiceDate', 'oneMinute', 'fiveMinute', 'fromMinute', 'toMinute', 'count', 'worst', 'best', 'earliest', 'minutes', 'delaySeconds',
      'serviceDate', 'arrivedAt', 'uncertainty', 'boundedSamples', 'meanWindowSeconds', 'scope', 'days', 'hour']);
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { expect(allowed.has(k), k).toBe(true); walk(v); }
    };
    walk(answer);
    walk(pooled);
  });
});

describe('countable arrival boundaries', () => {
  it('counts the one-hour-early and three-hours-late limits and skips one second beyond either limit', () => {
    const result = arrivalEvents(ds, [-3601, -3600, 10_800, 10_801].map(delay =>
      ({ ...observation, observedAt: scheduledAt + delay * 1000 })));
    expect(result.events.map(e => e.delaySeconds)).toEqual([-3600, 10_800]);
    expect(result.skipped).toEqual({ 'implausible-delay': 2 });
  });

  it('keeps on-time arrivals at the date storage limits and excludes dates outside them', () => {
    const copy = structuredClone(ds);
    copy.calendars[trip.serviceId] = {
      days: [true, true, true, true, true, true, true], start: '20250101', end: '21361231', added: [], removed: [],
    };
    const result = arrivalEvents(copy, [
      ['20251231', '2025-12-31T07:00:00-05:00'],
      ['20260101', '2026-01-01T07:00:00-05:00'],
      ['21350708', '2135-07-08T07:00:00-04:00'],
      ['21350709', '2135-07-09T07:00:00-04:00'],
    ].map(([date, timestamp]) => ({
      ...observation, tripInstanceId: `T1@${date}`, observedAt: Date.parse(timestamp!),
    })));
    expect(result.events.map(({ serviceDate, delaySeconds }) => [serviceDate, delaySeconds]))
      .toEqual([['20260101', 0], ['21350708', 0]]);
    expect(result.skipped).toEqual({ 'implausible-delay': 2 });
  });

  it('leaves out trips NJ Transit named wrongly: the Oradell garage on Christmas Day 2026 only', () => {
    const counted = (serviceId: string, day: string) => {
      const copy = structuredClone(ds);
      copy.calendars[serviceId] = { days: [true, true, true, true, true, true, true], start: '20260101', end: '20271231', added: [], removed: [] };
      copy.trips.find(t => t.id === 'T1')!.serviceId = serviceId;
      return arrivalEvents(copy, [{ ...observation, tripInstanceId: `T1@${day}`, observedAt: at(day, '07:00:00') }]).events.length;
    };
    expect(counted('ORADELL-1-WeekDay', '20261225')).toBe(0);
    expect(counted('WESTWOOD-1-WeekDay', '20261225')).toBe(1);
    expect(counted('ORADELL-1-WeekDay', '20261224')).toBe(1);
  });

  it('distinguishes broken trip references from missing calendars and invalid service dates', () => {
    const copy = structuredClone(ds);
    copy.trips.push({ ...trip, id: 'A' }, { ...trip, id: 'NO_PATTERN', patternId: 'missing' },
      { ...trip, id: 'NO_ROUTE', patternId: 'orphan' }, { ...trip, id: 'NO_CAL', serviceId: 'missing' });
    copy.patterns.push({ ...pattern, id: 'orphan', routeId: 'missing' });
    const result = arrivalEvents(copy, [
      'A@20261104', 'T1', 'T1X', '@20261104', 'NO_PATTERN@20261104', 'NO_ROUTE@20261104', 'NO_CAL@20261104', 'T1@20261131',
    ].map(tripInstanceId => ({ ...observation, tripInstanceId })));
    expect(result.events).toEqual([{ ...event(serviceDate, 0), key }]);
    expect(result.skipped).toEqual({ 'unknown-trip': 5, 'inactive-date': 2 });
  });

  it.each([
    { times: [], reason: 'missing time' },
    { times: [NaN], reason: 'nonfinite time' },
    { times: [25_200.5], reason: 'fractional seconds' },
    { times: [-1], reason: 'before service midnight' },
    { times: [172_800], reason: '48:00' },
  ])('omits the arrival and the rider query for $reason', ({ times }) => {
    const copy = withTripTimes(times);
    expect(arrivalEvents(copy, [observation])).toEqual({ events: [], skipped: { 'estimated-time': 1 } });
    expect(confidenceKeyFor(copy, departure)).toBeUndefined();
  });

  it('accepts midnight and 47:59:59 as times on the original service day', () => {
    for (const { seconds, minute, timestamp } of [
      { seconds: 0, minute: 0, timestamp: '2026-11-04T00:00:00-05:00' },
      { seconds: 172_799, minute: 2879, timestamp: '2026-11-05T23:59:59-05:00' },
    ]) {
      const copy = withTripTimes([seconds]);
      const expectedKey = { ...key, schedMinute: minute };
      const observedAt = Date.parse(timestamp);
      expect(arrivalEvents(copy, [{ ...observation, observedAt }])).toEqual({
        events: [{ ...event(serviceDate, 0, observedAt), key: expectedKey }], skipped: {},
      });
      expect(confidenceKeyFor(copy, departure)).toEqual(expectedKey);
    }
  });

  it('omits history for an unknown trip, calendar or stop', () => {
    const missingCalendar = { ...ds, calendars: {} };
    const missingStop = { ...departure, pattern: { ...pattern, stopIds: [] } };
    expect(confidenceKeyFor(ds, { ...departure, tripId: 'missing' })).toBeUndefined();
    expect(confidenceKeyFor(missingCalendar, departure)).toBeUndefined();
    expect(confidenceKeyFor(ds, missingStop)).toBeUndefined();
  });

  it('keeps the arrival evidence and bracket only when they are known', () => {
    const priorOnly = { ...observation, notBefore: scheduledAt - 20_000 };
    const laterOnly = { ...observation, notAfter: scheduledAt + 10_000 };
    const both = { ...priorOnly, how: 'between-fixes' as const, notAfter: scheduledAt + 10_000 };
    const { events } = arrivalEvents(ds, [observation, priorOnly, laterOnly, both]);
    expect(events).toHaveLength(4);
    expect(events[0]).not.toHaveProperty('how');
    expect(events[0]).not.toHaveProperty('windowSeconds');
    expect(events[1]).toHaveProperty('windowSeconds', 20);
    expect(events[2]).not.toHaveProperty('windowSeconds');
    for (const oneSided of events.slice(0, 3)) expect(oneSided).not.toHaveProperty('bracketMs');
    expect(events[3]).toMatchObject({ how: 'between-fixes', bracketMs: 30_000, windowSeconds: 20, lateSeconds: 10 });
  });
});

describe('service-day boundaries', () => {
  it('uses the trip calendar on exceptions and the actual date when there is no majority', () => {
    const calendar = (days: ServiceCalendar['days'], added: string[] = []): ServiceCalendar =>
      ({ days, start: '20260101', end: '20261231', added, removed: [] });
    const noWeeklyService: ServiceCalendar['days'] = [false, false, false, false, false, false, false];
    const cases: { cal: ServiceCalendar; date: string; expected: ConfidenceKey['dayType'] }[] = [
      { cal: calendar([true, true, true, true, true, false, false], ['20261107']), date: '20261107', expected: 'weekday' },
      { cal: calendar([false, false, false, false, false, true, false], ['20261108']), date: '20261108', expected: 'saturday' },
      { cal: calendar([false, false, false, false, false, false, true], ['20261107']), date: '20261107', expected: 'sunday' },
      { cal: calendar(noWeeklyService, ['20261126', '20261107', '20261114']), date: '20261126', expected: 'saturday' },
      { cal: calendar(noWeeklyService, ['20261107', '20261108']), date: '20261107', expected: 'saturday' },
      { cal: calendar(noWeeklyService, ['20261107', '20261108']), date: '20261108', expected: 'sunday' },
      { cal: calendar(noWeeklyService), date: '20261106', expected: 'weekday' },
    ];
    for (const { cal, date, expected } of cases) expect(dayTypeOf(cal, date), date).toBe(expected);
  });
});

describe('continuity through independent batches', () => {
  it('suppresses a repeated stop after an empty batch and a batch for another trip', () => {
    const id = observation.tripInstanceId;
    const first = deriveArrivals(ds, [stopped(id, scheduledAt, 0, '1')]);
    expect(first.events).toHaveLength(1);
    const empty = deriveArrivals(ds, [], first.continuity);
    const middle = deriveArrivals(ds, [stopped('T2@20261104', scheduledAt + 30_000, 0, '1')], empty.continuity);
    const repeated = deriveArrivals(ds, [stopped(id, scheduledAt + 60_000, 0, '1')], middle.continuity);
    expect(repeated.events).toEqual([]);
    expect(repeated.skipped).toEqual({});
  });

  it('keeps the newer stop when an older stop call arrives out of order', () => {
    const id = observation.tripInstanceId;
    const later = at(serviceDate, '07:40:00');
    const first = deriveArrivals(ds, [stopped(id, later, 2, '3')]);
    const outOfOrder = deriveArrivals(ds, [stopped(id, later - 60_000, 0, '1')], first.continuity);
    expect(deriveArrivals(ds, [stopped(id, later + 60_000, 2, '3')], outOfOrder.continuity).events).toEqual([]);
  });

  it('uses a corrected stop call at the same report time when the next batch arrives', () => {
    const id = observation.tripInstanceId;
    const reportedAt = at(serviceDate, '07:40:00');
    const first = deriveArrivals(ds, [stopped(id, reportedAt, 0, '1')]);
    const corrected = deriveArrivals(ds, [stopped(id, reportedAt, 2, '3')], first.continuity);
    expect(corrected.events.map(e => [e.key.stopId, e.delaySeconds])).toEqual([['3', 0]]);
    expect(deriveArrivals(ds, [stopped(id, reportedAt + 60_000, 2, '3')], corrected.continuity).events).toEqual([]);
  });

  it('expires old stop evidence before a substantially later observation', () => {
    const id = observation.tripInstanceId;
    const first = deriveArrivals(ds, [stopped(id, scheduledAt, 0, '1')]);
    const unrelated = deriveArrivals(ds, [moving('T2@20261104', scheduledAt + 31 * 60_000)], first.continuity);
    const arrival = deriveArrivals(ds, [stopped(id, at(serviceDate, '07:40:00'), 2, '3')], unrelated.continuity);
    expect(arrival.events.map(e => [e.key.stopId, e.delaySeconds, e.windowSeconds])).toEqual([['3', 0, undefined]]);
  });

  it('can still bracket an arrival after an intervening batch without a GPS fix for that trip', () => {
    const copy = gpsFixture();
    const earlier = at(serviceDate, '07:10:00');
    const first = deriveArrivals(copy, [gpsFix(earlier, -73.982)]);
    const empty = deriveArrivals(copy, [], first.continuity, first.gps);
    const last = deriveArrivals(copy, [gpsFix(earlier + 91_000, -73.976)], empty.continuity, empty.gps);
    expect(last.events).toHaveLength(1);
    expect(last.events[0]).toMatchObject({ key: { stopId: '2' }, how: 'between-fixes', arrivedAt: earlier + 30_333, bracketMs: 91_000 });
  });

  it('still estimates a stop pass when an invalid timestamp is mixed with out-of-order fixes', () => {
    const earlier = at(serviceDate, '07:10:00');
    const samples = [gpsFix(earlier + 91_000, -73.976), gpsFix(NaN, -73.98), gpsFix(earlier, -73.982)];
    const { events, skipped } = deriveArrivals(gpsFixture(), samples);
    expect(skipped).toEqual({});
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ key: { stopId: '2' }, how: 'between-fixes', arrivedAt: earlier + 30_333, bracketMs: 91_000 });
  });

  it('ignores GPS fixes for trips with missing schedule links or an outside-corridor route', () => {
    const copy = structuredClone(ds);
    copy.routes.push({ ...route, id: 'outside', shortName: '999' });
    copy.patterns.push({ ...pattern, id: 'orphan', routeId: 'missing' }, { ...pattern, id: 'outside', routeId: 'outside' });
    copy.trips.push({ ...trip, id: 'NO_PATTERN', patternId: 'missing' }, { ...trip, id: 'NO_ROUTE', patternId: 'orphan' },
      { ...trip, id: 'OUTSIDE', patternId: 'outside' });
    const atStop = copy.stops.find(s => s.id === '3')!;
    const samples = ['NO_PATTERN', 'NO_ROUTE', 'OUTSIDE'].map(id => ({
      ...moving(`${id}@20261104`, at(serviceDate, '07:40:00')), lat: atStop.lat!, lon: atStop.lon!,
    }));
    expect(deriveArrivals(copy, samples)).toEqual({ events: [], skipped: {}, continuity: {}, gps: {} });
  });
});

describe('distinct days behind a ready answer', () => {
  it('counts overlapping dates once across bitmap boundaries and keeps the two delays in the histogram', () => {
    const first = fill(['20260101', '20260104', '20260105'].map(date => event(date, -1)));
    const later = fill(['20260105', '20260108', '20260109'].map(date => event(date, 60)));
    const row = { '420|1': first, '435|1': later, '435|11': fill([event('20260112', 300)]) };
    expect(alreadyCounted(undefined, '20260101')).toBe(false);
    expect(alreadyCounted(first, '20260102')).toBe(false);
    expect(alreadyCounted(first, '20260109')).toBe(false);
    const summary = summarize(first, key, 'synthetic', row);
    expect(summary).toMatchObject({
      state: 'ready', scope: 'hour', hour: 7, days: 5, samples: 6, minimumSamples: 5,
      firstServiceDate: '2026-01-01', lastServiceDate: '2026-01-09',
      uncertainty: { boundedSamples: 0, meanWindowSeconds: null },
    });
    if (summary.state !== 'ready') throw new Error('Expected ready confidence');
    expect(summary.oneMinute.filter(bucket => bucket.count > 0)).toEqual([
      { fromMinute: -1, toMinute: 0, count: 3 },
      { fromMinute: 1, toMinute: 2, count: 3 },
    ]);
    const tooFewDays = { ...row, '435|1': fill(['20260104', '20260105', '20260108'].map(date => event(date, 60))) };
    expect(summarize(first, key, 'synthetic', tooFewDays)).toMatchObject({ state: 'insufficient', samples: 3, minimumSamples: 5 });
  });
});

describe('strict confidence query for the scheduled trip', () => {
  it('round-trips Saturday and inbound overnight service and refuses near-miss times, directions and duplicate keys', () => {
    const copy = { ...ds, patterns: [...ds.patterns, { ...pattern, id: 'return', directionId: 1 as const, stopIds: ['Stop:1'] }] };
    const inbound = { route: '165', direction: 1, stopId: 'Stop:1', schedMinute: 2879, dayType: 'saturday' } as const;
    const encoded = 'route=165&stop=Stop%3A1&dir=1&sched=47%3A59&day=saturday';
    const parse = (s: string) => parseConfidenceQuery(new URLSearchParams(s), copy);
    expect(confidenceQueryString(inbound)).toBe(encoded);
    expect(parse(encoded)).toEqual(inbound);
    const base = 'route=165&stop=1&dir=0&sched=07:00&day=weekday';
    for (const invalid of [
      base.replace('07:00', 'x07:00'), base.replace('07:00', '07:00x'), base.replace('dir=0', 'dir=00'),
      base.replace('day=weekday', 'stop=1'), base.replace('day=weekday', 'unused=value'),
    ]) expect(parse(invalid), invalid).toBeUndefined();
  });

  it('rejects malformed stop IDs even when they appear in the schedule', () => {
    const invalid = ['?A', 'A?', 'A'.repeat(65)];
    const maxLength = 'B'.repeat(64);
    const copy = { ...ds, patterns: [...ds.patterns, { ...pattern, id: 'validation', stopIds: [...invalid, maxLength] }] };
    const parse = (stop: string) => parseConfidenceQuery(new URLSearchParams({ route: '165', stop, dir: '0', sched: '07:00', day: 'weekday' }), copy);
    for (const stop of invalid) expect(parse(stop), stop).toBeUndefined();
    expect(parse(maxLength)).toEqual({ ...key, stopId: maxLength });
  });

  it('refuses an otherwise valid scheduled stop on a route outside the corridor', () => {
    const copy = { ...ds, routes: [{ ...route, shortName: '999' }], patterns: [pattern] };
    const params = new URLSearchParams('route=999&stop=1&dir=0&sched=07:00&day=weekday');
    expect(parseConfidenceQuery(params, copy)).toBeUndefined();
  });
});

describe('saved confidence answers', () => {
  const readyFixture = () => {
    const cell = fill([-60, 0, -3600, 300, 10_800].map((delay, i) => event(WEEKDAYS[i]!, delay)));
    const ready = summarize(cell, key, 'synthetic');
    if (ready.state !== 'ready' || ready.scope !== 'trip') throw new Error('Expected exact confidence with five service days');
    return ready;
  };
  const check = (ready: ReturnType<typeof readyFixture>, patch: Record<string, unknown>) =>
    expect(parseConfidenceAnswer({ ...ready, ...patch }, key), Object.keys(patch).join(', ')).toBeUndefined();

  it('accepts five measured days with overflow counts and old and current measurement labels', () => {
    const ready = readyFixture();
    expect(ready.samples).toBe(5);
    expect(ready.fiveMinute.map(b => b.count)).toEqual([1, 0, 1, 1, 1, 0, 0, 1]);
    expect(ready.earliest).toEqual({
      minutes: -60, delaySeconds: -3600, serviceDate: '2026-11-04', arrivedAt: at('20261104', '06:00:00'),
    });
    expect(parseConfidenceAnswer(JSON.parse(JSON.stringify(ready)), key)).toEqual(ready);
    const old = { ...ready, measurement: 'first-official-stopped-at-sample' };
    expect(parseConfidenceAnswer(old, key)).toEqual(old);
    const maxWindow = { ...ready, source: 's'.repeat(120), uncertainty: { boundedSamples: 5, meanWindowSeconds: 86_400 } };
    expect(parseConfidenceAnswer(maxWindow, key)).toEqual(maxWindow);
  });

  it('keeps insufficient history unavailable and refuses invalid version, state, source and sample counts', () => {
    const insufficient = summarize(undefined, key, 'synthetic');
    expect(parseConfidenceAnswer({ ...insufficient, samples: 4 }, key)).toEqual({ ...insufficient, samples: 4 });
    for (const samples of [-1, 1.5, 5, '4']) expect(parseConfidenceAnswer({ ...insufficient, samples }, key)).toBeUndefined();
    expect(parseConfidenceAnswer(undefined, key)).toBeUndefined();
    expect(parseConfidenceAnswer(null, key)).toBeUndefined();
    const ready = readyFixture();
    const removeOne = (buckets: typeof ready.oneMinute, minute: number) =>
      buckets.map(b => b.fromMinute === minute ? { ...b, count: b.count - 1 } : b);
    for (const patch of [
      { v: 2 }, { state: 'unknown' }, { minimumSamples: 4 }, { measurement: 'unverified' },
      { samples: 4, oneMinute: removeOne(ready.oneMinute, 5), fiveMinute: removeOne(ready.fiveMinute, 5) },
      { source: 42 }, { source: 's'.repeat(121) },
    ]) check(ready, patch);
  });

  it('refuses an answer from a different route, stop, direction, scheduled time or weekday type', () => {
    const ready = readyFixture();
    check(ready, { query: undefined });
    for (const different of [{ route: '165T' }, { stopId: '3' }, { direction: 1 }, { scheduled: '07:01' }, { dayType: 'saturday' }])
      check(ready, { query: { ...ready.query, ...different } });
  });

  it('refuses invalid service dates and missing or out-of-range arrival records', () => {
    const ready = readyFixture();
    for (const badDate of ['2026-02-30', '-2026-11-02', '2026-11-02-', '20261102', 20261102, { toString: '2026-11-02' }])
      check(ready, { firstServiceDate: badDate });
    check(ready, { firstServiceDate: '2026-11-07' });
    check(ready, { lastServiceDate: '2026-13-02' });
    for (const worst of [null, { ...ready.worst, minutes: 181, delaySeconds: 10_860 },
      { ...ready.worst, minutes: 180, delaySeconds: 10_801 }, { ...ready.worst, minutes: 0.5 },
      { ...ready.worst, serviceDate: '2026-11-31' }, { ...ready.worst, arrivedAt: -1 }]) check(ready, { worst });
  });

  it('refuses callable values that copy a valid answer or arrival record', () => {
    const ready = readyFixture();
    expect(parseConfidenceAnswer(Object.assign(() => {}, ready), key)).toBeUndefined();
    check(ready, { worst: Object.assign(() => {}, ready.worst) });
  });

  it('refuses wrong bucket edges, missing buckets, invalid counts and disagreements between chart views', () => {
    const ready = readyFixture();
    check(ready, { oneMinute: null });
    check(ready, { fiveMinute: [] });
    check(ready, { fiveMinute: ready.fiveMinute.slice(0, -1) });
    check(ready, { fiveMinute: ready.fiveMinute.map((b, i) => i === 0 ? { ...b, toMinute: -11 } : b) });
    check(ready, { oneMinute: ready.oneMinute.map((b, i) => i === 1 ? { ...b, fromMinute: -11 } : b) });
    check(ready, { oneMinute: ready.oneMinute.map((b, i) => i === 1 ? null : b) });
    check(ready, { oneMinute: ready.oneMinute.map((b, i) => i === 1 ? { ...b, count: -1 } : i === 2 ? { ...b, count: 1 } : b) });
    check(ready, { oneMinute: ready.oneMinute.map((b, i) => i === 1 || i === 2 ? { ...b, count: 0.5 } : i === 0 ? { ...b, count: 0 } : b) });
    check(ready, { fiveMinute: ready.fiveMinute.map((b, i) => i === 0 ? { ...b, count: 0 } : i === 7 ? { ...b, count: 2 } : b) });
  });

  it('refuses missing and out-of-range arrival windows', () => {
    const ready = readyFixture();
    for (const uncertainty of [null, { boundedSamples: 6, meanWindowSeconds: 20 },
      { boundedSamples: 1, meanWindowSeconds: 86_401 }, { boundedSamples: 1, meanWindowSeconds: -1 }]) check(ready, { uncertainty });
  });

  it('refuses a mean arrival window without bounded arrivals, and bounded arrivals without a mean (Codex mutation tests)', () => {
    const ready = readyFixture();
    check(ready, { uncertainty: { boundedSamples: 0, meanWindowSeconds: 20 } });
    check(ready, { uncertainty: { boundedSamples: 2, meanWindowSeconds: null } });
    const none = { ...ready, uncertainty: { boundedSamples: 0, meanWindowSeconds: null } };
    expect(parseConfidenceAnswer(none, key)).toEqual(none);
  });

  it('refuses a date range shorter than the days it claims to count (Codex mutation tests)', () => {
    const ready = readyFixture();
    expect([ready.firstServiceDate, ready.lastServiceDate]).toEqual(['2026-11-02', '2026-11-06']);
    check(ready, { lastServiceDate: '2026-11-02' });
    check(ready, { firstServiceDate: '2026-11-03' });
    const wider = { ...ready, lastServiceDate: '2026-11-09' };
    expect(parseConfidenceAnswer(wider, key)).toEqual(wider);
  });

  it('keeps a possible count of scheduled days, and leaves out one that cannot be true', () => {
    const ready = readyFixture(), few = { ...summarize(undefined, key, 'synthetic'), samples: 2 };
    const days = { measured: 14, scheduled: 17, from: '2026-10-15', to: '2026-11-06' };
    for (const answer of [ready, few]) {
      for (const scheduledDays of [days, { ...days, measured: 0 }, { ...days, measured: 17 }, { ...days, scheduled: 23 }])
        expect(parseConfidenceAnswer({ ...answer, scheduledDays }, key)).toEqual({ ...answer, scheduledDays });
      for (const scheduledDays of [null, 'x', {}, { ...days, measured: 18 }, { ...days, measured: -1 }, { ...days, measured: 1.5 }, { ...days, scheduled: 24 },
        { ...days, measured: 0, scheduled: 0 }, { ...days, from: '2026-11-07' }, { ...days, to: 'soon' }])
        expect(parseConfidenceAnswer({ ...answer, scheduledDays }, key), JSON.stringify(scheduledDays)).toEqual(answer);
    }
  });

  it('measures an hour-wide answer by its days, not its arrivals (Neon on #534)', () => {
    const pooled = summarize(undefined, key, 'synthetic', {
      '421|1': fill(WEEKDAYS.slice(0, 4).map((d) => event(d, 0))), '422|1': fill(WEEKDAYS.slice(3, 5).map((d) => event(d, 60))) });
    expect(pooled).toMatchObject({ state: 'ready', scope: 'hour', days: 5, samples: 6,
      firstServiceDate: '2026-11-02', lastServiceDate: '2026-11-06' });
    expect(parseConfidenceAnswer(pooled, key)).toEqual(pooled);
    expect(parseConfidenceAnswer({ ...pooled, lastServiceDate: '2026-11-05' }, key)).toBeUndefined();
  });
});
