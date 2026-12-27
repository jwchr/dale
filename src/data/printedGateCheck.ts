import { dayTypeOf } from '../domain/arrivalConfidence';
import { byId } from '../domain/datasetIndex';
import { withPrintedCheck, type GateAnswer } from '../domain/gate';
import { weekdayType } from '../domain/time';
import type { Dataset, Departure } from '../domain/types';
import { PRINTED_165_GATES, is165 } from './printed165Gates';

/** The kind of day and minute a bus's gate rules go by: a Sunday bus on a Friday Christmas follows the Sunday rules. */
export function gateServiceTime(ds: Dataset, dep: Departure) {
  const trip = byId(ds).trips.get(dep.tripId), calendar = trip && ds.calendars[trip.serviceId];
  return { minute: Math.round((trip?.times[dep.stopIndex] ?? 0) / 60), dayType: calendar ? dayTypeOf(calendar, dep.serviceDate) : weekdayType(dep.serviceDate) };
}

/** Flags a posted gate the printed schedule disagrees with (D112). One rule for every place that shows a posted gate.
 * The live schedule has no printed gates, so the 165's printed rules ride along only for this. */
export function checkPrintedGate(ds: Dataset, dep: Departure, answer: GateAnswer): GateAnswer {
  const printed = ds.publishedGates ?? (is165(ds.routes.find(r => r.id === dep.pattern.routeId)?.shortName) ? PRINTED_165_GATES : undefined);
  const { minute, dayType } = gateServiceTime(ds, dep);
  return withPrintedCheck(answer, printed, dep.pattern.variant ?? 'local', minute, dayType);
}
