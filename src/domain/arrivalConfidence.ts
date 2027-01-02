import { byId } from './datasetIndex.ts';
// "How sure are we?" (#91): measured arrival patterns for one scheduled trip at one stop.
// Pure and deterministic. An arrival is the backtest's rule (`observedArrivals`): the first official sample whose
// explicit stop call says the bus is stopped at that stop; or, since NJ Transit never sends those, a stop pass
// estimated from the bus's own GPS (`gpsPasses`, docs/plans/2026-12-03-gps-arrivals.md). Nothing here keeps or returns vehicle
// IDs, coordinates, trip IDs or per-trip rows; a cell holds only counts, a service-date set and three records.
import { MIN_HISTORY, observedArrivals, type ObservedArrival } from './etaBacktest';
import { GPS_CONTINUITY_MS, MAX_GPS_CONTINUITY, gpsPasses, placeAgeOf, sooner, stopsKey, validFix, type GpsCarry, type GpsFix, type GpsPass } from './gpsArrivals';
import { hasLocations, onTripRun } from './tripProgress';
import { TERMINAL_ARRIVALS, terminalArrival, type TerminalCarry } from './terminalArrival';
import { tripNamesWrong } from './holidayCorrections';
import { isNjtHolidayItself } from './holidays';
import type { VehicleObservation } from './lock';
import { validServiceDate } from './liveBus';
import { isServiceActive, tripStopTimes, tripTimeAt } from './schedule';
import { weekdayType, type WeekdayType } from './time';
import type { Dataset, Departure, ServiceCalendar, Trip } from './types';
import { onCorridorLine } from './corridor';
import { comparedWith, isOrdinaryDate, seasonsIn } from './comparableDays';
import { dropIndex } from './place';

export type ServiceDayType = WeekdayType;
export const DAY_TYPES: readonly ServiceDayType[] = ['weekday', 'saturday', 'sunday'];
/** Same abstain rule as the backtest: fewer measured days than this and the answer is "insufficient". */
export const MIN_CONFIDENCE_SAMPLES = MIN_HISTORY;
/** One-minute buckets cover 10 minutes early through 19 minutes late; both ends have an overflow bucket. */
export const EARLY_LIMIT_MINUTES = -10, LATE_LIMIT_MINUTES = 20;
export const BUCKET_COUNT = LATE_LIMIT_MINUTES - EARLY_LIMIT_MINUTES + 2;
/** Farther from the schedule than this is far more likely a mismatched trip than a real arrival: excluded, counted. */
export const MAX_EARLY_SECONDS = 3600, MAX_LATE_SECONDS = 3 * 3600;
/** Service-date bit 0. Collection began November 8, 2026, so no real arrival is earlier. */
const DATE_EPOCH = Date.UTC(2026, 0, 1), DAY_MS = 86_400_000, MAX_DAY_INDEX = 40_000;

/** One aggregate: route, direction, stop, the scheduled minute of the service day (may pass 24:00) and day type. */
export interface ConfidenceKey { route: string; direction: 0 | 1; stopId: string; schedMinute: number; dayType: ServiceDayType }
/** One measured arrival, already matched to its scheduled time. Internal: never returned by the endpoint. */
export interface ArrivalEvent {
  key: ConfidenceKey; serviceDate: string; arrivedAt: number; delaySeconds: number; windowSeconds?: number; lateSeconds?: number;
  how?: ObservedArrival['how']; bracketMs?: number; arrivalDiffSeconds?: number;
  /** The trip's service, and the scheduled second of the minute, for the history kept by day (`arrivalDays.ts`). */
  serviceId?: string; schedSecond?: number;
}
/** [seconds vs schedule, YYYYMMDD service date, arrival epoch ms]. */
export type RecordTuple = [number, string, number];
export interface ConfidenceCell {
  /** BUCKET_COUNT counts: [0] earlier than 10 min early, [1..30] one minute each from -10 to 19, [31] 20+ late. */
  c: number[];
  /** Hex bitmap of service dates already counted (dedupe): bit i is DATE_EPOCH + i days. */
  d: string;
  f: string; l: string;
  /** Latest (worst), closest to schedule (best), earliest. Ties keep the earlier arrival, so order never matters. */
  w: RecordTuple; b: RecordTuple; e: RecordTuple;
  /** [arrivals with an earlier bounding sample, total seconds of those bounding windows]. */
  u: [number, number];
}
export interface ConfidenceRow { v: 1; cells: Record<string, ConfidenceCell> }
export const emptyRow = (): ConfidenceRow => ({ v: 1, cells: {} });
export const cellId = (key: ConfidenceKey) => `${key.schedMinute}|${key.stopId}`;
export const rowId = (key: ConfidenceKey) => ({ route: key.route, direction: key.direction, dayType: key.dayType, hour: Math.floor(key.schedMinute / 60) });

/** The service dates a cell counts, in order. */
export function datesOf(bits: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < bits.length * 4; i++) if (hasDay(bits, i)) out.push(new Date(DATE_EPOCH + i * DAY_MS).toISOString().slice(0, 10).replaceAll('-', ''));
  return out;
}
const dayIndex = (ymd: string) => (Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)) - DATE_EPOCH) / DAY_MS;
function hasDay(bits: string, i: number) {
  const at = i >> 2;
  return at < bits.length && ((parseInt(bits[at]!, 16) >> (i & 3)) & 1) === 1;
}
function withDay(bits: string, i: number) {
  const at = i >> 2, padded = bits.padEnd(at + 1, '0');
  return padded.slice(0, at) + (parseInt(padded[at]!, 16) | (1 << (i & 3))).toString(16) + padded.slice(at + 1);
}
export const bucketIndex = (delaySeconds: number) =>
  Math.min(BUCKET_COUNT - 1, Math.max(0, Math.floor(delaySeconds / 60) - EARLY_LIMIT_MINUTES + 1));

