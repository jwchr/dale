import type { LiveTrainTimes } from './liveTrainTimes';
import { currentPathRow, type PathArrival } from './livePath';
import { PARK_AND_WALK, type NyNowWindow } from './nyNow';
import { railTrips, RAIL_TIME_ZONE, type RailSchedule, type RailTrip, type TrainRuns } from './railSchedule';
import type { Drive } from './roads';
import { localHour } from './time';
import type { HomeStation, LastLeg, TrainHome, TrainToNy } from './trainsHome';

const MINUTE = 60_000;
/** OpenStreetMap route, Dec 26, 2026: 1,057 m in 846 seconds, rounded to 0.7 mi and 15 min. */
export const PABT_TO_PATH = { walk: 15 * MINUTE, miles: 0.7 } as const;
/** Dale's saved PATH boards, Dec 17 to 23, 2026: via Hoboken medians 17.8 to 20.6 min, rounded up. */
export const VIA_HOBOKEN = 21 * MINUTE;
/** Same boards: 6.3 min from 33rd to Christopher plus 8.8 in reverse from Hoboken, rounded up. */
const TO_HOBOKEN = 16 * MINUTE;
/** Same boards: 11.9 to 14.7 min from Hoboken to 23rd, rounded to 15, plus 2 min to 33rd. */
export const TO_33RD = 17 * MINUTE;
/** Usual gaps from Dale's saved PATH boards, Dec 17 to 23, 2026, by New York wall-clock hour. */
const DAY_GAP = 10 * MINUTE, NIGHT_GAP = 30 * MINUTE;
/** Dale's margin, including the walk. No published NJ Transit minimum was found. */
export const HOBOKEN_CHANGE = 8 * MINUTE;
const HOME_HORIZON = 3 * 60 * MINUTE;

export function usualPathGap(at: number): number {
  const hour = localHour(at, RAIL_TIME_ZONE);
  return hour >= 6 && hour < 23 ? DAY_GAP : NIGHT_GAP;
}

export type PathTiming =
  | { kind: 'live'; expectedAt: number; ride: number; at: number }
  | { kind: 'usual'; gap: number };
export type PathHome = { train: TrainHome; leg: LastLeg; leaveBy: number; homeAt: number; path: PathTiming };
export type PathToNy = { train: TrainToNy; hobokenAt: number; arrivalAt: number; path: PathTiming };

function liveTiming(row: PathArrival, ride: number): Extract<PathTiming, { kind: 'live' }> {
  return { kind: 'live', expectedAt: row.expectedAt * 1_000, ride, at: row.at * 1_000 };
}

function usualHomeTiming(ready: number, departure: number) {
  const latest = departure - HOBOKEN_CHANGE - VIA_HOBOKEN;
  // Try the latest whole minute that allows the gap in effect upon reaching 33rd Street.
  // Around 11 PM, getting there just before the gap grows can still beat waiting overnight.
  for (let stationAt = latest - DAY_GAP; stationAt >= Math.max(ready, latest - NIGHT_GAP); stationAt -= MINUTE) {
    const gap = usualPathGap(stationAt);
    if (stationAt + gap <= latest) {
      return { leaveBy: stationAt - PABT_TO_PATH.walk, path: { kind: 'usual', gap } as const };
    }
  }
}

