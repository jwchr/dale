import { byId } from './datasetIndex.ts';
import type { Dataset } from './types';
import type { VehicleObservation } from './lock';
import { isServiceActive, tripTimeAt } from './schedule';
import { placedOnTrip } from './tripProgress';
import { distanceM } from './direction';
import { LIVE_MAX_AGE_MS, validServiceDate, validVehicleId } from './liveBus';

/** Derived delivery data, deliberately separate from the canonical archived Dataset.
 * In memory every version looks like this; version 2 files share one path per distinct shape and stop list. */
export interface RouteGeometry {
  v: 1 | 2; feedVersion: string; sourceSHA256: string;
  shapes: Record<string, { points: [number, number, number][] }>;
  trips: Record<string, { shapeId: string; stopIds: string[]; stopMeters: number[] }>;
}
export const MAX_GEOMETRY_BYTES = 4_000_000;
/** Same version 2 caps as scripts/route-geometry.mjs. Version 1 keeps its old caps. */
export const MAX_GEOMETRY_TRIPS = 20_000;
export const MAX_GEOMETRY_SHAPES = 1024, MAX_GEOMETRY_POINTS = 100_000, MAX_GEOMETRY_PATHS = 4096;
const V1_MAX_SHAPES = 256, V1_MAX_TRIPS = 4000, V1_MAX_POINTS = 50_000;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const safeId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128
  && !/[\u0000-\u001f\u007f]/.test(v) && !['__proto__', 'constructor', 'prototype'].includes(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const stamp = (v: unknown): v is number => finite(v) && Number.isSafeInteger(v) && v > 0;
// Source stop-to-road allowance (100m), plus 4m simplification and rounding margin.
const STOP_MAPPING_M = 105;
function pointAtMeters(points: [number, number, number][], meters: number) {
  if (!Number.isFinite(meters) || meters < 0 || meters > points.at(-1)![2] + .1) return;
  let lo = 0, hi = points.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (points[mid]![2] <= meters) lo = mid; else hi = mid; }
  const a = points[lo]!, b = points[hi]!, span = b[2] - a[2];
  if (span <= 0) return;
  const f = Math.min(1, (meters - a[2]) / span);
  return { lat: a[0] + f * (b[0] - a[0]), lon: a[1] + f * (b[1] - a[1]) };
}
function mappedStop(points: [number, number, number][], meters: number, stop: Dataset['stops'][number] | undefined) {
  const point = pointAtMeters(points, meters);
  return !!point && stop?.lat !== undefined && stop.lon !== undefined
    && distanceM(point, { lat: stop.lat, lon: stop.lon }) <= STOP_MAPPING_M;
}
const fail = (): never => { throw new Error('Invalid route geometry'); };

