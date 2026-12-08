import { validServiceDate } from './liveBus';
import { addDays, localHour, localYmd, parseYmd, zonedWallTime } from './time';

export const STATS_PATH = '/v1/stats';
export const STATS_ZONE = 'America/New_York';
export const STATS_REGIONS = ['nj', 'north', 'bergen', 'lines'] as const;
export const STATS_ROUTES = ['163', '164', '165', '166'] as const;
/** Routes Transit Trouble measures; 165T is a 165 short turn. Must equal TROUBLE_ROUTES in the Worker. */
export const YESTERDAY_ROUTES = ['163', '164', '165', '165T', '166'] as const;
/** A pause longer than this between bus GPS answers counts as missing data. */
export const STATS_GAP_MS = 120_000;
export const STATS_MAX_GAPS = 20;
export type StatsRegion = typeof STATS_REGIONS[number];
export type StatsRoute = typeof STATS_ROUTES[number];
export type YesterdayRouteId = typeof YESTERDAY_ROUTES[number];
export const statsDate = (ymd: string) => ymd.slice(0, 4) + '-' + ymd.slice(4, 6) + '-' + ymd.slice(6);
export function statsClock(at: number) {
  const hour = localHour(at, STATS_ZONE), ymd = localYmd(at, STATS_ZONE);
  return { day: statsDate(hour < 3 ? addDays(ymd, -1) : ymd), bucket: (hour + 21) % 24 };
}
/** True when day (YYYY-MM-DD) is the calendar date before now's Eastern date; from midnight to 3 AM the
 * newest finished Transit Trouble day is two calendar days back, so the page names its date instead. */
export const isCalendarYesterday = (day: string, now: number) => statsDate(addDays(localYmd(now, STATS_ZONE), -1)) === day;
/** The instant a service day starts: 3 AM Eastern on that date. */
export function statsDayStart(day: string) {
  const [y, m, d] = parseYmd(day.replaceAll('-', ''));
  return zonedWallTime(y, m, d, 3, 0, STATS_ZONE);
}
export interface StatsGap { from: number; to: number }

export interface RegionStats {
  now: number;
  /** Eastern clock hours in service-day order: 3 AM through 2 AM. Null means no answer. */
  hourly: (number | null)[];
  peak: { count: number; at: number | null };
  miles: number;
}
export interface LineStats { now: number; firstSeenAt: number | null; lastSeenAt: number | null }
export interface StatsSnapshot {
  statsVersion: 1;
  generatedAt: number;
  sourceAt: number | null;
  serviceDay: string;
  regions: Record<StatsRegion, RegionStats | null>;
  lines: Record<StatsRoute, LineStats>;
  /** Stretches of this service day with no bus GPS answer, oldest first. */
  gaps: StatsGap[];
  /** First counted answer after the latest short restart in this service day. */
  milesRestartAt: number | null;
  since: string | null;
}
interface DelayCounts { runsChecked: number; late5: number; late10: number }
export interface YesterdayRoute extends DelayCounts {
  worstDelayMs: number | null;
  rush: DelayCounts;
  normal: DelayCounts;
}
export interface YesterdayStats {
  date: string;
  /** Transit Trouble's coverage for that day was partial (some GPS polls missing). */
  partial: boolean;
  routes: Record<YesterdayRouteId, YesterdayRoute | null>;
}
export interface GhostStats {
  through: string;
  /** Your-lines trips on the `through` day with GPS that did not move or no GPS detected. */
  latest: number | null;
  week: { scheduled: number; moved: number; gpsNotMoved: number; boardNoGps: number; neither: number } | null;
  partial: boolean;
  /** Your-lines trips with no GPS detected on MISSING_THRESHOLD or more of their last 7 runs; no trip or stop IDs. */
  oftenMissing: OftenMissingTrip[] | null;
}
export interface OftenMissingTrip {
  route: YesterdayRouteId;
  /** The latest scheduled start, as an instant. */
  scheduledAt: number;
  /** Last stop name from the schedule, or null when it was not saved. */
  to: string | null;
  /** Oldest run first; true means no GPS was detected on that run. */
  runs: boolean[];
}
/** The page lists at most this many often-missing trips. */
export const STATS_OFTEN_MAX = 10;
export interface StatsRecords {
  /** Worst delay since Transit Trouble started counting on `since`. */
  worstDelay: { delayMs: number; since: string | null; sourceAt: number } | null;
  /** From complete days only. */
  busiestDay: { date: string; distinct: number } | null;
  mostMiles: { date: string; miles: number } | null;
  since: string;
}
export interface AvailableStats extends StatsSnapshot {
  sourceAt: number;
  since: string;
  yesterday: YesterdayStats | null;
  ghost: GhostStats | null;
  records: StatsRecords | null;
}
export type StatsResponse = AvailableStats | { statsVersion: 1; state: 'off' };

