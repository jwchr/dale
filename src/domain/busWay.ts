import { AVERAGE_MS, closing, drivenMs, eased, easing, JUMP_M, lineBearing, openShare, spotAt, type Closing, type Easing, type Line, type Spot } from './deadReckon';
import { routeNumber } from './busLines.ts';
import { distanceM } from './direction';
import { bearingBetween } from './mapTilt';
import { forkAhead, keptRoads, roadsBetween, type MapRoads, type OnRoad } from './mapRoads';

/** Closer than this to its last place, a bus stands: its GPS wanders by a few meters. */
const WANDER_M = 8;
/** A place this much the other way, in degrees, would have the bus turn around. */
const BACK_DEG = 110;
/** On Dec 29, 2026 a third of the places reported behind the last one were a slip of the GPS, and the bus went on forward: nearly all of the
 *  short ones and one in ten of the long ones. So the bus turns around only at its second report back in a row, once that is at least this far
 *  back (asking it of the first one too made more buses face the wrong way in that recording) ... */
const BACK_M = 80;
/** ... or one has it this far back. */
const FAR_BACK_M = 250;
/** The way it goes is taken from a place at least this far back, so a wandering report does not swing it. */
const HEADING_M = 30;
const MAX_FIX_GAP_MS = 180_000, MAX_M_PER_MS = 80 * 1609.344 / 3_600_000;
/** NJ Transit gives a whole batch of buses one time, so the time between two reports is off by this much either way. */
const STAMP_SLIP_MS = 10_000;
/** Further than a bus can drive between two reports `gap` apart: a bad report, or one that says where it is again after a long silence.
 *  On Dec 31, 2026 the plain 80 mph limit refused 3,503 reports of 498 buses in one rush hour, 19 in 20 of them within this slack; each
 *  time the map forgot the bus's road, and it leaped back and ahead again. */
const tooFar = (meters: number, gap: number) => meters > MAX_M_PER_MS * (gap + STAMP_SLIP_MS);
/** The straight way on past the last report: further than any bus is drawn ahead of it. */
const ON_M = 4000;
/** A bus drawn beside its way moves onto it in this long. */
const ASIDE_MS = 5_000;
/** A bus drawn far beside it takes longer, at about 45 mph, but no more than 15 seconds unless it would then fly across the map. */
const ASIDE_M_PER_MS = 0.02, ASIDE_MOST_MS = 15_000, ASIDE_MOST_M_PER_MS = 0.05;
/** A bus whose road Dale does not know is drawn along the way its reports went, where its report's own time had it this long ago, and
 *  only a short way straight on past its newest place. Guessed straight ahead for a minute, it left its road: on Jan 1, 2027, in 480
 *  bus-hours of that day's answers, such a bus was drawn a median 18 m and one time in ten 289 m off the path it really drove, cut
 *  corners, slid sideways onto each new report, and was drawn over 90 mph 3% of the time (a bus signed 190 on a highway leaped back over
 *  a mile, twice). Drawn this way it is 1 m and 54 m off, and over 90 mph 0.2% of the time. (That count had only Dale's own routes'
 *  roads. With every route's, as the map has them, such a bus is one off its route, 3 reports in 100: one time in ten it is 34 m off the
 *  path it really drove, 124 m guessed straight ahead, and a median 239 m behind where it is, 102 m guessed.) */
const TRAIL_MS = 30_000;

interface Place extends Spot { at: number; /** How far it had driven by then. */ meters: number }
/** The way one bus drove, from its reported places, and the way it goes on from the last: along its route's shape, or straight. */
export interface Way {
  /** The route its last believed report named. */
  route: string;
  places: readonly Place[];
  /** Its last report, when that had it further back than the one before and is not believed yet. */
  doubt?: Spot;
  /** The route shapes it may be on, the one it is drawn on first. */
  roads: readonly OnRoad[];
  /** What it is drawn along, how far along that its last believed place is, and how far it may be drawn. None until it has moved. */
  line?: Line; meters: number; until: number;
  /** Its average over the last two minutes, and the report the estimate counts from. */
  metersPerMs: number; at: number;
  /** How much older than its time the place in its report is. */
  placeAge?: number;
  /** Where it was drawn when that report came: this far ahead along its way, and this far beside it. */
  ahead?: ({ meters: number } & Closing) | Easing;
  aside?: Spot & { from: number; length: number };
}

