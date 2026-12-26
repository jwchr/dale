import bindings from 'gtfs-realtime-bindings';
import { busLoad } from '../src/domain/crowding';
import { isServiceActive } from '../src/domain/schedule';
import { validServiceDate, validVehicleId, LIVE_MAX_AGE_MS, type LiveFeed, type LivePrediction } from '../src/domain/liveBus';
import { tripInstanceId, type Dataset, type Pattern } from '../src/domain/types';
import type { VehicleObservation } from '../src/domain/lock';
import { resolveOmittedDate } from './service-date';
type Descriptor = bindings.transit_realtime.ITripDescriptor;
const { SCHEDULED, CANCELED, DELETED } = bindings.transit_realtime.TripDescriptor.ScheduleRelationship;
export interface NormalizedUpdate { tripInstanceId: string; observedAt: number; sourceAt?: number; cancelled: boolean; predictions: LivePrediction[]; skippedStops: number[] }
export interface FeedDiagnostics { entities: number; knownTrips: number; corridorRoutes: number; missingServiceDates: number; missingObservationTimes: number; trimmedUpdates?: number }
export interface VehiclePresence { vehicleId: string; tripId?: string; tripInstanceId?: string; routeId?: string; observedAt?: number; lat?: number; lon?: number; qualification: 'unmatched' | 'invalid-position-or-time' | 'unsupported-service' | 'stale' | 'matched' }
export interface NormalizedFeed { presence?: VehiclePresence[]; unresolvedDateTrips?: string[]; diagnostics?: FeedDiagnostics; feed: LiveFeed; observations: VehicleObservation[]; updates: NormalizedUpdate[] }
const seconds = (v: unknown) => { const n = Number(v), ms = n * 1000; return Number.isSafeInteger(n) && n > 0 && Number.isSafeInteger(ms) && Number.isFinite(new Date(ms).getTime()) ? ms : undefined; };
/** How far ahead of this Worker's clock an NJ Transit time may be and still count (the rider app allows the same 30 s). */
export const CLOCK_SKEW_MS = 30_000;
/** Most a normalized feed may take in the saved Worker state (both feeds share one 2 MB storage value). */
export const NORMALIZED_MAX_BYTES = 700_000;
const encoder = new TextEncoder();
const byteLength = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
/** Keep the original census evidence when the optional private coordinates would exceed a payload cap. */
export function withoutUnmatchedFixes(census: VehiclePresence[]): VehiclePresence[] | undefined {
  if (!census.some(row => row.qualification === 'unmatched' && (row.lat !== undefined || row.lon !== undefined))) return;
  return census.map(row => {
    if (row.qualification !== 'unmatched') return row;
    const { lat: _lat, lon: _lon, ...required } = row;
    return required;
  });
}
/** Over the limit, a prediction feed keeps the trips whose predictions are nearest to now and says how many it left out,
 *  so more lines on the road never blank every prediction (Dec 3, 2026: 31 lines made the whole feed "invalid").
 *  Cancellations are always kept first. A left-out trip reads as "no current prediction"; vehicles are never trimmed. */
export function fitSaved(output: NormalizedFeed, now: number, noteGhostOmission?: () => void,
  savedForm: (update: NormalizedUpdate) => NormalizedUpdate = update => update): NormalizedFeed | undefined {
  // Account for each array member once, including its comma. Only the small envelope is re-encoded.
  const { presence, observations, updates, ...fields } = output;
  const base = { ...fields, observations: [], updates: [], ...(presence && { presence: [] }) };
  const rowsSize = (rows: readonly unknown[]) => rows.reduce<number>((size, row) => size + byteLength(row) + 1, 0)
    - Number(rows.length > 0);
  const observationBytes = rowsSize(observations);
  const fixed = byteLength(base) + observationBytes;
  const sizes = updates.map(u => byteLength(savedForm(u)) + 1);
  const updateBytes = sizes.reduce((sum, size) => sum + size, 0) - Number(updates.length > 0);
  if (fixed + updateBytes + (presence ? rowsSize(presence) : 0) <= NORMALIZED_MAX_BYTES) return output;
  if (presence) {
    const compact = withoutUnmatchedFixes(presence);
    if (!compact || fixed + updateBytes + rowsSize(compact) > NORMALIZED_MAX_BYTES) return;
    noteGhostOmission?.();
    return { ...output, presence: compact };
  }
  if (!updates.length) return;
  const nearest = (u: NormalizedUpdate) => u.cancelled ? -1 : u.predictions.reduce((best, p) => Math.min(best, Math.abs(p.at - now)), Number.POSITIVE_INFINITY);
  // Keep duplicate reports together, so an ambiguous trip cannot become a certain prediction.
  const groups = new Map<string, { rank: number; bytes: number; indices: number[] }>();
  updates.forEach((u, index) => {
    let group = groups.get(u.tripInstanceId);
    if (!group) { group = { rank: Infinity, bytes: 0, indices: [] }; groups.set(u.tripInstanceId, group); }
    group.rank = Math.min(group.rank, nearest(u));
    group.bytes += sizes[index]!;
    group.indices.push(index);
  });
  const keep = new Set<number>();
  const emptyTrimmed = { ...base, diagnostics: { ...fields.diagnostics, trimmedUpdates: updates.length } };
  let budget = NORMALIZED_MAX_BYTES - byteLength(emptyTrimmed) - observationBytes;
  for (const item of [...groups.values()].sort((a, b) => a.rank - b.rank)) {
    if (item.bytes > budget) continue;
    item.indices.forEach(i => keep.add(i));
    budget -= item.bytes;
  }
  const kept = updates.filter((_, index) => keep.has(index));
  if (budget < 0) return;
  return { ...output, updates: kept, diagnostics: { ...output.diagnostics!, trimmedUpdates: updates.length - kept.length } };
}

