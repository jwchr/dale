import { comparableDates, type DayWeather } from '../src/domain/comparableDays';
import { isoDate } from '../src/domain/arrivalConfidence';
import { STATS_ZONE, TERMINAL_DAYS, TERMINAL_MIN_TRIPS, TERMINAL_PARTS, YESTERDAY_ROUTES, type TerminalPart, type TerminalStats } from '../src/domain/stats';
import { addDays, localYmd } from '../src/domain/time';
import type { Dataset } from '../src/domain/types';
import type { ArrivalDays } from './arrival-days';

const HOUR = 3600_000;
/** The same rush hours as Stats' other numbers (`transit-trouble-reducer.ts`). */
export const partOf = (schedMinute: number): TerminalPart =>
  schedMinute >= 360 && schedMinute < 600 ? 'morning' : schedMinute >= 960 && schedMinute < 1200 ? 'evening' : 'other';
/** The last stops in Port Authority of the trips toward New York. */
function lastStops(ds: Dataset): string[] {
  const pabt = new Set(ds.stops.filter(s => s.terminal === 'PABT').map(s => s.id));
  return [...new Set(ds.patterns.filter(p => p.directionId === 1).map(p => p.stopIds.at(-1)!).filter(id => pabt.has(id)))];
}
/** How late each line's weekday buses reached Port Authority. Undefined until a line has enough of them.
 *  Like the usual range, it counts ordinary days only: no holiday time, no day with a storm or flood warning, no day whose weather is not known. */
export function terminalStats(ds: Dataset, days: Pick<ArrivalDays, 'arrivalsAt'>, now: number, weatherOn: (serviceDate: string) => DayWeather): TerminalStats | undefined {
  // The last bus of a day is in by 8 AM the next morning, three hours late included, and counted within the hour after.
  const to = addDays(localYmd(now - 9 * HOUR, STATS_ZONE), -1), from = addDays(to, 1 - TERMINAL_DAYS), stops = lastStops(ds);
  const used = new Set<string>(), months = [...new Set([from.slice(0, 6), to.slice(0, 6)])], counts = comparableDates(weatherOn);
  const routes = {} as TerminalStats['routes'];
  for (const route of YESTERDAY_ROUTES) {
    const late: Record<TerminalPart, number[]> = { morning: [], evening: [], other: [] };
    days.arrivalsAt(route, 1, stops, months, (date, dayType, minute, seconds) => {
      if (date < from || date > to || dayType !== 'weekday' || !counts(date)) return;
      late[partOf(minute)].push(seconds);
      used.add(date);
    });
    routes[route] = Object.fromEntries(TERMINAL_PARTS.map(part => {
      const all = late[part].sort((a, b) => a - b);
      // An even number of buses has two middle ones: the figure is halfway between them, not the earlier one.
      const middle = (all[Math.floor((all.length - 1) / 2)]! + all[Math.floor(all.length / 2)]!) / 2;
      return [part, all.length < TERMINAL_MIN_TRIPS ? null : { trips: all.length, usual: Math.round(middle / 60) || 0 }];
    })) as TerminalStats['routes'][typeof route];
  }
  const dates = [...used].sort();
  if (!Object.values(routes).some(line => TERMINAL_PARTS.some(part => line[part]))) return;
  return { from: isoDate(dates[0]!), to: isoDate(dates.at(-1)!), days: dates.length, routes };
}
