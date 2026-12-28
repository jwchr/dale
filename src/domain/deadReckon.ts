/** Where a bus is drawn between two NJ Transit reports (Jeff, Dec 28, 2026: it "appears smooth"). Pure and deterministic.
 *  The bus keeps going at its last measured speed, and a new report is worked in gradually, so it never hops backward
 *  to the reported spot and starts again. Every place between reports is Dale's estimate, never shown as a GPS report. */
import { MAX_GAP_MS, MIN_GAP_MS, BACKWARD_NOISE_M, type RoadSample } from './busCheck';
import { bearingBetween } from './mapTilt';
import { MAX_SPEED_MPS } from './rideGuide';

export interface Spot { lat: number; lon: number }

/**
 * How much of its measured speed the bus is given after `ageMs` without a new report. It eases off, because the longer the
 * silence, the likelier a stop or a light: checked on 16,195 live NJ Transit moves on Dec 28, 2026, 30 seconds ahead, this
 * missed by less than constant speed (189 against 204 meters on average) and ran past the bus less often. It never exceeds one minute's worth (D114).
 */
export const COAST_MS = 60_000;
export const coastMs = (ageMs: number) => ageMs > 0 ? COAST_MS * (1 - Math.exp(-ageMs / COAST_MS)) : 0;

export const SETTLE_MIN_MS = 2_000;
export const SETTLE_MAX_MS = 20_000;
/** How long to work in a new report that lies `meters` from where the bus is drawn. */
export function settleMs(meters: number, metersPerMs: number): number {
  const pace = Math.max(metersPerMs * 0.6, 0.008);
  return Math.min(SETTLE_MAX_MS, Math.max(SETTLE_MIN_MS, 1.5 * Math.abs(meters) / pace));
}
/** The share of the gap still left, from 1 down to 0, with no jerk at either end. */
export function settleLeft(elapsedMs: number, totalMs: number): number {
  const k = totalMs > 0 ? Math.min(1, Math.max(0, elapsedMs / totalMs)) : 1;
  return 1 - k * k * (3 - 2 * k);
}

/**
 * How a gap between the drawn place and a new report's own estimate is closed. A bus drawn behind catches up over `settle`.
 * A moving bus drawn ahead slows to a crawl over its next stretch of driving, `from` to `until` in ms at its speed, so it
 * never backs up (Jeff, Dec 28, 2026). Only when it has stopped, or would not drive far enough to finish (`reach`), does it slide back.
 */
export interface Closing { startedAt: number; settle: number; from?: number; until?: number }
const CRAWL = 0.75;
/** The most driving a bus is given before its report is two minutes old and its estimate ends. */
const REACH_MS = coastMs(120_000);
export function closing(aheadM: number, gapM: number, metersPerMs: number, now: number, travel: number, reach = REACH_MS): Closing {
  const crawl = aheadM > 0 && metersPerMs > 0 ? Math.abs(gapM) / (CRAWL * metersPerMs) : Infinity;
  return travel + crawl <= reach ? { startedAt: now, settle: 0, from: travel, until: travel + crawl } : { startedAt: now, settle: settleMs(gapM, metersPerMs) };
}
/** The share of the gap still open, from 1 down to 0, after `travel` ms at the bus's speed. */
export const openShare = ({ startedAt, settle, from, until }: Closing, now: number, travel: number) =>
  from === undefined || until === undefined ? settleLeft(now - startedAt, settle) : 1 - Math.min(1, Math.max(0, (travel - from) / (until - from)));
/** How far of a gap across the map lies ahead, the way the bus faces. */
export const aheadMeters = (gap: Spot, lat: number, bearing: number) => {
  const turn = bearing * Math.PI / 180;
  return gap.lat * PER_DEGREE * Math.cos(turn) + gap.lon * PER_DEGREE * Math.cos(lat * Math.PI / 180) * Math.sin(turn);
};

/** One road or straight line, as [lat, lon, meters along it]. */
export type Line = readonly (readonly [number, number, number])[];
/** What the last report says about the bus: how far along its line it was, how fast it was going, and when. */
export interface Heading { line: Line; meters: number; metersPerMs: number; at: number }

export function spotAt(line: Line, meters: number): Spot {
  const first = line[0]!, last = line[line.length - 1]!, m = Math.min(last[2], Math.max(first[2], meters));
  let lo = 0, hi = line.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (line[mid]![2] <= m) lo = mid; else hi = mid; }
  const a = line[lo]!, b = line[hi]!, span = b[2] - a[2], f = span > 0 ? (m - a[2]) / span : 0;
  return { lat: a[0] + f * (b[0] - a[0]), lon: a[1] + f * (b[1] - a[1]) };
}
/** Which way the line runs around a point, looked at over a bus length or two so a kink in the map data does not spin it. */
export function lineBearing(line: Line, meters: number): number {
  const end = line[line.length - 1]![2], at = Math.min(end, Math.max(line[0]![2], meters));
  return bearingBetween(spotAt(line, at - 15), spotAt(line, at + 15));
}

export interface Drive extends Closing { to: Heading; /** Gap left to close: along the same road, or across the map. */ gapM?: number; gap?: Spot }
const PER_DEGREE = 111_320;
const metersBetween = (a: Spot, b: Spot) => Math.hypot((b.lat - a.lat) * PER_DEGREE, (b.lon - a.lon) * PER_DEGREE * Math.cos(a.lat * Math.PI / 180));
const expected = (h: Heading, now: number) => h.meters + h.metersPerMs * coastMs(now - h.at);
/** A bigger gap than this is not a drive anyone saw: the bus is drawn at its new place at once. */
export const JUMP_M = 1_500;