/** A saved update: its predictions as one string of [stop, seconds after the report, 0 arrival or 1 departure] numbers.
 *  `predictions` stays there, empty, so an older Worker version reads "no current prediction" instead of failing. */
interface PackedUpdate extends NormalizedUpdate { packed?: string }
function packUpdate(update: NormalizedUpdate): PackedUpdate {
  const base = Math.floor(update.observedAt / 1000), rows: number[] = [];
  for (const { stopIndex, at, observedAt, kind } of update.predictions) {
    // A prediction that would not come back exactly the same stays as it is.
    if (at % 1000 !== 0 || observedAt !== update.observedAt) return update;
    rows.push(stopIndex, at / 1000 - base, kind === 'arrival' ? 0 : 1);
  }
  return rows.length ? { ...update, predictions: [], packed: JSON.stringify(rows) } : update;
}
function unpackUpdate({ packed, ...update }: PackedUpdate): NormalizedUpdate {
  if (packed === undefined) return update;
  const base = Math.floor(update.observedAt / 1000), rows = JSON.parse(packed) as number[], predictions: LivePrediction[] = [];
  for (let i = 0; i < rows.length; i += 3)
    predictions.push({ stopIndex: rows[i]!, at: (base + rows[i + 1]!) * 1000, observedAt: update.observedAt, kind: rows[i + 2] === 0 ? 'arrival' : 'departure' });
  return { ...update, predictions };
}
/** The prediction feed as saved. Unpacked, a rush hour takes 2.9 MB, so the limit dropped 432 of 521 buses' predictions
 *  (Dec 23, 2026, 7:30 AM ET); packed it takes 0.46 MB. Past the limit it still keeps the nearest trips and counts the rest. */
export function packPredictions<T extends NormalizedFeed>(feed: T, now: number): T {
  const packed = new Map(feed.updates.map(update => [update, packUpdate(update)]));
  const fitted = fitSaved(feed, now, undefined, update => packed.get(update)!);
  if (!fitted) return { ...feed, feed: { state: 'invalid' }, unresolvedDateTrips: [], updates: [] };
  return { ...feed, ...fitted, updates: fitted.updates.map(update => packed.get(update)!) };
}
export const unpackPredictions = (feed: NormalizedFeed): NormalizedFeed => ({ ...feed, updates: feed.updates.map(unpackUpdate) });

