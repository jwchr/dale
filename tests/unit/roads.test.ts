import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import { buildRoads } from '../../scripts/build-roads.mjs';
import { driveFrom, parseRoads, snapToRoad } from '../../src/domain/roads';

type XY = [number, number];
type Way = [number[], Record<string, string>?];
type Member = { role: 'from' | 'to' | 'via'; type: 'node' | 'way'; ref: number };
const point = (x: number, y: number) => ({ lat: 40.9 + y / 111_194.9266, lon: -74 + x / 84_045 });
const box = [40.89, -74.01, 40.92, -73.98];
const osmBase = '2026-12-26T00:00:00Z';
const oneWay = { oneway: 'yes' };
const fixture = (coords: XY[], ways: Way[], ...extras: object[]) => buildRoads({
  osm3s: { timestamp_osm_base: osmBase }, elements: [
    ...coords.map(([x, y], id) => ({ type: 'node', id, ...point(x, y) })),
    ...ways.map(([nodes, tags], id) => ({ type: 'way', id, nodes, tags: { highway: 'residential', ...tags } })),
    ...extras,
  ],
}, box);
const buffer = (bytes: Uint8Array) => Uint8Array.from(bytes).buffer;
const graph = (...args: Parameters<typeof fixture>) => parseRoads(buffer(fixture(...args).bytes));
const metres = (value: number | undefined, expected: number) => expect(Math.abs((value ?? Infinity) - expected)).toBeLessThan(1);
const seconds = (value: number | undefined, expected: number) => expect(Math.abs((value ?? Infinity) - expected)).toBeLessThan(0.15);
const restriction = (kind: string | Record<string, string>, from: number, via: number | number[], to: number) => {
  const members: Member[] = [
    { role: 'from', type: 'way', ref: from },
    ...(Array.isArray(via) ? via.map(ref => ({ role: 'via', type: 'way', ref }) as const)
      : [{ role: 'via', type: 'node', ref: via } as const]),
    { role: 'to', type: 'way', ref: to },
  ];
  return { type: 'relation', id: 1, tags: { type: 'restriction', ...(typeof kind === 'string' ? { restriction: kind } : kind) }, members };
};

const square: XY[] = [[0, 0], [400, 0], [400, 400], [0, 400]];

it('finds the legal distance both ways around one-way streets, including stops ahead and behind on the same edge', () => {
  const roads = graph(square, [[[0, 1], oneWay], [[1, 2], oneWay], [[2, 3], oneWay], [[3, 0], oneWay]]);
  const [ahead, behind] = driveFrom(roads, point(100, 0), [point(300, 0), point(50, 0)]);
  metres(ahead?.metres, 200);
  metres(behind?.metres, 1550);
  metres(driveFrom(roads, point(300, 0), [point(100, 0)])[0]?.metres, 1400);
  expect(driveFrom(roads, point(100, 0), [point(50, 0)], { maxSeconds: 30 })).toEqual([undefined]);
});

it.each(['roundabout', 'circular'])('follows the given %s direction around a closed OSM way', junction => {
  const roads = graph(square, [[[0, 1, 2, 3, 0], { junction }]]);
  metres(driveFrom(roads, point(100, 0), [point(50, 0)])[0]?.metres, 1550);
  metres(driveFrom(roads, point(100, 0), [point(300, 0)])[0]?.metres, 200);
});

it('honors reverse one-way tags and motorway defaults and their explicit override', () => {
  const reverse = graph(square, [[[0, 1], { oneway: '-1' }], [[1, 2], { oneway: '-1' }],
    [[2, 3], { oneway: '-1' }], [[3, 0], { oneway: '-1' }]]);
  metres(driveFrom(reverse, point(300, 0), [point(100, 0)])[0]?.metres, 200);
  metres(driveFrom(reverse, point(100, 0), [point(300, 0)])[0]?.metres, 1400);
  const ways = (motorway = {}): Way[] => [
    [[0, 1], { highway: 'motorway', ...motorway }], [[1, 2]], [[2, 3]], [[3, 0]],
  ];
  const origin: XY = [300, 0];
  const destination = point(0, 100);
  metres(driveFrom(graph(square, ways()), point(...origin), [destination])[0]?.metres, 1200);
  metres(driveFrom(graph(square, ways({ oneway: 'no' })), point(...origin), [destination])[0]?.metres, 400);
});