const calendarTypes = new WeakMap<ServiceCalendar, ServiceDayType | null>();
const typeOfWeekday = (i: number): ServiceDayType => (i < 5 ? 'weekday' : i === 5 ? 'saturday' : 'sunday');
/**
 * The day type as the schedule defines it: the trip's own service calendar. Weekly flags that are all Monday-Friday,
 * only Saturday or only Sunday decide it. A dates-only calendar (NJ Transit's feed style) takes the type of a strict
 * majority of its dates; one made only of NJ Transit holidays is Sunday-holiday service, except New Year's Day, which
 * runs Saturday service (njtransit.com/bus-holiday-schedules/new-years-day-112027). The days around a holiday
 * (Christmas Eve, New Year's Eve) are not holidays here: they keep their own weekday. Otherwise the service date's
 * own weekday decides.
 */
export function dayTypeOf(calendar: ServiceCalendar, serviceDate: string): ServiceDayType {
  let type = calendarTypes.get(calendar);
  if (type === undefined) {
    type = null;
    const flagged = calendar.days.map((on, i) => (on ? typeOfWeekday(i) : null)).filter((t): t is ServiceDayType => t !== null);
    if (flagged.length) type = flagged.every((t) => t === flagged[0]) ? flagged[0]! : null;
    else if (calendar.added.length) {
      if (calendar.added.every((d) => d.endsWith('0101'))) type = 'saturday';
      else if (calendar.added.every(isNjtHolidayItself)) type = 'sunday';
      else {
        const tally = new Map<ServiceDayType, number>();
        for (const date of calendar.added) { const t = weekdayType(date); tally.set(t, (tally.get(t) ?? 0) + 1); }
        for (const [t, n] of tally) if (n * 2 > calendar.added.length) type = t;
      }
    }
    calendarTypes.set(calendar, type);
  }
  return type ?? weekdayType(serviceDate);
}

/** What one counted arrival is. The old value stays accepted: the Pages app and the Worker deploy separately. */
export const CONFIDENCE_MEASUREMENT = 'stop-sample-or-gps-estimate' as const;
const MEASUREMENTS: readonly string[] = ['first-official-stopped-at-sample', CONFIDENCE_MEASUREMENT];
export type ConfidenceMeasurement = 'first-official-stopped-at-sample' | typeof CONFIDENCE_MEASUREMENT;

/** The trip's calendar when it ran on that service date under its own name; what nobody ran is never counted. */
export function ranOn(ds: Dataset, trip: Trip, serviceDate: string): ServiceCalendar | undefined {
  const calendar = ds.calendars[trip.serviceId];
  return calendar && isServiceActive(calendar, serviceDate) && !tripNamesWrong(trip.serviceId, serviceDate) ? calendar : undefined;
}
/** NJ Transit's own scheduled second of the service day at a stop. Undefined when it is missing or Dale's estimate. */
export function officialSeconds(trip: Trip, stopIndex: number): number | undefined {
  const seconds = trip.times[stopIndex];
  return seconds !== undefined && Number.isSafeInteger(seconds) && seconds >= 0 && seconds < 48 * 3600 && !trip.estimated?.includes(stopIndex) ? seconds : undefined;
}

export type SkipReason = 'unknown-trip' | 'outside-corridor' | 'stop-mismatch' | 'inactive-date' | 'estimated-time' | 'implausible-delay';
type ArrivalObserver = (event: ArrivalEvent, observation: ObservedArrival, scheduledAt: number) => void;
type PassObserver = (event: ArrivalEvent, observation: ObservedArrival, scheduledAt: number, busTag: string) => void;
/** Match each observed arrival to its scheduled time. Only NJ Transit's own times count, never Dale's estimates. */
export function arrivalEvents(ds: Dataset, arrivals: readonly ObservedArrival[], observe?: ArrivalObserver): { events: ArrivalEvent[]; skipped: Partial<Record<SkipReason, number>> } {
  const { trips, patterns, routes } = byId(ds);
  const events: ArrivalEvent[] = [], skipped: Partial<Record<SkipReason, number>> = {};
  const skip = (reason: SkipReason) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  for (const a of arrivals) {
    const split = a.tripInstanceId.lastIndexOf('@'), trip = trips.get(a.tripInstanceId.slice(0, split));
    const serviceDate = a.tripInstanceId.slice(split + 1), pattern = trip && patterns.get(trip.patternId);
    const route = pattern && routes.get(pattern.routeId);
    if (split < 1 || !trip || !pattern || !route) { skip('unknown-trip'); continue; }
    if (!onCorridorLine(route.shortName)) { skip('outside-corridor'); continue; }
    if (pattern.stopIds[a.stopIndex] !== a.stopId) { skip('stop-mismatch'); continue; }
    const calendar = validServiceDate(serviceDate) ? ranOn(ds, trip, serviceDate) : undefined;
    if (!calendar) { skip('inactive-date'); continue; }
    const seconds = officialSeconds(trip, a.stopIndex);
    if (seconds === undefined) { skip('estimated-time'); continue; }
    const day = dayIndex(serviceDate);
    const scheduledAt = tripTimeAt(ds, trip, serviceDate, a.stopIndex);
    const delaySeconds = Math.round((a.observedAt - scheduledAt) / 1000);
    if (!(day >= 0 && day < MAX_DAY_INDEX) || delaySeconds < -MAX_EARLY_SECONDS || delaySeconds > MAX_LATE_SECONDS) { skip('implausible-delay'); continue; }
    const window = a.notBefore !== undefined ? Math.round((a.observedAt - a.notBefore) / 1000) : undefined;
    // An at-stop pass has no later fix, so its true time has no upper bound (plan docs/ETA_BACKTEST.md).
    const lateSeconds = a.notAfter === undefined ? undefined : Math.max(0, Math.round((a.notAfter - a.observedAt) / 1000));
    const event: ArrivalEvent = { key: { route: route.shortName, direction: pattern.directionId, stopId: a.stopId, schedMinute: Math.floor(seconds / 60), dayType: dayTypeOf(calendar, serviceDate) },
      serviceDate, arrivedAt: a.observedAt, delaySeconds, ...(window !== undefined && window >= 0 ? { windowSeconds: window, ...(lateSeconds !== undefined ? { lateSeconds } : {}) } : {}) };
    // Backtest metadata is available to direct callers without changing the existing serialized event.
    if (a.how !== undefined) Object.defineProperty(event, 'how', { value: a.how });
    Object.defineProperties(event, { serviceId: { value: trip.serviceId }, schedSecond: { value: seconds % 60 } });
    if (a.notBefore !== undefined && a.notAfter !== undefined) Object.defineProperty(event, 'bracketMs', { value: a.notAfter - a.notBefore });
    const arrival = trip.arrivals?.[a.stopIndex];
    if (arrival != null && arrival !== seconds) Object.defineProperty(event, 'arrivalDiffSeconds', { value: seconds - arrival });
    events.push(event);
    observe?.(event, a, scheduledAt);
  }
  return { events, skipped };
}

