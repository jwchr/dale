import { validServiceDate } from './liveBus';
import { railLineByCode, railLines } from './railLines';
import { addDays, localHour, localYmd, parseYmd, zonedWallTime } from './time';

export const STATS_PATH = '/v1/stats';
// A CORS-safelisted Accept value lets older apps keep their exact bus-only response.
export const STATS_TRAINS_ACCEPT = 'application/json;profile=dale-train-stats';
/** Asks for the trains and, with them, how good NJ Transit's arrival estimates were. */
export const STATS_ESTIMATES_ACCEPT = 'application/json;profile=dale-estimate-stats';
/** Asks for all of that and how late buses really reached Port Authority. */
export const STATS_TERMINAL_ACCEPT = 'application/json;profile=dale-terminal-stats';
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
export const trainWeekStart = (day: string) => statsDate(addDays(day.replaceAll('-', ''), -6));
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
export type TrainPercentile = number | 'early' | 'over' | null;
export interface TrainLineStats {
  line: string;
  measured: number;
  notMeasured: number;
  cutShort: number;
  canceled: number;
  knownDays: number;
  allDays: number;
  onTimeShare: number | null;
  median: TrainPercentile;
  nineInTen: TrainPercentile;
  /** No known days, but at least one day with the all-zero readings of rule 7. */
  zeroOnly?: true;
}
interface TrainWindow {
  lines: TrainLineStats[];
  unknownLine: number;
}
export interface TrainStats {
  yesterday: TrainWindow & { date: string; partial: boolean };
  week: TrainWindow & { from: string; through: string; countedDays: number; partial: number };
}
export const trainLineTotal = ({ measured, notMeasured, cutShort, canceled }: TrainLineStats) =>
  measured + notMeasured + cutShort + canceled;
