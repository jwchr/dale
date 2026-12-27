import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RouteDistance } from '../../src/ui/RouteDistance';
import { createRouter } from '../../worker/service';
import { loadRouteGeometry } from '../../src/domain/loadRouteGeometry';
import { describe, expect, it, vi } from 'vitest';
import { parseRouteGeometry, reportedRouteDistance, roadSamples, type RouteGeometry } from '../../src/domain/routeDistance';
import type { Dataset } from '../../src/domain/types';
import type { VehicleObservation } from '../../src/domain/lock';
import { distanceM } from '../../src/domain/direction';
import { historyContextKey } from '../../worker/history-journal';
// @ts-expect-error pure ESM build helper without declaration files
import { buildRouteGeometry } from '../../scripts/route-geometry.mjs';
// @ts-expect-error pure ESM build helper without declaration files
import { lineListLabel } from '../../scripts/schedule-label.mjs';
import { geometryV1 } from '../helpers/geometryV1';

const SHA = 'a'.repeat(64), VERSION = SHA.slice(0, 12), NOW = Date.UTC(2026, 10, 8, 12);
const A = { lat: 40, lon: -74 }, B = { lat: 40, lon: -73.99 }, C = { lat: 40.01, lon: -73.99 };
const AB = distanceM(A, B), BC = distanceM(B, C);
function fixture() {
  const ds: Dataset = {
    meta: { demo: false, source: 'Synthetic test only', timezone: 'America/New_York', feedVersion: VERSION, builtAt: '2026-11-08T00:00:00Z', realtime: { provider: 'njt-bus-g2' } },
    routes: [{ id: 'r', shortName: '165', longName: 'Synthetic test' }],
    stops: [{ id: 'A', name: 'A', ...A }, { id: 'B', name: 'B', ...B }, { id: 'C', name: 'C', ...C }],
    patterns: [{ id: 'p', routeId: 'r', directionId: 0, headsign: 'Synthetic', stopIds: ['A', 'B', 'C'] }],
    trips: [{ id: 'TripA', patternId: 'p', serviceId: 's', times: [0, 600, 1200] }, { id: 'TripB', patternId: 'p', serviceId: 's', times: [0, 600, 1400] }],
    calendars: { s: { days: [true, true, true, true, true, true, true], start: '20260101', end: '20261231', added: [], removed: [] } },
  };
  const geometry: RouteGeometry = { v: 1, feedVersion: VERSION, sourceSHA256: SHA,
    shapes: { ShapeA: { points: [[A.lat, A.lon, 0], [B.lat, B.lon, AB], [C.lat, C.lon, AB + BC]] },
      ShapeB: { points: [[A.lat, A.lon, 0], [B.lat, B.lon, AB], [40.02, C.lon, AB + 2 * BC], [C.lat, C.lon, AB + 3 * BC]] } },
    trips: { TripA: { shapeId: 'ShapeA', stopIds: ['A', 'B', 'C'], stopMeters: [0, AB, AB + BC] },
      TripB: { shapeId: 'ShapeB', stopIds: ['A', 'B', 'C'], stopMeters: [0, AB, AB + 3 * BC] } },
  };
  const fix: VehicleObservation = { tripInstanceId: 'TripA@20261108', vehicleId: 'synthetic-bus', observedAt: NOW - 10000, ...A };
  return { ds, geometry, fix };
}
function evaluate(f: ReturnType<typeof fixture>, now = NOW, receivedAt = NOW) {
  return reportedRouteDistance(f.ds, f.geometry, 'TripA', '20261108', 2, f.fix, now, receivedAt, 'synthetic-bus');
}

function straightRoad(start: typeof A, end: typeof A, lengthM: number) {
  const f = fixture();
  const midpoint = { lat: (start.lat + end.lat) / 2, lon: (start.lon + end.lon) / 2 };
  f.ds.stops = [start, midpoint, end].map((point, i) => ({ ...f.ds.stops[i]!, ...point }));
  f.geometry.shapes.ShapeA!.points = [[start.lat, start.lon, 0], [end.lat, end.lon, lengthM]];
  f.geometry.trips.TripA!.stopMeters = [0, lengthM / 2, lengthM];
  return f;
}

