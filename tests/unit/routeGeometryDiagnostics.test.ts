import { describe, expect, it } from 'vitest';
import type { Dataset } from '../../src/domain/types';
import baseline from '../fixtures/route-geometry-baseline.json';
import { distanceM } from '../../src/domain/direction';
import { parseRouteGeometry, MAX_GEOMETRY_TRIPS as PARSE_TRIPS, MAX_GEOMETRY_BYTES } from '../../src/domain/routeDistance';
import {
  buildRouteGeometry, buildRouteGeometryWithReport, GeometryError, geometryFailureDiagnostic,
  GEOMETRY_COUNT_KEYS, GEOMETRY_FAILURE_REASONS, geometryLeftOut, MAX_GEOMETRY_TRIPS,
// @ts-expect-error pure ESM build helper without declaration files
} from '../../scripts/route-geometry.mjs';
import { geometryV1 } from '../helpers/geometryV1';

// Synthetic only. Sentinel IDs and distinctive coordinates prove nothing identifying reaches the diagnostic.
const SHA = 'c'.repeat(64), VERSION = SHA.slice(0, 12);
const A = { lat: 40.123457, lon: -74.234567 }, B = { lat: 40.123457, lon: -74.224567 }, C = { lat: 40.133457, lon: -74.224567 };
const AB = distanceM(A, B), BC = distanceM(B, C);
const SECRETS = /PRIVTRIP|PRIVSHAPE|PRIVSTOP|PRIVPAT|40\.1|74\.2/;

function dataset(tripIds = ['PRIVTRIP_A', 'PRIVTRIP_B']): Dataset {
  return {
    meta: { demo: false, source: 'Synthetic test only', timezone: 'America/New_York', feedVersion: VERSION, builtAt: '2026-11-11T00:00:00Z', realtime: { provider: 'njt-bus-g2' } },
    routes: [{ id: 'r', shortName: '165', longName: 'Synthetic test' }],
    stops: [{ id: 'PRIVSTOP_A', name: 'A', ...A }, { id: 'PRIVSTOP_B', name: 'B', ...B }, { id: 'PRIVSTOP_C', name: 'C', ...C }],
    patterns: [{ id: 'PRIVPAT', routeId: 'r', directionId: 0, headsign: 'Synthetic', stopIds: ['PRIVSTOP_A', 'PRIVSTOP_B', 'PRIVSTOP_C'] }],
    trips: tripIds.map(id => ({ id, patternId: 'PRIVPAT', serviceId: 's', times: [0, 600, 1200] })),
    calendars: { s: { days: [true, true, true, true, true, true, true], start: '20260101', end: '20261231', added: [], removed: [] } },
  };
}
function files(): Record<string, string | undefined> {
  return {
    'trips.txt': 'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\nr,s,PRIVTRIP_A,Synthetic,0,PRIVSHAPE\nr,s,PRIVTRIP_B,Synthetic,0,PRIVSHAPE\n',
    'shapes.txt': `shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled\nPRIVSHAPE,${A.lat},${A.lon},1,0\nPRIVSHAPE,${B.lat},${B.lon},2,17\nPRIVSHAPE,${C.lat},${C.lon},3,35\n`,
    'stop_times.txt': 'trip_id,stop_id,stop_sequence,shape_dist_traveled\nPRIVTRIP_A,PRIVSTOP_A,1,0\nPRIVTRIP_A,PRIVSTOP_B,2,17\nPRIVTRIP_A,PRIVSTOP_C,3,35\nPRIVTRIP_B,PRIVSTOP_A,1,0\nPRIVTRIP_B,PRIVSTOP_B,2,17\nPRIVTRIP_B,PRIVSTOP_C,3,35\n',
  };
}
function failure(run: () => unknown) {
  try { run(); } catch (error) { return error as GeometryError; }
  throw new Error('expected a geometry failure');
}
function expectPrivate(diagnostic: unknown) {
  const text = JSON.stringify(diagnostic);
  expect(text).not.toMatch(SECRETS);
  expect(Object.keys(diagnostic as object)).toEqual(['v', 'reason', 'counts']);
}

