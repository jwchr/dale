import { distanceM } from './direction';
import { FLEET_MAX_AGE_MS, readFleet, type FleetVehicle } from './fleet';

const GLIDE_MS = 2_000;
const MAX_TRAVEL_MS = 60_000;
const MAX_FIX_GAP_MS = 180_000;
const MAX_SPEED_M_PER_MS = 80 * 1609.344 / 3_600_000;

type Point = Pick<FleetVehicle, 'lat' | 'lon'>;
interface Track {
  fix: FleetVehicle;
  velocity?: Point;
  glide?: { from: Point; startedAt: number };
}
export type FleetMotion = ReadonlyMap<string, Track>;

export const isFreshFleetFix = (at: number, now: number) => now - at <= FLEET_MAX_AGE_MS;

/** Prepare only on a new packet. Drawn positions are the last ones actually handed to the map. */
export function startFleetMotion(
  previous: unknown, newest: unknown, now: number, current?: FleetMotion, drawn: readonly FleetVehicle[] = [],
): FleetMotion {
  const tracks = new Map<string, Track>();
  const packet = readFleet(newest);
  if (!packet) return tracks;
  const previousByKey = new Map(readFleet(previous)?.vehicles.map(fix => [fix.key, fix]));
  const drawnByKey = new Map(drawn.map(point => [point.key, point]));
  for (const fix of packet.vehicles) {
    const track = current?.get(fix.key);
    const prior = previousByKey.get(fix.key);
    if (track && track.fix.at === fix.at && track.fix.lat === fix.lat && track.fix.lon === fix.lon) {
      // A poll may repeat a report. Keep its original path and deadline.
      tracks.set(fix.key, { ...track, fix });
      continue;
    }
    const gap = prior ? fix.at - prior.at : 0;
    if (!prior || gap <= 0 || gap > MAX_FIX_GAP_MS || !(distanceM(prior, fix) / gap <= MAX_SPEED_M_PER_MS)) {
      tracks.set(fix.key, { fix });
      continue;
    }
    const from = drawnByKey.get(fix.key);
    tracks.set(fix.key, {
      fix,
      velocity: { lat: (fix.lat - prior.lat) / gap, lon: (fix.lon - prior.lon) / gap },
      glide: from && isFreshFleetFix(from.at, now) ? { from, startedAt: now } : undefined,
    });
  }
  return tracks;
}

export function fleetMotion(tracks: FleetMotion, now: number, reducedMotion = false): FleetVehicle[] {
  const vehicles: FleetVehicle[] = [];
  for (const { fix, velocity, glide } of tracks.values()) {
    if (!isFreshFleetFix(fix.at, now)) continue;
    if (reducedMotion || !velocity) {
      vehicles.push(fix);
      continue;
    }
    const glideEnd = glide ? glide.startedAt + GLIDE_MS : fix.at;
    if (glide && now < glideEnd) {
      const progress = Math.max(0, (now - glide.startedAt) / GLIDE_MS);
      const eased = progress * progress * (3 - 2 * progress);
      vehicles.push({ ...fix, lat: glide.from.lat + (fix.lat - glide.from.lat) * eased,
        lon: glide.from.lon + (fix.lon - glide.from.lon) * eased });
      continue;
    }
    // The glide uses some of the fix's one-minute prediction window. A late poll never starts a new window.
    const travel = Math.max(0, Math.min(now, fix.at + MAX_TRAVEL_MS) - Math.max(fix.at, glideEnd));
    vehicles.push({ ...fix, lat: fix.lat + velocity.lat * travel, lon: fix.lon + velocity.lon * travel });
  }
  return vehicles;
}
