// Storm and flood days, left out of "How sure are we?" (docs/plans/2026-12-04-unusual-days.md, section 3). NWS's list of
// active alerts, which Dale saves every minute, holds only what is in force: a replaced, cancelled or expired message is
// not in it. So each minute asks whether a warning is in force now, and no warning is followed through its updates.
import type { DayWeather } from './comparableDays';
import { localYmd, parseYmd, zonedWallTime } from './time';

// NWS forecast zones and county UGCs, confirmed Dec 5, 2026 from https://api.weather.gov/zones.
export const STORM_FORECAST_ZONES = [
  'NJZ002', 'NJZ004', // West and East Passaic
  'NJZ006', // Hudson
  'NJZ103', 'NJZ104', // West and East Bergen
  'NJZ105', 'NJZ106', // West and East Essex
  'NYZ072', // Manhattan
] as const;
export const STORM_COUNTY_UGCS = [
  'NJC003', 'NJC013', 'NJC017', 'NJC031', 'NYC061', // Bergen, Essex, Hudson, Passaic, Manhattan
] as const;

const stormPlaces = new Set<string>([...STORM_FORECAST_ZONES, ...STORM_COUNTY_UGCS]);
const stormEvents = new Set([
  'Winter Storm Warning', 'Blizzard Warning', 'Ice Storm Warning',
  'Flood Warning', 'Flash Flood Warning', 'Coastal Flood Warning',
]);
const NY = 'America/New_York', QUARTER_MS = 15 * 60_000, FIRST_HOUR = 5;
/** Quarter hours from 5 AM to 10 PM. */
export const WEATHER_QUARTERS = 68;
/** Over an hour without a readable list may hide a warning. Three empty quarters can already be 74 minutes, so two is the most. */
const MAX_MISSING_QUARTERS = 2;

/** One service date. `quarters` has a 1 for each quarter hour with a readable list; `first` marks the day the saving began. */
export interface WeatherDay { v: 1; warnings: string[]; quarters: string; first?: true }

const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
/** NWS times always carry a zone. One without would be read in the computer's own zone, so it is unreadable. */
function time(value: unknown): number | undefined {
  const found = text(value);
  if (!found || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(found)) return;
  const at = Date.parse(found);
  return Number.isFinite(at) ? at : undefined;
}
/** A Flood Warning for one river gauge can run for weeks while the roads are open. With no code it counts as an area warning. */
function riverGauge(alert: Record<string, unknown>): boolean {
  const codes = (alert.parameters as { VTEC?: unknown } | null | undefined)?.VTEC;
  return alert.event === 'Flood Warning' && Array.isArray(codes) && codes.length > 0 && codes.every(code => /\.FL\.W\./.test(String(code)));
}

/** The storm warnings in force for our places right now. Undefined when the list, or a warning that matters, cannot be read. */
export function stormWarningsNow(list: unknown, now: number): string[] | undefined {
  const features = (list as { features?: unknown } | null | undefined)?.features;
  if (!Array.isArray(features)) return;
  const found = new Set<string>();
  for (const feature of features) {
    const alert = (feature as { properties?: Record<string, unknown> } | null)?.properties;
    if (!alert || typeof alert !== 'object') return;
    const event = text(alert.event), places = (alert.geocode as { UGC?: unknown } | null | undefined)?.UGC;
    if (event === undefined) return;
    if (!stormEvents.has(event) || alert.status !== 'Actual' || alert.messageType === 'Cancel' || riverGauge(alert)) continue;
    if (!Array.isArray(places)) return;
    if (!places.some(place => stormPlaces.has(String(place)))) continue;
    const start = time(alert.onset ?? alert.effective), end = time(alert.ends ?? alert.expires);
    if (start === undefined || end === undefined) return;
    if (start <= now && end > now) found.add(event);
  }
  return [...found].sort();
}

/** The date and quarter hour a moment belongs to; undefined before 5 AM and from 10 PM on. */
export function weatherQuarter(now: number): { date: string; quarter: number } | undefined {
  const date = localYmd(now, NY), [y, m, d] = parseYmd(date);
  const quarter = Math.floor((now - zonedWallTime(y, m, d, FIRST_HOUR, 0, NY)) / QUARTER_MS);
  return quarter >= 0 && quarter < WEATHER_QUARTERS ? { date, quarter } : undefined;
}

/** The date's row after one readable list. The same row comes back when nothing is new, so nothing has to be written. */
export function noteWeather(day: WeatherDay | undefined, quarter: number, warnings: readonly string[], first: boolean): WeatherDay {
  const before = day ?? { v: 1, warnings: [], quarters: '0'.repeat(WEATHER_QUARTERS), ...(first ? { first } : {}) };
  const added = warnings.filter(name => !before.warnings.includes(name));
  if (day && !added.length && day.quarters[quarter] === '1') return day;
  return { ...before, warnings: [...before.warnings, ...added].sort(), quarters: before.quarters.slice(0, quarter) + '1' + before.quarters.slice(quarter + 1) };
}

/** Left out once a warning was seen; clear only for a finished day that was watched all along. No row is never clear. */
export function weatherOf(serviceDate: string, day: WeatherDay | undefined, now: number): DayWeather {
  if (!day || day.v !== 1 || !Array.isArray(day.warnings) || !new RegExp(`^[01]{${WEATHER_QUARTERS}}$`).test(day.quarters)) return 'unknown';
  if (day.warnings.length) return 'left_out';
  const [y, m, d] = parseYmd(serviceDate);
  if (day.first || now < zonedWallTime(y, m, d, 22, 0, NY)) return 'unknown';
  return day.quarters.includes('0'.repeat(MAX_MISSING_QUARTERS + 1)) ? 'unknown' : 'clear';
}

/** `today`, the date of `now`, when a storm warning was seen today and the list is still being read (after 10 PM: was until then). */
export function stormDate(today: string, day: WeatherDay | undefined, now: number): string | undefined {
  if (!day?.warnings?.length) return;
  const quarter = weatherQuarter(now)?.quarter ?? WEATHER_QUARTERS - 1;
  return quarter - day.quarters.lastIndexOf('1') <= MAX_MISSING_QUARTERS + 1 ? today : undefined;
}