const start = (spot: Spot, at: number, route: string): Way => ({ route, places: [{ lat: spot.lat, lon: spot.lon, at, meters: 0 }], roads: [], meters: 0, until: Infinity, metersPerMs: 0, at });
const turned = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

/** The way after one more report. */
export function wayOn(way: Way | undefined, spot: Spot, at: number, route: string, shapes?: MapRoads): Way {
  if (!way) return start(spot, at, route);
  const last = way.places[way.places.length - 1]!, gap = at - last.at, straight = distanceM(last, spot);
  if (straight < WANDER_M) return { ...way, doubt: undefined, at, metersPerMs: busAverage(way.places, at) };
  // Silence is the time since any report of the bus, not since it last moved: a bus that stood over three minutes, reporting all along,
  // was forgotten as it drove off, so it leaped to its report, stood there until the next one, then raced. On Jan 1, 2027 that was 5 in
  // 1,000 reports, 450 times in 400 bus-hours.
  // And one that stood that long and is then reported further off than it can have driven since its last report there did not drive
  // that way: 8 times that hour a bus was next reported a mile or more off, and was drawn chasing its place for minutes.
  if (!(gap > 0) || at - way.at > MAX_FIX_GAP_MS || tooFar(straight, gap) || (gap > MAX_FIX_GAP_MS && tooFar(straight, at - way.at))) return start(spot, at, route);
  const back = !!way.line && turned(lineBearing(way.line, way.meters), bearingBetween(last, spot)) > BACK_DEG;
  if (back && straight < FAR_BACK_M && !(way.doubt && straight >= BACK_M && distanceM(last, way.doubt) >= WANDER_M))
    return { ...way, doubt: { lat: spot.lat, lon: spot.lon }, at, metersPerMs: busAverage(way.places, at) };
  // A bus may take up another route on a street both share.
  const kept = back || routeNumber(way.route) !== routeNumber(route) ? [] : keptRoads(way.roads, spot, straight, gap), roads = (kept.length ? kept : roadsBetween(shapes, route, last, spot, gap)).filter(r => !tooFar(r.metersPerMs * gap, gap));
  // One that turned around is on its way back: the way there is no longer what it drives along.
  const all = [...(back ? [last] : way.places), { lat: spot.lat, lon: spot.lon, at, meters: last.meters + (roads[0] ? roads[0].metersPerMs * gap : straight) }];
  const places = all.filter((p, i) => at - p.at <= AVERAGE_MS || i >= all.length - 2);
  const next = { route, places, roads, metersPerMs: busAverage(places, at), at };
  if (roads[0]) return { ...next, line: roads[0].line, meters: roads[0].meters, until: forkAhead(roads) };
  const line = trail(places);
  return { ...next, line, meters: line[line.length - 2]![2], until: Infinity };
}

/** Its places one after the other, then straight on. */
function trail(places: readonly Place[]): Line {
  const to = places[places.length - 1]!, line: [number, number, number][] = [];
  for (const p of places) { const before = line[line.length - 1]; line.push([p.lat, p.lon, before ? before[2] + distanceM({ lat: before[0], lon: before[1] }, p) : 0]); }
  const from = [...places].reverse().find(p => distanceM(p, to) >= HEADING_M) ?? places[places.length - 2]!, on = ON_M / distanceM(from, to);
  line.push([to.lat + (to.lat - from.lat) * on, to.lon + (to.lon - from.lon) * on, line[line.length - 1]![2] + ON_M]);
  return line;
}

/** Average speed up to `at`: from the oldest place still within two minutes, or the one before the newest. None once it has stood that long. */
export function average(places: readonly { at: number; meters: number }[], at: number): number {
  const newest = places[places.length - 1]!, from = places.find(p => at - p.at <= AVERAGE_MS && p !== newest) ?? (at - newest.at < AVERAGE_MS / 2 ? places[places.length - 2] : undefined);
  return from && at > from.at ? (newest.meters - from.meters) / (at - from.at) : 0;
}
/** The same for a bus: with its times off by seconds, two reports close together can have it faster than any bus drives. */
const busAverage = (places: readonly Place[], at: number) => Math.min(MAX_M_PER_MS, average(places, at));

/** Where the last report says it should be by now: on at its average speed, and no further than a fork where Dale cannot tell which way it
 *  takes. One with no road of its own is that of `TRAIL_MS` ago, back along the places it reported. */
