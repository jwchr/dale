import { expect, it } from 'vitest';
import { rescueOptions } from '../../src/domain/rescue';
import { zonedWallTime } from '../../src/domain/time';
import type { Dataset } from '../../src/domain/types';
import { parseWalks, walkCovers, walkM } from '../../src/domain/walks';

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
