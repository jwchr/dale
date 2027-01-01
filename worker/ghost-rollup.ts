import { dayTypeOf } from '../src/domain/arrivalConfidence';
import { distanceM } from '../src/domain/direction';
import { hasWrongTripNames, tripNamesWrong } from '../src/domain/holidayCorrections';
import { isNjtHoliday } from '../src/domain/holidays';
import { LIVE_MAX_AGE_MS, validVehicleId } from '../src/domain/liveBus';
import { isServiceActive, timeBaseOf } from '../src/domain/schedule';
import { serviceTimeToInstant } from '../src/domain/time';
import { tripInstanceId, type Dataset, type Stop } from '../src/domain/types';
import { CLOCK_SKEW_MS } from './normalize';

export const TROUBLE_ROUTES = ['163', '164', '165', '165T', '166'] as const;
export type TroubleRoute = typeof TROUBLE_ROUTES[number];
export const DAY_TYPES = ['weekday', 'saturday', 'sunday', 'holiday'] as const;
export const EASTERN = 'America/New_York';
export const isTroubleRoute = (value: unknown): value is TroubleRoute => TROUBLE_ROUTES.some(route => route === value);
export const MOVED_KM = 0.5;
/** When a trip has no bus, NJ Transit's feed puts its number on other buses for a minute or so, miles from its first stop.
 *  A bus is a trip's own only when it was seen this near the first stop, or travelled this far under the trip's number, in
 *  the window or after it: one that left late can still be in the tunnel's traffic when the window ends. On Dec 23, 27 and
 *  28, 2026 every bus that drove a trip and was first seen farther out than this travelled at least 2.4 km. */
export const OWN_KM = 1;
export const MISSING_THRESHOLD = 3;
export const MISSING_RUNS = 7;
const MINUTE = 60_000;
export const GHOST_BEFORE_MS = 10 * MINUTE;
export const GHOST_AFTER_MS = 30 * MINUTE;
const BOARD_TOLERANCE_MS = MINUTE;
export const GHOST_BUCKETS = ['moved', 'gpsNotMoved', 'boardNoGps', 'neither', 'gpsUnknown'] as const;
export type GhostBucket = typeof GHOST_BUCKETS[number];
export type TripKey = [route: TroubleRoute, direction: 0 | 1, firstStopId: string, lastStopId: string,
  serviceTime: string, dayType: typeof DAY_TYPES[number]];
export type BoardSighting = { stop: string; route: TroubleRoute; direction: 0 | 1 | null; scheduledAt: number; bus: string; seenAt: number };
export type Position = { lat: number; lon: number };
/** `stray` is kept until a bus proves to be the trip's own: how near and far it was over every report under the trip's
 *  number, in the window or not. */
type GpsVehicle = { inWindow: boolean; maxKm?: number; stray?: [nearKm: number, farKm: number]; boardFixes?: [at: number, km?: number][] };
export interface GhostTrip {
  key: TripKey;
  scheduledAt: number;
  endsAt: number;
  origin?: Position;
  stopNames: [string, string];
  boardStops: string[];
  boardBuses: string[];
  onBoard: boolean;
  gps?: { vehicles: Record<string, GpsVehicle>; firstFixAt: number; maxKm?: number };
  boardGps?: GhostTrip['gps'];
  secondGps?: GhostTrip['gps'];
}
export type GhostTrips = Record<string, GhostTrip>;
export type GhostBoardWindow = Pick<GhostTrip, 'scheduledAt' | 'boardBuses'>;
export type GhostCounts = Record<GhostBucket, number> & { scheduled: number };
export type GhostGroup = GhostCounts & { route: TroubleRoute; direction: 0 | 1 };
export type GhostRollup = { date: string; gpsCoverage: 'complete' | 'partial' | 'missing';
  /** 'partial' when a board sighting may have been lost (an index failure, or tracking that began too late), so a
   *  trip in 'neither' may really belong in 'boardNoGps' (CodeRabbit, #428). */
  boardCoverage: 'complete' | 'partial'; groups: GhostGroup[];
  secondFeedRuns?: number;
  trips: { key: TripKey; scheduledAt: number; bucket: GhostBucket; stopNames?: [string, string]; via?: 'busdv2' }[] };

/** Both sides of the private board-number join use the same trimmed ID (CodeRabbit, #428). */
export function ghostBusId(value: unknown): string | undefined {
  const id = typeof value === 'string' ? value.trim() : undefined;
  return validVehicleId(id) && id !== 'EMPTY' ? id : undefined;
}

