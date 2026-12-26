import { byId } from './datasetIndex.ts';
import type { VehicleObservation } from './lock';
import { dropIndex } from './place';
import { isServiceActive } from './schedule';
import { LIVE_MAX_AGE_MS, LIVE_SOURCE, parseLiveSnapshot, validServiceDate, type LiveFeed, type LivePrediction, type LiveBusSnapshot } from './liveBus';
import type { Dataset, Departure } from './types';
export const MAX_DEPARTURE_QUERIES = 50;
export interface DepartureRequest { tripId: string; serviceDate: string; stopIndex: number; toStopIndex: number }
export interface DepartureReport {
  query: DepartureRequest; updatedAt?: number; cancelledAt?: number;
  departure?: LivePrediction; boardingArrival?: LivePrediction; arrival?: LivePrediction; gpsObservedAt?: number; gps?: VehicleObservation; gpsProblem?: 'ambiguous';
  boardingSkipped?: boolean; destinationSkipped?: boolean; problem?: 'ambiguous' | 'date-unknown';
}
export interface DepartureBatch { v: 1; source: typeof LIVE_SOURCE; feedVersion: string; receivedAt: number; vehicles: LiveFeed; updates: LiveFeed; items: DepartureReport[];
  /** Set on the phone, never by the Worker: the app time this answer was judged at when its body arrived. */
  judgedAt?: number }
