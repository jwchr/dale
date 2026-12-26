import { expect, it } from 'vitest';
import { closePick, homePickSearch, homePickSearchTime, keptClose, type HomePickSearch } from '../../src/domain/homePicks';
import type { RescueWider } from '../../src/domain/rescue';
import { driveFrom, parseRoads } from '../../src/domain/roads';
import { parseRescueSchedule } from '../../src/domain/rescueSchedule';
import { gunzipSync } from 'node:zlib';
import { pickDataset, PICK_HOME, PICK_NOW, pickStop, pickTrip } from '../helpers/homePicksFixture';
// @ts-expect-error plain ESM script without declarations
import { buildRoads } from '../../scripts/build-roads.mjs';

const NOW = Date.parse(`${PICK_NOW}-05:00`);
const at = (minute: number) => NOW + (minute - 1460) * 60_000;
const search = (ds: ReturnType<typeof pickDataset>, wider: RescueWider = { state: 'missing', reason: 'not_offered' }, enabled = true) =>
  homePickSearch(ds, 'start', 'home', NOW, undefined, wider, undefined, enabled);
const drives = ({ candidates }: HomePickSearch, seconds: Record<string, number>) => candidates.map(({ option }) => {
  const s = seconds[option.alightStopId];
  return [s === undefined ? undefined : { seconds: s, metres: 1_000 }];
});

it('uses the saved home stop and hands the router only stop-to-home coordinates', () => {
  const ds = pickDataset();
  pickTrip(ds, 'bus', ['start', 'close'], [1470, 1500]);
  const result = search(ds);
  const { lat, lon } = ds.stops.find(s => s.id === 'close')!;
  expect(result.searches).toEqual([{ from: { lat, lon }, stops: [PICK_HOME] }]);
  expect(homePickSearch(ds, 'start', 'missing', NOW, undefined, { state: 'loading' }, undefined, true).searches).toEqual([]);
  // A printed timetable with no coordinates still provides a doorstep bus.
  const noCoordinates = { ...ds, stops: ds.stops.map(({ lat, lon, ...stop }) => stop), trips: [...ds.trips], patterns: [...ds.patterns] };
  pickTrip(noCoordinates, 'direct', ['start', 'home'], [1480, 1510]);
  const printed = search(noCoordinates);
  expect(printed.searches).toEqual([]);
  expect(printed.doorstep?.dep.tripId).toBe('direct');
});

it('takes the doorstep bus from the direct rows, including the home stop across the street', () => {
  const ds = pickDataset();
  ds.stops.push({ ...pickStop('twin', 20), twin: 'home' }, pickStop('change', 7_000));
  pickTrip(ds, 'first', ['start', 'change'], [1462, 1465]);
  pickTrip(ds, 'onward', ['change', 'home'], [1470, 1480]);
  pickTrip(ds, 'walk', ['start', 'twin'], [1463, 1484], { noDropOff: [1] });
  ds.stops.push(pickStop('walk-stop', 400));
  pickTrip(ds, 'near-walk', ['start', 'walk-stop'], [1463, 1485]);
  const before = search(ds);
  expect(before.result.transfers[0]?.second.dep.tripId).toBe('onward');
  expect(before.result.nearHome[0]?.dep.tripId).toBe('near-walk');
  expect(before.doorstep).toBeUndefined();
  const updated = structuredClone(ds);
  pickTrip(updated, 'across', ['start', 'twin'], [1480, 1510]);
  pickTrip(updated, 'later', ['start', 'home'], [1470, 1520]);
  const after = search(updated);
  expect(after.doorstep).toBe(after.result.options[0]);
  expect(after.doorstep).toMatchObject({ dep: { tripId: 'across' }, acrossFromHome: true });
  expect(after.candidates.map(x => x.option.alightStopId)).not.toContain('twin');
});

it('searches every allowed drop-off in range, even on a doorstep trip or where no walk is suggested', () => {
  const ds = pickDataset();
  ds.stops.push(pickStop('before', 150), pickStop('no-drop', 900), pickStop('edge-in', 4_999), pickStop('edge-out', 5_001), pickStop('after', 3_900));
  pickTrip(ds, 'direct', ['before', 'start', 'no-drop', 'close', 'edge-in', 'edge-out', 'home', 'after'],
    [1459, 1460, 1465, 1470, 1475, 1480, 1510, 1515], { noDropOff: [2] });
  pickTrip(ds, 'no-board', ['start', 'close'], [1460, 1461], { noPickup: [0] });
  pickTrip(ds, 'too-early', ['start', 'close', 'home'], [1458, 1462, 1470]);
  ds.stops.push(pickStop('late-stop', 950));
  pickTrip(ds, 'too-late', ['start', 'late-stop', 'home'], [1701, 1702, 1705]);
  ds.calendars['off'] = { ...ds.calendars['night']!, removed: ['20261119'] };
  pickTrip(ds, 'no-service', ['start', 'close'], [1460, 1461], {}, { serviceId: 'off' });
  const result = search(ds);
  expect(result.doorstep?.dep.tripId).toBe('direct');
  expect(result.candidates.map(x => [x.option.alightStopId, x.option.dep.tripId])).toEqual([['close', 'direct'], ['edge-in', 'direct'], ['after', 'direct']]);
});

