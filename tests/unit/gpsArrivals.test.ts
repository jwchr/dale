import { describe, expect, it } from 'vitest';
import { GPS_BRACKET_MS, PLACE_AGE_FROM, busTag, gpsPasses, placeAgeOf, placeAgeOn, sooner, validFix, type GpsFix } from '../../src/domain/gpsArrivals';
import { PLACE_AGE_MS } from '../../src/domain/busCheck';
import { deriveArrivals, type GpsContinuity } from '../../src/domain/arrivalConfidence';
import { liveDataset } from '../helpers/liveBus';
import { metres, onTripRun } from '../../src/domain/tripProgress';
import type { Stop } from '../../src/domain/types';

type Located = { lat: number; lon: number };

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 3, 12, 0);
// Invented straight line, about 1.1 km between stops; stop 4 stands in for the terminal.
const stops: Stop[] = [0, 1, 2, 3, 4].map((i) => ({ id: `S${i}`, name: `Stop ${i}`, lat: 40.9 + i * 0.01, lon: -74.0 }));
const fix = (p: number, at: number): GpsFix => ({ lat: 40.9 + p * 0.01, lon: -74.0, at });
const ids = (r: ReturnType<typeof gpsPasses>) => r.passes.map((p) => p.stopIndex);

describe('stop passes from bus GPS (docs/plans/2026-12-03-gps-arrivals.md)', () => {
  it('counts a fix for a trip only once the run can have reached it (Dec 26, 2026)', () => {
    const end = T0 + 40 * MIN, on = (p: number, minute: number) => onTripRun(fix(p, T0 + minute * MIN), T0, end, stops.at(-1));
    // Hours before the start the bus is parked, or still on its last trip; from three minutes before, it is on this one.
    expect([-180, -10, -4].map((m) => on(1, m))).toEqual([false, false, false]);
    expect([-3, 0, 5].map((m) => on(1, m))).toEqual([true, true, true]);
    // Still at the last stop in the first half of the run: it has yet to drive out to its first stop.
    expect([-3, 0, 19].map((m) => on(4, m))).toEqual([false, false, false]);
    expect([20, 40, 90].map((m) => on(4, m))).toEqual([true, true, true]);
    expect(onTripRun(fix(4, T0), T0, end, { id: 'S4', name: 'Stop 4' })).toBe(true);
  });

  it('counts a stop when a fix is at it, at that fix time', () => {
    const r = gpsPasses(stops, [fix(0.5, T0), fix(1, T0 + MIN)]);
    expect(r.passes).toEqual([{ stopIndex: 1, at: T0 + MIN, notBefore: T0, how: 'at-stop' }]);
    expect(r.passes[0]).not.toHaveProperty('notAfter');
  });

  it('interpolates a stop between two fixes at most 3 minutes apart', () => {
    const r = gpsPasses(stops, [fix(0.5, T0), fix(1.5, T0 + 2 * MIN)]);
    expect(r.passes).toHaveLength(1);
    expect(r.passes[0]).toMatchObject({ stopIndex: 1, notBefore: T0, notAfter: T0 + 2 * MIN, how: 'between-fixes' });
    expect(r.passes[0]!.at).toBeGreaterThan(T0 + MIN - 2000);
    expect(r.passes[0]!.at).toBeLessThan(T0 + MIN + 2000);
  });

  it('infers nothing across a gap over 3 minutes', () => {
    expect(ids(gpsPasses(stops, [fix(0.5, T0), fix(2.5, T0 + 4 * MIN)]))).toEqual([]);
    // Exactly 3 minutes still brackets.
    expect(GPS_BRACKET_MS).toBe(3 * MIN);
    expect(ids(gpsPasses(stops, [fix(0.5, T0), fix(1.5, T0 + 3 * MIN)]))).toEqual([1]);
  });

  it('a fix that jumps backward is ignored and never counts a stop twice', () => {
    const r = gpsPasses(stops, [fix(0.5, T0), fix(1.5, T0 + MIN), fix(0.9, T0 + 2 * MIN), fix(2.5, T0 + 3 * MIN)]);
    expect(ids(r)).toEqual([1, 2]);
    expect(r.passes[1]).toMatchObject({ notBefore: T0 + MIN, how: 'between-fixes' });
  });

  it('a jump faster than any bus counts nothing and does not move the carry', () => {
    // 0.5 -> 3.5 in one second (about 3.3 km): impossible, so no stops in between are invented.
    const r = gpsPasses(stops, [fix(0.5, T0), fix(3.5, T0 + 1000)]);
    expect(ids(r)).toEqual([]);
    // The accepted position stays put; the refused fix is only remembered as pending.
    expect(r.carry).toEqual([T0, expect.any(Number), -1, T0 + 1000, expect.any(Number)]);
    // The next real fix still brackets stop 1 from the last good fix.
    expect(ids(gpsPasses(stops, [fix(0.5, T0), fix(3.5, T0 + 1000), fix(1.5, T0 + 2 * MIN)]))).toEqual([1]);
  });

  it('a bad first fix cannot block the trip: two agreeing later fixes replace it (CodeRabbit review on #383)', () => {
    // A glitch near stop 3 first, then the real bus near stop 0.5 moving forward.
    const glitch = { lat: 40.9 + 3.5 * 0.01, lon: -74.0, at: T0 };
    const r = gpsPasses(stops, [glitch, fix(0.5, T0 + 30_000), fix(0.6, T0 + 60_000), fix(1.5, T0 + 2 * MIN)]);
    expect(ids(r)).toEqual([1]);
    // One stray fix alone never replaces a good carry.
    expect(ids(gpsPasses(stops, [fix(0.5, T0), fix(3.5, T0 + 30_000), fix(1.5, T0 + MIN)]))).toEqual([1]);
    // The same recovery works when each fix arrives in its own call (Codex review on #383).
    let carry: ReturnType<typeof gpsPasses>['carry'];
    const passes: number[] = [];
    for (const f of [glitch, fix(0.5, T0 + 30_000), fix(0.6, T0 + 60_000), fix(1.5, T0 + 2 * MIN)]) {
      const step = gpsPasses(stops, [f], carry);
      passes.push(...ids(step)); carry = step.carry;
      // Replaying a fix already seen changes nothing.
      expect(gpsPasses(stops, [f], carry)).toEqual({ passes: [], carry });
    }
    expect(passes).toEqual([1]);
    expect(carry).toHaveLength(3);
  });

  it.each([
    ['recovers when refused fixes are exactly three minutes apart', GPS_BRACKET_MS, [1]],
    ['does not recover when refused fixes are one millisecond over three minutes apart', GPS_BRACKET_MS + 1, []],
  ] as const)('%s', (_description, elapsed, expected) => {
    const firstRefused = T0 + 30_000;
    const secondRefused = firstRefused + elapsed;
    expect(ids(gpsPasses(stops, [
      fix(3.5, T0), fix(0.5, firstRefused), fix(0.6, secondRefused), fix(1, secondRefused + MIN),
    ]))).toEqual(expected);
  });

  it('counts its real stops when a bus first seen at a later stop drives back to the start and then runs the trip (Jan 1, 2027)', () => {
    // On its way to the first stop along the same street the other way: seen at stop 3, which counts, then waiting at the start.
    const back = [fix(3, T0), fix(2.4, T0 + 30_000), fix(1.6, T0 + MIN), fix(0.8, T0 + 90_000), fix(0, T0 + 2 * MIN), fix(0, T0 + 150_000)];
    const run = [fix(0.5, T0 + 3 * MIN), fix(1, T0 + 4 * MIN), fix(1.6, T0 + 5 * MIN), fix(2, T0 + 6 * MIN), fix(2.6, T0 + 7 * MIN), fix(3, T0 + 8 * MIN), fix(3.5, T0 + 9 * MIN)];
    const r = gpsPasses(stops, [...back, ...run]);
    // The stops before that one are not lost: the bus had not driven this trip to them yet. Whoever keeps the arrivals keeps the first of two.
    expect(r.passes.map((p) => [p.stopIndex, (p.at - T0) / MIN])).toEqual([[3, 0], [1, 4], [2, 6], [3, 8]]);
    expect(r.passes[1]).toMatchObject({ notBefore: T0 + 3 * MIN, how: 'at-stop' });
    // The same across calls: the carry holds the stop it starts over from.
    const first = gpsPasses(stops, back);
    expect(first.carry?.[2]).toBe(0);
    expect(ids(gpsPasses(stops, run, first.carry))).toEqual([1, 2, 3]);
  });

  it('starts over as well when the bus is found back near the start after a silence', () => {
    const r = gpsPasses(stops, [fix(3, T0), fix(0.5, T0 + 4 * MIN), fix(1, T0 + 5 * MIN), fix(2, T0 + 6 * MIN), fix(3, T0 + 7 * MIN)]);
    // Picking it up again counts nothing by itself (two fixes that agree, as for a bad first fix), so stop 1 has no time.
    expect(r.passes.map((p) => [p.stopIndex, (p.at - T0) / MIN])).toEqual([[3, 0], [2, 6], [3, 7]]);
  });

  it('does not start over for a bus found a little way back: a stop is still never counted twice', () => {
    // One and a half stops or less behind the last stop counted is a street that doubles back, or a bad fix.
    const r = gpsPasses(stops, [fix(2.5, T0), fix(3, T0 + MIN), fix(1.5, T0 + 5 * MIN), fix(2, T0 + 6 * MIN), fix(3, T0 + 7 * MIN), fix(3.5, T0 + 8 * MIN)]);
    expect(ids(r)).toEqual([3]);
  });

  it('does not recover when the second refused fix jumps backward beyond GPS noise', () => {
    expect(ids(gpsPasses(stops, [
      fix(3.5, T0), fix(0.6, T0 + 30_000), fix(0.5, T0 + 45_000), fix(1, T0 + MIN),
    ]))).toEqual([]);
  });

  it('does not recover when two refused fixes require an impossible speed', () => {
    expect(ids(gpsPasses(stops, [
      fix(3.5, T0), fix(0.5, T0 + 30_000), fix(1.5, T0 + 31_000), fix(2, T0 + MIN),
    ]))).toEqual([]);
  });

  // The first segment runs due north. Use fractions of its length to seed exact metre
  // boundaries in the carried fix, without rounding the new fix's coordinates.
  const firstSegmentM = (stops[1]!.lat! - stops[0]!.lat!) * 110_540;

  it('recovers when the second refused fix is exactly 50 metres back', () => {
    expect(ids(gpsPasses(stops, [fix(0, T0 + 40_000), fix(1, T0 + 100_000)],
      [T0, 3.5, -1, T0 + 30_000, 50 / firstSegmentM]))).toEqual([1]);
  });

  it('recovers at exactly 35 metres per second after allowing for GPS noise', () => {
    // 120 metres in two seconds, with 50 metres allowed for GPS noise.
    expect(ids(gpsPasses(stops, [fix(1, T0 + 32_000), fix(2, T0 + 92_000)],
      [T0, 3.5, -1, T0 + 30_000, (firstSegmentM - 120) / firstSegmentM]))).toEqual([2]);
  });

  it('counts passes in observation order when fixes arrive out of order', () => {
    const r = gpsPasses(stops, [fix(2, T0 + 2 * MIN), fix(0, T0), fix(1, T0 + MIN)]);
    expect(r.passes).toEqual([
      { stopIndex: 1, at: T0 + MIN, notBefore: T0, how: 'at-stop' },
      { stopIndex: 2, at: T0 + 2 * MIN, notBefore: T0 + MIN, how: 'at-stop' },
    ]);
  });

  it('small backward jitter inside GPS noise does not block the next stop', () => {
    expect(ids(gpsPasses(stops, [fix(1.2, T0), fix(1.18, T0 + MIN), fix(2.4, T0 + 2 * MIN)]))).toEqual([2]);
  });

  it('a bus that stops reporting adds no later stops', () => {
    expect(ids(gpsPasses(stops, [fix(0.5, T0), fix(1.5, T0 + MIN)]))).toEqual([1]);
  });

  it('never counts the first stop, where buses wait before leaving', () => {
    expect(ids(gpsPasses(stops, [fix(0, T0), fix(0.02, T0 + MIN), fix(0.5, T0 + 2 * MIN)]))).toEqual([]);
  });

  it('counts the terminal only at a fix that is at it, never by bracketing', () => {
    // 3.5 -> 3.8 (about 220 m short): not at the terminal.
    expect(ids(gpsPasses(stops, [fix(3.5, T0), fix(3.8, T0 + MIN)]))).toEqual([]);
    // Level with the terminal but about 125 m to the side: still not at it, so nothing is bracketed.
    expect(ids(gpsPasses(stops, [fix(3.5, T0), { lat: 40.94, lon: -73.9985, at: T0 + MIN }]))).toEqual([]);
    // Then a fix within 80 m of it.
    const r = gpsPasses(stops, [fix(3.5, T0), fix(3.8, T0 + MIN), fix(3.96, T0 + 2 * MIN)]);
    expect(r.passes).toEqual([{ stopIndex: 4, at: T0 + 2 * MIN, notBefore: T0 + MIN, how: 'at-stop' }]);
    // Circling near the terminal afterwards adds nothing.
    expect(ids(gpsPasses(stops, [fix(3.96, T0 + 3 * MIN), fix(3.99, T0 + 4 * MIN)], r.carry))).toEqual([]);
  });

  it('gives the same passes when fixes arrive across calls (carry holds no coordinates)', () => {
    const all = [fix(0.5, T0), fix(1.5, T0 + MIN), fix(2.5, T0 + 2 * MIN), fix(3.5, T0 + 3 * MIN)];
    const once = gpsPasses(stops, all);
    const first = gpsPasses(stops, all.slice(0, 2));
    const second = gpsPasses(stops, all.slice(2), first.carry);
    expect([...first.passes, ...second.passes]).toEqual(once.passes);
    expect(second.carry).toHaveLength(3);
    expect(second.carry!.every((v) => Number.isFinite(v))).toBe(true);
    // Replaying a fix already used adds nothing.
    expect(gpsPasses(stops, all.slice(3), second.carry).passes).toEqual([]);
  });

  it('ignores invalid and off-route fixes', () => {
    expect(validFix({ lat: 0, lon: 0 })).toBe(false);
    expect(validFix({ lat: Number.NaN, lon: -74 })).toBe(false);
    expect(validFix({ lat: 91, lon: -74 })).toBe(false);
    expect(validFix({ lat: 40.9, lon: -74 })).toBe(true);
    const offRoute = { lat: 40.915, lon: -73.98, at: T0 + MIN }; // about 1.7 km east of the line
    expect(ids(gpsPasses(stops, [fix(0.5, T0), offRoute, { lat: 0, lon: 0, at: T0 + 90_000 }, fix(1.5, T0 + 2 * MIN)]))).toEqual([1]);
  });

  it('returns nothing for stops without locations', () => {
    expect(gpsPasses([{ id: 'A', name: 'A' }, { id: 'B', name: 'B' }], [fix(0.5, T0)]).passes).toEqual([]);
  });
});

