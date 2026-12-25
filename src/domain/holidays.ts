// NJ Transit's "Holiday Service Guide", printed on its bus timetables (route 165, issued 7/1/26): the days
// on which NJ Transit may run a different schedule. The printed timetable lists the days but not their
// times, so a dataset typed in from it can only warn on these days. A GTFS feed carries its own holiday calendar.
import { addDays, parseYmd, weekdayIndex } from './time';

const ymd = (y: number, m: number, d: number) => `${y}${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}`;

/** The n-th weekday `wd` (0 = Monday .. 6 = Sunday) of a month; n = -1 is the last one. */
function nthWeekday(y: number, m: number, wd: number, n: number): string {
  if (n > 0) {
    const first = ymd(y, m, 1);
    return addDays(first, ((wd - weekdayIndex(first) + 7) % 7) + 7 * (n - 1));
  }
  const last = addDays(m === 12 ? ymd(y + 1, 1, 1) : ymd(y, m + 1, 1), -1);
  return addDays(last, -((weekdayIndex(last) - wd + 7) % 7));
}

/** The last Friday strictly before a date. */
const fridayBefore = (d: string) => addDays(d, -((weekdayIndex(d) - 4 + 7) % 7 || 7));

/** Western Easter Sunday (anonymous Gregorian algorithm). */
function easter(y: number): string {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return ymd(y, Math.floor(n / 31), (n % 31) + 1);
}

const priority = { fridayBefore: 1, adjacent: 2, holiday: 3 } as const;
type HolidayEntry = [date: string, name: string, kind?: keyof typeof priority];

function holidayEntries(y: number): HolidayEntry[] {
  const memorial = nthWeekday(y, 5, 0, -1);
  const labor = nthWeekday(y, 9, 0, 1);
  const thanksgiving = nthWeekday(y, 11, 3, 4);
  return [
    [ymd(y, 1, 1), 'new-years-day'],
    [ymd(y, 1, 2), 'day-after-new-years', 'adjacent'],
    [nthWeekday(y, 1, 0, 3), 'mlk'],
    [nthWeekday(y, 2, 0, 3), 'presidents'],
    [addDays(easter(y), -2), 'good-friday'],
    [fridayBefore(memorial), 'friday-before-memorial', 'fridayBefore'],
    [memorial, 'memorial'],
    [ymd(y, 6, 19), 'juneteenth'],
    [fridayBefore(ymd(y, 7, 4)), 'friday-before-july-4', 'fridayBefore'],
    [ymd(y, 7, 3), 'july-3', 'adjacent'],
    [ymd(y, 7, 4), 'july-4'],
    [ymd(y, 7, 5), 'july-5', 'adjacent'],
    [fridayBefore(labor), 'friday-before-labor', 'fridayBefore'],
    [labor, 'labor'],
    [nthWeekday(y, 10, 0, 2), 'columbus'],
    [ymd(y, 11, 11), 'veterans'],
    [addDays(thanksgiving, -1), 'wed-before-thanksgiving', 'adjacent'],
    [thanksgiving, 'thanksgiving'],
    [addDays(thanksgiving, 1), 'black-friday', 'adjacent'],
    [fridayBefore(ymd(y, 12, 25)), 'friday-before-christmas', 'fridayBefore'],
    [ymd(y, 12, 24), 'christmas-eve', 'adjacent'],
    [ymd(y, 12, 25), 'christmas'],
    [ymd(y, 12, 26), 'day-after-christmas', 'adjacent'],
    [fridayBefore(ymd(y + 1, 1, 1)), 'friday-before-new-years', 'fridayBefore'],
    [ymd(y, 12, 31), 'new-years-eve', 'adjacent'],
  ];
}

/** Every day on NJ Transit's printed holiday list in calendar year `y`, as YYYYMMDD. */
export function njtHolidaysIn(y: number): string[] {
  return holidayEntries(y).map(([date]) => date);
}

/** One stable name per printed date. Later entries replace lower-priority names. */
export function njtNamedHolidaysIn(y: number): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  const entries = holidayEntries(y).sort((a, b) => priority[a[2] ?? 'holiday'] - priority[b[2] ?? 'holiday']);
  for (const [date, name] of entries) names.set(date, name);
  return names;
}

const datesByYear = new Map<number, Set<string>>();

/** Is this service date on NJ Transit's printed holiday list? */
export function isNjtHoliday(date: string): boolean {
  const year = parseYmd(date)[0];
  let dates = datesByYear.get(year);
  if (!dates) {
    dates = new Set(njtHolidaysIn(year));
    datesByYear.set(year, dates);
  }
  return dates.has(date);
}

/**
 * A holiday itself, not a day only listed because it is next to one. NJ Transit runs weekday-style service on
 * Christmas Eve and New Year's Eve (their file: 82% and 71% of trips at weekday times, 10% at Sunday times).
 * Christmas can also be "the Friday before New Year's"; it still counts as the holiday.
 */
export function isNjtHolidayItself(date: string): boolean {
  return holidayEntries(parseYmd(date)[0]).some(([d, , kind]) => d === date && kind === undefined);
}