type Case = [string, (f: Record<string, string | undefined>, ds: Dataset) => void, Record<string, number>];
const cases: Case[] = [
  ['stop times without a measure column', f => { f['stop_times.txt'] = f['stop_times.txt']!.replace(/,shape_dist_traveled|,(0|17|35)(?=\n)/g, ''); },
    { stopTimeMeasureColumn: 0, tripMissingMeasure: 2 }],
  ['shapes without a measure column', f => { f['shapes.txt'] = f['shapes.txt']!.replace(/,shape_dist_traveled|,(0|17|35)(?=\n)/g, ''); },
    { shapeMeasureColumn: 0, shapeInvalidMeasure: 1, validShapes: 0, tripNoShape: 2 }],
  ['no shapes file', f => { f['shapes.txt'] = undefined; }, { shapesFile: 0, sourceTripRows: 0 }],
  ['stop measure beyond the shape', f => { f['stop_times.txt'] = f['stop_times.txt']!.replace('PRIVTRIP_A,PRIVSTOP_B,2,17', 'PRIVTRIP_A,PRIVSTOP_B,2,99'); },
    { tripMeasureOutOfRange: 1, matchedTrips: 1 }],
  ['stop measure moving backward', f => { f['stop_times.txt'] = f['stop_times.txt']!.replace('PRIVTRIP_A,PRIVSTOP_C,3,35', 'PRIVTRIP_A,PRIVSTOP_C,3,5'); },
    { tripBackward: 1, matchedTrips: 1 }],
  // B moved onto C: on the shape line, but its measure (17) is about half the shape measure there (35).
  ['stop far from its mapped point', (_, ds) => { ds.stops[1]!.lat = B.lat + 0.01; }, { tripStopDistance: 2, matchedTrips: 0,
    farFirstAtMiddleStop: 2, farFirst1To5km: 2, farTripSomeStops: 2, farFirstNearShapeLine: 2, farRatioOther: 2 }],
  ['stop without coordinates', (_, ds) => { delete (ds.stops[1] as { lat?: number }).lat; }, { tripStopCoordinates: 2 }],
  ['stop order differing from the pattern', f => { f['stop_times.txt'] = f['stop_times.txt']!.replace('PRIVTRIP_B,PRIVSTOP_B,2,17', 'PRIVTRIP_B,PRIVSTOP_C,2,17'); },
    { tripStopMismatch: 1, matchedTrips: 1 }],
  ['missing stop call', f => { f['stop_times.txt'] = f['stop_times.txt']!.replace('PRIVTRIP_B,PRIVSTOP_C,3,35\n', ''); }, { tripCallCount: 1, matchedTrips: 1 }],
  ['duplicate trip row', f => { f['trips.txt'] += 'r,s,PRIVTRIP_B,Synthetic,0,PRIVSHAPE\n'; }, { sourceTripRows: 3, tripDuplicate: 2, matchedTrips: 1 }],
  ['unknown pattern', (_, ds) => { ds.trips[0]!.patternId = 'missing'; }, { tripNoPattern: 1, matchedTrips: 1 }],
  ['single-point shape', f => { f['shapes.txt'] = f['shapes.txt']!.split('\n').slice(0, 2).join('\n') + '\n'; }, { shapeTooFewPoints: 1, tripNoShape: 2 }],
  ['nonincreasing shape measure', f => { f['shapes.txt'] = f['shapes.txt']!.replace(',2,17', ',2,0'); }, { shapeNonIncreasingMeasure: 1, tripNoShape: 2 }],
  ['invalid shape coordinate', f => { f['shapes.txt'] = f['shapes.txt']!.replace(`${B.lat},`, '91,'); }, { shapeInvalidCoordinate: 1, tripNoShape: 2 }],
];

// Serialized output of the PREVIOUS builder (main bba7c06) for these exact inputs, generated once and checked in,
// so the unchanged-output contract is tested against an independent baseline, not this implementation.
const BASELINE = baseline as Record<string, string>;