describe('GPS pass boundaries', () => {
  it('counts a slightly short at-stop fix once, then times the next stop between fixes', () => {
    const { passes } = gpsPasses(stops, [fix(0.96, T0), fix(2.5, T0 + MIN)]);
    expect(passes).toEqual([
      { stopIndex: 1, at: T0, how: 'at-stop' },
      { stopIndex: 2, at: T0 + 40_519, notBefore: T0, notAfter: T0 + MIN, how: 'between-fixes' },
    ]);
  });

  it('brackets a middle stop when the later fix projects exactly to it but is too far sideways to be at it', () => {
    const later = { ...fix(1, T0 + MIN), lon: -73.9988 };
    expect(gpsPasses(stops, [fix(0.5, T0), later]).passes).toEqual([
      { stopIndex: 1, at: T0 + MIN, notBefore: T0, notAfter: T0 + MIN, how: 'between-fixes' },
    ]);
  });

  it('interpolates by distance when the two sides of a stop have different lengths', () => {
    const uneven = [0, 0.005, 0.01, 0.03, 0.04].map((lat, i) => ({ ...stops[i]!, lat }));
    expect(gpsPasses(uneven, [
      { lat: 0.0075, lon: -74, at: T0 }, { lat: 0.02, lon: -74, at: T0 + MIN },
    ]).passes).toEqual([
      { stopIndex: 2, at: T0 + 12_000, notBefore: T0, notAfter: T0 + MIN, how: 'between-fixes' },
    ]);
  });

  it('keeps the three-minute bracket inclusive and will not infer a pass one millisecond later', () => {
    expect(ids(gpsPasses(stops, [fix(0.5, T0), fix(1.5, T0 + 180_000)]))).toEqual([1]);
    expect(ids(gpsPasses(stops, [fix(0.5, T0), fix(1.5, T0 + 180_001)]))).toEqual([]);
  });

  it('ignores invalid timestamps and replays of both accepted and refused timestamps', () => {
    const sideways = { ...fix(1, T0), lon: -73.9988 };
    expect(gpsPasses(stops, [sideways, fix(1, T0), fix(1, T0 + 0.5), fix(1, T0 + MIN)]).passes).toEqual([
      { stopIndex: 1, at: T0 + MIN, notBefore: T0, how: 'at-stop' },
    ]);
    expect(gpsPasses(stops, [fix(0.5, T0), fix(0, T0 + 30_000), fix(1, T0 + 30_000), fix(1, T0 + MIN)]).passes).toEqual([
      { stopIndex: 1, at: T0 + MIN, notBefore: T0, how: 'at-stop' },
    ]);
    const offRoute = { ...fix(1, T0 + MIN), lon: -73.98 };
    expect(gpsPasses(stops, [fix(0.5, T0), offRoute, fix(1, T0 + MIN)]).passes).toEqual([
      { stopIndex: 1, at: T0 + MIN, notBefore: T0, how: 'at-stop' },
    ]);
  });

  it('accepts a fix at exactly 35 metres per second after allowing for 50 metres of noise', () => {
    // Distances come from the app's own projection, so a change to it keeps this boundary exact (Neon on #533).
    const firstSegmentM = metres(stops[0] as Located, stops[1] as Located);
    expect(gpsPasses(stops, [fix(1, T0 + 2_000)], [T0, (firstSegmentM - 120) / firstSegmentM, -1]).passes)
      .toEqual([{ stopIndex: 1, at: T0 + 2_000, notBefore: T0, how: 'at-stop' }]);
  });

  it('uses a fix exactly 50 metres back without shifting the estimated stop position backward', () => {
    const firstSegmentM = metres(stops[0] as Located, stops[1] as Located);
    const { passes } = gpsPasses(stops, [fix(0, T0 + 30_000), fix(1.5, T0 + 90_000)], [T0, 50 / firstSegmentM, -1]);
    expect(passes).toMatchObject([{ stopIndex: 1, notBefore: T0 + 30_000, notAfter: T0 + 90_000, how: 'between-fixes' }]);
    // About 39.4 s after the first fix; a small tolerance keeps the test about behavior, not rounding (Neon on #533).
    expect(Math.abs(passes[0]!.at - (T0 + 69_378))).toBeLessThanOrEqual(50);
  });

  it('recovers after a long impossible jump and infers only the subsequent pass', () => {
    const spread = stops.map((s, i) => ({ ...s, lat: i * 0.1 }));
    const at = T0 + 180_001;
    const { passes } = gpsPasses(spread, [
      { lat: 0.01, lon: -74, at: T0 }, { lat: 0.19, lon: -74, at }, { lat: 0.201, lon: -74, at: at + MIN },
    ]);
    expect(passes).toEqual([{ stopIndex: 2, at: at + 54_545, notBefore: at, notAfter: at + MIN, how: 'between-fixes' }]);
  });

  it('uses two consistent backward fixes to recover and times the next pass from the new position', () => {
    const { passes } = gpsPasses(stops, [
      fix(3.3, T0), fix(2.2, T0 + 30_000), fix(2.25, T0 + MIN), fix(3, T0 + 2 * MIN),
    ]);
    expect(passes).toEqual([{ stopIndex: 3, at: T0 + 2 * MIN, notBefore: T0 + MIN, how: 'at-stop' }]);
  });

  it.each([
    [{ lat: -90, lon: 0 }, true],
    [{ lat: 90, lon: 0 }, true],
    [{ lat: 0, lon: -180 }, true],
    [{ lat: 0, lon: 180 }, true],
    [{ lat: 90.0001, lon: 20 }, false],
    [{ lat: 1, lon: -180.0001 }, false],
    [{ lat: 1, lon: Infinity }, false],
    [{ lat: '40.9', lon: -74 }, false],
    [{ lat: 40.9, lon: '-74' }, false],
    [{ lat: 0, lon: 0 }, false],
  ] as const)('validates the geographic fix %j as %s', (coords, valid) => {
    expect(validFix(coords)).toBe(valid);
  });
});