it('offers only the direction that is legal during a temporary one-way window', () => {
  const ways: Way[] = [
    [[0, 1], { oneway: 'no', 'oneway:conditional': 'yes @ (Mo-Fr 07:00-09:00)' }],
    [[1, 2]], [[2, 3]], [[3, 0]],
  ];
  const roads = graph(square, ways);
  metres(driveFrom(roads, point(100, 0), [point(300, 0)])[0]?.metres, 200);
  metres(driveFrom(roads, point(300, 0), [point(100, 0)])[0]?.metres, 1400);
});

const crossing: XY[] = [[0, 0], [400, 0], [800, 0], [400, 400], [400, -400]];
const streets: Way[] = [[[0, 1]], [[1, 2]], [[1, 3]], [[1, 4]]];

it.each([
  ['no_left_turn', 2, [400, 100]], ['no_right_turn', 3, [400, -100]], ['no_straight_on', 1, [500, 0]],
  ['no_entry', 1, [500, 0]], ['no_exit', 1, [500, 0]],
] as const)('enforces %s through its via node', (kind, to, [x, y]) => {
  const from = point(300, 0);
  expect(driveFrom(graph(crossing, streets), from, [point(x, y)], { maxSeconds: 30 })[0]).toBeDefined();
  const roads = graph(crossing, streets, restriction(kind, 0, 1, to));
  expect(driveFrom(roads, from, [point(x, y)], { maxSeconds: 30 })[0]).toBeUndefined();
});

it.each([
  ['only_left_turn', 2, [400, 100], [400, -100]],
  ['only_right_turn', 3, [400, -100], [500, 0]],
  ['only_straight_on', 1, [500, 0], [400, 100]],
] as const)('enforces %s without blocking its allowed continuation', (kind, to, [x, y], [u, v]) => {
  const roads = graph(crossing, streets, restriction(kind, 0, 1, to));
  const [allowed, forbidden] = driveFrom(roads, point(300, 0), [point(x, y), point(u, v)], { maxSeconds: 30 });
  metres(allowed?.metres, 200);
  expect(forbidden).toBeUndefined();
});

it('keeps an only-turn mandatory when its mapped exit is outside the retained network', () => {
  const roads = graph(crossing, [[[0, 1]], [[1, 2]], [[1, 3], oneWay]],
    restriction('only_left_turn', 0, 1, 2));
  expect(driveFrom(roads, point(300, 0), [point(500, 0)], { maxSeconds: 30 })).toEqual([undefined]);
});

it('handles same-way U-turn restrictions and treats conditional turn restrictions as always active', () => {
  const coords: XY[] = [[0, 0], [400, 0]];
  const ways: Way[] = [[[0, 1]]];
  const from = point(300, 0);
  const stop = point(200, 0);
  const heading = { heading: 90 };
  metres(driveFrom(graph(coords, ways, restriction('only_u_turn', 0, 1, 0)), from, [stop], heading)[0]?.metres, 300);
  expect(driveFrom(graph(coords, ways, restriction('no_u_turn', 0, 1, 0)), from, [stop], heading)).toEqual([undefined]);
  const always = graph(crossing, streets, restriction({
    restriction: 'no_right_turn', 'restriction:conditional': 'no_left_turn @ (07:00-09:00); no_straight_on @ (16:00-18:00)',
  }, 0, 1, 2));
  expect(driveFrom(always, point(300, 0), [point(400, 100)], { maxSeconds: 30 })).toEqual([undefined]);
  const timed = graph(crossing, streets, restriction('no_right_turn @ (07:00-09:00)', 0, 1, 3));
  expect(driveFrom(timed, point(300, 0), [point(400, -100)], { maxSeconds: 30 })).toEqual([undefined]);
});