/** The last explicit stop call per trip carried between folds, so a bus still stopped at a stop is not a new arrival. */
export type Continuity = Record<string, [number, string, number]>;
/**
 * Per trip, the last accepted GPS fix as [time, position along the trip, highest stop counted]. Never coordinates.
 * Keyed by trip, a fingerprint of its stop sequence and the bus's tag, so a position is never read against another
 * schedule's stops or another bus on the same trip.
 */
export type GpsContinuity = Record<string, GpsCarry>;
const bounded = <T extends [number, ...unknown[]]>(map: Record<string, T>, newest: number) =>
  Object.fromEntries(Object.entries(map).filter(([, [at]]) => newest - at <= GPS_CONTINUITY_MS)
    .sort((a, b) => b[1][0] - a[1][0]).slice(0, MAX_GPS_CONTINUITY)) as Record<string, T>;

/**
 * Stop passes estimated from each corridor trip's GPS fixes, in the same shape as an observed stop call. Every bus
 * that reports a trip is followed on its own, and the first one at a stop counts.
 */
function gpsArrivals(ds: Dataset, samples: readonly VehicleObservation[], gps: GpsContinuity, allPasses?: Map<ObservedArrival, string>) {
  const { trips, patterns, routes, stops } = byId(ds);
  const byTrip = new Map<string, Map<string, GpsFix[]>>();
  for (const s of samples) {
    if (!validFix(s) || !Number.isSafeInteger(s.observedAt)) continue;
    const buses = byTrip.get(s.tripInstanceId) ?? new Map<string, GpsFix[]>(), list = buses.get(s.vehicleId);
    const f = { at: s.observedAt, lat: s.lat, lon: s.lon };
    if (list) list.push(f); else buses.set(s.vehicleId, [f]);
    byTrip.set(s.tripInstanceId, buses);
  }
  const arrivals: ObservedArrival[] = [], next: GpsContinuity = { ...gps };
  for (const [tripInstanceId, buses] of byTrip) {
    const trip = trips.get(tripInstanceId.slice(0, tripInstanceId.lastIndexOf('@'))), pattern = trip && patterns.get(trip.patternId);
    const route = pattern && routes.get(pattern.routeId);
    // Outside the corridor or unknown: arrivalEvents would skip it anyway, so no projection work is spent on it.
    if (!pattern || !route || !onCorridorLine(route.shortName)) continue;
    const line = pattern.stopIds.map((id) => stops.get(id)), first = new Map<number, ObservedArrival>();
    const arrival = (p: GpsPass): ObservedArrival => ({ tripInstanceId, stopIndex: p.stopIndex,
      stopId: pattern.stopIds[p.stopIndex]!, observedAt: p.at, how: p.how,
      ...(p.notBefore !== undefined ? { notBefore: p.notBefore } : {}), ...(p.notAfter !== undefined ? { notAfter: p.notAfter } : {}) });
    const date = tripInstanceId.slice(tripInstanceId.lastIndexOf('@') + 1);
    const startsAt = tripTimeAt(ds, trip!, date, 0), endsAt = tripTimeAt(ds, trip!, date, pattern.stopIds.length - 1);
    const trail = `${tripInstanceId}\u0000${stopsKey(pattern.stopIds)}`;
    for (const [bus, seen] of buses) {
      const fixes = seen.filter((f) => onTripRun(f, startsAt, endsAt, line.at(-1)));
      if (!fixes.length) continue;
      const key = `${trail}\u0000${bus}`;
      // A position saved before buses were told apart (Dec 2026) goes to the first bus seen, once.
      const before = next[key] ?? next[trail];
      delete next[trail];
      const r = gpsPasses(line, fixes, before), age = placeAgeOf(tripInstanceId);
      if (r.carry) next[key] = r.carry;
      for (const p of r.passes.map(pass => sooner(pass, age))) {
        const earliest = p.at < (first.get(p.stopIndex)?.observedAt ?? Infinity);
        if (!earliest && !allPasses) continue;
        const a = arrival(p);
        if (earliest) first.set(p.stopIndex, a);
        allPasses?.set(a, bus);
      }
    }
    for (const a of first.values()) arrivals.push(a);
  }
  return { arrivals, gps: next };
}

