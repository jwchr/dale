// Bus Lock keeps three kinds of evidence separate: the published trip, actual vehicle
// observations, and a rider's explicit reports. A timer or phone location never creates a report.
import { validDestinationArrival, type DestinationArrival } from './destinationArrival';
import { createLock, reduceLock, type TripLock, type VehicleObservation } from './lock';
import { gpsPassBlocked, validLockedRideGpsPass, type LockedRideGpsState, type LockedRideGpsUpdate } from './lockedRideGps';
import { nyTerminalAt } from './place';
import type { Dataset, Departure, LockableDeparture, TripInstanceId } from './types';

export type RiderPhase = 'viewing' | 'following' | 'passed' | 'waiting' | 'arrived' | 'onboard' | 'left' | 'ended';
export type RiderReportKind = 'no_bus' | 'arrived' | 'boarded' | 'left' | 'passed_without_stopping' | 'capacity';
/** A rider's own look at how full the bus was (issue #33). Not an official occupancy reading. */
export type CapacityLevel = 'seats' | 'standing' | 'full';
export type PositionSource = 'official' | 'demo';

export interface PositionRecord extends VehicleObservation {
  source: PositionSource;
  /** Receipt time is deliberately separate from the vehicle's observedAt timestamp. */
  receivedAt: number;
}

export interface RiderReport {
  /** An ephemeral observation-session identifier, not a person or device identifier. */
  sessionId: string;
  tripInstanceId: TripInstanceId;
  stopId: string;
  stopIndex: number;
  kind: RiderReportKind;
  /** Updated only by a rider action, never by polling or a foreground heartbeat. */
  reportedAt: number;
  /** The rider's wait began here. Required for no_bus; late check-ins do not cover earlier time. */
  waitingSince?: number;
  /** Only on a capacity report: what this rider saw. */
  capacity?: CapacityLevel;
  /** Fixed when the report is made and never changed, so a clock change never makes it look like a new report (#455).
   *  Reports saved before #455 have none: reportId derives the same value from their original time. */
  id?: string;
}

/** A report's identity: its saved id, or for older reports the ride, kind and original time it was made with. */
export const reportId = (r: Pick<RiderReport, 'id' | 'sessionId' | 'kind' | 'reportedAt'>): string => r.id ?? `${r.sessionId.slice(0, 80)}|${r.kind}|${r.reportedAt}`;

export interface BusSession {
  id: string;
  /** The exact trip/date stay fixed. Only choose_stop or follow can change the boarding stop. */
  departure: LockableDeparture;
  lock: TripLock;
  phase: RiderPhase;
  waitingSince?: number;
  /** Last explicit rider action; ticks and fetched GPS do not imply an active observer. */
  lastActionAt: number;
  reports: RiderReport[];
  /** Actual accepted GPS observations only. Unreported intervals remain gaps. */
  history: PositionRecord[];
  lastReceivedAt?: number;
  /** Known skipped stops remain a warning for this trip until it ends; never assume a detour was undone. */
  stopChanges?: { indices: number[]; observedAt: number };
  /** When NJ Transit last reported this trip cancelled, kept after the live answers stop. */
  cancelledAt?: number;
  /** A checked feed gap or a lost connection to Dale is separate from the last vehicle report. */
  officialFeed?: { state: OfficialFeedState; checkedAt: number };
  /** Source and receipt time for the pending identity change, which is not accepted history. */
  pendingPosition?: PositionRecord;
  /** First supported destination event, retained through ride completion. */
  destinationArrival?: DestinationArrival;
  /** Pattern positions at the rider's New York station. Back-to-back ones are one place to a rider, so a stop call
   *  at the next one never means the bus left (Codex review of #332). Absent when the lock was made without a dataset. */
  terminalIndices?: number[];
  /** Accepted official "stopped at" reports, one per bus and stop, kept apart from the 120-entry history so a long
   *  ride never forgets that the bus already passed a stop (Greptile review of #348). */
  stopCalls?: PositionRecord[];
  /** GPS pass estimate and coordinate-free carry, kept even after its fixes leave history. */
  gpsPass?: LockedRideGpsState;
}

