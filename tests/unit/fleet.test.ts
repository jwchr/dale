import { expect, it } from 'vitest';
import { FLEET_SOURCE, FLEET_MAX, FLEET_MAX_AGE_MS, readFleet, type FleetPacket } from '../../src/domain/fleet';
import { STATS_NOW } from '../helpers/stats';

const vehicle = { key: 'mockkey', kind: 'bus', route: '165', lat: 40.01, lon: -74.01, at: STATS_NOW } as const;
const packet: FleetPacket = { v: 1, source: FLEET_SOURCE, receivedAt: STATS_NOW, sourceAt: STATS_NOW, vehicles: [vehicle] };

it('keeps the fleet packet fields and accepts an empty list for a stale answer', () => {
  expect(readFleet({ ...packet, vehicles: [{ ...vehicle, extra: 'synthetic' }] })).toEqual(packet);
  const stale = { ...packet, receivedAt: STATS_NOW + FLEET_MAX_AGE_MS + 1, vehicles: [] };
  expect(readFleet(stale)).toEqual(stale);
});

it.each([
  ['wrong version', { ...packet, v: 2 }],
  ['bad latitude', { ...packet, vehicles: [{ ...vehicle, lat: 91 }] }],
  ['bad longitude', { ...packet, vehicles: [{ ...vehicle, lon: Infinity }] }],
  ['too many vehicles', { ...packet, vehicles: Array.from({ length: FLEET_MAX + 1 }, (_, index) => ({ ...vehicle, key: `key-${index}` })) }],
  ['unknown kind', { ...packet, vehicles: [{ ...vehicle, kind: 'train' }] }],
  ['missing key', { ...packet, vehicles: [{ ...vehicle, key: undefined }] }],
  ['duplicate key', { ...packet, vehicles: [vehicle, vehicle] }],
  ['old position', { ...packet, vehicles: [{ ...vehicle, at: STATS_NOW - FLEET_MAX_AGE_MS - 1 }] }],
  ['position too old by the time it was served', { ...packet, receivedAt: STATS_NOW + 2, vehicles: [{ ...vehicle, at: STATS_NOW - FLEET_MAX_AGE_MS + 1 }] }],
  ['future source time', { ...packet, sourceAt: STATS_NOW + 1 }],
  ['stale nonempty packet', { ...packet, receivedAt: STATS_NOW + FLEET_MAX_AGE_MS + 1 }],
])('rejects an entire fleet packet with %s', (_label, bad) => {
  expect(readFleet(bad)).toBeUndefined();
});