describe('a trip two buses report (Dec 26, 2026)', () => {
  const tripInstanceId = 'T1@20261104', start = Date.parse('2026-11-04T12:00:00Z');
  const ds = { ...liveDataset, stops, patterns: liveDataset.patterns.map(p => p.id === 'P1' ? { ...p, stopIds: stops.map(s => s.id) } : p),
    trips: liveDataset.trips.map(t => t.id === 'T1' ? { ...t, times: stops.map((_, i) => 7 * 3600 + i * 60), arrivals: undefined, estimated: [] } : t) };
  const sample = (vehicleId: string, position: number, minutes: number) => ({ tripInstanceId, vehicleId,
    lat: 40.9 + position * 0.01, lon: -74.0, observedAt: start + minutes * MIN });
  const arrivals = (r: ReturnType<typeof deriveArrivals>) => r.events.map(e => [e.key.stopId, (e.arrivedAt - start) / MIN]).sort();
  // Reports once a minute, one stop a minute, each stop passed half a minute after a report.
  const running = (bus: string, from = 0) => [0.5, 1.5, 2.5, 3.5].map((p, i) => sample(bus, p, from + i));
  const alone = [['S1', 0.5], ['S2', 1.5], ['S3', 2.5]];

  it('a second bus waiting at the far end does not hide the stops of the bus that runs', () => {
    const parked = [0, 1, 2, 3].map(m => sample('B', 3.6, m + 0.25));
    expect(arrivals(deriveArrivals(ds, running('A')))).toEqual(alone);
    expect(arrivals(deriveArrivals(ds, [...running('A'), ...parked]))).toEqual(alone);
    // The same one report at a time, the way the live collector saves them.
    let gps: GpsContinuity = {};
    const seen = [...parked, ...running('A')].sort((a, b) => a.observedAt - b.observedAt).flatMap(s => {
      const r = deriveArrivals(ds, [s], {}, gps); gps = JSON.parse(JSON.stringify(r.gps)); return arrivals(r);
    });
    expect(seen.sort()).toEqual(alone);
  });

  it('does not count the wait at the last stop before the run, nor let it hide the run (Dec 26, 2026)', () => {
    const waiting = [-60, -40, -20, -10, 0].map(m => sample('A', 4, m));
    expect(arrivals(deriveArrivals(ds, waiting))).toEqual([]);
    expect(arrivals(deriveArrivals(ds, [...waiting, ...running('A', 1)]))).toEqual(alone.map(([id, at]) => [id, (at as number) + 1]));
  });

  it('counts no stop between one bus and the other', () => {
    expect(arrivals(deriveArrivals(ds, [sample('A', 0.5, 0), sample('B', 2.5, 2)]))).toEqual([]);
  });

  it('gives a stop both buses pass the earlier time, whichever is read first', () => {
    const later = running('B', 1);
    expect(arrivals(deriveArrivals(ds, [...running('A'), ...later]))).toEqual(alone);
    expect(arrivals(deriveArrivals(ds, [...later, ...running('A')]))).toEqual(alone);
  });

  /** The saved position as it was before Dec 26, 2026: its key ended at the stops, with no bus. */
  const savedBefore = (first: ReturnType<typeof sample>): GpsContinuity =>
    Object.fromEntries(Object.entries(deriveArrivals(ds, [first]).gps).map(([key, carry]) => [key.split('\u0000').slice(0, 2).join('\u0000'), carry]));

  it('continues a position saved before buses were told apart, for one bus only', () => {
    const [first, second] = running('');
    const next = deriveArrivals(ds, [{ ...second!, vehicleId: 'A' }, sample('B', 3.5, 1)], {}, savedBefore(first!));
    expect(arrivals(next)).toEqual([['S1', 0.5]]);
    expect(Object.keys(next.gps).map(k => k.split('\u0000')[2]).sort()).toEqual(['A', 'B']);
  });

  it('does not hand that saved position to a bus that only waits at the last stop', () => {
    const [first, second] = running('');
    const next = deriveArrivals(ds, [sample('B', 4, 0.6), { ...second!, vehicleId: 'A' }], {}, savedBefore(first!));
    expect(arrivals(next)).toEqual([['S1', 0.5]]);
  });

  it('does not hand the position of a bus with no number to one that has it (Neon #611)', () => {
    const [first, second] = running(''), before = deriveArrivals(ds, [first!]);
    expect(arrivals(deriveArrivals(ds, [{ ...second!, vehicleId: 'A' }], {}, before.gps))).toEqual([]);
    expect(arrivals(deriveArrivals(ds, [second!], {}, before.gps))).toEqual([['S1', 0.5]]);
  });

  it('tells buses apart by a short tag that is not the bus number', () => {
    expect(busTag('4417')).toMatch(/^[0-9a-z]{1,4}$/);
    expect(busTag('4417')).not.toBe('4417');
    expect(busTag('4417')).toBe(busTag('4417'));
    expect(new Set(Array.from({ length: 200 }, (_, i) => busTag(String(4400 + i)))).size).toBe(200);
    for (const bad of [undefined, null, 4417, '', 'x'.repeat(257)]) expect(busTag(bad)).toBe('');
  });
});

