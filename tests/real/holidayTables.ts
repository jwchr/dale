// NJ Transit's published holiday bus tables, read by hand from njtransit.com and typed in for Dale's covered lines
// only. The real-data check compares the schedule Dale shows with these. Add the next holiday's table when its page
// appears (the check fails a week before a holiday that has no entry); delete an entry once its day has passed.
export type ServiceKind = 'weekday' | 'saturday' | 'sunday' | 'none' | 'special';
export interface HolidayTable { source: string; lines: Partial<Record<ServiceKind, string>> }

export const HOLIDAY_TABLES: Readonly<Record<string, HolidayTable>> = {
  '20270101': { source: 'https://www.njtransit.com/bus-holiday-schedules/new-years-day-112027', lines: {
    saturday: '127 128 154 156 158 159 160 161 163 164 165 166 167 168 171 175 178 181 182 186 188 190 191 192 195 355',
    none: '109 144 145 148 151 153 155 157 162 177 199 321' } },
};

/** Buses knowingly filed under the wrong kind of day, as `date line`, each with its reason. Delete an entry when its day has passed. */
export const KNOWN_DAY_TYPES: readonly string[] = [];