type GeometryPath = RouteGeometry['trips'][string];
/** All identity and size checks precede rider use. Unknown/mismatched geometry never repairs itself. */
export function parseRouteGeometry(raw: unknown, ds: Dataset): RouteGeometry {
  if (!object(raw) || (raw.v !== 1 && raw.v !== 2) || raw.feedVersion !== ds.meta.feedVersion
    || typeof raw.sourceSHA256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.sourceSHA256)
    // The label is the file's SHA-256 prefix, or (lineList) a server-checked label that also covers Dale's line list.
    || (raw.sourceSHA256.slice(0, 12) !== raw.feedVersion && !(raw.v === 2 && raw.lineList === true))
    || !object(raw.shapes) || !object(raw.trips)) return fail();
  const v1 = raw.v === 1;
  if (!v1 && !object(raw.paths)) return fail();
  // Version 1 is one path per trip, keyed by the trip id.
  const rawPaths = (v1 ? raw.trips : raw.paths) as Record<string, unknown>;
  const shapes = Object.entries(raw.shapes), paths = Object.entries(rawPaths), trips = Object.entries(raw.trips);
  if (shapes.length > (v1 ? V1_MAX_SHAPES : MAX_GEOMETRY_SHAPES) || trips.length > (v1 ? V1_MAX_TRIPS : MAX_GEOMETRY_TRIPS)
    || paths.length > (v1 ? V1_MAX_TRIPS : MAX_GEOMETRY_PATHS)) return fail();
  const pointCap = v1 ? V1_MAX_POINTS : MAX_GEOMETRY_POINTS;
  let totalPoints = 0;
  for (const [key, shape] of shapes) {
    if (!safeId(key) || !object(shape) || !Array.isArray(shape.points) || shape.points.length < 2) return fail();
    totalPoints += shape.points.length; if (totalPoints > pointCap) return fail();
    let previous = -1;
    for (const p of shape.points) {
      if (!Array.isArray(p) || p.length !== 3 || !finite(p[0]) || Math.abs(p[0]) > 90
        || !finite(p[1]) || Math.abs(p[1]) > 180 || !finite(p[2]) || p[2] < 0 || p[2] < previous || p[2] > 250_000) return fail();
      previous = p[2];
    }
    if (shape.points[0][2] !== 0 || previous <= 0) return fail();
  }
  const stops = new Map(ds.stops.map(s => [s.id, s]));
  const checked = new Map<string, GeometryPath>();
  for (const [key, entry] of paths) {
    if (!safeId(key) || !object(entry) || !safeId(entry.shapeId) || !Object.hasOwn(raw.shapes, entry.shapeId)
      || !Array.isArray(entry.stopIds) || !Array.isArray(entry.stopMeters) || entry.stopIds.length < 1
      || entry.stopIds.length > 250 || entry.stopMeters.length !== entry.stopIds.length) return fail();
    const shape = raw.shapes[entry.shapeId] as { points: [number, number, number][] };
    const end = shape.points.at(-1)![2]; let previous = -1;
    for (let i = 0; i < entry.stopIds.length; i++) {
      const m = entry.stopMeters[i], id = entry.stopIds[i];
      if (!safeId(id) || !finite(m) || m < 0 || m < previous || m > end + .1 || !mappedStop(shape.points, m, stops.get(id))) return fail();
      previous = m;
    }
    checked.set(key, entry as unknown as GeometryPath);
  }
  const sourceTrips = new Map(ds.trips.map(t => [t.id, t])), patterns = new Map(ds.patterns.map(p => [p.id, p]));
  const out: RouteGeometry['trips'] = Object.create(null);
  for (const [key, ref] of trips) {
    const path = v1 ? checked.get(key) : safeId(ref) ? checked.get(ref) : undefined;
    const pattern = patterns.get(sourceTrips.get(key)?.patternId ?? '');
    if (!safeId(key) || !path || !pattern || path.stopIds.length !== pattern.stopIds.length
      || path.stopIds.some((id, i) => id !== pattern.stopIds[i])) return fail();
    out[key] = path;
  }
  if (v1) return raw as unknown as RouteGeometry;
  return { v: raw.v, feedVersion: raw.feedVersion, sourceSHA256: raw.sourceSHA256,
    shapes: raw.shapes as RouteGeometry['shapes'], trips: out };
}

export interface ReportedRouteDistance { meters: number; observedAt: number; stale: boolean; via?: VehicleObservation['via'] }
const OFF_ROUTE_M = 100, TIE_MARGIN_M = 20, SEPARATE_PROGRESS_M = 100;
/** Project onto actual source road segments. Returned progress is observed, never timetable motion. */
export function roadProgress(points: readonly (readonly [number, number, number])[], fix: Pick<VehicleObservation, 'lat' | 'lon'>, anchor?: number): number | undefined {
  const scaleY = 111_195, scaleX = scaleY * Math.cos(fix.lat * Math.PI / 180);
  const candidates: { off: number; at: number }[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!, b = points[i]!;
    const ax = (a[1] - fix.lon) * scaleX, ay = (a[0] - fix.lat) * scaleY;
    const dx = (b[1] - a[1]) * scaleX, dy = (b[0] - a[0]) * scaleY, denominator = dx * dx + dy * dy;
    const t = denominator > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / denominator)) : 0;
    const off = Math.hypot(ax + t * dx, ay + t * dy), at = a[2] + t * (b[2] - a[2]);
    if (off <= OFF_ROUTE_M && (anchor === undefined || Math.abs(at - anchor) <= SEPARATE_PROGRESS_M)) candidates.push({ off, at });
  }
  if (!candidates.length) return;
  candidates.sort((a, b) => a.off - b.off);
  const best = candidates[0]!;
  if (candidates.some(p => p.off <= best.off + TIE_MARGIN_M && Math.abs(p.at - best.at) > SEPARATE_PROGRESS_M)) return;
  return best.at;
}

