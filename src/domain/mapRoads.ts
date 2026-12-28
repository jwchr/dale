/** Dale's own route shapes for the live map: a bus on one of them drives along its road between reports, not across lots
 *  (Jeff, Dec 28, 2026: "on its current speed and destination"). NJ Transit's list of every bus names a route, not a trip,
 *  so the shape is the one both of the bus's last two places lie on. Pure and deterministic. */
import { DRIVE_ENDS_MS, drivenMs, spotAt, type Line, type Spot } from './deadReckon';
import { distanceM } from './direction';
import { roadProgress, type RouteGeometry } from './routeDistance';
import type { Dataset } from './types';

/** Shapes by route number. Letters are left out ("165T" is under "165"), since the list of every bus may leave them out too. */
export type MapRoads = ReadonlyMap<string, readonly Line[]>;
const number = (route: string) => /^\d+/.exec(route)?.[0] ?? route;

export function mapRoads(ds: Dataset, geometry: RouteGeometry): MapRoads {
  const names = new Map(ds.routes.map(r => [r.id, r.shortName])), patterns = new Map(ds.patterns.map(p => [p.id, names.get(p.routeId)]));
  const ids = new Map<string, Set<string>>();
  for (const { id, patternId } of ds.trips) {
    const name = patterns.get(patternId), shape = Object.hasOwn(geometry.trips, id) ? geometry.trips[id]!.shapeId : undefined;
    if (!name || !shape) continue;
    const key = number(name), set = ids.get(key);
    if (set) set.add(shape); else ids.set(key, new Set([shape]));
  }
  return new Map([...ids].map(([route, shapes]) => [route, [...shapes].flatMap(id => {
    const points = geometry.shapes[id]?.points;
    return points && points.length > 1 ? [points] : [];
  })]));
}

/** A bus on its road: `meters` along `line` at its last report, and its speed there. */
export interface OnRoad { line: Line; meters: number; metersPerMs: number }
/** Two shapes further apart than this ahead of the bus are different roads. */
const FORK_M = 60;
/** How often along the drive ahead the shapes are compared. */
const LOOK_M = 50;

/** The road a bus drove between its last two places, `ms` apart. Only a drive that fits the shape counts: forward, and no longer than a
 *  few turns would make it. When the shapes that fit part ways within the next minute's drive, which one it takes is not known: no road. */
export function roadBetween(roads: MapRoads | undefined, route: string, from: Spot, to: Spot, ms: number): OnRoad | undefined {
  const straight = distanceM(from, to), fits: OnRoad[] = [];
  for (const line of roads?.get(number(route)) ?? []) {
    const start = roadProgress(line, from), end = start === undefined ? undefined : roadProgress(line, to);
    if (start === undefined || end === undefined) continue;
    const driven = end - start;
    if (driven < straight * 0.8 - 30 || driven > straight * 2 + 60 || driven <= 0) continue;
    fits.push({ line, meters: end, metersPerMs: driven / ms });
  }
  const [road, ...others] = fits;
  if (!road) return;
  const ahead = road.metersPerMs * drivenMs(DRIVE_ENDS_MS);
  for (let on = 0; others.length && on < ahead;) {
    on = Math.min(on + LOOK_M, ahead);
    const place = spotAt(road.line, road.meters + on);
    if (others.some(o => distanceM(place, spotAt(o.line, o.meters + on)) > FORK_M)) return;
  }
  return road;
}