type OfficialFeedState = 'ok' | 'missing' | 'ambiguous' | 'unreachable';
export const isOfficialFeedGap = (state?: OfficialFeedState): boolean => state === 'missing' || state === 'ambiguous';

function ageLock(lock: TripLock, now: number, state?: OfficialFeedState): TripLock {
  const aged = reduceLock(lock, { type: 'tick', now });
  if (aged.status !== 'tracked') return aged;
  if (state === 'unreachable' && (lock.status === 'stale' || lock.status === 'vanished')) return lock;
  if (aged.last && isOfficialFeedGap(state)) return lock.status === 'stale' ? lock : { ...aged, status: 'stale' };
  return aged;
}

/** A bounded in-memory history, not an archive or a promise of pre-lock coverage. */
export const MAX_POSITION_HISTORY = 120;
/** A provisional report lifetime, to be calibrated on real rides; not an operational guarantee. */
export const REPORT_TTL_MS = 10 * 60_000;

/** Pattern positions at the rider's own New York station (Port Authority or the GWB Bus Station), from the
 *  schedule; empty when the rider's stop is not one. Only that station counts, so the two never merge (CodeRabbit #424). */
export function terminalIndicesFor(ds: Dataset, stopIds: readonly string[], stopIndex: number | null): number[] {
  const at = nyTerminalAt(ds, stopIndex === null ? undefined : stopIds[stopIndex]);
  return at ? stopIds.flatMap((id, i) => nyTerminalAt(ds, id) === at ? [i] : []) : [];
}

export function createBusSession(dep: LockableDeparture, now: number, sessionId?: string, ds?: Dataset): BusSession {
  const terminalIndices = ds ? terminalIndicesFor(ds, dep.pattern.stopIds, dep.stopIndex) : [];
  return {
    // A caller creating shared sessions must supply a server-validated random identifier.
    // The deterministic fallback is sufficient for this device-local, pure domain layer.
    id: sessionId ?? `${dep.tripInstanceId}/${dep.stopIndex}/${now}`,
    departure: { ...dep, route: { ...dep.route }, pattern: { ...dep.pattern, stopIds: [...dep.pattern.stopIds] } },
    lock: createLock(dep.tripInstanceId, now),
    phase: dep.stopIndex === null ? 'following' : 'viewing',
    lastActionAt: now,
    reports: [],
    history: [],
    ...(terminalIndices.length ? { terminalIndices } : {}),
  };
}

export type BusSessionEvent =
  /** terminalIndices: `terminalIndicesFor` at the new stop. The reducer has no schedule, so the caller supplies them;
   *  without them the stop-by-stop rule applies (CodeRabbit #424: a followed bus had none to keep). */
  | { type: 'choose_stop'; departure: Departure; now: number; terminalIndices?: number[] }
  | { type: 'follow'; now: number }
  | { type: 'destination_arrival'; arrival: DestinationArrival; now: number }
  | { type: 'gps_pass'; value: LockedRideGpsUpdate }
  | { type: 'start_waiting' | Exclude<RiderReportKind, 'capacity'> | 'end' | 'tick' | 'confirm_pending' | 'reject_pending'; now: number }
  | { type: 'capacity'; level: CapacityLevel; now: number }
  | { type: 'observation'; obs: VehicleObservation; source: PositionSource; receivedAt: number }
  | { type: 'official_skips'; tripInstanceId: TripInstanceId; indices: number[]; observedAt: number; now: number }
  | { type: 'feed_status'; tripInstanceId: TripInstanceId; state: OfficialFeedState; now: number }
  | { type: 'official_cancellation'; tripInstanceId: TripInstanceId; observedAt?: number; now: number };

const finiteTime = (n: number): boolean => Number.isFinite(n) && n >= 0;
const isClosed = (s: BusSession): boolean => s.phase === 'left' || s.phase === 'ended';