describe('geometry builder report', () => {
  it('returns the same geometry as before plus fixed-key aggregate counts', () => {
    const { geometry, counts } = buildRouteGeometryWithReport(files(), dataset(), SHA);
    expect(geometry).toEqual(buildRouteGeometry(files(), dataset(), SHA));
    expect(JSON.stringify(geometryV1(geometry))).toBe(BASELINE.accepted);
    expect(Object.keys(geometry.trips)).toEqual(['PRIVTRIP_A', 'PRIVTRIP_B']);
    expect(geometryV1(geometry).trips.PRIVTRIP_A.stopMeters[2]).toBeCloseTo(AB + BC, 0);
    expect(Object.keys(counts)).toEqual([...GEOMETRY_COUNT_KEYS]);
    expect(counts).toMatchObject({ shapesFile: 1, shapeMeasureColumn: 1, tripShapeColumn: 1, stopTimeMeasureColumn: 1,
      datasetTrips: 2, sourceTripRows: 2, requestedShapes: 1, foundShapes: 1, validShapes: 1, matchedTrips: 2, outputShapes: 1,
      shapeUnitOther: 1, shapeUnitMeters: 0, shapeMeasureStartNonzero: 0, farFirstAtFirstStop: 0, farFirstNearShapeLine: 0 });
    expect(JSON.stringify(geometry)).not.toContain('matchedTrips');
  });

  it.each(cases)('counts %s without changing what is included', (name, mutate, expected) => {
    const f = files(), ds = dataset(); mutate(f, ds);
    const before = JSON.stringify(ds), { geometry, counts } = buildRouteGeometryWithReport(f, ds, SHA);
    expect(geometry).toEqual(buildRouteGeometry(f, ds, SHA));
    expect(JSON.stringify(geometryV1(geometry))).toBe(BASELINE[name]);
    expect(counts).toMatchObject(expected);
    expect(Object.keys(geometry.trips)).toHaveLength(counts.matchedTrips);
    expect(JSON.stringify(ds)).toBe(before);
    expectPrivate(geometryFailureDiagnostic(new GeometryError('no-matched-trips', 'x', counts)));
  });
});

// Shape and stop_times measures rewritten together; stop coordinates and road lengths stay the same.
function measures(f: Record<string, string | undefined>, shape: number[], stop: number[]) {
  const [s0, s1, s2] = shape.map(String), [t0, t1, t2] = stop.map(String);
  f['shapes.txt'] = `shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled\nPRIVSHAPE,${A.lat},${A.lon},1,${s0}\nPRIVSHAPE,${B.lat},${B.lon},2,${s1}\nPRIVSHAPE,${C.lat},${C.lon},3,${s2}\n`;
  f['stop_times.txt'] = 'trip_id,stop_id,stop_sequence,shape_dist_traveled\n' + ['PRIVTRIP_A', 'PRIVTRIP_B']
    .map(t => `${t},PRIVSTOP_A,1,${t0}\n${t},PRIVSTOP_B,2,${t1}\n${t},PRIVSTOP_C,3,${t2}\n`).join('');
}
const MILE = 1609.344;
const far: [string, (f: Record<string, string | undefined>, ds: Dataset) => void, Record<string, number>][] = [
  ['a Port Authority-style first stop beside the start of the shape', (_, ds) => { ds.stops[0]!.lat = A.lat + 0.00135; },
    { tripStopDistance: 2, farFirstAtFirstStop: 2, farFirst100To250m: 2, farTripOnlyFirstStop: 2, farFirstOffShapeLine100To250m: 2, farFirstNearShapeLine: 0 }],
  ['first and last stops beside the shape ends', (_, ds) => { ds.stops[0]!.lat = A.lat + 0.00135; ds.stops[2]!.lon = C.lon + 0.0018; },
    { tripStopDistance: 2, farFirstAtFirstStop: 2, farTripOnlyFirstAndLastStops: 2, farFirstOffShapeLine100To250m: 2 }],
  ['a far first stop in a trip whose last measure is off the shape', (f, ds) => { ds.stops[0]!.lat = A.lat + 0.00135; f['stop_times.txt'] = f['stop_times.txt']!.replace('PRIVTRIP_A,PRIVSTOP_C,3,35', 'PRIVTRIP_A,PRIVSTOP_C,3,99'); },
    { tripStopDistance: 2, farFirstAtFirstStop: 2, farTripIncomplete: 1, farTripOnlyFirstStop: 1 }],
  ['a last stop beyond the end of the shape', (_, ds) => { ds.stops[2]!.lat = C.lat + 0.01; },
    { tripStopDistance: 2, farFirstAtLastStop: 2, farFirst1To5km: 2, farTripOnlyLastStop: 2, farFirstOffShapeLineOver250m: 2 }],
  // Different units in the two files (#154 part 2): one factor from the closed list makes every trip match.
  ['shape measures in meters and stop measures in miles', f => measures(f, [0, AB, AB + BC], [0, AB / MILE, (AB + BC) / MILE]),
    { shapeUnitMeters: 1, unitFactor: 8, tripStopDistance: 0, matchedTrips: 2 }],
  ['shape measures in miles and stop measures in feet', f => measures(f, [0, AB / MILE, (AB + BC) / MILE], [0, AB / MILE * 5280, (AB + BC) / MILE * 5280]),
    { shapeUnitMiles: 1, unitFactor: 3, tripMeasureOutOfRange: 0, matchedTrips: 2 }],
  ['a shape whose measure starts above zero', f => measures(f, [5, 22, 40], [5, 22, 40]), { shapeMeasureStartNonzero: 1, matchedTrips: 2 }],
];

