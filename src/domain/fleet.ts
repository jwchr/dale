import { readLoad, type Load } from './crowding';
import { railLineByCode } from './railLines';

export const FLEET_PATH = '/v1/fleet';
export const FLEET2_PATH = '/v2/fleet';
/** The same packet as /v2/fleet, with trains up to 5 minutes old (D118). A separate path, so an app copy from before D118 never gets a train it would reject. */
export const FLEET3_PATH = '/v3/fleet';
/** The /v3/fleet packet with each vehicle's earlier places too, for a map that has just opened: its buses drive from the first
 *  second instead of standing until their next report (Jeff, Dec 29, 2026). Asked once, so the 15-second answers stay small. */
export const FLEET_START_PATH = '/v3/fleet/start';
/** The most earlier places one vehicle carries: a bus reports about every 30 seconds and none is older than two minutes. */
export const FLEET_WAS_MAX = 5;
export const FLEET_MAX = 3_000;
/** The feed these positions come from (BUSDV2 getVehicleLocations), not the GTFS-RT trip feed. */
export const FLEET_SOURCE = 'NJ Transit BUSDV2';
export const FLEET_TRAIN_SOURCE = 'NJ Transit rail GTFS-RT';
/** No position older than this may reach a rider (D115). */
export const FLEET_LIMIT_MS = 120_000;
/** How long a browser or shared cache may keep one answer. */
export const FLEET_CACHE_S = 10;
/** Age limit when the answer is built: a cached copy served at its last second is still inside the limit. */
export const FLEET_MAX_AGE_MS = FLEET_LIMIT_MS - FLEET_CACHE_S * 1000;
/** A commuter train's position may be this old (D118): NJ Transit's rail feed reports many trains minutes late. */
export const FLEET_TRAIN_LIMIT_MS = 300_000;
export const fleetLimitMs = (kind: FleetKind) => kind === 'train' ? FLEET_TRAIN_LIMIT_MS : FLEET_LIMIT_MS;
/** Age limit for one kind when the answer is built. */
export const fleetMaxAgeMs = (kind: FleetKind) => fleetLimitMs(kind) - FLEET_CACHE_S * 1000;

/** An earlier place: latitude, longitude, and when the vehicle was first reported there. */
export type FleetPlace = readonly [lat: number, lon: number, at: number];

export interface FleetVehicle {
  key: string;
  kind: 'bus' | 'lightrail';
  route: string;
  lat: number;
  lon: number;
  /** Time of the answer that carried this position, in epoch milliseconds. */
  at: number;
  /** How full NJ Transit says it is, from the same report as the place. */
  load?: Load;
  /** Its places before this one, oldest first, held to the same age limit. Only from /v3/fleet/start. */
  was?: readonly FleetPlace[];
}

export interface FleetPacket {
  v: 1;
  source: string;
  receivedAt: number;
  sourceAt: number;
  vehicles: FleetVehicle[];
  omitted?: number;
}

export type FleetKind = FleetVehicle['kind'] | 'train';
export type FleetVehicle2 = Omit<FleetVehicle, 'kind' | 'at'> & {
  kind: FleetKind;
  /** Receipt time for bus and light rail, train's own report time for commuter rail. */
  at: number;
};
export interface FleetPacket2 {
  v: 2;
  receivedAt: number;
  sources: Partial<Record<FleetKind, { source: string; sourceAt: number }>>;
  vehicles: FleetVehicle2[];
  omitted?: number;
}

const text = (v: unknown, max: number): v is string => typeof v === 'string' && !!v && v.length <= max && v === v.trim();
export const isFleetRoute = (v: unknown): v is string => text(v, 12);
const inRange = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && v >= min && v <= max;
const omission = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? { omitted: v } : {};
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
    const { key, kind, route, lat, lon, at } = raw as Record<string, unknown>, load = readLoad((raw as Record<string, unknown>).load);
    if (!text(key, 120) || keys.has(key) || (kind !== 'bus' && kind !== 'lightrail') || !isFleetRoute(route)
      || !inRange(lat, -90, 90) || !inRange(lon, -180, 180) || !instant(at)
      || at > p.sourceAt || p.receivedAt - at > FLEET_MAX_AGE_MS) return;
    keys.add(key);
    vehicles.push({ key, kind, route, lat, lon, at, ...(load && { load }) });
  }
  return { v: 1, source: p.source, receivedAt: p.receivedAt, sourceAt: p.sourceAt, vehicles, ...omission(p.omitted) };
}