export const departureKey = (q: DepartureRequest) => JSON.stringify([q.tripId, q.serviceDate, q.stopIndex, q.toStopIndex]);
export const requestFor = (ds: Dataset, d: Departure, toStopId: string): DepartureRequest => ({ tripId: d.tripId, serviceDate: d.serviceDate, stopIndex: d.stopIndex, toStopIndex: dropIndex(ds, d.pattern, toStopId, d.stopIndex + 1) });
/** Reject malformed/oversized selectors before any upstream work. */
export function readDepartureRequests(ds: Dataset, raw: string | null): DepartureRequest[] {
  if (!raw || raw.length > 16_000) throw new Error('Invalid departure request');
  const values: unknown = JSON.parse(raw);
  const { trips, patterns } = byId(ds);
  if (!Array.isArray(values) || !values.length || values.length > MAX_DEPARTURE_QUERIES) throw new Error('Invalid departure request');
  const seen = new Set<string>();
  return values.map(q => {
    if (!q || typeof q !== 'object' || typeof q.tripId !== 'string' || typeof q.serviceDate !== 'string' || !validServiceDate(q.serviceDate)) throw new Error('Invalid departure request');
    const trip = trips.get(q.tripId), pattern = trip && patterns.get(trip.patternId);
    if (!trip || !pattern || !isServiceActive(ds.calendars[trip.serviceId], q.serviceDate)
      || !Number.isInteger(q.stopIndex) || !Number.isInteger(q.toStopIndex) || q.stopIndex < 0 || q.toStopIndex <= q.stopIndex
      || q.toStopIndex >= pattern.stopIds.length || pattern.noPickup?.includes(q.stopIndex) || pattern.noDropOff?.includes(q.toStopIndex)) throw new Error('Invalid departure request');
    const query = { tripId: q.tripId, serviceDate: q.serviceDate, stopIndex: q.stopIndex, toStopIndex: q.toStopIndex };
    const key = departureKey(query); if (seen.has(key)) throw new Error('Duplicate departure request'); seen.add(key); return query;
  });
}
/** Reuse the exact-trip protocol validator; never treat arbitrary server text as a live estimate. */
export function parseDepartureBatch(raw: unknown, ds: Dataset, queries: DepartureRequest[], now: number): DepartureBatch {
  const fail = (): never => { throw new Error('Invalid arrival response'); };
  if (!raw || typeof raw !== 'object') return fail();
  const batch = raw as DepartureBatch;
  if (!Array.isArray(batch.items) || batch.items.length !== queries.length || batch.items.length > MAX_DEPARTURE_QUERIES) return fail();
  const expected = new Map(queries.map(q => [departureKey(q), q])), seen = new Set<string>();
  const time = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && Number.isFinite(new Date(n).getTime()) && n <= batch.receivedAt;
  for (const item of batch.items) {
    if (!item || !item.query) return fail();
    const key = departureKey(item.query), q = expected.get(key); if (!q || seen.has(key)) return fail(); seen.add(key);
    if (item.gpsProblem !== undefined && item.gpsProblem !== 'ambiguous') return fail();
    if (item.problem !== undefined && !['ambiguous', 'date-unknown'].includes(item.problem)) return fail();
    if ((item.boardingSkipped !== undefined && typeof item.boardingSkipped !== 'boolean') || (item.destinationSkipped !== undefined && typeof item.destinationSkipped !== 'boolean')
      || (item.gpsObservedAt !== undefined && !time(item.gpsObservedAt))) return fail();
    if ([item.departure, item.boardingArrival, item.arrival].some(p => p && p.observedAt !== item.updatedAt)
      || (item.cancelledAt !== undefined && item.cancelledAt !== item.updatedAt)
      || ((item.boardingSkipped || item.destinationSkipped) && !time(item.updatedAt))) return fail();
    if (item.gps && (item.gps.tripInstanceId !== q.tripId + '@' + q.serviceDate || item.gps.observedAt !== item.gpsObservedAt || item.problem || item.gpsProblem)) return fail();
    if (item.departure && (item.departure.stopIndex !== q.stopIndex || item.departure.kind !== 'departure')) return fail();
    if (item.boardingArrival) {
      const { trips, patterns, stops } = byId(ds);
      const trip = trips.get(q.tripId), pattern = trip && patterns.get(trip.patternId);
      if (!pattern || item.boardingArrival.stopIndex !== q.stopIndex || item.boardingArrival.kind !== 'arrival' || stops.get(pattern.stopIds[q.stopIndex] ?? '')?.terminal === 'PABT') return fail();
    }
    if (item.arrival && (item.arrival.stopIndex !== q.toStopIndex || item.arrival.kind !== 'arrival')) return fail();
    parseLiveSnapshot({ ...batch, tripInstanceId: q.tripId + '@' + q.serviceDate, observations: item.gps ? [item.gps] : [], predictions: [item.departure, item.boardingArrival, item.arrival].filter(Boolean), skippedStops: [], updatedAt: item.updatedAt, cancelledAt: item.cancelledAt }, ds, q.tripId, q.serviceDate, now);
  }
  return { ...batch, judgedAt: now };
}
/** Use the exact lock's validated response for the trip card without requesting the same trip again. */
export function departureBatchFromLock(ds: Dataset, query: DepartureRequest, snapshot: LiveBusSnapshot, vehicleId?: string, judgedAt?: number): DepartureBatch | undefined {
  if (snapshot.feedVersion !== ds.meta.feedVersion || snapshot.tripInstanceId !== query.tripId + '@' + query.serviceDate) return;
  const { trips, patterns, stops } = byId(ds);
  const trip = trips.get(query.tripId), pattern = trip && patterns.get(trip.patternId);
  if (!pattern) return;
  const exact = snapshot.observations.filter(fix => fix.tripInstanceId === snapshot.tripInstanceId);
  const ambiguous = new Set(exact.map(fix => fix.vehicleId)).size > 1;
  const gps = ambiguous || snapshot.vehicles.state === 'invalid' ? undefined : exact.filter(fix => !vehicleId || fix.vehicleId === vehicleId)
    .reduce<VehicleObservation | undefined>((latest, fix) => !latest || fix.observedAt > latest.observedAt ? fix : latest, undefined);
  const predictionsAt = (stopIndex: number, kind: LivePrediction['kind']) =>
    snapshot.predictions.filter(p => p.stopIndex === stopIndex && p.kind === kind);
  const atPabt = stops.get(pattern.stopIds[query.stopIndex] ?? '')?.terminal === 'PABT';
  const departures = predictionsAt(query.stopIndex, 'departure');
  const boardingArrivals = atPabt ? [] : predictionsAt(query.stopIndex, 'arrival');
  const arrivals = predictionsAt(query.toStopIndex, 'arrival');
  const departure = departures[0], boardingArrival = boardingArrivals[0], arrival = arrivals[0];
  const boarding = departure ?? boardingArrival;
  const contradictory = [departures, boardingArrivals, arrivals].some(points => points.length > 1)
    || (departure && boardingArrival && boardingArrival.at > departure.at)
    || (boarding && arrival && arrival.at < boarding.at);
  return {
    v: 1, source: snapshot.source, feedVersion: snapshot.feedVersion, receivedAt: snapshot.receivedAt,
    // When the lock judged this answer, so the trip card never shows it fresher than the lock did (Codex review of #455).
    ...(judgedAt === undefined ? {} : { judgedAt }),
    vehicles: snapshot.vehicles, updates: snapshot.updates,
    items: [{
      query, updatedAt: snapshot.updatedAt, cancelledAt: snapshot.cancelledAt, gps, gpsObservedAt: gps?.observedAt,
      ...(ambiguous || snapshot.vehicles.state === 'invalid' ? { gpsProblem: 'ambiguous' } : {}),
      ...(contradictory && !snapshot.cancelledAt && !snapshot.skippedStops.includes(query.stopIndex)
        && !snapshot.skippedStops.includes(query.toStopIndex) ? { problem: 'ambiguous' } : {}),
      ...(contradictory ? {} : { departure, boardingArrival, arrival }),
      boardingSkipped: snapshot.skippedStops.includes(query.stopIndex), destinationSkipped: snapshot.skippedStops.includes(query.toStopIndex),
    }],
  };
}
export type DepartureEvidenceKind = 'live' | 'checking' | 'unavailable' | 'stale' | 'ambiguous' | 'date-unknown' | 'no-prediction' | 'passed' | 'cancelled' | 'boarding-skipped' | 'destination-skipped' | 'limited';
/** `reportedAt`: when NJ Transit posted a cancellation or skipped stop, so the row can show its age. */
export interface DepartureEvidence { kind: DepartureEvidenceKind; boarding?: LivePrediction; arrival?: LivePrediction; gpsObservedAt?: number; reportedAt?: number;
  /** Set when the place comes from NJ Transit's second feed, which gives no time: gpsObservedAt is then when Dale first received that place. */
  gpsVia?: 'busdv2';
  /** NJ Transit says this bus is full, in the GPS report of `gpsObservedAt`. */
  load?: 'full' }
