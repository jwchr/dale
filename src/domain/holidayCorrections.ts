import { byId } from './datasetIndex.ts';
import { isServiceActive } from './schedule';
import type { Dataset, ServiceCalendar } from './types';

/**
 * Days on which NJ Transit's schedule file disagrees with NJ Transit's own published holiday table: a garage left on
 * its normal weekday buses (`wrong`), or a line left out altogether (no `wrong`). Each entry only turns calendars that are
 * already in the file on or off, so no trip or time is ever made up. An entry does nothing once NJ Transit fixes the file or its day has passed; the tests use Christmas 2026 as their real example.
 */
export interface HolidayCorrection { date: string; wrong?: string; right: string; source: string }
export const HOLIDAY_CORRECTIONS: readonly HolidayCorrection[] = [
  // Every other garage switches to Sunday service on Christmas Day; the Oradell garage (127, 144, 162, 163, 164, 166,
  // 167T, 177X) was left on weekdays. The table lists 163, 164 and 166 as Sunday and 144, 162 and 177 as no service.
  { date: '20261225', wrong: 'ORADELL-614-WeekDay', right: 'ORADELL-614-Sunday',
    source: 'https://www.njtransit.com/bus-holiday-schedules/christmas-day-12252026' },
  // The Ironbound garage runs the 355 on Saturdays and the Meadowlands garage on Sundays. On New Year's Day the file has
  // Ironbound on Sunday and Meadowlands on Saturday service, so no 355 at all; the table lists the 355 as Saturday.
  { date: '20270101', right: 'IRONBOND-614-Saturday',
    source: 'https://www.njtransit.com/bus-holiday-schedules/new-years-day-112027' },
];

/** The routes with a trip on one of the calendars `on` picks. */
const linesOf = (ds: Dataset, on: (serviceId: string) => boolean) =>
  [...new Set(ds.trips.filter((t) => ds.calendars[t.serviceId] && on(t.serviceId)).map((t) => byId(ds).patterns.get(t.patternId)?.routeId))];

/** The schedule with those days put right. Returns the same object when nothing applies; never changes its input. */
export function withHolidayCorrections<T extends Dataset>(ds: T, corrections = HOLIDAY_CORRECTIONS): T {
  let calendars: Record<string, ServiceCalendar> | undefined;
  for (const { date, wrong, right } of corrections) {
    const now = calendars ?? ds.calendars, to = now[right], garage = right.split('-')[0] + '-';
    // Only the one wrong calendar may be running for this garage; anything else means NJ Transit changed the file.
    const running = Object.keys(now).filter((id) => id.startsWith(garage) && isServiceActive(now[id]!, date));
    if (!to || to.removed.includes(date) || running.join() !== (wrong ?? '')) continue;
    // A line that was left out is only put back while no garage runs it that day.
    if (!wrong && linesOf(ds, (id) => id !== right && isServiceActive(now[id]!, date)).some((r) => linesOf(ds, (id) => id === right).includes(r))) continue;
    const from = wrong ? now[wrong] : undefined;
    calendars = { ...now,
      ...(wrong && from ? { [wrong]: { ...from, added: from.added.filter((d) => d !== date), removed: [...from.removed, date] } } : {}),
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

/**
 * Days when NJ Transit's own systems named the wrong trips for a whole garage. On Christmas Day 2026 the Oradell garage
 * drove its Sunday buses, as the holiday table says, while the schedule file, the terminal board and the live feed all
 * named weekday trips. Measured against those, nearly every bus is missing and the rest are up to 47 minutes late, so
 * such a trip says nothing about ghost buses, lateness or arrival history. The bus itself still counts as seen.
 */
const WRONG_TRIP_NAMES: readonly { date: string; garage: string }[] = [{ date: '20261225', garage: 'ORADELL-' }];
export const tripNamesWrong = (serviceId: string, serviceDate: string): boolean =>
  WRONG_TRIP_NAMES.some(({ date, garage }) => date === serviceDate && serviceId.startsWith(garage));
/** True when a day leaves such trips out, so its counts are incomplete and must say so. */
export const hasWrongTripNames = (serviceDate: string): boolean => WRONG_TRIP_NAMES.some(({ date }) => date === serviceDate);
