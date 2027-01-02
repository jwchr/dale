/** Where a bus is drawn between two NJ Transit reports. Pure and deterministic.
 *  Jeff, Dec 28, 2026: "It just stops, I guess, at the last GPS. And then when it gets a new reading, then it races to the next
 *  spot. That's not the idea. It should remain in constant motion." So a bus drives on at its average over the last two minutes,
 *  lights and stops included, and a new report only makes it a little faster or slower, never a stop, a leap or a step back.
 *  Every place between reports is Dale's estimate, never shown as a GPS report. */
import { MAX_GAP_MS, MIN_GAP_MS, BACKWARD_NOISE_M, PLACE_AGE_MS, type RoadSample } from './busCheck';
import { bearingBetween } from './mapTilt';
import { MAX_SPEED_MPS } from './rideGuide';

export interface Spot { lat: number; lon: number }

/** The average is taken over this long. On 126 live buses on Dec 28, 2026 it put them closer to their next reports than the speed
 *  between the last two reports did (122 against 133 meters off after 30 seconds, 215 against 252 after 60), and it changes far less. */
export const AVERAGE_MS = 120_000;
/** A report reaches the phone up to 45 seconds old and the next one 30 seconds later, so the bus drives on at full pace this long. */
export const FULL_PACE_MS = 75_000;
/** From then on it rolls to a stop by the time its report is two minutes old and it is called "not reporting" (D114). */
export const DRIVE_ENDS_MS = 120_000;
/** How long the bus has driven since its report, in milliseconds at its own pace. */
export function drivenMs(ageMs: number): number {
  if (!(ageMs > 0)) return 0;
  const over = Math.min(ageMs, DRIVE_ENDS_MS) - FULL_PACE_MS;
  return over <= 0 ? ageMs : FULL_PACE_MS + over - over * over / (2 * (DRIVE_ENDS_MS - FULL_PACE_MS));
}

export { PLACE_AGE_MS };
/** How long the bus has driven on from the place in its report. */
export const onwardMs = (ageMs: number): number => PLACE_AGE_MS + drivenMs(ageMs);

/** How a gap between the drawn place and a new report's own estimate is closed: evenly over `length` ms from `from`, counted in ms the
 *  bus has driven, so it slows together with the bus, or on the clock for a bus with no pace. */
export interface Closing { from: number; length: number; standing: boolean }
/** A gap is closed over about this long. Over 45 seconds, with reports every 15, the drawn bus never caught up: on Dec 31, 2026 it
 *  passed stops a median of 13 seconds later than its own reports had it. */
const CLOSE_MS = 15_000;
/** The most a bus drawn behind speeds up, or a bus drawn ahead slows down, as a share of its own pace. */
const FASTER = 1, SLOWER = 0.65;
/** A slow bus may still catch up at this pace, about 9 mph. A standing one eases to its place over this long. */
const LEAST_PACE = 0.004, STANDING_MS = 90_000;
/** `aheadM` is above zero when the bus is drawn ahead of the estimate: it goes on more slowly, never back. A bus seen standing only
 *  `briefly` may be at a red light, so one drawn ahead of it waits there. Only a bus that has stood for a minute and a half eases
 *  back to where it stands. */
export function closing(aheadM: number, gapM: number, metersPerMs: number, driven: number, now: number, briefly = false): Closing {
  const standing = !(metersPerMs > 0);
  if (standing) return { standing, from: now, length: !(gapM > 0) ? 0 : briefly && aheadM > 0 ? Infinity : STANDING_MS };
  const pace = aheadM > 0 ? SLOWER * metersPerMs : Math.max(FASTER * metersPerMs, LEAST_PACE);
  return { standing, from: driven, length: gapM > 0 ? Math.max(CLOSE_MS, gapM / pace) : 0 };
}
/** A moving bus works its gap in like a damped spring instead: `meters` ahead of the estimate and `pace` faster than it at `from`, in
 *  ms the bus has driven, pulled in at `rate` a ms. Its speed never steps when a report comes, it only eases toward the new estimate.
 *  On Jan 1, 2027, replaying 632 bus-hours of that day's answers with every route's road, the even closing had a drawn bus's speed jump by
 *  half or more at 22 in 100 reports, and drop by a third or more at 21; this has 2, and 10 (`AHEAD_MS`: 1 without it). */