describe('stop distance evidence', () => {
  it.each(far)('counts %s without changing what is included', (_, mutate, expected) => {
    const f = files(), ds = dataset(); mutate(f, ds);
    const { geometry, counts } = buildRouteGeometryWithReport(f, ds, SHA);
    expect(geometry).toEqual(buildRouteGeometry(f, ds, SHA));
    expect(counts).toMatchObject(expected);
    expect(Object.keys(geometry.trips)).toHaveLength(counts.matchedTrips);
    expectPrivate(geometryFailureDiagnostic(new GeometryError('no-matched-trips', 'x', counts)));
  });
  it('reads each unit from the shape itself and keeps the same accepted output', () => {
    for (const [scale, key] of [[1, 'shapeUnitMeters'], [3.28084, 'shapeUnitFeet'], [0.001, 'shapeUnitKilometers'], [1 / MILE, 'shapeUnitMiles']] as const) {
      const f = files(), values = [0, AB * scale, (AB + BC) * scale]; measures(f, values, values);
      const { geometry, counts } = buildRouteGeometryWithReport(f, dataset(), SHA);
      expect(counts[key]).toBe(1); expect(counts.shapeUnitOther).toBe(0); expect(counts.matchedTrips).toBe(2);
      expect(JSON.stringify(geometryV1(geometry))).toBe(BASELINE.accepted);
    }
  });
  it('splits every rejected trip into exactly one bucket of each kind', () => {
    for (const [, mutate] of far) {
      const f = files(), ds = dataset(); mutate(f, ds);
      const { counts } = buildRouteGeometryWithReport(f, ds, SHA), sum = (prefix: string) =>
        GEOMETRY_COUNT_KEYS.filter((k: string) => k.startsWith(prefix)).reduce((n: number, k: string) => n + counts[k], 0);
      expect(sum('farFirstAt')).toBe(counts.tripStopDistance);
      expect(sum('farFirst') - sum('farFirstAt') - sum('farFirstNear') - sum('farFirstOff')).toBe(counts.tripStopDistance);
      expect(sum('farTrip')).toBe(counts.tripStopDistance);
      expect(sum('farFirstNear') + sum('farFirstOff')).toBe(counts.tripStopDistance);
      expect(sum('farRatio')).toBe(counts.farFirstNearShapeLine);
      expect(sum('shapeUnit')).toBe(counts.validShapes);
    }
  });
});

