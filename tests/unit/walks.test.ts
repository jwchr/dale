import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { distanceM } from '../../src/domain/direction';
import { rescueOptions } from '../../src/domain/rescue';
import { zonedWallTime } from '../../src/domain/time';
import type { Dataset } from '../../src/domain/types';
import { parseWalks, stationWalkM, walkCovers, walkM } from '../../src/domain/walks';

const now = zonedWallTime(2026, 11, 19, 17, 30, 'America/New_York');
const ds: Dataset = {
  meta: { demo: true, source: 'synthetic', feedVersion: 'synthetic', builtAt: '2026-11-19T10:00:00Z', timezone: 'America/New_York' },
  routes: [{ id: 'R1', shortName: '99', longName: 'Test route' }],
  stops: [
    { id: 'Board', name: 'Board', lat: 40.8, lon: -74 },
    { id: 'H', name: 'Home', lat: 41, lon: -74 },
    { id: 'Detour', name: 'Across a river', lat: 41.0018, lon: -74 },
    { id: 'Nearby', name: 'Close by', lat: 41.001, lon: -74 },
    { id: 'Footpath', name: 'Footpath', lat: 40.998, lon: -74 },
    { id: 'Missing', name: 'Unmapped', lat: 41.004, lon: -74 },
  ],
  patterns: [
    { id: 'P1', routeId: 'R1', directionId: 1, headsign: 'Across a river', stopIds: ['Board', 'Detour'] },
    { id: 'P2', routeId: 'R1', directionId: 1, headsign: 'Close by', stopIds: ['Board', 'Nearby'] },
    { id: 'P3', routeId: 'R1', directionId: 1, headsign: 'Footpath', stopIds: ['Board', 'Nearby', 'Footpath'] },
    { id: 'P4', routeId: 'R1', directionId: 1, headsign: 'Unmapped', stopIds: ['Board', 'Missing'] },
  ],
  trips: [
    { id: 'X1', patternId: 'P1', serviceId: 'ALL', times: [64800, 65400] },
    { id: 'X2', patternId: 'P2', serviceId: 'ALL', times: [64800, 65400] },
    { id: 'X3', patternId: 'P3', serviceId: 'ALL', times: [64800, 65300, 65400] },
    { id: 'X4', patternId: 'P4', serviceId: 'ALL', times: [64800, 65400] },
  ],
  calendars: { ALL: { days: [true, true, true, true, true, true, true], start: '20260101', end: '20271231', added: [], removed: [] } },
};

const metadata = {
  v: 1, source: '© OpenStreetMap contributors, ODbL 1.0', osmBase: '2026-11-19T10:00:00Z', feedVersion: 'synthetic', maxM: 800,
};

const spot = (id: string) => { const s = ds.stops.find(x => x.id === id); return s ? [s.lat!, s.lon!] : [40.9, -74.1]; };
const atFor = (walks: Record<string, unknown>) => Object.fromEntries(Object.keys(walks).map(id => [id, spot(id)]));
const table = (walks: Record<string, (string | number)[]>, at = atFor(walks)) => parseWalks({ ...metadata, at, walks });

it('looks up only the ordered pair and keeps empty coverage rows and zero metres', () => {
  const parsed = table({ A: ['B', 0, 'C', 800], B: ['A', 60], C: [] });
  expect(walkM(parsed, 'A', 'B')).toBe(0);
  expect(walkM(parsed, 'B', 'A')).toBe(60);
  expect(walkM(parsed, 'A', 'C')).toBe(800);
  expect(walkM(parsed, 'C', 'A')).toBeUndefined();
  expect(walkM(parsed, 'missing', 'A')).toBeUndefined();
  expect(parsed.walks.has('C')).toBe(true);
});

it.each([
  { v: 2 }, { at: undefined }, { at: {} }, { at: { A: [91, -74] } }, { at: { A: [40.9] } }, { at: { A: ['40.9', -74] } }, { maxM: 0 }, { source: '' }, { osmBase: 'yesterday' }, { feedVersion: null }, { walks: [] },
])('rejects the entire file with invalid metadata or walks object (%j)', patch => {
  expect(() => parseWalks({ ...metadata, at: atFor({ A: 0 }), walks: { A: ['B', 20] }, ...patch })).toThrow('Invalid walking distances');
});

it.each([
  'A,100', ['A'], ...[-1, 801, NaN, Infinity, '20'].map(m => ['A', m]),
  [42, 10], ['B', 10], ['A', 5, 'A', 10],
].map(pairs => ({ pairs })))('rejects the entire file with one invalid row (%j)', ({ pairs }) => {
  expect(() => parseWalks({ ...metadata, at: atFor({ A: 0, B: 0 }), walks: { A: ['B', 20], B: pairs } })).toThrow('Invalid walking distances');
});

