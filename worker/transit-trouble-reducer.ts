// Private per-day sets. Only finishDay's fixed aggregate fields can be published.
import { dayTypeOf } from '../src/domain/arrivalConfidence';
import { GPS_BRACKET_MS, GPS_CONTINUITY_MS, MAX_GPS_CONTINUITY, gpsPasses, placeAgeOn, stopsKey, validFix, type GpsCarry } from '../src/domain/gpsArrivals';
import { onTripRun } from '../src/domain/tripProgress';
import { integer, object } from '../src/domain/guards';
import { tripNamesWrong } from '../src/domain/holidayCorrections';
import { isNjtHoliday } from '../src/domain/holidays';
import { LIVE_MAX_AGE_MS, LIVE_SOURCE, validServiceDate, validVehicleId } from '../src/domain/liveBus';
import { isServiceActive, tripArrivalAt, tripTimeAt } from '../src/domain/schedule';
import { CLOCK_SKEW_MS } from './normalize';
import { CENSUS_WITH_GHOST_OMISSION, HISTORY_BATCH_VERSION } from './history-journal';
import { addDays, localHour, parseYmd, weekdayIndex, zonedWallTime } from '../src/domain/time';
import type { Dataset, Stop as ScheduleStop } from '../src/domain/types';

import { DAY_TYPES, EASTERN, ghostBusId, isTroubleRoute, position, type GhostBoardWindow, type GhostTrips, type TroubleRoute } from './ghost-rollup';
export { integer, object } from '../src/domain/guards';
export { DAY_TYPES, EASTERN, isTroubleRoute, TROUBLE_ROUTES } from './ghost-rollup';
export const MAX_POLL_GAP = 45_000;
const POLL_MS = 30_000;
export const DAY_MS = 86_400_000;
type Route = TroubleRoute;
type DayType = typeof DAY_TYPES[number];
type Window = { start: number; end: number };
export const isoDate = (date: string) => date.slice(0, 4) + '-' + date.slice(4, 6) + '-' + date.slice(6);
export const utcDate = (at: number) => new Date(at).toISOString().slice(0, 10);
export function dayWindow(date: string): Window {
  const midnight = (d: string) => zonedWallTime(...parseYmd(d), 0, 0, EASTERN);
  return { start: midnight(date), end: midnight(addDays(date, 1)) };
}
export function isRush(scheduled: number, serviceDate: string, dayType: DayType) {
  const hour = localHour(scheduled, EASTERN);
  return dayType === 'weekday' && weekdayIndex(serviceDate) < 5 && ((hour >= 6 && hour < 10) || (hour >= 16 && hour < 20));
}

type Row = Record<string, unknown>;
const epoch = (value: unknown): value is number => integer(value) && value > 0;
const fresh = (at: unknown, receivedAt: number): at is number => epoch(at) && at <= receivedAt && receivedAt - at <= LIVE_MAX_AGE_MS;
/** An NJ Transit clock a little ahead of ours is clock skew, as the collector reads it (normalize.ts, Codex review on #380). */
const freshSource = (at: unknown, receivedAt: number): at is number => epoch(at) && at <= receivedAt + CLOCK_SKEW_MS && receivedAt - at <= LIVE_MAX_AGE_MS;
const inDay = (at: number, w: Window) => at >= w.start && at < w.end;
const busKey = (vehicle: string) => ':' + vehicle;

export interface TroubleBatch {
  feedVersion: string; contextKey: string; receivedAt: number;
  quality: Row; census?: unknown[]; records: unknown[]; omissionReason?: string; ghostConflicts?: unknown[]; tripChanges?: unknown[];
}
export function readBatch(value: unknown, attempt: number): TroubleBatch | undefined {
  const b = object(value), quality = object(b?.quality);
  if (!b || (b.v !== 1 && b.v !== HISTORY_BATCH_VERSION) || !quality || typeof b.feedVersion !== 'string' || typeof b.contextKey !== 'string'
    || !epoch(b.receivedAt) || b.receivedAt < attempt || !Array.isArray(b.records)
    || (b.census !== undefined && !Array.isArray(b.census))
    || (b.omissionReason !== undefined && typeof b.omissionReason !== 'string')) return;
  const censusQuality = quality.censusAvailable === CENSUS_WITH_GHOST_OMISSION
    ? { ...quality, censusAvailable: true, ghostFixesOmitted: true }
    : b.v === HISTORY_BATCH_VERSION && quality.ghostFixesOmitted === undefined ? { ...quality, ghostFixesOmitted: false } : quality;
  return { feedVersion: b.feedVersion, contextKey: b.contextKey, receivedAt: b.receivedAt, quality: censusQuality,
    census: b.census, records: b.records, omissionReason: b.omissionReason,
    ...(Array.isArray(b.tripChanges) ? { tripChanges: b.tripChanges } : {}),
    ...(Array.isArray(b.ghostConflicts) ? { ghostConflicts: b.ghostConflicts } : {}) };
}

