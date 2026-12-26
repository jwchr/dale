import { describe, expect, it } from 'vitest';
import { dayTypeOf, type ArrivalEvent } from '../../src/domain/arrivalConfidence';
import { backtest, clearlyBetter, compareEstimate, delaySamples, observedArrivals, quantile, scoreNjtEstimates, MIN_HISTORY, type DelaySample } from '../../src/domain/etaBacktest';
import type { VehicleObservation } from '../../src/domain/lock';
import type { ServiceCalendar } from '../../src/domain/types';

const obs = (t: number, stopIndex?: number): VehicleObservation => ({
  tripInstanceId: 'T1@2026-11-02', vehicleId: '5001', observedAt: t, lat: 40.9, lon: -74.0,
  ...(stopIndex !== undefined ? { stopCall: { stopId: `S${stopIndex}`, stopIndex, status: 'stopped_at' as const } } : {}),
});

describe('observedArrivals', () => {
  it('takes the first explicit stop call and bounds it by the previous other sample', () => {
    const got = observedArrivals([obs(3000, 2), obs(1000), obs(4000, 2), obs(2000, 1), obs(5000)]);
    expect(got).toEqual([
      // The 1000 sample has no stop status, so it does not bound the first arrival.
      { tripInstanceId: 'T1@2026-11-02', stopIndex: 1, stopId: 'S1', observedAt: 2000 },
      { tripInstanceId: 'T1@2026-11-02', stopIndex: 2, stopId: 'S2', observedAt: 3000, notBefore: 2000 },
    ]);
  });
  it('never turns a plain position into an arrival', () => {
    expect(observedArrivals([obs(1000), obs(2000)])).toEqual([]);
  });
  it('leaves the lower bound unknown when the first sample is already at the stop', () => {
    expect(observedArrivals([obs(1000, 4)])[0]).not.toHaveProperty('notBefore');
  });
  it('labels an explicit stop call', () => {
    expect(observedArrivals([obs(1000, 4)])[0]?.how).toBe('stop-call');
  });
});

describe('quantile', () => {
  it('interpolates', () => {
    expect(quantile([0, 10], 0.5)).toBe(5);
    expect(quantile([1, 2, 3, 4], 0)).toBe(1);
    expect(() => quantile([], 0.5)).toThrow();
  });
});

const day = (n: number) => `2026-10-${String(n).padStart(2, '0')}`;
const sample = (n: number, delaySec: number, key = 'k'): DelaySample => ({ key, serviceDate: day(n), scheduledAt: 0, observedAt: delaySec * 1000 });

const lateArrival: ArrivalEvent = {
  key: { route: '165T', direction: 1, stopId: 'test-stop', schedMinute: 1475, dayType: 'weekday' },
  serviceDate: '20261102', arrivedAt: Date.parse('2026-11-03T05:40:00Z'), delaySeconds: 300,
};

describe('NJ Transit estimate scores', () => {
  it('reports signed and absolute errors, inclusive minute shares, strictly early misses, and schedule on shared passes', () => {
    const { arrivedAt } = lateArrival;
    const outcomes = [-181, -60, 0, 60, 180].map(seconds =>
      compareEstimate(lateArrival, { at: arrivedAt - seconds * 1000, kind: 'arrival' }, arrivedAt - 90_000));
    expect(scoreNjtEstimates([...outcomes, 'none'])).toEqual({
      scored: 5, abstained: { 'passed-first': 0, 'skipped-over': 0, none: 1 }, kinds: { arrival: 5, departure: 0 }, medianSeconds: 0,
      medianAbsSeconds: 60, medianAbsBest: null, medianAbsWorst: null, p90AbsSeconds: 180.6, within1Min: 0.6, within3Min: 0.8,
      earlyOver1Min: 0.2, schedule: { medianAbsSeconds: 90, clearlyBetter: null },
    });
  });

  it.each([[20_000, null], [20_001, 'njt'], [-20_001, 'njt']] as const)('compares the same pass with the schedule %s ms away', (offset, better) => {
    const { arrivedAt } = lateArrival;
    const outcome = compareEstimate(lateArrival, { at: arrivedAt, kind: 'departure' }, arrivedAt + offset, arrivedAt - 10_000, arrivedAt + 10_000);
    expect(scoreNjtEstimates([outcome, 'passed-first'])).toMatchObject({ scored: 1, medianAbsBest: 0, medianAbsWorst: 10,
      schedule: { medianAbsSeconds: Math.abs(offset) / 1000, clearlyBetter: better } });
    const reverse = compareEstimate(lateArrival, { at: arrivedAt + offset, kind: 'departure' }, arrivedAt, arrivedAt - 10_000, arrivedAt + 10_000);
    expect(scoreNjtEstimates([reverse]).schedule.clearlyBetter).toBe(better ? 'schedule' : null);
  });

  it('keeps touching subsecond bounds tied', () => {
    const { arrivedAt } = lateArrival;
    const outcome = compareEstimate(lateArrival, { at: arrivedAt + 150, kind: 'arrival' }, arrivedAt + 550, arrivedAt - 100, arrivedAt + 300);
    expect(scoreNjtEstimates([outcome])).toMatchObject({ medianAbsWorst: 0.25, schedule: { medianAbsSeconds: 0.55, clearlyBetter: null } });
  });
});

