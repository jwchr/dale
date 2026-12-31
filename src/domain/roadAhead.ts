import lines from './roadLines.json' with { type: 'json' };

/**
 * The drive into New York from I-80 at the Garden State Parkway to the Harlem River (D144), as the two roadways it really is:
 * the local lanes to the bridge's lower level and the express lanes to the upper. The shapes are OpenStreetMap's (ODbL).
 * TomTom gives the seconds each stretch takes now and usually takes at this day and hour.
 */
export type RoadSide = 'local' | 'express';
export const ROAD_SIDES = ['local', 'express'] as const;
/** One stretch: its meters, the seconds it takes now, and the seconds it usually takes. */
export type RoadLeg = [meters: number, now: number, usual: number];
/** Its stretches, "closed" when TomTom says the road is shut somewhere on the way, or null when it is not known. */
export type RoadAnswer = RoadLeg[] | 'closed' | null;
export interface RoadAheadAnswer { v: 1; at: number; local: RoadAnswer; express: RoadAnswer }
export const ROAD_AHEAD_PATH = '/v1/road-ahead';
/** Older than this, a look at the traffic is not shown. */
export const ROAD_AHEAD_MAX_AGE_MS = 10 * 60_000;

type Spot = [lat: number, lon: number];
/** `breaks` are the places in `points` where one stretch ends and the next begins. On the bridge the lower level is one long stretch:
 *  it lies right under the upper level, and TomTom reads a place there as the upper one. */
export const roadLines = lines as unknown as Record<RoadSide, { points: Spot[]; breaks: number[] }>;

const METERS = 111_132, across = Math.cos(40.86 * Math.PI / 180) * 111_320;
const apart = (a: Spot, b: Spot) => Math.hypot((b[1] - a[1]) * across, (b[0] - a[0]) * METERS);
/** Meters from the start to each point. */
const along = (points: Spot[]) => { let sum = 0; return points.map((point, i) => i ? sum += apart(points[i - 1]!, point) : 0); };
const measured = { local: along(roadLines.local.points), express: along(roadLines.express.points) };
export const stretchMeters = (side: RoadSide) => roadLines[side].breaks.slice(1).map((end, i) => measured[side][end]! - measured[side][roadLines[side].breaks[i]!]!);

const whole = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const goodLegs = (side: RoadSide, legs: unknown): legs is RoadLeg[] => Array.isArray(legs) && legs.length === roadLines[side].breaks.length - 1
  && legs.every(leg => Array.isArray(leg) && leg.length === 3 && leg.every(whole) && leg.every(n => n > 0));
export function isRoadAhead(data: unknown): data is RoadAheadAnswer {
  const answer = data as RoadAheadAnswer | null;
  return answer?.v === 1 && Number.isFinite(answer.at) && ROAD_SIDES.every(side => answer[side] === null || answer[side] === 'closed' || goodLegs(side, answer[side]))
    && ROAD_SIDES.some(side => answer[side] !== null);
}

export const minutesOf = (legs: RoadLeg[]) => {
  const total = (n: 1 | 2) => Math.round(legs.reduce((sum, leg) => sum + leg[n], 0) / 60);
  return { now: total(1), usual: total(2) };
};

export type RoadVerdict = 'dont' | 'muchWorse' | 'worse' | 'usual' | 'lighter' | 'muchLighter';
/** Against the usual for this day and hour. A few minutes either way is a usual day, whatever the share.
 *  "Don't go" (Jeff, Dec 31, 2026: with "an absolute catastrophe" on the local "you just shouldn't be going to the city at all"). */
export function roadVerdict({ now, usual }: { now: number; usual: number }): RoadVerdict {
  const more = now - usual, share = now / Math.max(1, usual);
  if (more >= 20 && share >= 1.5) return 'dont';
  if (more >= 10 && share >= 1.5) return 'muchWorse';
  if (more >= 4 && share > 1.15) return 'worse';
  if (more <= -5 && share < 0.7) return 'muchLighter';
  if (more <= -4 && share < 0.9) return 'lighter';
  return 'usual';
}

