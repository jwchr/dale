import { byId } from './datasetIndex';
// "Get me the fuck home" (issue #32, D45): when the usual bus is late, missing or full, list every
// scheduled way Dale's data knows from here (or the stop across the street) to home (or the stop
// across from it), ranked by arrival. Coverage is stated, never implied: routes outside Dale's data
// are unknown, not absent. With the wider official schedule (src/domain/rescueSchedule.ts) the search
// also covers routes that share a stop with the corridor; when it is missing, the reason is returned
// so the screen says what was not searched. Buses that stop near home are listed separately using
// mapped walking distances where available. A trip with one change of bus is offered only at
// the same stop (no walk between stops), with time to make it.
import { distanceM, hasCoordinates, twinOf } from './direction';
import { isNjtHoliday } from './holidays';
import { isNyTerminal, samePlace } from './place';
import { cacheDepartureLists, departuresOn, tripArrivalAt, tripTimeAt } from './schedule';
import { addDays, localYmd, parseYmd, zonedWallTime } from './time';
import { withRescueSchedule, type RescueSchedule } from './rescueSchedule';
import type { Dataset, Departure, Pattern, Stop } from './types';
import { walkCovers, walkM, type WalkTable } from './walks';

export interface RescueOption {
  dep: Departure;
  /** Where to board: the rider's stop, or the stop across the street. */
  boardStopId: string;
  acrossFromBoard: boolean;
  /** Where it gets off: home, or the stop across from home. */
  alightStopId: string;
  acrossFromHome: boolean;
  arrives: number;
  arrivesEstimated: boolean;
  /** The same route as the rider's usual bus. */
  sameLine: boolean;
  /** The rider's line's last listed trip home before tonight's overnight break in service. */
  lastOnLine: boolean;
  /** Set with lastOnLine on a printed timetable's holiday, whose own schedule is not printed. */
  lastUnconfirmed?: boolean;
  /** A route from the wider official schedule: scheduled only, with no live tracking in Dale. */
  wider?: boolean;
}

/** Distances are from the bus's drop-off stop to the rider's home stop. */
interface NearHomeDistance {
  straightLineM: number;
  walkM?: number;
  /** One or both stops were missing from the walking coverage. */
  straightLineFallback?: true;
}

export interface RescueNearHome extends RescueOption, NearHomeDistance {}

const nearDistanceM = (distance: NearHomeDistance) => distance.walkM ?? distance.straightLineM;

/** A way home with one change of bus at the same stop. Scheduled times only. */
export interface RescueTransfer {
  /** From the rider's stop (or across the street) to the change stop. */
  first: RescueOption;
  /** From the change stop to home (or across from it). */
  second: RescueOption;
  changeStopId: string;
  /** Time between arriving at the change stop and the second bus leaving it. */
  waitMs: number;
  arrives: number;
}

export type RescueLimitation = 'schedule_only' | 'routes_in_data_only' | 'no_walking_or_transfers' | 'printed_timepoints_only' | 'demo_schedule'
  | 'transfers_same_stop_only' | 'walk_straight_line_only' | 'wider_routes_missing' | 'wider_routes_loading';

/** What the caller knows about the wider official schedule. Absent: not asked for (printed or demo data). */
export type RescueWider = { state: 'loading' } | { state: 'ready'; schedule: RescueSchedule } | { state: 'missing'; reason: string };

export interface RescueDropoffs {
  stopIds: ReadonlySet<string>;
  visit: (option: RescueOption) => void;
}

export interface RescueResult {
  options: RescueOption[];
  /** Buses that stop near home (never at it), soonest first; empty when stop locations are unknown. */
  nearHome: RescueNearHome[];
  /** Trips with one change of bus that arrive before any direct bus, soonest first; empty without stop locations. */
  transfers: RescueTransfer[];
  /** Short names of the routes Dale's data has: the only ones searched. */
  routesSearched: string[];
  /** Short names of the searched routes that came from the wider official schedule. */
  widerRoutes: string[];
  /** Why the wider routes were not searched, when they were not. */
  widerMissing?: string;
  searchedUntil: number;
  limitations: RescueLimitation[];
}

