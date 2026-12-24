import type { BusSession, PositionRecord } from './busLock';
import { byId } from './datasetIndex';
import { gpsPasses, type GpsCarry } from './gpsArrivals';
import { tripStopTimes } from './schedule';
import type { Dataset, TripInstanceId } from './types';

export interface LockedRideGpsState {
  carry: GpsCarry;
  /** -1 with zero timestamps until a stop counts. */
  reached: number;
  at: number;
  observedAt: number;
  vehicleId: string;
}

/** Pin the update to its trip before sending it through the reducer. The saved session already has that key. */
export type LockedRideGpsUpdate = LockedRideGpsState & { tripInstanceId: TripInstanceId };

export const gpsPassBlocked = (s: BusSession): boolean =>
  s.phase === 'left' || s.phase === 'ended' || ['needs_confirmation', 'cancelled', 'ended'].includes(s.lock.status);

const isLockedOfficialPosition = (p: PositionRecord, s: BusSession) =>
  p.source === 'official' && p.vehicleId === s.lock.vehicleId && p.tripInstanceId === s.departure.tripInstanceId;

const carryTime = (carry: GpsCarry) => carry[3] ?? carry[0];

/** NJ Transit can label a bus with its next trip while it finishes the one before, often on the same streets the
 *  other way. Fixes from more than this long before the trip leaves its first stop say nothing about this trip. */
export const GPS_BEFORE_START_MS = 3 * 60_000;

/** `want` is the rider's drop-off stop index, when known: its own pass time is kept (see below). */
export function lockedRideGpsPass(ds: Dataset, s: BusSession, want?: number): LockedRideGpsUpdate | undefined {
  const { lock, departure, history } = s;
  const last = lock.last;
  if (ds.meta.demo || gpsPassBlocked(s) || !lock.vehicleId || lock.tripInstanceId !== departure.tripInstanceId
    || last?.tripInstanceId !== departure.tripInstanceId || last.vehicleId !== lock.vehicleId) return;
  const old = s.gpsPass?.vehicleId === lock.vehicleId ? s.gpsPass : undefined;
  const since = old ? carryTime(old.carry) : -Infinity;
  // A vehicle that is accepted again starts from its new fixes, not from before the intervening replacement.
  const fixes = history.filter(p => p.observedAt > since && p.observedAt <= last.observedAt
    && p.tripInstanceId === departure.tripInstanceId);
  let start = fixes.length;
  while (start > 0 && fixes[start - 1]!.vehicleId === lock.vehicleId) start--;
  if (start === fixes.length) return;
  const startsAt = tripStopTimes(ds, departure)[0]?.at;
  if (startsAt === undefined) return;
  const stopById = byId(ds).stops;
  const stops = departure.pattern.stopIds.map(id => stopById.get(id));
  let carry = old?.carry;
  let { reached, at, observedAt } = old ?? { reached: -1, at: 0, observedAt: 0 };
  for (const fix of fixes.slice(start)) {
    if (!isLockedOfficialPosition(fix, s) || fix.observedAt < startsAt - GPS_BEFORE_START_MS) continue;
    // Evaluate each fix so the pass records the fix that proved it, even when a packet has multiple fixes.
    const result = gpsPasses(stops, [{ at: fix.observedAt, lat: fix.lat, lon: fix.lon }], carry);
    carry = result.carry;
    // One lone fix cannot tell a bus that passed from one seen for the first time somewhere along the line, so a
    // pass counts only with an earlier accepted fix behind it (the rule Transit Trouble measures by). A stop NJ
    // Transit says this trip skips never counts. When one pair of fixes brackets several stops, the drop-off is
    // the one recorded, so it keeps its own time instead of a later stop's (CodeRabbit, #522).
    const proven = result.passes.filter(found => found.notBefore !== undefined && !s.stopChanges?.indices.includes(found.stopIndex));
    const pass = proven.find(found => found.stopIndex === want) ?? proven.at(-1);
    if (pass) {
      reached = pass.stopIndex;
      at = pass.at;
      observedAt = fix.observedAt;
    }
  }
  if (!carry || (old && carry.length === old.carry.length && carry.every((part, i) => part === old.carry[i]))) return;
  return { carry, reached, at, observedAt, vehicleId: lock.vehicleId, tripInstanceId: departure.tripInstanceId };
}

/** Validate saved or incoming carry against the accepted positions of this exact lock. */
export function validLockedRideGpsPass(value: unknown, s: BusSession): value is LockedRideGpsState {
  if (!value || typeof value !== 'object' || Object.keys(value).some(key => !['carry', 'reached', 'at', 'observedAt', 'vehicleId'].includes(key))) return false;
  const { carry, reached, at, observedAt, vehicleId } = value as LockedRideGpsState;
  const { lock, departure } = s, last = lock.last;
  if (!vehicleId || vehicleId !== lock.vehicleId || lock.tripInstanceId !== departure.tripInstanceId
    || last?.tripInstanceId !== departure.tripInstanceId || last.vehicleId !== vehicleId
    || !Array.isArray(carry) || (carry.length !== 3 && carry.length !== 5)) return false;
  // A saved carry can precede the retained samples (for example when newer fixes are off route).
  const withinHistory = s.history.some(p => isLockedOfficialPosition(p, s)
    && carryTime(carry) <= p.observedAt && p.observedAt <= last.observedAt);
  const max = departure.pattern.stopIds.length - 1;
  const time = (n: number) => Number.isSafeInteger(n) && n > 0;
  const position = (n: number) => Number.isFinite(n) && n >= 0 && n <= max;
  return withinHistory
    && Number.isInteger(reached) && (reached === -1 || (reached >= 1 && reached <= max))
    // The detector's own count can be ahead: it also counts a stop seen at one lone fix, which is no proof here.
    && Number.isInteger(carry[2]) && carry[2] >= reached && carry[2] <= max
    && time(carry[0]) && position(carry[1])
    && (carry.length === 3 || (time(carry[3]!) && carry[3]! > carry[0] && position(carry[4]!)))
    && (reached === -1 ? at === 0 && observedAt === 0 : time(at) && time(observedAt) && at <= observedAt && observedAt <= carry[0]);
}