it('drops the detour, picks and sorts drop-offs by walking distance, and labels uncovered stops', () => {
  const walks = table({ H: ['Nearby', 120, 'Footpath', 700, 'Detour', 300], Detour: [], Nearby: ['H', 800], Footpath: ['H', 240] });
  const result = rescueOptions(ds, 'Board', 'H', now, undefined, undefined, undefined, undefined, walks);
  expect(result.nearHome.map(o => [o.dep.tripId, o.alightStopId, o.walkM, o.straightLineM, o.straightLineFallback])).toEqual([
    ['X3', 'Footpath', 240, 222, undefined],
    ['X4', 'Missing', undefined, 445, true],
    ['X2', 'Nearby', 800, 111, undefined],
  ]);
  expect(result.limitations).not.toContain('walk_straight_line_only');
});

it('uses straight-line distances with the original result shape when there is no table', () => {
  const result = rescueOptions(ds, 'Board', 'H', now);
  expect(result.nearHome.map(o => [o.dep.tripId, o.alightStopId, o.straightLineM])).toEqual([
    ['X3', 'Nearby', 111], ['X2', 'Nearby', 111], ['X1', 'Detour', 200], ['X4', 'Missing', 445],
  ]);
  expect(result.nearHome.every(o => !('walkM' in o) && !('straightLineFallback' in o))).toBe(true);
  expect(result.limitations).toContain('walk_straight_line_only');
});

it('rejects a mapped walk over 800 m even if the input table covers longer walks', () => {
  const walks = parseWalks({ ...metadata, maxM: 900, at: atFor({ Detour: 0, H: 0 }), walks: { Detour: ['H', 810], H: [] } });
  const result = rescueOptions(ds, 'Board', 'H', now, undefined, undefined, undefined, undefined, walks);
  expect(result.nearHome.map(o => o.alightStopId)).not.toContain('Detour');
});

it('ignores a table measured to less than the near-home range and keeps the straight-line result', () => {
  const walks = parseWalks({ ...metadata, maxM: 700, at: atFor({ H: 0, Footpath: 0 }), walks: { H: ['Footpath', 240], Footpath: ['H', 240] } });
  const result = rescueOptions(ds, 'Board', 'H', now, undefined, undefined, undefined, undefined, walks);
  expect(result.nearHome).toEqual(rescueOptions(ds, 'Board', 'H', now).nearHome);
  expect(result.limitations).toContain('walk_straight_line_only');
});

it('falls back when the home stop is missing from the table', () => {
  const walks = table({ Detour: [] });
  const result = rescueOptions(ds, 'Board', 'H', now, undefined, undefined, undefined, undefined, walks);
  const detour = result.nearHome.find(o => o.alightStopId === 'Detour');
  expect(detour).toMatchObject({ straightLineM: 200, straightLineFallback: true });
});

it('keeps walks for stops within 25 m of where they were measured and falls back for moved stops', () => {
  const rows = { H: [], Footpath: ['H', 240], Nearby: ['H', 800] };
  const near = table(rows, { ...atFor(rows), Footpath: [40.998 + 0.0002, -74] });
  expect(walkCovers(near, ds.stops.find(s => s.id === 'Footpath'))).toBe(true);
  const moved = table(rows, { ...atFor(rows), Footpath: [40.998 + 0.0003, -74] });
  expect(walkCovers(moved, ds.stops.find(s => s.id === 'Footpath'))).toBe(false);
  const result = rescueOptions(ds, 'Board', 'H', now, undefined, undefined, undefined, undefined, moved);
  expect(result.nearHome.find(o => o.dep.tripId === 'X3')).toMatchObject({ alightStopId: 'Footpath', straightLineM: 222, straightLineFallback: true });
  const footpath = rescueOptions(ds, 'Board', 'H', now, undefined, undefined, undefined, undefined,
    parseWalks({ ...metadata, at: { ...atFor(rows), Nearby: [41.002, -74] }, walks: rows }));
  expect(footpath.nearHome.find(o => o.dep.tripId === 'X2')).toMatchObject({ alightStopId: 'Nearby', straightLineM: 111, straightLineFallback: true });
});

it('falls back for every stop when home moved since it was measured', () => {
  const rows = { H: [], Footpath: ['H', 240], Detour: [] };
  const result = rescueOptions(ds, 'Board', 'H', now, undefined, undefined, undefined, undefined, table(rows, { ...atFor(rows), H: [41.001, -74] }));
  expect(result.nearHome.find(o => o.alightStopId === 'Detour')).toMatchObject({ straightLineM: 200, straightLineFallback: true });
  expect(result.nearHome.every(o => o.walkM === undefined)).toBe(true);
  expect(result.limitations).toContain('walk_straight_line_only');
});

