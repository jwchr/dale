import { expect, it, vi } from 'vitest';
import { cacheDepartureLists, departuresOn, tripStopTimes } from '../../src/domain/schedule';
import { upcomingCandidates } from '../../src/domain/upcoming';
import { liveDataset, NOW } from '../helpers/liveBus';

it('scans each day once while upcoming results follow the exact clock and dataset', () => {
  const ds = structuredClone(liveDataset), q = { stopId: '2', toStopId: '3', routeIds: ['10'] };
  cacheDepartureLists(ds);
  const iter = vi.spyOn(ds.trips, Symbol.iterator);
  const rows = upcomingCandidates(ds, q, NOW, 3).ahead;
  expect(rows.map(d => d.tripId)).toContain('T1');
  const trip = rows.find(d => d.tripId === 'T1')!;
  const cutoff = trip.departs + 60_000;
  expect(upcomingCandidates(ds, q, cutoff, 3).ahead).toContain(trip);
  expect(upcomingCandidates(ds, q, cutoff + 1, 3).ahead).not.toContain(trip);
  // Yesterday, today and tomorrow are each enumerated over three contributing service dates.
  expect(iter).toHaveBeenCalledTimes(9);
  const day = { ...q, date: '20261104' };
  departuresOn(ds, day).reverse().pop();
  expect(departuresOn(ds, day)).toContain(trip);
  const newer = structuredClone(liveDataset);
  newer.trips = newer.trips.filter(t => t.id !== 'T1');
  expect(departuresOn(newer, day).map(d => d.tripId)).not.toContain('T1');
});

it('uses the shared trip index for stop times without scanning for an ID', () => {
  const ds = structuredClone(liveDataset);
  const departure = departuresOn(ds, { stopId: '2', date: '20261104' }).find(d => d.tripId === 'T1')!;
  const linearFind = vi.spyOn(ds.trips, 'find');
  expect(tripStopTimes(ds, departure)[departure.stopIndex]?.at).toBe(departure.departs);
  expect(tripStopTimes(ds, departure).map(stop => stop.stopId)).toEqual(departure.pattern.stopIds);
  expect(linearFind).not.toHaveBeenCalled();
});

it('keeps every bus of the next six hours for arrive-by, however many, and 40 at a quiet stop (Jan 1, 2027)', () => {
  const ds = structuredClone(liveDataset), q = { stopId: '2', toStopId: '3', routeIds: ['10'] }, t1 = ds.trips.find(t => t.id === 'T1')!;
  // A bus every 5 minutes for the next eight hours: 96 more trips.
  for (let i = 1; i <= 96; i++) ds.trips.push({ ...t1, id: `X${i}`, times: t1.times.map(s => s + i * 300), arrivals: t1.arrivals?.map(s => s === null ? null : s + i * 300) } as typeof t1);
  const { ahead, candidates } = upcomingCandidates(ds, q, NOW, 3);
  // With only the next 40, the latest bus to count down to left 3 hours 15 minutes on, whatever the rider's arrive-by time.
  expect(ahead.filter(d => d.departs <= NOW + 6 * 3600_000).length).toBe(73);
  expect(ahead.at(-1)!.departs).toBe(NOW + 6 * 3600_000);
  expect(candidates.filter(d => d.departs >= NOW).length).toBe(5);
  expect(upcomingCandidates(liveDataset, q, NOW, 3).ahead.length).toBeLessThanOrEqual(40);
});