interface StopLine {
  stops: (ScheduleStop | undefined)[];
  fingerprint: string;
}
interface Match {
  route: Route; direction: 0 | 1; routeId: string; trip: Dataset['trips'][number]; stopIds: string[];
  line: StopLine;
}
export function matchContext(ds: Dataset) {
  const routes = new Map(ds.routes.map((r) => [r.id, r]));
  const patterns = new Map(ds.patterns.map((p) => [p.id, p]));
  const stops = new Map(ds.stops.map((stop) => [stop.id, stop]));
  const lines = new Map<string, StopLine>();
  const matches = new Map<string, Match>();
  for (const trip of ds.trips) {
    const pattern = patterns.get(trip.patternId), route = pattern && routes.get(pattern.routeId);
    if (route && pattern && isTroubleRoute(route.shortName) && (pattern.directionId === 0 || pattern.directionId === 1)) {
      let line = lines.get(pattern.id);
      if (!line) {
        line = { stops: pattern.stopIds.map(id => stops.get(id)), fingerprint: stopsKey(pattern.stopIds) };
        lines.set(pattern.id, line);
      }
      matches.set(trip.id, { route: route.shortName, direction: pattern.directionId, routeId: route.feedRouteId ?? route.id, trip, stopIds: pattern.stopIds, line });
    }
  }
  // Split routes can share one feed ID while still excluding unrelated routes.
  const routeNames = new Map<string, string[]>();
  for (const route of ds.routes) {
    const id = route.feedRouteId ?? route.id;
    const names = routeNames.get(id);
    if (!names) routeNames.set(id, [route.shortName]);
    else if (!names.includes(route.shortName)) names.push(route.shortName);
  }
  const tripRoutes = new Map(ds.trips.map(trip => [trip.id, routes.get(patterns.get(trip.patternId)?.routeId ?? '')?.shortName]));
  return { ds, matches, routeNames, tripRoutes };
}

interface Stop {
  bus: string; at: number; stop: string; delay: number | null; group: string;
  rush: boolean; conflict?: boolean; gps?: true;
}
export interface TroubleWork {
  buses: Record<string, true>;
  stops: Record<string, Stop>;
  uncertain: Record<string, true>;
  peak: number; polls: number; usablePolls: number; gaps: number; exclusions: number;
  predictionOmissions: number; archiveGaps: number; lastAttempt: number; lastHealthy: number;
  through: number; continuitySeeded: boolean;
  /** The last good poll, how many times the day went without one for longer than a GPS place stays current, and the time
   *  lost between good polls. Work saved before these were counted lacks them. */
  lastGood?: number; holes?: number; missedMs?: number;
  /** Private stop-line positions by trip, bus and stop sequence. Only normally accepted fixes bound a pass. */
  /** `sourceAt` is the newest NJ Transit time folded for this bus, which a receipt-clamped fix can repeat later. */
  gps: Record<string, [carry: GpsCarry, clean: boolean, sourceAt?: number]>;
  ghost?: GhostTrips;
  ghostAdjacent?: GhostBoardWindow[];
  ghostNeighbors?: GhostTrips;
  /** Positions stay provisional until their source time can no longer recur in a fresh poll. */
  ghostFixes?: Record<string, Record<string, PendingGhostFix | null>>;
  /** Exact assignments at each provisional source time. Null means multiple buses claimed the trip. */
  ghostAssignments?: Record<string, Record<string, string | null>>;
  /** Deduplicated board-only fixes waiting for the final board join. */
  deferredBoardFixes?: [GhostFixRow, number][];
  ghostThrough?: number;
  ghostHasGap?: boolean;
  /** Last usable poll in the early ghost window before the Trouble Tracker day starts (CodeRabbit, #428). */
  ghostEarlyThrough?: number;
  ghostEarlyDone?: boolean;
}
/** How long before a day's end a trip's last new stop still matters to the next day. NJ Transit's bus reports carry no
 *  service date, so a trip can report only until 3 hours after its scheduled end (service-date.ts). On Dec 20 and 21, 2026
 *  the longest a trip kept reporting after its last new stop was 173 minutes; this allows twice that. The one case it
 *  misses is an outage of more than 6 hours up to midnight: a stop from before it can then count again the next day.
 *  Nine hours would cover that too, but filled 11.4 of the 16 MB on real days, against 9.1 (Neon on #548). */
export const CARRY_MS = 6 * 3_600_000;
/** The stops of trips that could still report after `end`. A weekday holds about 40,000 stops, so two whole days of them
 *  outgrew the 16 MB workspace and stopped the replay for good (Dec 25, 2026). */