it('keeps a later, legal arrival on the same via edges when the fastest arrival has a forbidden turn', () => {
  const coords: XY[] = [[0, 0], [200, 0], [200, 250], [600, 0], [950, 0], [1250, 0],
    [1550, 0], [800, -300]];
  const loop: Way[] = [
    [[0, 1], oneWay], [[1, 3], oneWay], [[1, 2], oneWay], [[2, 3], oneWay],
    [[3, 4], oneWay], [[4, 5], oneWay], [[5, 6], oneWay], [[6, 7, 0], oneWay],
  ];
  const from = point(100, 0);
  const stop = point(1400, 0);
  metres(driveFrom(graph(coords, loop), from, [stop], { maxSeconds: 250 })[0]?.metres, 1300);
  const roads = graph(coords, loop, restriction('no_straight_on', 1, [4, 5], 6));
  metres(driveFrom(roads, from, [stop], { maxSeconds: 250 })[0]?.metres, 1622);
  // Starting midway along a via way has no prohibited incoming turn to remember.
  metres(driveFrom(roads, point(800, 0), [stop])[0]?.metres, 600);
});

it('follows an only-U-turn sign at a junction that has other exits', () => {
  const roads = graph(crossing, streets, restriction('only_u_turn', 0, 1, 0));
  const [back, ahead] = driveFrom(roads, point(300, 0), [point(200, 0), point(500, 0)], { heading: 90, maxSeconds: 60 });
  metres(back?.metres, 300);
  expect(ahead).toBeUndefined();
});

it('requires the entire only-turn path through multiple via ways and through splits within a via way', () => {
  const coords: XY[] = [[0, 0], [300, 0], [450, 0], [600, 0], [900, 0], [1200, 0],
    [450, 400], [900, -400]];
  const ways: Way[] = [[[0, 1]], [[1, 2, 3]], [[3, 4]], [[4, 5]], [[2, 6]], [[4, 7]]];
  const roads = graph(coords, ways, restriction('only_straight_on', 0, [1, 2], 3));
  const [allowed, earlyExit, lateExit] = driveFrom(roads, point(200, 0),
    [point(1000, 0), point(450, 100), point(900, -100)], { maxSeconds: 100 });
  metres(allowed?.metres, 800);
  expect(earlyExit).toBeUndefined();
  expect(lateExit).toBeUndefined();
});

it('allows a U-turn at a dead end and forces a detour at a junction', () => {
  const roads = graph([[0, 0], [300, 0], [700, 0], [300, 250]], [[[0, 1]], [[1, 2]], [[1, 3]]]);
  metres(driveFrom(roads, point(200, 0), [point(100, 0)], { heading: 90 })[0]?.metres, 800);
  metres(driveFrom(roads, point(600, 0), [point(400, 0)], { heading: 90 })[0]?.metres, 400);
});

it('charges passing signals and stop signs on partial or full edges plus turns above 45 degrees', () => {
  const roads = graph([[0, 0], [150, 0], [300, 0], [300, 150], [300, 400]], [
    [[0, 1, 2], { highway: 'primary', maxspeed: '40 mph' }],
    [[2, 3, 4], { highway: 'residential', maxspeed: '70 km/h' }],
  ],
  { type: 'node', id: 1, tags: { highway: 'traffic_signals' } },
  { type: 'node', id: 2, tags: { highway: 'traffic_signals' } },
  { type: 'node', id: 3, tags: { highway: 'stop' } });
  const [before, after, turn] = driveFrom(roads, point(30, 0), [point(100, 0), point(250, 0), point(300, 250)]);
  seconds(before?.seconds, 70 / (40 * 0.85 * 0.44704));
  seconds(after?.seconds, 12 + 220 / (40 * 0.85 * 0.44704));
  seconds(turn?.seconds, 12 + 12 + 6 + 4 + 270 / (40 * 0.85 * 0.44704) + 250 / (70 / 1.609344 * 0.8 * 0.44704));
  seconds(driveFrom(roads, point(250, 0), [point(200, 0)])[0]?.seconds, 50 / (40 * 0.85 * 0.44704));
});

it.each([[8, 438], [30, 130]])('uses the slower side when GPS cannot tell two one-way roads %i m apart', (gap, expected) => {
  const roads = graph([[0, 0], [1000, 0], [1000, gap], [0, gap]],
    [[[0, 1], oneWay], [[1, 2], oneWay], [[2, 3], oneWay], [[3, 0], oneWay]]);
  const from = point(150, 1);
  const stop = [point(280, 0)];
  // The far road starts by driving away: 150 m back, 8 m across, 280 m along.
  metres(driveFrom(roads, from, stop)[0]?.metres, expected);
  metres(driveFrom(roads, from, stop, { heading: 90 })[0]?.metres, 130);
});