it.each([
  { name: 'whitespace-only source', patch: { source: '  ' } },
  { name: 'non-numeric distance limit', patch: { maxM: '800' } },
  { name: 'fractional distance limit', patch: { maxM: 800.5 } },
  { name: 'zero distance limit even with no walks', patch: { maxM: 0, walks: { A: [] } } },
  { name: 'null walks object', patch: { walks: null } },
  { name: 'blank origin', patch: { walks: { '': [] }, at: { '': [0, 0] } } },
  { name: 'blank destination', patch: { walks: { A: [' ', 100] } } },
  { name: 'empty non-array row', patch: { walks: { A: '' } } },
  { name: 'extra measured stop', patch: { at: { A: [0, 0], B: [0, 0] } } },
  { name: 'too many coordinates', patch: { at: { A: [0, 0, 1] } } },
  { name: 'array-like coordinates', patch: { at: { A: { 0: 0, 1: 0, length: 2 } } } },
  { name: 'string longitude', patch: { at: { A: [0, '0'] } } },
  { name: 'longitude past the date line', patch: { at: { A: [0, -180.01] } } },
])('refuses a walking table with $name', ({ patch }) => {
  expect(() => parseWalks({ ...metadata, at: { A: [0, 0] }, walks: { A: ['B', 100] }, ...patch }))
    .toThrow('Invalid walking distances');
});

it('refuses an incomplete walking pair even if the row inherits a numeric distance', () => {
  const pairs = ['B'];
  Object.setPrototypeOf(pairs, Object.create(Array.prototype, { 1: { value: 100 } }));
  expect(() => parseWalks({ ...metadata, at: { A: [0, 0] }, walks: { A: pairs } })).toThrow('Invalid walking distances');
});

it('keeps measured walks at the latitude and longitude limits', () => {
  const parsed = table({ A: ['B', 800], B: [] }, { A: [90, 180], B: [-90, -180] });
  expect(walkCovers(parsed, { id: 'A', lat: 90, lon: 180 })).toBe(true);
  expect(walkCovers(parsed, { id: 'B', lat: -90, lon: -180 })).toBe(true);
  expect(walkM(parsed, 'A', 'B')).toBe(800);
  expect(walkM(parsed, 'B', 'A')).toBeUndefined();
});

it('keeps a measured stop exactly 25 metres away and drops a farther stop', () => {
  const parsed = table({ A: ['B', 100] }, { A: [0, 0] });
  // At the equator even a small longitude step lies along a great circle (mean Earth radius 6,371 km).
  const longitudeAt25Metres = 0.00022483040147968264;
  expect(walkCovers(parsed, { id: 'A', lat: 0, lon: longitudeAt25Metres })).toBe(true);
  expect(walkCovers(parsed, { id: 'A', lat: 0, lon: 0.000225 })).toBe(false);
});

it('gives a station walk only between a station and a stop that stand where they were measured', () => {
  const rows = { H: [], Nearby: [] }, station = { name: 'Station', lat: 41.01, lon: -74 };
  const [home, nearby] = ['H', 'Nearby'].map(id => ds.stops.find(s => s.id === id) as { id: string; lat: number; lon: number });
  const stations = { maxM: 1610, at: { Station: [41.01, -74] }, walks: { Station: ['H', 1500] } };
  const walks = parseWalks({ ...metadata, at: atFor(rows), walks: rows, stations });
  expect(stationWalkM(walks, station, home!)).toBe(1500);
  expect(stationWalkM(walks, station, nearby!)).toBeUndefined();
  expect(stationWalkM(walks, { ...station, lat: 41.0103 }, home!)).toBeUndefined();
  expect(stationWalkM(walks, station, { ...home!, lat: 41.0003 })).toBeUndefined();
  expect(stationWalkM(table(rows), station, home!)).toBeUndefined();
  for (const bad of [[], { ...stations, at: {} }, { ...stations, walks: { Station: ['H', 1611] } }]) {
    expect(() => parseWalks({ ...metadata, at: atFor(rows), walks: rows, stations: bad })).toThrow('Invalid walking distances');
  }
});

it('ships station walks for the stations the app offers, none timed along a straight line', () => {
  const shipped = parseWalks(JSON.parse(readFileSync(new URL('../../public/data/walks.json', import.meta.url), 'utf8')));
  const rail = JSON.parse(readFileSync(new URL('../../public/data/rail.json', import.meta.url), 'utf8')) as { stations: { name: string; lat: number; lon: number }[] };
  for (const [name, at] of shipped.stations!.at) {
    const now = rail.stations.find(station => station.name === name);
    expect(now && distanceM(at, now), name).toBeLessThan(25);
    for (const [id, metres] of shipped.stations!.walks.get(name)!) expect(metres, `${name} to ${id}`).toBeGreaterThanOrEqual(distanceM(at, shipped.at.get(id)!) - 10);
  }
  expect(shipped.stations!.at.size).toBeGreaterThan(20);
});