/** Timetable times only for the train: it leaves Hoboken 39 minutes or more after the walk to PATH starts, before NJ Transit gives it live ones. A cancellation can come hours ahead. */
export function pathHome(schedule: RailSchedule, stations: readonly HomeStation[], legs: ReadonlyMap<number, LastLeg>,
  now: number, rows: readonly PathArrival[], runs?: TrainRuns): PathHome | undefined {
  const hoboken = schedule.stations.findIndex(station => station.name === 'Hoboken');
  if (hoboken < 0) return;
  const ready = now + PABT_TO_PATH.walk;
  const live = rows.filter(row => row.station === '33S' && row.direction === 'NJ' && (row.target === 'HOB' || row.viaHoboken)
    && currentPathRow(row, now) && row.expectedAt * 1_000 >= ready)
    .map(row => liveTiming(row, row.viaHoboken ? VIA_HOBOKEN : TO_HOBOKEN))
    .sort((a, b) => b.expectedAt - a.expectedAt);
  let best: PathHome | undefined;
  for (const station of stations) {
    const leg = legs.get(station.index);
    if (!leg || station.index === hoboken) continue;
    const found = railTrips(schedule, { from: hoboken, to: station.index, at: ready, horizonMs: HOME_HORIZON,
      limit: Number.MAX_SAFE_INTEGER, directOnly: true, runs });
    if (found.state === 'outside-timetable') return;
    for (const train of found.trips) {
      const row = live.find(path => path.expectedAt + path.ride + HOBOKEN_CHANGE <= train.departs);
      const liveLeave = row ? row.expectedAt - PABT_TO_PATH.walk : -Infinity;
      const usual = usualHomeTiming(ready, train.departs);
      const timing = row && liveLeave >= (usual?.leaveBy ?? -Infinity) ? { leaveBy: liveLeave, path: row } : usual;
      if (!timing) continue;
      const homeAt = train.arrives + leg.minutes * MINUTE;
      if (!best || homeAt < best.homeAt || (homeAt === best.homeAt && train.departs > best.train.departs)) {
        best = { train: { ...train, station }, leg, ...timing, homeAt };
      }
    }
  }
  return best;
}

// A future "Leave at" window can start later than the clock used to judge the live board.
type PathWindow = Pick<NyNowWindow, 'mode' | 'start' | 'end'> & { now?: number };

export function pathToNy(schedule: RailSchedule, stations: readonly HomeStation[], drives: readonly (Drive | undefined)[],
  window: PathWindow, rows: readonly PathArrival[], liveTimes?: (train: RailTrip) => LiveTrainTimes, runs?: TrainRuns): PathToNy | undefined {
  const hoboken = schedule.stations.findIndex(station => station.name === 'Hoboken');
  if (hoboken < 0) return;
  const live = rows.filter(row => row.station === 'HOB' && row.direction === 'NY' && row.target === '33S'
    && currentPathRow(row, window.now ?? window.start)).map(row => liveTiming(row, TO_33RD))
    .sort((a, b) => a.expectedAt - b.expectedAt);
  let best: PathToNy | undefined;
  for (const [i, station] of stations.entries()) {
    const drive = drives[i];
    if (!drive || station.index === hoboken) continue;
    const toPlatform = Math.ceil(drive.seconds / 60) * MINUTE + PARK_AND_WALK;
    const at = window.start + toPlatform;
    if (at > window.end) continue;
    const found = railTrips(schedule, { from: station.index, to: hoboken, at, horizonMs: window.end - at,
      limit: Number.MAX_SAFE_INTEGER, directOnly: true, runs });
    if (found.state === 'outside-timetable') return;
    for (const train of found.trips) {
      const times = liveTimes?.(train);
      const leaveBy = (times?.boards ?? train.departs) - toPlatform;
      const hobokenAt = times ? times.arrives : train.arrives;
      if (hobokenAt === undefined || leaveBy < window.start) continue;
      const ready = hobokenAt + HOBOKEN_CHANGE;
      const row = live.find(path => path.expectedAt >= ready);
      const gap = usualPathGap(ready);
      const arrivalAt = (row?.expectedAt ?? ready + gap) + TO_33RD;
      if (window.mode === 'arrive' && (arrivalAt < window.start || arrivalAt > window.end)) continue;
      const order = best && (window.mode === 'arrive' ? best.train.leaveBy - leaveBy || arrivalAt - best.arrivalAt
        : arrivalAt - best.arrivalAt || best.train.leaveBy - leaveBy);
      if (order === undefined || order < 0) {
        best = { train: { ...train, station, drive, leaveBy }, hobokenAt, arrivalAt, path: row ?? { kind: 'usual', gap } };
      }
    }
  }
  return best;
}