describe('reported route distance — locally drafted negative/edge contract cases', () => {
  it('uses road length, not the straight line, and never returns arrival/progress events', () => {
    const f = fixture(); parseRouteGeometry(f.geometry, f.ds); const result = evaluate(f)!;
    expect(result.meters).toBeCloseTo(AB + BC, 4); expect(result.meters).toBeGreaterThan(distanceM(A, C) * 1.3);
    expect(result).toEqual({ meters: result.meters, observedAt: f.fix.observedAt, stale: false });
    f.fix.via = 'busdv2'; expect(evaluate(f)).toEqual({ ...result, via: 'busdv2' });
  });

  it('measures each saved report of the followed bus to the last stop, for its speed', () => {
    const f = fixture(), half = { lat: 40, lon: -73.995 };
    const at = (minutesAgo: number, place: typeof A, more = {}) => ({ ...f.fix, ...place, observedAt: NOW - minutesAgo * 60_000, receivedAt: NOW - minutesAgo * 60_000 + 5_000, source: 'official', ...more });
    const history = [at(3, A), at(2, half), at(1.5, half, { source: 'crowdsourced' }), at(1, B, { vehicleId: 'other' }), at(0.5, B)];
    const samples = roadSamples(f.ds, f.geometry, 'TripA', '20261108', 'synthetic-bus', history);
    expect(samples.map(s => s.observedAt)).toEqual([3, 2, 0.5].map(m => NOW - m * 60_000));
    [AB + BC, AB / 2 + BC, BC].forEach((meters, i) => expect(samples[i]!.meters).toBeCloseTo(meters, 0));
    expect(roadSamples(f.ds, f.geometry, 'TripA', '20261108', undefined, history)).toEqual([]);
    expect(roadSamples(f.ds, undefined, 'TripA', '20261108', 'synthetic-bus', history)).toEqual([]);
  });

  it('gives no distance while the bus is still finishing the trip before this one', () => {
    // TripA leaves A at midnight ET. Before that, a bus on these streets is on its way to the start, not to the rider.
    const f = fixture(), start = Date.UTC(2026, 10, 8, 5), at = (observedAt: number, spot = B) => {
      f.fix = { ...f.fix, ...spot, observedAt }; return evaluate(f, observedAt, observedAt);
    };
    expect(at(start - 20 * 60_000)).toBeUndefined();
    expect(at(start + 60_000)?.meters).toBeCloseTo(BC, 4);
    // Waiting at the first stop, it starts from there.
    expect(at(start - 20 * 60_000, A)?.meters).toBeCloseTo(AB + BC, 4);
  });

  it('projects an off-centre fix onto a diagonal road at Bergen County latitude', () => {
    const f = straightRoad({ lat: 40.9, lon: -74 }, { lat: 40.91, lon: -73.99 }, 1394);
    f.fix = { ...f.fix, lat: 40.905, lon: -73.9963 };
    // At 40.9°, 0.01° spans about 840 m east and 1112 m north. From the start
    // the fix is (311, 556) m, so the dot product gives 45.3% progress and 763 m left.
    const result = evaluate(f);
    expect(result).toBeDefined();
    expect(Math.abs(result!.meters - 763)).toBeLessThan(7.63);
  });

  it('clamps fixes beyond both ends and keeps the start at a repeated shape point', () => {
    const f = straightRoad({ lat: 40.9, lon: -74 }, { lat: 40.902, lon: -74 }, 220);
    // Two vertices share coordinates, with one metre of recorded road length between them.
    f.geometry.shapes.ShapeA!.points.splice(1, 0, [40.9, -74, 1]);
    f.fix = { ...f.fix, lat: 40.8995, lon: -74 };
    expect(evaluate(f)?.meters).toBe(220);
    f.fix.lat = 40.9025;
    expect(evaluate(f)?.meters).toBe(0);
  });

  it('keeps a fix exactly 100 metres from the road', () => {
    // A synthetic road at latitude zero makes this northward offset exact in floating point.
    const f = straightRoad({ lat: 0, lon: -74 }, { lat: 0, lon: -73.998046875 }, 220);
    f.fix = { ...f.fix, lat: 100 / 111_195, lon: -73.9990234375 };
    expect(evaluate(f)?.meters).toBe(110);
  });

  it('keeps a projection exactly 100 road metres from its stopped-at anchor', () => {
    const f = straightRoad({ lat: 40.9, lon: -74 }, { lat: 40.9, lon: -73.998046875 }, 200);
    f.fix = { ...f.fix, lat: 40.9, lon: -73.9990234375,
      stopCall: { status: 'stopped_at', stopId: 'A', stopIndex: 0 } };
    expect(evaluate(f)?.meters).toBe(100);
  });

  it('rejects FeedB geometry despite identical trip/stop labels; Dataset and existing clocks remain untouched', () => {
    const f = fixture(), before = JSON.stringify(f.ds); f.geometry.feedVersion = 'b'.repeat(12);
    expect(() => parseRouteGeometry(f.geometry, f.ds)).toThrow(); expect(evaluate(f)).toBeUndefined(); expect(JSON.stringify(f.ds)).toBe(before);
  });
  it('uses the exact trip shape when two trips share the same stop pattern', () => {
    const f = fixture(); const first = evaluate(f)!;
    const second = reportedRouteDistance(f.ds, f.geometry, 'TripB', '20261108', 2, { ...f.fix, tripInstanceId: 'TripB@20261108' }, NOW, NOW)!;
    expect(second.meters - first.meters).toBeCloseTo(2 * BC, 4);
    delete f.geometry.trips.TripA; expect(evaluate(f)).toBeUndefined();
  });
  it('rejects a same-feed distant destination mapped to zero or to the wrong existing shape', () => {
    const f = fixture(); f.geometry.trips.TripA!.stopMeters = [0, 0, 0];
    expect(() => parseRouteGeometry(f.geometry, f.ds)).toThrow();
    expect(evaluate(f)).toBeUndefined();
    const other = fixture(); other.geometry.trips.TripA!.shapeId = 'ShapeB';
    other.geometry.trips.TripA!.stopMeters = [0, AB, AB + 2 * BC];
    expect(() => parseRouteGeometry(other.geometry, other.ds)).toThrow();
    expect(evaluate(other)).toBeUndefined();
  });
  it('freezes the observed numeric distance after120000ms despite newer receipt times', () => {
    const f = fixture(), first = evaluate(f)!; const boundary = f.fix.observedAt + 120000;
    expect(evaluate(f, boundary, boundary)?.stale).toBe(false);
    const stale = evaluate(f, boundary + 1, boundary + 1)!;
    expect(stale).toEqual({ meters: first.meters, observedAt: first.observedAt, stale: true });
    expect(evaluate(f, boundary + 60000, boundary + 60000)).toEqual(stale);
  });
  it('rejects ambiguous loops, and accepts only a qualified stopped-at anchor rather than arbitrary nearest progress', () => {
    const f = fixture(); f.ds.stops[2] = { id: 'C', name: 'C', ...A };
    f.geometry.shapes.ShapeA = { points: [[A.lat, A.lon, 0], [B.lat, B.lon, AB], [A.lat, A.lon, 2 * AB]] };
    f.geometry.trips.TripA!.stopMeters = [0, AB, 2 * AB]; expect(evaluate(f)).toBeUndefined();
    f.fix.stopCall = { status: 'stopped_at', stopId: 'A', stopIndex: 0 }; expect(evaluate(f)?.meters).toBeCloseTo(2 * AB);
    f.fix.stopCall = { status: 'stopped_at', stopId: 'B', stopIndex: 1 }; expect(evaluate(f)).toBeUndefined();
  });
  it('accepts valid repeated canonical stops on a loop, while requiring an explicit anchor to resolve the shared location', () => {
    const f = fixture(); f.ds.trips = [f.ds.trips[0]!]; f.ds.patterns[0]!.stopIds = ['A', 'B', 'A'];
    delete f.geometry.trips.TripB; delete f.geometry.shapes.ShapeB;
    f.geometry.shapes.ShapeA!.points = [[A.lat, A.lon, 0], [B.lat, B.lon, AB], [A.lat, A.lon, 2 * AB]];
    f.geometry.trips.TripA = { shapeId: 'ShapeA', stopIds: ['A', 'B', 'A'], stopMeters: [0, AB, 2 * AB] };
    expect(parseRouteGeometry(f.geometry, f.ds)).toBe(f.geometry);
    expect(evaluate(f)).toBeUndefined();
    f.fix.stopCall = { status: 'stopped_at', stopId: 'A', stopIndex: 0 }; expect(evaluate(f)?.meters).toBeCloseTo(2 * AB);
    f.fix.stopCall = { status: 'stopped_at', stopId: 'A', stopIndex: 2 }; expect(evaluate(f)?.meters).toBe(0);
  });
  it('rejects off-route, wrong-vehicle/date and future fixes without a new distance or bus replacement', () => {
    const f = fixture(), original = structuredClone(f.fix);
    f.fix = { ...original, lat: 40.3 }; expect(evaluate(f)).toBeUndefined();
    f.fix = { ...original, vehicleId: 'other-bus' }; expect(evaluate(f)).toBeUndefined();
    f.fix = { ...original, tripInstanceId: 'TripA@20261109' }; expect(evaluate(f)).toBeUndefined();
    f.fix = { ...original, observedAt: NOW + 1 }; expect(evaluate(f)).toBeUndefined();
    f.fix = { ...original, observedAt: NOW + 500 }; expect(evaluate(f, NOW, NOW + 500)?.stale).toBe(false);
    expect(evaluate(f, NOW, NOW + 30001)).toBeUndefined();
  });
  it.each(['identity', 'coordinates', 'meters', 'binding', 'stop-order', 'oversized'] as const)('rejects malformed or oversized geometry: %s', kind => {
    const f = fixture(); const raw: any = f.geometry;
    if (kind === 'identity') raw.sourceSHA256 = 'bad';
    if (kind === 'coordinates') raw.shapes.ShapeA.points[1][0] = 91;
    if (kind === 'meters') raw.shapes.ShapeA.points[1][2] = -1;
    if (kind === 'binding') raw.trips.TripA.shapeId = 'missing';
    if (kind === 'stop-order') raw.trips.TripA.stopIds.reverse();
    if (kind === 'oversized') raw.shapes.ShapeA.points = Array(50001).fill([40, -74, 0]);
    expect(() => parseRouteGeometry(raw, f.ds)).toThrow();
  });
});