type Check = (v: unknown) => boolean;
const count: Check = v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const instant: Check = v => typeof v === 'number' && count(v) && v <= 8.64e15;
export const isStatsDate = (v: unknown): v is string => typeof v === 'string'
  && /^\d{4}-\d{2}-\d{2}$/.test(v) && validServiceDate(v.replaceAll('-', ''));
const maybe = (check: Check): Check => v => v === null || check(v);
const shape = (checks: Record<string, Check>): Check => v => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const row = v as Record<string, unknown>;
  const keys = Object.keys(checks);
  return Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key) && checks[key]!(row[key]));
};
const byKey = (keys: readonly string[], check: Check) => shape(Object.fromEntries(keys.map(key => [key, check])));
const region = shape({ now: count, hourly: v => Array.isArray(v) && v.length === 24 && Array.from(v).every(maybe(count)),
  peak: shape({ count, at: maybe(instant) }), miles: count });
const line = shape({ now: count, firstSeenAt: maybe(instant), lastSeenAt: maybe(instant) });
const snapshot = { statsVersion: (v: unknown) => v === 1, generatedAt: instant, sourceAt: instant, serviceDay: isStatsDate,
  regions: shape({ nj: region, north: maybe(region), bergen: maybe(region), lines: region }),
  lines: byKey(STATS_ROUTES, line), since: isStatsDate, milesRestartAt: maybe(instant),
  gaps: (v: unknown) => Array.isArray(v) && v.length <= STATS_MAX_GAPS && Array.from(v).every(shape({ from: instant, to: instant })) };
const delays = { runsChecked: count, late5: count, late10: count };
const delayGroup = shape(delays);
const yesterdayRoute = shape({ ...delays, worstDelayMs: maybe(count), rush: delayGroup, normal: delayGroup });
const yesterday = shape({ date: isStatsDate, partial: v => typeof v === 'boolean', routes: byKey(YESTERDAY_ROUTES, maybe(yesterdayRoute)) });
const oftenTrip = shape({ route: v => YESTERDAY_ROUTES.some(route => route === v), scheduledAt: instant,
  to: maybe(v => typeof v === 'string' && v.length > 0 && v.length <= 80),
  runs: v => Array.isArray(v) && v.length >= 1 && v.length <= 7 && Array.from(v).every(run => typeof run === 'boolean') });
const oftenList: Check = v => Array.isArray(v) && v.length <= STATS_OFTEN_MAX && Array.from(v).every(oftenTrip);
const ghost = shape({ through: isStatsDate, latest: maybe(count), partial: v => typeof v === 'boolean', oftenMissing: maybe(oftenList),
  week: maybe(shape({ scheduled: count, moved: count, gpsNotMoved: count, boardNoGps: count, neither: count })) });
const records = shape({ since: isStatsDate, worstDelay: maybe(shape({ delayMs: count, since: maybe(isStatsDate), sourceAt: instant })),
  busiestDay: maybe(shape({ date: isStatsDate, distinct: count })), mostMiles: maybe(shape({ date: isStatsDate, miles: count })) });
const available = shape({ ...snapshot, yesterday: maybe(yesterday), ghost: maybe(ghost), records: maybe(records) });
const off = shape({ statsVersion: snapshot.statsVersion, state: v => v === 'off' });

export function parseStats(value: unknown): StatsResponse | undefined {
  if (off(value)) return value as StatsResponse;
  // Older version-1 snapshots and checkpoints have no restart note.
  if (value && typeof value === 'object' && !Array.isArray(value) && !Object.hasOwn(value, 'milesRestartAt')) {
    value = { ...value, milesRestartAt: null };
  }
  if (!available(value)) return;
  const data = value as AvailableStats;
  if (data.sourceAt > data.generatedAt || data.since > data.serviceDay || statsClock(data.sourceAt).day !== data.serviceDay) return;
  let after = statsDayStart(data.serviceDay);
  if (data.milesRestartAt !== null && (data.milesRestartAt < after || data.milesRestartAt > data.sourceAt)) return;
  for (const gap of data.gaps) {
    if (gap.from < after || gap.to <= gap.from || gap.to > data.sourceAt) return;
    after = gap.to;
  }
  for (const r of Object.values(data.regions)) {
    if (r && (r.now > r.peak.count || (r.peak.at !== null && r.peak.at > data.sourceAt)
      || (r.peak.count > 0 && r.peak.at === null))) return;
  }
  for (const line of Object.values(data.lines)) {
    if (line.firstSeenAt === null || line.lastSeenAt === null) {
      if (line.firstSeenAt !== line.lastSeenAt || line.now > 0) return;
    } else if (line.firstSeenAt > line.lastSeenAt || line.lastSeenAt > data.sourceAt) return;
  }
  for (const route of Object.values(data.yesterday?.routes ?? {})) {
    if (route && [route, route.rush, route.normal].some(g => g.late10 > g.late5 || g.late5 > g.runsChecked)) return;
  }
  const week = data.ghost?.week;
  if (week && week.moved + week.gpsNotMoved + week.boardNoGps + week.neither > week.scheduled) return;
  return data;
}
