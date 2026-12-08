import type { Dataset } from '../src/domain/types';
import type { VehicleObservation } from '../src/domain/lock';
import { isServiceActive } from '../src/domain/schedule';
import { onCorridorLine } from '../src/domain/corridor';
import { LIVE_MAX_AGE_MS, LIVE_SOURCE, validServiceDate, validVehicleId } from '../src/domain/liveBus';
import { CLOCK_SKEW_MS, type NormalizedFeed } from './normalize';

/** observedAt here is NJ Transit's own time for the report, which may be up to 30 seconds ahead of the clock. */
export interface HistoryWatermark { observedAt: number; fingerprint: string }
export interface HistoryEvidence {
  source: typeof LIVE_SOURCE;
  feedVersion: string;
  generatedAt: number;
  receivedAt: number;
  route: string;
  direction: number;
  serviceDate: string;
  observation: VehicleObservation;
}
export interface HistorySelection {
  records: HistoryEvidence[];
  watermarks: Record<string, HistoryWatermark>;
  duplicates: number;
  /** Reports stamped up to 30 seconds ahead of the clock, saved at the clock's time and told apart by NJ Transit's own. */
  early: number;
  rejected: number;
  conflicts: number;
  ghostConflicts: [string, number][];
  outOfOrder: number;
  feedUsable: boolean;
}

function changedPosition(saved: string, point: VehicleObservation) {
  try {
    const { lat, lon } = JSON.parse(saved);
    return lat !== point.lat || lon !== point.lon;
  } catch { return true; }
}

/** Select normalized official corridor samples, never predictions or derived arrivals.
 * Watermarks belong to the private journal transaction: callers must persist them
 * atomically with records, so a failed write cannot acknowledge missing evidence. */
