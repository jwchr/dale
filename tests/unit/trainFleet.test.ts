import type bindings from 'gtfs-realtime-bindings';
import { expect, it } from 'vitest';
import { readTrainPositions } from '../../worker/train-fleet';
import { binaryFeed } from '../helpers/liveBus';
import { STATS_NOW } from '../helpers/stats';

type Report = bindings.transit_realtime.IVehiclePosition;
const stamp = STATS_NOW / 1000;
const position = { latitude: 0.25, longitude: 0.5 };
const row = (id: string, patch?: Report): bindings.transit_realtime.IFeedEntity => ({
  id, vehicle: { vehicle: { id }, trip: { routeId: '10' }, timestamp: stamp - 10, position, ...patch },
});

it('decodes only identifiable commuter trains and keeps the newest fix for an ID', () => {
  const rows = [
    row('synthetic-old', { vehicle: { id: 'synthetic-nec' }, timestamp: stamp - 20 }),
    row('synthetic-new', { vehicle: { id: 'synthetic-nec' } }),
    row('synthetic-older', { vehicle: { id: 'synthetic-nec' }, timestamp: stamp - 30 }),
    row('synthetic-fallback', { vehicle: null, trip: { routeId: '14' } }),
    row('', { vehicle: null }),
    row('synthetic-no-route', { trip: {} }),
    ...['4', '13', '17', '999'].map(routeId => row(`synthetic-${routeId}`, { trip: { routeId } })),
    row('synthetic-no-position', { position: null }),
    row('synthetic-invalid-lat', { position: { ...position, latitude: 91 } }),
    row('synthetic-invalid-lon', { position: { ...position, longitude: -181 } }),
    row('synthetic-nan', { position: { ...position, latitude: NaN } }),
    row('synthetic-no-time', { timestamp: null }),
    row('synthetic-future', { timestamp: stamp + 1 }),
    { ...row('synthetic-deleted'), isDeleted: true },
  ];
  expect(readTrainPositions(binaryFeed(rows, { timestamp: stamp }), STATS_NOW)).toEqual([
    { id: 'synthetic-nec', route: 'NEC', lat: 0.25, lon: 0.5, at: STATS_NOW - 10_000 },
    { id: 'synthetic-fallback', route: 'PASC', lat: 0.25, lon: 0.5, at: STATS_NOW - 10_000 },
  ]);
});

it('distinguishes a good empty answer from undecodable bytes', () => {
  expect(readTrainPositions(binaryFeed([]), STATS_NOW)).toEqual([]);
  expect(readTrainPositions(Uint8Array.of(0xff), STATS_NOW)).toBeUndefined();
});