/** Start using a new report, from wherever the bus is drawn right now. */
export function startDrive(to: Heading, now: number, drawn?: { spot: Spot; drive?: Drive }): Drive {
  const plain = { to, startedAt: now, settle: 0 }, travel = coastMs(now - to.at);
  if (!drawn) return plain;
  const target = expected(to, now), place = spotAt(to.line, target);
  if (metersBetween(drawn.spot, place) > JUMP_M) return plain;
  const ahead = (gap: Spot) => aheadMeters(gap, place.lat, lineBearing(to.line, target));
  if (drawn.drive?.to.line === to.line) {
    // Past the end of the road it is drawn at the end.
    const { gap } = drawn.drive, meters = Math.min(to.line[to.line.length - 1]![2], driveMeters(drawn.drive, now)), gapM = meters - target, left = driveShare(drawn.drive, now);
    // What is still open of a gap across the map comes along, so the bus goes on from exactly where it is drawn.
    const still = gap && left ? { lat: gap.lat * left, lon: gap.lon * left } : undefined;
    const across = still ? metersBetween(place, { lat: place.lat + still.lat, lon: place.lon + still.lon }) : 0;
    return { to, gapM, gap: still, ...closing(gapM + (still ? ahead(still) : 0), Math.abs(gapM) + across, to.metersPerMs, now, travel) };
  }
  const gap = { lat: drawn.spot.lat - place.lat, lon: drawn.spot.lon - place.lon };
  return { to, gap, ...closing(ahead(gap), metersBetween(drawn.spot, place), to.metersPerMs, now, travel) };
}
const driveShare = (d: Drive, now: number) => openShare(d, now, coastMs(now - d.to.at));
const driveMeters = (d: Drive, now: number) => expected(d.to, now) + (d.gapM ?? 0) * driveShare(d, now);

export function driveSpot(d: Drive, now: number): Spot & { bearing: number } {
  const meters = driveMeters(d, now), spot = spotAt(d.to.line, meters), left = d.gap ? driveShare(d, now) : 0;
  return { lat: spot.lat + (d.gap?.lat ?? 0) * left, lon: spot.lon + (d.gap?.lon ?? 0) * left, bearing: lineBearing(d.to.line, meters) };
}

/** The newest report far enough before `at` to measure a speed from. */
const before = <T extends { observedAt: number }>(list: readonly T[], at: number) => list.filter(r => at - r.observedAt >= MIN_GAP_MS).at(-1);
/** Speed at the newest report in meters a millisecond, from it and the newest one before it that is far enough back to measure. */
function pace(samples: readonly RoadSample[]): number | undefined {
  const to = samples[samples.length - 1];
  const from = to && before(samples, to.observedAt);
  if (!from || to.observedAt - from.observedAt > MAX_GAP_MS || from.meters - to.meters < -BACKWARD_NOISE_M) return;
  const speed = Math.max(0, from.meters - to.meters) / (to.observedAt - from.observedAt);
  return speed * 1000 > MAX_SPEED_MPS ? undefined : speed;
}
/** A stop ahead with the time NJ Transit predicts the bus there. */
export interface StopTime { meters: number; at: number }
const AHEAD_M = 400, AHEAD_MS = 30_000;
/** The speed that brings the bus to a stop a few blocks on just when NJ Transit predicts it there. */
function predictedPace(meters: number, at: number, stops: readonly StopTime[]): number {
  const stop = stops.find(s => s.meters - meters >= AHEAD_M && s.at - at >= AHEAD_MS), speed = stop ? (stop.meters - meters) / (stop.at - at) : 0;
  return speed * 1000 > MAX_SPEED_MPS ? 0 : speed;
}
/** The bus on its own road. `samples` are road meters left to `endMeters`, the trip's last stop. Its first report alone gives no
 *  speed; until the second it moves at the pace of NJ Transit's own predictions for the `stops` ahead, or stands still without one. */
export function roadHeading(line: Line, endMeters: number, samples: readonly RoadSample[], stops: readonly StopTime[] = []): Heading | undefined {
  const to = samples[samples.length - 1];
  if (!to || line.length < 2) return;
  const meters = endMeters - to.meters;
  return { line, meters, metersPerMs: pace(samples) ?? (samples.length === 1 ? predictedPace(meters, to.observedAt, stops) : 0), at: to.observedAt };
}
/** Without a road to follow: straight on, the way it went between its last two reports. */
export function straightHeading(reports: readonly (Spot & { observedAt: number })[]): Heading | undefined {
  const to = reports[reports.length - 1], from = to && before(reports, to.observedAt);
  if (!from) return;
  const gap = to.observedAt - from.observedAt, meters = metersBetween(from, to), speed = meters / gap;
  if (gap > MAX_GAP_MS || speed * 1000 > MAX_SPEED_MPS || meters < 5) return;
  const on = COAST_MS / gap;
  return { line: [[to.lat, to.lon, 0], [to.lat + (to.lat - from.lat) * on, to.lon + (to.lon - from.lon) * on, speed * COAST_MS]], meters: 0, metersPerMs: speed, at: to.observedAt };
}
