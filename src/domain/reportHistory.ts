import { byId } from './datasetIndex.ts';
// Personal arrival and crowding history (issue #57): the rider's own Bus Lock reports, kept on this
// phone across trips, summarised for the same scheduled bus (stop, route, scheduled time, kind of day).
// Past personal observations only: never shared, never official, never about today's bus, and never
// from the invented demo. No position is stored, only the stop and times the rider already chose.
import { reportId, type BusSession, type CapacityLevel, type RiderReportKind } from './busLock';
import type { Dataset, Departure, LockableDeparture } from './types';
import { isNjtHoliday, isNjtHolidayItself } from './holidays';
import { weekdayType, type WeekdayType } from './time';
import { tripTimeAt } from './schedule';

export type DayType = WeekdayType | 'holiday';

export interface PastReport {
  /** The Bus Lock session it came from (a local, ephemeral id), so one ride counts once. */
  session: string;
  routeId: string;
  stopId: string;
  /** Scheduled departure at that stop, in minutes after the service day's start (a 24:10 trip is 1450). */
  slot: number;
  dayType: DayType;
  /** Service date, YYYYMMDD. */
  date: string;
  kind: Exclude<RiderReportKind, 'boarded' | 'left'>;
  /** When the rider reported it, in whole minutes after the scheduled departure (negative = before). */
  atMin: number;
  capacity?: CapacityLevel;
  reportedAt: number;
  /** The report's fixed id (absent on reports saved before #455, whose identity is ride, kind and time). */
  id?: string;
}

export const HISTORY_KEY = 'arriba.history.v1';
export const HISTORY_CLEAR_KEY = 'arriba.history.clearedAt.v1';
export const MAX_HISTORY = 1000;
export const KEEP_DAYS = 180;
/** Most cleared report ids kept: far more than one history (MAX_HISTORY) plus the rides held at Clear. */
export const MAX_CLEARED_IDS = 2000;
const KINDS = new Set(['no_bus', 'arrived', 'passed_without_stopping', 'capacity']);
const LEVELS = new Set(['seats', 'standing', 'full']);

/** Only a holiday itself is its own kind of day: Christmas Eve and New Year's Eve run weekday-style service. */
export const historyDayType = (date: string): DayType => isNjtHolidayItself(date) ? 'holiday' : weekdayType(date);

/** The scheduled slot of a departure: its stop time in the trip, in minutes of the service day. */
export function slotOf(ds: Dataset, dep: LockableDeparture): number | undefined {
  if (dep.stopIndex === null) return;
  const seconds = byId(ds).trips.get(dep.tripId)?.times[dep.stopIndex];
  return typeof seconds === 'number' ? Math.round(seconds / 60) : undefined;
}

const valid = (x: unknown): x is PastReport => {
  if (!x || typeof x !== 'object') return false;
  const p = x as Record<string, unknown>;
  const str = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 80;
  const int = (v: unknown) => typeof v === 'number' && Number.isInteger(v);
  return str(p.session) && str(p.routeId) && str(p.stopId) && int(p.slot) && ['weekday', 'saturday', 'sunday', 'holiday'].includes(p.dayType as string)
    && typeof p.date === 'string' && /^\d{8}$/.test(p.date) && KINDS.has(p.kind as string) && int(p.atMin)
    && typeof p.reportedAt === 'number' && Number.isFinite(p.reportedAt)
    && (p.capacity === undefined || LEVELS.has(p.capacity as string)) && (p.kind !== 'capacity' || p.capacity !== undefined)
    && (p.id === undefined || (typeof p.id === 'string' && p.id.length > 0 && p.id.length <= 200));
};

// A report is one entry, by its fixed id; reports saved before #455 have the same identity from their ride, kind and time.
const keyOf = (p: PastReport) => p.id ?? `${p.session}|${p.kind}|${p.reportedAt}`;

/**
 * What Clear removed: the ids of the reports in history and in every ride still held then. Only reports are named, never a
 * time, so a clock change can neither bring cleared reports back nor hide reports made after Clear (Codex reviews of
 * #455). `at` is only the time a phone cleared at before #455.
 */
interface Cleared { at: number; ids: Set<string> }

function cleared(storage: Pick<Storage, 'getItem'> | undefined): Cleared {
  let raw: string | null | undefined;
  try { raw = storage?.getItem(HISTORY_CLEAR_KEY); } catch { return { at: Infinity, ids: new Set() }; }
  if (!raw) return { at: -Infinity, ids: new Set() };
  try {
    const v: unknown = JSON.parse(raw);
    // Phones cleared before #455 saved only the time.
    if (typeof v === 'number' && Number.isFinite(v)) return { at: v, ids: new Set() };
    const c = v as { at?: unknown; ids?: unknown } | null;
    if (c && typeof c === 'object' && Array.isArray(c.ids)) {
      return { at: typeof c.at === 'number' && Number.isFinite(c.at) ? c.at : -Infinity, ids: new Set(c.ids.filter((x): x is string => typeof x === 'string')) };
    }
  } catch { /* damaged: treated as never cleared, like damaged history */ }
  return { at: -Infinity, ids: new Set() };
}

