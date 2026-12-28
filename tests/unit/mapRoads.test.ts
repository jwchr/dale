import { describe, expect, it } from 'vitest';
import { coastMs, type Line } from '../../src/domain/deadReckon';
import type { FleetPacket, FleetVehicle } from '../../src/domain/fleet';
import { fleetBearing, fleetMotion, startFleetMotion } from '../../src/domain/fleetMotion';
import { mapRoads, roadBetween } from '../../src/domain/mapRoads';
import type { RouteGeometry } from '../../src/domain/routeDistance';
import type { Dataset } from '../../src/domain/types';

// Made-up roads: both go north 1 km from the same corner; then one turns east and the other goes on north.
const LAT = 111_195, CORNER = 40.8 + 1000 / LAT, LON = LAT * Math.cos(CORNER * Math.PI / 180);
const EAST: Line = [[40.8, -74, 0], [CORNER, -74, 1000], [CORNER, -74 + 2000 / LON, 3000]];
const NORTH: Line = [[40.8, -74, 0], [40.8 + 3000 / LAT, -74, 3000]];
const at = (meters: number) => ({ lat: 40.8 + Math.min(meters, 1000) / LAT, lon: -74 + Math.max(0, meters - 1000) / LON });
const only = new Map([['165', [EAST]]]), both = new Map([['165', [EAST, NORTH]]]);

describe('the road a bus on the live map is on', () => {
  it('finds the road and the speed along it, with or without the route letter', () => {
    const road = roadBetween(only, '165T', at(200), at(500), 30_000)!;
    expect(road.line).toBe(EAST);
    expect(road.meters).toBeCloseTo(500, 0);
    expect(road.metersPerMs).toBeCloseTo(0.01, 4);
  });
  it('knows none for another route, a bus going the other way, or one off the road', () => {
    expect(roadBetween(only, '164', at(200), at(500), 30_000)).toBeUndefined();
    expect(roadBetween(undefined, '165', at(200), at(500), 30_000)).toBeUndefined();
    expect(roadBetween(only, '165', at(500), at(200), 30_000)).toBeUndefined();
    expect(roadBetween(only, '165', at(200), { lat: at(500).lat, lon: -74.005 }, 30_000)).toBeUndefined();
  });
  it('does not guess which way a bus goes at a fork, and does not mind one it will not reach yet', () => {
    expect(roadBetween(both, '165', at(400), at(700), 30_000)).toBeUndefined();
    expect(roadBetween(both, '165', at(100), at(200), 30_000)?.meters).toBeCloseTo(200, 0);
    expect(roadBetween(both, '165', at(1100), at(1400), 30_000)?.line).toBe(EAST);
  });
  it('does not guess when the other road leaves and comes back within the minute', () => {
    // 70 m to the west and back over 280 m of road, all before the half-way point of the minute's drive.
    const leg = Math.hypot(140, 70), north = (m: number) => 40.8 + m / LAT;
    const loop: Line = [[40.8, -74, 0], [north(405), -74, 405], [north(545), -74 - 70 / LON, 405 + leg], [north(685), -74, 405 + 2 * leg], [north(3000), -74, 2720 + 2 * leg]];
    expect(roadBetween(new Map([['165', [NORTH]]]), '165', at(100), at(400), 30_000)?.line).toBe(NORTH);
    expect(roadBetween(new Map([['165', [NORTH, loop]]]), '165', at(100), at(400), 30_000)).toBeUndefined();
  });
  it('reads the shapes of each route from the schedule', () => {
    const ds = { routes: [{ id: 'r1', shortName: '165' }, { id: 'r2', shortName: '165T' }], patterns: [{ id: 'p1', routeId: 'r1' }, { id: 'p2', routeId: 'r2' }],
      trips: [{ id: 'a', patternId: 'p1' }, { id: 'b', patternId: 'p1' }, { id: 'c', patternId: 'p2' }, { id: 'no-shape', patternId: 'p2' }] } as unknown as Dataset;
    const geometry = { shapes: { s1: { points: EAST }, s2: { points: NORTH } }, trips: { a: { shapeId: 's1' }, b: { shapeId: 's1' }, c: { shapeId: 's2' } } } as unknown as RouteGeometry;
    expect([...mapRoads(ds, geometry)]).toEqual([['165', [EAST, NORTH]]]);
  });
});

it('drives a bus round the corner with its road, starting exactly at its report, and faces it that way', () => {
  const START = Date.parse('2026-12-28T13:00:00Z');
  const bus = (meters: number, when: number): FleetVehicle => ({ key: 'mock-a', kind: 'bus', route: '165', at: when, lat: at(meters).lat, lon: at(meters).lon + 0.0001 });
  const packet = (v: FleetVehicle): FleetPacket => ({ v: 1, source: 'NJ Transit', sourceAt: v.at, receivedAt: v.at, vehicles: [v] });
  const first = bus(600, START), second = bus(900, START + 30_000), now = second.at;
  const motion = startFleetMotion(packet(first), packet(second), now, undefined, [], only);
  const [reported] = fleetMotion(motion, now);
  expect(reported!.lat).toBeCloseTo(second.lat, 8);
  expect(reported!.lon).toBeCloseTo(second.lon, 8);
  expect(fleetBearing(motion.get('mock-a'), now)).toBeCloseTo(0, 0);
  const later = now + 30_000, on = 900 + 0.01 * coastMs(30_000), [turned] = fleetMotion(motion, later);
  expect(turned!.lat).toBeCloseTo(CORNER, 6);
  expect(turned!.lon).toBeCloseTo(at(on).lon + 0.0001, 5);
  expect(fleetBearing(motion.get('mock-a'), later)).toBeCloseTo(90, 0);
  // With less motion it stays at its report, and faces the way the road goes there.
  expect(fleetBearing(motion.get('mock-a'), later, true)).toBeCloseTo(0, 0);
  // Without the road it would have gone straight past the corner.
  expect(fleetMotion(startFleetMotion(packet(first), packet(second), now), later)[0]!.lat).toBeGreaterThan(CORNER + 0.0005);
});

it('goes straight when the road would take more than a bus\'s top speed', () => {
  // 900 m apart as the crow flies, 1,700 m by this road, in 30 seconds: 127 mph.
  const side = Math.sqrt(850 ** 2 - 450 ** 2), winding: Line = [[40.8, -74, 0], [40.8 + 450 / LAT, -74 - side / LON, 850], [40.8 + 900 / LAT, -74, 1700], [40.8 + 3000 / LAT, -74, 3800]];
  const START = Date.parse('2026-12-28T13:00:00Z');
  const packet = (lat: number, when: number): FleetPacket => ({ v: 1, source: 'NJ Transit', sourceAt: when, receivedAt: when, vehicles: [{ key: 'mock-a', kind: 'bus', route: '165', at: when, lat, lon: -74 }] });
  const first = packet(40.8, START), second = packet(40.8 + 900 / LAT, START + 30_000), roads = new Map([['165', [winding]]]);
  expect(roadBetween(roads, '165', first.vehicles[0]!, second.vehicles[0]!, 30_000)).toBeDefined();
  expect(startFleetMotion(first, second, START + 30_000, undefined, [], roads).get('mock-a')).toMatchObject({ velocity: {}, road: undefined });
});