export interface Easing { meters: number; pace: number; rate: number; from: number }
/** How hard the gap is pulled in: most of it is gone in about 20 seconds. */
const EASE_RATE = 0.12 / 1000;
/** A bus drawn further ahead of a new report's estimate than it drives in this long has most likely stopped: it slows at once, as far
 *  as it may, instead of carrying its speed on. Jan 1, 2027, 1 to 2 PM, 632 bus-hours of that day's answers with every route's road, each
 *  drawn place against where the bus's own later reports had it: carrying its speed always, a bus was a median 126 m from its real place
 *  (118 m before the easing; Jeff: "That sounds like it's worse"); slowed this way 121 m, its speed dropping by a third or more at 10
 *  reports in 100 (21 before the easing). Slowed however little it is ahead: 120 m, and 20 in 100. */
const AHEAD_MS = 10_000;
/** `fasterBy` is how much faster than the new estimate the bus was drawn when the report came, so its speed carries over, unless it is
 *  drawn far ahead (`AHEAD_MS`). A gap too wide to close that hard is closed more gently: the bus never goes back, never slower than a
 *  closing bus did, and never over twice its pace. */
export function easing(aheadM: number, fasterBy: number, metersPerMs: number, driven: number): Easing {
  const slowest = -SLOWER * metersPerMs, fastest = Math.max(FASTER * metersPerMs, LEAST_PACE);
  const pace = aheadM > AHEAD_MS * metersPerMs ? slowest : Math.max(slowest, Math.min(fastest, fasterBy));
  let rate = EASE_RATE;
  for (let i = 0; i < 60; i++) {
    // The most its speed differs from the estimate's on the way in: at the start, or where the curve turns.
    const pull = rate * (pace + rate * aheadM), most = pull !== 0 && 1 / rate + pace / pull > 0 ? -(pace + rate * aheadM) * Math.exp(-(1 + rate * pace / pull)) : pace;
    if (most >= slowest - 1e-12 && most <= fastest + 1e-12) break;
    rate *= 0.85;
  }
  return { meters: aheadM, pace, rate, from: driven };
}
/** How far ahead of the estimate it still is once the bus has driven `driven` ms. */
export const eased = ({ meters, pace, rate, from }: Easing, driven: number) => { const t = Math.max(0, driven - from); return (meters + (pace + rate * meters) * t) * Math.exp(-rate * t); };
/** The share of the gap still open, from 1 down to 0, once the bus has driven `driven` ms, at `now`. */
export const openShare = ({ from, length, standing }: Closing, driven: number, now: number) => length > 0 ? 1 - Math.min(1, Math.max(0, ((standing ? now : driven) - from) / length)) : 0;
/** How far of a gap across the map lies ahead, the way the bus faces. */
export const aheadMeters = (gap: Spot, lat: number, bearing: number) => {
  const turn = bearing * Math.PI / 180;
  return gap.lat * PER_DEGREE * Math.cos(turn) + gap.lon * PER_DEGREE * Math.cos(lat * Math.PI / 180) * Math.sin(turn);
};

/** One road or straight line, as [lat, lon, meters along it]. */
export type Line = readonly (readonly [number, number, number])[];
/** What the last report says about the bus: how far along its line it was, how fast it was going, and when. */
export interface Heading { line: Line; meters: number; metersPerMs: number; at: number;
  /** How much older than its time the place is: a report's, not one worked out from the timetable for that very time. */ placeAge?: number;
  /** Standing, but seen so for less than a minute and a half. */ briefly?: boolean }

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

export interface Drive extends Closing { to: Heading; /** Gap left to close: along the same road, or across the map. */ gapM?: number; gap?: Spot;
  /** A moving bus with no gap across the map left eases along its road onto the new report instead, as on the live map. */ ease?: Easing }