const isFleetKind = (kind: unknown): kind is FleetKind => kind === 'bus' || kind === 'lightrail' || kind === 'train';

/** Earlier places only help the map start moving, so an unreadable list is left out and never costs the vehicle. */
export function readWas(value: unknown, before: number, oldest: number): { was?: readonly FleetPlace[] } {
  if (!Array.isArray(value) || !value.length || value.length > FLEET_WAS_MAX) return {};
  const was: FleetPlace[] = [];
  for (const raw of value) {
    if (!Array.isArray(raw)) return {};
    const [lat, lon, at] = raw as unknown[];
    if (!inRange(lat, -90, 90) || !inRange(lon, -180, 180) || !instant(at) || at < oldest || at >= before
      || at <= (was[was.length - 1]?.[2] ?? -1)) return {};
    was.push([lat, lon, at]);
  }
  return { was };
}

/** Validate the whole packet before using it, and keep only the public fields. */
export function readFleet2(value: unknown): FleetPacket2 | undefined {
  if (!value || typeof value !== 'object') return;
  const p = value as Record<string, unknown>;
  if (p.v !== 2 || !instant(p.receivedAt) || !p.sources || typeof p.sources !== 'object' || Array.isArray(p.sources)
    || !Array.isArray(p.vehicles) || p.vehicles.length > FLEET_MAX) return;
  const sources: FleetPacket2['sources'] = {};
  for (const [kind, raw] of Object.entries(p.sources)) {
    if (!isFleetKind(kind) || !raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const { source, sourceAt } = raw as Record<string, unknown>;
    if (!text(source, 120) || !instant(sourceAt) || sourceAt > p.receivedAt) return;
    sources[kind] = { source, sourceAt };
  }
  const vehicles: FleetVehicle2[] = [], keys = new Set<string>();
  for (const raw of p.vehicles) {
    if (!raw || typeof raw !== 'object') return;
    const { key, kind, route, lat, lon, at } = raw as Record<string, unknown>, load = readLoad((raw as Record<string, unknown>).load);
    if (!text(key, 120) || keys.has(key) || !isFleetKind(kind) || !isFleetRoute(route)
      || (kind === 'train' && !railLineByCode(route)) || !inRange(lat, -90, 90) || !inRange(lon, -180, 180) || !instant(at)) return;
    const source = sources[kind];
    // Only a train's own report may be older than two minutes (D118); the answer it came in may not.
    if (!source || p.receivedAt - source.sourceAt > FLEET_MAX_AGE_MS || at > source.sourceAt || p.receivedAt - at > fleetMaxAgeMs(kind)) return;
    keys.add(key);
    vehicles.push({ key, kind, route, lat, lon, at, ...(load && { load }),
      ...readWas((raw as Record<string, unknown>).was, at, p.receivedAt - fleetMaxAgeMs(kind)) });
  }
  return { v: 2, receivedAt: p.receivedAt, sources, vehicles, ...omission(p.omitted) };
}

/** The original bus and light rail positions came from the same answer. */
export function fleetFromV1({ receivedAt, source, sourceAt, vehicles, omitted }: FleetPacket): FleetPacket2 {
  const shared = { source, sourceAt };
  return { v: 2, receivedAt, sources: { bus: shared, lightrail: shared }, vehicles, ...omission(omitted) };
}

export function readAnyFleet(value: unknown): FleetPacket2 | undefined {
  const packet = readFleet2(value);
  if (packet) return packet;
  const legacy = readFleet(value);
  if (legacy) return fleetFromV1(legacy);
}
