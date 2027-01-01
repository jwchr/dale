import { expect, it } from 'vitest';
import { demoDataset } from '../../src/data/demo';
import { catchStops } from '../../src/domain/catchStop';
import { chaseStops, missedStop, recommendedStops, stopDirections, type ChaseRow } from '../../src/domain/chaseStops';
import { strings } from '../../src/ui/i18n';
import { interceptMargin, interceptTimes } from '../../src/ui/Intercept';

const now = Date.parse('2026-11-04T07:20:00-05:00');
const pattern = demoDataset.patterns.find(p => p.id === 'L0')!;
const times = pattern.stopIds.map((stopId, index) => ({ stopId, at: now + (index - 2) * 60_000 }));
const defaults = { ds: demoDataset, pattern, times, now, from: 0, skipped: new Set<number>(),
  predictionFor: () => undefined, reporting: true };

it('qualifies only boardable calls ahead where the trip can reach the chosen destination', () => {
  expect(chaseStops(defaults).rows.map(s => s.index)).toEqual([1, 2, 3]);
  expect(chaseStops({ ...defaults, from: 1, skipped: new Set([2]) }).rows.map(s => s.index)).toEqual([3]);
  expect(chaseStops({ ...defaults, pattern: { ...pattern, noPickup: [2] }, toStopId: 'D4' }).rows.map(s => s.index)).toEqual([1]);
  expect(chaseStops({ ...defaults, toStopId: 'D3', skipped: new Set([2]) }).rows).toEqual([]);
  expect(chaseStops({ ...defaults, pattern: { ...pattern, noDropOff: [3] }, toStopId: 'D4' }).rows).toEqual([]);
});

it('keeps a stop when a loop lets riders off on a later call at the destination', () => {
  const loop = { ...pattern, stopIds: ['D1', 'D2', 'D4', 'D3', 'D4'], noDropOff: [2], noPickup: [2] };
  const calls = loop.stopIds.map((stopId, index) => ({ stopId, at: now + index * 60_000 }));
  const rows = (skipped: number[] = [], noDropOff = [2]) => chaseStops({ ...defaults, times: calls, toStopId: 'D4',
    pattern: { ...loop, noDropOff }, skipped: new Set(skipped) }).rows.map(s => s.index);
  expect(rows()).toEqual([1, 3]);
  expect(rows([2])).toEqual([1, 3]);
  expect(rows([4])).toEqual([]);
  expect(rows([], [2, 4])).toEqual([]);
});

it('uses live ETAs first and keeps past or current timetable entries unknown', () => {
  const list = chaseStops({ ...defaults, predictionFor: index => index === 1 ? { at: now + 120_000, observedAt: now - 1000 } : undefined });
  expect(list.rows.map(s => s.bus)).toEqual([{ at: now + 120_000, source: 'live' }, undefined, { at: now + 60_000, source: 'schedule' }]);
  expect(chaseStops(defaults).rows[0]!.bus).toBeUndefined();
});

it('gives no timetable time for a stop where NJ Transit\'s own time for the bus has just passed (Jan 1, 2027)', () => {
  // An early bus: its predicted time at the last stop is gone, and the timetable has it there a minute from now. It is due, not a minute off.
  const list = chaseStops({ ...defaults, elapsed: index => index === 3 });
  expect(list.rows.map(s => s.bus)).toEqual([undefined, undefined, undefined]);
  expect(chaseStops(defaults).rows[2]!.bus).toEqual({ at: now + 60_000, source: 'schedule' });
});

it('keeps unlocated calls in the list but never calls a partial or unreported list complete', () => {
  expect(chaseStops(defaults).complete).toBe(true);
  expect(chaseStops({ ...defaults, reporting: false }).complete).toBe(false);
  const ds = { ...demoDataset, stops: demoDataset.stops.map(s => s.id === 'D3' ? { ...s, lat: undefined } : s) };
  const list = chaseStops({ ...defaults, ds });
  expect(list.rows.map(s => s.index)).toEqual([1, 2, 3]);
  expect(list.rows[1]!.point).toBeUndefined();
  expect(list.complete).toBe(false);
});

it('ranks best, next safe and last in trip order, without late or duplicate stops', () => {
  const rows = [2, 5, 10, 9, 14, 20].map((minutes, index) => ({
    index, stopId: index === 2 ? 'call-1' : `call-${index}`,
    bus: { at: now + minutes * 60_000, source: index === 3 ? 'schedule' as const : 'live' as const },
  }));
  const result = catchStops({ now, fix: { at: now, accuracyM: 4 }, stops: { rows, complete: true },
    drives: rows.map(() => ({ seconds: 0, metres: 0 })) });
  if (result.state !== 'ready') throw new Error('Expected drive estimates');
  // Index 0 is late. Index 1 is tight. Index 2 is the earliest safe call.
  expect(result.best?.index).toBe(2);
  expect(recommendedStops(result).map(s => s.index)).toEqual([2, 4, 5]);
  // Two minutes away with three to park: the bus gets to index 0 first, and the card says so.
  expect(missedStop(result)?.index).toBe(0);
  expect(missedStop({ ...result, best: undefined })).toBeUndefined();
  expect(recommendedStops({ ...result, last: result.rows[2] }).map(s => s.index)).toEqual([2, 4]);
});

it('hands off only the selected public stop and its name', () => {
  const point = { lat: 40.81, lon: -74.01 };
  const links = stopDirections(point, 'Public stop');
  expect(new URL(links.maps).origin).toBe('https://www.google.com');
  expect(new URL(links.maps).pathname).toBe('/maps/dir/');
  expect(Object.fromEntries(new URL(links.maps).searchParams)).toEqual({ api: '1', travelmode: 'driving', destination: '40.81,-74.01' });
  expect(links.share).toEqual({ title: 'Public stop', url: 'https://www.google.com/maps/search/?api=1&query=40.81,-74.01' });
});

it('rounds margins down and labels tight and timetable-only answers', () => {
  const row: ChaseRow = { index: 1, stopId: 'D2', bus: { at: now, source: 'live' }, verdict: 'catch', readyAt: now - 359_999, marginMs: 359_999 };
  expect(interceptMargin(strings.en.earlierBuses, row)).toBe('5 min to spare');
  expect(interceptMargin(strings.es.earlierBuses, { ...row, verdict: 'tight', readyAt: now - 59_999, marginMs: 59_999 })).toBe('0 min de margen · justo');
  expect(interceptMargin(strings.en.earlierBuses, { ...row, verdict: 'maybe', bus: { at: now, source: 'schedule' } })).toBe('Timetable only, not live');
});

it('shows minutes that always match the two times on the card, never in the rider\'s favor', () => {
  const minute = (at: number) => `${Math.floor(at / 60_000) - now / 60_000}`;
  for (const [ready, bus, expected] of [[-600_000 + 1_000, 59_000, '9 min to spare'], [5_000, 59_000, '0 min to spare · tight'], [120_001, 60_000, '2 min late']] as const) {
    const marginMs = bus - ready;
    const row: ChaseRow = { index: 1, stopId: 'D2', bus: { at: now + bus, source: 'live' }, readyAt: now + ready, marginMs,
      verdict: marginMs < 0 ? 'late' : marginMs < 180_000 ? 'tight' : 'catch' };
    expect(interceptMargin(strings.en.earlierBuses, row)).toBe(expected);
    const [busShown, youShown] = interceptTimes(strings.en.earlierBuses, minute, row.bus!.at, row).match(/-?\d+/g)!.map(Number);
    expect(Math.abs(busShown! - youShown!)).toBe(parseInt(expected));
  }
});