const wasCleared = (p: PastReport, c: Cleared) => p.reportedAt <= c.at || c.ids.has(keyOf(p));

export function loadHistory(storage: Pick<Storage, 'getItem'> | undefined, now: number): PastReport[] {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(HISTORY_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    const cutoff = now - KEEP_DAYS * 86_400_000;
    const c = cleared(storage);
    return parsed.filter(valid).filter((p) => !wasCleared(p, c) && p.reportedAt >= cutoff && p.reportedAt <= now + 86_400_000);
  } catch { return []; }
}

function save(storage: Pick<Storage, 'setItem'> | undefined, list: PastReport[]): void {
  try { storage?.setItem(HISTORY_KEY, JSON.stringify(list.slice(-MAX_HISTORY))); } catch { /* not kept */ }
}

/** The session's reports as history entries (no_bus, arrived, passed, capacity); none for the demo. */
export function toPastReports(ds: Dataset, session: BusSession): PastReport[] {
  if (ds.meta.demo) return [];
  const dep = session.departure;
  // A printed timetable has no holiday schedules: a holiday's bus is not the usual weekday bus.
  if (ds.meta.transcribed && isNjtHoliday(dep.serviceDate)) return [];
  const trip = byId(ds).trips.get(dep.tripId);
  if (!trip) return [];
  return session.reports.filter(r => KINDS.has(r.kind)).flatMap(r => {
    // An explicit later-stop choice does not move older reports to the new stop's time slot.
    const slot = slotOf(ds, { ...dep, stopIndex: r.stopIndex });
    if (slot === undefined) return [];
    return [{
      session: session.id.slice(0, 80), routeId: dep.route.id, stopId: r.stopId, slot, dayType: historyDayType(dep.serviceDate), date: dep.serviceDate,
      kind: r.kind as PastReport['kind'], atMin: Math.floor((r.reportedAt - tripTimeAt(ds, trip, dep.serviceDate, r.stopIndex)) / 60_000),
      ...(r.capacity ? { capacity: r.capacity } : {}), reportedAt: r.reportedAt, id: reportId(r),
    }];
  });
}

/** True when two history lists hold the same reports with the same fields, so the screen can keep its current list. A
 *  clock correction changes a report's time without changing its id, so ids alone are not enough (Greptile review of #455). */
export function sameHistory(a: readonly PastReport[], b: readonly PastReport[]): boolean {
  return a.length === b.length && a.every((p, i) => JSON.stringify(p) === JSON.stringify(b[i]));
}

/** Adds the session's new reports to the phone's history (each once). Returns the stored list. */
export function recordSession(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined, ds: Dataset, session: BusSession, now: number): PastReport[] {
  const c = cleared(storage), cutoff = now - KEEP_DAYS * 86_400_000;
  // Two answers with one id (two crowding taps in the same clock tick) are one report: the later answer wins, in the ride
  // and in history alike (Codex review of #455).
  const fresh = new Map(toPastReports(ds, session).filter((p) => !wasCleared(p, c) && p.reportedAt > cutoff && p.reportedAt <= now).map(p => [keyOf(p), p]));
  const list = loadHistory(storage, now);
  if (!fresh.size) return list;
  let changed = false;
  const next = list.map((p) => {
    const f = fresh.get(keyOf(p));
    if (!f) return p;
    fresh.delete(keyOf(p));
    if (JSON.stringify(f) === JSON.stringify(p)) return p;
    changed = true; return f;
  });
  if (!fresh.size && !changed) return list;
  next.push(...fresh.values());
  save(storage, next);
  return next;
}

/** Ids of the held rides' reports made at or before `upTo`. A damaged saved ride or report is skipped, never thrown on, so
 *  opening the app or clearing history never fails on it (Codex review of #455). */
function heldReportIds(heldRides: readonly BusSession[], upTo = Infinity): string[] {
  return heldRides.flatMap((r) => (Array.isArray(r?.reports) ? r.reports : [])
    .filter((x) => x && typeof x === 'object' && typeof x.sessionId === 'string' && typeof x.kind === 'string' && Number.isFinite(x.reportedAt) && x.reportedAt <= upTo
      && (x.id === undefined || (typeof x.id === 'string' && x.id.length > 0)))
    .map(reportId));
}

/**
 * A Clear saved before #455 kept only the phone's time then. That time is turned into the ids of the reports it removed
 * (those in rides still held, made at or before it, on the same uncorrected clock), so a correction learned later can
 * never hide new reports made after the Clear (Codex review of #455). History itself was emptied by that Clear.
 */
function namePreviousClear(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined, heldRides: readonly BusSession[], now: number): void {
  const c = cleared(storage);
  if (!Number.isFinite(c.at)) return;
  const ids = [...c.ids, ...heldReportIds(heldRides, c.at)];
  try { storage?.setItem(HISTORY_CLEAR_KEY, JSON.stringify({ ids: freshIds(ids, now) })); } catch { /* the time keeps working as before */ }
}

