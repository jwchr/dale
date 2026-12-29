import { expect, it } from 'vitest';
import { packSchedule, unpackSchedule } from '../../src/domain/packedSchedule';
import type { Dataset } from '../../src/domain/types';
import { nyDataset, nyTrip } from '../helpers/nyNow';

const version = 'a'.repeat(64);
const round = (ds: Dataset) => unpackSchedule(JSON.parse(JSON.stringify(packSchedule(ds, version))));

it('gives back every trip exactly, the usual ones and the odd ones', () => {
  const trip = nyTrip('usual', [0, 5, 10]), at = trip.times;
  const ds = nyDataset(2, [
    { ...trip, arrivals: [...at] }, { ...trip, id: 'later', times: at.map(x => x + 1800), arrivals: at.map(x => x + 1800) },
    { ...trip, id: 'waits', arrivals: [at[0]!, at[1]! - 60, null] }, { ...trip, id: 'no arrivals' },
    { ...trip, id: 'estimated', arrivals: [...at], estimated: [1] }, { ...trip, id: 'slower', times: [at[0]!, at[1]! + 60, at[2]! + 90] },
  ]);
  delete ds.trips[3]!.arrivals;
  const back = round(ds);
  expect(back).toEqual({ raw: ds, version });
  expect('arrivals' in (back.raw as Dataset).trips[3]!).toBe(false);
  // The same gaps are written once, whatever the hour.
  expect(packSchedule(ds, version).runs).toHaveLength(2);
});

it.each([[null], [{}], [{ v: 1, version: 'short' }]])('refuses what is not a packed schedule: %j', value => {
  expect(() => unpackSchedule(value)).toThrow();
});

it('refuses a packed schedule that lost its odd trips, rather than showing them as usual ones', () => {
  const { more: _, ...cut } = packSchedule(nyDataset(2, [nyTrip('usual', [0, 5, 10])]), version);
  expect(() => unpackSchedule(cut)).toThrow('Invalid packed schedule');
});
