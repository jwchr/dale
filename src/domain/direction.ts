import type { Dataset, Stop } from './types';
import { boardIndex, canBoardAt, dropIndex, isNyTerminal } from './place.ts';
import { stripStopDirection } from './stopDirection.ts';

/** Great-circle distance in meters. */
export function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6371000;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

type Coordinates = { lat: number; lon: number };
export type Located = Stop & Coordinates;

export function hasCoordinates<T extends { lat?: number; lon?: number }>(point: T | undefined): point is T & Coordinates {
  return typeof point?.lat === 'number' && typeof point.lon === 'number';
}
/** Meters between two stops, or undefined when either has no coordinates (datasets from printed timetables). */
function metersBetween(a: Stop, b: Stop): number | undefined {
  return hasCoordinates(a) && hasCoordinates(b) ? Math.round(distanceM(a, b)) : undefined;
}
/** The opposite-direction stop at the same place, when the dataset says which it is (either stop may carry the link). */
export function twinOf(ds: Dataset, stop: Stop): Stop | undefined {
  return ds.stops.find((s) => s.id === stop.twin || (s.twin !== undefined && s.twin === stop.id));
}

/** Does any pattern serve `from` and later `to`? */
export function reaches(ds: Dataset, fromStopId: string, toStopId: string, routeIds?: string[]): boolean {
  return ds.patterns.some((p) => {
    if (routeIds && routeIds.length && !routeIds.includes(p.routeId)) return false;
    const i = boardIndex(ds, p, fromStopId);
    const j = i < 0 ? -1 : dropIndex(ds, p, toStopId, i + 1);
    return i >= 0 && j > i && !p.noPickup?.includes(i) && !p.noDropOff?.includes(j);
  });
}

export type DirectionCheck =
  | { ok: true }
  | { ok: false; reason: 'wrong-side'; useStop: Stop; /** Absent when the stops have no coordinates. */ distanceM?: number }
  | { ok: false; reason: 'not-served' };

/**
 * Wrong-direction guard. If buses at `stopId` never reach `toStopId`, look for a nearby stop
 * (normally across the street) whose buses do, so the rider is sent to the right side.
 */
export function checkDirection(
  ds: Dataset,
  stopId: string,
  toStopId: string,
  routeIds?: string[],
  radiusM = 250,
): DirectionCheck {
  if (reaches(ds, stopId, toStopId, routeIds)) return { ok: true };
  const here = ds.stops.find((s) => s.id === stopId);
  if (!here) return { ok: false, reason: 'not-served' };
  // A twin the dataset names is the stop across the street; trust it before guessing from distance.
  const twin = twinOf(ds, here);
  if (twin && reaches(ds, twin.id, toStopId, routeIds)) return { ok: false, reason: 'wrong-side', useStop: twin, distanceM: metersBetween(here, twin) };
  if (!hasCoordinates(here)) return { ok: false, reason: 'not-served' };
  const candidates = ds.stops
    .filter((s) => s.id !== stopId && hasCoordinates(s))
    .map((s) => ({ s, d: distanceM(here, s as Located) }))
    .filter(({ s, d }) => d <= radiusM && reaches(ds, s.id, toStopId, routeIds))
    .sort((a, b) => a.d - b.d);
  const best = candidates[0];
  return best ? { ok: false, reason: 'wrong-side', useStop: best.s, distanceM: Math.round(best.d) } : { ok: false, reason: 'not-served' };
}

/**
 * For a trip from `fromStopId` toward `toStopId`, the stop to get off at: `toStopId` itself if buses
 * reach it, else the nearest stop within `radiusM` of it that they do reach (the return-side twin of a
 * home stop across the street). Undefined if neither.
 */
export function alightingStopFor(ds: Dataset, fromStopId: string, toStopId: string, routeIds?: string[], radiusM = 250): Stop | undefined {
  const target = ds.stops.find((s) => s.id === toStopId);
  if (!target) return undefined;
  const reachable = reachableFrom(ds, fromStopId, routeIds);
  if (reachable.has(toStopId)) return target;
  const twin = twinOf(ds, target);
  if (twin && reachable.has(twin.id)) return twin;
  if (!hasCoordinates(target) || !reachable.size) return undefined;
  // Distance first (cheap), then the reach check, so a big live dataset stays fast (Nov 20, 2026: taps took seconds).
  return ds.stops
    .filter((s) => s.id !== toStopId && hasCoordinates(s) && reachable.has(s.id))
    .map((s) => ({ s, d: distanceM(target, s as Located) }))
    .filter(({ d }) => d <= radiusM)
    .sort((a, b) => a.d - b.d)[0]?.s;
}