export function carriedStops(stops: TroubleWork['stops'], end: number): TroubleWork['stops'] {
  // A key is JSON for [trip, stop number], so everything before its last comma names the trip.
  const rows = Object.entries(stops).map(([key, stop]) => [key, stop, key.slice(0, key.lastIndexOf(','))] as const);
  const recent = new Set<string>();
  for (const [, stop, instance] of rows) if (stop.at >= end - CARRY_MS) recent.add(instance);
  return Object.fromEntries(rows.filter(([, , instance]) => recent.has(instance)));
}
export function newWork(stops: TroubleWork['stops'] = {}, continuitySeeded = false): TroubleWork {
  return { buses: {}, stops, uncertain: {}, peak: 0, polls: 0, usablePolls: 0, gaps: 0, exclusions: 0,
    predictionOmissions: 0, archiveGaps: 0, lastAttempt: 0, lastHealthy: 0, through: 0, continuitySeeded, holes: 0, missedMs: 0, gps: {} };
}

type Presence = { bus: string; instance: string; at: number; match: Match; serviceDate: string };
function qualified(row: Row, receivedAt: number, context: ReturnType<typeof matchContext>): Presence | undefined {
  const { vehicleId, tripId, tripInstanceId, routeId, observedAt } = row;
  if (row.qualification !== 'matched' || !validVehicleId(vehicleId) || typeof tripInstanceId !== 'string' || !freshSource(observedAt, receivedAt)) return;
  const split = tripInstanceId.lastIndexOf('@'), id = tripInstanceId.slice(0, split), serviceDate = tripInstanceId.slice(split + 1);
  const match = context.matches.get(id);
  if (!match || !validServiceDate(serviceDate) || (tripId !== undefined && tripId !== id)
    || (routeId !== undefined && routeId !== match.routeId) || !isServiceActive(context.ds.calendars[match.trip.serviceId], serviceDate)) return;
  return { bus: busKey(vehicleId), instance: tripInstanceId, at: observedAt, match, serviceDate };
}
const reportKey = (p: Presence) => JSON.stringify([p.bus, p.instance, p.at]);

function sampleStop(work: TroubleWork, day: Window, ds: Dataset, p: Presence, i: number, at: number, canMeasure: boolean, gps: boolean) {
  if (at >= day.end) return;
  const stop = p.match.stopIds[i]!, key = JSON.stringify([p.instance, i]);
  const saved = work.stops[key];
  const prev = saved && at - saved.at < 2 * DAY_MS ? saved : undefined;
  const sameBusAndStop = prev?.bus === p.bus && prev.stop === stop;
  const sameSource = gps === !!prev?.gps;
  // A GPS arrival an earlier day already counted stays there: an official call after midnight must not move it into this day.
  if (prev && sameBusAndStop && (gps && !prev.gps || sameSource && prev.at < at || !gps && prev.gps && prev.at < day.start)) return;
  const trip = p.match.trip, calendar = ds.calendars[trip.serviceId]!;
  const dayType = isNjtHoliday(p.serviceDate) ? 'holiday' : dayTypeOf(calendar, p.serviceDate);
  const scheduled = trip.estimated?.includes(i) || tripNamesWrong(trip.serviceId, p.serviceDate) ? undefined : tripArrivalAt(ds, trip, p.serviceDate, i);
  const delay = scheduled !== undefined && canMeasure ? at - scheduled : null;
  if (prev && (!sameBusAndStop || (sameSource && prev.at === at && prev.delay !== null && delay !== null && prev.delay !== delay))) {
    prev.conflict = true;
    if (inDay(at, day)) {
      work.exclusions++;
      work.uncertain[p.bus] = true;
      work.uncertain[prev.bus] = true;
    }
    return;
  }
  if (!prev || at < prev.at || (!gps && prev.gps))
    work.stops[key] = { bus: p.bus, at, stop, delay, group: `${p.match.route}|${p.match.direction}|${dayType}`,
      rush: scheduled !== undefined && isRush(scheduled, p.serviceDate, dayType), conflict: prev?.conflict, ...(gps ? { gps: true } : {}) };
}

/** Older replay checkpoints stored one route instead of a list. */
type GhostRouteHint = { routes?: readonly string[]; route?: string };
export type GhostFixRow = { vehicleId: string; observedAt: number; lat: number; lon: number; tripInstanceId?: string } & GhostRouteHint;
type RecordGhostFix = (row: GhostFixRow, receivedAt: number) => false | void;
type PendingGhostFix = ({ lat: number; lon: number; tripInstanceId?: string; receivedAt: number } & GhostRouteHint)
  | { positionless: true };

