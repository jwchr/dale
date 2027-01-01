import { describe, expect, it } from 'vitest';
import { onwardMs, type Line } from '../../src/domain/deadReckon';
import type { FleetPacket, FleetVehicle } from '../../src/domain/fleet';
import { fleetBearing, fleetMotion, startFleetMotion, type FleetMotion } from '../../src/domain/fleetMotion';
import { forkAhead, keptRoads, mapRoads, roadsBetween } from '../../src/domain/mapRoads';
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
    const [road, ...others] = roadsBetween(only, '165T', at(200), at(500), 30_000);
    expect(others).toEqual([]);
    expect(road!.line).toBe(EAST);
    expect(road!.meters).toBeCloseTo(500, 0);
    expect(road!.metersPerMs).toBeCloseTo(0.01, 4);
  });
  it('knows none for another route, a bus going the other way, or one off the road', () => {
    expect(roadsBetween(only, '164', at(200), at(500), 30_000)).toEqual([]);
    expect(roadsBetween(undefined, '165', at(200), at(500), 30_000)).toEqual([]);
    expect(roadsBetween(only, '165', at(500), at(200), 30_000)).toEqual([]);
    expect(roadsBetween(only, '165', at(200), { lat: at(500).lat, lon: -74.005 }, 30_000)).toEqual([]);
  });
  it('goes only as far as a fork, until a place past it tells which way the bus took', () => {
    const roads = roadsBetween(both, '165', at(400), at(700), 30_000);
    expect(roads.map(road => road.line)).toEqual([EAST, NORTH]);
    expect(forkAhead(roads)).toBeGreaterThan(999);
    expect(forkAhead(roads)).toBeLessThan(1070);
    // Too far ahead to reach before the next report, or none left to take it for.
    expect(forkAhead(roadsBetween(both, '165', at(0), at(10), 30_000))).toBe(Infinity);
    const past = keptRoads(roads, at(1300), Math.hypot(300, 300), 30_000);
    expect(past.map(road => road.line)).toEqual([EAST]);
    expect(forkAhead(past)).toBe(Infinity);
  });
  it('sees a road that leaves and comes back before the end of the drive', () => {
    // 70 m to the west and back over 280 m of road.
    const leg = Math.hypot(140, 70), north = (m: number) => 40.8 + m / LAT;
    const loop: Line = [[40.8, -74, 0], [north(405), -74, 405], [north(545), -74 - 70 / LON, 405 + leg], [north(685), -74, 405 + 2 * leg], [north(3000), -74, 2720 + 2 * leg]];
    expect(forkAhead(roadsBetween(new Map([['165', [NORTH, loop]]]), '165', at(100), at(400), 30_000))).toBeLessThan(560);
  });
  it('reads the shapes of each route from the schedule', () => {
    const ds = { routes: [{ id: 'r1', shortName: '165' }, { id: 'r2', shortName: '165T' }], patterns: [{ id: 'p1', routeId: 'r1' }, { id: 'p2', routeId: 'r2' }],
      trips: [{ id: 'a', patternId: 'p1' }, { id: 'b', patternId: 'p1' }, { id: 'c', patternId: 'p2' }, { id: 'no-shape', patternId: 'p2' }] } as unknown as Dataset;
    const geometry = { shapes: { s1: { points: EAST }, s2: { points: NORTH } }, trips: { a: { shapeId: 's1' }, b: { shapeId: 's1' }, c: { shapeId: 's2' } } } as unknown as RouteGeometry;
    expect([...mapRoads(ds, geometry)]).toEqual([['165', [EAST, NORTH]]]);
  });
});

const START = Date.parse('2026-12-28T13:00:00Z');
const report = (spot: { lat: number; lon: number }, when: number): FleetVehicle => ({ key: 'mock-a', kind: 'bus', route: '165', at: when, ...spot });
const packet = (v: FleetVehicle): FleetPacket => ({ v: 1, source: 'NJ Transit', sourceAt: v.at, receivedAt: v.at, vehicles: [v] });

it('drives a bus round the corner with its road, and faces it that way', () => {
  // Reported 8 m beside the road, as bus GPS is: it is drawn on the road.
  const bus = (meters: number, when: number) => report({ lat: at(meters).lat, lon: at(meters).lon + 0.0001 }, when);
  const first = bus(450, START), second = bus(750, START + 30_000), now = second.at;
  const motion = startFleetMotion(packet(first), packet(second), now, undefined, [], only);
  const [reported] = fleetMotion(motion, now);
  expect(reported!.lat).toBeCloseTo(at(750 + 0.01 * onwardMs(0)).lat, 6);
  expect(reported!.lon).toBeCloseTo(-74, 6);
  expect(fleetBearing(motion.get('mock-a'), now)).toBeCloseTo(0, 0);
  const later = now + 30_000, on = 750 + 0.01 * onwardMs(30_000), [turned] = fleetMotion(motion, later);
  expect(turned!.lat).toBeCloseTo(CORNER, 6);
  expect(turned!.lon).toBeCloseTo(at(on).lon, 5);
  expect(fleetBearing(motion.get('mock-a'), later)).toBeCloseTo(90, 0);
  // With less motion it stays at its report, and faces the way the road goes there.
  expect(fleetBearing(motion.get('mock-a'), later, true)).toBeCloseTo(0, 0);
  // Without the road it goes straight past the corner once it is past its last report: half a minute after that report's time.
  expect(fleetMotion(startFleetMotion(packet(first), packet(second), now), now + 70_000)[0]!.lat).toBeGreaterThan(CORNER + 0.0005);
});