describe('delaySamples', () => {
  it('carries both bounds or neither, including a zero-second side', () => {
    const [bounded, earlyOnly, lateOnly] = delaySamples([
      { ...lateArrival, windowSeconds: 30, lateSeconds: 0 },
      { ...lateArrival, windowSeconds: 30 },
      { ...lateArrival, lateSeconds: 30 },
    ], 'cell');
    expect(bounded).toMatchObject({ earlySeconds: 30, lateSeconds: 0 });
    for (const unbounded of [earlyOnly, lateOnly]) {
      expect(unbounded).not.toHaveProperty('earlySeconds');
      expect(unbounded).not.toHaveProperty('lateSeconds');
    }
  });

  it('uses direction and exact scheduled minute for a cell', () => {
    const next = { ...lateArrival, key: { ...lateArrival.key, direction: 0 as const, schedMinute: 1485 } };
    const [first, second] = delaySamples([lateArrival, next], 'cell');
    expect(first).toEqual({
      key: JSON.stringify(['165T', 1, 'test-stop', 1475, 'weekday']),
      serviceDate: '2026-11-02',
      scheduledAt: Date.parse('2026-11-03T05:35:00Z'),
      observedAt: Date.parse('2026-11-03T05:40:00Z'),
    });
    expect(second?.key).not.toBe(first?.key);
  });

  it('pools minutes within a service-day hour and keeps directions separate', () => {
    const later = { ...lateArrival, key: { ...lateArrival.key, schedMinute: 1485 } };
    const opposite = { ...later, key: { ...later.key, direction: 0 as const } };
    const lastHour = { ...later, key: { ...later.key, schedMinute: 2879 } };
    const hours = delaySamples([lateArrival, later, opposite, lastHour], 'hour');
    expect(hours.map(sample => sample.key)).toEqual([
      JSON.stringify(['165T', 1, 'test-stop', 'weekday', 24]),
      JSON.stringify(['165T', 1, 'test-stop', 'weekday', 24]),
      JSON.stringify(['165T', 0, 'test-stop', 'weekday', 24]),
      JSON.stringify(['165T', 1, 'test-stop', 'weekday', 47]),
    ]);
  });

  it.each(['cell', 'hour'] as const)('learns a five-minute delay on held-out %s days and abstains on the first five', key => {
    const dates = ['20261102', '20261103', '20261104', '20261105', '20261106', '20261109', '20261110'];
    const samples = delaySamples(dates.map(serviceDate => ({
      ...lateArrival, serviceDate, arrivedAt: Date.UTC(2026, 10, Number(serviceDate.slice(-2)) + 1, 5, 40),
    })), key);
    const [schedule, recent] = backtest(samples);
    expect(schedule).toMatchObject({ predicted: 7, abstained: 0, mae: 300 });
    expect(recent).toMatchObject({ predicted: 2, abstained: 5, mae: 0, coverage80: 1 });
  });
});