function files() {
  return {
    'trips.txt': 'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\nr,s,TripA,Synthetic,0,ShapeA\nr,s,TripB,Synthetic,0,ShapeA\n',
    'shapes.txt': `shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled\nShapeA,${A.lat},${A.lon},1,0\nShapeA,${B.lat},${B.lon},2,17\nShapeA,${C.lat},${C.lon},3,35\n`,
    'stop_times.txt': 'trip_id,stop_id,stop_sequence,shape_dist_traveled\nTripA,A,1,0\nTripA,B,2,17\nTripA,C,3,35\nTripB,A,1,0\nTripB,B,2,17\nTripB,C,3,35\n',
  };
}
describe('same-fetch geometry preparation without recorder/context changes', () => {
  it('maps arbitrary provider units onto original metric road length and preserves canonical context bytes/hash', async () => {
    const f = fixture(), before = JSON.stringify(f.ds), hash = await historyContextKey(f.ds);
    const geometry = buildRouteGeometry(files(), f.ds, SHA); parseRouteGeometry(geometry, f.ds);
    expect(geometryV1(geometry).trips.TripA.stopMeters[1]).toBeCloseTo(AB, 0);
    expect(geometryV1(geometry).trips.TripA.stopMeters[2]).toBeCloseTo(AB + BC, 0);
    expect(JSON.stringify(f.ds)).toBe(before); expect(await historyContextKey(f.ds)).toBe(hash);
    expect(f.ds).not.toHaveProperty('shapes'); expect(f.ds).not.toHaveProperty('geometry');
  });
  it('does not relabel a different source ZIP or guess missing geometry', () => {
    const f = fixture(); expect(() => buildRouteGeometry(files(), f.ds, 'b'.repeat(64))).toThrow('source mismatch');
    expect(buildRouteGeometry({ ...files(), 'shapes.txt': undefined }, f.ds, SHA).trips).toEqual({});
  });
  it('marks geometry for a line-list label and the phone accepts it only with that mark', () => {
    const f = fixture(); f.ds.meta.feedVersion = lineListLabel(SHA, f.ds);
    const geometry = buildRouteGeometry(files(), f.ds, SHA);
    expect(geometry.feedVersion).toBe(f.ds.meta.feedVersion); expect(geometry.lineList).toBe(true);
    expect(() => parseRouteGeometry(geometry, f.ds)).not.toThrow();
    expect(() => parseRouteGeometry({ ...geometry, lineList: undefined }, f.ds)).toThrow();
    expect(() => parseRouteGeometry({ ...geometry, v: 1, lineList: true }, f.ds)).toThrow();
    expect(() => parseRouteGeometry({ ...geometry, feedVersion: VERSION }, f.ds)).toThrow();
    const plain = buildRouteGeometry(files(), fixture().ds, SHA); expect(plain).not.toHaveProperty('lineList');
  });
  it('omits a trip with out-of-range or nonmonotonic stop mapping, leaving all schedules intact', () => {
    const f = fixture(), input = files(); input['stop_times.txt'] = input['stop_times.txt'].replace('TripA,B,2,17', 'TripA,B,2,99');
    const result = buildRouteGeometry(input, f.ds, SHA); expect(result.trips.TripA).toBeUndefined(); expect(result.trips.TripB).toBeDefined();
    expect(f.ds.trips).toHaveLength(2);
  });
});