/** Maximum distance from a drop-off to the home stop, in metres. */
export const NEAR_HOME_M = 800;
const NEAR_HOME_LIMIT = 4;
const byNumber = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

/** A change of bus needs at least this long, and is not offered with a longer wait than the maximum. */
export const MIN_CHANGE_MS = 3 * 60_000;
export const MAX_CHANGE_WAIT_MS = 45 * 60_000;
const TRANSFER_LIMIT = 3;

export const RESCUE_HORIZON_MS = 4 * 3600_000;
/** A gap this long with no bus on the line is the overnight break; the trip before it is the last tonight. */
export const OVERNIGHT_GAP_MS = 2 * 3600_000;
/** How far ahead to look for that break (it must start within this window, and be followed by a known trip). */
const LAST_SEARCH_MS = 20 * 3600_000;
const LAST_FOLLOWER_DAYS = 7;

/**
 * Scheduled options from `fromStopId` to `homeStopId` departing between `now` and the horizon, nearest
 * arrival first. `usualRouteId` marks same-line options, and the line's last listed trip home today is
 * kept even when later than the horizon or the limit, so a "last chance" is never hidden.
 */
export function rescueOptions(corridor: Dataset, fromStopId: string, homeStopId: string, now: number, usualRouteId?: string, limit = 6, horizonMs = RESCUE_HORIZON_MS, wider?: RescueWider, walkTable?: WalkTable, dropoffs?: RescueDropoffs): RescueResult {
  // A table measured to a shorter range than the near-home limit would hide reachable stops.
  const walks = walkTable && walkTable.maxM >= NEAR_HOME_M ? walkTable : undefined;
  const { ds, widerRouteIds } = withRescueSchedule(corridor, wider?.state === 'ready' ? wider.schedule : undefined);
  if (ds !== corridor) cacheDepartureLists(ds);
  const tz = ds.meta.timezone;
  const stop = (id: string) => byId(ds).stops.get(id);
  const from = stop(fromStopId);
  const home = stop(homeStopId);
  const walkable = hasCoordinates(home);
  const limitations: RescueLimitation[] = ['schedule_only', 'routes_in_data_only'];
  limitations.push(walkable ? 'transfers_same_stop_only' : 'no_walking_or_transfers');
  // A stop that moved since the walks were measured has no walk. The straight line then only picks and sorts nearby
  // stops; the screen shows no number for it (B10).
  const homeCovered = !!walks && walkCovers(walks, home);
  if (walkable && !homeCovered) limitations.push('walk_straight_line_only');
  if (ds.meta.transcribed) limitations.push('printed_timepoints_only');
  if (ds.meta.demo) limitations.push('demo_schedule');
  if (wider?.state === 'loading') limitations.push('wider_routes_loading');
  if (wider?.state === 'missing') limitations.push('wider_routes_missing');
  const routesSearched = [...new Set(ds.routes.map((r) => r.shortName))].sort(byNumber);
  const widerRoutes = [...new Set(ds.routes.filter((r) => widerRouteIds.has(r.id)).map((r) => r.shortName))].sort(byNumber);
  const until = now + horizonMs;
  const base = { routesSearched, widerRoutes, ...(wider?.state === 'missing' ? { widerMissing: wider.reason } : {}), searchedUntil: until, limitations };
  if (!from || !home) return { ...base, options: [], nearHome: [], transfers: [] };

  const boards = [from, twinOf(ds, from)].filter((s): s is NonNullable<typeof s> => !!s);
  const homes = [home, twinOf(ds, home)].filter((s): s is NonNullable<typeof s> => !!s);
  const nearStops = new Map<string, NearHomeDistance>();
  if (walkable) {
    for (const s of ds.stops) {
      if (homes.some((h) => samePlace(ds, h.id, s.id)) || !hasCoordinates(s)) continue;
      const straightLineM = Math.round(distanceM(home, s));
      const covered = homeCovered && walkCovers(walks!, s);
      const mappedM = covered ? walkM(walks!, s.id, home.id) : undefined;
      if (mappedM !== undefined) {
        if (mappedM <= NEAR_HOME_M) nearStops.set(s.id, { straightLineM, walkM: mappedM });
        continue;
      }
      // Both stops are covered and unmoved. The bounded table omits walks outside its range.
      if (covered) continue;
      if (straightLineM <= NEAR_HOME_M) {
        nearStops.set(s.id, { straightLineM, ...(walks ? { straightLineFallback: true } : {}) });
      }
    }
  }
  const today = localYmd(now, tz);
  const found = new Map<string, RescueOption>();
  const near = new Map<string, RescueNearHome>();
  const line = new Map<string, RescueOption>();

  // Just after midnight, a bus that left in the last minute is still on yesterday's list (Codex mutation tests).
  const graceDay = localYmd(now - 60_000, tz);
  const dates = [...(graceDay !== today ? [graceDay] : []), today, addDays(today, 1), addDays(today, 2)];
  const departing = new Map(boards.map(board => [board.id, dates
    .map(date => departuresOn(ds, { stopId: board.id, date }))] as const));
  for (const board of boards) {
    for (const list of departing.get(board.id)!) {
      for (const dep of list) {
        const ids = dep.pattern.stopIds;
        const inWindow = dep.departs >= now - 60_000 && dep.departs <= until;
        // A stop the pattern does not let riders off at (GTFS drop_off_type) is never a way home.
        const alightIndex = homeDropIndex(ds, dep.pattern, homes, dep.stopIndex + 1);
        if (alightIndex < 0 && (!inWindow || (!nearStops.size && !dropoffs?.stopIds.size))) continue;
        const ride = {
          dep, boardStopId: board.id, acrossFromBoard: board.id !== from.id,
          sameLine: dep.route.id === usualRouteId, lastOnLine: false,
          ...(widerRouteIds.has(dep.route.id) ? { wider: true } : {}),
        };
        if (inWindow && dropoffs?.stopIds.size) {
          for (let i = dep.stopIndex + 1; i < ids.length; i++) {
            const id = ids[i]!;
            if (!dropoffs.stopIds.has(id) || dep.pattern.noDropOff?.includes(i)) continue;
            const at = arrivalAt(ds, dep, i);
            if (at) dropoffs.visit({ ...ride, alightStopId: id, acrossFromHome: false, arrives: at.at, arrivesEstimated: at.estimated });
          }
        }
        if (alightIndex < 0) {
          if (!nearStops.size) continue;
          // Find the closest drop-off that the bus allows.
          let best = -1;
          ids.forEach((id, i) => {
            const distance = nearStops.get(id);
            if (distance && i > dep.stopIndex && !dep.pattern.noDropOff?.includes(i)
                && (best < 0 || nearDistanceM(distance) < nearDistanceM(nearStops.get(ids[best]!)!))) best = i;
          });
          const at = best < 0 ? undefined : arrivalAt(ds, dep, best);
          if (!at) continue;
          const option: RescueNearHome = {
            ...ride, alightStopId: ids[best]!, acrossFromHome: false,
            arrives: at.at, arrivesEstimated: at.estimated, ...nearStops.get(ids[best]!)!,
          };
          const prev = near.get(dep.tripInstanceId);
          if (!prev || (prev.acrossFromBoard && !option.acrossFromBoard)) near.set(dep.tripInstanceId, option);
          continue;
        }
        const at = arrivalAt(ds, dep, alightIndex);
        if (!at) continue;
        const option: RescueOption = {
          ...ride,
          alightStopId: ids[alightIndex]!, acrossFromHome: !samePlace(ds, ids[alightIndex]!, home.id),
          arrives: at.at, arrivesEstimated: at.estimated,
        };
        if (option.sameLine && dep.departs >= now - 60_000) {
          const prevLine = line.get(dep.tripInstanceId);
          if (!prevLine || (prevLine.acrossFromBoard && !option.acrossFromBoard)) line.set(dep.tripInstanceId, option);
        }
        if (!inWindow) continue;
        // One entry per trip: prefer boarding at the rider's own stop over the one across the street.
        const prev = found.get(dep.tripInstanceId);
        if (!prev || (prev.acrossFromBoard && !option.acrossFromBoard)) found.set(dep.tripInstanceId, option);
      }
    }
  }

  // The last trip tonight is the one before the first overnight break: two hours or more with no
  // bus on the line, followed by a known trip. No break found (service continues, or the data ends):
  // nothing is called the last.
  const onLine = [...line.values()].sort((a, b) => a.dep.departs - b.dep.departs);
  // The break must span 3 AM local time: a sparse line's evening gap, or an early first trip followed by
  // a morning gap, is not the overnight break.
  const threeAmAfter = (at: number) => {
    const date = localYmd(at, tz);
    const [y, m, d] = parseYmd(date);
    const same = zonedWallTime(y, m, d, 3, 0, tz);
    if (at < same) return same;
    const [y2, m2, d2] = parseYmd(addDays(date, 1));
    return zonedWallTime(y2, m2, d2, 3, 0, tz);
  };
  const overnight = threeAmAfter(now);
  const isCandidate = (o: RescueOption) => o.dep.departs <= now + LAST_SEARCH_MS && o.dep.departs < overnight;
  // Only extend the search if a candidate has no known follower in the ordinary departure lists.
  let laterDeparture: number | undefined;
  const final = onLine.at(-1);
  if (usualRouteId && final && isCandidate(final)) {
    for (let offset = 3; offset <= LAST_FOLLOWER_DAYS && laterDeparture === undefined; offset++) {
      const date = addDays(today, offset);
      for (const board of boards) {
        const next = departuresOn(ds, { stopId: board.id, date, routeIds: [usualRouteId] })
          .find(dep => homeDropIndex(ds, dep.pattern, homes, dep.stopIndex + 1) >= 0);
        if (next && (laterDeparture === undefined || next.departs < laterDeparture)) laterDeparture = next.departs;
      }
    }
  }
  const lastOnLine = onLine.find((o, i) => {
    const next = onLine[i + 1]?.dep.departs ?? laterDeparture;
    return isCandidate(o) && next !== undefined && next > overnight && next - o.dep.departs >= OVERNIGHT_GAP_MS;
  });

  let options = [...found.values()].sort((a, b) => a.arrives - b.arrives || a.dep.departs - b.dep.departs).slice(0, limit);
  if (lastOnLine) {
    // A printed timetable has no holiday schedules: on a listed holiday the last trip is unconfirmed.
    const unconfirmed = !!ds.meta.transcribed && (isNjtHoliday(lastOnLine.dep.serviceDate) || isNjtHoliday(localYmd(lastOnLine.dep.departs, tz)));
    const last = { ...lastOnLine, lastOnLine: true, ...(unconfirmed ? { lastUnconfirmed: true } : {}) };
    options = options.some((o) => o.dep.tripInstanceId === last.dep.tripInstanceId)
      ? options.map((o) => (o.dep.tripInstanceId === last.dep.tripInstanceId ? { ...o, lastOnLine: true, ...(unconfirmed ? { lastUnconfirmed: true } : {}) } : o))
      : [...options, last];
  }
  const nearHome = [...near.values()].filter((o) => !found.has(o.dep.tripInstanceId))
    .sort((a, b) => a.arrives - b.arrives || nearDistanceM(a) - nearDistanceM(b)).slice(0, NEAR_HOME_LIMIT);
  // One change of bus, only where stop locations are known (the official schedule), and only when it
  // gets home before every direct bus found.
  const firstDirect = Math.min(...[...found.values()].map((o) => o.arrives));
  // Every stop in a change (boarding, changing, getting off) must have a known location.
  const locatedIds = new Set(ds.stops.filter(hasCoordinates).map((s) => s.id));
  const transfers = walkable ? oneChange(ds, boards.filter(hasCoordinates), homes.filter(hasCoordinates), from.id, home.id, now, until, firstDirect, usualRouteId, widerRouteIds, locatedIds, departing)
    .filter((x) => x.arrives < firstDirect).slice(0, TRANSFER_LIMIT) : [];
  return { ...base, options, nearHome, transfers };
}

