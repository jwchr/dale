import { describe, expect, it } from 'vitest';
import { addToCell, summarize, type ConfidenceCell, type ConfidenceKey } from '../../src/domain/arrivalConfidence';
import { lateArrival, onTimeState, usualDelay, usualRange } from '../../src/domain/onTime';
import { formatTime12Range } from '../../src/domain/time';

const zone = 'America/New_York';
const scheduled = Date.parse('2026-11-04T17:01:00-05:00');

describe('when a late bus gets there', () => {
  const planned = { at: scheduled + 75 * 60_000, estimated: false };
  it('moves the timetable arrival by how late the bus is, as an estimate', () => {
    expect(lateArrival(planned, scheduled, scheduled + 61 * 60_000)).toEqual({ at: planned.at + 61 * 60_000, estimated: true });
  });
  it('keeps the timetable for an on-time or early bus, or with no live time', () => {
    for (const live of [undefined, scheduled + 90_000, scheduled - 7 * 60_000]) expect(lateArrival(planned, scheduled, live)).toBe(planned);
    expect(lateArrival(undefined, scheduled, scheduled + 61 * 60_000)).toBeUndefined();
  });
});

describe('on-time tags', () => {
  it.each([
    [-600_000, 'early', 10], [-599_999, 'early', 10], [-540_000, 'early', 9],
    [-90_001, 'early', 2], [-90_000, 'on-time', 2], [0, 'on-time', 0], [90_000, 'on-time', 1],
    [90_001, 'late', 1], [599_999, 'late', 9], [600_000, 'very-late', 10],
  ] as const)('classifies a %i ms difference as %s with %i clock minutes', (delta, state, minutes) => {
    expect(onTimeState(scheduled, scheduled + delta)).toEqual({ state, minutes });
  });

  it('counts clock minutes even when elapsed minutes straddle a rounding boundary', () => {
    expect(onTimeState(scheduled + 59_000, scheduled + 180_000)).toEqual({ state: 'late', minutes: 3 });
    expect(onTimeState(scheduled + 59_000, scheduled + 600_000)).toEqual({ state: 'very-late', minutes: 10 });
    expect(onTimeState(scheduled + 59_000, scheduled - 540_000)).toEqual({ state: 'early', minutes: 9 });
  });

  it('counts real minutes across midnight and both daylight saving changes', () => {
    expect(onTimeState(Date.parse('2026-11-04T23:57:00-05:00'), Date.parse('2026-11-05T00:02:00-05:00'))).toEqual({ state: 'late', minutes: 5 });
    // Fall back, Nov 1 2026: 1:55 AM EDT to 1:05 AM EST is 10 real minutes.
    expect(onTimeState(Date.parse('2026-11-01T01:55:00-04:00'), Date.parse('2026-11-01T01:05:00-05:00'))).toEqual({ state: 'very-late', minutes: 10 });
    // Spring forward, Mar 8 2026: 1:55 AM EST to 3:05 AM EDT is 10 real minutes.
    expect(onTimeState(Date.parse('2026-03-08T01:55:00-05:00'), Date.parse('2026-03-08T03:05:00-04:00'))).toEqual({ state: 'very-late', minutes: 10 });
  });
});

const key: ConfidenceKey = { route: '165', direction: 0, stopId: '2', schedMinute: 17 * 60 + 1, dayType: 'weekday' };
const answer = (delays: number[]) => summarize(delays.reduce<ConfidenceCell | undefined>((cell, delay, i) => addToCell(cell, {
  key, serviceDate: `202611${String(i + 1).padStart(2, '0')}`, arrivedAt: scheduled + (i * 1440 + delay) * 60_000, delaySeconds: delay * 60,
}), undefined), key, 'Synthetic test history');

