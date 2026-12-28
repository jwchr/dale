import { aheadMeters, closing, COAST_MS, coastMs, lineBearing, openShare, settleLeft, spotAt, type Closing } from './deadReckon';
import { distanceM } from './direction';
import { FLEET_LIMIT_MS, fleetLimitMs, readAnyFleet, type FleetKind, type FleetPacket2, type FleetVehicle2 } from './fleet';
import { bearingBetween } from './mapTilt';
import { roadBetween, type MapRoads, type OnRoad } from './mapRoads';

/** How long an old report's estimate takes to ease back to the reported place. */
const EASE_BACK_MS = 2_000;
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
  /** The road it is on, when Dale has its route's shape; without one it goes straight on. */
  road?: OnRoad;
  /** The most travel to draw, once NJ Transit has sent the same place again: it has likely stopped. */
  most?: number;
  /** What was left between the drawn place and this report's estimate when it arrived, and how it is closed. */
  gap?: Point & Closing;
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
  previous: unknown, newest: unknown, now: number, current?: FleetMotion, drawn: readonly FleetVehicle2[] = [], roads?: MapRoads,
): FleetMotion {
  const tracks = new Map<string, Track>();
  const packet = readAnyFleet(newest);
  if (!packet) return tracks;
  const previousByKey = new Map(readAnyFleet(previous)?.vehicles.map(fix => [fix.key, fix]));
  const drawnByKey = new Map(drawn.map(point => [point.key, point]));
  for (const fix of packet.vehicles) {
    const track = current?.get(fix.key);
    const prior = previousByKey.get(fix.key);
    // A report older than the one shown says nothing new.
    if (track && fix.at < track.fix.at) { tracks.set(fix.key, track); continue; }
    if (track && track.fix.lat === fix.lat && track.fix.lon === fix.lon) {
      // An answer may repeat a position. Keep its original path and deadline; only its freshness is renewed. A newer
      // answer with the same place holds the vehicle where it is drawn: on live buses, driving on missed by more.
      const again = fix.at > track.fix.at && track.velocity && track.most === undefined;
      const left = again && track.gap ? openShare(track.gap, now, coasted(track, now)) : 0;
      // What was still being worked in stays too, until the whole estimate eases back to the reported place.
      const gap = left ? { lat: track.gap!.lat * left, lon: track.gap!.lon * left, startedAt: now, settle: Infinity } : track.gap;
      tracks.set(fix.key, { ...track, fix, ...(again && { most: coastMs(now - track.movedAt), gap }) });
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
    // A report already past its prediction window is drawn where it was reported, never ahead of it.
    const velocity = now - fix.at > COAST_MS ? undefined : { lat: (fix.lat - last.lat) / gap, lon: (fix.lon - last.lon) / gap };
    const road = velocity && fix.kind === 'bus' ? roadBetween(roads, fix.route, last, fix, gap) : undefined;
    // A road that would take more than the top speed is not the way it came.
    const moving: Track = { fix, movedAt: fix.at, velocity, road: road && road.metersPerMs <= MAX_SPEED_M_PER_MS.bus ? road : undefined };
    // The bus is usually drawn a little ahead of or behind this report's own estimate. It works the difference in as it
    // drives, so it never hops back to the reported place and starts again (Jeff, Dec 28, 2026).
    if (from && isFreshFleetFix(from.at, now, from.kind)) {
      const place = expected(moving, now), facing = fleetBearing(moving, now), open = { lat: from.lat - place.lat, lon: from.lon - place.lon };
      moving.gap = { ...open, ...closing(facing === undefined ? 0 : aheadMeters(open, place.lat, facing), distanceM(from, place), distanceM(last, fix) / gap, now, coasted(moving, now)) };
    }
    tracks.set(fix.key, moving);
  }
  return tracks;
}

/** Where the last report says the vehicle should be by now: on at its measured speed, for at most a minute's worth (D114). */
function expected(track: Track, now: number): Point {
  const { fix, velocity, road } = track, travel = travelMs(track, now);
  if (!velocity || travel === 0) return fix;
  if (!road) return { lat: fix.lat + velocity.lat * travel, lon: fix.lon + velocity.lon * travel };
  // GPS puts the bus a little beside the mapped road. That small offset is kept, so it starts exactly where it was reported.
  const start = spotAt(road.line, road.meters), place = spotAt(road.line, road.meters + road.metersPerMs * travel);
  return { lat: fix.lat + place.lat - start.lat, lon: fix.lon + place.lon - start.lon };
}

/** How long the vehicle is given at its measured speed. */
function coasted({ fix, movedAt, most = COAST_MS }: Track, now: number): number {
  // A train's estimate stops a minute after its report (D118); a bus eases off until its two minutes are up (D133).
  return Math.min(most, coastMs(fix.kind === 'train' ? Math.min(now - movedAt, COAST_MS) : now - movedAt));
}
/** How much of the estimate is still shown. */
function shownShare({ movedAt }: Track, now: number): number {
  // A place first reported over two minutes ago is shown where NJ Transit reported it, not at an estimate: it eases
  // back instead of jumping. Counted from the first sighting, so a repeat of the same place with a newer time never
  // brings the estimate back. A train outlives two minutes (D118); so does a parked bus.
  return settleLeft(now - movedAt - FLEET_LIMIT_MS, EASE_BACK_MS);
}
const travelMs = (track: Track, now: number) => coasted(track, now) * shownShare(track, now);

/** Which way a moving vehicle faces: along its road where it is drawn now, or the way it went between its last two reports. */
export function fleetBearing(track: Track | undefined, now: number, reducedMotion = false): number | undefined {
  if (track?.road) return lineBearing(track.road.line, track.road.meters + (reducedMotion ? 0 : track.road.metersPerMs * travelMs(track, now)));
  const { fix, velocity } = track ?? {};
  return fix && velocity && (velocity.lat || velocity.lon) ? bearingBetween(fix, { lat: fix.lat + velocity.lat * 1000, lon: fix.lon + velocity.lon * 1000 }) : undefined;
}

export function fleetMotion(tracks: FleetMotion, now: number, reducedMotion = false): FleetVehicle2[] {
  const vehicles: FleetVehicle2[] = [];
  for (const track of tracks.values()) {
    const { fix, gap } = track;
    if (!isFreshFleetFix(fix.at, now, fix.kind)) continue;
    const place = reducedMotion ? fix : expected(track, now);
    const left = gap && !reducedMotion ? openShare(gap, now, coasted(track, now)) * (gap.startedAt - track.movedAt < FLEET_LIMIT_MS ? shownShare(track, now) : 1) : 0;
    vehicles.push(place === fix && !left ? fix : { ...fix, lat: place.lat + (gap?.lat ?? 0) * left, lon: place.lon + (gap?.lon ?? 0) * left });
  }
  return vehicles;
}
