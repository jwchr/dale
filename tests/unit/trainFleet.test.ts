import type bindings from 'gtfs-realtime-bindings';
import { expect, it } from 'vitest';
import { MAX_TRAINS, readSavedTrains, withPlaces, readTrainPositions } from '../../worker/train-fleet';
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
  expect(readTrainPositions(binaryFeed(rows, { timestamp: stamp }), STATS_NOW)).toEqual({ fixes: [
    { id: 'synthetic-nec', route: 'NEC', lat: 0.25, lon: 0.5, at: STATS_NOW - 10_000 },
    { id: 'synthetic-fallback', route: 'PASC', lat: 0.25, lon: 0.5, at: STATS_NOW - 10_000 },
  ] });
});

it('distinguishes a good empty answer from undecodable bytes', () => {
  expect(readTrainPositions(binaryFeed([]), STATS_NOW)).toEqual({ fixes: [] });
  expect(readTrainPositions(Uint8Array.of(0xff), STATS_NOW)).toBeUndefined();
});

it('keeps only the newest reports when an answer is far larger than the real train count', () => {
  const rows = Array.from({ length: MAX_TRAINS + 50 }, (_, i) => row(`synthetic-${i}`, { timestamp: stamp - 10 - i }));
  const { fixes, omitted } = readTrainPositions(binaryFeed(rows), STATS_NOW)!;
  expect(omitted).toBe(50);
  expect(fixes).toHaveLength(MAX_TRAINS);
  expect(Math.min(...fixes.map(fix => fix.at))).toBe((stamp - 10 - (MAX_TRAINS - 1)) * 1000);
  expect(readSavedTrains({ sourceAt: STATS_NOW, fixes })).toEqual({ sourceAt: STATS_NOW, fixes });
  expect(readSavedTrains({ sourceAt: STATS_NOW, fixes, omitted })?.omitted).toBe(50);
  expect(readSavedTrains({ sourceAt: STATS_NOW, fixes: [...fixes, fixes[0]] })).toBeUndefined();
});

it('drops a train whose id is too long to be real, when decoded and when read back', () => {
  const long = 'x'.repeat(121);
  expect(readTrainPositions(binaryFeed([row(long), row('synthetic-ok')]), STATS_NOW)!.fixes.map(fix => fix.id)).toEqual(['synthetic-ok']);
  const fix = { id: long, route: 'NEC', lat: 0.25, lon: 0.5, at: STATS_NOW - 1000 };
  expect(readSavedTrains({ sourceAt: STATS_NOW, fixes: [fix] })).toBeUndefined();
  expect(readSavedTrains({ sourceAt: STATS_NOW, fixes: [{ ...fix, id: 'x'.repeat(120) }] })?.fixes).toHaveLength(1);
});

it('keeps how full a train is only when NJ Transit sent it, through a save too', () => {
  const read = (patch: Report) => readTrainPositions(binaryFeed([row('synthetic-nec', patch)]), STATS_NOW)!.fixes;
  // The field's default is 0, "empty": a train that sent nothing must not read as an empty one.
  expect(read({})[0]).not.toHaveProperty('load');
  expect(read({ occupancyStatus: 0 })[0]!.load).toBe('empty');
  expect(read({ occupancyStatus: 7 })[0]).not.toHaveProperty('load');
  const fixes = read({ occupancyStatus: 5 });
  expect(fixes[0]!.load).toBe('full');
  expect(readSavedTrains({ sourceAt: STATS_NOW, fixes })).toEqual({ sourceAt: STATS_NOW, fixes });
  expect(readSavedTrains({ sourceAt: STATS_NOW, fixes: [{ ...fixes[0], load: 'packed' }] })!.fixes[0]).not.toHaveProperty('load');
});

it("carries a train's earlier places from list to list, through a save too, always in time order", () => {
  const fix = (lat: number, at: number) => ({ id: 'synthetic', route: 'PASC', lat, lon: -74.05, at });
  const list = (at: number, one: ReturnType<typeof fix>) => ({ sourceAt: at, fixes: [one] });
  const first = withPlaces(list(1_000_000, fix(40.8, 990_000)), undefined), second = withPlaces(list(1_060_000, fix(40.81, 1_050_000)), first);
  expect(first.fixes[0]).not.toHaveProperty('was');
  expect(second.fixes[0]!.was).toEqual([[40.8, -74.05, 990_000]]);
  // The same report again adds nothing; a later one adds the place before it.
  expect(withPlaces(list(1_090_000, fix(40.81, 1_050_000)), second).fixes[0]!.was).toEqual([[40.8, -74.05, 990_000]]);
  expect(withPlaces(list(1_110_000, fix(40.82, 1_100_000)), second).fixes[0]!.was).toEqual([[40.8, -74.05, 990_000], [40.81, -74.05, 1_050_000]]);
  expect(readSavedTrains(JSON.parse(JSON.stringify(second)))).toEqual(second);
  expect(readSavedTrains({ ...second, fixes: [{ ...second.fixes[0], was: 'x' }] })).toEqual(list(1_060_000, fix(40.81, 1_050_000)));
  // NJ Transit sometimes answers with an older report: the places stay in order, so the map never reads them as unreadable (Neon on #692).
  let trains = withPlaces(list(2_000_000, fix(40.8, 1_000_000)), undefined);
  for (const [lat, at] of [[40.81, 1_030_000], [40.82, 1_060_000], [40.805, 1_020_000], [40.815, 1_040_000]] as const) trains = withPlaces(list(2_000_000, fix(lat, at)), trains);
  expect(trains.fixes[0]!.was).toEqual([[40.8, -74.05, 1_000_000], [40.805, -74.05, 1_020_000]]);
});