const PER_DEGREE = 111_320;
const metersBetween = (a: Spot, b: Spot) => Math.hypot((b.lat - a.lat) * PER_DEGREE, (b.lon - a.lon) * PER_DEGREE * Math.cos(a.lat * Math.PI / 180));
const expected = (h: Heading, now: number) => h.meters + h.metersPerMs * ((h.placeAge ?? 0) + drivenMs(now - h.at));
/** A bigger gap than this is not a drive anyone saw: the bus is drawn at its new place at once. */
export const JUMP_M = 1_500;

/** Start using a new report, from wherever the bus is drawn right now. */
export function startDrive(to: Heading, now: number, drawn?: { spot: Spot; drive?: Drive }): Drive {
  const driven = drivenMs(now - to.at), plain = { to, from: driven, length: 0, standing: false };
  if (!drawn) return plain;
  const target = expected(to, now), place = spotAt(to.line, target);
  if (metersBetween(drawn.spot, place) > JUMP_M) return plain;
  const ahead = (gap: Spot) => aheadMeters(gap, place.lat, lineBearing(to.line, target));
  if (drawn.drive?.to.line === to.line) {
    // Past the end of the road it is drawn at the end.
    const { gap } = drawn.drive, end = to.line[to.line.length - 1]![2], meters = Math.min(end, driveMeters(drawn.drive, now)), gapM = meters - target, left = driveShare(drawn.drive, now);
    // What is still open of a gap across the map comes along, so the bus goes on from exactly where it is drawn.
    const still = gap && left ? { lat: gap.lat * left, lon: gap.lon * left } : undefined;
    const across = still ? metersBetween(place, { lat: place.lat + still.lat, lon: place.lon + still.lon }) : 0;
    // A bus with a pace keeps the speed it is drawn at and eases onto the new estimate, the way the live map does (Jeff, Jan 2, 2027:
    // "Yes, smooth them"). Closing the gap evenly, its speed stepped at each report: replaying the recorded places of the 163 to 166 on
    // Dec 28, 2026 (1,266 bus-hours), it went up by half or more at 26 reports in 100 and dropped by a third or more at 25; eased, at
    // under 1 and at 12, and the bus leaped over 50 m twice an hour instead of 7 times. It is drawn a median 151 m from its real place
    // against 145. Past 75 seconds a report's clock runs slow, so the drawn speed is turned into that time, as the easing counts it.
    // While a gap across the map is still open, both are closed evenly together, as before: eased and closed apart, the two could add
    // up to a bus drawn backing up, or at three times its pace (CodeRabbit, #754).
    const clock = (drivenMs(now + 200 - to.at) - driven) / 200;
    if (to.metersPerMs > 0 && clock > 0 && !still) {
      const speed = (meters - Math.min(end, driveMeters(drawn.drive, now - 200))) / 200;
      return { to, ease: easing(gapM, speed / clock - to.metersPerMs, to.metersPerMs, driven), ...closing(0, 0, to.metersPerMs, driven, now, to.briefly) };
    }
    return { to, gapM, gap: still, ...closing(gapM + (still ? ahead(still) : 0), Math.abs(gapM) + across, to.metersPerMs, driven, now, to.briefly) };
  }
  const gap = { lat: drawn.spot.lat - place.lat, lon: drawn.spot.lon - place.lon };
  return { to, gap, ...closing(ahead(gap), metersBetween(drawn.spot, place), to.metersPerMs, driven, now, to.briefly) };
}
const driveShare = (d: Drive, now: number) => openShare(d, drivenMs(now - d.to.at), now);
const driveMeters = (d: Drive, now: number) => expected(d.to, now) + (d.ease ? eased(d.ease, drivenMs(now - d.to.at)) : (d.gapM ?? 0) * driveShare(d, now));

export function driveSpot(d: Drive, now: number): Spot & { bearing: number } {
  const meters = driveMeters(d, now), spot = spotAt(d.to.line, meters), left = d.gap ? driveShare(d, now) : 0;
  return { lat: spot.lat + (d.gap?.lat ?? 0) * left, lon: spot.lon + (d.gap?.lon ?? 0) * left, bearing: lineBearing(d.to.line, meters) };
}

