// NJ Transit's published holiday bus tables, read by hand from njtransit.com and typed in for Dale's covered lines
// only. The real-data check compares the schedule Dale shows with these. Add the next holiday's table when its page
// appears (the check fails a week before a holiday that has no entry); delete an entry once its day has passed.
export type ServiceKind = 'weekday' | 'saturday' | 'sunday' | 'none' | 'special';
export interface HolidayTable { source: string; lines: Partial<Record<ServiceKind, string>> }

export const HOLIDAY_TABLES: Readonly<Record<string, HolidayTable>> = {};

/** Buses knowingly filed under the wrong kind of day, as `date line`, each with its reason. Delete an entry when its day has passed. */
export const KNOWN_DAY_TYPES: readonly string[] = [];