export function flushGhostFixes(work: TroubleWork, record: RecordGhostFix, before = Infinity) {
  for (const [time, fixes] of Object.entries(work.ghostFixes ?? {})) {
    const observedAt = Number(time);
    if (observedAt >= before) continue;
    const assignments = work.ghostAssignments?.[time];
    for (const [bus, fix] of Object.entries(fixes)) {
      if (fix && !('positionless' in fix) && (!fix.tripInstanceId || assignments?.[busKey(fix.tripInstanceId)] !== null)
        && record({ vehicleId: bus.slice(1), observedAt, lat: fix.lat, lon: fix.lon, tripInstanceId: fix.tripInstanceId,
        routes: fix.routes, route: fix.route }, fix.receivedAt) === false)
        work.ghostHasGap = true;
    }
    delete work.ghostFixes![time];
    if (work.ghostAssignments) delete work.ghostAssignments[time];
  }
  if (work.ghostAssignments && !Object.keys(work.ghostAssignments).length) delete work.ghostAssignments;
}

function foldGhostFixes(work: TroubleWork, batch: TroubleBatch, context: ReturnType<typeof matchContext>): boolean {
  const { quality, receivedAt } = batch;
  const census = quality.feedState === 'ok' && freshSource(quality.generatedAt, receivedAt)
    && quality.censusAvailable === true && batch.census ? batch.census : undefined;
  const pending = work.ghostFixes ??= {};
  const assign = (at: number, instance: string, bus: string) => {
    // Checkpoints from before the assignment map still carry the exact rows in their fix buffer.
    const fixes = pending[at] ??= {}, times = work.ghostAssignments ??= {};
    const assignments = times[at] ??= Object.fromEntries(Object.entries(fixes).flatMap(([key, fix]) =>
      fix && !('positionless' in fix) && fix.tripInstanceId ? [[busKey(fix.tripInstanceId), key.slice(1)]] as const : []));
    const key = busKey(instance), prior = assignments[key];
    if (prior !== undefined && prior !== bus) {
      assignments[key] = null;
      work.ghostHasGap = true;
    } else assignments[key] = bus;
  };
  if (reportedGhostConflicts(quality)) {
    const conflicts = batch.ghostConflicts;
    for (const value of conflicts ?? []) {
      if (!Array.isArray(value)) continue;
      const bus = ghostBusId(value[0]), at: unknown = value[1];
      if (bus && freshSource(at, receivedAt)) (pending[at] ??= {})[busKey(bus)] = null;
    }
    // The census alone cannot identify every conflict, especially when capped or from an older journal.
    if (!conflicts) for (const [time, fixes] of Object.entries(pending))
      if (freshSource(Number(time), receivedAt)) for (const bus of Object.keys(fixes)) fixes[bus] = null;
  }
  if (!census) return false;
  for (const value of census) {
    const row = object(value);
    if (!row || (row.qualification !== 'unmatched' && row.qualification !== 'invalid-position-or-time')
      || position(row.lat, row.lon) || !freshSource(row.observedAt, receivedAt)) continue;
    const bus = ghostBusId(row.vehicleId);
    if (!bus) continue;
    const fixes = pending[row.observedAt] ??= {}, key = busKey(bus), prior = fixes[key];
    if (prior === undefined) fixes[key] = { positionless: true };
    else if (prior && !('positionless' in prior)) {
      fixes[key] = null;
      work.ghostHasGap = true;
    }
  }
  if (batch.omissionReason && batch.omissionReason !== 'predictions-payload-limit') return false;
  const rows: Row[] = [];
  // Deduplicated matched fixes in old and new journals use the source clock, just like the census.
  // They go first, so an identical census repeat never replaces the row that names the trip (Neon, #428).
  for (const value of batch.records) {
    const row = object(value), observation = object(row?.observation);
    if (row?.source !== LIVE_SOURCE || row.feedVersion !== batch.feedVersion || row.receivedAt !== receivedAt
      || row.generatedAt !== quality.generatedAt || !observation || !fresh(observation.observedAt, receivedAt)) continue;
    rows.push(observation.sourceAt === undefined ? observation : { ...observation, observedAt: observation.sourceAt });
  }
  for (const value of census) {
    const row = object(value);
    if (row?.qualification === 'matched' || row?.qualification === 'unmatched') rows.push(row);
  }
  for (const row of rows) {
    const bus = ghostBusId(row.vehicleId), fix = position(row.lat, row.lon);
    if (!bus || !freshSource(row.observedAt, receivedAt)) continue;
    const assignment = typeof row.tripInstanceId === 'string' ? row.tripInstanceId : undefined;
    if (assignment) assign(row.observedAt, assignment, bus);
    if (!fix) continue;
    const fixes = pending[row.observedAt] ??= {}, key = busKey(bus), prior = fixes[key];
    if (prior === null) continue;
    const tripRoute = typeof row.tripId === 'string' ? context.tripRoutes.get(row.tripId) : undefined;
    const routes = tripRoute ? [tripRoute] : typeof row.routeId === 'string' ? context.routeNames.get(row.routeId) : undefined;
    const previous = prior && !('positionless' in prior) ? prior.routes ?? (prior.route ? [prior.route] : undefined) : undefined;
    const compatible = previous && routes ? previous.filter(route => routes.includes(route)) : previous ?? routes;
    if (prior && ('positionless' in prior || prior.lat !== fix.lat || prior.lon !== fix.lon
      || (prior.tripInstanceId && assignment && prior.tripInstanceId !== assignment)
      || compatible?.length === 0)) {
      fixes[key] = null;
      work.ghostHasGap = true;
    } else if (!prior || (!prior.tripInstanceId && assignment)) {
      fixes[key] = { ...fix, tripInstanceId: assignment, receivedAt, routes: compatible };
    } else if (routes) prior.routes = compatible;
  }
  return true;
}

