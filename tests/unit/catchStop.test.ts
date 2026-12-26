import { expect, it } from 'vitest';
import { catchStops, PARK_AND_WALK_MS, SAFE_MARGIN_MS } from '../../src/domain/catchStop';
import type { CatchStop } from '../../src/domain/catchStop';
import type { Drive } from '../../src/domain/roads';

const now = 1_800_000_000_000;
const drive = { seconds: 120, metres: 1_600 };
const ready = now + 300_000;
const stop = (index: number, margin?: number, source: 'live' | 'schedule' = 'live'): CatchStop => ({
  index, stopId: 'stop-' + index, bus: margin === undefined ? undefined : { at: ready + margin, source },
});
const evaluate = (stops: CatchStop[], complete = true, drives: (Drive | undefined)[] = Array(20).fill(drive)) => {
  const result = catchStops({ now, fix: { at: now - 29_000, accuracyM: 100 }, stops: { rows: stops, complete }, drives });
  if (result.state !== 'ready') throw new Error('Expected a usable fix');
  return result;
};

it('compares against now, applies both three-minute constants, keeps stop order, and ranks the best and last catches', () => {
  expect(PARK_AND_WALK_MS).toBe(180_000);
  expect(SAFE_MARGIN_MS).toBe(180_000);
  const result = evaluate([
    stop(2, 0), stop(0, 600_000, 'schedule'), stop(4, 180_000), stop(3, 270_000),
    stop(5, 179_999), stop(6, -1), stop(7, -1, 'schedule'), stop(8, 0, 'schedule'),
  ]);
  expect(result.rows.map(({ index, verdict }) => [index, verdict])).toEqual([
    [2, 'tight'], [0, 'maybe'], [4, 'catch'], [3, 'catch'], [5, 'tight'], [6, 'late'], [7, 'late'], [8, 'maybe'],
  ]);
  expect(result.best).toMatchObject({ index: 4, readyAt: ready, marginMs: 180_000 });
  expect(result.last?.index).toBe(3);
});

it('prefers tight over maybe and never uses schedule evidence for last', () => {
  expect(evaluate([stop(1, 600_000, 'schedule'), stop(0, 0)]).best?.index).toBe(0);
  const result = evaluate([stop(1, 600_000, 'schedule'), stop(0, 0, 'schedule')]);
  expect(result.best?.index).toBe(1);
  expect(result.last).toBeUndefined();
  expect(evaluate([stop(0, -1), stop(1)]).best).toBeUndefined();
});

it('returns unknown for missing or unusable evidence and requires complete later coverage for last', () => {
  const stops = [stop(0), stop(1, 180_000), stop(2, NaN), stop(3, 60_000)];
  const result = evaluate(stops, true, [drive, drive, drive, undefined]);
  expect(result.rows.map(row => row.verdict)).toEqual(['unknown', 'catch', 'unknown', 'unknown']);
  expect(result.best?.index).toBe(1);
  expect(result.last).toBeUndefined();
  expect(evaluate(stops.slice(0, 2)).last?.index).toBe(1);
  expect(evaluate(stops.slice(0, 2), false).last).toBeUndefined();
  expect(evaluate([stop(0, 0)], true, [{ ...drive, seconds: NaN }]).rows[0]?.verdict).toBe('unknown');
  expect(evaluate([]).rows).toEqual([]);
});

it.each([
  [now - 30_001, 20, 'stale'], [now + 5_001, 20, 'future'], [now, 100.001, 'inaccurate'],
  [now, NaN, 'invalid'], [now, Infinity, 'invalid'], [NaN, 20, 'invalid'], [now, -1, 'invalid'],
])('rejects fix %s with accuracy %s as %s', (at, accuracyM, reason) => {
  expect(catchStops({ now, fix: { at, accuracyM }, stops: { rows: [stop(0, 180_000)], complete: true }, drives: [drive] }))
    .toEqual({ state: 'no_position', reason });
});

it.each([now - 30_000, now + 5_000])('accepts a fix at the time boundary %s', at => {
  expect(catchStops({ now, fix: { at, accuracyM: 100 }, stops: { rows: [], complete: true }, drives: [] }).state).toBe('ready');
});
