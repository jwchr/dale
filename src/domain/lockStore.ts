import { byId } from './datasetIndex.ts';
import { validDestinationArrival } from './destinationArrival';
// Bus Lock on this phone across a refresh or a closed app (issue #53). The saved lock keeps its
// original timestamps, so a report from 8:10 still reads 8:10 after reopening, and GPS ages honestly.
// A saved lock is only offered back (never resumed silently) and only while it still matches the
// loaded schedule, its trip, and its day. The invented demo is never saved.
import type { BusSession } from './busLock';
import { terminalIndicesFor } from './busLock';
import { CLOCK_SKEW_IGNORE_MS } from './serverClock';
import { KEPT_MAX } from './lock';
import type { Dataset, Departure } from './types';
import { tripTimeAt } from './schedule';
import { samePlace } from './place';

export const LOCK_KEY = 'arriba.lock.v1';
/** Where live mode keeps its lock (App's storageKey adds `.g2` for live GTFS stops); locked-phone rides only come from it. */
export const LIVE_LOCK_KEY = `${LOCK_KEY}.g2`;
/** A lock is offered back until this long after its trip's scheduled end. */
export const RESUME_AFTER_END_MS = 2 * 3600_000;

export interface SavedLock<L> {
  v: 1;
  feedVersion: string;
  savedAt: number;
  dep: Departure;
  leg: L;
  session: BusSession;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined;

export function saveLock<L>(store: Store, ds: Dataset, lock: { dep: Departure; leg: L; session: BusSession } | undefined, now: number): void {
  try {
    // The invented demo neither reads nor writes the saved lock, so opening it never touches a real one.
    if (ds.meta.demo) return;
    if (!lock || lock.session.phase === 'left' || lock.session.phase === 'ended') { store?.removeItem(LOCK_KEY); return; }
    const saved: SavedLock<L> = { v: 1, feedVersion: ds.meta.feedVersion, savedAt: now, dep: lock.dep, leg: lock.leg, session: lock.session };
    store?.setItem(LOCK_KEY, JSON.stringify(saved));
  } catch { /* storage full or blocked: the lock simply is not kept */ }
}

/**
 * The saved lock for this dataset and time. `lock` is set when it can be offered back. `held` is set when it is valid
 * but carries a time later than the app clock, which happens when Dale's clock correction changed after the lock was
 * saved (a phone that was fast, or fixed its own time while an old correction still applied). A held lock is neither
 * offered nor forgotten: offering it would show a GPS fix from the future as current and ignore the rider's taps as
 * earlier than the lock, so it waits until the app clock passes its stamps (Codex reviews of #455). Anything else
 * invalid is forgotten.
 */
export function readSavedLock<L>(store: Store, ds: Dataset, now: number): { lock?: SavedLock<L>; held?: true } {
  if (ds.meta.demo) return {};
  try {
    const saved = JSON.parse(store?.getItem(LOCK_KEY) ?? 'null') as SavedLock<L> | null;
    if (saved && saved.v === 1 && saved.feedVersion === ds.meta.feedVersion && validFor(ds, saved, now)) {
      if (aheadOf(saved.session, now)) return { held: true };
      // Rebuilt from the schedule every time, so a lock saved before this field existed still treats
      // back-to-back Port Authority stops as one place on Resume (Greptile on #332).
      const { terminalIndices: _old, ...session } = saved.session;
      const terminalIndices = terminalIndicesFor(ds, saved.dep.pattern.stopIds, saved.dep.stopIndex);
      return { lock: { ...saved, session: terminalIndices.length ? { ...session, terminalIndices } : session } };
    }
  } catch { /* Corrupt nested state must not prevent the app from opening. */ }
  forgetLock(store);
  return {};
}

/** The saved lock, if it can be offered back now; otherwise undefined (and forgotten unless it is held). */
export const loadLock = <L>(store: Store, ds: Dataset, now: number): SavedLock<L> | undefined => readSavedLock<L>(store, ds, now).lock;

/**
 * Whether a saved lock holds a time after `now`. Dale's own stamps must not be after it at all. Times from NJ Transit's
 * clock (GPS fixes) get the 10-second band Dale leaves uncorrected, so a phone a few seconds slow can still resume.
 */
function aheadOf(session: BusSession, now: number): boolean {
  const own = [session.lock.lockedAt, session.lastActionAt, session.waitingSince, session.lastReceivedAt, session.destinationArrival?.recordedAt];
  const agency = [session.lock.last?.observedAt, session.lock.pending?.observedAt];
  return own.some((t) => t !== undefined && t > now) || agency.some((t) => t !== undefined && t > now + CLOCK_SKEW_IGNORE_MS);
}

/**
 * The session id of the lock saved on this phone, read straight from storage so every tab sees the same
 * answer: undefined once it was unlocked, ended, left, corrupt, or kept long past its trip's end. Unlike
 * `loadLock` it needs no schedule and never forgets anything; it only says whether that lock still exists.
 */
export function savedLockSessionId(store: Store, now: number, key = LOCK_KEY): string | undefined {
  try {
    const saved = JSON.parse(store?.getItem(key) ?? 'null') as Partial<SavedLock<unknown>> | null;
    const session = saved?.session, end = saved?.dep?.arrivesEnd;
    if (!saved || saved.v !== 1 || !session || typeof session.id !== 'string' || session.phase === 'left' || session.phase === 'ended') return undefined;
    if (typeof end !== 'number' || !Number.isFinite(end) || now > end + RESUME_AFTER_END_MS) return undefined;
    return session.id;
  } catch { return undefined; }
}

export function forgetLock(store: Store): void {
  try { store?.removeItem(LOCK_KEY); } catch { /* nothing to forget */ }
}

function validFor<L>(ds: Dataset, s: SavedLock<L>, now: number): boolean {
  const dep = s.dep;
  const session = s.session;
  if (!dep || !session || typeof session.id !== 'string' || typeof dep.tripId !== 'string' || !Number.isFinite(dep.departs) || !Number.isFinite(dep.arrivesEnd)) return false;
  // The saved shape must be the one this version understands (bump `v` whenever BusSession changes).
  if (!Array.isArray(session.reports) || !Array.isArray(session.history) || !session.lock || !Number.isFinite(session.lastActionAt)) return false;
  if (session.terminalIndices !== undefined && (!Array.isArray(session.terminalIndices) || !session.terminalIndices.every((i) => Number.isInteger(i) && i >= 0 && i < dep.pattern.stopIds.length))) return false;
  if (session.stopChanges && (!Array.isArray(session.stopChanges.indices) || !session.stopChanges.indices.every((i) => Number.isInteger(i) && i >= 0 && i < dep.pattern.stopIds.length) || !Number.isFinite(session.stopChanges.observedAt))) return false;
  if (session.officialFeed && (!['ok', 'missing', 'ambiguous', 'unreachable'].includes(session.officialFeed.state) || !Number.isFinite(session.officialFeed.checkedAt))) return false;
  const optionalTime = (n: unknown) => n === undefined || (typeof n === 'number' && Number.isFinite(n) && n >= 0);
  if (!optionalTime(session.waitingSince) || !optionalTime(session.lastReceivedAt)
    || (session.phase === 'waiting' && session.waitingSince === undefined)
    || !Number.isFinite(session.lock.lockedAt) || (session.lock.vehicleId !== undefined && typeof session.lock.vehicleId !== 'string')) return false;
  // This commute-resume format requires a boarding stop; stop-less following has no commute leg.
  // A passed lock keeps its original stop and can resume for comparisons.
  // Same trip, same pattern, same boarding stop as the schedule now loaded.
  if (!Array.isArray(dep.pattern?.stopIds) || !dep.pattern.stopIds.every((id) => typeof id === 'string')) return false;
  if (!Number.isInteger(dep.stopIndex) || !/^\d{8}$/.test(dep.serviceDate) || dep.tripInstanceId !== `${dep.tripId}@${dep.serviceDate}`) return false;
  if (!['viewing', 'waiting', 'passed', 'arrived', 'onboard'].includes(session.phase) || session.lock.tripInstanceId !== dep.tripInstanceId) return false;
  if (!['scheduled_only', 'tracked', 'stale', 'vanished', 'needs_confirmation', 'cancelled'].includes(session.lock.status)) return false;
  const position = (p: NonNullable<BusSession['lock']['last']>) => p && typeof p.vehicleId === 'string' && typeof p.tripInstanceId === 'string'
    && (p.stopCall === undefined || (p.stopCall.status === 'stopped_at' && Number.isInteger(p.stopCall.stopIndex) && p.stopCall.stopIndex >= 0 && typeof p.stopCall.stopId === 'string'))
    && Number.isFinite(p.observedAt) && Number.isFinite(p.lat) && Math.abs(p.lat) <= 90 && Number.isFinite(p.lon) && Math.abs(p.lon) <= 180;
  if (session.lock.last && !position(session.lock.last) || session.lock.pending && !position(session.lock.pending)) return false;
  const kept = session.lock.kept as unknown;
  if (kept !== undefined && (!Array.isArray(kept) || kept.length > KEPT_MAX
    || !kept.every((k) => k && typeof k.tripInstanceId === 'string' && typeof k.vehicleId === 'string'))) return false;
  const record = (p: NonNullable<BusSession['pendingPosition']>) => position(p) && ['demo', 'official'].includes(p.source) && Number.isFinite(p.receivedAt);
  if (!session.history.every(record) || (session.pendingPosition !== undefined && !record(session.pendingPosition))) return false;
  // Stop calls are read back as stop reports (busLock.ts), so each must pass the same checks stopCallsWith uses
  // when it records one: official source, this exact trip, and a stop index that names this stop on the pattern.
  const calls = session.stopCalls as unknown, ids = dep.pattern.stopIds;
  if (calls !== undefined && (!Array.isArray(calls) || !calls.every((p) => p && record(p) && p.source === 'official'
    && p.tripInstanceId === dep.tripInstanceId && p.stopCall !== undefined && p.stopCall.stopIndex < ids.length
    && ids[p.stopCall.stopIndex] === p.stopCall.stopId))) return false;
  if (!session.reports.every((r) => r && ['no_bus', 'arrived', 'boarded', 'left', 'passed_without_stopping', 'capacity'].includes(r.kind)
    && Number.isFinite(r.reportedAt) && optionalTime(r.waitingSince) && typeof r.sessionId === 'string'
    && Number.isInteger(r.stopIndex) && r.stopId === dep.pattern.stopIds[r.stopIndex] && r.tripInstanceId === dep.tripInstanceId
    && (r.kind !== 'capacity' || ['seats', 'standing', 'full'].includes(r.capacity ?? '')))) return false;
  const leg = s.leg as { fromStopId?: unknown; toStopId?: unknown; routeIds?: unknown } | null;
  if (session.destinationArrival && (!validDestinationArrival(session.destinationArrival) || session.destinationArrival.tripInstanceId !== dep.tripInstanceId || typeof leg?.toStopId !== 'string' || !samePlace(ds, session.destinationArrival.stopId, leg.toStopId) || dep.pattern.stopIds[session.destinationArrival.stopIndex] !== session.destinationArrival.stopId || session.destinationArrival.at < session.lock.lockedAt)) return false;
  if (!leg || typeof leg.fromStopId !== 'string' || typeof leg.toStopId !== 'string' || !Array.isArray(leg.routeIds)
    || !leg.routeIds.every((id) => typeof id === 'string') || !samePlace(ds, leg.fromStopId, String(dep.pattern.stopIds[dep.stopIndex]))) return false;
  // Any Port Authority stop ID is the same place: a saved Port Authority commute can lock a late bus that leaves
  // from another Port Authority stop ID (Codex, #241); the exact trip and its stop index stay pinned above.
  const { trips, patterns } = byId(ds);
  const trip = trips.get(dep.tripId);
  const pattern = dep.pattern && patterns.get(dep.pattern.id);
  if (!trip || !pattern || trip.patternId !== pattern.id || pattern.stopIds.join() !== dep.pattern.stopIds.join()) return false;
  if (dep.route?.id !== pattern.routeId || typeof dep.route.shortName !== 'string' || typeof dep.pattern.headsign !== 'string') return false;
  if (dep.departs !== tripTimeAt(ds, trip, dep.serviceDate, dep.stopIndex) || dep.arrivesEnd !== tripTimeAt(ds, trip, dep.serviceDate, trip.times.length - 1)) return false;
  // Both saved copies must describe the same trip; use the checked copy on resume.
  if (JSON.stringify(session.departure) !== JSON.stringify(dep)) return false;
  if (pattern.stopIds[dep.stopIndex] === undefined || session.departure?.tripInstanceId !== dep.tripInstanceId) return false;
  if (session.phase === 'left' || session.phase === 'ended') return false;
  // Not long after the trip's scheduled end. Stamps later than now (a clock set back) hold the lock instead: aheadOf.
  if (now > dep.arrivesEnd + RESUME_AFTER_END_MS) return false;
  return true;
}