it('finds the car on its own side of a wide divided road when GPS puts it nearer the other side', () => {
  const roads = graph([[0, 0], [1000, 0], [1000, 15], [0, 15]],
    [[[0, 1], oneWay], [[1, 2], oneWay], [[2, 3], oneWay], [[3, 0], oneWay]]);
  metres(driveFrom(roads, point(150, 14), [point(280, 0)], { heading: 90 })[0]?.metres, 130);
});

it('leaves out a junction on the other side of a divided road when the heading says so', () => {
  const roads = graph([[0, 0], [1000, 0], [1000, 8], [150, 8], [0, 8]],
    [[[0, 1], oneWay], [[1, 2], oneWay], [[2, 3], oneWay], [[3, 4], oneWay], [[4, 0], oneWay]]);
  const from = point(150, 1);
  const stop = [point(280, 0)];
  metres(driveFrom(roads, from, stop, { heading: 90 })[0]?.metres, 130);
  metres(driveFrom(roads, from, stop)[0]?.metres, 438);
});

it('gives no time when a road the car may be on cannot reach the stop in time, or too many roads are in reach', () => {
  const roads = graph([[0, 0], [1000, 0], [1000, 8], [0, 8]],
    [[[0, 1], oneWay], [[1, 2], oneWay], [[2, 3], oneWay], [[3, 0], oneWay]]);
  expect(driveFrom(roads, point(150, 1), [point(280, 0)], { maxSeconds: 20 })).toEqual([undefined]);
  expect(driveFrom(roads, point(150, 1), [point(280, 0)], { maxSeconds: 20, heading: 90 })[0]).toBeDefined();
  const rows = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const crowded = graph(rows.flatMap((y): XY[] => [[0, y], [300, y]]), [
    ...rows.map((_, i): Way => [[2 * i, 2 * i + 1]]),
    ...rows.slice(1).map((_, i): Way => [[2 * i, 2 * i + 2]]),
  ]);
  expect(driveFrom(crowded, point(150, 4), [point(250, 4)])).toEqual([undefined]);
});

it.each([[[5, 6]], [[1, 9]], [[1]]])('stops at an only-turn whose rest is not in the map (%j)', via => {
  const cross: XY[] = [[0, 0], [300, 0], [600, 0], [300, 300], [300, -300]];
  const ways: Way[] = [[[0, 1]], [[1, 2]], [[1, 3]], [[1, 4]]];
  const from = point(100, 0);
  const stop = [point(300, 200)];
  metres(driveFrom(graph(cross, ways), from, stop, { heading: 90 })[0]?.metres, 400);
  expect(driveFrom(graph(cross, ways, restriction('only_straight_on', 0, via, 9)), from, stop, { heading: 90 })).toEqual([undefined]);
  metres(driveFrom(graph(cross, ways, restriction('no_straight_on', 0, via, 9)), from, stop, { heading: 90 })[0]?.metres, 400);
});

it('uses the legal end of a divided road instead of crossing to its opposite side', () => {
  const roads = graph([[0, 0], [1000, 0], [1000, 40], [0, 40]],
    [[[0, 1], oneWay], [[1, 2], oneWay], [[2, 3], oneWay], [[3, 0], oneWay]]);
  metres(driveFrom(roads, point(150, 0), [point(150, 40)])[0]?.metres, 1740);
});

it.each(['motorway', 'motorway_link', 'trunk_link'])('matches a stop beside a %s to the side road', highway => {
  const roads = graph([[0, 0], [700, 0], [700, 45], [0, 45]], [[[0, 1], { highway }], [[1, 2]], [[2, 3]], [[3, 0]]]);
  const stop = point(300, 2);
  const any = snapToRoad(roads, stop, { maxM: 60, forStop: false });
  const boarding = snapToRoad(roads, stop, { maxM: 60, forStop: true });
  expect(boarding?.edge).not.toBe(any?.edge);
  metres(any?.metres, 2);
  metres(boarding?.metres, 43);
  metres(driveFrom(roads, point(200, 45), [stop])[0]?.metres, 100);
  expect(snapToRoad(roads, stop, { maxM: 20, forStop: true })).toBeUndefined();
});