function validObservation(o: VehicleObservation, receivedAt: number): boolean {
  return typeof o.tripInstanceId === 'string' && o.tripInstanceId.trim().length > 0
    && typeof o.vehicleId === 'string' && o.vehicleId.trim().length > 0
    && finiteTime(receivedAt) && finiteTime(o.observedAt) && o.observedAt > 0 && o.observedAt <= receivedAt
    && Number.isFinite(o.lat) && o.lat >= -90 && o.lat <= 90
    && Number.isFinite(o.lon) && o.lon >= -180 && o.lon <= 180;
}

function historyWith(history: PositionRecord[], record: PositionRecord): PositionRecord[] {
  if (history.some((p) => p.vehicleId === record.vehicleId && p.tripInstanceId === record.tripInstanceId && p.observedAt === record.observedAt)) return history;
  return [...history, record].sort((a, b) => a.observedAt - b.observedAt).slice(-MAX_POSITION_HISTORY);
}

/** Keeps one accepted official stop call per bus and stop on this trip, the newest. Bounded by the trip's stop count. */
function stopCallsWith(s: BusSession, record: PositionRecord): PositionRecord[] | undefined {
  const call = record.stopCall, ids = s.departure.pattern.stopIds;
  if (record.source !== 'official' || record.tripInstanceId !== s.departure.tripInstanceId || !call || call.status !== 'stopped_at'
    || !Number.isInteger(call.stopIndex) || call.stopIndex < 0 || call.stopIndex >= ids.length || ids[call.stopIndex] !== call.stopId) return s.stopCalls;
  const old = s.stopCalls ?? [];
  const same = old.find((p) => p.vehicleId === record.vehicleId && p.stopCall!.stopIndex === call.stopIndex);
  if (same && same.observedAt >= record.observedAt) return old;
  return [...old.filter((p) => p !== same), record];
}

function riderReport(s: BusSession, kind: RiderReportKind, now: number, phase: RiderPhase = s.phase, capacity?: CapacityLevel): BusSession {
  if (s.departure.stopIndex === null) return s;
  const stopId = s.departure.pattern.stopIds[s.departure.stopIndex];
  if (!stopId) return s;
  const report: RiderReport = {
    sessionId: s.id,
    tripInstanceId: s.departure.tripInstanceId,
    stopId,
    stopIndex: s.departure.stopIndex,
    kind,
    reportedAt: now,
    // A crowding answer does not need to say when this rider started waiting.
    ...(s.waitingSince === undefined || kind === 'capacity' ? {} : { waitingSince: s.waitingSince }),
    ...(capacity === undefined ? {} : { capacity }),
  };
  report.id = reportId(report);
  // Repeated "still no bus" taps refresh one observation, never create extra votes.
  const reports = s.reports.filter((r) => !(r.sessionId === report.sessionId && r.stopId === report.stopId && r.kind === report.kind));
  return { ...s, phase, lastActionAt: now, reports: [...reports, report] };
}

/** Evidence past the last back-to-back call at this stop or New York station. An explicit stop call wins. */
export function passedEvidence(s: BusSession): { source: 'official' | 'gps'; observedAt: number } | undefined {
  const dep = s.departure, stopIndex = dep.stopIndex;
  if (stopIndex === null) return;
  const ids = dep.pattern.stopIds, term = new Set(s.terminalIndices ?? []);
  let end = stopIndex;
  while (end + 1 < ids.length && (ids[end + 1] === ids[stopIndex] || (term.has(stopIndex) && term.has(end + 1)))) end++;
  const beyond = (index: number) => index > end && !s.stopChanges?.indices.includes(index);
  let official: PositionRecord | undefined;
  for (const p of s.stopCalls ?? []) {
    if (p.vehicleId === s.lock.vehicleId && p.tripInstanceId === dep.tripInstanceId && p.stopCall && beyond(p.stopCall.stopIndex)
      && (!official || p.observedAt > official.observedAt)) official = p;
  }
  if (official) return { source: 'official', observedAt: official.observedAt };
  const gps = s.gpsPass;
  if (gps && gps.vehicleId === s.lock.vehicleId && beyond(gps.reached)) return { source: 'gps', observedAt: gps.observedAt };
}