it('shares midnight service dates, the grace minute and boarding across the street with Rescue', () => {
  const ds = pickDataset();
  ds.stops.push({ ...pickStop('across-start', 12_020), twin: 'start' });
  pickTrip(ds, 'past-midnight', ['across-start', 'close', 'home'], [1439, 1450, 1465]);
  const midnight = Date.parse('2026-11-20T00:00-05:00');
  const result = homePickSearch(ds, 'start', 'home', midnight, undefined, { state: 'loading' }, undefined, true);
  const ride = { dep: { tripId: 'past-midnight', serviceDate: '20261119' }, boardStopId: 'across-start', acrossFromBoard: true };
  expect(result.doorstep).toMatchObject(ride);
  expect(result.candidates[0]?.option).toMatchObject({ ...ride, arrives: at(1450) });
});

it('includes a wider-schedule bus after that schedule loads and marks it as wider', () => {
  const ds = pickDataset(), extra = pickDataset();
  extra.routes = [{ id: '167', shortName: '167', longName: 'Other route' }];
  extra.stops.push(pickStop('extra', 2_300));
  pickTrip(extra, 'wider', ['start', 'extra'], [1470, 1485], { routeId: '167' });
  const { realtime, ...meta } = extra.meta;
  const schedule = parseRescueSchedule({ ...extra, meta: { ...meta, rescue: { kind: 'rescue-routes' } }, officialFares: { state: 'absent', missing: ['fare_rules.txt'] } }, ds);
  expect(search(ds, { state: 'loading' }).candidates).toEqual([]);
  expect(search(ds, { state: 'ready', schedule }).candidates[0]?.option).toMatchObject({ alightStopId: 'extra', wider: true });
});

it('adds whole driving minutes rounded up with no pickup allowance', () => {
  const ds = pickDataset();
  pickTrip(ds, 'bus', ['start', 'close'], [1472, 1506]);
  const result = search(ds);
  expect(closePick(result, drives(result, { close: 301 }))).toMatchObject({ minutes: 6, homeAt: at(1512) });
  expect(closePick(result, drives(result, { close: 300 }))).toMatchObject({ minutes: 5, homeAt: at(1511) });
});

it('routes at most 24 distinct stops by earliest possible home time, using the first bus at each stop', () => {
  const ds = pickDataset();
  // 24 stops with a 20-second lower bound, plus an early bus with a >2-minute lower bound.
  for (let i = 0; i < 24; i++) {
    const stop = pickStop(`n${i}`, 650 + i);
    ds.stops.push(stop);
    pickTrip(ds, `trip${i}`, ['start', stop.id], [1461, 1502]);
  }
  ds.stops.push(pickStop('distant', 4_950), pickStop('late-close', 100), pickStop('fast-bound', 4_500));
  pickTrip(ds, 'distant-first', ['start', 'distant'], [1461, 1501]);
  pickTrip(ds, 'near-but-late', ['start', 'late-close'], [1461, 1503]);
  pickTrip(ds, 'fast-bound-bus', ['start', 'fast-bound'], [1461, 1500]);
  pickTrip(ds, 'slower-to-n0', ['start', 'n0'], [1470, 1503]);
  const result = search(ds);
  expect(result.searches).toHaveLength(24);
  expect(result.candidates.map(x => x.option.alightStopId)).toEqual(['fast-bound', ...Array.from({ length: 23 }, (_, i) => `n${i}`)]);
  expect(result.candidates[1]?.option.dep.tripId).toBe('trip0');
});

it('routes toward home on a real one-way graph and omits a stop with no drive', () => {
  const ds = pickDataset();
  const end = pickStop('end', 3_500);
  ds.stops.push(end);
  pickTrip(ds, 'close-bus', ['start', 'close'], [1472, 1506]);
  pickTrip(ds, 'unmapped-bus', ['start', 'end'], [1470, 1480]);
  const result = search(ds);
  const { gzip } = buildRoads({ osm3s: { timestamp_osm_base: '2026-12-01T00:00:00Z' }, elements: [
    ...[PICK_HOME, pickStop('edge', 3_000), { lat: PICK_HOME.lat + 0.01, lon: PICK_HOME.lon }].map(({ lat, lon }, id) => ({ type: 'node', id, lat, lon })),
    { type: 'way', id: 1, nodes: [0, 1], tags: { highway: 'residential', oneway: '-1' } },
    { type: 'way', id: 2, nodes: [0, 2, 1], tags: { highway: 'residential', oneway: 'yes' } },
  ] }, [40.85, -74.08, 40.95, -73.98]);
  const roads = parseRoads(Uint8Array.from(gunzipSync(gzip)).buffer);
  const answers = result.searches.map(({ from, stops }) => driveFrom(roads, from, stops));
  expect(answers).toEqual([[undefined], [expect.objectContaining({ seconds: expect.any(Number) })]]);
  expect(closePick(result, answers)).toMatchObject({ option: { dep: { tripId: 'close-bus' } }, minutes: 6 });
  expect(result.doorstep).toBeUndefined();
  expect(closePick(result, undefined)).toBeUndefined();
});