/** Every stop some pattern drops off at after picking up at `fromStopId` (same rules as `reaches`). */
function reachableFrom(ds: Dataset, fromStopId: string, routeIds?: string[]): Set<string> {
  const out = new Set<string>();
  for (const p of ds.patterns) {
    if (routeIds && routeIds.length && !routeIds.includes(p.routeId)) continue;
    // Like `reaches`, board at the first matching call and search for destinations only after it.
    const i = boardIndex(ds, p, fromStopId);
    if (i < 0 || p.noPickup?.includes(i)) continue;
    const reached = new Set<string>();
    p.stopIds.forEach((to, j) => {
      if (j > i && p.stopIds.indexOf(to, i + 1) === j && !p.noDropOff?.includes(j)) { out.add(to); reached.add(to); }
    });
    // Reaching one platform of a New York station reaches its other platforms, but only those this pattern does not
    // call at: a platform it does call at keeps its own drop-off rule, as in reaches/dropIndex (CodeRabbit #424).
    const terminals = new Set(ds.stops.filter(s => reached.has(s.id) && isNyTerminal(s.terminal)).map(s => s.terminal));
    if (terminals.size) for (const s of ds.stops)
      if (isNyTerminal(s.terminal) && terminals.has(s.terminal) && p.stopIds.indexOf(s.id, i + 1) < 0) out.add(s.id);
  }
  return out;
}

/**
 * The return trip of a saved commute from `fromStopId` (home) to `toStopId` (work): board at the work
 * stop, or when no bus from there goes home, at the stop across the street (the named twin, or the nearest
 * one within `radiusM` when stops have coordinates); get off at home or its twin. Undefined if none works.
 */
export function returnLeg(ds: Dataset, fromStopId: string, toStopId: string, routeIds?: string[], radiusM = 250): { fromStopId: string; toStopId: string } | undefined {
  // Cached per dataset: every render of every saved trip asks this, and the answer only changes with the data.
  let cache = returnLegCache.get(ds);
  if (!cache) returnLegCache.set(ds, (cache = new Map()));
  const key = JSON.stringify([fromStopId, toStopId, routeIds ?? [], radiusM]);
  if (!cache.has(key)) cache.set(key, computeReturnLeg(ds, fromStopId, toStopId, routeIds, radiusM));
  return cache.get(key);
}
const returnLegCache = new WeakMap<Dataset, Map<string, { fromStopId: string; toStopId: string } | undefined>>();

function computeReturnLeg(ds: Dataset, fromStopId: string, toStopId: string, routeIds: string[] | undefined, radiusM: number): { fromStopId: string; toStopId: string } | undefined {
  const work = ds.stops.find((s) => s.id === toStopId);
  if (!work) return undefined;
  const near = hasCoordinates(work)
    ? ds.stops
        .filter((s) => s.id !== work.id && hasCoordinates(s))
        .map((s) => ({ s, d: distanceM(work, s as Located) }))
        .filter(({ d }) => d <= radiusM)
        .sort((a, b) => a.d - b.d)
        .map(({ s }) => s)
    : [];
  for (const board of [work, twinOf(ds, work), ...near]) {
    if (!board) continue;
    const back = alightingStopFor(ds, board.id, fromStopId, routeIds, radiusM);
    if (back) return { fromStopId: board.id, toStopId: back.id };
  }
  return undefined;
}

/**
 * Case- and accent-insensitive stop search by name or exact stop code. An exact code ranks first, then
 * names that match without their direction label ("Westwood - ..." before "... (to Westwood)" or "(hacia Westwood)").
 * `label` is the name the rider sees (GWB Bus Station in their language, CodeRabbit #424); the feed name still matches.
 */