function passedPhase(s: BusSession): BusSession {
  // A rider who said the bus arrived may already be on it, so a later stop never takes away "I boarded" (Codex, #332).
  if (!['viewing', 'waiting'].includes(s.phase) || !s.lock.last || s.lock.last.tripInstanceId !== s.departure.tripInstanceId
    || gpsPassBlocked(s)) return s;
  return passedEvidence(s) ? { ...s, phase: 'passed' } : s;
}

/** A detour, vehicle replacement or discarded saved estimate can remove the supporting evidence. */
export function clearUnsupportedPassedPhase(s: BusSession): BusSession {
  return s.phase === 'passed' && !gpsPassBlocked(s) && !passedEvidence(s)
    ? { ...s, phase: s.waitingSince === undefined ? 'viewing' : 'waiting' } : s;
}

/**
 * Pull Dale's own stamps that lie after `now` back to `now`. They are written on the app clock, so a change in Dale's
 * clock correction can leave them in the future, and the reducer ignores every event (taps, GPS) earlier than them.
 * One rule everywhere: pulled back, never held or hidden (Codex reviews of #455). Agency times (GPS fixes) are left as
 * NJ Transit sent them. Reports are pulled back too, so a cleared history cannot get them back later (Greptile, #455),
 * and a "No bus yet" report never starts waiting after it was sent. When a position or feed check arrived (receivedAt,
 * checkedAt) is Dale's own stamp too, so an arrival at the drop-off is never held back by a receipt time in the future
 * (CodeRabbit review of #455).
 */
export function clampFutureStamps(session: BusSession, now: number): BusSession {
  const ahead = (t: number | undefined) => t !== undefined && t > now;
  if (!finiteTime(now) || !(ahead(session.lock.lockedAt) || ahead(session.lastActionAt) || ahead(session.waitingSince)
    || ahead(session.lastReceivedAt) || ahead(session.officialFeed?.checkedAt) || ahead(session.pendingPosition?.receivedAt)
    || session.history.some(p => ahead(p.receivedAt)) || (session.stopCalls ?? []).some(p => ahead(p.receivedAt))
    || session.reports.some(r => ahead(r.reportedAt) || ahead(r.waitingSince)))) return session;
  const pull = (t: number) => Math.min(t, now);
  const received = (p: PositionRecord) => (ahead(p.receivedAt) ? { ...p, receivedAt: now } : p);
  return {
    ...session,
    lock: { ...session.lock, lockedAt: pull(session.lock.lockedAt) },
    lastActionAt: pull(session.lastActionAt),
    ...(session.waitingSince !== undefined ? { waitingSince: pull(session.waitingSince) } : {}),
    ...(session.lastReceivedAt !== undefined ? { lastReceivedAt: pull(session.lastReceivedAt) } : {}),
    ...(session.officialFeed ? { officialFeed: { ...session.officialFeed, checkedAt: pull(session.officialFeed.checkedAt) } } : {}),
    ...(session.pendingPosition ? { pendingPosition: received(session.pendingPosition) } : {}),
    history: session.history.map(received),
    ...(session.stopCalls ? { stopCalls: session.stopCalls.map(received) } : {}),
    reports: session.reports.map(r => {
      if (!ahead(r.reportedAt) && !ahead(r.waitingSince)) return r;
      // The id keeps the report's original identity, so history never counts it twice (Codex review of #455).
      const reportedAt = pull(r.reportedAt);
      return { ...r, id: reportId(r), reportedAt, ...(r.waitingSince !== undefined ? { waitingSince: Math.min(r.waitingSince, reportedAt) } : {}) };
    }),
  };
}