describe('GPS pass continuity used in arrival history', () => {
  const observedAt = Date.parse('2026-11-04T12:10:00Z');
  const tripInstanceId = 'T1@20261104';
  const sample = (position: number, at: number) => {
    const { lat, lon } = fix(position, at);
    return { lat, lon, observedAt: at, tripInstanceId, vehicleId: 'bus-A' };
  };
  const schedule = (ids: string[]) => ({
    ...liveDataset,
    stops: ids.map((id, i) => ({ ...stops[i]!, id })),
    patterns: liveDataset.patterns.map(p => p.id === 'P1' ? { ...p, stopIds: ids } : p),
    trips: liveDataset.trips.map(t => t.id === 'T1' ? { ...t, estimated: [] } : t),
  });

  it('does not invent a pass when stop IDs change but have the same unseparated text', () => {
    const first = deriveArrivals(schedule(['A', 'BC', 'S3']), [sample(0.5, observedAt)]);
    const next = sample(1.5, observedAt + MIN);
    expect(deriveArrivals(schedule(['AB', 'C', 'S3']), [next], {}, first.gps).events).toEqual([]);
    expect(deriveArrivals(schedule(['A', 'BC', 'S3']), [next], {}, first.gps).events)
      .toMatchObject([{ key: { stopId: 'BC' } }]);
  });

  it('reads the same stop sequence from saved history after restart', () => {
    // Saved carry for T1 at stop 2 on the existing three-stop fixture.
    const saved: GpsContinuity = { ['T1@20261104\u00001wqes6z']: [observedAt, 1, 1] };
    expect(deriveArrivals(schedule(['1', '2', '3']), [sample(1, observedAt + MIN)], {}, saved).events).toEqual([]);
  });

  it('leaves an arrival unknown when the schedule is missing a stop in its pattern', () => {
    expect(gpsPasses([stops[0], undefined, stops[2]], [fix(0.5, T0), fix(1.5, T0 + MIN)]).passes).toEqual([]);
  });

  it('retains a previously counted GPS pass through 30 minutes of unrelated observations', () => {
    const ds = schedule(['1', '2', '3']);
    const first = deriveArrivals(ds, [sample(1, observedAt)]);
    expect(first.events).toMatchObject([{ key: { stopId: '2' } }]);
    const next = observedAt + 1_800_000;
    const otherTrip = { ...sample(0, next), tripInstanceId: 'other@20261104' };
    const retained = deriveArrivals(ds, [otherTrip], {}, first.gps);
    expect(deriveArrivals(ds, [sample(1, next + 1)], {}, retained.gps).events).toEqual([]);
  });
});