export function createNormalizer(ds: Dataset) {
  const trips = new Map(ds.trips.map((t) => [t.id, t])), patterns = new Map(ds.patterns.map((p) => [p.id, p]));
  const routes = new Map(ds.routes.map((r) => [r.id, r]));
  function identify(d: Descriptor | null | undefined, observedAt: number | undefined): { id: string; pattern: Pattern; dated: boolean } | undefined {
    if (!d?.tripId || !observedAt) return;
    const trip = trips.get(d.tripId), pattern = trip && patterns.get(trip.patternId), route = pattern && routes.get(pattern.routeId);
    if (!trip || !pattern || !route) return;
    // Empty protobuf strings convey no date; a nonempty invalid date is never repaired.
    const explicit = !!d.startDate;
    if (d.startTime) {
      const parts = /^(\d+):([0-5]\d):([0-5]\d)$/.exec(d.startTime);
      const start = parts && Number(parts[1]) * 3600 + Number(parts[2]) * 60 + Number(parts[3]);
      if (!Number.isSafeInteger(start) || start !== trip.times[0]) return;
    }
    // An omitted date resolves only from the report's own source timestamp (see service-date.ts).
    const date = explicit ? d.startDate : resolveOmittedDate(ds, trip, observedAt);
    if (!date || !validServiceDate(date) || !isServiceActive(ds.calendars[trip.serviceId], date)) return;
    if (d.routeId && d.routeId !== (route.feedRouteId ?? route.id)) return;
    if (d.directionId != null && Object.hasOwn(d, 'directionId') && d.directionId !== pattern.directionId) return;
    // Ambiguous/malformed dates and added/duplicated/unscheduled trips remain unknown.
    return { id: tripInstanceId(trip.id, date), pattern, dated: explicit };
  }
  /** A time a little ahead of this Worker's clock is clock skew, read as now; further ahead stays rejected
   *  (Neon DEEP Nov 26: 1 ms ahead dropped the whole feed). Never later than now, so it never looks newer. */
  const skewed = (at: number | undefined, now: number) => at !== undefined && at > now && at <= now + CLOCK_SKEW_MS ? now : at;
  return function normalize(bytes: Uint8Array, kind: 'vehicles' | 'updates', now: number, retainUnmatchedFixes = false,
    noteGhostOmission?: () => void): NormalizedFeed {
    const empty: NormalizedFeed = { feed: { state: 'invalid' }, observations: [], updates: [] };
    try {
      const data = bindings.transit_realtime.FeedMessage.decode(bytes), sent = seconds(data.header.timestamp);
      if (!sent || sent > now + CLOCK_SKEW_MS || data.header.incrementality === 1) return empty;
      const at = Math.min(sent, now);
      const diagnostics: FeedDiagnostics = { entities: data.entity.length, knownTrips: 0, corridorRoutes: 0, missingServiceDates: 0, missingObservationTimes: 0 };
      const feedRoutes = new Set(ds.routes.map((r) => r.feedRouteId ?? r.id));
      const output: NormalizedFeed = { ...(kind === 'vehicles' ? { presence: [] } : {}), unresolvedDateTrips: [], diagnostics, feed: { state: now - at > LIVE_MAX_AGE_MS ? 'stale' : 'ok', timestamp: at }, observations: [], updates: [] };
      const unresolvedDateTrips = new Set<string>();
      for (const entity of data.entity) {
        if (entity.isDeleted) continue;
        const report = kind === 'vehicles' ? entity.vehicle : entity.tripUpdate;
        if (report?.trip) {
          if (feedRoutes.has(report.trip.routeId ?? '')) diagnostics.corridorRoutes++;
          if (trips.has(report.trip.tripId ?? '')) {
            diagnostics.knownTrips++;
            const reportedAt = skewed(seconds(report.timestamp), now);
            // A timestamped report too old to count as live, or too far ahead to be read as clock skew, says nothing about
            // today's trip, so it never hides fresh GPS as date-unknown (CodeRabbit and Neon Nov28 f, #323).
            const unusable = reportedAt !== undefined && (reportedAt > now || now - reportedAt > LIVE_MAX_AGE_MS);
            if (!report.trip.startDate && !unusable && !resolveOmittedDate(ds, trips.get(report.trip.tripId!)!, reportedAt)) unresolvedDateTrips.add(report.trip.tripId!);
            if (!report.trip.startDate) diagnostics.missingServiceDates++;
            if (!seconds(report.timestamp)) diagnostics.missingObservationTimes++;
          }
        }
        if (kind === 'vehicles' && entity.vehicle) {
          const vehicle = entity.vehicle, sourceAt = seconds(vehicle.timestamp), observedAt = skewed(sourceAt, now), match = identify(vehicle.trip, observedAt), pos = vehicle.position;
          let presence: VehiclePresence | undefined;
          // Corridor-only timestamp census preserves unchanged/rejected presence
          // for cadence analysis, without storing any systemwide coordinates.
          if (validVehicleId(vehicle.vehicle?.id) && (feedRoutes.has(vehicle.trip?.routeId ?? '') || trips.has(vehicle.trip?.tripId ?? ''))) {
            presence = { vehicleId: vehicle.vehicle.id, ...(vehicle.trip?.tripId && vehicle.trip.tripId.length <= 256 ? { tripId: vehicle.trip.tripId } : {}),
              ...(match ? { tripInstanceId: match.id } : {}),
              ...(feedRoutes.has(vehicle.trip?.routeId ?? '') ? { routeId: vehicle.trip!.routeId! } : {}),
              // The census keeps NJ Transit's own clock, so cadence counts an unchanged or early clock as it is (Codex, CodeRabbit #323).
              ...(sourceAt !== undefined ? { observedAt: sourceAt } : {}), qualification: match ? 'invalid-position-or-time' : 'unmatched' };
            output.presence!.push(presence);
          }
          const scheduled = (vehicle.trip?.scheduleRelationship ?? 0) === 0;
          const validFix = pos && Object.hasOwn(pos, 'latitude') && Object.hasOwn(pos, 'longitude')
            && Number.isFinite(pos.latitude) && Number.isFinite(pos.longitude) && Math.abs(pos.latitude) <= 90 && Math.abs(pos.longitude) <= 180;
          if (presence && !scheduled) presence.qualification = 'unsupported-service';
          // Exact trip fixes are already journaled as records. A corridor fix with no trip match is useful
          // only to the private board-number join, so it stays in the private census.
          if (retainUnmatchedFixes && presence && !match && scheduled && validFix && observedAt && observedAt <= now && now - observedAt <= LIVE_MAX_AGE_MS) {
            const trip = trips.get(vehicle.trip?.tripId ?? ''), pattern = trip && patterns.get(trip.patternId);
            const route = pattern && routes.get(pattern.routeId), reportedRoute = vehicle.trip?.routeId;
            if (!reportedRoute || !route || reportedRoute === (route.feedRouteId ?? route.id)) {
              presence.lat = pos.latitude; presence.lon = pos.longitude;
            }
          }
          if (!match || !observedAt || observedAt > now || !validVehicleId(vehicle.vehicle?.id) || !validFix || !scheduled) continue;
          if (presence) presence.qualification = now - observedAt > LIVE_MAX_AGE_MS ? 'stale' : 'matched';
          const candidates = match.pattern.stopIds.flatMap((id, i) => (!vehicle.stopId || vehicle.stopId === id)
            && (!Object.hasOwn(vehicle, 'currentStopSequence') || vehicle.currentStopSequence === match.pattern.stopSequences?.[i]) ? [i] : []);
          const index = candidates.length === 1 ? candidates[0]! : undefined;
          const stopCall = Object.hasOwn(vehicle, 'currentStatus') && vehicle.currentStatus === 1 && index !== undefined
            && (!!vehicle.stopId || Object.hasOwn(vehicle, 'currentStopSequence'))
            ? { stopId: match.pattern.stopIds[index]!, stopIndex: index, status: 'stopped_at' as const } : undefined;
          // An unsent field reads as 0, so only a sent one counts.
          const load = Object.hasOwn(vehicle, 'occupancyStatus') ? busLoad(vehicle.occupancyStatus) : undefined;
          output.observations.push({ tripInstanceId: match.id, vehicleId: vehicle.vehicle.id, observedAt, ...(sourceAt !== observedAt ? { sourceAt } : {}), lat: pos.latitude, lon: pos.longitude, ...(stopCall ? { stopCall } : {}), ...(load && { load }) });
        }
        if (kind === 'updates' && entity.tripUpdate) {
          const update = entity.tripUpdate, sourceAt = seconds(update.timestamp);
          const relationship = update.trip.scheduleRelationship ?? SCHEDULED;
          const cancelled = relationship === CANCELED || relationship === DELETED;
          // TripUpdate.timestamp is optional in GTFS-Realtime. A cancellation without one is still what this
          // feed says now, so it takes the feed header's time; predictions still need their own (Codex review #454).
          const observedAt = sourceAt === undefined && cancelled ? at : skewed(sourceAt, now), match = identify(update.trip, observedAt);
          if (!match || !observedAt || observedAt > now || (relationship !== SCHEDULED && !cancelled)) continue;
          // A cancellation can be posted long before its trip, so its timestamp does not prove the day: only NJ Transit's own date counts.
          // An undated cancellation too old to count as live says nothing about today, so it never hides fresh GPS (Greptile, #323).
          if (cancelled && !match.dated) {
            if (now - observedAt <= LIVE_MAX_AGE_MS) unresolvedDateTrips.add(update.trip.tripId!);
            continue;
          }
          const normalized: NormalizedUpdate = { tripInstanceId: match.id, observedAt, ...(sourceAt !== observedAt ? { sourceAt } : {}), cancelled, predictions: [], skippedStops: [] };
          for (const stop of update.stopTimeUpdate ?? []) {
            const candidates = match.pattern.stopIds.flatMap((id, i) => (!stop.stopId || stop.stopId === id)
              && (!Object.hasOwn(stop, 'stopSequence') || stop.stopSequence === match.pattern.stopSequences?.[i]) ? [i] : []);
            if (candidates.length !== 1) continue;
            const stopIndex = candidates[0]!;
            if (stop.scheduleRelationship === 1) { normalized.skippedStops.push(stopIndex); continue; }
            if (stop.scheduleRelationship === 2 || normalized.cancelled) continue;
            for (const key of ['arrival', 'departure'] as const) {
              const prediction = stop[key], time = prediction && seconds(prediction.time);
              if (time) normalized.predictions.push({ stopIndex, at: time, observedAt, kind: key });
            }
          }
          output.updates.push(normalized);
        }
      }
      output.unresolvedDateTrips = [...unresolvedDateTrips];
      // Predictions are fitted where they are saved (packPredictions), so the rider's answer never depends on the unpacked size.
      return kind === 'updates' ? output : fitSaved(output, now, noteGhostOmission) ?? empty;
    } catch { return empty; }
  };
}