/**
 * Derive new arrival events from samples in time order, with the previous fold's continuity. The backtest's rule
 * decides arrivals from explicit stop calls; an arrival whose first stopped sample is a carried-over one was already
 * counted before. GPS stop passes fill in the rest; a stop with an explicit stop call in the same samples keeps that.
 */
export function deriveArrivals(ds: Dataset, samples: readonly VehicleObservation[], continuity: Continuity = {}, gps: GpsContinuity = {},
  observe?: ArrivalObserver, observePass?: PassObserver) {
  const carried: VehicleObservation[] = Object.entries(continuity).map(([tripInstanceId, [observedAt, stopId, stopIndex]]) =>
    ({ tripInstanceId, vehicleId: '', observedAt, lat: 0, lon: 0, stopCall: { status: 'stopped_at', stopId, stopIndex } }));
  const fresh = new Set(samples.filter((s) => s.stopCall).map((s) => `${s.tripInstanceId}\u0000${s.observedAt}\u0000${s.stopCall!.stopIndex}`));
  const all = observedArrivals([...carried, ...samples]);
  const arrivals = all.filter((a) => fresh.has(`${a.tripInstanceId}\u0000${a.observedAt}\u0000${a.stopIndex}`));
  const called = new Set(all.map((a) => `${a.tripInstanceId}\u0000${a.stopIndex}`));
  const allPasses = observePass && new Map<ObservedArrival, string>();
  if (allPasses) {
    // The bus that made each stop call, so the replay never takes one bus's call for another bus's pass.
    const callers = new Map<string, string>();
    for (const s of samples) {
      const key = `${s.tripInstanceId}\u0000${s.observedAt}\u0000${s.stopCall?.stopIndex}`;
      if (s.stopCall?.status === 'stopped_at' && !callers.has(key)) callers.set(key, s.vehicleId);
    }
    for (const a of arrivals) allPasses.set(a, callers.get(`${a.tripInstanceId}\u0000${a.observedAt}\u0000${a.stopIndex}`) ?? '');
  }
  const fromGps = gpsArrivals(ds, samples, gps, allPasses);
  arrivals.push(...fromGps.arrivals.filter((a) => !called.has(`${a.tripInstanceId}\u0000${a.stopIndex}`)));
  const next: Continuity = { ...continuity };
  let newest = 0;
  for (const s of samples) {
    newest = Math.max(newest, s.observedAt);
    if (s.stopCall && s.observedAt >= (next[s.tripInstanceId]?.[0] ?? -Infinity)) next[s.tripInstanceId] = [s.observedAt, s.stopCall.stopId, s.stopCall.stopIndex];
  }
  const history = arrivalEvents(ds, arrivals, observePass ? (event, a, scheduledAt) => {
    observe?.(event, a, scheduledAt);
    observePass(event, a, scheduledAt, allPasses?.get(a) ?? '');
  } : observe);
  if (observePass && allPasses) {
    // The estimate replay also needs the GPS passes the history leaves out: a later bus at the stop, or a stop that
    // has its own stop call. They show how many stops each bus passed, which decides whether a trip has two real runs.
    const kept = new Set(arrivals);
    const later = [...allPasses.keys()].filter(a => !kept.has(a));
    if (later.length) arrivalEvents(ds, later, (event, a, scheduledAt) => observePass(event, a, scheduledAt, allPasses.get(a)!));
  }
  return { ...history, continuity: bounded(next, newest), gps: bounded(fromGps.gps, newest) };
}

/** Per trip and bus, a bus on its way into Port Authority. Times and one flag, never coordinates. Keyed like `GpsContinuity`. */
export type TerminalContinuity = Record<string, TerminalCarry>;
/**
 * When buses reached Port Authority's entrance, for trips that end there. It runs next to `deriveArrivals`, on the same samples
 * and with its own continuity, so whoever only wants the stops a bus was seen at does not get these. Every bus of a trip
 * counts; the history keeps the first. A waiting bus is read on through batches it is not in: its silence is the evidence.
 */
export function deriveTerminalArrivals(ds: Dataset, samples: readonly VehicleObservation[], continuity: TerminalContinuity = {}) {
  if (!TERMINAL_ARRIVALS) return { events: [], skipped: {}, continuity: {} };
  const { trips, patterns, routes, stops } = byId(ds), fixes = new Map<string, GpsFix[]>();
  const heard = [...new Set(samples.filter(s => Number.isSafeInteger(s.observedAt)).map(s => s.observedAt))].sort((a, b) => a - b);
  const tripOf = (tripInstanceId: string) => {
    const split = tripInstanceId.lastIndexOf('@'), trip = trips.get(tripInstanceId.slice(0, split)), pattern = trip && patterns.get(trip.patternId);
    const route = pattern && routes.get(pattern.routeId), line = pattern?.stopIds.map(id => stops.get(id)), last = line?.at(-1);
    return trip && route && last?.terminal === 'PABT' && onCorridorLine(route.shortName) && hasLocations(line!)
      ? { trip, pattern: pattern!, date: tripInstanceId.slice(split + 1), ends: { first: line![0], last } as { first: { lat: number; lon: number }; last: { lat: number; lon: number } }, last } : undefined;
  };
  for (const s of samples) {
    if (!validFix(s) || !Number.isSafeInteger(s.observedAt)) continue;
    const found = tripOf(s.tripInstanceId);
    if (!found) continue;
    const fix = { at: s.observedAt, lat: s.lat, lon: s.lon }, end = found.pattern.stopIds.length - 1;
    if (!onTripRun(fix, tripTimeAt(ds, found.trip, found.date, 0), tripTimeAt(ds, found.trip, found.date, end), found.last)) continue;
    const key = `${s.tripInstanceId}\u0000${stopsKey(found.pattern.stopIds)}\u0000${s.vehicleId}`, list = fixes.get(key);
    if (list) list.push(fix); else fixes.set(key, [fix]);
  }
  const arrivals: ObservedArrival[] = [], next: TerminalContinuity = {};
  for (const key of new Set([...Object.keys(continuity), ...fixes.keys()])) {
    const [tripInstanceId, stopIds] = key.split('\u0000') as [string, string], found = tripOf(tripInstanceId);
    // Another schedule's stops: a carry saved under it says nothing here.
    if (!found || stopsKey(found.pattern.stopIds) !== stopIds) continue;
    const { pass: seen, carry } = terminalArrival(found.ends, fixes.get(key) ?? [], heard, continuity[key]), pass = seen && sooner(seen, placeAgeOf(tripInstanceId));
    if (carry) next[key] = carry;
    if (pass) arrivals.push({ tripInstanceId, stopIndex: found.pattern.stopIds.length - 1, stopId: found.last.id, observedAt: pass.at, how: 'terminal',
      ...(pass.notBefore !== undefined ? { notBefore: pass.notBefore } : {}), ...(pass.notAfter !== undefined ? { notAfter: pass.notAfter } : {}) });
  }
  return { ...arrivalEvents(ds, arrivals), continuity: bounded(next, heard.at(-1) ?? 0) };
}