/** Distinct cleared ids still inside history's 180 days (ids end in their report's first time; ones that do not parse are kept). */
function freshIds(ids: readonly string[], now: number): string[] {
  const cutoff = now - KEEP_DAYS * 86_400_000;
  return [...new Set(ids)].filter(id => { const t = Number(id.slice(id.lastIndexOf('|') + 1)); return !Number.isFinite(t) || t >= cutoff; }).slice(-MAX_CLEARED_IDS);
}

/** Rewrites the stored history without entries past the 180-day limit (or damaged ones). `heldRides` are the saved rides. */
export function pruneHistory(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined, now: number, heldRides: readonly BusSession[] = []): PastReport[] {
  namePreviousClear(storage, heldRides, now);
  const list = loadHistory(storage, now);
  try {
    const stored: unknown = JSON.parse(storage?.getItem(HISTORY_KEY) ?? '[]');
    if (Array.isArray(stored) && stored.length !== list.length) save(storage, list);
  } catch { save(storage, list); }
  return list;
}

/**
 * Clears the history. `heldRides` are the current and saved rides: their reports so far stay cleared by id, whatever
 * their times say after a clock change, while their later reports are kept. Earlier clears are kept too, so a ride another
 * tab still holds cannot bring back what an earlier Clear removed (Neon and Codex reviews of #455). Returns false if
 * storage failed.
 */
export function clearHistory(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined, heldRides: readonly BusSession[] = [], now = Date.now()): boolean {
  try {
    const before = cleared(storage);
    let stored: unknown = [];
    try { stored = JSON.parse(storage?.getItem(HISTORY_KEY) ?? '[]'); } catch { /* damaged history has nothing to name */ }
    // A Clear from before #455 is named by its reports too (see namePreviousClear); its time is not kept.
    const ids = [...before.ids, ...(Array.isArray(stored) ? stored.filter(valid).map(keyOf) : []), ...heldReportIds(heldRides)];
    // A report older than history keeps is never added back anyway, so its id need not be kept.
    // Save the boundary before removing history so a failure never claims success.
    storage?.setItem(HISTORY_CLEAR_KEY, JSON.stringify({ ids: freshIds(ids, now) }));
    storage?.removeItem(HISTORY_KEY);
    return true;
  } catch { return false; }
}

export interface HistorySummary {
  /** Distinct past rides with any report for this scheduled bus. */
  rides: number;
  firstDate: string;
  lastDate: string;
  arrived?: { count: number; medianMin: number; minMin: number; maxMin: number };
  passed: number;
  noBus: number;
  capacity: Record<CapacityLevel, number>;
}

/**
 * Past reports for the same scheduled bus as `dep` (same stop, route, scheduled minute and kind of
 * day) on earlier days: this run of the bus (its service date) and `excludeSession` are left out, so
 * today's reports never mix in. Undefined if none.
 */
export function summarize(ds: Dataset, history: readonly PastReport[], dep: Departure, excludeSession?: string): HistorySummary | undefined {
  const slot = slotOf(ds, dep);
  if (slot === undefined) return undefined;
  const stopId = dep.pattern.stopIds[dep.stopIndex];
  const dayType = historyDayType(dep.serviceDate);
  const same = history.filter((p) => p.session !== excludeSession && p.date !== dep.serviceDate && p.stopId === stopId && p.routeId === dep.route.id && p.slot === slot && historyDayType(p.date) === dayType);
  if (!same.length) return undefined;
  const sessions = (kind: PastReport['kind']) => new Set(same.filter((p) => p.kind === kind).map((p) => p.session));
  // One arrival per ride: the first one the rider reported.
  const firstArrival = new Map<string, number>();
  for (const p of same) if (p.kind === 'arrived' && !firstArrival.has(p.session)) firstArrival.set(p.session, p.atMin);
  const mins = [...firstArrival.values()].sort((a, b) => a - b);
  // One crowding answer per ride: the last one the rider gave.
  const lastCapacity = new Map<string, CapacityLevel>();
  // History is kept in the order reports were made, so a clock change never puts an older answer last (Codex, #455).
  for (const p of same) if (p.kind === 'capacity' && p.capacity) lastCapacity.set(p.session, p.capacity);
  const capacity: Record<CapacityLevel, number> = { seats: 0, standing: 0, full: 0 };
  for (const level of lastCapacity.values()) capacity[level]++;
  const dates = same.map((p) => p.date).sort();
  return {
    rides: new Set(same.map((p) => p.session)).size,
    firstDate: dates[0]!, lastDate: dates[dates.length - 1]!,
    ...(mins.length ? { arrived: { count: mins.length, medianMin: Math.round((mins[Math.floor((mins.length - 1) / 2)]! + mins[Math.floor(mins.length / 2)]!) / 2), minMin: mins[0]!, maxMin: mins[mins.length - 1]! } } : {}),
    passed: sessions('passed_without_stopping').size,
    noBus: sessions('no_bus').size,
    capacity,
  };
}
