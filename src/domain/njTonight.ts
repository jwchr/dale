import { departuresOn, tripArrivalAt, tripStopTimes } from './schedule';
import { addDays, localYmd } from './time';
import type { Dataset, Departure } from './types';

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

/** Buses leaving this long from now are listed (late-night service is sparse). */
export const NJ_TONIGHT_WINDOW_MS = 4 * 3_600_000;

/**
 * Next scheduled departures from the Port Authority Bus Terminal whose trip later lets riders off at a stop in
 * `drive`, each with the drop stop that gets the rider to the target soonest. Sorted by that arrival, earliest first.
 */
export function njTonightRows(ds: Dataset, drive: Readonly<Record<string, readonly [number, number]>>, now: number,
  windowMs = NJ_TONIGHT_WINDOW_MS): NjTonightRow[] {
  const pabt = new Set(ds.stops.filter(s => s.terminal === 'PABT').map(s => s.id));
  if (!pabt.size) return [];
  const today = localYmd(now, ds.meta.timezone);
  // Yesterday too: at 12:00 AM the one-minute grace still covers a bus that left at 11:59 PM.
  const deps = [addDays(today, -1), today, addDays(today, 1)].flatMap(date => departuresOn(ds, { date, stopIds: pabt }))
    .filter(d => d.departs >= now - 60_000 && d.departs <= now + windowMs);
  const best = new Map<string, NjTonightRow>();
  for (const dep of deps) {
    const times = tripStopTimes(ds, dep), trip = ds.trips.find(t => t.id === dep.tripId);
    let row: NjTonightRow | undefined;
    for (let i = dep.stopIndex + 1; i < dep.pattern.stopIds.length; i++) {
      const stopId = dep.pattern.stopIds[i]!;
      const d = drive[stopId];
      // Use the published arrival at the drop stop when there is one; trip.times holds departures (after any dwell).
      const at = (trip && tripArrivalAt(ds, trip, dep.serviceDate, i)) ?? times[i]?.at, est = times[i]?.estimated ?? false;
      if (!d || at === undefined || dep.pattern.noDropOff?.includes(i)) continue;
      const arrives = at + d[1] * 1000;
      if (!row || arrives < row.arrives) row = { dep, dropStopId: stopId, dropAt: at, dropEstimated: est, driveMeters: d[0], driveSeconds: d[1], arrives };
    }
    if (!row) continue;
    // A trip that calls at two terminal stops is listed once, from the stop it leaves first.
    const prev = best.get(dep.tripInstanceId);
    if (!prev || dep.departs < prev.dep.departs) best.set(dep.tripInstanceId, row);
  }
  return [...best.values()].sort((a, b) => a.arrives - b.arrives || a.dep.departs - b.dep.departs);
}
