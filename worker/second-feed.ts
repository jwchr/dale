import { secondFeedLoad } from '../src/domain/crowding';
import { validVehicleId, LIVE_MAX_AGE_MS } from '../src/domain/liveBus';
import type { VehicleObservation } from '../src/domain/lock';
import { tripInstanceId, type Dataset } from '../src/domain/types';
import { isVehicleLocationRow, locationFix, locationRoute, locationVehicleId } from './busdv-archive';
import { tripTimeAt } from '../src/domain/schedule';
import type { NormalizedFeed } from './normalize';
import { resolveOmittedDate } from './service-date';

/** Longest wait between two answers that still says when a bus reached a new place. Polls run about every 30 s. */
export const SECOND_FEED_MAX_GAP_MS = 90_000;
/**
 * A row counts only from shortly before its trip starts until an hour after it should end. This feed names the next
 * trip early (seen on saved rush-hour answers: buses more than 10 minutes ahead of a trip the main feed had not listed).
 */
export const SECOND_FEED_EARLY_MS = 10 * 60_000, SECOND_FEED_LATE_MS = 60 * 60_000;
/** BUSDV2 gives the plain route number for a lettered trip: 163 for 163T. */
const plainRoute = (value: string) => value.replace(/[A-Z]+$/, '');
/**
 * What one answer said about each bus on Dale's trips. `at` is when its place first arrived, unknown until it moves;
 * `trip` is set once both trip and time are known. The caller saves this between answers: Cloudflare drops the idle
 * object after about 10 seconds, so nearly every answer is read by a fresh one.
 */
export interface SecondFeedState { at: number; buses: Record<string, { lat: number; lon: number; at?: number; trip?: string; load?: 'full' }> }

/**
 * Bus positions from NJ Transit's second bus feed (BUSDV2 getVehicleLocations), which keeps buses that the main feed
 * drops at midnight and names the same trip. Its rows carry no time, so a place counts from the answer that first
 * showed it, and only when the answer before it came shortly before. A bus that stays put therefore ages like any
 * other report. See docs/plans/2026-12-25-midnight-gps.md.
 */
export function createSecondFeed(ds: Dataset) {
  const trips = new Map(ds.trips.map(t => [t.id, t])), patterns = new Map(ds.patterns.map(p => [p.id, p]));
  const routes = new Map(ds.routes.map(r => [r.id, r]));

  const tripNumber = (row: Record<string, unknown>) => String(row.VehicleInternalTripNumber ?? '').trim();
  /** The trip a row names, when its route agrees and exactly one service date fits. */
  function tripOf(row: Record<string, unknown>, at: number) {
    const trip = trips.get(tripNumber(row)), pattern = trip && patterns.get(trip.patternId);
    const route = pattern && routes.get(pattern.routeId);
    const named = locationRoute(row);
    if (!trip || !route || !named || (named !== route.shortName && named !== plainRoute(route.shortName))) return;
    const date = resolveOmittedDate(ds, trip, at);
    if (!date || at < tripTimeAt(ds, trip, date, 0) - SECOND_FEED_EARLY_MS
      || at > tripTimeAt(ds, trip, date, trip.times.length - 1) + SECOND_FEED_LATE_MS) return;
    return tripInstanceId(trip.id, date);
  }

  /** Read one answer, given what the answer before it said. */
  return function take(rows: readonly unknown[], receivedAt: number, prior?: SecondFeedState): SecondFeedState {
    // An answer older than the last one read says nothing about now.
    if (prior && receivedAt <= prior.at) return prior;
    const before = prior && receivedAt - prior.at <= SECOND_FEED_MAX_GAP_MS ? prior.buses : {};
    const seen = new Map<string, { row: Record<string, unknown>; lat: number; lon: number } | null>();
    const buses = new Map<string, Set<string>>();
    for (const row of rows) {
      if (!isVehicleLocationRow(row)) continue;
      const id = locationVehicleId(row), fix = locationFix(row), number = tripNumber(row);
      if (!validVehicleId(id)) continue;
      buses.set(number, (buses.get(number) ?? new Set()).add(id));
      const other = seen.get(id);
      // Two different rows for one bus contradict each other, so neither counts. A repeated row counts once.
      if (other === undefined) seen.set(id, fix ? { row, lat: fix.lat, lon: fix.lon } : null);
      else if (other && (!fix || other.lat !== fix.lat || other.lon !== fix.lon
        || tripNumber(other.row) !== number || locationRoute(other.row) !== locationRoute(row))) seen.set(id, null);
    }
    const next: SecondFeedState = { at: receivedAt, buses: {} };
    for (const [vehicleId, hit] of seen) {
      // Only buses on Dale's trips are kept, so the saved copy stays small.
      if (!hit || !trips.has(tripNumber(hit.row))) continue;
      const { row, lat, lon } = hit, last = Object.hasOwn(before, vehicleId) ? before[vehicleId] : undefined;
      // A bus seen for the first time may have stood there for hours: its time is unknown until it moves.
      const at = last && (last.lat !== lat || last.lon !== lon) ? receivedAt : last?.at;
      // Two buses on one trip number: which one runs it is unknown.
      const trip = at !== undefined && buses.get(tripNumber(row))!.size === 1 ? tripOf(row, receivedAt) : undefined;
      const load = secondFeedLoad(row.VehiclePassengerLoad);
      next.buses[vehicleId] = { lat, lon, ...(at !== undefined && { at }), ...(trip && { trip }), ...(load && { load }) };
    }
    return next;
  };
}

/** The saved buses whose trip and time are both known. */
export const secondPositions = (state: SecondFeedState | undefined): VehicleObservation[] =>
  Object.entries(state?.buses ?? {}).flatMap(([vehicleId, { lat, lon, at, trip, load }]) => at !== undefined && trip
    ? [{ tripInstanceId: trip, vehicleId, observedAt: at, lat, lon, via: 'busdv2' as const, ...(load && { load }) }] : []);

/**
 * The main feed with the second feed's positions filled in where it has a gap. The main feed wins for every trip and
 * every bus it still reports on; its own old report of a filled-in trip or bus is left out, so the two are never mixed.
 * A main feed that is itself missing or old gets nothing.
 */
export function withStandIns(main: NormalizedFeed, second: readonly VehicleObservation[], now: number): NormalizedFeed {
  const current = (at: number | undefined) => at !== undefined && now - at <= LIVE_MAX_AGE_MS;
  if (main.feed.state !== 'ok' || !current(main.feed.timestamp)) return main;
  const trips = new Set<string>(), buses = new Set<string>();
  for (const o of main.observations) if (current(o.observedAt)) { trips.add(o.tripInstanceId); buses.add(o.vehicleId); }
  // A bus reported without a usable place, or without a time in this fresh answer, still holds its bus number and its
  // trip, whatever the service date.
  const named = new Set<string>();
  for (const p of main.presence ?? []) if (p.observedAt === undefined || current(p.observedAt)) { buses.add(p.vehicleId); if (p.tripId) named.add(p.tripId); }
  const extra = second.filter(o => current(o.observedAt) && o.observedAt <= now && !trips.has(o.tripInstanceId)
    && !named.has(o.tripInstanceId.slice(0, o.tripInstanceId.lastIndexOf('@'))) && !buses.has(o.vehicleId));
  if (!extra.length) return main;
  const newTrips = new Set(extra.map(o => o.tripInstanceId)), newBuses = new Set(extra.map(o => o.vehicleId));
  return { ...main, observations: [...main.observations.filter(o => !newTrips.has(o.tripInstanceId) && !newBuses.has(o.vehicleId)), ...extra] };
}
