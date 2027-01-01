import { average, joinWay, wayBearing, wayOn, waySpeed, waySpot, type Way } from './busWay';
import { AVERAGE_MS, drivenMs, openShare, PLACE_AGE_MS, type Closing } from './deadReckon';
import { distanceM } from './direction';
import { FLEET_LIMIT_MS, fleetLimitMs, readAnyFleet, type FleetKind, type FleetPacket2, type FleetVehicle2 } from './fleet';
import { bearingBetween } from './mapTilt';
import type { MapRoads } from './mapRoads';

/** How long an old train report's estimate takes to ease back to the reported place. */
const EASE_BACK_MS = 2_000;
/** A train's estimate stops a minute after its report (D118). */
const TRAIN_DRIVES_MS = 60_000;
/** A gap in a train's estimate is closed over this long. */
const CLOSE_MS = 45_000;
const MAX_FIX_GAP_MS = 180_000;
/** Faster than this between two reports is a bad report, not motion. Trains reach 125 mph on the Northeast Corridor. */
const MAX_TRAIN_M_PER_MS = 130 * 1609.344 / 3_600_000;

type Point = Pick<FleetVehicle2, 'lat' | 'lon'>;
/** A bus or light rail car: the way it drives. */
interface OnWay { fix: FleetVehicle2; way: Way; /** Its average speed, once it has moved. */ metersPerMs?: number }
/** A train, which reports up to minutes late and is mostly drawn where it was reported (D118). */
interface OnRail {
  fix: FleetVehicle2; way?: undefined;
  /** When this position was first seen. Answers repeat a position until the train reports a new one. */
  movedAt: number;
  /** Its places of the last two minutes: when each was first seen, and how far it had driven by then. */
  drove: readonly { at: number; meters: number }[];
  /** Which way it went between its last two places, a meter's worth. */
  step?: Point;
  /** Its average over the last two minutes, once it has moved, and the report its estimate counts from. */
  metersPerMs?: number; at: number;
  /** What was left between the drawn place and this report's estimate when it arrived, and how it is closed. */
  gap?: Point & Closing;
}
type Track = OnWay | OnRail;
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
  if (fix.kind === 'train') return alongRail(track?.way ? undefined : track, fix, now, prior, from);
  const before = track?.way ?? (prior && prior.at < fix.at ? wayOn(undefined, prior, prior.at, prior.route) : undefined);
  // Light rail comes from another of NJ Transit's feeds, whose times were not measured, so it is taken at its word.
  const next = { ...wayOn(before, fix, fix.at, fix.route, roads), placeAge: fix.kind === 'bus' ? PLACE_AGE_MS : 0 }, way = from && isFreshFleetFix(from.at, now, from.kind) ? joinWay(next, from, now, track?.way && waySpeed(track.way, now)) : { ...next, ahead: undefined, aside: undefined };
  return { fix, way, ...(way.line && { metersPerMs: way.metersPerMs }) };
}

function alongRail(track: OnRail | undefined, fix: FleetVehicle2, now: number, prior?: FleetVehicle2, from?: FleetVehicle2): OnRail {
  // A report already past its driving time is drawn where it was reported, never ahead of it.
  const moves = now - fix.at <= TRAIN_DRIVES_MS;
  if (track && track.fix.lat === fix.lat && track.fix.lon === fix.lon) {
    // The same place with a newer time: it stood there, or its GPS has not sent a new place yet. Its average drops, so it
    // goes on more slowly from where it is drawn, and stands once it has not moved for two minutes.
    if (!moves && !from) return { ...track, fix, step: undefined, metersPerMs: undefined };
    return track.step ? steer({ ...track, fix, metersPerMs: average(track.drove, fix.at) }, now, from) : { ...track, fix };
  }
  // Speed is the distance between two different positions over the time between their first sightings,
  // so a repeated position never makes a train look faster than it is.
  const last = track ? { lat: track.fix.lat, lon: track.fix.lon, at: track.movedAt } : prior;
  const standing = (at: number): OnRail => ({ fix, movedAt: at, drove: [{ at, meters: 0 }], at });
  if (last && last.lat === fix.lat && last.lon === fix.lon) return standing(last.at);
  const gap = last ? fix.at - last.at : 0, straight = last ? distanceM(last, fix) : 0;
  if (!last || gap <= 0 || gap > MAX_FIX_GAP_MS || !(straight / gap <= MAX_TRAIN_M_PER_MS)) return standing(fix.at);
  const before = track?.drove ?? [{ at: last.at, meters: 0 }], all = [...before, { at: fix.at, meters: before[before.length - 1]!.meters + straight }];
  const drove = all.filter((p, i) => fix.at - p.at <= AVERAGE_MS || i >= all.length - 2);
  return steer({ fix, movedAt: fix.at, drove, at: fix.at,
    ...(moves && { metersPerMs: average(drove, fix.at), step: { lat: (fix.lat - last.lat) / straight, lon: (fix.lon - last.lon) / straight } }) }, now, from);
}