describe('backtest', () => {
  it.each([
    { delay: 5, best: 0, worst: 12 }, // [-5, 12] contains the schedule prediction.
    { delay: 25, best: 15, worst: 32 }, // [15, 32] is later than the prediction.
    { delay: -25, best: 18, worst: 35 }, // [-35, -18] is earlier than the prediction.
  ])('bounds the absolute error for a $delay-second point delay', ({ delay, best, worst }) => {
    const [schedule] = backtest([{ ...sample(1, delay), earlySeconds: 10, lateSeconds: 7 }]);
    expect(schedule).toMatchObject({ medianAbs: Math.abs(delay), medianAbsBest: best, medianAbsWorst: worst });
  });

  it('takes medians of the best and worst errors independently and needs both bounds on every prediction', () => {
    const bounded = [
      { ...sample(1, 20), earlySeconds: 1, lateSeconds: 100 },
      { ...sample(2, 10), earlySeconds: 8, lateSeconds: 5 },
      { ...sample(3, 30), earlySeconds: 25, lateSeconds: 1 },
    ];
    expect(backtest(bounded)[0]).toMatchObject({ medianAbs: 20, medianAbsBest: 5, medianAbsWorst: 31 });
    for (const partial of [{ earlySeconds: 1 }, { lateSeconds: 1 }, {}]) {
      expect(backtest([...bounded, { ...sample(4, 40), ...partial }])[0])
        .toMatchObject({ predicted: 4, medianAbs: 25, medianAbsBest: null, medianAbsWorst: null });
    }
  });

  it('compares schedule and history on the same targets after five earlier days per key', () => {
    const samples = [
      ...[80, 80, 80, 0, 0].map((delay, i) => sample(i + 1, delay)),
      sample(1, 0, 'sparse'), sample(2, 0, 'sparse'), sample(6, 0, 'sparse'),
      { ...sample(6, 100), earlySeconds: 5, lateSeconds: 10 },
    ];
    const [schedule, recent, all] = backtest(samples);
    expect(schedule).toMatchObject({ predicted: 9, medianAbs: 0, medianAbsBest: null, medianAbsWorst: null,
      shared: { predicted: 1, medianAbs: 100, medianAbsBest: 95, medianAbsWorst: 110 } });
    const history = { predicted: 1, medianAbs: 20, medianAbsBest: 15, medianAbsWorst: 30 };
    for (const score of [recent, all]) expect(score).toMatchObject({ ...history, shared: history });

    const unboundedTarget = backtest([...samples.slice(0, -1), sample(6, 100)]);
    for (const score of unboundedTarget) {
      expect(score.shared).toMatchObject({ predicted: 1, medianAbsBest: null, medianAbsWorst: null });
    }
  });

  it('needs five earlier service days, not five samples from one day (Neon DEEP Nov 26, C1-10)', () => {
    // Six trips a day under one key: day 2 has six earlier samples but only one earlier day.
    const samples = [1, 2, 3, 4, 5, 6].flatMap(d => Array.from({ length: 6 }, () => sample(d, 60)));
    const [, recent] = backtest(samples);
    expect(recent).toMatchObject({ predicted: 6, abstained: 30 });
  });
  it('uses only strictly earlier days and abstains without enough history', () => {
    // Steady 120 s late every day: history baselines learn it, schedule does not.
    const samples = Array.from({ length: 10 }, (_, i) => sample(i + 1, 120));
    const [schedule, recent, all] = backtest(samples);
    expect(schedule).toMatchObject({ baseline: 'schedule', predicted: 10, abstained: 0, mae: 120 });
    expect(recent).toMatchObject({ baseline: 'recent20', predicted: 10 - MIN_HISTORY, abstained: MIN_HISTORY, mae: 0, coverage80: 1 });
    expect(all).toMatchObject({ predicted: 10 - MIN_HISTORY, mae: 0 });
  });
  it('does not leak a same-day or later observation into a prediction', () => {
    // Days 1-5 on time, day 6 has two samples 600 s late: each is predicted from days 1-5 only.
    const samples = [...Array.from({ length: 5 }, (_, i) => sample(i + 1, 0)), sample(6, 600), sample(6, 600)];
    const [, recent] = backtest(samples);
    expect(recent).toMatchObject({ predicted: 2, mae: 600, coverage80: 0 });
  });
  it('predicts a Saturday-only key from its sixth service day onward', () => {
    const saturdays = Array.from({ length: 8 }, (_, i) => ({
      ...sample(1, 60, 'saturday'), serviceDate: new Date(Date.UTC(2026, 9, 3 + 7 * i)).toISOString().slice(0, 10),
    }));
    for (let days = 5; days <= saturdays.length; days++) {
      const [, recent] = backtest(saturdays.slice(0, days));
      expect(recent).toMatchObject({ predicted: days - 5, abstained: 5, mae: days === 5 ? null : 0 });
    }
  });
  it('uses every sample on the latest 20 distinct service days of a 30-day key', () => {
    const days = Array.from({ length: 30 }, (_, i) => i < 9
      ? [sample(i + 1, 900), sample(i + 1, 900), sample(i + 1, 900)]
      : [sample(i + 1, 60)]);
    const [, recent, all] = backtest(days.flat().reverse());
    // Days 10–24 miss by 840 s, day 25 by 420 s, and days 26–30 match.
    expect(recent).toMatchObject({ predicted: 33, abstained: 15, mae: (15 * 840 + 420) / 33 });
    expect(all).toMatchObject({ predicted: 33, abstained: 15, mae: 21 * 840 / 33 });
  });
  it('uses unscored dates for history without scoring or abstaining on them', () => {
    const scored = new Set([day(6)]);
    const samples = [...Array.from({ length: 5 }, (_, i) => sample(i + 1, 120)), sample(6, 120), sample(7, 900)];
    const [schedule, recent, all] = backtest(samples, scored);
    expect(schedule).toMatchObject({ predicted: 1, abstained: 0, mae: 120, shared: { predicted: 1 } });
    for (const score of [recent, all]) expect(score).toMatchObject({ predicted: 1, abstained: 0, mae: 0 });
  });
  it('counts a Sunday-service holiday as one Sunday despite several passes that date', () => {
    const holiday = '20261126';
    const calendar: ServiceCalendar = { start: '20261101', end: '20261206', days: [false, false, false, false, false, false, true],
      added: [holiday], removed: [] };
    const dates = ['20261108', '20261115', '20261122', holiday, holiday, holiday, '20261129', '20261206'];
    const samples = delaySamples(dates.map(serviceDate => ({
      ...lateArrival, serviceDate, key: { ...lateArrival.key, dayType: dayTypeOf(calendar, serviceDate) },
    })), 'cell');
    const [, recent] = backtest(samples);
    expect(recent).toMatchObject({ predicted: 1, abstained: 7, mae: 0 });
  });
  it('uses exactly the last 20 qualifying dates regardless of an older 21st date', () => {
    const samples = Array.from({ length: 20 }, (_, index) => sample(index + 2, (index + 1) * 10));
    const target = sample(22, 105);
    const input = [...samples, target, sample(22, 1000, 'other')];
    const scored = new Set([day(22)]);
    const [, recent] = backtest(input, scored);
    const [, recentWithOlder, allWithOlder] = backtest([sample(1, 10_000), ...input], scored);
    expect(recent).toMatchObject({ predicted: 1, abstained: 1, mae: 0 });
    expect(recentWithOlder).toEqual(recent);
    expect(allWithOlder).toMatchObject({ predicted: 1, mae: 5 });
  });
  it('keeps history and the minimum day count separate for each key', () => {
    const samples = [1, 2, 3, 4, 5, 6].flatMap(d => [sample(d, 60), sample(d, 3000, 'other')]);
    const [, recent, all] = backtest([...samples, sample(6, 900, 'sparse')]);
    for (const score of [recent, all]) expect(score).toMatchObject({ predicted: 2, abstained: 11, mae: 0 });
  });
  it('drops malformed samples and returns null metrics when nothing is predicted', () => {
    const scores = backtest([{ key: 'k', serviceDate: 'bad', scheduledAt: 0, observedAt: 0 }, ...Array.from({ length: 6 }, () => ({ key: 'k', serviceDate: '2026-02-30', scheduledAt: 0, observedAt: 0 }))]);
    expect(scores.every(s => s.predicted === 0 && s.mae === null && s.coverage80 === null)).toBe(true);
    const empty = { predicted: 0, medianAbs: null, medianAbsBest: null, medianAbsWorst: null };
    for (const score of scores) expect(score).toMatchObject({ ...empty, shared: empty });
  });
});

describe('clearlyBetter', () => {
  it.each([
    { name: 'the first range ends before the second starts', left: [1, 4], right: [5, 8], better: 'schedule' },
    { name: 'the second range ends before the first starts', left: [5, 8], right: [1, 4], better: 'recent20' },
    { name: 'the ranges touch', left: [1, 5], right: [5, 8], better: null },
    { name: 'the ranges overlap', left: [1, 6], right: [5, 8], better: null },
    { name: 'a bound is missing', left: [1, null], right: [5, 8], better: null },
  ])('uses strict separation when $name', ({ left, right, better }) => {
    const scores = backtest([]);
    for (const [i, [min, max]] of [left, right].entries()) {
      scores[i]!.shared = { predicted: 1, medianAbs: min ?? null, medianAbsBest: min ?? null, medianAbsWorst: max ?? null };
    }
    expect(clearlyBetter(scores)).toEqual([
      { a: 'schedule', b: 'recent20', better },
      { a: 'schedule', b: 'allHistory', better: null },
      { a: 'recent20', b: 'allHistory', better: null },
    ]);
  });
});