describe('separate static geometry delivery', () => {
  it('serves only exact-version geometry without touching the actor, schedule bytes or recorder context', async () => {
    const f = fixture(), original = JSON.stringify(f.ds), context = await historyContextKey(f.ds);
    const touch = vi.fn(() => { throw new Error('Actor must not be invoked'); });
    const env = { FEED: { idFromName: touch, get: touch }, NJT_API_USERNAME: 'unused', NJT_API_PASSWORD: 'unused' };
    const router = createRouter(f.ds, f.geometry), url = `https://dale-live.test.workers.dev/v1/geometry?feedVersion=${VERSION}`;
    const response = await router.fetch(new Request(url, { headers: { origin: 'https://jwchr.github.io' } }), env);
    expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toContain('max-age=300');
    expect(await response.json()).toEqual(f.geometry);
    expect((await router.fetch(new Request(url.replace(VERSION, 'other')), env)).status).toBe(409);
    expect((await router.fetch(new Request(url, { headers: { origin: 'https://evil.example' } }), env)).status).toBe(403);
    expect((await createRouter(f.ds).fetch(new Request(url), env)).status).toBe(404);
    const invalid = structuredClone(f.geometry); invalid.trips.TripA!.stopMeters = [0, 0, 0];
    const isolated = createRouter(f.ds, invalid);
    expect((await isolated.fetch(new Request(url), env)).status).toBe(404);
    expect(await (await isolated.fetch(new Request('https://dale-live.test.workers.dev/v1/schedule'), env)).text()).toBe(original);
    expect(await (await router.fetch(new Request('https://dale-live.test.workers.dev/v1/schedule'), env)).text()).toBe(original);
    expect(touch).not.toHaveBeenCalled(); expect(await historyContextKey(f.ds)).toBe(context);
  });
  it('bounds streamed delivery and rejects a different feed instead of adopting it', async () => {
    const f = fixture(), signal = new AbortController().signal;
    const net = vi.fn(async () => Response.json(f.geometry));
    expect(await loadRouteGeometry(f.ds, 'https://dale-live.test.workers.dev', signal, net)).toEqual(f.geometry);
    expect(net.mock.calls).toHaveLength(1);
    const mismatch = { ...f.geometry, feedVersion: 'wrong' };
    await expect(loadRouteGeometry(f.ds, 'https://dale-live.test.workers.dev', signal, async () => Response.json(mismatch))).rejects.toThrow();
    let cancelled = false;
    const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(4000001)); }, cancel() { cancelled = true; } });
    await expect(loadRouteGeometry(f.ds, 'https://dale-live.test.workers.dev', signal, async () => new Response(stream))).rejects.toThrow('oversized');
    expect(cancelled).toBe(true);
  });
});

