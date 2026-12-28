import { expect, it } from 'vitest';
import { remember } from '../../src/ui/useRide';

const AT = Date.parse('2026-11-04T07:20:00-05:00');
const report = (s: number, vehicleId = 'bus-A') => ({ tripInstanceId: 'T1@20261104', vehicleId, observedAt: AT + s * 1000, lat: 40.8 + s / 1e5, lon: -74 });
const ages = (list: ReturnType<typeof remember>) => list?.map(r => (r.observedAt - AT) / 1000);

it('keeps a bus\'s reports from screen to screen for five minutes, each once and in order', () => {
  expect(ages(remember('T1@20261104', [report(0)]))).toEqual([0]);
  const two = remember('T1@20261104', [report(30)]);
  expect(ages(two)).toEqual([0, 30]);
  // The same answer again is the same list, so the bus is not started over.
  expect(remember('T1@20261104', [report(30)])).toBe(two);
  expect(ages(remember('T1@20261104', [report(15), report(60)]))).toEqual([0, 15, 30, 60]);
  expect(ages(remember('T1@20261104', [report(320)]))).toEqual([30, 60, 320]);
});
it('never mixes another bus or another trip in, and has nothing without a report', () => {
  expect(ages(remember('T1@20261104', [report(330, 'bus-B')]))).toEqual([330]);
  expect(ages(remember('T2@20261104', [report(340)]))).toEqual([340]);
  expect(remember('T1@20261104', [])).toBeUndefined();
  expect(remember('T1@20261104', undefined)).toBeUndefined();
});
it('has nothing for a demo report, and keeps a report sent twice only once', () => {
  expect(remember('T3@20261104', [{ ...report(0), source: 'demo' }])).toBeUndefined();
  expect(ages(remember('T3@20261104', [report(0), report(0), report(30)]))).toEqual([0, 30]);
});
it('never hands a screen a report newer than the one it shows the age of (Neon review of #675)', () => {
  // The list of buses has heard a newer report than the screen that follows the bus.
  expect(ages(remember('T4@20261104', [report(0), report(30)]))).toEqual([0, 30]);
  const older = remember('T4@20261104', [report(0)]);
  expect(ages(older)).toEqual([0]);
  // The same list again, so the bus is not started over on every drawing.
  expect(remember('T4@20261104', [report(0)])).toBe(older);
  expect(ages(remember('T4@20261104', [report(30)]))).toEqual([0, 30]);
});
it('keeps the same list when a report is too old to keep', () => {
  const kept = remember('T5@20261104', [report(400)]);
  expect(remember('T5@20261104', [report(0), report(50)])).toBeUndefined();
  expect(remember('T5@20261104', [report(400)])).toBe(kept);
  expect(ages(kept)).toEqual([400]);
});