const better = (a: RecordTuple, b: RecordTuple, score: (t: RecordTuple) => number) =>
  score(a) < score(b) || (score(a) === score(b) && a[2] < b[2]);
const worstScore = (t: RecordTuple) => -t[0];
const bestScore = (t: RecordTuple) => Math.abs(t[0]);
const earliestScore = (t: RecordTuple) => t[0];
const sampleCount = (cell: PooledCell) => cell.c.reduce((sum, count) => sum + count, 0);

function unionDays(a: string, b: string): string {
  let union = '';
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    union += (parseInt(a[i] ?? '0', 16) | parseInt(b[i] ?? '0', 16)).toString(16);
  }
  return union;
}

function countDays(bitmap: string): number {
  let days = 0;
  for (const digit of bitmap) {
    for (let bits = parseInt(digit, 16); bits; bits &= bits - 1) days++;
  }
  return days;
}

/** Counts without the per-trip records: a pooled answer shows totals only, so records are never combined. */
export type PooledCell = Omit<ConfidenceCell, 'w' | 'b' | 'e'>;
/** Combine short cells at one stop, or `all` of them. Each stored cell counts at most one arrival per service day. */
export function poolCells(cells: Record<string, ConfidenceCell>, stopId: string, all = false): PooledCell | undefined {
  const suffix = `|${stopId}`;
  let pooled: PooledCell | undefined;
  for (const [id, cell] of Object.entries(cells)) {
    if (!id.endsWith(suffix)) continue;
    const samples = sampleCount(cell);
    if (samples === 0 || (!all && samples >= MIN_CONFIDENCE_SAMPLES)) continue;
    if (!pooled) {
      pooled = { c: [...cell.c], d: cell.d, f: cell.f, l: cell.l, u: [...cell.u] };
      continue;
    }
    for (let i = 0; i < BUCKET_COUNT; i++) pooled.c[i] = pooled.c[i]! + cell.c[i]!;
    pooled.d = unionDays(pooled.d, cell.d);
    if (cell.f < pooled.f) pooled.f = cell.f;
    if (cell.l > pooled.l) pooled.l = cell.l;
    pooled.u[0] += cell.u[0];
    pooled.u[1] += cell.u[1];
  }
  return pooled;
}

/** Has this cell already counted this service date? The same arrival seen twice, or replayed, counts once. */
export function alreadyCounted(cell: ConfidenceCell | undefined, serviceDate: string) {
  return !!cell && hasDay(cell.d, dayIndex(serviceDate));
}
/** Add one event to a cell (undefined = new). Returns the same cell object when the service date was already counted. */
export function addToCell(cell: ConfidenceCell | undefined, e: ArrivalEvent): ConfidenceCell {
  if (cell && alreadyCounted(cell, e.serviceDate)) return cell;
  const record: RecordTuple = [e.delaySeconds, e.serviceDate, e.arrivedAt];
  const next: ConfidenceCell = cell ? { ...cell, c: [...cell.c], u: [...cell.u] }
    : { c: Array<number>(BUCKET_COUNT).fill(0), d: '', f: e.serviceDate, l: e.serviceDate, w: record, b: record, e: record, u: [0, 0] };
  next.c[bucketIndex(e.delaySeconds)]!++;
  next.d = withDay(next.d, dayIndex(e.serviceDate));
  if (e.serviceDate < next.f) next.f = e.serviceDate;
  if (e.serviceDate > next.l) next.l = e.serviceDate;
  if (better(record, next.w, worstScore)) next.w = record;
  if (better(record, next.b, bestScore)) next.b = record;
  if (better(record, next.e, earliestScore)) next.e = record;
  if (e.windowSeconds !== undefined) next.u = [next.u[0] + 1, next.u[1] + e.windowSeconds];
  return next;
}

export interface ConfidenceBucket { fromMinute: number | null; toMinute: number | null; count: number }
export interface ConfidenceRecord { minutes: number; delaySeconds: number; serviceDate: string; arrivedAt: number }
export interface ConfidenceQueryEcho { route: string; direction: 0 | 1; stopId: string; scheduled: string; dayType: ServiceDayType }
type PooledScope = { scope: 'hour'; days: number; hour: number };
interface ReadyConfidence {
  v: 1; state: 'ready'; samples: number; minimumSamples: number; query: ConfidenceQueryEcho; measurement: ConfidenceMeasurement;
  source: string; firstServiceDate: string; lastServiceDate: string; oneMinute: ConfidenceBucket[]; fiveMinute: ConfidenceBucket[];
  uncertainty: { boundedSamples: number; meanWindowSeconds: number | null };
}
/** On how many of the scheduled days in a span the stop time was measured (`scheduledDays` in arrivalDays.ts). Dates are YYYY-MM-DD. */
export interface MeasuredDays { measured: number; scheduled: number; from: string; to: string }
/**
 * What the counted days were compared as (`comparedWith` in comparableDays.ts), from how many past seasons for a holiday or
 * Christmas week, and today's date when a storm warning was in force today. An older server sends none of them.
 */