type StopRef = Pick<Stop, 'id' | 'terminal'>;

/** When the bus reaches stop `i`: NJ Transit's scheduled arrival where it gives one, else the departure time.
 *  A rider gets off on arrival, so a change of bus waits from then (Codex mutation tests). */
function arrivalAt(ds: Dataset, dep: Pick<Departure, 'tripId' | 'serviceDate'>, i: number): { at: number; estimated: boolean } | undefined {
  const trip = byId(ds).trips.get(dep.tripId);
  if (!trip || trip.times[i] === undefined) return undefined;
  return { at: tripArrivalAt(ds, trip, dep.serviceDate, i) ?? tripTimeAt(ds, trip, dep.serviceDate, i), estimated: trip.estimated?.includes(i) ?? false };
}

/** Keep the first ordinary home/twin call; a New York terminal uses its final allowed arrival call. */
// `allow` limits the calls that count, so an unusable later call never hides a usable earlier one.
function homeDropIndex(ds: Dataset, pattern: Pattern, homes: StopRef[], from: number, allow?: (stopId: string) => boolean): number {
  let found = -1;
  for (let i = from; i < pattern.stopIds.length; i++) {
    if (pattern.noDropOff?.includes(i) || (allow && !allow(pattern.stopIds[i]!)) || !homes.some(h => samePlace(ds, h.id, pattern.stopIds[i]!))) continue;
    found = i;
    if (!isNyTerminal(homes[0]?.terminal)) break;
  }
  return found;
}

