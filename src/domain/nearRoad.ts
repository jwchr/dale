import type { Spot } from './deadReckon';

/** One straight piece of a street on the map. `oneway`: driven only from its first end to its second. `tunnel`: it runs underground. */
export interface RoadPiece { lon1: number; lat1: number; lon2: number; lat2: number; oneway?: boolean; tunnel?: boolean }
/** Further than this from every street, a standing bus is not on one (a garage, a station, a parking lot): it stays where it is. */
const REACH_M = 32;
/** A driving bus is on a street. Carried straight on where its street curves, it can be this far off by its next report. */
const DRIVING_REACH_M = 120;
/** A street that points further than this from the way the bus is going is one it crosses. */
const ALONG_DEG = 40;
const PER_DEGREE = 111_320;

const between = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

/** The nearest place on a street that runs the way the bus is going, and that way. Bus GPS is off by a lane or a house, and between
 *  reports Dale carries a bus straight on, so without this it would drive over lawns and roofs. */
export function nearRoad(pieces: readonly RoadPiece[], { lat, lon }: Spot, heading: number | undefined, driving = false): (Spot & { heading: number; tunnel?: boolean }) | undefined {
  const perLon = PER_DEGREE * Math.cos(lat * Math.PI / 180);
  let best: ReturnType<typeof nearRoad>, bestM = driving ? DRIVING_REACH_M : REACH_M;
  for (const p of pieces) {
    const x1 = (p.lon1 - lon) * perLon, y1 = (p.lat1 - lat) * PER_DEGREE, x2 = (p.lon2 - lon) * perLon, y2 = (p.lat2 - lat) * PER_DEGREE;
    if (Math.min(x1, x2) > bestM || Math.max(x1, x2) < -bestM || Math.min(y1, y2) > bestM || Math.max(y1, y2) < -bestM) continue;
    const dx = x2 - x1, dy = y2 - y1, long = dx * dx + dy * dy;
    if (!long) continue;
    const part = Math.max(0, Math.min(1, -(x1 * dx + y1 * dy) / long)), x = x1 + part * dx, y = y1 + part * dy, away = Math.hypot(x, y);
    if (away >= bestM) continue;
    const forward = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
    const back = !p.oneway && heading !== undefined && between(forward, heading) > 90, along = back ? (forward + 180) % 360 : forward;
    if (heading !== undefined && between(along, heading) > ALONG_DEG) continue;
    bestM = away;
    best = { lat: lat + y / PER_DEGREE, lon: lon + x / perLon, heading: along, ...(p.tunnel && { tunnel: true }) };
  }
  return best;
}

/** How far a vehicle is drawn from where it is worked out to be, the way it faces, and whether its street runs underground. */
export interface Pull { lat: number; lon: number; heading?: number; tunnel?: boolean }
const EASE_MS = 500;

/** Moves `pull` toward the street, a little for each `ms` gone by, so a bus slides from one street to the next and swings round corners
 *  instead of jumping. The first time a vehicle comes into view it is put on its street at once. */
export function easeToRoad(pull: Pull | undefined, spot: Spot, heading: number | undefined, driving: boolean, pieces: readonly RoadPiece[], ms: number): Pull {
  const road = nearRoad(pieces, spot, heading, driving), want: Pull = { lat: road ? road.lat - spot.lat : 0, lon: road ? road.lon - spot.lon : 0, heading: road?.heading ?? heading, ...(road?.tunnel && { tunnel: true }) };
  if (!pull) return want;
  const share = 1 - Math.exp(-ms / EASE_MS), from = pull.heading ?? want.heading;
  return { ...(want.tunnel && { tunnel: true }), lat: pull.lat + (want.lat - pull.lat) * share, lon: pull.lon + (want.lon - pull.lon) * share,
    heading: want.heading === undefined || from === undefined ? from : (from + (((want.heading - from + 540) % 360) - 180) * share + 360) % 360 };
}
