// Every bus NJ Transit is reporting on Dale's routes right now, for the map. Pure: no fetch, no clock of its own.
import { FLEET_MAX } from './fleet';
import { LIVE_MAX_AGE_MS } from './liveBus';
import type { VehicleObservation } from './lock';
import type { Dataset } from './types';

/** The Worker path that serves the list. It takes no query. */
export const BUSES_PATH = '/v1/buses';
/** The most buses one answer carries: as many as the statewide list, so a rush hour on Dale's lines (521 buses on Dec 23,
 *  2026) always fits. It was 300, which left the 190s off the map on Monday, Dec 28. */
export const CORRIDOR_BUSES_MAX = FLEET_MAX;
/** How far ahead of our clock a reported time may be and still count (the same 30 s the live bus check allows). */
const AHEAD_MS = 30_000;

/** One reporting bus. No vehicle number: the map needs where it is, which route, and how old the report is. */
export interface CorridorBus {
  /** The scheduled trip and service date this bus is running, as `trip@yyyymmdd`. */
  trip: string;
  /** NJ Transit's route short name, such as "165" or "165T". */
  route: string;
  headsign: string;
  lat: number;
  lon: number;
  /** When the bus reported this position (epoch ms), so the app can show its age. */
  observedAt: number;
  /** Set when the place is from NJ Transit's second bus feed, whose time is when Dale received it. */
  via?: 'busdv2';
}

export interface CorridorBusesPacket { v: 1; source: string; receivedAt: number; buses: CorridorBus[] }

type Describe = (tripId: string) => { route: string; headsign: string } | undefined;

/** Looks up a scheduled trip's route number and headsign. */
export function describeTrips(ds: Pick<Dataset, 'routes' | 'patterns' | 'trips'>): Describe {
  const routes = new Map(ds.routes.map(r => [r.id, r.shortName])), patterns = new Map(ds.patterns.map(p => [p.id, p]));
  const trips = new Map(ds.trips.map(t => [t.id, t.patternId]));
  return (tripId) => {
    const pattern = patterns.get(trips.get(tripId) ?? ''), route = pattern && routes.get(pattern.routeId);
    return pattern && route ? { route, headsign: pattern.headsign } : undefined;
  };
}

const round5 = (n: number) => Math.round(n * 1e5) / 1e5;

/**
 * The newest fresh position of each reporting bus. Left out, never guessed: a report older than the live limit or
 * dated ahead of our clock, a trip the schedule does not know, a trip two different buses both claim, and a bus whose
 * newest reports carry the same time but disagree on place or trip.
 */
export function summarizeCorridorBuses(observations: readonly VehicleObservation[], describe: Describe, now: number): CorridorBus[] {
  // unsure: buses whose newest reports disagree, with every trip those reports name (they still count as claims).
  const newest = new Map<string, VehicleObservation>(), unsure = new Map<string, Set<string>>();
  for (const o of observations) {
    if (!Number.isFinite(o.lat) || !Number.isFinite(o.lon) || !Number.isFinite(o.observedAt)) continue;
    if (now - o.observedAt > LIVE_MAX_AGE_MS || o.observedAt - now > AHEAD_MS) continue;
    const seen = newest.get(o.vehicleId);
    if (!seen || o.observedAt > seen.observedAt) { newest.set(o.vehicleId, o); unsure.delete(o.vehicleId); }
    else if (o.observedAt === seen.observedAt && (o.lat !== seen.lat || o.lon !== seen.lon || o.tripInstanceId !== seen.tripInstanceId)) {
      unsure.set(o.vehicleId, (unsure.get(o.vehicleId) ?? new Set([seen.tripInstanceId])).add(o.tripInstanceId));
    }
  }
  const claims = new Map<string, number>(), claim = (trip: string) => claims.set(trip, (claims.get(trip) ?? 0) + 1);
  for (const o of newest.values()) { const trips = unsure.get(o.vehicleId); if (trips) trips.forEach(claim); else claim(o.tripInstanceId); }
  const buses: CorridorBus[] = [];
  for (const o of newest.values()) {
    if (unsure.has(o.vehicleId) || claims.get(o.tripInstanceId) !== 1) continue;
    const at = o.tripInstanceId.lastIndexOf('@'), known = at > 0 ? describe(o.tripInstanceId.slice(0, at)) : undefined;
    if (!known) continue;
    buses.push({ trip: o.tripInstanceId, route: known.route, headsign: known.headsign, lat: round5(o.lat), lon: round5(o.lon), observedAt: o.observedAt, ...(o.via && { via: o.via }) });
  }
  buses.sort((a, b) => a.route.localeCompare(b.route) || a.trip.localeCompare(b.trip));
  return buses.slice(0, CORRIDOR_BUSES_MAX);
}

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const inRange = (v: unknown, low: number, high: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= low && v <= high;

/** Checks an answer from the Worker before the app trusts it. Anything malformed is no answer at all. */
export function readCorridorBuses(value: unknown): CorridorBusesPacket | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const p = value as Record<string, unknown>;
  if (p.v !== 1 || !text(p.source, 120) || !inRange(p.receivedAt, 1, 8.64e15) || !Array.isArray(p.buses) || p.buses.length > CORRIDOR_BUSES_MAX) return undefined;
  const buses: CorridorBus[] = [];
  for (const raw of p.buses) {
    if (!raw || typeof raw !== 'object') return undefined;
    const b = raw as Record<string, unknown>;
    if (!text(b.trip, 120) || !text(b.route, 12) || typeof b.headsign !== 'string' || b.headsign.length > 160
      || !inRange(b.lat, -90, 90) || !inRange(b.lon, -180, 180) || !inRange(b.observedAt, 1, 8.64e15)
      || (b.via !== undefined && b.via !== 'busdv2')) return undefined;
    buses.push({ trip: b.trip, route: b.route, headsign: b.headsign, lat: b.lat, lon: b.lon, observedAt: b.observedAt, ...(b.via === 'busdv2' && { via: 'busdv2' as const }) });
  }
  return { v: 1, source: p.source, receivedAt: p.receivedAt, buses };
}
