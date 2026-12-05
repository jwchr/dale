import { departuresOn, tripArrivalAt, tripStopTimes } from './schedule';
import { addDays, localYmd } from './time';
import type { Dataset, Departure, Route } from './types';

/** One Port Authority departure and the best place to get off for the target stop. All times are scheduled. */
export interface NjTonightRow {
  dep: Departure;
  dropStopId: string;
  /** Scheduled time at the stop to get off (epoch ms). */
  dropAt: number;
  /** True when dropAt is Dale's estimate between published stops, so the screen must label it. */
  dropEstimated: boolean;
  driveMeters: number;
  driveSeconds: number;
  /** dropAt plus the car time: when the rider would get to the target stop. */
  arrives: number;
}

/** A bus that comes this close by car gets the stop with the earliest arrival home; others get the closest stop (3 miles). */
export const NJ_TONIGHT_NEAR_METERS = 4828;

/** Buses leaving this long from now are considered: wide enough to fill the list even overnight (owner request, Dec 5, 2026). */
export const NJ_TONIGHT_WINDOW_MS = 12 * 3_600_000;

/** How many buses the screen lists, earliest arrival first (owner request, Dec 5, 2026: "the next 10 buses"). */
export const NJ_TONIGHT_COUNT = 10;

/**
 * Next scheduled departures from the Port Authority Bus Terminal whose trip later lets riders off at a stop in
 * `drive`. A trip that reaches a stop within `NJ_TONIGHT_NEAR_METERS` gets the one of those that gets the rider to the
 * target soonest; a trip that never comes that close gets its closest stop by car. Sorted by arrival, earliest first.
 * `graceMs` keeps a bus that just left (for "now"); pass 0 for a chosen leaving time so earlier buses never show.
 */
export function njTonightRows(ds: Dataset, drive: Readonly<Record<string, readonly [number, number]>>, now: number,
  windowMs = NJ_TONIGHT_WINDOW_MS, graceMs = 60_000): NjTonightRow[] {
  const pabt = new Set(ds.stops.filter(s => s.terminal === 'PABT').map(s => s.id));
  if (!pabt.size) return [];
  const today = localYmd(now, ds.meta.timezone);
  // Yesterday too: at 12:00 AM the one-minute grace still covers a bus that left at 11:59 PM.
  const tripsById = new Map(ds.trips.map(t => [t.id, t]));
  const deps = [addDays(today, -1), today, addDays(today, 1)].flatMap(date => departuresOn(ds, { date, stopIds: pabt }))
    .filter(d => d.departs >= now - graceMs && d.departs <= now + windowMs);
  const best = new Map<string, NjTonightRow>();
  for (const dep of deps) {
    const times = tripStopTimes(ds, dep), trip = tripsById.get(dep.tripId);
    let row: NjTonightRow | undefined;
    for (let i = dep.stopIndex + 1; i < dep.pattern.stopIds.length; i++) {
      const stopId = dep.pattern.stopIds[i]!;
      const d = drive[stopId];
      // Use the published arrival at the drop stop when there is one; trip.times holds departures (after any dwell).
      // With no published arrival the departure time stands in (the bus is there by then), labeled as Dale's estimate.
      const arrival = trip && tripArrivalAt(ds, trip, dep.serviceDate, i);
      const at = arrival ?? times[i]?.at, est = (times[i]?.estimated ?? false) || arrival === undefined;
      if (!d || at === undefined || dep.pattern.noDropOff?.includes(i)) continue;
      const arrives = at + d[1] * 1000, near = d[0] <= NJ_TONIGHT_NEAR_METERS;
      const better = !row ? true : near !== row.driveMeters <= NJ_TONIGHT_NEAR_METERS ? near
        : near ? arrives < row.arrives : d[0] < row.driveMeters || (d[0] === row.driveMeters && arrives < row.arrives);
      if (better) row = { dep, dropStopId: stopId, dropAt: at, dropEstimated: est, driveMeters: d[0], driveSeconds: d[1], arrives };
    }
    if (!row) continue;
    // A trip that calls at two terminal stops is listed once, from the stop it leaves first.
    const prev = best.get(dep.tripInstanceId);
    if (!prev || dep.departs < prev.dep.departs) best.set(dep.tripInstanceId, row);
  }
  return [...best.values()].sort((a, b) => a.arrives - b.arrives || a.dep.departs - b.dep.departs);
}

/**
 * What the screen shows: the first `NJ_TONIGHT_COUNT` buses on lines the rider has not unticked, and the line boxes
 * for those buses plus every line in `keep` still running in the window. `keep` holds the unticked lines and any line
 * the rider ticked again, so a box never vanishes under the rider's finger when its buses come after the first 10.
 */
export function njTonightShown(all: readonly NjTonightRow[], hidden: readonly string[], keep: readonly string[] = hidden): { rows: NjTonightRow[]; routes: Route[] } {
  const rows = all.filter(r => !hidden.includes(r.dep.route.id)).slice(0, NJ_TONIGHT_COUNT);
  const kept = all.filter(r => hidden.includes(r.dep.route.id) || keep.includes(r.dep.route.id));
  const routes = [...new Map([...rows, ...kept].map(r => [r.dep.route.id, r.dep.route])).values()]
    .sort((a, b) => a.shortName.localeCompare(b.shortName, 'en', { numeric: true }));
  return { rows, routes };
}

/**
 * How a departure's calendar date reads next to its time (dates are YYYYMMDD in Eastern time): undefined for today,
 * 'tomorrow' for the next calendar day, else the date itself. A bus that left in the last minute before midnight
 * still reads as today's.
 */
export function njLeavesDay(day: string, today: string): 'tomorrow' | string | undefined {
  return day <= today ? undefined : day === addDays(today, 1) ? 'tomorrow' : day;
}