it('rejects car or stop positions outside the box, beyond the snap radius, or with invalid coordinates', () => {
  const roads = graph([[0, 0], [300, 0], [2000, 0]], [[[0, 1]], [[1, 2]]]);
  const outside = point(1800, 0); // The returned OSM way extends past the query box.
  const distant = point(200, 70);
  const inside = point(300, 0);
  expect(driveFrom(roads, outside, [inside])).toEqual([undefined]);
  expect(driveFrom(roads, distant, [inside])).toEqual([undefined]);
  expect(driveFrom(roads, inside, [outside, distant, { lat: NaN, lon: -74 }, undefined])).toEqual(Array(4).fill(undefined));
  metres(driveFrom(roads, point(200, 59), [point(250, 59)])[0]?.metres, 50);
});

it('handles a heading threshold, separate stop offsets, and stops already at the car', () => {
  const roads = graph([[0, 0], [700, 0]], [[[0, 1]]]);
  const from = point(300, 0);
  const stops = [point(310, 0), point(500, 0), point(250, 0), from];
  const [first, second, third, same] = driveFrom(roads, from, stops);
  metres(first?.metres, 10);
  metres(second?.metres, 200);
  metres(third?.metres, 50);
  expect(same).toEqual({ metres: 0, seconds: 0 });
  metres(driveFrom(roads, from, stops, { heading: 90 })[2]?.metres, 850);
  metres(driveFrom(roads, from, stops, { heading: 270 })[0]?.metres, 610);
  metres(driveFrom(roads, from, stops, { heading: 0 })[2]?.metres, 50);
});

it('chooses a faster legal route when it is longer in road metres', () => {
  const coords: XY[] = [[0, 0], [300, 0], [700, 0], [1000, 0], [500, 250]];
  const roads = graph(coords, [[[0, 1]], [[1, 2], { highway: 'living_street' }], [[2, 3]], [[1, 4, 2], { highway: 'primary' }]]);
  metres(driveFrom(roads, point(200, 0), [point(800, 0)])[0]?.metres, 840);
});

it('rejects invalid lengths, version, non-finite metadata, invalid arc indices, and extra bytes', () => {
  const { bytes, header } = fixture(crossing, streets, restriction('no_left_turn', 0, 1, 2));
  const changeHeader = (json: string) => {
    const prefix = Buffer.alloc(4);
    const raw = Buffer.from(json);
    prefix.writeUInt32LE(raw.length);
    return Buffer.concat([prefix, raw, bytes.subarray(4 + bytes.readUInt32LE(0))]);
  };
  const invalidArc = Buffer.from(bytes);
  invalidArc[invalidArc.length - 1] = 126;
  const changedEdgeCount = { ...header, counts: { ...header.counts, edges: header.counts.edges + 1 } };
  for (const bad of [
    new Uint8Array(0), bytes.subarray(0, -1), Buffer.concat([bytes, Buffer.of(0)]), invalidArc,
    changeHeader(JSON.stringify({ ...header, v: 2 })), changeHeader(JSON.stringify({ ...header, model: 2 })),
    changeHeader(JSON.stringify(header).replace('40.89', '1e400')), changeHeader(JSON.stringify(changedEdgeCount)),
  ]) {
    expect(() => parseRoads(buffer(bad))).toThrow(/^Invalid road map$/);
  }
});

it('rejects a damaged point far outside the map before indexing its road, and keeps a road that ends just outside', () => {
  const { bytes, header } = fixture([[0, 0], [300, 0]], [[[0, 1]]]);
  const withBox = (box: number[]) => {
    const raw = Buffer.from(JSON.stringify({ ...header, box }));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(raw.length);
    return buffer(Buffer.concat([prefix, raw, bytes.subarray(4 + bytes.readUInt32LE(0))]));
  };
  expect(parseRoads(withBox([40.95, -74.01, 41, -73.98])).edges).toHaveLength(1);
  for (const far of [[41.1, -74.01, 41.2, -73.98], [40.6, -74.01, 40.7, -73.98], [40.89, -73.8, 40.92, -73.7], [40.89, -74.3, 40.92, -74.2]]) {
    expect(() => parseRoads(withBox(far))).toThrow(/^Invalid road map$/);
  }
});