const reportedGhostConflicts = (quality: Row) =>
  (integer(quality.conflicts) && quality.conflicts > 0) || (integer(quality.outOfOrder) && quality.outOfOrder > 0);

export function foldGhostPoll(work: TroubleWork, day: Window, attempt: number, batch: TroubleBatch | undefined,
  context: ReturnType<typeof matchContext> | undefined, ghost: { record: RecordGhostFix; earlyStart: number }) {
  const receiptEnd = day.end + LIVE_MAX_AGE_MS;
  // Batches replay in attempt order and a receipt cannot precede its attempt.
  flushGhostFixes(work, ghost.record, attempt - LIVE_MAX_AGE_MS);
  const usable = batch && context && foldGhostFixes(work, batch, context) && batch.receivedAt - attempt <= MAX_POLL_GAP;
  if (attempt >= ghost.earlyStart && (!usable || batch?.quality.ghostFixesOmitted !== false || batch?.quality.collectorInterruptions !== undefined
    || (batch && reportedGhostConflicts(batch.quality))))
    work.ghostHasGap = true;
  // Trips whose -10 minute window opens before the Trouble Tracker day need their own gap check there,
  // or a missed early poll could leave a 'complete' rollup (CodeRabbit, #428).
  if (ghost.earlyStart < day.start && attempt >= ghost.earlyStart && !work.ghostEarlyDone) {
    if (attempt - (work.ghostEarlyThrough ?? ghost.earlyStart) > MAX_POLL_GAP) work.ghostHasGap = true;
    if (attempt >= day.start) work.ghostEarlyDone = true;
    else if (usable) work.ghostEarlyThrough = attempt;
    else work.ghostHasGap = true;
  }
  if (attempt > receiptEnd) {
    if (!usable || attempt - (work.ghostThrough ?? work.through) > MAX_POLL_GAP) work.ghostHasGap = true;
    if (usable) work.ghostThrough = attempt;
  }
  return !!usable;
}

/** One missed answer loses nothing: the next one comes 30 seconds later, and a GPS place stays current for two minutes. */
function noteGoodPoll(work: TroubleWork, day: Window, attempt: number) {
  // Work saved before this was counted keeps the strict rule for what it already read.
  if (work.holes === undefined) { work.holes = work.gaps + work.archiveGaps; work.lastGood = attempt; }
  const since = attempt - Math.max(work.lastGood ?? 0, day.start - MAX_POLL_GAP);
  // Time, not a count of failed polls: a poll that was never made leaves no row to count.
  if (attempt >= day.start && since > MAX_POLL_GAP) work.missedMs = (work.missedMs ?? 0) + since - POLL_MS;
  if (attempt >= day.start && since > LIVE_MAX_AGE_MS) work.holes++;
  work.lastGood = attempt;
}