// Version 2: each distinct shape and each distinct stop path is stored once; every trip names its path.
function compact(f: ReturnType<typeof fixture>): any {
  return { v: 2, feedVersion: VERSION, sourceSHA256: SHA, shapes: structuredClone(f.geometry.shapes),
    paths: { 0: structuredClone(f.geometry.trips.TripA), 1: structuredClone(f.geometry.trips.TripB) }, trips: { TripA: '0', TripB: '1' } };
}
describe('compact version 2 geometry', () => {
  it('stores a shape shared by many shape ids once and one path for trips with the same stops', () => {
    const f = fixture(), input = files();
    input['trips.txt'] = input['trips.txt'].replace('TripB,Synthetic,0,ShapeA', 'TripB,Synthetic,0,ShapeCopy');
    input['shapes.txt'] += input['shapes.txt'].split('\n').slice(1).filter(Boolean).map(l => l.replace('ShapeA', 'ShapeCopy')).join('\n') + '\n';
    const g = buildRouteGeometry(input, f.ds, SHA);
    expect(g.v).toBe(2); expect(Object.keys(g.shapes)).toEqual(['ShapeA']);
    expect(Object.keys(g.paths)).toEqual(['0']); expect(g.trips).toEqual({ TripA: '0', TripB: '0' });
    const parsed = parseRouteGeometry(g, f.ds);
    expect(parsed.trips.TripB).toEqual({ shapeId: 'ShapeA', stopIds: ['A', 'B', 'C'], stopMeters: g.paths['0'].stopMeters });
  });
  it('reads version 2 into the same distances as version 1', () => {
    const f = fixture(), v1 = evaluate(f)!;
    f.geometry = parseRouteGeometry(compact(f), f.ds);
    expect(evaluate(f)).toEqual(v1);
  });
  it.each(['missing-path', 'stop-order', 'bad-path', 'too-many-trips', 'too-many-points', 'no-paths'] as const)('rejects version 2: %s', kind => {
    const f = fixture(), raw = compact(f);
    if (kind === 'missing-path') raw.trips.TripB = '7';
    if (kind === 'stop-order') { raw.paths[1].stopIds.reverse(); raw.paths[1].stopMeters = [0, AB, AB + 3 * BC]; }
    if (kind === 'bad-path') raw.paths[1].stopMeters = [0, 0, 999999];
    if (kind === 'too-many-trips') for (let i = 0; i <= 20_000; i++) raw.trips[`Extra${i}`] = '0';
    if (kind === 'too-many-points') raw.shapes.ShapeA.points = Array.from({ length: 100_001 }, (_, i) => [A.lat, A.lon, i]);
    if (kind === 'no-paths') delete raw.paths;
    expect(() => parseRouteGeometry(raw, f.ds)).toThrow();
  });
  it('accepts more than the version 1 point cap in version 2', () => {
    const f = fixture(), raw = compact(f), end = AB + BC, n = 60_000;
    // A to B, then B to C, each in n / 2 even steps, so the stops still sit on the line at the same meters.
    const half = n / 2, leg = (from: typeof A, to: typeof A, start: number, length: number) => Array.from({ length: half }, (_, i) => {
      const t = i / (half - 1); return [from.lat + (to.lat - from.lat) * t, from.lon + (to.lon - from.lon) * t, start + length * t]; });
    raw.shapes.ShapeA.points = [...leg(A, B, 0, AB), ...leg(B, C, AB, BC)];
    expect(raw.shapes.ShapeA.points.at(-1)[2]).toBeCloseTo(end, 6);
    expect(() => parseRouteGeometry(raw, f.ds)).not.toThrow();
  });
  it('serves the checked compact file unchanged', async () => {
    const f = fixture(), raw = compact(f);
    const env = { FEED: { idFromName: vi.fn(), get: vi.fn() }, NJT_API_USERNAME: 'unused', NJT_API_PASSWORD: 'unused' };
    const response = await createRouter(f.ds, raw).fetch(new Request(`https://dale-live.test.workers.dev/v1/geometry?feedVersion=${VERSION}`), env);
    expect(response.status).toBe(200); expect(await response.text()).toBe(JSON.stringify(raw));
  });
});

it('says an old second-feed place counts from when Dale received it, not from the bus GPS', () => {
  const line = (stale: boolean, via?: 'busdv2', lang: 'en' | 'es' = 'en') => renderToStaticMarkup(createElement(RouteDistance,
    { value: { meters: 2000, observedAt: NOW - 121_000, stale, ...(via && { via }) }, lang, now: NOW }));
  expect(line(false, 'busdv2')).toContain('NJT GPS, received 121s');
  expect(line(true, 'busdv2')).toContain('Last NJT GPS, received 121s');
  expect(line(true, 'busdv2', 'es')).toContain('Último GPS NJT, recibido hace 121s');
  expect(line(true)).toContain('Last NJT GPS 121s');
  expect(line(false)).toContain('<span>NJT GPS 121s');
});
