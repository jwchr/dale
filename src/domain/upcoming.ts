import { departuresOn, nextDepartures, type DepartureQuery } from './schedule';
import { addDays, localYmd } from './time';
import type { Dataset, Departure } from './types';
import { requestFor, type DepartureEvidence, type DepartureRequest } from './liveDepartures';
import { serverClockTime } from './phoneClock.ts';
const isUpcoming = (d: Departure, now: number) => d.departs >= now - 60_000;
export interface UpcomingSet { ahead: Departure[]; candidates: Departure[] }
/** Bounded two-hour lookback lets an officially delayed bus stay after its scheduled minute. */
export function upcomingCandidates(ds: Dataset, q: Omit<DepartureQuery, 'date'>, now: number, count: number): UpcomingSet {
  const ahead = nextDepartures(ds, q, now, 40), today = localYmd(now, ds.meta.timezone);
  if (!ds.meta.realtime || ds.meta.demo || ds.meta.transcribed) return { ahead, candidates: ahead.slice(0, count) };
  const past = [addDays(today, -1), today].flatMap(date => departuresOn(ds, { ...q, date }))
    .filter(d => d.departs >= now - 2 * 3600_000 && !isUpcoming(d, now)).slice(-10);
  return { ahead, candidates: [...ahead.slice(0, count + 2), ...past] };
}

/** Preserve the rider's commute order within each group before the batch is capped. */
export function upcomingRequests(ds: Dataset, commutes: readonly { set: UpcomingSet; leg?: { toStopId: string } }[], now: number): DepartureRequest[] {
  const ahead: DepartureRequest[] = [], past: DepartureRequest[] = [];
  for (const { set, leg } of commutes) {
    if (!leg) continue;
    for (const dep of set.candidates) {
      const group = isUpcoming(dep, now) ? ahead : past;
      group.push(requestFor(ds, dep, leg.toStopId));
    }
  }
  return [...ahead, ...past];
}

export function selectUpcoming(set: UpcomingSet, evidence: (d: Departure) => DepartureEvidence | undefined, now: number, count: number): Departure[] {
  const departureTime = (d: Departure) => {
    const live = evidence(d)?.boarding;
    return live ? serverClockTime(live.at, live.clockOffsetMs) : d.departs;
  };
  return set.candidates.filter(d => isUpcoming(d, now) || evidence(d)?.kind === 'live')
    .sort((a, b) => departureTime(a) - departureTime(b) || a.tripInstanceId.localeCompare(b.tripInstanceId))
    .slice(0, count);
}