function expected(way: Way, now: number): number {
  const driven = drivenMs(now - way.at);
  if (way.line && !way.roads.length) return Math.max(way.line[0]![2], way.meters + way.metersPerMs * (driven - TRAIL_MS));
  return Math.max(way.meters, Math.min(way.until, way.meters + way.metersPerMs * ((way.placeAge ?? 0) + driven)));
}

/** The bus is usually drawn a little ahead of or behind a new report's own estimate, or beside it. It works the difference in as it drives,
 *  along its way, so it never stops, leaps, cuts a corner, or hops back to the reported place (Jeff, Dec 28 and 29, 2026). */
export function joinWay(way: Way, drawn: Spot, now: number, speed?: number): Way {
  const { line } = way, plain = { ...way, ahead: undefined, aside: undefined };
  if (!line) return plain;
  // A bus first drawn where it was reported is as far behind as it has driven since: over a mile on a highway.
  const target = expected(way, now), reach = JUMP_M + target - way.meters, on = alongLine(line, drawn, target, reach), foot = spotAt(line, on), beside = distanceM(drawn, foot);
  if (beside > JUMP_M) return plain;
  const meters = on - target, length = Math.max(ASIDE_MS, Math.min(ASIDE_MOST_MS, beside / ASIDE_M_PER_MS), beside / ASIDE_MOST_M_PER_MS);
  // How fast its estimate itself moves from here on: none for a standing bus, and none for one waiting at a fork, whatever its pace. It is
  // counted in the time the bus has driven, as the easing is: past 75 seconds a report's clock runs slow, and the drawn speed is turned into
  // that time too, so the bus leaves the join as fast as it came (CodeRabbit on #740).
  const driven = drivenMs(now - way.at), clock = (drivenMs(now + 200 - way.at) - driven) / 200, going = clock > 0 ? (expected(way, now + 200) - target) / (200 * clock) : 0;
  // An estimate that stands has no pace to ease along: the gap closes on the clock, as it always did. Eased against the bus's pace, one
  // waiting at a fork backed away from it at each new report (CodeRabbit on #740).
  return { ...plain, ahead: going > 0 ? easing(meters, (speed === undefined ? going : speed / clock) - going, going, driven) : { meters, ...closing(meters, Math.abs(meters), way.metersPerMs, driven, now) },
    aside: { lat: drawn.lat - foot.lat, lon: drawn.lon - foot.lon, from: now, length } };
}

/** How far along the line the place nearest to `spot` is, not far from where the bus should be. */
function alongLine(line: Line, spot: Spot, near: number, reach: number): number {
  const perLat = 111_320, perLon = perLat * Math.cos(spot.lat * Math.PI / 180);
  let best = near, bestM = Infinity;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1]!, b = line[i]!;
    if (b[2] < near - reach || a[2] > near + JUMP_M) continue;
    const x = (b[1] - a[1]) * perLon, y = (b[0] - a[0]) * perLat, px = (spot.lon - a[1]) * perLon, py = (spot.lat - a[0]) * perLat, long = x * x + y * y;
    const part = long ? Math.max(0, Math.min(1, (px * x + py * y) / long)) : 0, off = Math.hypot(px - part * x, py - part * y);
    if (off < bestM) { bestM = off; best = a[2] + part * (b[2] - a[2]); }
  }
  return best;
}

function drawnMeters(way: Way, now: number): number {
  const { ahead } = way, driven = drivenMs(now - way.at);
  return expected(way, now) + (!ahead ? 0 : 'rate' in ahead ? eased(ahead, driven) : ahead.meters * openShare(ahead, driven, now));
}
/** How fast it is drawn along its way right now, in meters a millisecond. */
export const waySpeed = (way: Way, now: number) => way.line ? (drawnMeters(way, now) - drawnMeters(way, now - 200)) / 200 : undefined;
export function waySpot(way: Way, now: number): Spot {
  const { line, aside } = way;
  if (!line) return way.places[way.places.length - 1]!;
  const spot = spotAt(line, drawnMeters(way, now)), left = aside ? Math.max(0, 1 - (now - aside.from) / aside.length) : 0;
  return left ? { lat: spot.lat + aside!.lat * left, lon: spot.lon + aside!.lon * left } : spot;
}
/** Which way it faces: along its way where it is drawn now. */
export const wayBearing = (way: Way, now: number) => way.line && lineBearing(way.line, drawnMeters(way, now));
