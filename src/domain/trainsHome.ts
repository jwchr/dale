import { distanceM } from './direction';
import { railTrips, SECAUCUS_NAME, type RailSchedule, type RailTrip } from './railSchedule';
import { PARK_AND_WALK, type NyNowWindow } from './nyNow';
import type { Drive, RoadPoint } from './roads';

export const PENN_NAME = 'New York Penn Station';
/** Port Authority to Penn on foot: 0.44 mile by the mapped streets, OpenStreetMap, Dec 26, 2026. */
export const PABT_TO_PENN = { minutes: 10, miles: 0.4 } as const;
/** A train counts as a way home only to a station this near the rider's stop. The straight line only picks the stations; it is never shown. */
const MAX_STATION_M = 8_000;
const MAX_STATIONS = 2;
const HORIZON_MS = 3 * 60 * 60_000;

export type HomeStation = { index: number; name: string; lat: number; lon: number };
export type TrainHome = RailTrip & { station: HomeStation };
export type TrainsHome = { state: 'none' | 'outside-timetable' } | { state: 'ok'; trains: TrainHome[] };

export function homeStations(schedule: RailSchedule, home: RoadPoint): HomeStation[] {
  return schedule.stations
    .map(({ name, lat, lon }, index) => ({ index, name, lat, lon, metres: distanceM(home, { lat, lon }) }))
    .filter(station => station.name !== PENN_NAME && station.name !== SECAUCUS_NAME && station.metres <= MAX_STATION_M)
    .sort((a, b) => a.metres - b.metres)
    .slice(0, MAX_STATIONS)
    .map(({ index, name, lat, lon }) => ({ index, name, lat, lon }));
}

/** The next trains from New York Penn to the stations nearest home, first home first, for a rider at the Port Authority at `now`. */
export function trainsHome(schedule: RailSchedule, stations: readonly HomeStation[], now: number, limit = 3): TrainsHome {
  const penn = schedule.stations.findIndex(station => station.name === PENN_NAME);
  if (penn < 0) return { state: 'none' };
  const trains: TrainHome[] = [];
  for (const station of stations) {
    const found = railTrips(schedule, { from: penn, to: station.index, at: now + PABT_TO_PENN.minutes * 60_000, horizonMs: HORIZON_MS, limit });
    if (found.state === 'outside-timetable') return { state: found.state };
    trains.push(...found.trips.map(trip => ({ ...trip, station })));
  }
  if (!trains.length) return { state: 'none' };
  // Two stations on one line get the same trains; each train is listed once, at the station nearer home (they come nearest first).
  const seen = new Set<string>();
  const once = trains.filter(train => {
    const key = `${train.departs}:${train.legs.map(leg => leg.trainNumber).join('>')}`;
    return !seen.has(key) && seen.add(key);
  });
  once.sort((a, b) => a.arrives - b.arrives || b.departs - a.departs);
  return { state: 'ok', trains: once.slice(0, limit) };
}

export type TrainToNy = RailTrip & { station: HomeStation; drive: Drive; leaveBy: number };
export type TrainsToNy = { state: 'none' | 'outside-timetable' } | { state: 'ok'; trains: TrainToNy[] };

/** Trains to New York Penn for a rider driving to one of `stations`; `drives` are the drives there, in the same order. */
export function trainsToNy(schedule: RailSchedule, stations: readonly HomeStation[], drives: readonly (Drive | undefined)[],
  window: Pick<NyNowWindow, 'mode' | 'start' | 'end'>, limit = 3): TrainsToNy {
  const penn = schedule.stations.findIndex(station => station.name === PENN_NAME);
  if (penn < 0) return { state: 'none' };
  // The same train from two stations is listed once, where the rider can leave latest.
  const best = new Map<string, TrainToNy>();
  for (const [i, station] of stations.entries()) {
    const drive = drives[i];
    if (!drive) continue;
    const toPlatform = Math.ceil(drive.seconds / 60) * 60_000 + PARK_AND_WALK;
    const at = window.start + toPlatform;
    if (at > window.end) continue;
    const found = railTrips(schedule, { from: station.index, to: penn, at, horizonMs: window.end - at, limit: 1_000 });
    if (found.state === 'outside-timetable') return { state: found.state };
    for (const trip of found.trips) {
      if (window.mode === 'arrive' && trip.arrives > window.end) continue;
      const key = `${trip.arrives}:${trip.legs.at(-1)!.trainNumber}`;
      const train = { ...trip, station, drive, leaveBy: trip.departs - toPlatform };
      const other = best.get(key);
      if (!other || train.leaveBy > other.leaveBy) best.set(key, train);
    }
  }
  if (!best.size) return { state: 'none' };
  const trains = [...best.values()].sort((a, b) => a.arrives - b.arrives || b.leaveBy - a.leaveBy);
  return { state: 'ok', trains: window.mode === 'arrive' ? trains.slice(-limit) : trains.slice(0, limit) };
}

/** Puts trains among rows already in their own order: each train goes before the first row that gets home later. */
export function amongRows<R, T>(rows: readonly R[], trains: readonly T[], rowAt: (row: R) => number, trainAt: (train: T) => number): ({ row: R } | { train: T })[] {
  const out: ({ row: R } | { train: T })[] = [];
  const waiting = [...trains].sort((a, b) => trainAt(a) - trainAt(b));
  for (const row of rows) {
    while (waiting.length && trainAt(waiting[0]!) < rowAt(row)) out.push({ train: waiting.shift()! });
    out.push({ row });
  }
  return [...out, ...waiting.map(train => ({ train }))];
}