export function searchStops(ds: Dataset, query: string, limit = 20, label: (s: Stop) => string = (s) => s.name): Stop[] {
  const norm = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
  const q = norm(query.trim());
  if (!q) return [];
  const words = q.split(/\s+/);
  const rank = (s: Stop) => {
    if (s.code === query.trim()) return 0;
    const shown = label(s), place = norm(stripStopDirection(shown));
    if (words.every((w) => place.includes(w))) return 1;
    return words.every((w) => norm(`${shown} ${s.name}`).includes(w)) ? 2 : 3;
  };
  return ds.stops
    .map((s) => ({ s, r: rank(s) }))
    .filter(({ r }) => r < 3)
    .sort((a, b) => a.r - b.r || a.s.name.localeCompare(b.s.name))
    .slice(0, limit)
    .map(({ s }) => s);
}

/**
 * Destinations to offer a rider at `stopId`: every stop a bus from here reaches, then those only reached
 * from the stop across the street, so the wrong-side guard can still point the rider over. Within each
 * group terminals come first, then the dataset's stop order (route order for a printed timetable).
 * Stops no bus from here or across the street reaches (a short trip the other way) are left out.
 */
export function destinationsFrom(ds: Dataset, stopId: string): Stop[] {
  const here = ds.stops.find(s => s.id === stopId);
  const nearby = new Set<string>();
  if (here) {
    const twin = twinOf(ds, here); if (twin) nearby.add(twin.id);
    if (hasCoordinates(here)) for (const s of ds.stops) if (s.id !== stopId && hasCoordinates(s) && distanceM(here, s) <= 250) nearby.add(s.id);
  }
  const direct = new Set<string>(), across = new Set<string>();
  // Compute downstream reachability once per boarding stop, instead of rescanning every pattern
  // and measuring every nearby stop again for every possible destination.
  for (const p of ds.patterns) for (const board of [stopId, ...nearby]) {
    // boardIndex also checks equivalent platforms within the same terminal.
    const i = boardIndex(ds, p, board);
    if (i < 0 || p.noPickup?.includes(i)) continue;
    const target = board === stopId ? direct : across;
    for (let j = i + 1; j < p.stopIds.length; j++) {
      const id = p.stopIds[j]!;
      if (p.stopIds.indexOf(id, i + 1) === j && !p.noDropOff?.includes(j)) target.add(id);
    }
  }
  const group = (s: Stop) => s.id === stopId ? 2 : direct.has(s.id) ? 0 : across.has(s.id) ? 1 : 2;
  return ds.stops
    .map((s, i) => ({ s, i, g: group(s) }))
    .filter(({ g }) => g < 2)
    .sort((a, b) => a.g - b.g || Number(!!b.s.terminal) - Number(!!a.s.terminal) || a.i - b.i)
    .map(({ s }) => s);
}

/**
 * Stops a bus serves within `radiusM` (straight line) of a position, nearest first (issue #31).
 * A suggestion only: the rider confirms the stop, and the direction guard still applies. Stops without
 * coordinates (a printed timetable) never appear. The position is not kept by this function.
 */
export function nearbyStops(ds: Dataset, pos: { lat: number; lon: number }, radiusM = 500, limit = 6): { stop: Stop; distanceM: number; stopIds: string[] }[] {
  // A stop counts only where a rider can board: pickup allowed and the bus goes on to another place.
  const served = new Set(ds.patterns.flatMap((p) => p.stopIds.filter((_, i) => canBoardAt(ds, p, i))));
  // Show one entry per New York terminal. Its platform IDs stay together for route and direction filtering.
  const groups = new Map<string, { stop: Stop; distanceM: number; stopIds: string[] }>();
  ds.stops.filter((s): s is Located => served.has(s.id) && hasCoordinates(s))
    .map((s) => ({ stop: s as Stop, d: distanceM(pos, s) }))
    .filter(({ d }) => Number.isFinite(d))
    .sort((a, b) => a.d - b.d || a.stop.name.localeCompare(b.stop.name))
    .forEach(({ stop, d }) => {
      const key = isNyTerminal(stop.terminal) ? `terminal:${stop.terminal}` : `id:${stop.id}`;
      const group = groups.get(key);
      if (group) { if (!group.stopIds.includes(stop.id)) group.stopIds.push(stop.id); }
      else groups.set(key, { stop, distanceM: d, stopIds: [stop.id] });
    });
  return [...groups.values()].filter((g) => g.distanceM <= radiusM).slice(0, limit)
    .map((g) => ({ ...g, distanceM: Math.round(g.distanceM) }));
}

/** True when the dataset has stop coordinates, so a location-based suggestion can work at all. */
export const hasStopLocations = (ds: Dataset): boolean => ds.stops.some(hasCoordinates);

