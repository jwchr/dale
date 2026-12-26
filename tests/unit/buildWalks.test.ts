import { expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import { buildWalks, noWalking } from '../../scripts/build-walks.mjs';

// Independently computed metres per degree at the equator on the 6,371 km reference sphere.
const degrees = (metres: number) => metres / 111_194.9266;
const location = (east: number, north: number) => ({ lon: degrees(east), lat: degrees(north) });
const stop = (id: string, east: number, north: number) => ({ id, ...location(east, north) });
function ways(...paths: [number, number][][]) {
  const elements: Record<string, unknown>[] = paths.flatMap((path, i) => {
    const nodes = path.map(([east, north], j) => ({ type: 'node', id: i * 100 + j, ...location(east, north) }));
    return [...nodes, { type: 'way', id: i, nodes: nodes.map(n => n.id) }];
  });
  // The query's tags-only second part; this one names a way outside the test map.
  elements.push({ type: 'way', id: 9999, tags: { highway: 'trunk', oneway: 'yes' } });
  return { osm3s: { timestamp_osm_base: '2026-11-19T10:00:00Z' }, elements };
}
const tagged = (osm: ReturnType<typeof ways>, id: number, tags: Record<string, string>) => ({ ...osm, elements: [...osm.elements, { type: 'way', id, tags }] });
const schedule = (stops: ReturnType<typeof stop>[]) => ({ meta: { feedVersion: 'synthetic' }, stops });

it('projects onto the nearest edge, shares and splits its vertices, and counts both walk offsets', () => {
  const osm = ways([[0, 0], [1000, 0]], [[100, 55], [400, 55]]);
  const stops = [stop('D', 400, -30), stop('X', 500, -70), stop('A', 100, 20), stop('K', 100, 20)];
  const { table, stats } = buildWalks(osm, schedule(stops));
  expect(table.walks).toEqual({ A: ['K', 40, 'D', 350], D: ['A', 350, 'K', 350], K: ['A', 40, 'D', 350] });
  expect(Object.keys(table.walks)).toEqual(['A', 'D', 'K']);
  // Each covered stop's measured location, to 5 decimals; the unsnapped stop has none.
  const round5 = (v: number) => Math.round(v * 1e5) / 1e5;
  expect(table.at).toEqual(Object.fromEntries(stops.filter(s => s.id !== 'X').map(s => [s.id, [round5(s.lat), round5(s.lon)]])));
  expect(Object.keys(table.at)).toEqual(['A', 'D', 'K']);
  expect(JSON.stringify(buildWalks(osm, schedule([...stops].reverse())).table)).toBe(JSON.stringify(table));
  expect(stats).toMatchObject({ stops: 4, snapped: 3, walkingPairs: 3, unknownWalkingRange: 3 });
});

it('checks the 800 m limit before rounding and includes the destination snap distance', () => {
  const osm = ways([[0, 0], [950, 0]]);
  const { table } = buildWalks(osm, schedule([
    stop('A', 0, 0), stop('B', 790, 0), stop('C', 810, 0),
    stop('D', 790, 12), stop('E', 798, 0),
  ]));
  expect(table.walks.A).toEqual(['B', 790, 'E', 800]);
});

it('excludes stops 200 m apart with a 1.5 km walk across a river', () => {
  const osm = ways([[0, 0], [0, 650], [200, 650], [200, 0]]);
  const { table, stats } = buildWalks(osm, schedule([stop('Home', 0, 0), stop('Across', 200, 0)]));
  expect(table.walks).toEqual({ Across: [], Home: [] });
  expect(stats).toMatchObject({ walkingPairs: 0, straightPairs: 1, outsideWalkingRange: 1 });
});

it('finds a shorter path via a shared junction, including when the first path seen is longer', () => {
  const osm = ways([[0, 0], [0, 10], [300, 0]], [[0, 0], [100, 0], [300, 0]]);
  // The two ways share the same OSM endpoints, as ways at an actual junction do.
  (osm.elements.find(e => e.type === 'way' && e.id === 1) as { nodes: number[] }).nodes = [0, 101, 2];
  const { table } = buildWalks(osm, schedule([stop('A', 0, 0), stop('B', 300, 0)]));
  expect(table.walks).toEqual({ A: ['B', 300], B: ['A', 300] });
});

it('does not walk along a ramp or a divided highway with no sidewalk, and leaves a stop on one unmeasured', () => {
  // Way 0 is the highway; way 1 is a street that leaves both of its ends and loops 300 m away.
  const osm = ways([[0, 0], [500, 0]], [[0, 0], [0, 300], [500, 300], [500, 0]]);
  (osm.elements.find(e => e.type === 'way' && e.id === 1) as { nodes: number[] }).nodes = [0, 101, 102, 1];
  const stops = schedule([stop('OnHighway', 250, -5), stop('A', -5, 20), stop('B', 505, 20)]);
  expect(buildWalks(osm, stops).table.walks).toEqual({ A: ['OnHighway', 280, 'B', 550], B: ['OnHighway', 280, 'A', 550], OnHighway: ['A', 280, 'B', 280] });
  const blocked = buildWalks(tagged(osm, 0, { highway: 'trunk', oneway: 'yes', ref: 'NJ 3' }), stops);
  // Around the street loop is 1,070 m, over the limit, so A and B are not a walk.
  expect(blocked.table.walks).toEqual({ A: [], B: [] });
  expect(blocked.stats).toMatchObject({ snapped: 2, highwayStops: 1, outsideWalkingRange: 1, unknownWalkingRange: 2 });
  // A mapped sidewalk keeps the highway walkable.
  expect(buildWalks(tagged(osm, 0, { highway: 'trunk', oneway: 'yes', sidewalk: 'right' }), stops).table.walks.OnHighway).toEqual(['A', 280, 'B', 280]);
  // So does a walkable way mapped over the same segment, listed after the highway.
  const shared = tagged(osm, 0, { highway: 'trunk', oneway: 'yes' });
  shared.elements.push({ type: 'way', id: 2, nodes: [0, 1] });
  expect(buildWalks(shared, stops).table.walks.OnHighway).toEqual(['A', 280, 'B', 280]);
});

it.each([
  [{ highway: 'trunk_link', oneway: 'yes' }, true],
  [{ highway: 'trunk_link' }, true],
  [{ highway: 'trunk_link', foot: 'yes' }, false],
  [{ highway: 'trunk', oneway: 'yes', foot: 'use_sidepath' }, true],
  [{ highway: 'trunk', oneway: 'yes', 'sidewalk:left': 'yes' }, false],
  [{ highway: 'trunk', oneway: 'yes', sidewalk: 'separate' }, true],
  [{ highway: 'trunk' }, false],
  [{ highway: 'primary', oneway: 'yes' }, false],
])('treats %j as no walking: %s', (tags, expected) => {
  expect(noWalking(tags)).toBe(expected);
});

it('refuses a response saved from the old query without highway tags', () => {
  const osm = ways([[0, 0], [100, 0]]);
  expect(() => buildWalks({ ...osm, elements: osm.elements.filter(e => !('tags' in e)) }, schedule([stop('A', 0, 0)]))).toThrow('no highway tags');
});

it('measures walks of up to a mile from each station, apart from the stop pairs', () => {
  // A street from Far past Mid to Near station, and one across the tracks that is close in a straight line only.
  const osm = ways([[0, 0], [2000, 0]], [[0, 100], [500, 100]]);
  const stops = [stop('Mid', 900, 0), stop('Edge', 1600, 0), stop('Far', 1700, 0), stop('Across', 0, 100)];
  const rail = { stations: [{ name: 'Near', ...location(0, 0) }, { name: 'No path', ...location(0, 400) }] };
  const alone = buildWalks(osm, schedule(stops)).table;
  const { table, stats } = buildWalks(osm, schedule(stops), rail);
  expect(table.stations).toEqual({ maxM: 1610, at: { Near: [0, 0] }, walks: { Near: ['Mid', 900, 'Edge', 1600] } });
  expect({ ...table, stations: undefined }).toEqual({ ...alone, stations: undefined });
  expect(alone).not.toHaveProperty('stations');
  expect(stats).toMatchObject({ stops: 4, snapped: 4, stations: 2, stationsSnapped: 1 });
});