const FEET = 3.28084;
// Issue #254's aggregate distribution, generated entirely from the synthetic A/B/C line above.
// Bad B measures still put the stops on the line, but must fail the unchanged 100 m mapping check.
function mixedFeetMiles() {
  const ids = Array.from({ length: 1770 }, (_, i) => `PRIVTRIP_${i}`), ds = dataset(ids), f = files();
  const feet = 5280 / MILE;
  f['trips.txt'] = 'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n' + ids
    .map((id, i) => `r,s,${id},Synthetic,0,PRIVSHAPE_${i % 81}\n`).join('');
  f['shapes.txt'] = 'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled\n' + Array.from({ length: 81 }, (_, i) =>
    `PRIVSHAPE_${i},${A.lat},${A.lon},1,0\nPRIVSHAPE_${i},${B.lat},${B.lon},2,${AB * feet}\nPRIVSHAPE_${i},${C.lat},${C.lon},3,${(AB + BC) * feet}\n`).join('');
  f['stop_times.txt'] = 'trip_id,stop_id,stop_sequence,shape_dist_traveled\n' + ids.map((id, i) => {
    const middle = i < 1557 ? AB / MILE : i < 1745 ? AB / MILE / 2 : 0;
    return `${id},PRIVSTOP_A,1,0\n${id},PRIVSTOP_B,2,${middle}\n${id},PRIVSTOP_C,3,${(AB + BC) / MILE}\n`;
  }).join('');
  return { ds, f };
}
describe('unit factor (#154 part 2)', () => {
  it('does not choose a conversion from near-line ratio evidence when no complete trip passes', () => {
    const { f, ds } = mixedFeetMiles();
    // Keep every converted trip invalid at C, so factor 1 remains selected and its raw diagnostic is visible.
    f['stop_times.txt'] = f['stop_times.txt']!.replaceAll(`,PRIVSTOP_C,3,${(AB + BC) / MILE}`,
      `,PRIVSTOP_C,3,${2 * (AB + BC) / MILE}`);
    const { geometry, counts } = buildRouteGeometryWithReport(f, ds, SHA);
    expect(counts).toMatchObject({ unitFactor: 1, shapeUnitFeet: 81, matchedTrips: 0, tripStopDistance: 1770,
      farTripMostStops: 1770, farFirstNearShapeLine: 1770, farRatioX0_000189: 1557, farRatioOther: 188, farRatioUnknown: 25 });
    expect(Object.keys(geometry.trips)).toHaveLength(0);
  });
  it('selects miles to feet for #254 despite unrelated failures in over 10% of trips', () => {
    const { f, ds } = mixedFeetMiles(), before = JSON.stringify(ds);
    const { geometry, counts } = buildRouteGeometryWithReport(f, ds, SHA);
    expect(counts).toMatchObject({ validShapes: 81, shapeUnitFeet: 81, datasetTrips: 1770,
      unitFactor: 2, matchedTrips: 1557, outputShapes: 1, tripStopDistance: 213 });
    expect(Object.keys(geometry.trips)).toHaveLength(1557);
    expect(geometry.trips.PRIVTRIP_1557).toBeUndefined();
    expect(geometry.trips.PRIVTRIP_1745).toBeUndefined();
    expect(geometryV1(geometry).trips.PRIVTRIP_0.stopMeters).toEqual([0, Math.round(AB * 10) / 10, Math.round((AB + BC) * 10) / 10]);
    expect(parseRouteGeometry(geometry, ds).trips).toEqual(geometryV1(geometry).trips);
    expect(JSON.stringify(ds)).toBe(before);
    expectPrivate(geometryFailureDiagnostic(new GeometryError('no-matched-trips', 'x', counts)));
  });
  it('matches NJ Transit\'s shapes in feet with stop times in miles, with the same road meters as same-unit files', () => {
    const f = files(); measures(f, [0, AB * FEET, (AB + BC) * FEET], [0, AB / MILE, (AB + BC) / MILE]);
    const { geometry, counts } = buildRouteGeometryWithReport(f, dataset(), SHA);
    expect(counts).toMatchObject({ unitFactor: 2, matchedTrips: 2, tripStopDistance: 0 });
    expect(JSON.stringify(geometryV1(geometry))).toBe(BASELINE.accepted);
  });
  it('keeps same units when they already match', () => {
    expect(buildRouteGeometryWithReport(files(), dataset(), SHA).counts).toMatchObject({ unitFactor: 1, matchedTrips: 2 });
  });
  it('never gives trips different factors: a tie keeps same units and the other trip stays out', () => {
    const f = files(); measures(f, [0, AB, AB + BC], [0, AB, AB + BC]);
    f['stop_times.txt'] = f['stop_times.txt']!.replace(`PRIVTRIP_B,PRIVSTOP_B,2,${AB}`, `PRIVTRIP_B,PRIVSTOP_B,2,${AB / MILE}`)
      .replace(`PRIVTRIP_B,PRIVSTOP_C,3,${AB + BC}`, `PRIVTRIP_B,PRIVSTOP_C,3,${(AB + BC) / MILE}`);
    const { geometry, counts } = buildRouteGeometryWithReport(f, dataset(), SHA);
    expect(counts).toMatchObject({ unitFactor: 1, matchedTrips: 1 });
    expect(Object.keys(geometry.trips)).toEqual(['PRIVTRIP_A']);
  });
  it('keeps a valid converted trip even when another trip has an invalid measure', () => {
    const f = files(); measures(f, [0, AB, AB + BC], [0, AB / MILE, (AB + BC) / MILE]);
    f['stop_times.txt'] = f['stop_times.txt']!.replace(`PRIVTRIP_B,PRIVSTOP_C,3,${(AB + BC) / MILE}`, 'PRIVTRIP_B,PRIVSTOP_C,3,0.01');
    const { geometry, counts } = buildRouteGeometryWithReport(f, dataset(), SHA);
    expect(counts).toMatchObject({ unitFactor: 8, matchedTrips: 1, tripBackward: 1 });
    expect(Object.keys(geometry.trips)).toEqual(['PRIVTRIP_A']);
    expect(JSON.stringify(geometryV1(geometry).trips.PRIVTRIP_A)).toBe(JSON.stringify(JSON.parse(BASELINE.accepted!).trips.PRIVTRIP_A));
  });
  it('chooses the best single conversion rather than the first one that recovers a trip', () => {
    const f = files(), ds = dataset(['PRIVTRIP_A', 'PRIVTRIP_B', 'PRIVTRIP_C']);
    measures(f, [0, AB, AB + BC], [0, AB / MILE, (AB + BC) / MILE]);
    f['trips.txt'] += 'r,s,PRIVTRIP_C,Synthetic,0,PRIVSHAPE\n';
    f['stop_times.txt'] += `PRIVTRIP_C,PRIVSTOP_A,1,0\nPRIVTRIP_C,PRIVSTOP_B,2,${AB / 5280}\nPRIVTRIP_C,PRIVSTOP_C,3,${(AB + BC) / 5280}\n`;
    const { geometry, counts } = buildRouteGeometryWithReport(f, ds, SHA);
    expect(counts).toMatchObject({ unitFactor: 8, matchedTrips: 2, tripStopDistance: 1 });
    expect(Object.keys(geometry.trips)).toEqual(['PRIVTRIP_A', 'PRIVTRIP_B']);
  });
  it('reports no factor when no trip reaches the check', () => {
    const f = files(); f['shapes.txt'] = undefined;
    expect(buildRouteGeometryWithReport(f, dataset(), SHA).counts.unitFactor).toBe(0);
  });
});

