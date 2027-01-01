import { useMemo } from 'react';
import { addRoadSample, type RoadSample } from '../domain/busCheck';
import { roadHeading, spotAt, straightHeading, type Heading, type Line, type Spot } from '../domain/deadReckon';
import type { VehicleObservation } from '../domain/lock';
import { roadSamples, type RouteGeometry } from '../domain/routeDistance';
import { tripStopTimes } from '../domain/schedule';
import type { Dataset, Departure } from '../domain/types';

type Report = VehicleObservation & { source?: string; receivedAt?: number };
/** The rider's own bus on a map: its trip gives the road, its reports give the speed it keeps moving at. */
export interface Ride {
  dep: Pick<Departure, 'tripId' | 'serviceDate' | 'pattern' | 'tripInstanceId'>; now: number;
  /** NJ Transit's reports of this one bus, only while it is live; the newest is the place on the map. */
  reports?: readonly Report[];
  /** With no live report: the place on the trip Dale estimates, as a stop's number and the share of the way to the next. */
  position?: number;
  /** The line is drawn from this stop on. */
  from?: number;
}

const KEEP_MS = 5 * 60_000, KEEP_BUSES = 60;
/** Reports already seen, on the list of buses too, so a bus keeps its speed from one screen to the next. On this phone, in memory only. */
const seen = new Map<string, readonly Report[]>();
/** The last shorter list handed to a screen that is behind the newest report, so it gets the same list again. */
const behind = new Map<string, { of: readonly Report[]; upTo: number; list: readonly Report[] }>();
const cap = <V>(map: Map<string, V>, key: string, value: V) => { map.delete(key); map.set(key, value); if (map.size > KEEP_BUSES) map.delete(map.keys().next().value!); };
/** NJ Transit's reports of one bus up to the newest one in `reports`: never a newer one, since the screen shows that report's age. */
export function remember(tripInstanceId: string, reports: readonly Report[] | undefined): readonly Report[] | undefined {
  const official = reports?.filter(r => (r.source ?? 'official') === 'official') ?? [];
  const last = official.reduce<Report | undefined>((a, b) => a && a.observedAt >= b.observedAt ? a : b, undefined);
  if (!last) return;
  const key = `${tripInstanceId}/${last.vehicleId}`, before = seen.get(key) ?? [], times = new Set(before.map(r => r.observedAt)), news: Report[] = [];
  for (const r of official) if (r.vehicleId === last.vehicleId && last.observedAt - r.observedAt <= KEEP_MS && !times.has(r.observedAt)) { times.add(r.observedAt); news.push(r); }
  let all = before;
  if (news.length) {
    const sorted = [...before, ...news].sort((a, b) => a.observedAt - b.observedAt), kept = sorted.filter(r => sorted[sorted.length - 1]!.observedAt - r.observedAt <= KEEP_MS);
    // Reports too old to keep change nothing, so it stays the same list and the bus is not started over.
    if (kept.length !== before.length || kept.some((r, i) => r !== before[i])) cap(seen, key, all = kept);
  }
  if (!all.length || all[all.length - 1]!.observedAt <= last.observedAt) return all.length ? all : undefined;
  const had = behind.get(key);
  if (had?.of === all && had.upTo === last.observedAt) return had.list.length ? had.list : undefined;
  const list = all.filter(r => r.observedAt <= last.observedAt);
  cap(behind, key, { of: all, upTo: last.observedAt, list });
  return list.length ? list : undefined;
}

/** The real road of the rider's trip, and how the bus moves along it between reports (Jeff, Dec 28, 2026). */
export function useRide(ds: Dataset | undefined, geometry: RouteGeometry | undefined, ride: Ride | undefined): { path?: Line; drive?: Heading; spot?: Spot } {
  const dep = ride?.dep, trip = dep && geometry && Object.hasOwn(geometry.trips, dep.tripId) ? geometry.trips[dep.tripId] : undefined;
  const road: Line | undefined = trip && geometry?.shapes[trip.shapeId]?.points, start = trip?.stopMeters[ride?.from ?? 0] ?? 0;
  const path = useMemo(() => {
    if (!road || !(start > 0)) return road;
    const at = spotAt(road, start);
    return [[at.lat, at.lon, start] as const, ...road.filter(p => p[2] > start)];
  }, [road, start]);
  const times = useMemo(() => ds && dep ? tripStopTimes(ds, dep) : [], [ds, dep?.tripId, dep?.serviceDate]); // eslint-disable-line react-hooks/exhaustive-deps
  const stops = useMemo(() => trip ? times.flatMap(({ at }, i) => trip.stopMeters[i] === undefined ? [] : [{ meters: trip.stopMeters[i]!, at }]) : [], [times, trip]);
  const reports = dep && remember(dep.tripInstanceId, ride?.reports);
  const drive = useMemo(() => {
    const last = reports?.[reports.length - 1];
    if (!ds || !dep || !reports || !last) return;
    if (road && trip) {
      const samples = roadSamples(ds, geometry, dep.tripId, dep.serviceDate, last.vehicleId, reports.map(r => ({ ...r, source: 'official', receivedAt: r.receivedAt ?? r.observedAt })))
        .reduce<RoadSample[]>(addRoadSample, []);
      if (samples[samples.length - 1]?.observedAt === last.observedAt) return roadHeading(road, trip.stopMeters[trip.stopMeters.length - 1]!, samples, stops);
    }
    // Off its road, or with no road to follow: on the way it was going.
    return straightHeading(reports);
  }, [ds, geometry, road, trip, stops, reports, dep?.tripId, dep?.serviceDate]); // eslint-disable-line react-hooks/exhaustive-deps
  if (drive || reports || !ride || ride.position === undefined || !road || !trip) return { path, drive };
  // The timetable's place right now, on the road and at the timetable's pace: no report, so nothing to make up for (`placeAge`).
  const last = trip.stopMeters.length - 1, i = Math.min(last - 1, Math.max(0, Math.floor(ride.position))), share = Math.min(1, Math.max(0, ride.position - i));
  const a = trip.stopMeters[i], b = trip.stopMeters[i + 1], took = (times[i + 1]?.at ?? 0) - (times[i]?.at ?? 0);
  if (a === undefined || b === undefined) return { path };
  const meters = a + share * (b - a), metersPerMs = ride.position > 0 && ride.position < last && took > 0 ? (b - a) / took : 0;
  return { path, spot: spotAt(road, meters), drive: { line: road, meters, metersPerMs, at: ride.now } };
}
