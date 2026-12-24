import { expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import { buildWalks } from '../../scripts/build-walks.mjs';

// Independently computed metres per degree at the equator on the 6,371 km reference sphere.
const degrees = (metres: number) => metres / 111_194.9266;
const location = (east: number, north: number) => ({ lon: degrees(east), lat: degrees(north) });
const stop = (id: string, east: number, north: number) => ({ id, ...location(east, north) });
function ways(...paths: [number, number][][]) {
  const elements = paths.flatMap((path, i) => {
    const nodes = path.map(([east, north], j) => ({ type: 'node', id: i * 100 + j, ...location(east, north) }));
    return [...nodes, { type: 'way', id: i, nodes: nodes.map(n => n.id) }];
  });
  return { osm3s: { timestamp_osm_base: '2026-11-19T10:00:00Z' }, elements };
}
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
  (osm.elements.at(-1) as { nodes: number[] }).nodes = [0, 101, 2];
  const { table } = buildWalks(osm, schedule([stop('A', 0, 0), stop('B', 300, 0)]));
  expect(table.walks).toEqual({ A: ['B', 300], B: ['A', 300] });
});