/** The report to average from: the oldest within the last two minutes, or else the newest one far enough back to measure. */
export function averageFrom<T extends { observedAt: number }>(list: readonly T[], at: number): T | undefined {
  const usable = list.filter(r => at - r.observedAt >= MIN_GAP_MS && at - r.observedAt <= MAX_GAP_MS);
  return usable.find(r => at - r.observedAt <= AVERAGE_MS) ?? usable.at(-1);
}
/** Seen for less than this, a standstill may only be a red light. Without it a bus just opened at a light drove on and then rolled back. */
const SURE_MS = 90_000;
/** Average speed up to the newest report, in meters a millisecond; `usual` is the timetable's pace there, used until two reports give one. */
function pace(samples: readonly RoadSample[], usual: number): Pick<Heading, 'metersPerMs' | 'briefly'> {
  const to = samples[samples.length - 1], from = to && averageFrom(samples, to.observedAt);
  if (!from || from.meters - to.meters < -BACKWARD_NOISE_M) return { metersPerMs: usual };
  const span = to.observedAt - from.observedAt, metersPerMs = Math.max(0, from.meters - to.meters) / span;
  if (metersPerMs * 1000 > MAX_SPEED_MPS) return { metersPerMs: usual };
  return { metersPerMs, ...(!metersPerMs && span < SURE_MS && { briefly: true }) };
}
/** A stop on the trip: how far along the road it is and when the timetable has the bus there. */
export interface StopTime { meters: number; at: number }
/** Buses run slower than the timetable's pace between stops: on the same 126 buses, about 0.7 of it fits best. */
const TIMETABLE_SHARE = 0.7, AT_START_M = 100;
/** The timetable's pace around a place, from a stop behind it to one a few stops on; none for a bus still at its first stop. */
function timetablePace(meters: number, stops: readonly StopTime[]): number {
  const next = stops.findIndex(s => s.meters > meters);
  if (next < 1 || meters - stops[0]!.meters < AT_START_M) return 0;
  const a = stops[Math.max(0, next - 2)]!, b = stops[Math.min(stops.length - 1, next + 1)]!, speed = b.at > a.at ? TIMETABLE_SHARE * (b.meters - a.meters) / (b.at - a.at) : 0;
  return speed * 1000 > MAX_SPEED_MPS ? 0 : speed;
}
/** The bus on its own road. `samples` are road meters left to `endMeters`, the trip's last stop. Until two reports give a speed it
 *  moves at the timetable's pace. */
export function roadHeading(line: Line, endMeters: number, samples: readonly RoadSample[], stops: readonly StopTime[] = []): Heading | undefined {
  const to = samples[samples.length - 1];
  if (!to || line.length < 2) return;
  const meters = endMeters - to.meters;
  return { line, meters, ...pace(samples, timetablePace(meters, stops)), at: to.observedAt, placeAge: PLACE_AGE_MS };
}
/** Without a road to follow: straight on, the way it went between its last two reports, at its average speed. */
export function straightHeading(reports: readonly (Spot & { observedAt: number })[]): Heading | undefined {
  const to = reports[reports.length - 1], start = to && averageFrom(reports, to.observedAt);
  if (!start) return;
  const drove = reports.slice(reports.indexOf(start)), from = [...drove].reverse().find(r => metersBetween(r, to) >= 5) ?? start;
  const meters = drove.reduce((sum, r, i) => i ? sum + metersBetween(drove[i - 1]!, r) : 0, 0), speed = meters / (to.observedAt - start.observedAt), step = metersBetween(from, to);
  if (speed * 1000 > MAX_SPEED_MPS || step < 5) return;
  const reach = speed * onwardMs(DRIVE_ENDS_MS), on = reach / step;
  return { line: [[to.lat, to.lon, 0], [to.lat + (to.lat - from.lat) * on, to.lon + (to.lon - from.lon) * on, reach]], meters: 0, metersPerMs: speed, at: to.observedAt, placeAge: PLACE_AGE_MS };
}
