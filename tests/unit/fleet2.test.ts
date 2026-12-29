import { expect, it } from 'vitest';
import { FLEET_MAX, FLEET_MAX_AGE_MS, fleetMaxAgeMs, FLEET_SOURCE, FLEET_TRAIN_SOURCE, readAnyFleet, readFleet2,
  type FleetPacket2, type FleetVehicle2 } from '../../src/domain/fleet';
import { STATS_NOW } from '../helpers/stats';

const bus: FleetVehicle2 = { key: 'mock-bus', kind: 'bus', route: '165', lat: 0.23, lon: 0.12, at: STATS_NOW };
const train: FleetVehicle2 = { ...bus, key: 'mock-train', kind: 'train', route: 'NEC', at: STATS_NOW - 40_000 };
const busSource = { source: FLEET_SOURCE, sourceAt: STATS_NOW };
const trainSource = { source: FLEET_TRAIN_SOURCE, sourceAt: STATS_NOW - 20_000 };
const packet: FleetPacket2 = { v: 2, receivedAt: STATS_NOW, sources: { bus: busSource, train: trainSource }, vehicles: [bus, train] };

it('reads a fleet with different sources and keeps only public fields', () => {
  expect(readFleet2({ ...packet, internal: 'synthetic', sources: { ...packet.sources, train: { ...trainSource, token: 'synthetic' } },
    vehicles: [bus, { ...train, id: 'synthetic' }] })).toEqual(packet);
  expect(readAnyFleet(packet)).toEqual(packet);
  const stale = { ...packet, sources: { ...packet.sources, train: { ...trainSource, sourceAt: STATS_NOW - FLEET_MAX_AGE_MS - 1 } }, vehicles: [bus] };
  expect(readFleet2(stale)).toEqual(stale);
});

it('accepts a train position up to five minutes old, by the time it is served (D118)', () => {
  expect(fleetMaxAgeMs('train')).toBe(290_000);
  expect(fleetMaxAgeMs('bus')).toBe(FLEET_MAX_AGE_MS);
  expect(fleetMaxAgeMs('lightrail')).toBe(FLEET_MAX_AGE_MS);
  const old = { ...packet, vehicles: [bus, { ...train, at: STATS_NOW - fleetMaxAgeMs('train') }] };
  expect(readFleet2(old)).toEqual(old);
});

it.each([
  ['wrong version', { ...packet, v: 1 }],
  ['invalid receipt time', { ...packet, receivedAt: Infinity }],
  ['array of sources', { ...packet, sources: [] }],
  ['unknown source kind', { ...packet, sources: { ...packet.sources, plane: trainSource } }],
  ['bad source name', { ...packet, sources: { ...packet.sources, train: { ...trainSource, source: ' ' } } }],
  ['bad source time', { ...packet, sources: { ...packet.sources, train: { ...trainSource, sourceAt: -1 } } }],
  ['source later than receipt', { ...packet, sources: { ...packet.sources, train: { ...trainSource, sourceAt: STATS_NOW + 1 } } }],
  ['missing kind source', { ...packet, sources: { bus: busSource } }],
  ['stale kind with a vehicle', { ...packet, sources: { ...packet.sources, train: { ...trainSource, sourceAt: STATS_NOW - FLEET_MAX_AGE_MS - 1 } },
    vehicles: [bus, { ...train, at: STATS_NOW - FLEET_MAX_AGE_MS - 1 }] }],
  ['bus position older than two minutes', { ...packet, vehicles: [{ ...bus, at: STATS_NOW - FLEET_MAX_AGE_MS - 1 }, train] }],
  ['position later than its own source', { ...packet, vehicles: [bus, { ...train, at: trainSource.sourceAt + 1 }] }],
  ['stale position with a current source', { ...packet, vehicles: [bus, { ...train, at: STATS_NOW - fleetMaxAgeMs('train') - 1 }] }],
  ['bad position timestamp', { ...packet, vehicles: [bus, { ...train, at: train.at + 0.5 }] }],
  ['unknown line code', { ...packet, vehicles: [bus, { ...train, route: 'HBLR' }] }],
  ['invalid route text', { ...packet, vehicles: [{ ...bus, route: ' 165' }] }],
  ['bad latitude', { ...packet, vehicles: [bus, { ...train, lat: -91 }] }],
  ['bad longitude', { ...packet, vehicles: [bus, { ...train, lon: NaN }] }],
  ['unknown vehicle kind', { ...packet, vehicles: [{ ...bus, kind: 'plane' }] }],
  ['missing key', { ...packet, vehicles: [{ ...bus, key: '' }] }],
  ['duplicate key across kinds', { ...packet, vehicles: [bus, { ...train, key: bus.key }] }],
  ['too many vehicles', { ...packet, vehicles: Array.from({ length: FLEET_MAX + 1 }, (_, n) => ({ ...bus, key: `mock-${n}` })) }],
])('rejects an entire v2 fleet with %s', (_label, bad) => {
  expect(readFleet2(bad)).toBeUndefined();
});

it('converts the older bus and light rail fleet using its one shared source', () => {
  const vehicles = [bus, { ...bus, key: 'mock-light-rail', kind: 'lightrail', route: 'HBLR' }];
  expect(readAnyFleet({ v: 1, receivedAt: STATS_NOW, ...busSource, vehicles })).toEqual({
    v: 2, receivedAt: STATS_NOW, sources: { bus: busSource, lightrail: busSource }, vehicles,
  });
});

it('keeps how full a vehicle is, and an unknown word never costs the vehicle or the list', () => {
  const full = { ...packet, vehicles: [{ ...bus, load: 'full' }, { ...train, load: 'few' }] };
  expect(readFleet2(full)).toEqual(full);
  expect(readFleet2({ ...packet, vehicles: [{ ...bus, load: 'packed' }, { ...train, load: 3 }] })).toEqual(packet);
  const older = readAnyFleet({ v: 1, receivedAt: STATS_NOW, ...busSource, vehicles: [{ ...bus, load: 'full' }] });
  expect(older?.vehicles).toEqual([{ ...bus, load: 'full' }]);
});

it('reads earlier places, and an unreadable list of them never costs the vehicle or the list', () => {
  const at = 1_800_000_000_000, sources = { bus: { source: 'NJ Transit BUSDV2', sourceAt: at } };
  const read = (was: unknown) => readFleet2({ v: 2, receivedAt: at, sources, vehicles: [{ key: 'a', kind: 'bus', route: '165', lat: 40.9, lon: -74, at, was }] })?.vehicles[0];
  const places = [[40.8, -74, at - 60_000], [40.85, -74, at - 30_000]];
  expect(read(places)?.was).toEqual(places);
  for (const bad of [[], 'x', [places[1], places[0]], [[40.8, -74, at]], [[91, -74, at - 1]], [[40.8, -74, at - 111_000]], [null], Array.from({ length: 6 }, (_, i) => [40.8, -74, at - 6 + i])]) {
    const vehicle = read(bad);
    expect(vehicle?.key).toBe('a');
    expect(vehicle).not.toHaveProperty('was');
  }
});