export interface Comparison { compared?: string; pastSeasons?: number; stormDate?: string }
export type ConfidenceAnswer = Comparison & (
  | { v: 1; state: 'insufficient'; samples: number; minimumSamples: number; query: ConfidenceQueryEcho; scheduledDays?: MeasuredDays }
  | ReadyConfidence & ({ scope?: 'trip'; scheduledDays?: MeasuredDays; worst: ConfidenceRecord; best: ConfidenceRecord; earliest: ConfidenceRecord } | PooledScope));

const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
export const isoDate = (ymd: string) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
const record = ([delaySeconds, serviceDate, arrivedAt]: RecordTuple): ConfidenceRecord =>
  ({ minutes: Math.trunc(delaySeconds / 60), delaySeconds, serviceDate: isoDate(serviceDate), arrivedAt });

/** The public answer: aggregate counts only, or "insufficient" below the minimum evidence. */
export function summarize(cell: ConfidenceCell | undefined, key: ConfidenceKey, source: string, row?: Record<string, ConfidenceCell>): ConfidenceAnswer {
  const query = confidenceKeyEcho(key);
  const samples = cell ? sampleCount(cell) : 0;
  if (cell && samples >= MIN_CONFIDENCE_SAMPLES)
    return { ...readyAnswer(cell, samples, query, source), scope: 'trip', worst: record(cell.w), best: record(cell.b), earliest: record(cell.e) };
  const pooled = row && poolCells(row, key.stopId);
  const days = pooled ? countDays(pooled.d) : 0;
  if (!pooled || days < MIN_CONFIDENCE_SAMPLES) return { v: 1, state: 'insufficient', samples, minimumSamples: MIN_CONFIDENCE_SAMPLES, query };
  return { ...readyAnswer(pooled, sampleCount(pooled), query, source), scope: 'hour', days, hour: rowId(key).hour };
}

/** A holiday or a Christmas-week day: every bus of that hour at the stop, on the same days of past seasons. */
export function summarizeSeasons(cells: Record<string, ConfidenceCell>, key: ConfidenceKey, source: string): ConfidenceAnswer {
  const query = confidenceKeyEcho(key), pooled = poolCells(cells, key.stopId, true), samples = pooled ? sampleCount(pooled) : 0;
  const pastSeasons = pooled ? seasonsIn(datesOf(pooled.d)) : 0;
  if (!pooled || samples < MIN_CONFIDENCE_SAMPLES) return { v: 1, state: 'insufficient', samples, minimumSamples: MIN_CONFIDENCE_SAMPLES, query, pastSeasons };
  return { ...readyAnswer(pooled, samples, query, source), scope: 'hour', days: countDays(pooled.d), hour: rowId(key).hour, pastSeasons };
}

function readyAnswer(cell: PooledCell, samples: number, query: ConfidenceQueryEcho, source: string): ReadyConfidence {
  const oneMinute = cell.c.map((count, i): ConfidenceBucket => ({
    fromMinute: i === 0 ? null : EARLY_LIMIT_MINUTES + i - 1, toMinute: i === BUCKET_COUNT - 1 ? null : EARLY_LIMIT_MINUTES + i, count }));
  const fiveMinute: ConfidenceBucket[] = [oneMinute[0]!];
  for (let from = EARLY_LIMIT_MINUTES; from < LATE_LIMIT_MINUTES; from += 5)
    fiveMinute.push({ fromMinute: from, toMinute: from + 5, count: cell.c.slice(from - EARLY_LIMIT_MINUTES + 1, from - EARLY_LIMIT_MINUTES + 6).reduce((a, b) => a + b, 0) });
  fiveMinute.push(oneMinute[BUCKET_COUNT - 1]!);
  return { v: 1, state: 'ready', samples, minimumSamples: MIN_CONFIDENCE_SAMPLES, query, measurement: CONFIDENCE_MEASUREMENT, source,
    firstServiceDate: isoDate(cell.f), lastServiceDate: isoDate(cell.l), oneMinute, fiveMinute,
    uncertainty: { boundedSamples: cell.u[0], meanWindowSeconds: cell.u[0] ? Math.round(cell.u[1] / cell.u[0]) : null } };
}

const QUERY_KEYS = ['route', 'stop', 'dir', 'sched', 'day'];
/**
 * Strict endpoint input: the five key fields, each once, then optionally pool=hour, or the date of a holiday or
 * Christmas-week day in this schedule (such a day is always answered by the hour).
 */