/** A train is usually drawn a little ahead of or behind a new report's own estimate. Its estimate ends after a minute, long before its
 *  report is dropped, so the gap closes on the clock. */
function steer(track: OnRail, now: number, from: FleetVehicle2 | undefined): OnRail {
  delete track.gap;
  if (!from || !isFreshFleetFix(from.at, now, from.kind)) return track;
  const place = expected(track, now);
  return { ...track, gap: { lat: from.lat - place.lat, lon: from.lon - place.lon, standing: true, from: now, length: CLOSE_MS } };
}

/** Where the last report says the train should be by now: on at its average speed. */
function expected(track: OnRail, now: number): Point {
  const { fix, step } = track, meters = (track.metersPerMs ?? 0) * driven(track, now) * shownShare(track, now);
  return !step || meters === 0 ? fix : { lat: fix.lat + step.lat * meters, lon: fix.lon + step.lon * meters };
}

const driven = ({ at }: OnRail, now: number) => drivenMs(Math.min(now - at, TRAIN_DRIVES_MS));
/** How much of the estimate is still shown. A train outlives two minutes (D118): from then on it is shown where NJ Transit reported
 *  it, not at an estimate, and eases back instead of jumping. Counted from the first sighting, so a repeat never brings the estimate back. */
const shownShare = ({ movedAt }: OnRail, now: number) => Math.min(1, Math.max(0, (movedAt + FLEET_LIMIT_MS + EASE_BACK_MS - now) / EASE_BACK_MS));
/** How much of its gap is still drawn. It ends with the estimate; without one (a report that came minutes old) it only closes. */
const gapShare = (track: OnRail, now: number) => track.gap ? openShare(track.gap, driven(track, now), now) * (track.step ? shownShare(track, now) : 1) : 0;

/** Which way a moving vehicle faces: along its way where it is drawn now, or the way a train went between its last two reports. */
export function fleetBearing(track: Track | undefined, now: number, reducedMotion = false): number | undefined {
  if (track?.way) return wayBearing(track.way, reducedMotion ? track.way.at : now);
  return track?.step && bearingBetween(track.fix, { lat: track.fix.lat + track.step.lat * 100, lon: track.fix.lon + track.step.lon * 100 });
}

export function fleetMotion(tracks: FleetMotion, now: number, reducedMotion = false): FleetVehicle2[] {
  const vehicles: FleetVehicle2[] = [];
  for (const track of tracks.values()) {
    const { fix } = track;
    if (!isFreshFleetFix(fix.at, now, fix.kind)) continue;
    if (reducedMotion) { vehicles.push(fix); continue; }
    if (track.way) { const { lat, lon } = waySpot(track.way, now); vehicles.push(track.way.line ? { ...fix, lat, lon } : fix); continue; }
    const place = expected(track, now), { gap } = track, left = gapShare(track, now);
    vehicles.push(place === fix && !left ? fix : { ...fix, lat: place.lat + (gap?.lat ?? 0) * left, lon: place.lon + (gap?.lon ?? 0) * left });
  }
  return vehicles;
}
