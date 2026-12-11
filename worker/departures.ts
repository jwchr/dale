import { LIVE_MAX_AGE_MS, validServiceDate } from '../src/domain/liveBus';
import { departureKey, MAX_DEPARTURE_QUERIES, type DepartureReport, type DepartureRequest } from '../src/domain/liveDepartures';
import { isServiceActive } from '../src/domain/schedule';
import type { Dataset } from '../src/domain/types';
import type { NormalizedFeed } from './normalize';
const indexes = new WeakMap<Dataset, ReturnType<typeof buildIndex>>();
function buildIndex(ds: Dataset) {
  return { trips: new Map(ds.trips.map(trip => [trip.id, trip])),
    patterns: new Map(ds.patterns.map(pattern => [pattern.id, pattern])),
    stops: new Map(ds.stops.map(stop => [stop.id, stop])) };
}
export function departureIndex(ds: Dataset) {
  let index = indexes.get(ds);
  if (!index) { index = buildIndex(ds); indexes.set(ds, index); }
  return index;
}

// The Worker needs reusable indexes for this hot path. Keep selector semantics aligned with the shared domain parser.
export function readWorkerDepartures(ds: Dataset, raw: string | null): DepartureRequest[] {
  if (!raw || raw.length > 16_000) throw new Error('Invalid departure request');
  const values: unknown = JSON.parse(raw);
  if (!Array.isArray(values) || !values.length || values.length > MAX_DEPARTURE_QUERIES) throw new Error('Invalid departure request');
  const { trips, patterns } = departureIndex(ds), seen = new Set<string>();
  return values.map(q => {
    if (!q || typeof q !== 'object' || typeof q.tripId !== 'string' || typeof q.serviceDate !== 'string'
      || !validServiceDate(q.serviceDate)) throw new Error('Invalid departure request');
    const trip = trips.get(q.tripId), pattern = trip && patterns.get(trip.patternId);
    if (!trip || !pattern || !isServiceActive(ds.calendars[trip.serviceId], q.serviceDate)
      || !Number.isInteger(q.stopIndex) || !Number.isInteger(q.toStopIndex) || q.stopIndex < 0 || q.toStopIndex <= q.stopIndex
      || q.toStopIndex >= pattern.stopIds.length || pattern.noPickup?.includes(q.stopIndex)
      || pattern.noDropOff?.includes(q.toStopIndex)) throw new Error('Invalid departure request');
    const query = { tripId: q.tripId, serviceDate: q.serviceDate, stopIndex: q.stopIndex, toStopIndex: q.toStopIndex };
    const key = departureKey(query);
    if (seen.has(key)) throw new Error('Duplicate departure request');
    seen.add(key);
    return query;
  });
}
/** Read-only summaries from the same coalesced snapshots; no new NJ Transit polling path. */
export function summarizeDepartures(ds: Dataset, queries: DepartureRequest[], vehicles: NormalizedFeed, updates: NormalizedFeed, now: number): DepartureReport[] {
  const { trips, patterns, stops } = departureIndex(ds);
  return queries.map(query => {
    const id = query.tripId + '@' + query.serviceDate;
    // Only fresh updates count, as for GPS below and the history journal: a stale copy next to a fresh one
    // must not mark the trip ambiguous and hide its GPS (Neon DEEP Nov 26, debate 1).
    const matches = updates.updates.filter(u => u.tripInstanceId === id && u.observedAt <= now && now - u.observedAt <= LIVE_MAX_AGE_MS), update = matches.length === 1 ? matches[0] : undefined;
    const points = vehicles.observations.filter(o => o.tripInstanceId === id && o.observedAt <= now && now - o.observedAt <= LIVE_MAX_AGE_MS);
    const ambiguous = matches.length > 1 || new Set(points.map(o => o.vehicleId)).size > 1;
    const missingDate = vehicles.unresolvedDateTrips?.includes(query.tripId) || updates.unresolvedDateTrips?.includes(query.tripId);
    const report: DepartureReport = { query, ...(ambiguous ? { problem: 'ambiguous' } : missingDate ? { problem: 'date-unknown' } : {}) };
    if (points.length && !ambiguous) report.gpsObservedAt = Math.max(...points.map(p => p.observedAt));
    if (update && !ambiguous) {
      report.updatedAt = update.observedAt;
      if (update.cancelled) report.cancelledAt = update.observedAt;
      report.boardingSkipped = update.skippedStops.includes(query.stopIndex); report.destinationSkipped = update.skippedStops.includes(query.toStopIndex);
      const dep = update.predictions.filter(p => p.stopIndex === query.stopIndex && p.kind === 'departure');
      const trip = trips.get(query.tripId)!, pattern = patterns.get(trip.patternId)!;
      const boardArrival = stops.get(pattern.stopIds[query.stopIndex]!)?.terminal === 'PABT' ? [] : update.predictions.filter(p => p.stopIndex === query.stopIndex && p.kind === 'arrival');
      const arr = update.predictions.filter(p => p.stopIndex === query.toStopIndex && p.kind === 'arrival');
      if (dep.length > 1 || arr.length > 1 || boardArrival.length > 1 || (dep[0] && boardArrival[0] && boardArrival[0].at > dep[0].at) || (arr[0] && (dep[0] ?? boardArrival[0]) && arr[0].at < (dep[0] ?? boardArrival[0])!.at)) report.problem = 'ambiguous';
      else { report.departure = dep[0]; report.boardingArrival = boardArrival[0]; report.arrival = arr[0]; }
    }
    // Same snapshot, same exact trip: no additional upstream request. Equal-time
    // contradictory fixes remain unknown rather than choosing arbitrary coordinates.
    if (!report.problem && report.gpsObservedAt !== undefined) {
      const latest = points.filter(p => p.observedAt === report.gpsObservedAt);
      const unique = new Set(latest.map(p => JSON.stringify([p.vehicleId, p.lat, p.lon, p.stopCall ?? null])));
      if (unique.size === 1) report.gps = latest[0];
      else report.gpsProblem = 'ambiguous';
    }
    return report;
  });
}