/** Freshness is evaluated at render time too, so a suspended/failed poll cannot prolong Live. */
/** `carried`: the batch is an older answer kept while a new request (with rows it never covered) is on its way. */
export function departureEvidence(batch: DepartureBatch | undefined, item: DepartureReport | undefined, now: number, carried = false): DepartureEvidence {
  if (!batch || batch.receivedAt > now + 30_000) return { kind: 'unavailable' };
  // The rendered app clock can precede this response by a tick; use the already-validated receipt
  // as a conservative lower bound for age, without changing any source timestamp.
  // The answer may also have been judged after the last clock tick: rows keep that later time, so a report that had
  // already expired when the answer arrived does not show until the next tick (Codex review of #455).
  const checkedAt = Math.max(now, batch.receivedAt, batch.judgedAt ?? 0);
  const fresh = (at: number | undefined) => at !== undefined && at <= checkedAt && checkedAt - at <= LIVE_MAX_AGE_MS;
  if (!fresh(batch.receivedAt)) return { kind: 'stale' };
  if (!item) return { kind: carried ? 'checking' : 'limited' };
  const gpsObservedAt = batch.vehicles.state === 'ok' && fresh(batch.vehicles.timestamp) && fresh(item.gpsObservedAt) ? item.gpsObservedAt : undefined;
  const gps = { gpsObservedAt, ...(gpsObservedAt !== undefined && item.gps?.via === 'busdv2' && { gpsVia: 'busdv2' as const }),
    ...(gpsObservedAt !== undefined && item.gps?.load === 'full' && { load: 'full' as const }) };
  if (item.problem === 'ambiguous') return { kind: 'ambiguous', ...gps };
  if (batch.updates.state !== 'ok') return { kind: batch.updates.state === 'stale' ? 'stale' : 'unavailable', ...gps };
  if (!fresh(batch.updates.timestamp)) return { kind: 'stale', ...gps };
  if (fresh(item.cancelledAt)) return { kind: 'cancelled', ...gps, reportedAt: item.cancelledAt };
  if (fresh(item.updatedAt) && item.destinationSkipped) return { kind: 'destination-skipped', ...gps, reportedAt: item.updatedAt };
  if (fresh(item.updatedAt) && item.boardingSkipped) return { kind: 'boarding-skipped', ...gps, reportedAt: item.updatedAt };
  const prediction = (p: LivePrediction | undefined) => p && fresh(p.observedAt) && p.at >= checkedAt ? p : undefined;
  const boarding = prediction(item.departure) ?? prediction(item.boardingArrival), arrival = prediction(item.arrival);
  // A fresh report wins over a stale one (Gemini Flash, #280): a stale departure must not hide a fresh arrival report.
  const report = (p: LivePrediction | undefined) => p && fresh(p.observedAt) ? p : undefined;
  const boardingReport = report(item.departure) ?? report(item.boardingArrival);
  return { kind: boarding ? 'live' : item.problem === 'date-unknown' ? 'date-unknown' : boardingReport && boardingReport.at < checkedAt ? 'passed' : 'no-prediction', boarding, arrival, ...gps };
}