/** Caller retains only previously qualified official observations; receipt never replaces observedAt. */
export function reportedRouteDistance(ds: Dataset, geometry: RouteGeometry | undefined,
  tripId: string, serviceDate: string, targetIndex: number, fix: VehicleObservation | undefined,
  now: number, receivedAt: number, expectedVehicleId?: string): ReportedRouteDistance | undefined {
  if (ds.meta.demo || ds.meta.transcribed || ds.meta.realtime?.provider !== 'njt-bus-g2' || !validServiceDate(serviceDate)
    || !geometry || geometry.feedVersion !== ds.meta.feedVersion || !fix || fix.tripInstanceId !== `${tripId}@${serviceDate}`
    || !validVehicleId(fix.vehicleId)
    || (expectedVehicleId !== undefined && fix.vehicleId !== expectedVehicleId)
    || !stamp(now) || !stamp(receivedAt) || receivedAt > now + 30_000
    || !stamp(fix.observedAt) || fix.observedAt > receivedAt
    || !finite(fix.lat) || !finite(fix.lon) || Math.abs(fix.lat) > 90 || Math.abs(fix.lon) > 180) return;
  const { trips, stops } = byId(ds);
  const canonical = trips.get(tripId);
  if (!canonical || !isServiceActive(ds.calendars[canonical.serviceId], serviceDate)) return;
  const trip = Object.hasOwn(geometry.trips, tripId) ? geometry.trips[tripId] : undefined;
  if (!trip || !Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= trip.stopIds.length) return;
  // A bus still finishing the trip before drives these same streets the other way: no distance on this trip yet.
  const lastIndex = trip.stopIds.length - 1;
  if (!placedOnTrip({ lat: fix.lat, lon: fix.lon, at: fix.observedAt }, tripTimeAt(ds, canonical, serviceDate, 0),
    tripTimeAt(ds, canonical, serviceDate, lastIndex), stops.get(trip.stopIds[0]!), stops.get(trip.stopIds[lastIndex]!))) return;
  const shape = geometry.shapes[trip.shapeId]; if (!shape
    || !mappedStop(shape.points, trip.stopMeters[targetIndex]!, stops.get(trip.stopIds[targetIndex] ?? ''))) return;
  let anchor: number | undefined;
  if (fix.stopCall) {
    const i = fix.stopCall.stopIndex, stop = stops.get(trip.stopIds[i] ?? '');
    if (fix.stopCall.status !== 'stopped_at' || !Number.isInteger(i) || trip.stopIds[i] !== fix.stopCall.stopId
      || stop?.lat === undefined || stop.lon === undefined || distanceM(fix, { lat: stop.lat, lon: stop.lon }) > OFF_ROUTE_M) return;
    anchor = trip.stopMeters[i];
  }
  const at = roadProgress(shape.points, fix, anchor), target = trip.stopMeters[targetIndex];
  if (at === undefined || target === undefined || at > target + 50) return;
  return { meters: Math.max(0, target - at), observedAt: fix.observedAt,
    stale: Math.max(now, receivedAt) - fix.observedAt > LIVE_MAX_AGE_MS, ...(fix.via && { via: fix.via }) };
}

/** Road meters left to the trip's last stop at each saved official GPS report of one bus, for its speed. */
export function roadSamples(ds: Dataset, geometry: RouteGeometry | undefined, tripId: string, serviceDate: string,
  vehicleId: string | undefined, history: readonly (VehicleObservation & { source: string; receivedAt: number })[]): { meters: number; observedAt: number }[] {
  const last = (geometry?.trips[tripId]?.stopIds.length ?? 0) - 1;
  if (last < 1 || vehicleId === undefined) return [];
  return history.flatMap(fix => {
    const left = fix.source === 'official' ? reportedRouteDistance(ds, geometry, tripId, serviceDate, last, fix, fix.receivedAt, fix.receivedAt, vehicleId) : undefined;
    return left ? [{ meters: left.meters, observedAt: left.observedAt }] : [];
  });
}