it('rejects a damaged box too wide for one region or touching the date line, and a damaged speed (Neon on #590)', () => {
  const { bytes, header } = fixture([[0, 0], [300, 0]], [[[0, 1]]]);
  const withBox = (box: number[]) => {
    const raw = Buffer.from(JSON.stringify({ ...header, box }));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(raw.length);
    return buffer(Buffer.concat([prefix, raw, bytes.subarray(4 + bytes.readUInt32LE(0))]));
  };
  expect(parseRoads(withBox([40, -75, 42, -73])).edges).toHaveLength(1);
  for (const bad of [[39.9, -75, 42, -73], [40, -75.1, 42, -73], [-89.99, -180, 89.99, 180]]) {
    expect(() => parseRoads(withBox(bad))).toThrow(/^Invalid road map$/);
  }
  const posted = (mph: number) => parseRoads(buffer(fixture([[0, 0], [300, 0]], [[[0, 1], { maxspeed: `${mph} mph` }]]).bytes));
  expect(posted(75).edges).toHaveLength(1);
  const fast = fixture([[0, 0], [300, 0]], [[[0, 1], { maxspeed: '75 mph' }]]).bytes;
  // 7,500 hundredths of a mile an hour, stored as two bytes; one damaged byte makes it 12,620.
  const at = fast.indexOf(Buffer.from([0xcc, 0x3a]));
  expect(at).toBeGreaterThan(0);
  fast[at + 1] = 0x62;
  expect(() => parseRoads(buffer(fast))).toThrow(/^Invalid road map$/);
});

it('routes among a dozen public road points in the supplied file and prints Node timings', () => {
  const compressed = readFileSync(new URL('../../public/data/roads.dat', import.meta.url));
  const bytes = gunzipSync(compressed);
  const started = performance.now();
  const roads = parseRoads(buffer(bytes));
  const parseMs = performance.now() - started;
  expect(compressed.byteLength).toBeLessThanOrEqual(1_500_000);
  expect(roads.header).toMatchObject({
    v: 1, model: 1, source: '© OpenStreetMap contributors, ODbL 1.0',
    osmBase: '2026-12-26T06:41:58Z', box: [40.74, -74.27, 41.01, -73.93],
  });
  expect(roads.header.counts.edges).toBeGreaterThan(50_000);
  // Public roads in Wayne, Clifton, Rutherford, Fort Lee, Englewood, Teaneck,
  // Hackensack, Paramus, Ridgewood, Fair Lawn, Paterson and Bergenfield, respectively.
  const points = [
    [40.9495345, -74.232584], [40.860259, -74.151908], [40.82664855, -74.1060284],
    [40.85016245, -73.97416115], [40.89289975, -73.9729851], [40.8895226, -74.0134639],
    [40.88813735, -74.0424539], [40.94829015, -74.0669552], [40.9810204, -74.11788085],
    [40.93753255, -74.12673305], [40.91474095, -74.1700539], [40.9288027, -73.9957877],
  ].map(([lat, lon]) => ({ lat: lat!, lon: lon! }));
  const timings: number[] = [];
  for (const from of points) {
    const begin = performance.now();
    const drives = driveFrom(roads, from, points);
    timings.push(performance.now() - begin);
    for (const [index, drive] of drives.entries()) {
      expect(drive, `route from ${points.indexOf(from)} to ${index}`).toBeDefined();
      if (points[index] === from) {
        // Another street within GPS error can add a few seconds.
        expect(drive!.seconds).toBeLessThan(15);
      } else {
        expect(drive!.metres).toBeGreaterThan(100);
        expect(drive!.seconds).toBeGreaterThan(0);
        expect(drive!.seconds).toBeLessThanOrEqual(2700);
      }
    }
  }
  process.stdout.write(`Real roads: parse and index ${parseMs.toFixed(1)} ms, 12 one-to-many runs ${Math.min(...timings).toFixed(1)}–${Math.max(...timings).toFixed(1)} ms (150 ms target)\n`);
});

it('takes a place off the roads to the nearest one within reach, and counts the way to it', () => {
  const roads = graph([[0, 0], [1000, 0]], [[[0, 1]]]);
  const [near, far, beyond] = [point(500, 100), point(500, 390), point(500, 450)];
  expect(driveFrom(roads, point(0, 0), [near])).toEqual([undefined]);
  const drives = driveFrom(roads, point(0, 0), [near, far, beyond], { reachM: 400 });
  metres(drives[0]?.metres, 500 + 130);
  metres(drives[1]?.metres, 500 + 507);
  expect(drives[2]).toBeUndefined();
  // The same from a start in a lot; a place on a road is not changed.
  metres(driveFrom(roads, near, [point(1000, 0)], { reachM: 400 })[0]?.metres, 130 + 500);
  expect(driveFrom(roads, point(0, 0), [point(900, 0)], { reachM: 400 })).toEqual(driveFrom(roads, point(0, 0), [point(900, 0)]));
});