it('waits at a fork instead of driving on where neither road goes', () => {
  const first = report(at(600), START), second = report(at(900), START + 30_000), motion = startFleetMotion(packet(first), packet(second), second.at, undefined, [], both);
  const [bus] = fleetMotion(motion, second.at + 70_000);
  expect((bus!.lat - CORNER) * LAT).toBeGreaterThan(-1);
  expect((bus!.lat - CORNER) * LAT + (bus!.lon + 74) * LON).toBeLessThan(70);
  // Its next report is round the corner: it goes on from where it waited, that way.
  const third = report(at(1300), START + 60_000), drawn = fleetMotion(motion, third.at), next = startFleetMotion(packet(second), packet(third), third.at, motion, drawn, both);
  expect(fleetBearing(next.get('mock-a'), third.at + 20_000)).toBeCloseTo(90, 0);
  expect(fleetMotion(next, third.at + 20_000)[0]!.lat).toBeCloseTo(CORNER, 6);
});

it('stays at the fork, and never backs away from it, when another report comes from before it (CodeRabbit on #740)', () => {
  const first = report(at(600), START), second = report(at(900), START + 30_000), third = report(at(930), START + 45_000);
  const waiting = startFleetMotion(packet(first), packet(second), second.at + 20_000, undefined, [], both), now = third.at + 20_000;
  const along = (m: FleetMotion, when: number) => { const [bus] = fleetMotion(m, when); return (bus!.lat - 40.8) * LAT + (bus!.lon + 74) * LON; };
  // Waiting at the fork by the time the next report comes: drawn standing, though its pace is 10 m a second.
  const before = along(waiting, now);
  expect(before).toBeGreaterThan(995);
  expect(along(waiting, now - 1000)).toBeCloseTo(before, 6);
  const motion = startFleetMotion(packet(second), packet(third), now, waiting, fleetMotion(waiting, now), both);
  let last = before;
  for (let s = 0; s <= 20; s++) { const here = along(motion, now + s * 1000); expect(here).toBeGreaterThan(last - 0.01); last = here; }
  expect(last).toBeLessThan(1070);
});

it.each([
  ['at the very moment of its stamp', [600, 900, 1020], 45_000],
  ['late, when its clock already runs slow', [0, 315, 450], 142_500],
] as const)('keeps its speed when a report is joined %s (CodeRabbit on #740)', (_when, meters, joined) => {
  const [first, second, third] = [report(at(meters[0]), START), report(at(meters[1]), START + 30_000), report(at(meters[2]), START + 45_000)];
  const moving = startFleetMotion(packet(first!), packet(second!), second!.at, undefined, [], only), now = START + joined;
  const along = (m: FleetMotion, when: number) => { const [bus] = fleetMotion(m, when); return (bus!.lat - 40.8) * LAT + (bus!.lon + 74) * LON; };
  const before = along(moving, now) - along(moving, now - 1000);
  const motion = startFleetMotion(packet(second!), packet(third!), now, moving, fleetMotion(moving, now), only);
  expect(before).toBeGreaterThan(1);
  expect(Math.abs(along(motion, now + 1000) - along(motion, now) - before)).toBeLessThan(0.5);
});

it('takes the new route\'s road when a bus changes routes on a street both share', () => {
  const roads = new Map([['165', [EAST]], ['167', [NORTH]]]);
  const first = report(at(300), START), second = report(at(600), START + 30_000), third = { ...report(at(900), START + 60_000), route: '167' };
  const motion = startFleetMotion(packet(first), packet(second), second.at, undefined, [], roads);
  const [bus] = fleetMotion(startFleetMotion(packet(second), packet(third), third.at, motion, fleetMotion(motion, third.at), roads), third.at + 40_000);
  expect((bus!.lat - CORNER) * LAT).toBeGreaterThan(200);
  expect(bus!.lon).toBeCloseTo(-74, 6);
});

it('goes straight when the road would take more than a bus\'s top speed', () => {
  // 900 m apart as the crow flies, 1,700 m by this road, in 30 seconds: 127 mph.
  const side = Math.sqrt(850 ** 2 - 450 ** 2), winding: Line = [[40.8, -74, 0], [40.8 + 450 / LAT, -74 - side / LON, 850], [40.8 + 900 / LAT, -74, 1700], [40.8 + 3000 / LAT, -74, 3800]];
  const first = report({ lat: 40.8, lon: -74 }, START), second = report({ lat: 40.8 + 900 / LAT, lon: -74 }, START + 30_000), roads = new Map([['165', [winding]]]);
  expect(roadsBetween(roads, '165', first, second, 30_000)).toHaveLength(1);
  const motion = startFleetMotion(packet(first), packet(second), START + 30_000, undefined, [], roads);
  expect(motion.get('mock-a')!.way!.roads).toEqual([]);
  expect(fleetMotion(motion, START + 40_000)[0]!.lon).toBeCloseTo(-74, 6);
});