/** Trips home with one change of bus at the same stop, soonest arrival first, one per second bus. */
// `beat` is the first direct arrival: a change that gets home at or after it is not worth offering.
function oneChange(ds: Dataset, boards: StopRef[], homes: StopRef[], fromId: string, homeId: string, now: number, until: number, beat: number,
  usualRouteId: string | undefined, widerRouteIds: Set<string>, locatedIds: Set<string>, departing: ReadonlyMap<string, Departure[][]>): RescueTransfer[] {
  const tz = ds.meta.timezone;
  const atHome = (id: string) => homes.some(h => samePlace(ds, h.id, id));
  const boardIds = new Set(boards.map((b) => b.id));
  // Stops where a bus that lets riders off at home can be boarded: the only useful places to change.
  const changeStops = new Map<string, Set<string>>(); // change stop -> patterns that go on from it to home
  const homePatterns = new Set<string>();
  for (const p of ds.patterns) {
    // The last stop at home that lets riders off, so a pattern through both twin home stops still counts.
    let h = -1;
    p.stopIds.forEach((id, i) => { if (atHome(id) && !p.noDropOff?.includes(i)) h = i; });
    if (h > 0) homePatterns.add(p.id);
    for (let i = 0; i < h; i++) {
      const id = p.stopIds[i]!;
      if (!p.noPickup?.includes(i) && !atHome(id) && !boardIds.has(id) && locatedIds.has(id)) {
        changeStops.set(id, (changeStops.get(id) ?? new Set()).add(p.id));
      }
    }
  }
  if (!changeStops.size) return [];
  // Per change stop and day: the buses that let riders off at home, with their arrival there, by departure time.
  const tripsByPattern = new Map<string, Dataset['trips']>();
  for (const x of ds.trips) {
    if (!homePatterns.has(x.patternId)) continue;
    const list = tripsByPattern.get(x.patternId);
    if (list) list.push(x); else tripsByPattern.set(x.patternId, [x]);
  }
  type Onward = { next: Departure; h: number; end: { at: number; estimated: boolean } };
  const timeAt = (d: Departure, i: number) => arrivalAt(ds, d, i);
  const cache = new Map<string, Onward[]>();
  const onward = (stopId: string, date: string) => {
    const key = `${stopId}|${date}`;
    let list = cache.get(key);
    if (!list) {
      list = [];
      // Only the trips that go on from this stop to home: searching just those keeps this fast.
      const trips = [...changeStops.get(stopId) ?? []].flatMap((id) => tripsByPattern.get(id) ?? []);
      for (const next of departuresOn({ ...ds, trips }, { stopId, date })) {
        // At a New York terminal, use the last allowed drop-off with a known location (#280).
        const h = homeDropIndex(ds, next.pattern, homes, next.stopIndex + 1, (id) => locatedIds.has(id));
        if (h < 0) continue;
        const end = timeAt(next, h);
        if (end) list.push({ next, h, end });
      }
      list.sort((a, b) => a.next.departs - b.next.departs);
      cache.set(key, list);
    }
    return list;
  };
  const tag = (dep: Departure) => ({ sameLine: dep.route.id === usualRouteId, lastOnLine: false, ...(widerRouteIds.has(dep.route.id) ? { wider: true } : {}) });
  const best = new Map<string, RescueTransfer>();
  for (const board of boards) {
    // Every list but the one two days out: the grace-minute list after midnight, today and tomorrow.
    for (const list of departing.get(board.id)!.slice(0, -1)) {
      for (const dep of list) {
        if (dep.departs < now - 60_000 || dep.departs > until || dep.departs >= beat) continue;
        const ids = dep.pattern.stopIds;
        // A bus that also reaches home can still be the first half of a change to a faster bus, changing
        // before home; the caller keeps a change only if it beats every direct bus.
        const homeAt = homeDropIndex(ds, dep.pattern, homes, dep.stopIndex + 1);
        ids.forEach((changeId, i) => {
          if (i <= dep.stopIndex || (homeAt >= 0 && i >= homeAt) || !changeStops.has(changeId) || dep.pattern.noDropOff?.includes(i)) return;
          const at = timeAt(dep, i);
          if (!at || at.at + MIN_CHANGE_MS >= beat) return;
          const dates = [...new Set([localYmd(at.at, tz), localYmd(at.at + MAX_CHANGE_WAIT_MS, tz)])];
          for (const d of dates) {
            const list = onward(changeId, d);
            // Skip to the first bus leaving at least MIN_CHANGE_MS after arrival (the list is sorted).
            let lo = 0, hi = list.length;
            while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid]!.next.departs - at.at < MIN_CHANGE_MS) lo = mid + 1; else hi = mid; }
            for (let k = lo; k < list.length; k++) {
              const { next, h, end } = list[k]!;
              const wait = next.departs - at.at;
              if (wait > MAX_CHANGE_WAIT_MS) break;
              if (next.tripId === dep.tripId || end.at >= beat) continue;
              const nIds = next.pattern.stopIds;
              const x: RescueTransfer = {
                first: { dep, boardStopId: board.id, acrossFromBoard: board.id !== fromId, alightStopId: changeId, acrossFromHome: false, arrives: at.at, arrivesEstimated: at.estimated, ...tag(dep) },
                second: { dep: next, boardStopId: changeId, acrossFromBoard: false, alightStopId: nIds[h]!, acrossFromHome: !samePlace(ds, nIds[h]!, homeId), arrives: end.at, arrivesEstimated: end.estimated, ...tag(next) },
                changeStopId: changeId, waitMs: wait, arrives: end.at,
              };
              // One row per second bus: prefer boarding at the rider's own stop, then the shorter wait.
              const prev = best.get(next.tripInstanceId);
              const better = !prev || (prev.first.acrossFromBoard && !x.first.acrossFromBoard)
                || (prev.first.acrossFromBoard === x.first.acrossFromBoard && x.waitMs < prev.waitMs);
              if (better) best.set(next.tripInstanceId, x);
            }
          }
        });
      }
    }
  }
  return [...best.values()].sort((a, b) => a.arrives - b.arrives || a.first.dep.departs - b.first.dep.departs);
}
