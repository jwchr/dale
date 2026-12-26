import { expect, it } from 'vitest';
import { busLoad, countLevel, currentCount, readLoad, readTrainCount, secondFeedLoad, trainLoad, TRAIN_COUNT_MS } from '../../src/domain/crowding';

const NOW = Date.parse('2026-12-07T13:00:00Z');

it('reads a train report by its GTFS number and nothing else', () => {
  expect([0, 1, 2, 5].map(trainLoad)).toEqual(['empty', 'many', 'few', 'full']);
  for (const other of [3, 4, 6, 7, -1, 1.5, NaN, null, undefined]) expect(trainLoad(other)).toBeUndefined();
});

it('takes only "full" from a bus, since "few seats" is what NJ Transit sends for nearly every bus', () => {
  expect(busLoad(5)).toBe('full');
  for (const other of [0, 1, 2, 7, null, undefined]) expect(busLoad(other)).toBeUndefined();
  expect(secondFeedLoad('FULL')).toBe('full');
  for (const other of ['HALF_EMPTY', 'EMPTY', 'N/A', 'full', '', null, 5]) expect(secondFeedLoad(other)).toBeUndefined();
});

it('ignores a saved or served word it does not know', () => {
  expect(readLoad('few')).toBe('few');
  for (const other of ['packed', 2, null, undefined, {}]) expect(readLoad(other)).toBeUndefined();
});

it('keeps a sound count, drops a bad one, and leaves out cars it cannot trust', () => {
  const count = { percent: 42, at: NOW - 60_000, cars: [50, 34] };
  expect(readTrainCount({ ...count, extra: 'x' }, NOW)).toEqual(count);
  for (const bad of [null, 'x', { ...count, percent: '42' }, { ...count, percent: -1 }, { ...count, percent: 251 }, { ...count, at: NOW + 1 }, { ...count, at: 0 }])
    expect(readTrainCount(bad, NOW)).toBeUndefined();
  for (const cars of [[50], [], [50, -1], [50, '34'], Array(15).fill(10), 'x'])
    expect(readTrainCount({ ...count, cars }, NOW)).toEqual({ percent: 42, at: count.at });
});

it('stops showing a count after 15 minutes', () => {
  const count = { percent: 42, at: NOW };
  expect(currentCount(count, NOW + TRAIN_COUNT_MS)).toBe(count);
  expect(currentCount(count, NOW + TRAIN_COUNT_MS + 1)).toBeUndefined();
  expect(currentCount(undefined, NOW)).toBeUndefined();
});

it('colors by NJ Transit\'s own steps', () => {
  expect([0, 33, 34, 66, 67, 125].map(countLevel)).toEqual(['low', 'low', 'mid', 'mid', 'high', 'high']);
});
