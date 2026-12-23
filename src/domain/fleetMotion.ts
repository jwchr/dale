import { distanceM } from './direction';
import { FLEET_LIMIT_MS, fleetLimitMs, readAnyFleet, type FleetKind, type FleetPacket2, type FleetVehicle2 } from './fleet';

const GLIDE_MS = 2_000;
const MAX_TRAVEL_MS = 60_000;
const MAX_FIX_GAP_MS = 180_000;
const MPH = 1609.344 / 3_600_000;
/** Faster than this between two reports is a bad report, not motion. Trains reach 125 mph on the Northeast Corridor. */
const MAX_SPEED_M_PER_MS = { bus: 80 * MPH, lightrail: 80 * MPH, train: 130 * MPH };

type Point = Pick<FleetVehicle2, 'lat' | 'lon'>;
interface Track {
  fix: FleetVehicle2;
  /** When this position was first seen. Answers repeat a position until the bus reports a new one. */
  movedAt: number;
  velocity?: Point;
  glide?: { from: Point; startedAt: number };
}
export type FleetMotion = ReadonlyMap<string, Track>;

/** A bus or light rail car may be 2 minutes old (D115), a train 5 (D118). An answer as a whole is held to the 2-minute rule. */
export const isFreshFleetFix = (at: number, now: number, kind: FleetKind = 'bus') => now - at <= fleetLimitMs(kind);

/**
 * What of a kept answer may still be shown. The whole answer goes once its newest source is over two minutes old;
 * a kind goes once its own source is, even while another kind's is current (a train's report may be older, D118,
 * its answer may not). `expires` is the next moment any of that changes.
 */
export function fleetFreshness(packet: FleetPacket2, now: number): { stale: FleetKind[]; expires: number } | undefined {
  const kinds = Object.entries(packet.sources) as [FleetKind, { sourceAt: number }][];
  const newest = Math.max(-Infinity, ...kinds.map(([, source]) => source.sourceAt));
  if (!isFreshFleetFix(newest, now)) return;
  const stale = kinds.filter(([, source]) => !isFreshFleetFix(source.sourceAt, now)).map(([kind]) => kind);
  let expires = newest + FLEET_LIMIT_MS + 1;
  for (const [kind, source] of kinds) if (!stale.includes(kind)) expires = Math.min(expires, source.sourceAt + FLEET_LIMIT_MS + 1);
  for (const { kind, at } of packet.vehicles) {
    if (!stale.includes(kind) && isFreshFleetFix(at, now, kind)) expires = Math.min(expires, at + fleetLimitMs(kind) + 1);
  }
  return { stale, expires };
}

/** Prepare only on a new packet. Drawn positions are the last ones actually handed to the map. */
export function startFleetMotion(
  previous: unknown, newest: unknown, now: number, current?: FleetMotion, drawn: readonly FleetVehicle2[] = [],
): FleetMotion {
  const tracks = new Map<string, Track>();
  const packet = readAnyFleet(newest);
  if (!packet) return tracks;
  const previousByKey = new Map(readAnyFleet(previous)?.vehicles.map(fix => [fix.key, fix]));
  const drawnByKey = new Map(drawn.map(point => [point.key, point]));
  for (const fix of packet.vehicles) {
    const track = current?.get(fix.key);
    const prior = previousByKey.get(fix.key);
    if (track && track.fix.lat === fix.lat && track.fix.lon === fix.lon) {
      // An answer may repeat a position. Keep its original path and deadline; only its freshness is renewed.
      tracks.set(fix.key, { ...track, fix });
      continue;
    }
    // Speed is the distance between two different positions over the time between their first sightings,
    // so a repeated position never makes a bus look faster than it is.
    const last = track ? { lat: track.fix.lat, lon: track.fix.lon, at: track.movedAt } : prior;
    if (last && last.lat === fix.lat && last.lon === fix.lon) {
      tracks.set(fix.key, { fix, movedAt: last.at });
      continue;
    }
    const gap = last ? fix.at - last.at : 0;
    if (!last || gap <= 0 || gap > MAX_FIX_GAP_MS || !(distanceM(last, fix) / gap <= MAX_SPEED_M_PER_MS[fix.kind])) {
      tracks.set(fix.key, { fix, movedAt: fix.at });
      continue;
    }
    const from = drawnByKey.get(fix.key);
    tracks.set(fix.key, {
      fix, movedAt: fix.at,
      // A report already past its prediction window is drawn where it was reported, never ahead of it.
      velocity: now - fix.at > MAX_TRAVEL_MS ? undefined : { lat: (fix.lat - last.lat) / gap, lon: (fix.lon - last.lon) / gap },
      glide: from && isFreshFleetFix(from.at, now, from.kind) ? { from, startedAt: now } : undefined,
    });
  }
  return tracks;
}

export function fleetMotion(tracks: FleetMotion, now: number, reducedMotion = false): FleetVehicle2[] {
  const vehicles: FleetVehicle2[] = [];
  for (const { fix, movedAt, velocity, glide } of tracks.values()) {
    if (!isFreshFleetFix(fix.at, now, fix.kind)) continue;
    if (reducedMotion || (!velocity && !glide)) {
      vehicles.push(fix);
      continue;
    }
    const glideEnd = glide ? glide.startedAt + GLIDE_MS : movedAt;
    if (glide && now < glideEnd) {
      const progress = Math.max(0, (now - glide.startedAt) / GLIDE_MS);
      const eased = progress * progress * (3 - 2 * progress);
      vehicles.push({ ...fix, lat: glide.from.lat + (fix.lat - glide.from.lat) * eased,
        lon: glide.from.lon + (fix.lon - glide.from.lon) * eased });
      continue;
    }
    if (!velocity) {
      vehicles.push(fix);
      continue;
    }
    // The glide uses some of the position's one-minute prediction window. A repeated position never starts a new window.
    const travel = Math.max(0, Math.min(now, movedAt + MAX_TRAVEL_MS) - Math.max(movedAt, glideEnd));
    // A place first reported over two minutes ago is shown where NJ Transit reported it, not at an estimate: it eases
    // back over the glide time instead of jumping. Counted from the first sighting, so a repeat of the same place
    // with a newer time never brings the estimate back. A train outlives two minutes (D118); so does a parked bus.
    const settle = Math.min(1, Math.max(0, (now - movedAt - FLEET_LIMIT_MS) / GLIDE_MS));
    const keep = travel * (1 - settle * settle * (3 - 2 * settle));
    vehicles.push(keep === 0 ? fix : { ...fix, lat: fix.lat + velocity.lat * keep, lon: fix.lon + velocity.lon * keep });
  }
  return vehicles;
}