describe('geometry failure reasons', () => {
  it('types a source mismatch and keeps its original message', () => {
    const error = failure(() => buildRouteGeometryWithReport(files(), dataset(), 'd'.repeat(64)));
    expect(error).toBeInstanceOf(GeometryError); expect(error.message).toContain('source mismatch');
    expect(geometryFailureDiagnostic(error).reason).toBe('source-mismatch');
  });
  it('builds and parses 2,199 trips, the size of NJ Transit\'s Nov 25, 2026 file (over the old 2,000 cap)', () => {
    expect(MAX_GEOMETRY_TRIPS).toBe(PARSE_TRIPS);
    const ids = Array.from({ length: 2199 }, (_, i) => `PRIVTRIP_${i}`), f = files();
    f['trips.txt'] = 'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n' + ids.map(id => `r,s,${id},Synthetic,0,PRIVSHAPE\n`).join('');
    f['stop_times.txt'] = 'trip_id,stop_id,stop_sequence,shape_dist_traveled\n' + ids.map(id => `${id},PRIVSTOP_A,1,0\n${id},PRIVSTOP_B,2,17\n${id},PRIVSTOP_C,3,35\n`).join('');
    const ds = dataset(ids), report = buildRouteGeometryWithReport(f, ds, SHA);
    expect(Object.keys(report.geometry.trips)).toHaveLength(2199);
    expect(Object.keys(parseRouteGeometry(report.geometry, ds).trips)).toHaveLength(2199);
  });
  it('types the trip and shape size limits with counts gathered so far', () => {
    const ids = Array.from({ length: MAX_GEOMETRY_TRIPS + 1 }, (_, i) => `PRIVTRIP_${i}`), f = files();
    f['trips.txt'] = 'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n' + ids.map(id => `r,s,${id},Synthetic,0,PRIVSHAPE\n`).join('');
    const trip = geometryFailureDiagnostic(failure(() => buildRouteGeometryWithReport(f, dataset(ids), SHA)));
    expect(trip).toMatchObject({ reason: 'trip-limit', counts: { datasetTrips: MAX_GEOMETRY_TRIPS + 1, sourceTripRows: MAX_GEOMETRY_TRIPS + 1, foundShapes: 1 } }); expectPrivate(trip);

    const many = Array.from({ length: 4097 }, (_, i) => `PRIVTRIP_${i}`), g = files();
    g['trips.txt'] = 'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n' + many.map((id, i) => `r,s,${id},Synthetic,0,PRIVSHAPE${i}\n`).join('');
    g['shapes.txt'] = 'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled\n' + many.map((_, i) => `PRIVSHAPE${i},${A.lat},${A.lon},1,0\nPRIVSHAPE${i},${B.lat},${B.lon},2,1\n`).join('');
    const shape = geometryFailureDiagnostic(failure(() => buildRouteGeometryWithReport(g, dataset(many), SHA)));
    expect(shape).toMatchObject({ reason: 'shape-limit', counts: { requestedShapes: 4097, foundShapes: 4097 } }); expectPrivate(shape);
  });
  it('keeps the count of shapes completed before the point limit stops the build', () => {
    // 501 distinct zigzag shapes of 202 points, 200 retained after simplification: 500 fit exactly within 100,000 points, the 501st exceeds it.
    const ids = Array.from({ length: 501 }, (_, i) => `PRIVTRIP_${i}`), f = files();
    f['trips.txt'] = 'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n' + ids.map((id, i) => `r,s,${id},Synthetic,0,PRIVSHAPE${i}\n`).join('');
    f['shapes.txt'] = 'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled\n' + ids.map((_, i) => Array.from({ length: 202 }, (_, k) =>
      `PRIVSHAPE${i},${(A.lat + k * 0.00001 + i * 0.000001).toFixed(6)},${(A.lon + (k % 2) * 0.0002).toFixed(6)},${k + 1},${k}\n`).join('')).join('');
    const diagnostic = geometryFailureDiagnostic(failure(() => buildRouteGeometryWithReport(f, dataset(ids), SHA)));
    expect(diagnostic).toMatchObject({ reason: 'point-limit', counts: { requestedShapes: 501, foundShapes: 501, validShapes: 500 } }); expectPrivate(diagnostic);
    // The shape that trips the limit is not kept, so it is not counted as unit evidence either.
    const units = Object.entries(diagnostic.counts).filter(([k]) => k.startsWith('shapeUnit')).reduce((n, [, v]) => n + (v as number), 0);
    expect(units).toBe(500);
  });
  it('wraps an internal exception without its message (which can name columns)', () => {
    const f = files(); f['trips.txt'] = 'route_id,service_id,PRIVTRIP_COLUMN,shape_id\n';
    const error = failure(() => buildRouteGeometryWithReport(f, dataset(), SHA));
    expect(error).toBeInstanceOf(GeometryError); expect(error.message).not.toMatch(/column|PRIV/);
    const diagnostic = geometryFailureDiagnostic(error);
    expect(diagnostic).toMatchObject({ reason: 'unexpected-exception', counts: { shapesFile: 1, tripShapeColumn: 1, datasetTrips: 2 } }); expectPrivate(diagnostic);
  });
});

