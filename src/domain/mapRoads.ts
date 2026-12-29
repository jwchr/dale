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

/** One shape between two places `ms` apart, `start` meters along it at the first. Only a drive that fits the shape counts: forward, and no
 *  longer than a few turns would make it. */
function fit(line: Line, start: number | undefined, to: Spot, straight: number, ms: number): OnRoad[] {
  if (start === undefined) return [];
  const end = roadProgress(line, to) ?? roadProgress(line, to, start + straight), driven = end === undefined ? -1 : end - start;
  return end === undefined || driven < straight * 0.8 - 30 || driven > straight * 2 + 60 || driven <= 0 ? [] : [{ line, meters: end, metersPerMs: driven / ms }];
}
/** The route's shapes a bus may have driven between its last two places. */
export function roadsBetween(roads: MapRoads | undefined, route: string, from: Spot, to: Spot, ms: number): OnRoad[] {
  const straight = distanceM(from, to);
  return (roads?.get(number(route)) ?? []).flatMap(line => fit(line, roadProgress(line, from), to, straight, ms));
}
/** Of the shapes it may have been on, those its next place still fits. */
export const keptRoads = (roads: readonly OnRoad[], to: Spot, straight: number, ms: number) => roads.flatMap(({ line, meters }) => fit(line, meters, to, straight, ms));

/** How far along the first shape the others go the same way. Past there Dale cannot tell which one the bus takes. */
export function forkAhead([road, ...others]: readonly OnRoad[]): number {
  if (!road || !others.length) return Infinity;
  const ahead = road.metersPerMs * drivenMs(DRIVE_ENDS_MS);
  for (let on = 0; on < ahead;) {
    on = Math.min(on + LOOK_M, ahead);
    const place = spotAt(road.line, road.meters + on);
    if (others.some(o => distanceM(place, spotAt(o.line, o.meters + on)) > FORK_M)) return road.meters + on - LOOK_M;
  }
  return Infinity;
}
