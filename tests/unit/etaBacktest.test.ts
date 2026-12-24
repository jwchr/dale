import { describe, expect, it } from 'vitest';
import type { ArrivalEvent } from '../../src/domain/arrivalConfidence';
import { backtest, delaySamples, observedArrivals, quantile, MIN_HISTORY, type DelaySample } from '../../src/domain/etaBacktest';
import type { VehicleObservation } from '../../src/domain/lock';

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

describe('delaySamples', () => {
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
  it('keeps history and the minimum day count separate for each key', () => {
    const samples = [1, 2, 3, 4, 5, 6].flatMap(d => [sample(d, 60), sample(d, 3000, 'other')]);
    const [, recent, all] = backtest([...samples, sample(6, 900, 'sparse')]);
    for (const score of [recent, all]) expect(score).toMatchObject({ predicted: 2, abstained: 11, mae: 0 });
  });
  it('drops malformed samples and returns null metrics when nothing is predicted', () => {
    const scores = backtest([{ key: 'k', serviceDate: 'bad', scheduledAt: 0, observedAt: 0 }, ...Array.from({ length: 6 }, () => ({ key: 'k', serviceDate: '2026-02-30', scheduledAt: 0, observedAt: 0 }))]);
    expect(scores.every(s => s.predicted === 0 && s.mae === null && s.coverage80 === null)).toBe(true);
  });
});