describe('diagnostic allowlist', () => {
  const valid = () => Object.fromEntries(GEOMETRY_COUNT_KEYS.map((k: string) => [k, 0]));
  it('emits only the fixed reason list and fixed integer keys', () => {
    const counts = { ...valid(), matchedTrips: 3, PRIVTRIP_EXTRA: 7, coordinates: '40.123457,-74.234567' };
    const diagnostic = geometryFailureDiagnostic(new GeometryError('no-matched-trips', 'PRIVTRIP_A', counts));
    expect(Object.keys(diagnostic.counts)).toEqual([...GEOMETRY_COUNT_KEYS]); expect(diagnostic.counts.matchedTrips).toBe(3); expectPrivate(diagnostic);
    expect(GEOMETRY_FAILURE_REASONS).toContain(diagnostic.reason);
    expect(geometryFailureDiagnostic(new GeometryError('PRIVTRIP_REASON', 'x', valid())).reason).toBe('unexpected-exception');
  });
  it.each([
    ['a non-geometry error', new Error('PRIVTRIP_A at 40.123457')],
    ['a string count', new GeometryError('no-matched-trips', 'x', { ...valid(), matchedTrips: 'PRIVTRIP_A' })],
    ['a negative count', new GeometryError('no-matched-trips', 'x', { ...valid(), tripBackward: -1 })],
    ['an oversized count', new GeometryError('no-matched-trips', 'x', { ...valid(), tripBackward: 1_000_001 })],
    ['a fractional count', new GeometryError('no-matched-trips', 'x', { ...valid(), tripBackward: 40.123457 })],
    ['a missing count', new GeometryError('no-matched-trips', 'x', { matchedTrips: 1 })],
    ['no counts', new GeometryError('no-matched-trips', 'x', undefined)],
  ])('drops every count for %s', (_, error) => {
    const diagnostic = geometryFailureDiagnostic(error);
    expect(diagnostic.counts).toBeNull(); expectPrivate(diagnostic);
    expect(diagnostic.reason).toBe(error instanceof GeometryError ? 'no-matched-trips' : 'unexpected-exception');
  });
});