export function reduceBusSession(session: BusSession, event: BusSessionEvent): BusSession {
  if (isClosed(session)) return session;
  if (event.type === 'gps_pass') {
    if (gpsPassBlocked(session) || !event.value || typeof event.value !== 'object') return session;
    const { tripInstanceId, ...gpsPass } = event.value;
    if (tripInstanceId !== session.departure.tripInstanceId || !validLockedRideGpsPass(gpsPass, session)) return session;
    const old = session.gpsPass;
    if (old && old.vehicleId === gpsPass.vehicleId
      && (gpsPass.reached < old.reached || gpsPass.carry[0] < old.carry[0]
        || gpsPass.observedAt < old.observedAt || (gpsPass.reached === old.reached && gpsPass.at !== old.at))) return session;
    return passedPhase(clearUnsupportedPassedPhase({ ...session, gpsPass }));
  }
  const now = event.type === 'observation' ? event.receivedAt : event.now;
  if (!finiteTime(now) || now < session.lock.lockedAt) return session;

  switch (event.type) {
    case 'follow':
      return ['viewing', 'waiting', 'passed'].includes(session.phase) && now >= session.lastActionAt
        ? { ...session, departure: { ...session.departure, stopIndex: null }, phase: 'following', waitingSince: undefined, lastActionAt: now } : session;
    case 'choose_stop': {
      const dep = event.departure, old = session.departure;
      // Supply the scheduled departure at the new stop, not the old stop's clock time.
      if (!['viewing', 'waiting', 'following', 'passed'].includes(session.phase) || now < session.lastActionAt
        || dep.tripInstanceId !== old.tripInstanceId || dep.tripId !== old.tripId || dep.serviceDate !== old.serviceDate
        || dep.pattern.id !== old.pattern.id || dep.pattern.routeId !== old.pattern.routeId || dep.route.id !== old.route.id
        || dep.pattern.directionId !== old.pattern.directionId || dep.pattern.stopIds.join() !== old.pattern.stopIds.join()
        || !Number.isInteger(dep.stopIndex) || dep.stopIndex <= (old.stopIndex ?? -1) || dep.stopIndex >= old.pattern.stopIds.length - 1
        || old.pattern.noPickup?.includes(dep.stopIndex) || dep.pattern.noPickup?.includes(dep.stopIndex)
        || session.stopChanges?.indices.includes(dep.stopIndex) || !finiteTime(dep.departs) || dep.arrivesEnd !== old.arrivesEnd) return session;
      const next = { ...old, stopIndex: dep.stopIndex, departs: dep.departs, estimated: dep.estimated };
      const term = event.terminalIndices?.filter((i) => Number.isInteger(i) && i >= 0 && i < old.pattern.stopIds.length);
      const { terminalIndices: _old, ...rest } = session;
      return passedPhase({ ...rest, ...(term?.length ? { terminalIndices: term } : {}), departure: next, phase: 'waiting', waitingSince: now, lastActionAt: now });
    }
    case 'destination_arrival': {
      const a = event.arrival, dep = session.departure;
      return session.phase !== 'following' && !session.destinationArrival && validDestinationArrival(a) && a.tripInstanceId === dep.tripInstanceId
        && a.stopIndex > (dep.stopIndex ?? -1) && dep.pattern.stopIds[a.stopIndex] === a.stopId && !dep.pattern.noDropOff?.includes(a.stopIndex)
        && a.recordedAt === now && a.at >= session.lock.lockedAt && a.at <= now && session.lock.status !== 'needs_confirmation'
        && session.lock.status !== 'cancelled' && session.lock.status !== 'ended'
        && (a.source === 'rider' ? session.phase === 'onboard'
          : !session.stopChanges?.indices.includes(a.stopIndex) && a.vehicleId === session.lock.vehicleId)
        ? { ...session, destinationArrival: { ...a } } : session;
    }
    case 'observation': {
      if (!validObservation(event.obs, now) || (event.source !== 'official' && event.source !== 'demo')) return session;
      if (session.lastReceivedAt !== undefined && now < session.lastReceivedAt) return session;
      const o: VehicleObservation = {
        tripInstanceId: event.obs.tripInstanceId, vehicleId: event.obs.vehicleId,
        observedAt: event.obs.observedAt, lat: event.obs.lat, lon: event.obs.lon,
        ...(event.obs.stopCall ? { stopCall: { ...event.obs.stopCall } } : {}),
      };
      if (o.tripInstanceId !== session.departure.tripInstanceId && o.vehicleId !== session.lock.vehicleId) return session;
      // An old vehicle reassignment must not displace a more recent pending match or observation.
      if (o.tripInstanceId === session.departure.tripInstanceId && o.vehicleId !== session.lock.vehicleId
        && session.lock.last && o.observedAt <= session.lock.last.observedAt) return session;
      const conflicts = (o.tripInstanceId === session.departure.tripInstanceId && o.vehicleId !== session.lock.vehicleId)
        || (o.tripInstanceId !== session.departure.tripInstanceId && o.vehicleId === session.lock.vehicleId);
      if (conflicts && session.pendingPosition && o.observedAt <= session.pendingPosition.observedAt) return session;

      const record: PositionRecord = { ...o, source: event.source, receivedAt: now };
      // Age the observation immediately. Fetching a ten-minute-old position now does not make it live.
      const lock = ageLock(reduceLock(session.lock, { type: 'observation', obs: o }), now, session.officialFeed?.state);
      const accepted = lock.last === o;
      const pending = lock.pending === o;
      return passedPhase({
        ...session, lock, lastReceivedAt: now,
        history: accepted ? historyWith(session.history, record) : session.history,
        stopCalls: accepted ? stopCallsWith(session, record) : session.stopCalls,
        pendingPosition: pending ? record : session.pendingPosition,
      });
    }
    case 'official_skips': {
      if (event.tripInstanceId !== session.departure.tripInstanceId || !finiteTime(event.observedAt) || event.observedAt > now) return session;
      const indices = event.indices.filter((i) => Number.isInteger(i) && i >= 0 && i < session.departure.pattern.stopIds.length);
      if (!indices.length) return session;
      return clearUnsupportedPassedPhase({ ...session, stopChanges: { indices: [...new Set([...(session.stopChanges?.indices ?? []), ...indices])], observedAt: Math.max(session.stopChanges?.observedAt ?? 0, event.observedAt) } });
    }
    case 'feed_status': {
      if (event.tripInstanceId !== session.departure.tripInstanceId) return session;
      return { ...session, officialFeed: { state: event.state, checkedAt: now }, lock: ageLock(session.lock, now, event.state) };
    }
    case 'tick': {
      const lock = ageLock(session.lock, now, session.officialFeed?.state);
      return lock === session.lock ? session : { ...session, lock };
    }
    case 'official_cancellation': {
      const lock = reduceLock(session.lock, event);
      const reported = event.tripInstanceId === session.departure.tripInstanceId && event.observedAt !== undefined
        && finiteTime(event.observedAt) && event.observedAt <= now ? Math.max(session.cancelledAt ?? 0, event.observedAt) : session.cancelledAt;
      if (lock === session.lock && reported === session.cancelledAt) return session;
      return { ...session, lock: { ...lock, pending: undefined }, pendingPosition: undefined, ...(reported !== undefined ? { cancelledAt: reported } : {}) };
    }
    case 'confirm_pending': {
      const pending = session.lock.pending;
      // A replacement vehicle may be accepted on this trip. A different trip/date must be
      // selected explicitly as a NEW departure so its schedule and boarding stop cannot drift.
      if (session.lock.status !== 'needs_confirmation' || !pending || pending.tripInstanceId !== session.departure.tripInstanceId) return session;
      const lock = ageLock(reduceLock(session.lock, { type: 'confirm_pending' }), now, session.officialFeed?.state);
      const record = session.pendingPosition;
      const changed = lock.vehicleId !== session.lock.vehicleId;
      const next = {
        ...session, lock, pendingPosition: undefined,
        history: record && lock.last === pending ? historyWith(session.history, record) : session.history,
        stopCalls: record && lock.last === pending ? stopCallsWith(session, record) : session.stopCalls,
        ...(changed ? { gpsPass: undefined } : {}),
      };
      return passedPhase(changed && session.gpsPass ? clearUnsupportedPassedPhase(next) : next);
    }
    case 'reject_pending': {
      const lock = ageLock(reduceLock(session.lock, { type: 'reject_pending' }), now, session.officialFeed?.state);
      // Keeping the original bus re-checks its accepted stop reports, as confirming does (Codex, #332).
      return passedPhase(clearUnsupportedPassedPhase({ ...session, lock, pendingPosition: undefined }));
    }
    case 'start_waiting':
      return session.phase === 'viewing' && now >= session.lastActionAt
        ? passedPhase({ ...session, phase: 'waiting', waitingSince: now, lastActionAt: now }) : session;
    case 'no_bus':
      return session.phase === 'waiting' && session.waitingSince !== undefined
        && !session.reports.some((r) => r.kind === 'passed_without_stopping' && r.stopIndex === session.departure.stopIndex)
        && now >= session.departure.departs && now >= session.lastActionAt
        ? riderReport(session, 'no_bus', now) : session;
    case 'passed_without_stopping':
      return session.phase === 'waiting' && now >= session.lastActionAt
        ? riderReport(session, event.type, now) : session;
    case 'arrived':
      return session.phase === 'waiting' && now >= session.lastActionAt
        ? riderReport(session, 'arrived', now, 'arrived') : session;
    case 'capacity': {
      // Only someone who saw the bus can say how full it was: after it arrived, on board, or as it passed by.
      const sawIt = session.phase === 'arrived' || session.phase === 'onboard'
        || (session.phase === 'waiting' && session.reports.some((r) => r.kind === 'passed_without_stopping' && r.stopIndex === session.departure.stopIndex));
      return sawIt && ['seats', 'standing', 'full'].includes(event.level) && now >= session.lastActionAt
        ? riderReport(session, 'capacity', now, session.phase, event.level) : session;
    }
    case 'boarded':
      // A rider who boarded but tapped late, after the feed showed the bus beyond their stop, can still say so (passed).
      return (session.phase === 'waiting' || session.phase === 'arrived' || session.phase === 'passed') && now >= session.lastActionAt
        ? riderReport(session, 'boarded', now, 'onboard') : session;
    case 'left': {
      if ((session.phase !== 'waiting' && session.phase !== 'arrived') || now < session.lastActionAt) return session;
      const s = riderReport(session, 'left', now, 'left');
      return { ...s, lock: reduceLock(s.lock, { type: 'end' }) };
    }
    case 'end':
      return now >= session.lastActionAt
        ? { ...session, phase: 'ended', lastActionAt: now, lock: reduceLock(session.lock, { type: 'end' }) } : session;
  }
}