describe('usual delay', () => {
  it('is the middle measured day, in whole minutes, whatever the worst day was', () => {
    expect(usualDelay(answer([40, 13, 2, 9, 11]))).toEqual({ minutes: 11, orMore: false, days: 5, first: '2026-11-01', last: '2026-11-05' });
    // Six days have two middle ones, 11 and 12: halfway, rounded, not the lower one.
    expect(usualDelay(answer([40, 13, 2, 9, 11, 12]))).toMatchObject({ minutes: 12, days: 6 });
    expect(usualDelay(answer([2, 4, 4, 10, 30, 31]))).toMatchObject({ minutes: 7, orMore: false });
    expect(usualDelay(answer([2, 4, 18, 25, 30, 31]))).toMatchObject({ minutes: 19, orMore: true });
    expect(usualDelay(answer([-4, -3, -3, 0, 6]))).toMatchObject({ minutes: -3, orMore: false });
  });
  it('says only "at least 20 minutes" when most days were later than Dale counts', () => {
    expect(usualDelay(answer([20, 31, 45, 3, 5]))).toMatchObject({ minutes: 20, orMore: true });
  });
  it('is unknown with too few days, for a whole hour of buses, and when most were too early to count', () => {
    expect(usualDelay(answer([3, 4, 5, 6]))).toBeUndefined();
    expect(usualDelay(answer([-20, -20, -20, 0, 0]))).toBeUndefined();
    const ready = answer([0, 1, 2, 3, 4]);
    if (ready.state !== 'ready') throw new Error('Expected ready test history');
    expect(usualDelay({ ...ready, scope: 'hour', days: 'weekday', hour: 17 } as unknown as typeof ready)).toBeUndefined();
  });
});

describe('usual range', () => {
  it('uses the 10th bucket start and 90th bucket end, from measured days', () => {
    const history = answer([-12, 2, 2, 2, 5, 5, 5, 5, 8, 8, 28]);
    expect(usualRange(history)).toEqual({ fromMinute: 2, toMinute: 9, days: 11, first: '2026-11-01', last: '2026-11-11' });
    expect(usualRange(answer([-3, -3, -3, -3, -3]))).toMatchObject({ fromMinute: -3, toMinute: -2, days: 5 });
    // One day in ten is left out at each end, the same number at both: at 10 days the earliest and the latest, at 20 two of each.
    expect(usualRange(answer([1, 2, 3, 4, 5, 6, 7, 8, 9, 11]))).toMatchObject({ fromMinute: 2, toMinute: 10, days: 10 });
    expect(usualRange(answer([-9, -5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 9]))).toMatchObject({ fromMinute: 0, toMinute: 1, days: 20 });
    expect(usualRange(answer([-9, 1, 2, 3, 4, 5, 6, 7, 9]))).toMatchObject({ fromMinute: -9, toMinute: 10, days: 9 });
  });

  it('hides insufficient, empty and zero-count histories', () => {
    expect(usualRange(answer([0]))).toBeUndefined();
    const ready = answer([0, 1, 2, 3, 4]);
    if (ready.state !== 'ready') throw new Error('Expected ready test history');
    expect(usualRange({ ...ready, oneMinute: [] })).toBeUndefined();
    expect(usualRange({ ...ready, oneMinute: ready.oneMinute.map(bucket => ({ ...bucket, count: 0 })) })).toBeUndefined();
    // A pooled same-hour answer is not this trip's history, so no range.
    expect(usualRange({ ...ready, scope: 'hour', days: 'weekday', hour: 17 } as unknown as typeof ready)).toBeUndefined();
  });

  it('hides open-ended percentile buckets without inventing a clock time', () => {
    expect(usualRange(answer([-11, 0, 0, 0, 0]))).toBeUndefined();
    expect(usualRange(answer([0, 0, 0, 0, 20]))).toBeUndefined();
    const ready = answer([0, 0, 0, 0, 0]);
    if (ready.state !== 'ready') throw new Error('Expected ready test history');
    expect(usualRange({ ...ready, oneMinute: [{ fromMinute: null, toMinute: null, count: 5 }] })).toBeUndefined();
  });
});

describe('12-hour range labels', () => {
  it.each([
    ['en', '17:07', '17:26', '5:07', '5:26 PM'],
    ['es', '17:07', '17:26', '5:07', '5:26 p.m.'],
    ['en', '11:55', '12:05', '11:55 AM', '12:05 PM'],
    ['es', '11:55', '12:05', '11:55 a.m.', '12:05 p.m.'],
    ['en', '23:55', '00:05', '11:55 PM', '12:05 AM'],
    ['es', '23:55', '00:05', '11:55 p.m.', '12:05 a.m.'],
  ] as const)('%s formats %s to %s with the right day periods', (lang, start, end, from, to) => {
    const first = Date.parse(`2026-11-04T${start}:00-05:00`);
    const last = Date.parse(`2026-11-${end < start ? '05' : '04'}T${end}:00-05:00`);
    const range = formatTime12Range(first, last, zone, lang);
    // es-US Intl punctuation is stable here. ICU versions differ on the space inside a.m. and p.m.
    expect({ from: range.from.replace(/([ap]\.) m\./, '$1m.'), to: range.to.replace(/([ap]\.) m\./, '$1m.') }).toEqual({ from, to });
  });
});
