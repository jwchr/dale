import { aheadMeters, AVERAGE_MS, CLOSE_MS, closing, DRIVE_ENDS_MS, drivenMs, lineBearing, openShare, spotAt, type Closing } from './deadReckon';
import { distanceM } from './direction';
import { FLEET_LIMIT_MS, fleetLimitMs, readAnyFleet, type FleetKind, type FleetPacket2, type FleetVehicle2 } from './fleet';
import { bearingBetween } from './mapTilt';
import { roadBetween, type MapRoads, type OnRoad } from './mapRoads';

/** How long an old train report's estimate takes to ease back to the reported place. */
const EASE_BACK_MS = 2_000;
/** A train's estimate stops a minute after its report (D118). */
const TRAIN_DRIVES_MS = 60_000;
const MAX_FIX_GAP_MS = 180_000;
const MPH = 1609.344 / 3_600_000;
/** Faster than this between two reports is a bad report, not motion. Trains reach 125 mph on the Northeast Corridor. */
const MAX_SPEED_M_PER_MS = { bus: 80 * MPH, lightrail: 80 * MPH, train: 130 * MPH };

type Point = Pick<FleetVehicle2, 'lat' | 'lon'>;
interface Track {
  fix: FleetVehicle2;
  /** When this position was first seen. Answers repeat a position until the bus reports a new one. */
  movedAt: number;
  /** Its places of the last two minutes: when each was first seen, and how far it had driven by then. */
  drove: readonly { at: number; meters: number }[];
  /** Which way it went between its last two places, a meter's worth. */
  step?: Point;
  /** The road it is on, when Dale has its route's shape; without one it goes straight on. */
  road?: Omit<OnRoad, 'metersPerMs'>;
  /** Its average over the last two minutes, and the report its estimate counts from. */
  metersPerMs: number; at: number;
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
  for (const { was, ...fix } of packet.vehicles) {
    let track = current?.get(fix.key);
    // Places from before the map opened, or slept, are taken in one by one, so the vehicle has its speed and road at once.
    for (const [lat, lon, at] of was ?? []) track = advance(track, { ...fix, lat, lon, at }, at, { roads });
    tracks.set(fix.key, advance(track, fix, now, { prior: previousByKey.get(fix.key), from: drawnByKey.get(fix.key), roads }));
  }
  return tracks;
}

/** One vehicle after one more report. `prior` is its place in the answer before, for a vehicle with no track yet; `from` is where it is drawn. */
function advance(track: Track | undefined, fix: FleetVehicle2, now: number, { prior, from, roads }: { prior?: FleetVehicle2; from?: FleetVehicle2; roads?: MapRoads }): Track {
  // A report older than the one shown, or the same one again, says nothing new.
  if (track && fix.at <= track.fix.at) return track;
  // A report already past its driving time is drawn where it was reported, never ahead of it.
  const moves = now - fix.at <= (fix.kind === 'train' ? TRAIN_DRIVES_MS : DRIVE_ENDS_MS);
  if (track && track.fix.lat === fix.lat && track.fix.lon === fix.lon) {
    // The same place with a newer time: it stood there, or its GPS has not sent a new place yet. Its average drops, so it
    // goes on more slowly from where it is drawn, and stands once it has not moved for two minutes.
    if (!moves && !from) return { ...track, fix, step: undefined };
    return track.step ? steer({ ...track, fix, at: fix.kind === 'train' ? track.at : fix.at, metersPerMs: average(track.drove, fix.at) }, now, from) : { ...track, fix };
  }
  // Speed is the distance between two different positions over the time between their first sightings,
  // so a repeated position never makes a bus look faster than it is.
  const last = track ? { lat: track.fix.lat, lon: track.fix.lon, at: track.movedAt } : prior;
  const standing = (at: number): Track => ({ fix, movedAt: at, drove: [{ at, meters: 0 }], metersPerMs: 0, at });
  if (last && last.lat === fix.lat && last.lon === fix.lon) return standing(last.at);
  const gap = last ? fix.at - last.at : 0, straight = last ? distanceM(last, fix) : 0;
  if (!last || gap <= 0 || gap > MAX_FIX_GAP_MS || !(straight / gap <= MAX_SPEED_M_PER_MS[fix.kind])) return standing(fix.at);
  const found = moves && fix.kind === 'bus' ? roadBetween(roads, fix.route, last, fix, gap) : undefined;
  // A road that would take more than the top speed is not the way it came.
  const road = found && found.metersPerMs <= MAX_SPEED_M_PER_MS.bus ? found : undefined;
  const before = track?.drove ?? [{ at: last.at, meters: 0 }], driven = road ? road.metersPerMs * gap : straight;
  const all = [...before, { at: fix.at, meters: before[before.length - 1]!.meters + driven }];
  const drove = all.filter((p, i) => fix.at - p.at <= AVERAGE_MS || i >= all.length - 2);
  return steer({ fix, movedAt: fix.at, drove, at: fix.at, metersPerMs: average(drove, fix.at), road,
    ...(moves && { step: { lat: (fix.lat - last.lat) / straight, lon: (fix.lon - last.lon) / straight } }) }, now, from);
}

