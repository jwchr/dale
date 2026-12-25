import { byId } from './datasetIndex.ts';
import { isServiceActive } from './schedule';
import type { Dataset, ServiceCalendar } from './types';

/**
 * Days on which NJ Transit's schedule file runs a garage's normal weekday buses although NJ Transit's own published
 * holiday table says otherwise. Each entry only swaps two calendars that are already in the file, so no trip or time
 * is ever made up. An entry does nothing once NJ Transit fixes the file; delete it when its day has passed.
 */
export interface HolidayCorrection { date: string; wrong: string; right: string; source: string }
export const HOLIDAY_CORRECTIONS: readonly HolidayCorrection[] = [
  // Every other garage switches to Sunday service on Christmas Day; the Oradell garage (127, 144, 162, 163, 164, 166,
  // 167T, 177X) was left on weekdays. The table lists 163, 164 and 166 as Sunday and 144, 162 and 177 as no service.
  { date: '20261225', wrong: 'ORADELL-614-WeekDay', right: 'ORADELL-614-Sunday',
    source: 'https://www.njtransit.com/bus-holiday-schedules/christmas-day-12252026' },
];

/** The schedule with those days put right. Returns the same object when nothing applies; never changes its input. */
export function withHolidayCorrections<T extends Dataset>(ds: T, corrections = HOLIDAY_CORRECTIONS): T {
  let calendars: Record<string, ServiceCalendar> | undefined;
  for (const { date, wrong, right } of corrections) {
    const from = (calendars ?? ds.calendars)[wrong], to = (calendars ?? ds.calendars)[right];
    if (!from || !to || !isServiceActive(from, date) || isServiceActive(to, date) || to.removed.includes(date)) continue;
    calendars = { ...(calendars ?? ds.calendars),
      [wrong]: { ...from, added: from.added.filter((d) => d !== date), removed: [...from.removed, date] },
      [right]: { ...to, added: [...to.added, date], corrected: [...(to.corrected ?? []), date] } };
  }
  return calendars ? { ...ds, calendars } : ds;
}

/**
 * Whether this trip runs on this date only because of a correction. Dale's server still reads NJ Transit's file as it
 * is and refuses a whole request that names such a trip, so the app never asks for live data about one.
 */
export function onlyByCorrection(ds: Dataset, tripId: string, serviceDate: string): boolean {
  if (!Object.values(ds.calendars).some((c) => c.corrected?.includes(serviceDate))) return false;
  const trip = byId(ds).trips.get(tripId);
  return !!trip && !!ds.calendars[trip.serviceId]?.corrected?.includes(serviceDate);
}
