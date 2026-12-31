import { gunzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import { buildRoads, mainRoadsBeyond } from '../../scripts/build-roads.mjs';
import { driveFrom, parseRoads } from '../../src/domain/roads';

const osmBase = '2026-12-26T00:00:00Z';
const box = [40.88, -74.02, 40.94, -73.96];
const node = (id: number, x: number, y = 0) => ({ type: 'node', id, lat: 40.9 + y / 111_194.9266, lon: -74 + x / 84_045 });
const way = (id: number, nodes: number[], tags = {}) => ({ type: 'way', id, nodes, tags: { highway: 'residential', ...tags } });
const relation = (id: number, tags: Record<string, string>, from = 1, via = 2, to?: number) => ({
  type: 'relation', id, tags: { type: 'restriction', ...tags },
  members: [
    { role: 'from', type: 'way', ref: from }, { role: 'via', type: 'node', ref: via },
    ...(to === undefined ? [] : [{ role: 'to', type: 'way', ref: to }]),
  ],
});
const osm = (...elements: object[]) => ({ osm3s: { timestamp_osm_base: osmBase }, elements });
const unzipped = (bytes: Uint8Array) => Uint8Array.from(bytes).buffer;

it('packs a deterministic gzipped file, retains curved geometry within 8 m, and merges tags-only controls', () => {
  const source = osm(node(1, 0), node(2, 100, 4), node(3, 200, 46), node(4, 300, 45),
    node(5, 400, 46), way(1, [1, 2, 3, 4, 5], { maxspeed: '40 mph' }),
    { type: 'node', id: 3, tags: { highway: 'traffic_signals' } });
  const { gzip, bytes } = buildRoads(source, box);
  expect(buildRoads(source, box).gzip.equals(gzip)).toBe(true);
  expect(gunzipSync(gzip).equals(bytes)).toBe(true);
  const graph = parseRoads(unzipped(bytes));
  expect(graph.header).toMatchObject({ v: 1, model: 1, osmBase, box, counts: { nodes: 2, edges: 1 } });
  const edge = graph.edges[0]!;
  expect(edge.shape.length).toBeLessThan(5);
  expect(edge.controls).toHaveLength(1);
  expect(edge.delay).toBe(12);
  // Measure each original node against every surviving segment in an independent local metre projection.
  for (const original of source.elements.slice(0, 5) as ReturnType<typeof node>[]) {
    const gaps = edge.shape.slice(1).map((b, i) => {
      const a = edge.shape[i]!;
      const dx = (b.lon - a.lon) * 84_045;
      const dy = (b.lat - a.lat) * 111_194.9266;
      const x = (original.lon - a.lon) * 84_045;
      const y = (original.lat - a.lat) * 111_194.9266;
      const t = Math.max(0, Math.min(1, (x * dx + y * dy) / (dx ** 2 + dy ** 2)));
      return Math.hypot(x - dx * t, y - dy * t);
    });
    expect(Math.min(...gaps)).toBeLessThanOrEqual(8);
  }
  expect(edge.seconds).toBeCloseTo(edge.metres / (40 * 0.8 * 0.44704));
});

it('splits where a way meets itself or another way, and drops disconnected and one-way spurs', () => {
  const { header, stats } = buildRoads(osm(
    node(1, 0), node(2, 300), node(3, 450, 200), node(4, 300, 400), node(5, 0, 400),
    node(6, 500), node(7, 700), node(8, 900), node(9, 900, 150),
    way(1, [1, 2, 3, 4, 2, 5]), way(2, [3, 6]),
    way(3, [6, 7], { oneway: 'yes' }), way(4, [8, 9]),
  ), box);
  expect(header.counts).toMatchObject({ nodes: 5, edges: 5 });
  expect(stats.dropped).toEqual({ junctions: 3, edges: 2, directedEdges: 3 });
});

it('excludes reversible, conditional closures, and bus-only ways, and reports skipped restrictions by reason', () => {
  const { header, stats } = buildRoads(osm(
    node(1, 0), node(2, 300), node(3, 600), node(4, 300, 350),
    way(1, [1, 2]), way(2, [2, 3]), way(3, [2, 4]),
    way(4, [1, 4], { oneway: 'reversible' }),
    way(5, [3, 4], { 'motor_vehicle:conditional': 'no @ (Mo-Fr 07:00-09:00)' }),
    way(6, [1, 4], { 'access:conditional': 'no @ (Mo-Fr 07:00-09:00)' }),
    way(7, [1, 3], { bus: 'designated', motor_vehicle: 'no' }),
    relation(1, { restriction: 'no_right_turn', except: 'bus; motorcar' }, 1, 2, 2),
    relation(2, { restriction: 'no_right_turn', except: 'motor_vehicle' }, 1, 2, 2),
    relation(3, { 'restriction:hgv': 'no_right_turn' }, 1, 2, 2),
    relation(4, { 'restriction:bus:conditional': 'no_right_turn @ (07:00-09:00)' }, 1, 2, 2),
    relation(5, { restriction: 'no_right_turn' }),
    relation(6, { 'restriction:conditional': 'no_straight_on @ (07:00-09:00)' }, 1, 2, 2),
  ), box);
  expect(header.counts.edges).toBe(3);
  expect(stats.waysSkipped).toEqual({ reversible: 1, conditionalClosure: 2, accessOrClass: 1 });
  expect(stats.restrictionsKept).toBe(1);
  expect(stats.restrictionsSkipped).toEqual({ carExcepted: 2, hgvOrBusOnly: 2, missingMember: 1 });
});

it.each([
  { 'motor_vehicle:conditional': 'yes @ (06:00-22:00); no @ (22:00-06:00)' },
  { 'motor_vehicle:conditional': 'private @ 07:00-10:00' },
  { 'motor_vehicle:conditional': 'destination @ (08:00-20:00)' },
  { 'motorcar:conditional': 'no @ (07:00-09:00)' },
  { motorcar: 'no' }, { motorcar: 'private' }, { motor_vehicle: 'destination' },
  { access: 'customers' }, { motor_vehicle: 'delivery' }, { vehicle: 'no' }, { access: 'yes', vehicle: 'private' },
  { 'vehicle:conditional': 'no @ (22:00-06:00)' }, { 'access:conditional': 'permit @ (Sa-Su)' },
])('never drives through a road that is closed to cars at any time: %o', tags => {
  const { header } = buildRoads(osm(node(1, 0), node(2, 300), node(3, 300, 300),
    way(1, [1, 2]), way(2, [2, 3]), way(3, [1, 3], tags)), box);
  expect(header.counts.edges).toBe(2);
});

it.each([
  { access: 'private', motor_vehicle: 'yes' }, { vehicle: 'no', motorcar: 'designated' }, { access: 'permissive' },
  { 'access:conditional': "permit @ height>14'0\"; permit @ weight>50000 lbs" },
  { 'access:conditional': 'yes @ (axles=2 AND weight<40 st)' },
])('keeps a road that every car may use: %o', tags => {
  const { header } = buildRoads(osm(node(1, 0), node(2, 300), node(3, 300, 300),
    way(1, [1, 2]), way(2, [2, 3]), way(3, [1, 3], tags)), box);
  expect(header.counts.edges).toBe(3);
});

it.each([
  [{ 'motor_vehicle:forward': 'no' }, 2], [{ 'motor_vehicle:backward': 'destination' }, 1],
  [{ 'motor_vehicle:backward:conditional': 'destination @ (06:00-22:00)' }, 1],
  [{ 'motor_vehicle:forward': 'no', 'motor_vehicle:forward:conditional': 'yes @ (20:00-06:00)' }, 2], [{}, 3],
])('closes only the direction that cars may not drive: %o', (tags, directions) => {
  const { bytes } = buildRoads(osm(node(1, 0), node(2, 300), node(3, 300, 300),
    way(1, [1, 2], tags), way(2, [2, 3]), way(3, [1, 3])), box);
  expect(parseRoads(unzipped(bytes)).edges.find(edge => edge.metres < 301 && edge.shape[0]!.lat === edge.shape.at(-1)!.lat)!.directions)
    .toBe(directions);
});

it.each([
  [{ barrier: 'gate' }, 700], [{ barrier: 'bollard' }, 700], [{ barrier: 'gate', access: 'private' }, 700],
  [{ barrier: 'lift_gate', motor_vehicle: 'customers' }, 700], [{ access: 'no' }, 700],
  [{ barrier: 'gate', motorcar: 'yes' }, 100], [{ barrier: 'lift_gate', access: 'destination', motorcar: 'yes' }, 100],
  [{ barrier: 'toll_booth' }, 100], [{ barrier: 'entrance' }, 100], [{ highway: 'crossing' }, 100],
])('drives past a point on the road only when cars may pass it: %o', (tags, expected) => {
  const drive = (at: number) => {
    const { bytes } = buildRoads(osm(node(1, 0), node(2, 100), node(3, 200), node(4, 200, 200), node(5, 0, 200),
      way(1, [1, 2, 3]), way(2, [3, 4, 5, 1]), { type: 'node', id: at, tags }), box);
    return driveFrom(parseRoads(unzipped(bytes)), node(0, 50), [node(0, 150)])[0]?.metres;
  };
  expect(drive(2)).toBeCloseTo(expected, 0);
});

it('separates every road that meets at a closed gate', () => {
  const build = (tags: object) => buildRoads(osm(node(1, 0), node(2, 300), node(3, 600), node(4, 300, 300), node(5, 600, 300),
    way(1, [1, 2, 3]), way(2, [2, 4]), way(3, [3, 5, 4]), { type: 'node', id: 2, tags }), box).header.counts;
  expect(build({})).toMatchObject({ nodes: 4, edges: 4 });
  // Two dead ends at the gate remain; the road on its other side is cut off.
  expect(build({ barrier: 'gate' })).toMatchObject({ nodes: 4, edges: 3 });
});

it('reads a speed limit without a unit as km/h', () => {
  const secondsAt = (maxspeed: string) => parseRoads(unzipped(buildRoads(osm(node(1, 0), node(2, 300),
    way(1, [1, 2], { maxspeed })), box).bytes)).edges[0]!.seconds;
  expect(secondsAt('40') / secondsAt('40 mph')).toBeCloseTo(1.609, 2);
  expect(secondsAt('40')).toBe(secondsAt('40 km/h'));
  expect(secondsAt('40 knots')).toBe(secondsAt('signals'));
});

it('ignores a mistyped speed limit that would make a drive look far too short', () => {
  const secondsAt = (maxspeed?: string) => parseRoads(unzipped(buildRoads(osm(node(1, 0), node(2, 300),
    way(1, [1, 2], maxspeed ? { maxspeed } : {})), box).bytes)).edges[0]!.seconds;
  expect(secondsAt('350 mph')).toBe(secondsAt());
  expect(secondsAt('75 mph')).toBeCloseTo(secondsAt() / 3);
  expect(secondsAt('4 mph')).toBeGreaterThan(secondsAt());
});

it('refuses partial or unusable input', () => {
  expect(() => buildRoads({ ...osm(), remark: 'timed out' }, box)).toThrow('incomplete Overpass');
  expect(() => buildRoads(osm(node(1, 0), way(1, [1, 2])), box)).toThrow('missing a way node');
  expect(() => buildRoads(osm(node(1, 0), node(2, 300), way(1, [1, 2], { oneway: 'yes' })), box)).toThrow('No connected roads');
});

it('keeps every street inside the box and only through roads beyond it', () => {
  const inside = [40.899, -74.001, 40.901, -73.999];
  const kept = mainRoadsBeyond(osm(node(1, 0), node(2, 500), node(3, 1000), node(4, 1500), node(5, 2000),
    way(1, [1, 2]), way(2, [2, 3]), way(3, [2, 4], { highway: 'tertiary' }), way(4, [4, 5], { highway: 'unclassified' }), relation(9, { restriction: 'no_left_turn' })), inside);
  expect(kept.osm3s.timestamp_osm_base).toBe(osmBase);
  expect(kept.elements.map(({ type, id }: { type: string; id: number }) => `${type} ${id}`)).toEqual(['node 1', 'node 2', 'node 4', 'way 1', 'way 3', 'relation 9']);
});

it('keeps the street an only-turn passes through, so the rule holds at its own corner and nowhere else', () => {
  const wide = (tags: Record<string, string>) => mainRoadsBeyond(osm(node(1, 0), node(2, 500), node(3, 1000), node(4, 1500), way(1, [1, 2], { highway: 'tertiary' }), way(2, [2, 3]), way(3, [3, 4], { highway: 'tertiary' }),
    { type: 'relation', id: 9, tags: { type: 'restriction', ...tags }, members: [{ role: 'from', type: 'way', ref: 1 }, { role: 'via', type: 'way', ref: 2 }, { role: 'to', type: 'way', ref: 3 }] }), [41, -73, 41.1, -72.9]);
  const ways = (kept: { elements: { type: string; id: number }[] }) => kept.elements.filter(({ type }) => type === 'way').map(({ id }) => id);
  expect(ways(wide({ restriction: 'only_straight_on' }))).toEqual([1, 2, 3]);
  expect(ways(wide({ restriction: 'no_u_turn' }))).toEqual([1, 3]);
});
