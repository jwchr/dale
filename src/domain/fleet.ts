export const FLEET_PATH = '/v1/fleet';
export const FLEET_MAX = 3_000;
/** The feed these positions come from (BUSDV2 getVehicleLocations), not the GTFS-RT trip feed. */
export const FLEET_SOURCE = 'NJ Transit BUSDV2';
/** No position older than this may reach a rider (D115). */
export const FLEET_LIMIT_MS = 120_000;
/** How long a browser or shared cache may keep one answer. */
export const FLEET_CACHE_S = 10;
/** Age limit when the answer is built: a cached copy served at its last second is still inside the limit. */
export const FLEET_MAX_AGE_MS = FLEET_LIMIT_MS - FLEET_CACHE_S * 1000;

export interface FleetVehicle {
  key: string;
  kind: 'bus' | 'lightrail';
  route: string;
  lat: number;
  lon: number;
  /** Time of the answer that carried this position, in epoch milliseconds. */
  at: number;
}

export interface FleetPacket {
  v: 1;
  source: string;
  receivedAt: number;
  sourceAt: number;
  vehicles: FleetVehicle[];
}

const text = (v: unknown, max: number): v is string => typeof v === 'string' && !!v && v.length <= max && v === v.trim();
export const isFleetRoute = (v: unknown): v is string => text(v, 12);
const inRange = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && v >= min && v <= max;
const instant = (v: unknown): v is number => inRange(v, 0, 8.64e15) && Number.isSafeInteger(v);

/** A malformed answer is unusable in full. Only the public fields are returned. */
export function readFleet(value: unknown): FleetPacket | undefined {
  if (!value || typeof value !== 'object') return;
  const p = value as Record<string, unknown>;
  if (p.v !== 1 || !text(p.source, 120) || !instant(p.receivedAt) || !instant(p.sourceAt) || p.sourceAt > p.receivedAt
    || !Array.isArray(p.vehicles) || p.vehicles.length > FLEET_MAX
    || (p.receivedAt - p.sourceAt > FLEET_MAX_AGE_MS && p.vehicles.length > 0)) return;
  const vehicles: FleetVehicle[] = [], keys = new Set<string>();
  for (const raw of p.vehicles) {
    if (!raw || typeof raw !== 'object') return;
    const { key, kind, route, lat, lon, at } = raw as Record<string, unknown>;
    if (!text(key, 120) || keys.has(key) || (kind !== 'bus' && kind !== 'lightrail') || !isFleetRoute(route)
      || !inRange(lat, -90, 90) || !inRange(lon, -180, 180) || !instant(at)
      || at > p.sourceAt || p.receivedAt - at > FLEET_MAX_AGE_MS) return;
    keys.add(key);
    vehicles.push({ key, kind, route, lat, lon, at });
  }
  return { v: 1, source: p.source, receivedAt: p.receivedAt, sourceAt: p.sourceAt, vehicles };
}