export function foldPoll(work: TroubleWork, day: Window, attempt: number, batch?: TroubleBatch, context?: ReturnType<typeof matchContext>,
  ghost?: { record: RecordGhostFix; troubleStart: number; earlyStart: number }) {
  // Journal rows arrive in attempt order. A retry can repeat a committed poll, including its coverage counts.
  if (work.lastAttempt > 0 && attempt <= work.lastAttempt) return;
  const receiptEnd = day.end + LIVE_MAX_AGE_MS;
  if (ghost) {
    foldGhostPoll(work, day, attempt, batch, context, ghost);
    if (attempt > receiptEnd) return;
    if (attempt < ghost.troubleStart) return;
  }
  const lastAttempt = work.lastAttempt;
  work.lastAttempt = attempt;
  for (const [key, [carry]] of Object.entries(work.gps))
    if (attempt - carry[0] > GPS_CONTINUITY_MS) delete work.gps[key];
  const close = lastAttempt > 0 && attempt - lastAttempt <= MAX_POLL_GAP;
  if (!close && attempt >= day.start && lastAttempt < receiptEnd) work.gaps++;
  const inside = inDay(attempt, day);
  if (inside) work.polls++;
  const q = batch?.quality;
  if (!batch || !context || !q) {
    if (attempt >= day.start - MAX_POLL_GAP && attempt <= receiptEnd) work.archiveGaps++;
    return;
  }
  const received = batch.receivedAt;
  const predictionsOnly = batch.omissionReason === 'predictions-payload-limit';
  const usable = q.feedState === 'ok' && freshSource(q.generatedAt, received) && q.censusAvailable === true && batch.census
    && (!batch.omissionReason || predictionsOnly);
  const paced = received - attempt <= MAX_POLL_GAP;
  const interrupted = q.collectorInterruptions !== undefined;
  const priorHealthy = close && work.lastHealthy === lastAttempt && !interrupted && paced;
  if (!usable) {
    if (attempt >= day.start - MAX_POLL_GAP && attempt <= receiptEnd) work.gaps++;
    return;
  }
  if (inside) {
    work.usablePolls++;
    if (predictionsOnly) work.predictionOmissions++;
  }
  if ((interrupted || !paced) && attempt >= day.start - MAX_POLL_GAP && attempt <= receiptEnd) work.gaps++;
  work.lastHealthy = paced ? attempt : 0;
  if (attempt >= day.start && attempt <= receiptEnd && (priorHealthy || attempt - day.start <= MAX_POLL_GAP))
    work.through = attempt;

  const matches = new Map<string, Presence>();
  const trips = new Map<string, string>();
  const vehicles = new Map<string, string>();
  const conflicts = new Set<string>();
  let old = 0, current = 0;
  for (const item of batch.census!) {
    const row = object(item);
    const observed = typeof row?.observedAt === 'number' && Number.isFinite(row.observedAt) && inDay(row.observedAt, day);
    if (row?.qualification === 'stale' || (row?.qualification === 'matched' && !freshSource(row.observedAt, received))) old += Number(inside || observed);
    else if (row?.qualification === 'matched') current++;
    const instance = typeof row?.tripInstanceId === 'string' ? row.tripInstanceId : '';
    const trip = typeof row?.tripId === 'string' ? row.tripId : instance.slice(0, instance.lastIndexOf('@'));
    // A pinned, known trip on another corridor route is outside this report. An unmatched report stays an exclusion.
    if (trip && !context.matches.has(trip) && context.tripRoutes.has(trip)) continue;
    const p = row && qualified(row, received, context);
    if (!p) {
      // A rejected report counts against the day it describes: a lookahead poll after midnight can carry a
      // stale bus last seen before it (CodeRabbit on #380). Empty lookahead polls stay eligible for complete.
      if (inside || observed) work.exclusions++;
      continue;
    }
    const tripTime = JSON.stringify([p.instance, p.at]), busTime = JSON.stringify([p.bus, p.at]);
    const otherBus = trips.get(tripTime), otherTrip = vehicles.get(busTime);
    if (otherBus && otherBus !== p.bus) conflicts.add(tripTime);
    if (otherTrip && otherTrip !== p.instance) conflicts.add(busTime);
    trips.set(tripTime, p.bus);
    vehicles.set(busTime, p.instance);
    matches.set(reportKey(p), p);
  }
  // A few buses always have a GPS place more than two minutes old, so they are only left out. When they are at least half
  // of the buses, NJ Transit's GPS as a whole has stopped moving, and this poll is a gap.
  if (old && old >= current) work.gaps++;
  else if (paced) noteGoodPoll(work, day, attempt);

  const seen = new Set<string>();
  for (const [key, p] of matches) {
    if (conflicts.has(JSON.stringify([p.instance, p.at])) || conflicts.has(JSON.stringify([p.bus, p.at]))) {
      matches.delete(key);
      if (inDay(p.at, day)) { work.exclusions++; work.uncertain[p.bus] = true; }
      continue;
    }
    if (inDay(p.at, day)) { work.buses[p.bus] = true; seen.add(p.bus); }
  }
  work.peak = Math.max(work.peak, seen.size);
  if (inside && integer(q.conflicts) && q.conflicts > 0) work.exclusions += q.conflicts;

  for (const value of batch.records) {
    const record = object(value), observation = object(record?.observation), call = object(observation?.stopCall);
    if (!record || !observation || !isTroubleRoute(record.route) || (observation.stopCall !== undefined && !call)) continue;
    const at = observation.observedAt;
    // The census preserves the agency clock; GPS can clamp a slightly early report to receipt time.
    const sourceAt = observation.sourceAt ?? at;
    const p = matches.get(JSON.stringify([typeof observation.vehicleId === 'string' ? busKey(observation.vehicleId) : null, observation.tripInstanceId, sourceAt]));
    // Census and conflict checks already count the exclusions for GPS-only records without a match.
    if (!p && !call) continue;
    if (!p || !fresh(at, received) || !freshSource(sourceAt, received) || record.source !== LIVE_SOURCE
      || record.feedVersion !== batch.feedVersion || record.receivedAt !== received || record.generatedAt !== q.generatedAt
      || record.serviceDate !== p.serviceDate || record.route !== p.match.route || record.direction !== p.match.direction) {
      if (inside) work.exclusions++;
      continue;
    }
    if (call) {
      const i = call.stopIndex;
      if (call.status === 'stopped_at' && integer(i) && i >= 0 && typeof call.stopId === 'string' && p.match.stopIds[i] === call.stopId)
        sampleStop(work, day, context.ds, p, i, at, priorHealthy, false);
      else if (inside) work.exclusions++;
      continue;
    }
    if (!validFix(observation)) continue;
    const point = { at, lat: observation.lat, lon: observation.lon };
    if (!onTripRun(point, tripTimeAt(context.ds, p.match.trip, p.serviceDate, 0),
      tripTimeAt(context.ds, p.match.trip, p.serviceDate, p.match.stopIds.length - 1), p.match.line.stops.at(-1))) continue;
    const { line } = p.match, key = JSON.stringify([p.instance, p.bus, line.fingerprint]);
    const saved = work.gps[key], before = saved?.[0];
    if (before && at <= (before[3] ?? before[0])) continue;
    // A fix stamped ahead of our clock is first moved back to receipt time, then repeats at its own time.
    // The repeat is the same fix: it must not move the carry's clock and shrink the next bracket (Neon, #519).
    if (saved?.[2] !== undefined && sourceAt <= saved[2]) continue;
    const { passes, carry } = gpsPasses(line.stops, [point], before);
    if (carry) {
      // A reset can advance the carry's clock without establishing a real arrival bound.
      const clean = carry[0] === at && carry[3] === undefined
        && (before === undefined || (before[3] === undefined && at - before[0] <= GPS_BRACKET_MS));
      work.gps[key] = [carry, clean, sourceAt];
    }
    for (const pass of passes) {
      // gpsPasses excludes stop 0: a waiting bus there gives no departure time.
      const measured = priorHealthy && saved?.[1] === true && pass.notBefore !== undefined && at - pass.notBefore <= MAX_POLL_GAP;
      const reached = pass.at - placeAgeOn(p.serviceDate);
      sampleStop(work, day, context.ds, p, pass.stopIndex, reached, measured, true);
      // Taken back before midnight, the pass counts on the day that is ending, and so does its bus, also when every report
      // of it came after midnight (CodeRabbit, #755).
      if (inDay(reached, day)) work.buses[p.bus] = true;
    }
  }
  if (Object.keys(work.gps).length > MAX_GPS_CONTINUITY) {
    work.gps = Object.fromEntries(Object.entries(work.gps)
      .sort(([, [a]], [, [b]]) => b[0] - a[0]).slice(0, MAX_GPS_CONTINUITY));
  }
}