describe('the 20 seconds NJ Transit\'s stamp runs ahead of the place (Jeff, Jan 2, 2027: "Yes, fix those too")', () => {
  const schedule = { ...liveDataset, stops: ['1', '2', '3'].map((id, i) => ({ ...stops[i]!, id })), trips: liveDataset.trips.map(t => t.id === 'T1' ? { ...t, estimated: [] } : t) };
  /** The same drive past the second stop on any day, at the same time of day. */
  const drive = (day: string) => {
    const t0 = Date.parse(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}T12:10:00Z`);
    const sample = (position: number, at: number) => ({ lat: fix(position, at).lat, lon: fix(position, at).lon, observedAt: at, tripInstanceId: `T1@${day}`, vehicleId: 'bus-A' });
    const { events, gps } = deriveArrivals(schedule, [sample(0.5, t0), sample(1.5, t0 + MIN)]);
    return { events: events.map(e => ({ stop: e.key.stopId, at: e.arrivedAt - t0, late: e.delaySeconds, window: e.windowSeconds, until: e.lateSeconds })), carry: Object.values(gps).map(c => c[0] - t0) };
  };

  it('starts with the Jan 3, 2027 service day, read from the trip\'s own day', () => {
    expect(PLACE_AGE_FROM).toBe('20270103');
    expect(['20261104', '20270102', '20270103', '20270104', '20280101'].map(placeAgeOn)).toEqual([0, 0, PLACE_AGE_MS, PLACE_AGE_MS, PLACE_AGE_MS]);
    expect(['T1@20270102', 'T1@20270103', 'A@B@20270105'].map(placeAgeOf)).toEqual([0, PLACE_AGE_MS, PLACE_AGE_MS]);
    // Anything that is not a day takes nothing out.
    expect(['T1', '', 'T1@', 'T1@tomorrow', '2027010'].map(placeAgeOf)).toEqual([0, 0, 0, 0, 0]);
  });

  it('moves a pass and the reports it lies between, and leaves one with no age alone', () => {
    const pass = { stopIndex: 2, at: 100_000, notBefore: 90_000, notAfter: 120_000 };
    expect(sooner(pass, PLACE_AGE_MS)).toEqual({ stopIndex: 2, at: 80_000, notBefore: 70_000, notAfter: 100_000 });
    expect(sooner({ stopIndex: 2, at: 100_000 }, PLACE_AGE_MS)).toEqual({ stopIndex: 2, at: 80_000 });
    expect(sooner(pass, 0)).toBe(pass);
  });

  it('saves a stop pass 20 seconds sooner from that day on, and as before on the days before it', () => {
    const before = drive('20261104'), eve = drive('20270101'), after = drive('20270104');
    expect(before.events).toHaveLength(1);
    expect(before.events[0]).toMatchObject({ stop: '2', at: 30_000, window: 30, until: 30 });
    expect(eve).toEqual(before);
    expect(after.events).toEqual([{ ...before.events[0]!, at: 10_000, late: before.events[0]!.late - 20 }]);
    // The bus's own reports keep the feed's times, so the next pass is worked out exactly as before.
    expect(after.carry).toEqual(before.carry);
  });
});
