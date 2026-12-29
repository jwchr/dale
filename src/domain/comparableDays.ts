// Which past days one "How sure are we?" question is compared with (docs/plans/2026-12-04-unusual-days.md, Jeff Dec 4, 2026):
// ordinary days with ordinary days, a holiday or Christmas week with the same days of past years, and storm days with nothing.
import type { DateRule } from './arrivalDays';
import { comparableKey, dayGroup, isPastSeasonMatch } from './dayGroup';

/** `unknown`: still under way, or Dale's saved weather warnings have a gap. Such a day is left out until it is settled. */
export type DayWeather = 'clear' | 'left_out' | 'unknown';

/**
 * Checked by hand Dec 27 and 29, 2026 in the Iowa State University archive of NWS warnings (mesonet.agron.iastate.edu/vtec), Upton
 * and Mount Holly offices: the dates with a storm or area flood warning for our places (`stormDays.ts`) between 5 AM and
 * 10 PM Eastern. Every other date from the first to the last is clear. Warnings for one river gauge do not count.
 */
export const CHECKED_WEATHER = { from: '20261108', to: '20261228', leftOut: ['20261126', '20261224', '20261225', '20261228'] } as const;
export function checkedWeather(serviceDate: string): DayWeather | undefined {
  if (serviceDate < CHECKED_WEATHER.from || serviceDate > CHECKED_WEATHER.to) return undefined;
  return (CHECKED_WEATHER.leftOut as readonly string[]).includes(serviceDate) ? 'left_out' : 'clear';
}

/** What a day is compared with, as the fixed key an answer carries. */
export const comparedWith = (serviceDate: string): string => comparableKey(dayGroup(serviceDate));
export const isOrdinaryDate = (serviceDate: string): boolean => dayGroup(serviceDate).kind === 'ordinary';

/** How many past seasons the counted dates come from. A date in early January belongs to the season before. */
export const seasonsIn = (serviceDates: Iterable<string>): number =>
  new Set([...serviceDates].map(date => { const group = dayGroup(date); return group.kind === 'ordinary' ? date.slice(0, 4) : String(group.season); })).size;

/** The dates that count. Without `asked`, or for an ordinary date, those are the ordinary days. */
export function comparableDates(weatherOn: (serviceDate: string) => DayWeather, asked?: string): DateRule {
  const target = asked === undefined ? undefined : dayGroup(asked);
  const known = new Map<string, boolean>();
  return date => {
    let counts = known.get(date);
    if (counts === undefined) {
      const group = dayGroup(date), alike = target && target.kind !== 'ordinary' ? isPastSeasonMatch(target, group) : group.kind === 'ordinary';
      known.set(date, counts = alike && weatherOn(date) === 'clear');
    }
    return counts;
  };
}