export function parseConfidenceQuery(params: URLSearchParams, ds: Dataset): (ConfidenceKey & { pool?: true; date?: string }) | undefined {
  const keys = [...params.keys()];
  const pool = keys.length === QUERY_KEYS.length + 1 && keys.at(-1) === 'pool' && params.get('pool') === 'hour';
  const date = keys.length === QUERY_KEYS.length + 1 && keys.at(-1) === 'date' ? params.get('date')! : undefined;
  if (date !== undefined && (!validServiceDate(date) || isOrdinaryDate(date) || !Object.values(ds.calendars).some(c => isServiceActive(c, date)))) return;
  if ((!pool && date === undefined && keys.length !== QUERY_KEYS.length) || !QUERY_KEYS.every((k) => params.getAll(k).length === 1)) return;
  const route = params.get('route')!, stopId = params.get('stop')!, dir = params.get('dir')!, sched = params.get('sched')!, day = params.get('day')!;
  const time = /^([0-4][0-9]):([0-5][0-9])$/.exec(sched);
  if (!onCorridorLine(route) || (dir !== '0' && dir !== '1') || !time || Number(time[1]) >= 48
    || !(DAY_TYPES as readonly string[]).includes(day) || !/^[A-Za-z0-9_.:-]{1,64}$/.test(stopId)) return;
  const direction = Number(dir) as 0 | 1, routeIds = new Set(ds.routes.filter((r) => r.shortName === route).map((r) => r.id));
  if (!ds.patterns.some((p) => routeIds.has(p.routeId) && p.directionId === direction && p.stopIds.includes(stopId))) return;
  return { route, direction, stopId, schedMinute: Number(time[1]) * 60 + Number(time[2]), dayType: day as ServiceDayType, ...(pool ? { pool: true } : {}), ...(date !== undefined ? { date } : {}) };
}

/**
 * The query for one departure, exactly as the Worker keys its counts. None for routes outside the corridor,
 * a stop time Dale estimated (only NJ Transit's own times are counted) or an unknown trip or calendar.
 */
export function confidenceKeyFor(ds: Dataset, dep: Pick<Departure, 'tripId' | 'serviceDate' | 'route' | 'pattern' | 'stopIndex'>): ConfidenceKey | undefined {
  const trip = byId(ds).trips.get(dep.tripId), calendar = trip && ds.calendars[trip.serviceId];
  const seconds = trip && officialSeconds(trip, dep.stopIndex), stopId = dep.pattern.stopIds[dep.stopIndex];
  if (!trip || !calendar || !stopId || !onCorridorLine(dep.route.shortName) || seconds === undefined) return;
  return { route: dep.route.shortName, direction: dep.pattern.directionId, stopId, schedMinute: Math.floor(seconds / 60), dayType: dayTypeOf(calendar, dep.serviceDate) };
}

/**
 * The departure whose history to show. A bus waits at the stop where its trip starts, so no arrival is ever counted
 * there (see gpsArrivals); for a rider boarding at that first stop, show the stop where they get off instead.
 * Returns the same departure when the rider boards later on the trip or the stop to get off is unknown.
 */
export function historyDeparture<D extends Pick<Departure, 'tripId' | 'serviceDate' | 'pattern' | 'stopIndex' | 'departs' | 'estimated'>>(
  ds: Dataset, dep: D, toStopId: string | undefined): D {
  if (dep.stopIndex !== 0 || !toStopId) return dep;
  const i = dropIndex(ds, dep.pattern, toStopId, 1), at = i > 0 ? tripStopTimes(ds, dep)[i] : undefined;
  return at ? { ...dep, stopIndex: i, departs: at.at, estimated: at.estimated } : dep;
}

/** The endpoint's query string for a key, in the parameter order `parseConfidenceQuery` accepts. */
export const confidenceQueryString = (key: ConfidenceKey, pool = false, date?: string) =>
  new URLSearchParams({ route: key.route, stop: key.stopId, dir: String(key.direction), sched: hhmm(key.schedMinute), day: key.dayType,
    ...(date !== undefined ? { date } : pool ? { pool: 'hour' } : {}) }).toString();

const isInt = (v: unknown, min: number, max: number): v is number => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && validServiceDate(v.replaceAll('-', ''));
const isRecord = (v: unknown): v is ConfidenceRecord => {
  const r = v as ConfidenceRecord | null;
  return !!r && typeof r === 'object' && isInt(r.minutes, -60, 180) && isInt(r.delaySeconds, -MAX_EARLY_SECONDS, MAX_LATE_SECONDS)
    && r.minutes === Math.trunc(r.delaySeconds / 60) && isDate(r.serviceDate) && isInt(r.arrivedAt, 0, 8.64e15);
};
const bucketsMatch = (list: unknown, expected: readonly ConfidenceBucket[]) => Array.isArray(list) && list.length === expected.length
  && list.every((b: ConfidenceBucket, i) => !!b && b.fromMinute === expected[i]!.fromMinute && b.toMinute === expected[i]!.toMinute && isInt(b.count, 0, 1e6));
const confidenceKeyEcho = (key: ConfidenceKey): ConfidenceQueryEcho =>
  ({ route: key.route, direction: key.direction, stopId: key.stopId, scheduled: hhmm(key.schedMinute), dayType: key.dayType });
// The bucket edges every valid answer has, taken from summarize() itself so the two never drift apart.
const BUCKET_SHAPE = (() => {
  const shape = summarize({ c: new Array<number>(BUCKET_COUNT).fill(1), d: '', f: '20260101', l: '20260101', w: [0, '20260101', 0], b: [0, '20260101', 0], e: [0, '20260101', 0], u: [0, 0] },
    { route: '165', direction: 0, stopId: 'x', schedMinute: 0, dayType: 'weekday' }, '');
  return shape.state === 'ready' ? { one: shape.oneMinute, five: shape.fiveMinute } : { one: [], five: [] };
})();

/** The day count is an extra: left out when it is missing or cannot be true, and the rest of the answer still shows. */
function measuredDays(d: MeasuredDays | undefined): { scheduledDays?: MeasuredDays } {
  if (!d || typeof d !== 'object' || !isDate(d.from) || !isDate(d.to)) return {};
  const span = (Date.parse(d.to) - Date.parse(d.from)) / 86_400_000 + 1;
  if (!(span >= 1) || !isInt(d.scheduled, 1, span) || !isInt(d.measured, 0, d.scheduled)) return {};
  return { scheduledDays: { measured: d.measured, scheduled: d.scheduled, from: d.from, to: d.to } };
}