export function trainOnTimePercent(share: number) {
  if (share === 0 || share === 1) return share * 100;
  return Math.min(99, Math.max(1, Math.round(share * 100)));
}
/** What is checked on Stats: the arrivals NJ Transit said were this many minutes away. */
export const ESTIMATE_LEAD = 10;
/** Under this many checked arrivals a share is too rough to show. */
export const ESTIMATE_MIN_CHECKED = 100;
/** How many days, the newest one included, the longer score looks back. */
export const ESTIMATE_DAYS = 28;
export interface EstimateLine {
  checked: number;
  /** Of those, the arrivals within 3 minutes of what NJ Transit said, either way. */
  within3: number;
  /** The middle arrival in whole minutes, plus for later than it said; 0 is under a minute, 30 and -10 are that or more. */
  usual: number | null;
}
export interface EstimateStats {
  /** The newest scored day. */
  date: string;
  /** The first of the days in `recent`, and how many of them were scored. */
  from: string;
  days: number;
  routes: Record<YesterdayRouteId, { day: EstimateLine | null; recent: EstimateLine | null }>;
}
/** Weekday arrivals at Port Authority, by when the timetable has them there: 6 to 10 AM, 4 to 8 PM, and the rest of the day. */
export const TERMINAL_PARTS = ['morning', 'evening', 'other'] as const;
export type TerminalPart = typeof TERMINAL_PARTS[number];
/** How many days back the newest finished day these look, and the fewest trips a number may come from. */
export const TERMINAL_DAYS = 28, TERMINAL_MIN_TRIPS = 20;
export interface TerminalLine {
  trips: number;
  /** How late the middle one of them was, in whole minutes; early is negative. */
  usual: number;
}
export interface TerminalStats {
  from: string; to: string;
  /** The weekdays counted. Holidays and Christmas week run another way, so they are left out. */
  days: number;
  routes: Record<YesterdayRouteId, Record<TerminalPart, TerminalLine | null>>;
}
export interface AvailableStats extends StatsSnapshot {
  sourceAt: number;
  since: string;
  yesterday: YesterdayStats | null;
  ghost: GhostStats | null;
  records: StatsRecords | null;
  trains?: TrainStats;
  estimates?: EstimateStats;
  terminal?: TerminalStats;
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
const bounded = (min: number, max: number): Check => v => typeof v === 'number' && count(v) && v >= min && v <= max;
const percentile = (min: number, max: number) => maybe(v => v === 'early' || v === 'over' || bounded(min, max)(v));
const trainLineFields = { line: (v: unknown) => typeof v === 'string' && !!railLineByCode(v),
  measured: count, notMeasured: count, cutShort: count, canceled: count, knownDays: bounded(0, 7), allDays: bounded(1, 7),
  onTimeShare: maybe(v => typeof v === 'number' && v >= 0 && v <= 1), median: percentile(0, 120), nineInTen: percentile(1, 121) };
const trainLine = shape(trainLineFields);
const zeroOnlyLine = shape({ ...trainLineFields, zeroOnly: v => v === true });
const trainLines: Check = v => Array.isArray(v) && v.length <= railLines().length
  && Array.from(v).every(row => trainLine(row) || zeroOnlyLine(row));
const trainWindow = { lines: trainLines, unknownLine: count };
const trainsShape = shape({
  yesterday: shape({ ...trainWindow, date: isStatsDate, partial: v => typeof v === 'boolean' }),
  week: shape({ ...trainWindow, from: isStatsDate, through: isStatsDate, countedDays: bounded(1, 7), partial: bounded(0, 7) }),
});
function validTrainWindow(window: TrainWindow, days: number) {
  return new Set(window.lines.map(row => row.line)).size === window.lines.length && window.lines.every(row =>
    trainLineTotal(row) > 0 && row.allDays === days && row.knownDays <= row.allDays && (!row.zeroOnly || row.knownDays === 0)
    && (row.measured === 0 ? row.onTimeShare === null && row.median === null && row.nineInTen === null
      : row.knownDays > 0 && row.onTimeShare !== null && row.median !== null && row.nineInTen !== null));
}
function parseTrains(value: unknown): TrainStats | undefined {
  if (!trainsShape(value)) return;
  const trains = value as TrainStats, { yesterday, week } = trains;
  if (week.through !== yesterday.date || week.from !== trainWeekStart(week.through)
    || week.partial > week.countedDays || (yesterday.partial && week.partial === 0)
    || !validTrainWindow(yesterday, 1) || !validTrainWindow(week, week.countedDays)
    || (week.lines.length === 0 && week.unknownLine === 0)) return;
  return trains;
}
const estimateLine = shape({ checked: count, within3: count, usual: maybe(v => typeof v === 'number' && Number.isInteger(v) && v >= -10 && v <= 30) });
const estimatesShape = shape({ date: isStatsDate, from: isStatsDate, days: bounded(1, ESTIMATE_DAYS),
  routes: byKey(YESTERDAY_ROUTES, shape({ day: maybe(estimateLine), recent: maybe(estimateLine) })) });
function parseEstimates(value: unknown): EstimateStats | undefined {
  if (!estimatesShape(value)) return;
  const estimates = value as EstimateStats;
  const sound = (row: EstimateLine | null) => !row || (row.checked > 0 && row.within3 <= row.checked && row.usual !== null);
  if (estimates.from > estimates.date || !Object.values(estimates.routes).every(({ day, recent }) => sound(day) && sound(recent)
    && (!day || (recent !== null && recent.checked >= day.checked)))) return;
  return estimates;
}
const terminalLine = shape({ trips: v => count(v) && (v as number) >= TERMINAL_MIN_TRIPS, usual: v => typeof v === 'number' && Number.isInteger(v) && v >= -60 && v <= 180 });
const terminalShape = shape({ from: isStatsDate, to: isStatsDate, days: bounded(1, TERMINAL_DAYS),
  routes: byKey(YESTERDAY_ROUTES, shape(Object.fromEntries(TERMINAL_PARTS.map(part => [part, maybe(terminalLine)])))) });
function parseTerminal(value: unknown): TerminalStats | undefined {
  return terminalShape(value) && (value as TerminalStats).from <= (value as TerminalStats).to ? value as TerminalStats : undefined;
}
const available = shape({ ...snapshot, yesterday: maybe(yesterday), ghost: maybe(ghost), records: maybe(records) });
const off = shape({ statsVersion: snapshot.statsVersion, state: v => v === 'off' });

export function parseStats(value: unknown): StatsResponse | undefined {
  if (off(value)) return value as StatsResponse;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { trains: rawTrains, estimates: rawEstimates, terminal: rawTerminal, ...bus } = value as Record<string, unknown>;
  // Older version-1 snapshots and checkpoints have no restart note.
  if (!Object.hasOwn(bus, 'milesRestartAt')) bus.milesRestartAt = null;
  if (!available(bus)) return;
  const data = bus as unknown as AvailableStats;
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
  // Any part can be missing or wrong without costing the page its bus numbers.
  const trains = parseTrains(rawTrains), estimates = parseEstimates(rawEstimates), terminal = parseTerminal(rawTerminal);
  return { ...data, ...(trains && { trains }), ...(estimates && { estimates }), ...(terminal && { terminal }) };
}
