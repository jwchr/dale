// NJ Transit's published holiday bus tables, read by hand from njtransit.com and typed in for Dale's covered lines
// only. The real-data check compares the schedule Dale shows with these. Add the next holiday's table when its page
// appears (the check fails a week before a holiday that has no entry); delete an entry once its day has passed.
export type ServiceKind = 'weekday' | 'saturday' | 'sunday' | 'none' | 'special';
export interface HolidayTable { source: string; lines: Partial<Record<ServiceKind, string>> }

export const HOLIDAY_TABLES: Readonly<Record<string, HolidayTable>> = {
  '20261225': { source: 'https://www.njtransit.com/bus-holiday-schedules/christmas-day-12252026', lines: {
    sunday: '127 128 154 156 158 159 160 161 163 164 165 166 167 168 171 175 178 182 186 188 190 191 192 195',
    none: '109 144 145 148 151 153 155 157 162 177 181 199 321 355' } },
  '20261231': { source: 'https://www.njtransit.com/bus-holiday-schedules/new-years-eve-12312026', lines: {
    weekday: '109 157 171 175 178 181 182 186 188', sunday: '355', none: '148 153',
    special: '127 128 144 145 151 154 155 156 158 159 160 161 162 163 164 165 166 167 168 177 190 191 192 195 199 321' } },
  '20270101': { source: 'https://www.njtransit.com/bus-holiday-schedules/new-years-day-112027', lines: {
    saturday: '127 128 154 156 158 159 160 161 163 164 165 166 167 168 171 175 178 181 182 186 188 190 191 192 195 355',
    none: '109 144 145 148 151 153 155 157 162 177 199 321' } },
};

/**
 * Buses knowingly filed under the wrong kind of day, as `date line`. On New Year's Eve 2026 the 355 runs its Sunday trips
 * on a one-day calendar it shares with lines on weekday service, so the calendar cannot say Sunday. Its "How sure are we?"
 * card finds little history that day; its times and live position are right. Putting it on the Sunday calendar would
 * cost the live position (see onlyByCorrection). Delete the entry when its day has passed.
 */
export const KNOWN_DAY_TYPES: readonly string[] = ['20261231 355'];
