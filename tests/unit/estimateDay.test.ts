import { expect, it } from 'vitest';
import { addEstimate, checkedEstimates, emptyEstimateCounts, sumEstimateCounts, usualEstimateMinutes } from '../../src/domain/estimateDay';
import { NJT_HORIZONS, scoreNjtEstimates, type EstimateOutcome } from '../../src/domain/etaBacktest';

const S = 1000;
const counts = (errors: readonly number[]) => {
  const all = emptyEstimateCounts();
  for (const error of errors) addEstimate(all, error);
  return all;
};
/** What the words should say of one error, straight from the plan. */
const words = (error: number) => {
  const minutes = Math.abs(error) < 60 * S ? 0 : Math.round(Math.abs(error) / (60 * S));
  return error < 0 ? -Math.min(10, minutes) || 0 : Math.min(30, minutes);
};

it('puts exact edges in matching rows on both sides of zero, and everything far out in the end rows', () => {
  for (const [error, side, row] of [[0, 'late', 0], [29_999, 'late', 0], [30 * S, 'late', 1], [-1, 'early', 0], [-30 * S, 'early', 1],
    [60 * S, 'late', 2], [-60 * S, 'early', 2], [1800 * S - 1, 'late', 59], [1800 * S, 'late', 60], [9000 * S, 'late', 60],
    [-600 * S + 1, 'early', 19], [-600 * S, 'early', 20], [-9000 * S, 'early', 20]] as const) {
    const one = counts([error]);
    expect(one[side], `${error}`).toEqual([...Array(row).fill(0), 1]);
    expect(one[side === 'late' ? 'early' : 'late'], `${error}`).toEqual([]);
  }
});

it('counts exactly 3 minutes as within 3 minutes, early and late', () => {
  expect(counts([180 * S, -180 * S]).within3).toBe(2);
  expect(counts([180 * S + 1, -180 * S - 1]).within3).toBe(0);
});

it('keeps why an arrival had no estimate apart from the ones it checked', () => {
  const all = emptyEstimateCounts();
  for (const why of ['none', 'skipped-over', 'passed-first', 'none'] as const) addEstimate(all, why);
  expect(all.unchecked).toEqual([1, 1, 2]);
  expect(checkedEstimates(all)).toBe(0);
  expect(usualEstimateMinutes(all)).toBeUndefined();
});

it('says the middle arrival own error, with edges, odd and even numbers, on both sides of zero', () => {
  const edges = [-700, -600, -570, -150, -149, -90, -89, -60, -59, -30, 0, 29, 59, 60, 89, 90, 149, 150, 1770, 1800, 2400].map(s => s * S);
  for (const error of edges) expect(usualEstimateMinutes(counts([error])), `${error}`).toBe(words(error));
  // Every run of neighbors, so odd and even counts put each edge in the middle.
  for (let from = 0; from < edges.length; from++) for (let to = from + 1; to <= edges.length; to++) {
    const list = edges.slice(from, to), middle = list[Math.ceil(list.length / 2) - 1]!;
    expect(usualEstimateMinutes(counts([...list].reverse())), list.join()).toBe(words(middle));
  }
});

it('gives the same numbers as the offline scorer on the same arrivals, also when added up from parts', () => {
  const errors = Array.from({ length: 1001 }, (_, i) => ((i * 7919) % 1400 - 400) * S + (i % 3) * 500);
  const scored = scoreNjtEstimates(errors.map((milliseconds): EstimateOutcome => {
    const error = { absolute: Math.abs(milliseconds), best: 0, worst: 0 };
    return { kind: 'arrival', milliseconds, error, scheduleError: error };
  }));
  const whole = counts(errors), parts = sumEstimateCounts([counts(errors.slice(0, 300)), counts(errors.slice(300)), emptyEstimateCounts()]);
  expect(parts).toEqual(whole);
  expect(checkedEstimates(whole)).toBe(scored.scored);
  expect(whole.within3 / checkedEstimates(whole)).toBe(scored.within3Min);
  expect(usualEstimateMinutes(whole)).toBe(words(scored.medianSeconds! * S));
  expect(NJT_HORIZONS).toHaveLength(5);
});