/** Day totals count buses. Inside a route's rush and normal groups `measuredBuses` counts trips: the stored field keeps its
 * name because renaming it would reject every saved day. */
export interface Bucket { measuredBuses: number; late5: number; late10: number; worstDelayMs: number | null }
export interface RushGroup {
  route: Route; direction: 0 | 1; dayType: DayType; rush: Bucket; normal: Bucket;
}
export interface DailyRush extends RushGroup {
  comparison: 'ready' | 'incomplete' | 'insufficient';
  rushLate5Rate: number | null; normalLate5Rate: number | null;
  rushLate10Rate: number | null; normalLate10Rate: number | null;
}
export interface DayReport {
  date: string; busesSeen: number | null; peak: number | null; late5: number | null; late10: number | null;
  worstDelayMs: number | null; worstDelayMinutes: number | null;
  measuredBuses: number; unknownLatenessBuses: number; stopSamples: number;
  coverage: { status: 'complete' | 'partial' | 'missing'; polls: number; usablePolls: number; gaps: number;
    exclusions: number; predictionOmissions: number; archiveGaps: number; continuity: 'seeded' | 'uncertain' };
  rush: DailyRush[];
}

const putWorst = (byBus: Map<string, number>, bus: string, delay: number) =>
  byBus.set(bus, Math.max(byBus.get(bus) ?? -Infinity, delay));