export interface ScheduleProjection {
  /** This is timetable progress, never an observed geographic location or arrival confirmation. */
  estimated: true;
  basis: 'schedule';
  computedAt: number;
  kind: 'before_start' | 'between' | 'after_end' | 'overdue_unknown' | 'unavailable';
  fromIndex?: number;
  toIndex?: number;
  fraction?: number;
  reason?: 'invalid_schedule' | 'identity_conflict' | 'cancelled' | 'session_ended';
}

export function getScheduleProjection(session: BusSession, stopTimes: readonly { stopId: string; at: number }[], now: number): ScheduleProjection {
  const base = { estimated: true as const, basis: 'schedule' as const, computedAt: now };
  if (isClosed(session)) return { ...base, kind: 'unavailable', reason: 'session_ended' };
  if (session.lock.status === 'cancelled') return { ...base, kind: 'unavailable', reason: 'cancelled' };
  if (session.lock.status === 'needs_confirmation') return { ...base, kind: 'unavailable', reason: 'identity_conflict' };
  const valid = finiteTime(now) && stopTimes.length > 1
    && stopTimes.length === session.departure.pattern.stopIds.length
    && stopTimes.every((t, i) => finiteTime(t.at) && t.stopId === session.departure.pattern.stopIds[i]
      && (i === 0 || t.at >= stopTimes[i - 1]!.at));
  if (!valid) return { ...base, kind: 'unavailable', reason: 'invalid_schedule' };
  // The rider still waiting after their scheduled time does not see an invented bus travel
  // past them. A no-bus report supplies no position from which to extrapolate a fresh ETA.
  if (session.phase === 'waiting' && now >= session.departure.departs) return { ...base, kind: 'overdue_unknown' };
  const first = stopTimes[0]!;
  const last = stopTimes[stopTimes.length - 1]!;
  if (now < first.at) return { ...base, kind: 'before_start', fromIndex: 0, toIndex: 0, fraction: 0 };
  if (now >= last.at) return { ...base, kind: 'after_end', fromIndex: stopTimes.length - 1, toIndex: stopTimes.length - 1, fraction: 1 };
  // Find the next strictly later time; equal-time stops are valid and never divide by zero.
  const toIndex = stopTimes.findIndex((t) => t.at > now);
  const fromIndex = Math.max(0, toIndex - 1);
  const from = stopTimes[fromIndex]!;
  const to = stopTimes[toIndex]!;
  return { ...base, kind: 'between', fromIndex, toIndex, fraction: (now - from.at) / (to.at - from.at) };
}