/** Average speed up to `at`: from the oldest place still within two minutes, or the one before the newest. None once it has stood that long. */
function average(drove: Track['drove'], at: number): number {
  const newest = drove[drove.length - 1]!, from = drove.find(p => at - p.at <= AVERAGE_MS && p !== newest) ?? (at - newest.at < AVERAGE_MS / 2 ? drove[drove.length - 2] : undefined);
  return from && at > from.at ? (newest.meters - from.meters) / (at - from.at) : 0;
}

/** The bus is usually drawn a little ahead of or behind a new report's own estimate. It works the difference in as it drives, so it
 *  never stops, leaps, or hops back to the reported place (Jeff, Dec 28, 2026). */
function steer(track: Track, now: number, from: FleetVehicle2 | undefined): Track {
  delete track.gap;
  if (!from || !isFreshFleetFix(from.at, now, from.kind)) return track;
  const place = expected(track, now), facing = fleetBearing(track, now), open = { lat: from.lat - place.lat, lon: from.lon - place.lon };
  // A train's estimate ends after a minute, long before its report is dropped, so its gap closes on the clock.
  if (track.fix.kind === 'train') return { ...track, gap: { ...open, standing: true, from: now, length: CLOSE_MS } };
  return { ...track, gap: { ...open, ...closing(facing === undefined ? 0 : aheadMeters(open, place.lat, facing), distanceM(from, place), track.metersPerMs, driven(track, now), now) } };
}

/** Where the last report says the vehicle should be by now: on at its average speed. */
function expected(track: Track, now: number): Point {
  const { fix, step, road } = track, meters = track.metersPerMs * driven(track, now) * shownShare(track, now);
  if (!step || meters === 0) return fix;
  if (!road) return { lat: fix.lat + step.lat * meters, lon: fix.lon + step.lon * meters };
  // GPS puts the bus a little beside the mapped road. That small offset is kept, so it starts exactly where it was reported.
  const start = spotAt(road.line, road.meters), place = spotAt(road.line, road.meters + meters);
  return { lat: fix.lat + place.lat - start.lat, lon: fix.lon + place.lon - start.lon };
}

const driven = ({ fix, at }: Track, now: number) => drivenMs(fix.kind === 'train' ? Math.min(now - at, TRAIN_DRIVES_MS) : now - at);
/** How much of the estimate is still shown. A train outlives two minutes (D118): from then on it is shown where NJ Transit reported
 *  it, not at an estimate, and eases back instead of jumping. Counted from the first sighting, so a repeat never brings the estimate back. */
const shownShare = ({ fix, movedAt }: Track, now: number) => {
  const left = fix.kind === 'train' ? (movedAt + FLEET_LIMIT_MS + EASE_BACK_MS - now) / EASE_BACK_MS : 1;
  return Math.min(1, Math.max(0, left));
};
/** How much of its gap is still drawn. It ends with the estimate; without one (a report that came minutes old) it only closes. */
const gapShare = (track: Track, now: number) => track.gap ? openShare(track.gap, driven(track, now), now) * (track.step ? shownShare(track, now) : 1) : 0;

/** Which way a moving vehicle faces: along its road where it is drawn now, or the way it went between its last two reports. */
export function fleetBearing(track: Track | undefined, now: number, reducedMotion = false): number | undefined {
  if (track?.road) return lineBearing(track.road.line, track.road.meters + (reducedMotion ? 0 : track.metersPerMs * driven(track, now)));
  return track?.step && bearingBetween(track.fix, { lat: track.fix.lat + track.step.lat * 100, lon: track.fix.lon + track.step.lon * 100 });
}

export function fleetMotion(tracks: FleetMotion, now: number, reducedMotion = false): FleetVehicle2[] {
  const vehicles: FleetVehicle2[] = [];
  for (const track of tracks.values()) {
    const { fix, gap } = track;
    if (!isFreshFleetFix(fix.at, now, fix.kind)) continue;
    const place = reducedMotion ? fix : expected(track, now);
    const left = reducedMotion ? 0 : gapShare(track, now);
    vehicles.push(place === fix && !left ? fix : { ...fix, lat: place.lat + (gap?.lat ?? 0) * left, lon: place.lon + (gap?.lon ?? 0) * left });
  }
  return vehicles;
}