/** What the answer says it was compared with. Undefined when that is not what was asked: another day's numbers, never shown. */
function comparison(a: ConfidenceAnswer, date: string | undefined): Comparison | undefined {
  const stormDate = typeof a.stormDate === 'string' && validServiceDate(a.stormDate) ? { stormDate: a.stormDate } : {};
  // An older server names nothing: its answer to the ordinary question still shows, without the "Based on" line.
  if (date === undefined) return a.pastSeasons === undefined && (a.compared === undefined || a.compared === 'ordinary') ? { ...(a.compared ? { compared: a.compared } : {}), ...stormDate } : undefined;
  return a.compared === comparedWith(date) && isInt(a.pastSeasons, 0, a.samples) && (a.pastSeasons > 0 || a.samples === 0) ? { compared: a.compared, pastSeasons: a.pastSeasons, ...stormDate } : undefined;
}

/**
 * Strict check of the Worker's answer for the asked key, and for `date` when a holiday or Christmas-week day was asked. Anything else (another stop or time, a missing field,
 * counts that do not add up) is rejected, so the card shows "unavailable" instead of someone else's pattern.
 */
export function parseConfidenceAnswer(raw: unknown, key: ConfidenceKey, date?: string): ConfidenceAnswer | undefined {
  const a = raw as ConfidenceAnswer | null;
  if (!a || typeof a !== 'object' || a.v !== 1 || !isInt(a.samples, 0, 1e6) || a.minimumSamples !== MIN_CONFIDENCE_SAMPLES) return;
  const scope = (a as { scope?: unknown }).scope;
  if (scope !== undefined && scope !== 'trip' && scope !== 'hour') return;
  const q = a.query, want = confidenceKeyEcho(key);
  if (!q || q.route !== want.route || q.direction !== want.direction || q.stopId !== want.stopId || q.scheduled !== want.scheduled || q.dayType !== want.dayType) return;
  const compared = comparison(a, date);
  if (!compared) return;
  if (a.state === 'insufficient') return scope !== 'hour' && a.samples < MIN_CONFIDENCE_SAMPLES
    ? { v: 1, state: 'insufficient', samples: a.samples, minimumSamples: a.minimumSamples, query: want, ...compared, ...measuredDays(a.scheduledDays) } : undefined;
  if (a.state !== 'ready' || a.samples < MIN_CONFIDENCE_SAMPLES || !MEASUREMENTS.includes(a.measurement)) return;
  if (date !== undefined && a.scope !== 'hour') return;
  if (a.scope === 'hour') {
    // Past seasons: five buses are enough, also when all of them ran on one day.
    if (!isInt(a.days, date === undefined ? MIN_CONFIDENCE_SAMPLES : compared.pastSeasons!, a.samples) || a.hour !== rowId(key).hour
      || ['worst', 'best', 'earliest'].some((field) => Object.hasOwn(a, field))) return;
  } else if (!isRecord(a.worst) || !isRecord(a.best) || !isRecord(a.earliest)) return;
  if (typeof a.source !== 'string' || a.source.length > 120 || !isDate(a.firstServiceDate) || !isDate(a.lastServiceDate) || a.firstServiceDate > a.lastServiceDate) return;
  // Each service day counts once, so the date range must hold at least that many days (Codex mutation tests).
  const rangeDays = (Date.parse(a.lastServiceDate) - Date.parse(a.firstServiceDate)) / 86_400_000 + 1;
  if (rangeDays < (a.scope === 'hour' ? a.days : a.samples)) return;
  if (!bucketsMatch(a.oneMinute, BUCKET_SHAPE.one) || !bucketsMatch(a.fiveMinute, BUCKET_SHAPE.five)) return;
  if (a.oneMinute.reduce((s, b) => s + b.count, 0) !== a.samples) return;
  // Five-minute counts must be the sums of the one-minute counts they cover, so both views show the same arrivals.
  const one = a.oneMinute.map((b) => b.count), last = one.length - 1;
  if (!a.fiveMinute.every((b, i) => b.count === (i === 0 ? one[0] : i === a.fiveMinute.length - 1 ? one[last]
    : one.slice((i - 1) * 5 + 1, (i - 1) * 5 + 6).reduce((x, y) => x + y, 0)))) return;
  const u = a.uncertainty;
  // A mean window exists exactly when at least one arrival was bounded.
  if (!u || !isInt(u.boundedSamples, 0, a.samples)
    || !(u.boundedSamples === 0 ? u.meanWindowSeconds === null : isInt(u.meanWindowSeconds, 0, 86400))) return;
  const bucket = ({ fromMinute, toMinute, count }: ConfidenceBucket): ConfidenceBucket => ({ fromMinute, toMinute, count });
  const copyRecord = ({ minutes, delaySeconds, serviceDate, arrivedAt }: ConfidenceRecord): ConfidenceRecord => ({ minutes, delaySeconds, serviceDate, arrivedAt });
  const ready: ReadyConfidence & Comparison = { v: 1, state: 'ready', ...compared, samples: a.samples, minimumSamples: a.minimumSamples, query: want,
    measurement: a.measurement, source: a.source, firstServiceDate: a.firstServiceDate, lastServiceDate: a.lastServiceDate,
    oneMinute: a.oneMinute.map(bucket), fiveMinute: a.fiveMinute.map(bucket), uncertainty: { boundedSamples: u.boundedSamples, meanWindowSeconds: u.meanWindowSeconds } };
  return a.scope === 'hour' ? { ...ready, scope: 'hour', days: a.days, hour: a.hour }
    : { ...ready, scope: 'trip', ...measuredDays(a.scheduledDays), worst: copyRecord(a.worst), best: copyRecord(a.best), earliest: copyRecord(a.earliest) };
}