/**
 * Select only fresh, unresolved upstream warnings for this exact trip instance. It does not
 * infer cancellation, confidence percentages, crowd size or an ongoing observer from a report.
 * A Worker must validate input/session identity and enforce expiry server-side before sharing.
 */
export function activeDownstreamReports(reports: readonly RiderReport[], tripInstanceId: TripInstanceId, targetStopIndex: number, now: number, ttlMs = REPORT_TTL_MS): RiderReport[] {
  if (!finiteTime(now) || !Number.isInteger(targetStopIndex) || targetStopIndex < 0 || !Number.isFinite(ttlMs) || ttlMs <= 0) return [];
  const relevant = reports.filter((r) => r.tripInstanceId === tripInstanceId
    && typeof r.sessionId === 'string' && r.sessionId.length > 0 && typeof r.stopId === 'string' && r.stopId.length > 0
    && Number.isInteger(r.stopIndex) && r.stopIndex >= 0 && r.stopIndex < targetStopIndex
    && finiteTime(r.reportedAt) && r.reportedAt <= now && now - r.reportedAt < ttlMs
    && (r.kind !== 'no_bus' || (r.waitingSince !== undefined && finiteTime(r.waitingSince) && r.waitingSince <= r.reportedAt)));

  const candidates = relevant.filter((r) => r.kind === 'no_bus' || r.kind === 'passed_without_stopping');
  const latest = new Map<string, RiderReport>();
  for (const report of candidates) {
    // A pass-up is an explicit sighting. This observer cannot subsequently claim this
    // same departure has never been seen; keep the pass-up instead of changing its meaning.
    if (report.kind === 'no_bus' && relevant.some((other) => other.sessionId === report.sessionId && other.stopIndex === report.stopIndex
      && other.stopId === report.stopId && other.kind === 'passed_without_stopping')) continue;
    if (report.kind === 'no_bus' && relevant.some((other) => other.stopId === report.stopId && other.stopIndex === report.stopIndex
      && (other.kind === 'arrived' || other.kind === 'boarded' || other.kind === 'passed_without_stopping') && other.reportedAt >= report.reportedAt)) continue;
    // The most recent check-in for a session is one report, regardless of repeated taps.
    const key = report.sessionId;
    const prev = latest.get(key);
    if (!prev || report.reportedAt > prev.reportedAt || (report.reportedAt === prev.reportedAt && report.kind === 'passed_without_stopping')) latest.set(key, report);
  }
  return [...latest.values()].sort((a, b) => b.reportedAt - a.reportedAt);
}