function bucket(byBus: Map<string, number>): Bucket {
  let late5 = 0, late10 = 0, worstDelayMs: number | null = null;
  for (const delay of byBus.values()) {
    if (delay >= 300_000) late5++;
    if (delay >= 600_000) late10++;
    if (delay > 0) worstDelayMs = Math.max(worstDelayMs ?? 0, delay);
  }
  return { measuredBuses: byBus.size, late5, late10, worstDelayMs };
}
export const groupKey = (group: Pick<RushGroup, 'route' | 'direction' | 'dayType'>) => `${group.route}|${group.direction}|${group.dayType}`;
export function dailyRush(group: RushGroup, complete: boolean): DailyRush {
  const ready = complete && group.rush.measuredBuses > 0 && group.normal.measuredBuses > 0;
  return { ...group, comparison: ready ? 'ready' : complete ? 'insufficient' : 'incomplete',
    rushLate5Rate: ready ? group.rush.late5 / group.rush.measuredBuses : null,
    normalLate5Rate: ready ? group.normal.late5 / group.normal.measuredBuses : null,
    rushLate10Rate: ready ? group.rush.late10 / group.rush.measuredBuses : null,
    normalLate10Rate: ready ? group.normal.late10 / group.normal.measuredBuses : null };
}
export function finishDay(work: TroubleWork, date: string, w: Window): DayReport {
  const measured = new Map<string, number>();
  // One entry per trip, so a bus that makes ten trips is ten chances to be late, not one. The first counted stop decides
  // the group and rush or normal, so a trip that runs past the end of rush hour is not counted twice.
  const trips = new Map<string, { first: number; group: string; rush: boolean; delay: number }>();
  const uncertain = new Set(Object.keys(work.uncertain));
  // A trip that left before midnight was counted on that day, by its stops up to midnight. Its stops after midnight still count as
  // stops and for their bus here, but not as a second trip: the 11:40 PM bus was one run checked on each of two days (Jan 1, 2027).
  const leftEarlier = new Set<string>();
  for (const [key, stop] of Object.entries(work.stops)) if (stop.at < w.start && !stop.conflict && stop.delay !== null) leftEarlier.add(key.slice(0, key.lastIndexOf(',')));
  let stopSamples = 0;
  for (const [key, stop] of Object.entries(work.stops)) {
    if (!inDay(stop.at, w)) continue;
    if (stop.conflict || stop.delay === null) { uncertain.add(stop.bus); continue; }
    putWorst(measured, stop.bus, stop.delay);
    stopSamples++;
    if (leftEarlier.has(key.slice(0, key.lastIndexOf(',')))) continue;
    const [instance, index] = JSON.parse(key) as [string, number], trip = trips.get(instance);
    const start = trip && trip.first < index ? trip : { first: index, group: stop.group, rush: stop.rush };
    trips.set(instance, { first: start.first, group: start.group, rush: start.rush, delay: Math.max(trip?.delay ?? -Infinity, stop.delay) });
  }
  const windows = new Map<string, [Map<string, number>, Map<string, number>]>();
  for (const [instance, trip] of trips) {
    if (!windows.has(trip.group)) windows.set(trip.group, [new Map(), new Map()]);
    windows.get(trip.group)![trip.rush ? 0 : 1].set(instance, trip.delay);
  }
  const totals = bucket(measured);
  const gaps = work.gaps + Number(work.through < w.end + LIVE_MAX_AGE_MS - MAX_POLL_GAP);
  // Short gaps stay in the count, but the day is partial only when more than a hundredth of its time, or over two minutes in a row, is missing.
  const ended = (work.lastGood ?? 0) >= w.end + LIVE_MAX_AGE_MS - MAX_POLL_GAP;
  const status = !work.usablePolls && !Object.keys(work.buses).length ? 'missing'
    : !ended || (work.holes ?? 1) || (work.missedMs ?? 0) > (w.end - w.start) / 100 ? 'partial' : 'complete';
  const seen = Object.keys(work.buses);
  const knowCounts = seen.length > 0 || (status === 'complete' && work.exclusions === 0);
  const rush = [...windows.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, [busy, normal]]) => {
    const [route, direction, dayType] = key.split('|');
    return dailyRush({ route: route as Route, direction: Number(direction) as 0 | 1, dayType: dayType as DayType,
      rush: bucket(busy), normal: bucket(normal) }, status === 'complete');
  });
  for (const bus of seen) if (!measured.has(bus)) uncertain.add(bus);
  return { date: isoDate(date), busesSeen: knowCounts ? seen.length : null, peak: knowCounts ? work.peak : null,
    late5: measured.size ? totals.late5 : null, late10: measured.size ? totals.late10 : null,
    worstDelayMs: totals.worstDelayMs, worstDelayMinutes: totals.worstDelayMs === null ? null : Math.round(totals.worstDelayMs / 60_000),
    measuredBuses: measured.size, unknownLatenessBuses: uncertain.size, stopSamples,
    coverage: { status, polls: work.polls, usablePolls: work.usablePolls, gaps, archiveGaps: work.archiveGaps,
      exclusions: work.exclusions, predictionOmissions: work.predictionOmissions, continuity: work.continuitySeeded ? 'seeded' : 'uncertain' }, rush };
}
