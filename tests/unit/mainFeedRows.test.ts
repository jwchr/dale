import { expect, it } from 'vitest';
import { mainFeedRows } from '../../worker/main-feed-rows';
import { binaryFeed, NOW, vehicle } from '../helpers/liveBus';

const s = NOW / 1000;
it('reads the main GPS answer as rows of the list of every bus', () => {
  expect(mainFeedRows(binaryFeed([{ id: 'a', vehicle: vehicle() }], { timestamp: s }), NOW))
    .toEqual([{ VehicleID: 'bus-A', VehicleLat: '40.89000', VehicleLong: '-74.04000', VehicleRoute: '10', reportedAt: NOW - 15_000 }]);
});
it('leaves out a bus with an old report, no number or no place', () => {
  const rows = mainFeedRows(binaryFeed([
    { id: 'a', vehicle: vehicle() }, { id: 'b', vehicle: vehicle({ vehicle: { id: 'old' }, timestamp: s - 121 }) },
    { id: 'c', vehicle: vehicle({ vehicle: {} }) }, { id: 'd', vehicle: vehicle({ vehicle: { id: 'nowhere' }, position: undefined }) },
    { id: 'e', vehicle: vehicle({ vehicle: { id: 'early' }, timestamp: s + 60 }) },
  ], { timestamp: s }), NOW);
  expect(rows?.map(r => r.VehicleID)).toEqual(['bus-A']);
});
it('keeps the newest report of a bus named twice, in either order', () => {
  const old = { id: 'a', vehicle: vehicle({ timestamp: s - 90, position: { latitude: 40.8, longitude: -74 } }) }, fresh = { id: 'b', vehicle: vehicle({ timestamp: s - 10 }) };
  for (const order of [[old, fresh], [fresh, old]]) {
    expect(mainFeedRows(binaryFeed(order, { timestamp: s }), NOW)).toEqual([expect.objectContaining({ VehicleLat: '40.89000', reportedAt: NOW - 10_000 })]);
  }
});
it('reads a bus number with stray spaces as the same bus', () => {
  const rows = mainFeedRows(binaryFeed([{ id: 'a', vehicle: vehicle({ timestamp: s - 90 }) },
    { id: 'b', vehicle: vehicle({ vehicle: { id: ' bus-A ' }, timestamp: s - 10 }) }], { timestamp: s }), NOW);
  expect(rows?.map(r => [r.VehicleID, r.reportedAt])).toEqual([['bus-A', NOW - 10_000]]);
});
it('says nothing for an old answer, one with no current bus, or one it cannot read', () => {
  expect(mainFeedRows(binaryFeed([{ id: 'a', vehicle: vehicle() }], { timestamp: s - 121 }), NOW)).toBeUndefined();
  expect(mainFeedRows(binaryFeed([], { timestamp: s }), NOW)).toBeUndefined();
  // Only places the count would refuse, or a blank number: no answer, so the gap still shows.
  expect(mainFeedRows(binaryFeed([{ id: 'a', vehicle: vehicle({ position: { latitude: 0, longitude: 0 } }) },
    { id: 'b', vehicle: vehicle({ vehicle: { id: '  ' } }) }, { id: 'c', vehicle: vehicle({ position: { latitude: 95, longitude: -74 } }) }], { timestamp: s }), NOW)).toBeUndefined();
  expect(mainFeedRows(Uint8Array.of(255), NOW)).toBeUndefined();
});
