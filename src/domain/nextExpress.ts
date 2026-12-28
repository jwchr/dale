import type { DepartureEvidence } from './liveDepartures';
import { isTurnpikeExpress } from './routeDisplay';
import { departuresOn, type DepartureQuery } from './schedule';
import { addDays, localYmd } from './time';
import type { Dataset, Departure } from './types';

/** NJ Transit names an express on the bus's sign: "165T NEW YORK TURNPIKE EXP", "164X NEW YORK EXPRESS". */
export const isExpress = (d: Pick<Departure, 'route' | 'pattern'>) =>
  isTurnpikeExpress(d.route.shortName, d.pattern.headsign) || /\bexp(ress)?\b/i.test(d.pattern.headsign);

/** 165, 165T, 165P and 165R are one line to a rider. */
const line = (shortName: string) => /^\d+/.exec(shortName)?.[0] ?? shortName;

/** How far back an express due earlier may still be on its way, as for the listed buses, and how many of those are asked about. */
const LATE_MS = 2 * 3600_000, LATE_COUNT = 4;

/** The next few scheduled expresses the rider can still walk to, of the trip's own lines, between the same two stops, within the timetable's
 * seven days, after the last few due before that: one of those counts only while NJ Transit has it running late.
 * Kept apart from the listed buses: it never adds or replaces a row. */
export function upcomingExpresses(ds: Dataset, query: Omit<DepartureQuery, 'date'>, now: number, walkMin = 0, count = 3): Departure[] {
  const saved = new Set(query.routeIds), lines = new Set(ds.routes.filter(r => saved.has(r.id)).map(r => line(r.shortName)));
  const express = new Set(ds.patterns.filter(p => {
    const route = ds.routes.find(r => r.id === p.routeId);
    return route && (!saved.size || lines.has(line(route.shortName))) && isExpress({ route, pattern: p });
  }).map(p => p.routeId));
  if (!express.size) return [];
  const catchableAt = now + walkMin * 60_000, tz = ds.meta.timezone, last = addDays(localYmd(catchableAt, tz), 6);
  const late: Departure[] = [], ahead: Departure[] = [];
  for (let date = localYmd(now - LATE_MS, tz); date <= last && ahead.length < count; date = addDays(date, 1)) {
    for (const d of departuresOn(ds, { ...query, routeIds: [...express], date })) {
      if (d.departs >= now - LATE_MS && isExpress(d)) (d.departs < catchableAt ? late : ahead).push(d);
    }
  }
  return [...late.slice(-LATE_COUNT), ...ahead.slice(0, count)];
}

const NOT_COMING = new Set<DepartureEvidence['kind']>(['cancelled', 'passed', 'boarding-skipped', 'destination-skipped']);

/** The one express to name under a list of locals (D53, D135): nothing while a listed bus is already an express. */
export function nextExpress(expresses: readonly Departure[], shown: readonly Departure[], now: number, walkMin = 0,
  evidence: (d: Departure) => DepartureEvidence | undefined = () => undefined): Departure | undefined {
  const coming = (d: Departure) => !NOT_COMING.has(evidence(d)?.kind as DepartureEvidence['kind']);
  if (!shown.length || shown.some(d => isExpress(d) && coming(d))) return;
  // The next one to come, by NJ Transit's live time where there is one: a late express can fall behind the one after it.
  const boards = (d: Departure) => evidence(d)?.boarding?.at ?? d.departs;
  return expresses.filter(d => boards(d) >= now + walkMin * 60_000 && coming(d)).sort((a, b) => boards(a) - boards(b))[0];
}
