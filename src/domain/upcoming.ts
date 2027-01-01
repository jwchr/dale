import { departuresOn, nextDepartures, type DepartureQuery } from './schedule';
import { addDays, localYmd } from './time';
import type { Dataset, Departure } from './types';
import { requestFor, type DepartureEvidence, type DepartureRequest } from './liveDepartures';
import { ARRIVE_BY_WINDOW_MS } from './leaveBy';
const isUpcoming = (d: Departure, now: number) => d.departs >= now - 60_000;
/** `expresses`: the next expresses for the line under a list of locals; asked about live, never listed as rows. */
export interface UpcomingSet { ahead: Departure[]; candidates: Departure[]; expresses?: Departure[] }
/** Bounded two-hour lookback lets an officially delayed bus stay after its scheduled minute. */
export function upcomingCandidates(ds: Dataset, q: Omit<DepartureQuery, 'date'>, now: number, count: number): UpcomingSet {
  // Arrive-by looks six hours ahead, and at a busy stop that is more than 40 buses: with only 40 its "latest bus that gets you
  // there in time" was just the 40th, so it said to leave too early (Jan 1, 2027).
  const ahead = nextDepartures(ds, q, now, 400).filter((d, i) => i < 40 || d.departs <= now + ARRIVE_BY_WINDOW_MS), today = localYmd(now, ds.meta.timezone);
  if (!ds.meta.realtime || ds.meta.demo || ds.meta.transcribed) return { ahead, candidates: ahead.slice(0, count) };
  const past = [addDays(today, -1), today].flatMap(date => departuresOn(ds, { ...q, date }))
    .filter(d => d.departs >= now - 2 * 3600_000 && !isUpcoming(d, now)).slice(-10);
  return { ahead, candidates: [...ahead.slice(0, count + 2), ...past] };
}

/** Preserve the rider's commute order within each group before the batch is capped. */
export function upcomingRequests(ds: Dataset, commutes: readonly { set: UpcomingSet; leg?: { toStopId: string } }[], now: number): DepartureRequest[] {
  const ahead: DepartureRequest[] = [], past: DepartureRequest[] = [], expresses: DepartureRequest[] = [];
  for (const { set, leg } of commutes) {
    if (!leg) continue;
    for (const dep of set.candidates) {
      const group = isUpcoming(dep, now) ? ahead : past;
      group.push(requestFor(ds, dep, leg.toStopId));
    }
    // NJ Transit says nothing yet about a bus hours away.
    for (const dep of set.expresses ?? []) if (dep.departs <= now + 2 * 3600_000 && !set.candidates.some(d => d.tripInstanceId === dep.tripInstanceId)) expresses.push(requestFor(ds, dep, leg.toStopId));
  }
  return [...ahead, ...expresses, ...past];
}

export function selectUpcoming(set: UpcomingSet, evidence: (d: Departure) => DepartureEvidence | undefined, now: number, count: number): Departure[] {
  return set.candidates.filter(d => isUpcoming(d, now) || evidence(d)?.kind === 'live')
    .sort((a, b) => (evidence(a)?.boarding?.at ?? a.departs) - (evidence(b)?.boarding?.at ?? b.departs) || a.tripInstanceId.localeCompare(b.tripInstanceId))
    .slice(0, count);
}