it('shows close only when it saves at least five minutes, or when there is no doorstep bus', () => {
  const ds = pickDataset();
  pickTrip(ds, 'bus', ['start', 'close'], [1472, 1506]);
  const closeOnly = search(ds);
  expect(closeOnly.doorstep).toBeUndefined();
  expect(closePick(closeOnly, drives(closeOnly, { close: 301 }))).toMatchObject({ homeAt: at(1512) });
  const updated = structuredClone(ds);
  pickTrip(updated, 'direct', ['start', 'home'], [1480, 1517]);
  const both = search(updated);
  expect(both.doorstep?.dep.tripId).toBe('direct');
  expect(closePick(both, drives(both, { close: 301 }))).toMatchObject({ homeAt: at(1512) });
  for (const seconds of [361, 601, 661]) {
    expect(closePick(both, drives(both, { close: seconds }))).toBeUndefined();
  }
  expect(closePick(both, undefined)).toBeUndefined();
});

it('breaks arrival ties by later departure and lower trip id for both picks', () => {
  const ds = pickDataset();
  ds.stops.push(pickStop('second', 2_800), pickStop('third', 2_900));
  pickTrip(ds, 'a', ['start', 'close', 'home'], [1470, 1502, 1524]);
  pickTrip(ds, 'c', ['start', 'second', 'home'], [1480, 1503, 1524]);
  pickTrip(ds, 'b', ['start', 'third', 'home'], [1480, 1504, 1524]);
  const result = search(ds);
  expect(result.doorstep?.dep.tripId).toBe('b');
  expect(closePick(result, drives(result, { close: 360, second: 300, third: 240 }))?.option.dep.tripId).toBe('b');
  expect(closePick(result, drives(result, { close: 300, second: 300, third: 240 }))?.option.dep.tripId).toBe('a');
});

it('keeps scheduled arrival and estimated flags at the exact boarding and drop-off calls', () => {
  const ds = pickDataset();
  pickTrip(ds, 'bus', ['start', 'close', 'home'], [1475, 1502, 1524], {}, { estimated: [0, 1], arrivals: [null, 1500 * 60, 1520 * 60] });
  const result = search(ds);
  expect(result.doorstep).toMatchObject({ dep: { estimated: true, departs: at(1475) }, arrives: at(1520), arrivesEstimated: false });
  expect(closePick(result, drives(result, { close: 300 }))).toMatchObject({ option: { arrives: at(1500), arrivesEstimated: true }, homeAt: at(1505) });
});

it('offers no picks on a search with picks disabled', () => {
  const ds = pickDataset();
  pickTrip(ds, 'direct', ['start', 'close', 'home'], [1475, 1502, 1524]);
  const away = search(ds, { state: 'loading' }, false);
  expect(away.result.options).toHaveLength(1);
  expect(away.searches).toEqual([]);
  expect(away.doorstep).toBeUndefined();
  expect(closePick(away, undefined)).toBeUndefined();
});

it('keeps the last close pick on a new minute only while its bus is still there and still worth it', () => {
  const ds = pickDataset();
  pickTrip(ds, 'bus', ['start', 'close'], [1472, 1506]);
  const first = search(ds);
  const close = closePick(first, drives(first, { close: 301 }));
  expect(close).toBeDefined();
  const later = (from: typeof ds, minute: number) =>
    homePickSearch(from, 'start', 'home', at(minute), undefined, { state: 'missing', reason: 'not_offered' }, undefined, true);
  expect(keptClose(later(ds, 1471), close)).toBe(close);
  expect(keptClose(later(ds, 1474), close)).toBeUndefined();
  expect(keptClose(first, undefined)).toBeUndefined();
  const updated = structuredClone(ds);
  pickTrip(updated, 'direct', ['start', 'home'], [1474, 1516]);
  expect(keptClose(later(updated, 1471), close)).toBeUndefined();
});

it('uses one search time per minute and advances it at the minute boundary', () => {
  expect(homePickSearchTime(NOW)).toBe(NOW);
  expect(homePickSearchTime(NOW + 59_999)).toBe(NOW);
  expect(homePickSearchTime(NOW + 60_000)).toBe(NOW + 60_000);
});
