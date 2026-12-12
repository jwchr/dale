import { expect, it } from 'vitest';
import { departuresOn } from '../../src/domain/schedule';
import { MAX_DEPARTURE_QUERIES } from '../../src/domain/liveDepartures';
import { upcomingRequests } from '../../src/domain/upcoming';
import { liveDataset as ds, NOW } from '../helpers/liveBus';

it('gives all four three-bus commutes their upcoming live checks before any lookback', () => {
  const dep = departuresOn(ds, { stopId: '2', date: '20261104' })[0]!;
  const commutes = Array.from({ length: 4 }, (_, commute) => {
    const ahead = Array.from({ length: 5 }, (_, i) => ({
      ...dep, tripId: `next-${commute}-${i}`, departs: NOW + (i - 1) * 60_000,
    }));
    const past = Array.from({ length: 10 }, (_, i) => ({
      ...dep, tripId: `past-${commute}-${i}`, departs: NOW - (12 - i) * 60_000,
    }));
    return { leg: { toStopId: '3' }, set: { ahead, candidates: [...ahead, ...past] } };
  });
  const requests = upcomingRequests(ds, commutes, NOW);
  expect(requests).toHaveLength(60);
  const tripIds = requests.slice(0, MAX_DEPARTURE_QUERIES).map(r => r.tripId);
  expect(tripIds.slice(0, 20)).toEqual(commutes.flatMap(c => c.set.ahead.map(d => d.tripId)));
  expect(tripIds.slice(20).every(id => id.startsWith('past-'))).toBe(true);
});