export function position(lat: unknown, lon: unknown): Position | undefined {
  if (typeof lat === 'number' && typeof lon === 'number' && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return { lat, lon };
}

function ghostBoardStops(first: Stop) {
  const stops = [first.id];
  if (first.code && first.id !== first.code) stops.push(first.code);
  // The PABT DepartureVision board lists departures from PABT only.
  if (first.terminal === 'PABT') stops.push('PABT');
  return stops;
}

export function ghostOriginBoards(ds: Dataset) {
  const routes = new Set(ds.routes.filter(route => isTroubleRoute(route.shortName)).map(route => route.id));
  const origins = new Set(ds.patterns.filter(pattern => routes.has(pattern.routeId)).map(pattern => pattern.stopIds[0]));
  return new Set(ds.stops.filter(stop => origins.has(stop.id)).flatMap(ghostBoardStops));
}

export function ghostSchedule(ds: Dataset, date: string): GhostTrips {
  const routes = new Map(ds.routes.map(route => [route.id, route.shortName]));
  const patterns = new Map(ds.patterns.map(pattern => [pattern.id, pattern]));
  const stops = new Map(ds.stops.map(stop => [stop.id, stop]));
  const holiday = isNjtHoliday(date);
  const base = timeBaseOf(ds);
  const midnight = serviceTimeToInstant(date, 0, EASTERN, base);
  const result: GhostTrips = {};
  for (const trip of ds.trips) {
    const calendar = ds.calendars[trip.serviceId];
    if (!calendar || !isServiceActive(calendar, date) || tripNamesWrong(trip.serviceId, date)) continue;
    const pattern = patterns.get(trip.patternId), route = pattern && routes.get(pattern.routeId);
    if (!pattern || !isTroubleRoute(route) || (pattern.directionId !== 0 && pattern.directionId !== 1)) continue;
    const first = stops.get(pattern.stopIds[0]!), last = stops.get(pattern.stopIds.at(-1)!);
    const seconds = trip.times[0];
    if (!first || !last || seconds === undefined) continue;
    const lastSeconds = trip.times.at(-1) ?? seconds;
    const scheduledAt = base === 'gtfs' ? midnight + seconds * 1000 : serviceTimeToInstant(date, seconds, EASTERN, base);
    // GTFS service time, so 00:10 and 24:10 on one service date stay separate runs (hours can pass 24).
    // Seconds are added only when present, so 08:10:00 and 08:10:30 stay separate while saved HH:MM keys keep matching.
    const pad = (n: number) => String(n).padStart(2, '0');
    const serviceTime = `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}${seconds % 60 ? `:${pad(seconds % 60)}` : ''}`;
    result[tripInstanceId(trip.id, date)] = {
      key: [route, pattern.directionId, first.id, last.id, serviceTime, holiday ? 'holiday' : dayTypeOf(calendar, date)],
      scheduledAt, endsAt: base === 'gtfs' ? midnight + lastSeconds * 1000 : serviceTimeToInstant(date, lastSeconds, EASTERN, base),
      origin: position(first.lat, first.lon),
      stopNames: [first.name, last.name], boardStops: ghostBoardStops(first), boardBuses: [], onBoard: false,
    };
  }
  return result;
}

/** A first stop whose GPS place was corrected by less than this is the same stop: a bus counts as moved from 500 m. */
const SAME_ORIGIN_M = 100;
/** When another saved schedule plans other runs than this one for this date, as [from, to] around each run that differs: one only
 *  one of them has, or one with another trip ID, time or place. Everything the count reads from a run is compared; stop names are
 *  only shown. NJ Transit's new file normally repeats the day it comes on, but on Dec 31, 2026 it moved 24 late buses to other
 *  gates of the same terminal, and it gave 34 of the next day's runs new trip IDs. */
export function otherGhostRuns(trips: GhostTrips, ds: Dataset, date: string): [from: number, to: number][] {
  const other = ghostSchedule(ds, date);
  const same = (trip: GhostTrip, match: GhostTrip) => match.scheduledAt === trip.scheduledAt && match.endsAt === trip.endsAt
    && match.key.every((part, i) => i === 2 || part === trip.key[i]) && sameStart(trip, match)
    && (match.origin && trip.origin ? distanceM(match.origin, trip.origin) < SAME_ORIGIN_M : match.origin === trip.origin);
  const around = ({ scheduledAt, endsAt }: GhostTrip): [number, number] =>
    [scheduledAt - GHOST_BEFORE_MS - LIVE_MAX_AGE_MS, Math.max(endsAt, scheduledAt + GHOST_AFTER_MS) + LIVE_MAX_AGE_MS];
  return [...new Set([...Object.keys(trips), ...Object.keys(other)])].flatMap(id => {
    const trip = Object.hasOwn(trips, id) ? trips[id] : undefined, match = Object.hasOwn(other, id) ? other[id] : undefined;
    return trip && match && same(trip, match) ? [] : [trip, match].flatMap(run => run ? [around(run)] : []);
  });
}
/** The same first stop, or another gate of the same terminal: its boards are read for the terminal as a whole. */
function sameStart(a: GhostTrip, b: GhostTrip) {
  const [first, ...boards] = a.boardStops, [otherFirst, ...otherBoards] = b.boardStops;
  return boards.join() === otherBoards.join() && a.key[2] === first && b.key[2] === otherFirst && (first === otherFirst || boards.includes('PABT'));
}

export function matchGhostBoards(trips: GhostTrips, sightings: BoardSighting[]) {
  const byRouteMinute = new Map<string, GhostTrip[]>();
  let ambiguous = false;
  for (const trip of Object.values(trips)) {
    const key = `${trip.key[0]}|${Math.floor(trip.scheduledAt / MINUTE)}`;
    const group = byRouteMinute.get(key);
    if (group) group.push(trip);
    else byRouteMinute.set(key, [trip]);
  }
  for (const sighting of sightings) {
    const minute = Math.floor(sighting.scheduledAt / MINUTE);
    const candidates = [minute - 1, minute, minute + 1].flatMap(n => byRouteMinute.get(`${sighting.route}|${n}`) ?? []);
    const eligible = candidates.filter(trip => trip.boardStops.includes(sighting.stop)
      && (sighting.direction === null || sighting.direction === trip.key[1])
      && Math.abs(sighting.scheduledAt - trip.scheduledAt) <= BOARD_TOLERANCE_MS);
    // The closest scheduled time wins. A tie is ambiguous.
    const score = (trip: GhostTrip) => Math.abs(sighting.scheduledAt - trip.scheduledAt);
    eligible.sort((a, b) => score(a) - score(b));
    const [trip, second] = eligible;
    if (!trip) continue;
    if (second && score(trip) === score(second)) { ambiguous = true; continue; }
    trip.onBoard = true;
    if (sighting.bus && !trip.boardBuses.includes(sighting.bus)) trip.boardBuses.push(sighting.bus);
  }
  return !ambiguous;
}

export function ghostBucket(trip: Pick<GhostTrip, 'gps' | 'boardGps' | 'boardBuses' | 'onBoard' | 'origin'>): GhostBucket {
  // The departure board names a trip's bus itself, so a bus it named is the trip's own wherever it reports from.
  const reporting = [trip.gps, trip.boardGps].flatMap(gps => Object.entries(gps?.vehicles ?? {}))
    .flatMap(([bus, vehicle]) => vehicle.inWindow && (!vehicle.stray || trip.boardBuses.includes(bus.slice(1))) ? vehicle : []);
  if (reporting.length) {
    if (!trip.origin) return 'gpsUnknown';
    return reporting.some(vehicle => (vehicle.maxKm ?? 0) + Number.EPSILON >= MOVED_KM) ? 'moved' : 'gpsNotMoved';
  }
  return trip.onBoard ? 'boardNoGps' : 'neither';
}

function indexBoardWindows(trips: GhostTrips, adjacent: GhostBoardWindow[]) {
  const boardedBuses = new Map<string, { scheduledAt: number; trip?: GhostTrip }[]>();
  const index = (window: GhostBoardWindow, trip?: GhostTrip) => {
    const candidate = { scheduledAt: window.scheduledAt, trip };
    for (const bus of window.boardBuses) {
      const group = boardedBuses.get(bus);
      if (group) group.push(candidate);
      else boardedBuses.set(bus, [candidate]);
    }
  };
  for (const trip of Object.values(trips)) index(trip, trip);
  for (const window of adjacent) index(window);
  return boardedBuses;
}

const inWindow = ({ scheduledAt }: { scheduledAt: number }, at: number) =>
  at >= scheduledAt - GHOST_BEFORE_MS && at <= scheduledAt + GHOST_AFTER_MS;

/** Keep only board fixes still uniquely attributable to the same trip after a fresh join. */
export function reconcileGhostBoardGps(trips: GhostTrips, adjacent: GhostBoardWindow[] = []) {
  const boardedBuses = indexBoardWindows(trips, adjacent);
  for (const trip of Object.values(trips)) {
    const gps = trip.boardGps;
    if (!gps) continue;
    for (const [key, vehicle] of Object.entries(gps.vehicles)) {
      const windows = boardedBuses.get(key.slice(1)) ?? [];
      if (windows.some(window => window.trip === trip)) {
        const competitors = windows.filter(window => window.trip !== trip);
        if (vehicle.boardFixes) {
          const fixes = vehicle.boardFixes.filter(([at]) => !competitors.some(window => inWindow(window, at)));
          if (fixes.length === vehicle.boardFixes.length) continue;
          if (fixes.length) {
            vehicle.boardFixes = fixes;
            vehicle.maxKm = fixes.reduce<number | undefined>((max, [, km]) => km === undefined ? max : Math.max(max ?? 0, km), undefined);
            continue;
          }
        } else {
          // Older scratch only has a maximum. Keep it if every possible fix time is still unique.
          const overlaps = competitors.some(window => window.scheduledAt + GHOST_AFTER_MS >= gps.firstFixAt
            && window.scheduledAt - GHOST_BEFORE_MS <= trip.scheduledAt + GHOST_AFTER_MS);
          if (!overlaps) continue;
        }
      }
      delete gps.vehicles[key];
    }
    if (!Object.keys(gps.vehicles).length) delete trip.boardGps;
  }
}

/** One accumulator per scheduled trip. The index is rebuilt from private, checkpointed trip state. A stray bus is
 *  looked for only where reports are read for at least 30 minutes past the trip's window, so a late bus can show it was the
 *  trip's own: not for the night's last trips, and not in the second feed (`checkStray` false), read only to the window's end. */
export function ghostFixRecorder(trips: GhostTrips, adjacent: GhostBoardWindow[] = [], checkStray = true) {
  const lastTrip = Object.values(trips).reduce((last, trip) => Math.max(last, trip.scheduledAt), 0);
  const boardedBuses = indexBoardWindows(trips, adjacent);
  const record = (trip: GhostTrip, bus: string, at: number, fix: Position, evidence: 'gps' | 'boardGps') => {
    const km = trip.origin ? distanceM(trip.origin, fix) / 1000 : undefined;
    const gps = trip[evidence] ??= { vehicles: {}, firstFixAt: at, maxKm: km };
    const vehicle = gps.vehicles[':' + bus] ??= { inWindow: false,
      ...(evidence === 'boardGps' ? { boardFixes: [] } : checkStray && km !== undefined && trip.scheduledAt <= lastTrip - GHOST_AFTER_MS && { stray: [km, km] }) };
    // Movement counts only inside the -10/+30 minute window, as the plan defines it (CodeRabbit, #428).
    if (inWindow(trip, at)) {
      vehicle.inWindow = true;
      vehicle.boardFixes?.push(km === undefined ? [at] : [at, km]);
      if (km !== undefined) vehicle.maxKm = Math.max(vehicle.maxKm ?? 0, km);
    }
    if (km !== undefined && vehicle.stray) {
      const near = Math.min(vehicle.stray[0], km), far = Math.max(vehicle.stray[1], km);
      if (near < OWN_KM || far - near >= OWN_KM) delete vehicle.stray;
      else vehicle.stray = [near, far];
    }
    gps.firstFixAt = Math.min(gps.firstFixAt, at);
    if (km !== undefined) gps.maxKm = Math.max(gps.maxKm ?? 0, km);
  };
  return (row: Record<string, unknown>, received: number) => {
    const { observedAt: at, tripInstanceId: instance } = row, bus = ghostBusId(row.vehicleId);
    const fix = position(row.lat, row.lon);
    if (!fix || !bus || typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0
      || at > received + CLOCK_SKEW_MS || received - at > LIVE_MAX_AGE_MS) return;
    if (typeof instance === 'string' && instance) {
      const direct = Object.hasOwn(trips, instance) ? trips[instance] : undefined;
      if (direct) record(direct, bus, at, fix, 'gps');
    } else {
      // A board number alone identifies a run only when exactly one window contains the fix.
      const candidates = (boardedBuses.get(bus) ?? []).filter(candidate => inWindow(candidate, at));
      const current = candidates.find(candidate => candidate.trip)?.trip;
      if (!current) return;
      if (candidates.length > 1) return false;
      // A fix whose own feed names another route is not this board run, even on the same bus number.
      if (Array.isArray(row.routes) && !row.routes.includes(current.key[0])) return;
      if (typeof row.route === 'string' && row.route !== current.key[0]) return;
      record(current, bus, at, fix, 'boardGps');
    }
  };
}

export function makeGhostRollup(date: string, schedule: GhostTrips, gpsCoverage: GhostRollup['gpsCoverage'],
  boardCoverage: GhostRollup['boardCoverage'], version?: 2): GhostRollup {
  const groups: GhostGroup[] = TROUBLE_ROUTES.flatMap(route => ([0, 1] as const).map(direction =>
    ({ route, direction, moved: 0, gpsNotMoved: 0, boardNoGps: 0, neither: 0, gpsUnknown: 0, scheduled: 0 })));
  let secondFeedRuns = 0;
  const trips = Object.values(schedule).map(trip => {
    const [route, direction] = trip.key;
    const group = groups[TROUBLE_ROUTES.indexOf(route) * 2 + direction]!;
    let bucket = ghostBucket(trip);
    const standIn = version === 2 && !!trip.secondGps && (bucket === 'boardNoGps' || bucket === 'neither');
    if (standIn) { bucket = ghostBucket({ ...trip, gps: trip.secondGps, boardGps: undefined }); secondFeedRuns++; }
    group[bucket]++;
    group.scheduled++;
    return { key: trip.key, scheduledAt: trip.scheduledAt, bucket, ...(version === 2 && { stopNames: trip.stopNames }),
      ...(standIn && { via: 'busdv2' as const }) };
  });
  if (gpsCoverage === 'complete' && (hasWrongTripNames(date.replaceAll('-', '')) || trips.some(trip => trip.bucket === 'gpsUnknown'))) gpsCoverage = 'partial';
  return { date, gpsCoverage, boardCoverage, groups, trips, ...(version === 2 && { secondFeedRuns }) };
}

export type GhostRuns = Record<string, { key: TripKey; scheduledAt: number; stopNames?: [string, string]; runs: [string, boolean][] }>;
/** The rule that marks a run missed. A checkpoint saved under another rule is judged again from its archived rollups. */
export const GHOST_MISS_RULE = 3;
/** ruleSince is the first date judged under the rule; ruleThrough the last. An older Worker that added later days leaves ruleThrough behind. */
/** pending maps each run key erased by a restart to its newest erased run date, until it can no longer hide a miss. */
export type GhostRunsCheckpoint = { through: string | undefined; runs: GhostRuns; rule?: number; ruleSince?: string; ruleThrough?: string;
  pending?: Record<string, string> };
/** True when every saved run was judged under the current rule. */
export const ghostRunsCurrent = (checkpoint: GhostRunsCheckpoint) => checkpoint.rule === GHOST_MISS_RULE
  && checkpoint.ruleSince !== undefined && checkpoint.ruleThrough === checkpoint.through;

// No bus GPS, on the departure board or not: the same rule as the Stats headline (Jeff, Dec 23, 2026). A trip
// the board never listed has no other evidence, so a day with no GPS record at all is not a miss for it.
const ghostMissed = (bucket: GhostRollup['trips'][number]['bucket'], day: GhostRollup) =>
  bucket === 'boardNoGps' || (bucket === 'neither' && day.gpsCoverage !== 'missing');

/** Start the derived runs again under the current rule from date, remembering every key whose runs were erased. */
export function restartGhostRuns(checkpoint: GhostRunsCheckpoint, date: string) {
  const pending = { ...checkpoint.pending };
  for (const [id, group] of Object.entries(checkpoint.runs)) {
    const last = group.runs[0]?.[0];
    if (last) pending[id] = last; // Kept runs are always newer than an earlier restart's erased ones.
  }
  Object.assign(checkpoint, { runs: {}, rule: GHOST_MISS_RULE, ruleSince: date, pending });
}

/** An erased key stops mattering once its last MISSING_RUNS runs are all new, once too few places are left for erased
 * misses to flag it, or once its erased runs would have been retired before it ran again (or by now, if it has not run
 * again). A key its new runs already flag stays pending: its erased misses could still change the dates shown (Codex #528). */
export function settleGhostPending(checkpoint: GhostRunsCheckpoint, date: string) {
  for (const [id, last] of Object.entries(checkpoint.pending ?? {})) {
    const group = Object.hasOwn(checkpoint.runs, id) ? checkpoint.runs[id] : undefined;
    let key: unknown;
    try { key = JSON.parse(id); } catch { key = undefined; }
    // Only a well-formed non-holiday key gets the shorter window; anything else keeps the longer one.
    const holiday = !(Array.isArray(key) && typeof key[5] === 'string' && key[5] !== 'holiday');
    const firstNew = group?.runs.at(-1)?.[0] ?? date;
    const runs = group?.runs.length ?? 0, missed = group?.runs.filter(([, miss]) => miss).length ?? 0;
    // Erased runs fill at most the MISSING_RUNS - runs older places, so with this few new misses they cannot flag it.
    const decided = runs >= MISSING_RUNS || missed + (MISSING_RUNS - runs) < MISSING_THRESHOLD;
    if (decided || daysBetween(last, firstNew) > (holiday ? RETIRED_HOLIDAY_DAYS : RETIRED_DAYS)) delete checkpoint.pending![id];
  }
}

/** The run history holds every run the Often missing rule can still look at, for one route or for all of them.
 * A pending key that cannot be read counts against every route. */
export const ghostRunsComplete = (checkpoint: GhostRunsCheckpoint, route?: string) => ghostRunsCurrent(checkpoint)
  && !Object.keys(checkpoint.pending ?? {}).some(id => { const of = pendingRoute(id); return route === undefined || of === undefined || of === route; });
const pendingRoute = (id: string) => {
  try { const key: unknown = JSON.parse(id); return Array.isArray(key) && typeof key[0] === 'string' ? key[0] : undefined; } catch { return undefined; }
};

/** Add one finished service day. A recurring key contributes at most one run per date. */
export function appendGhostRuns(recent: GhostRuns, day: GhostRollup, stops?: ReadonlyMap<string, string>) {
  for (const trip of day.trips) {
    const key = JSON.stringify(trip.key);
    const prior = recent[key];
    if (prior && retired(prior, day.date)) delete recent[key];
    const group = recent[key] ??= { key: trip.key, scheduledAt: trip.scheduledAt, runs: [] };
    const sameDay = group.runs[0]?.[0] === day.date;
    const missed = ghostMissed(trip.bucket, day);
    if (sameDay) group.runs[0]![1] ||= missed;
    else {
      group.scheduledAt = trip.scheduledAt;
      const first = trip.stopNames?.[0] ?? stops?.get(trip.key[2]), last = trip.stopNames?.[1] ?? stops?.get(trip.key[3]);
      if (first && last) group.stopNames = [first, last];
      group.runs.unshift([day.date, missed]);
      if (group.runs.length > MISSING_RUNS) group.runs.pop();
    }
  }
  // Drop retired timetable keys so the saved runs stay small.
  for (const [id, group] of Object.entries(recent)) if (retired(group, day.date)) delete recent[id];
}

/** A key with no run for this many days is retired and dropped from the saved runs. */
export const RETIRED_DAYS = 35;
export const RETIRED_HOLIDAY_DAYS = 400;
const daysBetween = (from: string, to: string) => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
const retired = (group: GhostRuns[string], date: string) => {
  const newest = group.runs[0]?.[0];
  const keep = group.key[5] === 'holiday' ? RETIRED_HOLIDAY_DAYS : RETIRED_DAYS;
  return !newest || daysBetween(newest, date) > keep;
};

export function oftenMissingRuns(recent: GhostRuns, route: TroubleRoute, through?: string) {
  return Object.values(recent).flatMap(group => {
    const { key, scheduledAt, stopNames, runs } = group;
    if (key[0] !== route || (through && retired(group, through))) return [];
    const datesMissed = runs.filter(([, missed]) => missed).map(([date]) => date);
    return datesMissed.length >= MISSING_THRESHOLD ? [{ key, scheduledAt, datesMissed, ...(stopNames ? { stopNames } : {}) }] : [];
  });
}

export function oftenMissing(rollups: GhostRollup[], route: TroubleRoute) {
  const recent: GhostRuns = {};
  for (const day of [...rollups].sort((a, b) => a.date.localeCompare(b.date))) appendGhostRuns(recent, day);
  return oftenMissingRuns(recent, route);
}
