import { expect, it } from 'vitest';
import { isCalendarYesterday, parseStats, trainOnTimePercent } from '../../src/domain/stats';
import { statsSample, trainStatsSample } from '../helpers/stats';

it('accepts an off answer, a complete answer, and independently unavailable sources', () => {
  expect(parseStats({ statsVersion: 1, state: 'off' })).toEqual({ statsVersion: 1, state: 'off' });
  const sample = statsSample();
  expect(parseStats(sample)).toEqual(sample);
  expect(parseStats({ ...sample, yesterday: null, records: null, ghost: null })).toBeDefined();
});

it('rejects undefined, unexpected fields, wrong types, missing hours, dates and contradictory counts', () => {
  const sample = statsSample();
  for (const broken of [
    null, { ...sample, statsVersion: 2 }, { statsVersion: 1, state: 'offline' },
    { ...sample, serviceDay: '2026-02-30' }, { ...sample, sourceAt: sample.generatedAt + 1 },
    { ...sample, regions: { ...sample.regions, nj: { ...sample.regions.nj, now: '12' } } },
    { ...sample, regions: { ...sample.regions, nj: { ...sample.regions.nj, hourly: [2] } } },
    { ...sample, lines: { ...sample.lines, '165': { ...sample.lines['165'], vehicleId: '1' } } },
    { ...sample, yesterday: { ...sample.yesterday, routes: { ...sample.yesterday?.routes,
      '165': { ...sample.yesterday?.routes['165'], late10: 5 } } } },
    { ...sample, ghost: { ...sample.ghost, week: { ...sample.ghost?.week, moved: -1 } } },
    { ...sample, ghost: { ...sample.ghost, week: { ...sample.ghost?.week, moved: 50_000 } } },
    { ...sample, records: { ...sample.records, busiestDay: { date: '2026-12-01', distinct: Infinity } } },
    { ...sample, yesterday: { ...sample.yesterday, routes: { ...sample.yesterday?.routes,
      '165': { ...sample.yesterday?.routes['165'], late5: 11 } } } },
    { ...sample, yesterday: { ...sample.yesterday, partial: 'yes' } },
    { ...sample, yesterday: { date: sample.yesterday?.date, routes: sample.yesterday?.routes } },
  ]) expect(parseStats(broken)).toBeUndefined();
});

it('accepts ordered missing-GPS gaps inside the service day and rejects any other gap', () => {
  const sample = statsSample(), dayStart = Date.parse('2026-12-07T03:00:00-05:00');
  const gap = (from: number, to: number) => ({ from, to });
  expect(parseStats({ ...sample, gaps: [gap(dayStart, dayStart + 1), gap(dayStart + 5, sample.sourceAt)] })).toBeDefined();
  for (const gaps of [
    [gap(dayStart - 1, dayStart + 1)], [gap(dayStart + 5, dayStart + 5)], [gap(dayStart + 5, sample.sourceAt + 1)],
    [gap(dayStart + 10, dayStart + 20), gap(dayStart + 5, dayStart + 8)], [{ ...gap(dayStart, dayStart + 1), trip: 'x' }],
    Array.from({ length: 21 }, (_, i) => gap(dayStart + 2 * i, dayStart + 2 * i + 1)), 'none',
  ]) expect(parseStats({ ...sample, gaps })).toBeUndefined();
});

it('rejects a weekly trip breakdown that exceeds the scheduled total by one', () => {
  const sample = statsSample();
  const week = { scheduled: 100, moved: 70, gpsNotMoved: 7, boardNoGps: 10, neither: 13 };
  expect(parseStats({ ...sample, ghost: { ...sample.ghost!, week } })).toBeDefined();
  expect(parseStats({ ...sample, ghost: { ...sample.ghost!, week: { ...week, scheduled: 99 } } })).toBeUndefined();
});

it('accepts often-missing trip rows and rejects IDs, unknown routes, bad runs and long lists', () => {
  const sample = statsSample(), trip = sample.ghost!.oftenMissing![0]!;
  const withTrips = (oftenMissing: unknown) => ({ ...sample, ghost: { ...sample.ghost, oftenMissing } });
  expect(parseStats(withTrips([]))).toBeDefined();
  expect(parseStats(withTrips(null))).toBeDefined();
  expect(parseStats(withTrips(Array.from({ length: 10 }, () => trip)))).toBeDefined();
  for (const oftenMissing of [
    4, [{ ...trip, tripId: 'x' }], [{ ...trip, route: '999' }], [{ ...trip, runs: [] }],
    [{ ...trip, runs: Array.from({ length: 8 }, () => true) }], [{ ...trip, runs: [1, 0] }], [{ ...trip, to: '' }],
    [{ ...trip, to: 'x'.repeat(81) }], [{ ...trip, scheduledAt: -1 }], Array.from({ length: 11 }, () => trip),
  ]) expect(parseStats(withTrips(oftenMissing))).toBeUndefined();
});

it('calls a Transit Trouble day yesterday only when it is the previous calendar date', () => {
  const at = (iso: string) => Date.parse(iso);
  expect(isCalendarYesterday('2026-12-07', at('2026-12-08T14:00:00-05:00'))).toBe(true);
  expect(isCalendarYesterday('2026-12-06', at('2026-12-08T01:30:00-05:00'))).toBe(false);
  expect(isCalendarYesterday('2026-12-07', at('2026-12-08T00:05:00-05:00'))).toBe(true);
  expect(isCalendarYesterday('2026-12-06', at('2026-12-07T23:59:00-05:00'))).toBe(true);
});

it('accepts the optional train windows as well as the old bus-only answer', () => {
  const sample = statsSample(), trains = trainStatsSample();
  expect(parseStats({ ...sample, trains })).toEqual({ ...sample, trains });
  expect(parseStats(sample)).toEqual(sample);
  expect(parseStats({ ...sample, unexpected: trains })).toBeUndefined();
});

it('drops malformed train windows alone', () => {
  const bus = statsSample(), trains = trainStatsSample(), { yesterday, week } = trains, row = yesterday.lines[1]!;
  for (const bad of [
    null, { ...trains, week: { ...week, from: '2026-12-01' } },
    { ...trains, week: { ...week, partial: 6 } }, { ...trains, week: { ...week, through: '2026-12-05' } },
    { ...trains, yesterday: { ...yesterday, lines: [row, row] } },
    { ...trains, yesterday: { ...yesterday, lines: [{ ...row, histogram: [1] }] } },
    { ...trains, yesterday: { ...yesterday, lines: [{ ...row, line: 'unknown' }] } },
    { ...trains, yesterday: { ...yesterday, lines: [{ ...row, median: 121 }] } },
    { ...trains, yesterday: { ...yesterday, lines: [{ ...row, nineInTen: 0 }] } },
    { ...trains, yesterday: { ...yesterday, lines: [{ ...row, onTimeShare: -0.1 }] } },
    { ...trains, yesterday: { ...yesterday, lines: [{ ...row, onTimeShare: null }] } },
    { ...trains, yesterday: { ...yesterday, lines: [{ ...row, allDays: 2 }] } },
  ]) expect(parseStats({ ...bus, trains: bad })).toEqual(bus);
  expect(parseStats({ ...bus, serviceDay: 'wrong', trains })).toBeUndefined();
});

it('only shows 0% or 100% when every measured train had that outcome', () => {
  expect([0, 1 / 200, 0.584, 199 / 200, 1].map(trainOnTimePercent)).toEqual([0, 1, 58, 99, 100]);
});