// NJ Transit rounds stop measures to 0.001 mile while shapes are in feet, so a last stop can round past the end of its shape.
describe('a last stop just past the end of its shape', () => {
  const FEET = 3.28084, end = (AB + BC) * FEET, past = (m: number) => (AB + BC + m) / MILE;
  const build = (stop: [number, number, number], change?: (ds: Dataset) => void) => {
    // Trip B always fits, so the miles-to-feet factor is chosen as it is with the real file; trip A is the one under test.
    const f = files(), ds = dataset(); measures(f, [0, AB * FEET, end], [0, AB / MILE, past(-40)]); change?.(ds);
    f['stop_times.txt'] = f['stop_times.txt']!.replace(/(PRIVTRIP_A,PRIVSTOP_([ABC]),\d),[^\n]+/g, (_, row: string, id: string) => `${row},${stop['ABC'.indexOf(id)]}`);
    const report = buildRouteGeometryWithReport(f, ds, SHA);
    return { ...report, ds };
  };
  it.each([[0.8, 'rounding'], [90, 'the 100 m allowance']])('keeps the trip and ends it at the end of the shape (%s m, %s)', (over) => {
    const { geometry, counts, ds } = build([0, AB / MILE, past(over)]);
    expect(counts).toMatchObject({ matchedTrips: 2, tripEndClamped: 1, tripMeasureOutOfRange: 0 });
    const parsed = parseRouteGeometry(JSON.parse(JSON.stringify(geometry)), ds), trip = parsed.trips.PRIVTRIP_A!;
    expect(trip.stopMeters[2]).toBe(parsed.shapes[trip.shapeId]!.points.at(-1)![2]);
    expect(Math.abs(trip.stopMeters[2]! - (AB + BC))).toBeLessThan(5);
    expect(geometryLeftOut(counts)).toEqual({});
  });
  it('leaves an ordinary last stop alone', () => {
    const { geometry, counts } = build([0, AB / MILE, past(-40)]);
    expect(counts).toMatchObject({ matchedTrips: 2, tripEndClamped: 0 });
    expect(geometryV1(geometry).trips.PRIVTRIP_A.stopMeters[2]).toBeCloseTo(AB + BC - 40, -1);
  });
  it('still leaves out a trip that runs well past the shape', () => {
    const { counts } = build([0, AB / MILE, past(130)]);
    expect(counts).toMatchObject({ matchedTrips: 1, tripEndClamped: 0, tripMeasureOutOfRange: 1 });
    expect(geometryLeftOut(counts)).toEqual({ tripMeasureOutOfRange: 1 });
  });
  it('still leaves out a trip whose last stop is far from the end of the shape', () => {
    const { counts } = build([0, AB / MILE, past(1)], ds => { ds.stops[2]!.lat = C.lat + 0.00075; });
    // The stop stands 83 m past the end: within 100 m of the end is fine, so move it a little further.
    expect(counts).toMatchObject({ matchedTrips: 1, tripEndClamped: 1 });
    const farther = build([0, AB / MILE, past(1)], ds => { ds.stops[2]!.lon = C.lon + 0.00125; }).counts;
    expect(farther).toMatchObject({ matchedTrips: 0, tripEndClamped: 0 });
  });
  it('still leaves out a trip whose middle stop is past the end', () => {
    const { counts } = build([0, past(1), past(1)]);
    expect(counts).toMatchObject({ matchedTrips: 1, tripEndClamped: 0, tripMeasureOutOfRange: 1 });
  });
});

it('refuses route geometry over the Worker’s UTF-8 byte limit with a counts-only diagnostic', () => {
  const tripIds = Array.from({ length: 11_000 }, (_, i) => '雪'.repeat(123) + String(i).padStart(5, '0'));
  const f = files();
  const repeat = (name: string, lines: number) => {
    const [header, ...template] = f[name]!.trimEnd().split('\n');
    f[name] = header + '\n' + tripIds.flatMap(id => template.slice(0, lines).map(row => row.replace('PRIVTRIP_A', id))).join('\n');
  };
  repeat('trips.txt', 1);
  repeat('stop_times.txt', 3);
  const error = failure(() => buildRouteGeometry(f, dataset(tripIds), SHA));
  expect(error.message).toContain(`The Worker accepts at most ${MAX_GEOMETRY_BYTES} bytes.`);
  const diagnostic = geometryFailureDiagnostic(error);
  expect(diagnostic).toMatchObject({ reason: 'byte-limit', byteLimit: MAX_GEOMETRY_BYTES });
  expect(diagnostic.bytes).toBeGreaterThan(MAX_GEOMETRY_BYTES);
  expect(JSON.stringify(diagnostic)).not.toMatch(SECRETS);
  expect(JSON.stringify(diagnostic)).not.toContain('雪');
}, 30_000);
