import { validVehicleId, LIVE_MAX_AGE_MS } from '../src/domain/liveBus';
import type { VehicleObservation } from '../src/domain/lock';
import { tripInstanceId, type Dataset } from '../src/domain/types';
import { isVehicleLocationRow, locationFix, locationRoute, locationVehicleId } from './busdv-archive';
import type { NormalizedFeed } from './normalize';
import { resolveOmittedDate } from './service-date';

/** Longest wait between two answers that still says when a bus reached a new place. Polls run about every 30 s. */
export const SECOND_FEED_MAX_GAP_MS = 90_000;
/** BUSDV2 gives the plain route number for a lettered trip: 163 for 163T. */
const plainRoute = (value: string) => value.replace(/[A-Z]+$/, '');
type Place = { lat: number; lon: number; at?: number };

/**
 * Bus positions from NJ Transit's second bus feed (BUSDV2 getVehicleLocations), which keeps buses that the main feed
 * drops at midnight and names the same trip. Its rows carry no time, so a place counts from the answer that first
 * showed it, and only when the answer before it came shortly before. A bus that stays put therefore ages like any
 * other report. See docs/plans/2026-12-25-midnight-gps.md.
 */
export function createSecondFeed(ds: Dataset) {
  const trips = new Map(ds.trips.map(t => [t.id, t])), patterns = new Map(ds.patterns.map(p => [p.id, p]));
  const routes = new Map(ds.routes.map(r => [r.id, r]));
  let places = new Map<string, Place>(), lastAt: number | undefined;

  const tripNumber = (row: Record<string, unknown>) => String(row.VehicleInternalTripNumber ?? '').trim();
  /** The trip a row names, when its route agrees and exactly one service date fits. */
  function tripOf(row: Record<string, unknown>, at: number) {
    const trip = trips.get(tripNumber(row)), pattern = trip && patterns.get(trip.patternId);
    const route = pattern && routes.get(pattern.routeId);
    const named = locationRoute(row);
    if (!trip || !route || !named || (named !== route.shortName && named !== plainRoute(route.shortName))) return;
    const date = resolveOmittedDate(ds, trip, at);
    return date && tripInstanceId(trip.id, date);
  }

  /** Read one answer. Returns the positions whose trip and time are both known. */
  return function take(rows: readonly unknown[], receivedAt: number): VehicleObservation[] {
    // An answer older than the last one read says nothing about now.
    if (lastAt !== undefined && receivedAt <= lastAt) return [];
    const dated = lastAt !== undefined && receivedAt - lastAt <= SECOND_FEED_MAX_GAP_MS;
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
    const next = new Map<string, Place>(), found: VehicleObservation[] = [];
    for (const [vehicleId, hit] of seen) {
      if (!hit) continue;
      const { row, lat, lon } = hit, before = dated ? places.get(vehicleId) : undefined;
      const same = before && before.lat === lat && before.lon === lon;
      // A bus seen for the first time may have stood there for hours: its time is unknown until it moves.
      const place: Place = same ? before : { lat, lon, ...(before && { at: receivedAt }) };
      next.set(vehicleId, place);
      // Two buses on one trip number: which one runs it is unknown.
      const id = place.at !== undefined && buses.get(tripNumber(row))!.size === 1 ? tripOf(row, receivedAt) : undefined;
      if (id) found.push({ tripInstanceId: id, vehicleId, observedAt: place.at!, lat, lon, via: 'busdv2' });
    }
    places = next; lastAt = receivedAt;
    return found;
  };
}

/**
 * The second feed's positions that may stand in for a gap in the main feed. The main feed wins for every trip and
 * every bus it still reports on, and a main feed that is itself missing or old gets no stand-ins.
 */
export function standIns(main: NormalizedFeed | undefined, second: readonly VehicleObservation[], now: number): VehicleObservation[] {
  if (main?.feed.state !== 'ok') return [];
  const current = (at: number | undefined) => at !== undefined && now - at <= LIVE_MAX_AGE_MS;
  const trips = new Set<string>(), buses = new Set<string>();
  for (const o of main.observations) if (current(o.observedAt)) { trips.add(o.tripInstanceId); buses.add(o.vehicleId); }
  for (const p of main.presence ?? []) if (current(p.observedAt)) buses.add(p.vehicleId);
  return second.filter(o => current(o.observedAt) && o.observedAt <= now && !trips.has(o.tripInstanceId) && !buses.has(o.vehicleId));
}