export function createHistorySelector(ds: Dataset) {
  const trips = new Map(ds.trips.map(t => [t.id, t]));
  const patterns = new Map(ds.patterns.map(p => [p.id, p]));
  const routes = new Map(ds.routes.map(r => [r.id, r]));
  return (feed: NormalizedFeed, receivedAt: number, previous: Record<string, HistoryWatermark> = {}): HistorySelection => {
    const watermarks: Record<string, HistoryWatermark> = Object.fromEntries(Object.entries(previous)
      .filter(([, mark]) => Number.isSafeInteger(mark.observedAt) && mark.observedAt <= receivedAt + CLOCK_SKEW_MS && receivedAt - mark.observedAt <= LIVE_MAX_AGE_MS));
    const result: HistorySelection = { records: [], watermarks, duplicates: 0, early: 0, rejected: 0, conflicts: 0, ghostConflicts: [], outOfOrder: 0, feedUsable: false };
    const generatedAt = feed.feed.timestamp;
    if (ds.meta.demo || ds.meta.transcribed || ds.meta.realtime?.provider !== 'njt-bus-g2'
      || !Number.isSafeInteger(receivedAt) || receivedAt <= 0 || feed.feed.state !== 'ok' || generatedAt === undefined
      || !Number.isSafeInteger(generatedAt) || generatedAt > receivedAt || receivedAt - generatedAt > LIVE_MAX_AGE_MS) return result;
    result.feedUsable = true;
    const candidates = new Map<string, { key: string; evidence: HistoryEvidence; sourceAt: number; fingerprint: string;
      conflict: boolean; positionConflict?: true; early: boolean }>();
    for (const point of feed.observations) {
      // A time ahead of the clock reads as now, which moves each poll. The report is saved the first time it is
      // seen, at that now, and later polls know it by NJ Transit's own time, so it is saved once. Waiting for the
      // clock to pass that time instead lost every report from a bus whose clock runs steadily ahead (Codex,
      // CodeRabbit #323; Neon Nov27 a).
      const sourceAt = point.sourceAt ?? point.observedAt;
      const split = point.tripInstanceId.lastIndexOf('@');
      const trip = trips.get(point.tripInstanceId.slice(0, split)), serviceDate = point.tripInstanceId.slice(split + 1);
      const pattern = trip && patterns.get(trip.patternId), route = pattern && routes.get(pattern.routeId);
      if (!trip || !pattern || !route || !onCorridorLine(route.shortName) || !validServiceDate(serviceDate)
        || !isServiceActive(ds.calendars[trip.serviceId], serviceDate) || !validVehicleId(point.vehicleId)
        || !Number.isSafeInteger(point.observedAt) || point.observedAt <= 0 || point.observedAt > receivedAt || receivedAt - point.observedAt > LIVE_MAX_AGE_MS
        // NJ Transit's own time is kept only when it is a whole number just ahead of the clock time (Neon Nov27 c).
        || (point.sourceAt !== undefined && (!Number.isSafeInteger(point.sourceAt) || point.sourceAt <= point.observedAt || point.sourceAt > receivedAt + CLOCK_SKEW_MS))
        || !Number.isFinite(point.lat) || !Number.isFinite(point.lon) || Math.abs(point.lat!) > 90 || Math.abs(point.lon!) > 180) {
        result.rejected++; continue;
      }
      // Copy only normalized bus fields, never arbitrary feed extensions or credentials.
      const observation: VehicleObservation = { tripInstanceId: point.tripInstanceId, vehicleId: point.vehicleId, observedAt: point.observedAt, lat: point.lat, lon: point.lon,
        // NJ Transit's own time is kept next to the clock time, so an early report stays traceable (CodeRabbit #323).
        ...(point.sourceAt !== undefined ? { sourceAt: point.sourceAt } : {}) };
      if (point.stopCall) {
        const call = point.stopCall;
        if (call.status !== 'stopped_at' || !Number.isSafeInteger(call.stopIndex) || call.stopIndex < 0
          || typeof call.stopId !== 'string' || pattern.stopIds[call.stopIndex] !== call.stopId) {
          result.rejected++; continue;
        }
        observation.stopCall = { status: 'stopped_at', stopId: call.stopId, stopIndex: call.stopIndex };
      }
      const key = JSON.stringify([ds.meta.feedVersion, point.tripInstanceId, point.vehicleId]);
      // Compared by NJ Transit's own time, so the moving clock time of an early report never reads as a change.
      // Without the kept NJ Transit time, so the same report matches before and after it stops being early,
      // and checkpoints saved before that time was kept still match.
      const { sourceAt: _kept, ...compared } = observation;
      const fingerprint = JSON.stringify({ ...compared, observedAt: sourceAt }), saved = watermarks[key];
      if (saved && sourceAt <= saved.observedAt) {
        if (sourceAt === saved.observedAt && fingerprint !== saved.fingerprint) {
          result.conflicts++;
          if (changedPosition(saved.fingerprint, observation)) result.ghostConflicts.push([point.vehicleId, sourceAt]);
        } else if (sourceAt < saved.observedAt) {
          result.outOfOrder++;
          // The newest watermark cannot verify this older position. Private replay may still hold it.
          result.ghostConflicts.push([point.vehicleId, sourceAt]);
        }
        else result.duplicates++;
        continue;
      }
      const sampleKey = JSON.stringify([key, sourceAt]), prior = candidates.get(sampleKey);
      if (prior) {
        if (fingerprint !== prior.fingerprint) {
          prior.conflict = true;
          const first = prior.evidence.observation;
          if (first.lat !== observation.lat || first.lon !== observation.lon) prior.positionConflict = true;
        } else result.duplicates++;
        continue;
      }
      candidates.set(sampleKey, { key, evidence: { source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, generatedAt, receivedAt,
        route: route.shortName, direction: pattern.directionId, serviceDate, observation }, sourceAt, fingerprint, conflict: false, early: point.sourceAt !== undefined });
    }
    // In NJ Transit's own time order, so an early report (read as now) never lands after a later one and the
    // watermark always ends on the newest report (Neon Nov27 b).
    for (const candidate of [...candidates.values()].sort((a, b) => a.sourceAt - b.sourceAt || a.evidence.observation.observedAt - b.evidence.observation.observedAt)) {
      if (candidate.conflict) {
        result.conflicts++;
        if (candidate.positionConflict) result.ghostConflicts.push([candidate.evidence.observation.vehicleId, candidate.sourceAt]);
        continue;
      }
      // Counted only for reports actually saved, not ones rejected or seen before (Neon Nov27 b).
      if (candidate.early) result.early++;
      result.records.push(candidate.evidence);
      watermarks[candidate.key] = { observedAt: candidate.sourceAt, fingerprint: candidate.fingerprint };
    }
    return result;
  };
}