it('counts a place in the same lot as across it, not out to the road and back', () => {
  const roads = graph([[0, 0], [1000, 0]], [[[0, 1]]]), opts = { reachM: 400 };
  const charger = point(500, 130);
  // Standing at it, and a few stalls along: the steps between them.
  expect(driveFrom(roads, charger, [charger], opts)[0]).toEqual({ seconds: 0, metres: 0 });
  metres(driveFrom(roads, point(520, 130), [charger], opts)[0]?.metres, 20 * 1.3);
  // Elsewhere in the same lot, nearer to it than it is to the road.
  metres(driveFrom(roads, point(420, 70), [charger], opts)[0]?.metres, 100 * 1.3);
  // Across the road from it, or farther along than the road is near: by the road, as before.
  metres(driveFrom(roads, point(500, -130), [charger], opts)[0]?.metres, 2 * 130 * 1.3);
  metres(driveFrom(roads, point(700, 130), [charger], opts)[0]?.metres, 200 + 2 * 130 * 1.3);
  // Two lots nearer to each other than to their roads, with a river between them: the roads are a long way round, and so is the drive.
  const banks = graph([[0, 0], [1000, 0], [1000, 400], [0, 400]], [[[0, 1]], [[1, 2]], [[2, 3]]]);
  metres(driveFrom(banks, point(200, 130), [point(200, 240)], opts)[0]?.metres, 800 + 400 + 800 + (130 + 160) * 1.3);
  // From the road itself the way in is counted as ever, and a missing stop still has no answer beside one that has.
  const [fromRoad, missing] = driveFrom(roads, point(500, 0), [charger, undefined], opts);
  metres(fromRoad?.metres, 130 * 1.3);
  expect(missing).toBeUndefined();
});

it('never takes two places on roads for the same spot, however near: across a divided road is the way round', () => {
  // The two sides of a divided road, 20 m apart: the other side is the length of it away.
  const roads = graph([[0, 0], [1000, 0], [1000, 20], [0, 20]], [[[0, 1], oneWay], [[1, 2], oneWay], [[2, 3], oneWay], [[3, 0], oneWay]]);
  metres(driveFrom(roads, point(150, 0), [point(150, 20)], { reachM: 400 })[0]?.metres, 850 + 20 + 850);
  // And a driving car is not there until the road says so: a stop just behind it is a way around.
  const street = graph([[0, 0], [1000, 0]], [[[0, 1]]]);
  metres(driveFrom(street, point(500, 0), [point(490, 0)], { heading: 90 })[0]?.metres, 500 + 510);
});

it('knows the drives of the Charge tab from town centers across North Jersey, in the wider file', () => {
  const compressed = readFileSync(new URL('../../public/data/roads-wide.dat', import.meta.url)), roads = parseRoads(buffer(gunzipSync(compressed)));
  expect(compressed.byteLength).toBeLessThanOrEqual(1_500_000);
  expect(roads.header).toMatchObject({ v: 1, model: 1, box: [40.45, -74.8, 41.36, -73.9] });
  expect(roads.header.counts.edges).toBeLessThan(150_000); // more takes an older phone too much memory
  const [hackensack, wayne, mahwah, morristown] = [[40.8859, -74.0435], [40.9254, -74.2765], [41.0887, -74.1435], [40.7968, -74.4815]].map(([lat, lon]) => ({ lat: lat!, lon: lon! }));
  const miles = (from: typeof hackensack, to: typeof hackensack) => driveFrom(roads, from!, [to], { reachM: 600, maxSeconds: 5400 })[0]!.metres / 1609.344;
  // TomTom's fastest drives between the same town centers, Dec 30, 2026: 34.4 and 16.4 miles.
  expect(Math.abs(miles(mahwah, morristown) - 34.4)).toBeLessThan(1);
  expect(Math.abs(miles(hackensack, wayne) - 16.4)).toBeLessThan(1);
});