const mph = (meters: number, seconds: number) => meters / seconds * 2.23694;
/** 0 under 10 mph, 1 in the 10s, 2 in the 20s, 3 in the 30s, 4 from 40 up. */
export const speedStep = (speed: number) => Math.max(0, Math.min(4, Math.floor(speed / 10)));
export interface RoadCell { share: number; mph: number; step: number; usualStep: number }
export function roadCells(legs: RoadLeg[]): RoadCell[] {
  const total = legs.reduce((sum, leg) => sum + leg[0], 0);
  return legs.map(([meters, now, usual]) => {
    const speed = Math.round(mph(meters, now));
    return { share: meters / total, mph: speed, step: speedStep(speed), usualStep: speedStep(Math.round(mph(meters, usual))) };
  });
}

export type RoadPlace = 'parkway' | 'hackensack' | 'i95' | 'fortLee' | 'bridge' | 'manhattan';
export const ROAD_PLACES: Record<RoadPlace, Spot> = {
  parkway: [40.9039, -74.1075], hackensack: [40.8672, -74.05], i95: [40.8663, -74.0061], fortLee: [40.8595, -73.9755], bridge: [40.8515, -73.952], manhattan: [40.8463, -73.932],
};
/** How far along the road a place is, from 0 to 1. */
export function placeShare(side: RoadSide, place: Spot): number {
  const { points } = roadLines[side], from = points.map(point => apart(point, place));
  return measured[side][from.indexOf(Math.min(...from))]! / measured[side].at(-1)!;
}
/** The slowest stretch and the place nearest to it, or nothing while the whole road moves at 40 or more. */
export function slowestSpot(side: RoadSide, legs: RoadLeg[]): { mph: number; place: RoadPlace } | undefined {
  const cells = roadCells(legs), slow = cells.reduce((worst, cell, i) => cell.mph < cells[worst]!.mph ? i : worst, 0);
  if (cells[slow]!.step === 4) return;
  const middle = cells.slice(0, slow).reduce((sum, cell) => sum + cell.share, 0) + cells[slow]!.share / 2;
  const [place] = (Object.keys(ROAD_PLACES) as RoadPlace[]).map(name => [name, Math.abs(placeShare(side, ROAD_PLACES[name]) - middle)] as const).sort((a, b) => a[1] - b[1])[0]!;
  return { mph: cells[slow]!.mph, place };
}

/** The air photo under the road (public/car/road.jpg, USGS): its size, and its top left corner in zoom 13 map tiles. */
export const PHOTO = { width: 1252, height: 655, left: 2409.176177777778, top: 3073.8347562247986 };
const TILES = 2 ** 13;
export const onPhoto = ([lat, lon]: Spot): [x: number, y: number] =>
  [((lon + 180) / 360 * TILES - PHOTO.left) * 256, ((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * TILES - PHOTO.top) * 256];
export const insidePhoto = (spot: Spot) => { const [x, y] = onPhoto(spot); return x > 12 && y > 12 && x < PHOTO.width - 12 && y < PHOTO.height - 12; };

/** The road drawn on the photo in runs of one color, moved to its own side so that the two roadways can be told apart. */
export function roadRuns(side: RoadSide, legs: RoadLeg[]): { step: number; d: string }[] {
  const { points, breaks } = roadLines[side], raw = points.map(onPhoto), aside = side === 'express' ? -10 : 10;
  const smooth = raw.map((_, i) => { const near = raw.slice(Math.max(0, i - 4), i + 5); return [0, 1].map(n => near.reduce((sum, point) => sum + point[n]!, 0) / near.length) as [number, number]; });
  const drawn = smooth.map(([x, y], i) => {
    const a = smooth[Math.max(0, i - 1)]!, b = smooth[Math.min(smooth.length - 1, i + 1)]!, length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return `${(x - (b[1] - a[1]) / length * aside).toFixed(1)} ${(y + (b[0] - a[0]) / length * aside).toFixed(1)}`;
  });
  const runs: { step: number; d: string }[] = [];
  roadCells(legs).forEach(({ step }, i) => {
    const path = drawn.slice(breaks[i]!, breaks[i + 1]! + 1), last = runs.at(-1);
    if (last?.step === step) last.d += 'L' + path.slice(1).join('L'); else runs.push({ step, d: 'M' + path.join('L') });
  });
  return runs;
}
