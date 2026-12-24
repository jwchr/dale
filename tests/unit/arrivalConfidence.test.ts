import { describe, expect, it } from 'vitest';
import { addToCell, alreadyCounted, arrivalEvents, bucketIndex, confidenceQueryString, dayTypeOf, deriveArrivals, parseConfidenceQuery, poolCells, summarize, BUCKET_COUNT, MIN_CONFIDENCE_SAMPLES,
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
