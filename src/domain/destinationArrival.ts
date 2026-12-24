import { byId } from './datasetIndex.ts';
// Destination evidence is separate from seeing the bus at the boarding stop or ending a ride.
import type { BusSession } from './busLock';
import type { Dataset } from './types';
import { tripArrivalAt } from './schedule';
import { distanceM } from './direction';
import { isNyTerminal } from './place';
import { LIVE_MAX_AGE_MS, validServiceDate } from './liveBus';
export interface DestinationArrival {
  tripInstanceId: string; stopId: string; stopIndex: number; destination: string; route: string;
  source: 'njt_stopped_at' | 'gps_estimate' | 'rider'; at: number; recordedAt: number; scheduledAt?: number; vehicleId?: string;
}
const time = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && Number.isFinite(new Date(v).getTime());
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 300 && !/[\u0000-\u001f\u007f]/.test(v);
export function validDestinationArrival(v: unknown): v is DestinationArrival {
  if (!v || typeof v !== 'object') return false;
  const a = v as DestinationArrival, date = typeof a.tripInstanceId === 'string' && a.tripInstanceId.split('@');
  return !!date && date.length === 2 && text(date[0]) && validServiceDate(date[1]!) && text(a.stopId) && text(a.destination) && text(a.route)
    && Number.isInteger(a.stopIndex) && a.stopIndex > 0 && a.stopIndex < 5000
    && ['njt_stopped_at', 'gps_estimate', 'rider'].includes(a.source) && time(a.at) && time(a.recordedAt) && a.at <= a.recordedAt
    && (a.scheduledAt === undefined || time(a.scheduledAt)) && (a.vehicleId === undefined || text(a.vehicleId))
    && (a.source === 'rider' || text(a.vehicleId));
}
function base(ds: Dataset, s: BusSession, index: number, now: number) {
  const dep = s.departure, stop = byId(ds).stops.get(dep.pattern.stopIds[index] ?? '');
  const trip = byId(ds).trips.get(dep.tripId);
  if (!stop || !trip || index <= (dep.stopIndex ?? -1) || dep.pattern.noDropOff?.includes(index) || !time(now) || now < s.lastActionAt) return;
  const scheduledAt = tripArrivalAt(ds, trip, dep.serviceDate, index);
  return { tripInstanceId: dep.tripInstanceId, stopId: stop.id, stopIndex: index, destination: stop.name, route: dep.route.shortName,
    recordedAt: now, ...(scheduledAt === undefined ? {} : { scheduledAt }) };
}
export function reportedDestinationArrival(ds: Dataset, s: BusSession, index: number, now: number): DestinationArrival | undefined {
  if (s.destinationArrival || s.phase !== 'onboard' || ['needs_confirmation', 'cancelled', 'ended'].includes(s.lock.status)) return;
  const value = base(ds, s, index, now);
  return value && { ...value, source: 'rider', at: now, ...(s.lock.vehicleId ? { vehicleId: s.lock.vehicleId } : {}) };
}
const freshAt = (at: number, now: number) => at <= now && now - at <= LIVE_MAX_AGE_MS;
function freshOfficialPosition(ds: Dataset, s: BusSession, index: number, now: number) {
  if (s.phase === 'following' || ds.meta.demo || s.destinationArrival || ['left', 'ended'].includes(s.phase) || s.lock.status !== 'tracked'
    || s.officialFeed?.state !== 'ok' || !freshAt(s.officialFeed.checkedAt, now) || s.stopChanges?.indices.includes(index)) return;
  const last = s.lock.last;
  const record = [...s.history].reverse().find(p => p.source === 'official' && p.tripInstanceId === s.departure.tripInstanceId
    && p.vehicleId === s.lock.vehicleId && p.observedAt === last?.observedAt);
  return record && record.observedAt >= s.lock.lockedAt && freshAt(record.observedAt, now) && freshAt(record.receivedAt, now) ? record : undefined;
}
/** Automatic arrival evidence in a New York terminal counts only at the trip's final stop, after any staging stops. */
const staging = (ds: Dataset, s: BusSession, index: number) =>
  isNyTerminal(byId(ds).stops.get(s.departure.pattern.stopIds[index] ?? '')?.terminal) && index !== s.departure.pattern.stopIds.length - 1;
/** First fresh official STOPPED_AT sample at the exact selected drop-off, not an exact arrival instant. */
export function observedDestinationArrival(ds: Dataset, s: BusSession, index: number, now: number): DestinationArrival | undefined {
  const record = freshOfficialPosition(ds, s, index, now);
  const call = record?.stopCall;
  if (!record || !call || call.stopIndex !== index || call.status !== 'stopped_at') return;
  const value = base(ds, s, index, now);
  if (!value || call.stopId !== value.stopId) return;
  const stop = byId(ds).stops.get(value.stopId)!;
  if (staging(ds, s, index)) return;
  if (stop.lat === undefined || stop.lon === undefined || distanceM(record, { lat: stop.lat, lon: stop.lon }) > 60) return;
  return { ...value, source: 'njt_stopped_at', vehicleId: record.vehicleId, at: record.observedAt };
}

/**
 * The final stop can only be counted by gpsPasses at a fix there. Middle stops can also be bracketed. The recorded pass
 * must be at this stop itself: once the bus is recorded further along, its time belongs to that later stop, so the
 * arrival here stays unknown rather than borrowing it.
 */
export function gpsDestinationArrival(ds: Dataset, s: BusSession, index: number, now: number): DestinationArrival | undefined {
  const gps = s.gpsPass, record = freshOfficialPosition(ds, s, index, now);
  if (!gps || !record || gps.vehicleId !== record.vehicleId || gps.reached !== index || staging(ds, s, index)
    || gps.at < s.lock.lockedAt
    || gps.observedAt > record.observedAt || !freshAt(gps.observedAt, now)) return;
  const value = base(ds, s, index, now);
  return value && { ...value, source: 'gps_estimate', vehicleId: gps.vehicleId, at: gps.at };
}
export const ARRIVAL_KEY = 'arriba.arrival.v1';
export const ARRIVAL_RETENTION_MS = 7 * 86400_000;
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined;
export function readLastArrival(store: Store, now: number): DestinationArrival | undefined {
  try {
    const value: unknown = JSON.parse(store?.getItem(ARRIVAL_KEY) ?? 'null');
    // An arrival saved after the app clock (a clock correction changed since) is still a past ride: shown, never hidden or
    // deleted for it (Codex reviews of #455).
    if (validDestinationArrival(value) && now - value.recordedAt <= ARRIVAL_RETENTION_MS) return kept(value);
    if (!(value && typeof value === 'object' && time((value as { clearedAt?: unknown }).clearedAt))) store?.removeItem(ARRIVAL_KEY);
  } catch { /* Corrupt or blocked storage never prevents riding. */ }
}
// Explicit scalar allowlist: no GPS history or additional packet fields are archived here.
const kept = ({ tripInstanceId, stopId, stopIndex, destination, route, source, at, recordedAt, scheduledAt, vehicleId }: DestinationArrival) =>
  ({ tripInstanceId, stopId, stopIndex, destination, route, source, at, recordedAt, scheduledAt, vehicleId });
const arrivalKey = (a: DestinationArrival) => `${a.tripInstanceId}/${a.stopId}/${a.at}`;
const MAX_DISMISSED = 10;
// Saved dismissals: a short list of arrival keys (one string before round 12 of #455).
const dismissedOf = (p: { dismissed?: unknown } | null | undefined): string[] =>
  Array.isArray(p?.dismissed) ? p.dismissed.filter((d): d is string => typeof d === 'string')
    : typeof p?.dismissed === 'string' ? [p.dismissed] : [];
/**
 * Saves the ride's arrival, or with none dismisses one. `shown` is the arrival the rider dismissed: when another tab has
 * since saved a different one, that one is kept, so a dismissal hides only what the rider saw (Codex review of #455).
 * Dismissed arrivals are remembered by key in a short list, so a ride resumed in any tab, even after a clock change, never
 * brings one back, and two tabs dismissing different arrivals both stay dismissed (Codex reviews of #455).
 */
export function saveLastArrival(store: Store, arrival: DestinationArrival | undefined, now = Date.now(), shown?: DestinationArrival): boolean {
  try {
    let previous: { clearedAt?: unknown; dismissed?: unknown } | undefined;
    try { previous = JSON.parse(store?.getItem(ARRIVAL_KEY) ?? 'null'); } catch { /* A malformed old result is replaced. */ }
    const dismissed = dismissedOf(previous);
    if (!arrival) {
      const hid = shown ?? (validDestinationArrival(previous) ? previous : undefined);
      const list = [...new Set([...dismissed, ...(hid ? [arrivalKey(hid)] : [])])].slice(-MAX_DISMISSED);
      // Another tab saved a different arrival since: it stays, with this dismissal remembered.
      if (shown && validDestinationArrival(previous) && arrivalKey(previous) !== arrivalKey(shown)) { store?.setItem(ARRIVAL_KEY, JSON.stringify({ ...kept(previous), dismissed: list })); return true; }
      store?.setItem(ARRIVAL_KEY, JSON.stringify({ clearedAt: now, ...(list.length ? { dismissed: list } : {}) })); return true;
    }
    if (!validDestinationArrival(arrival)) return false;
    // A dismissal that names its arrivals hides only those; the time test is only for older dismissals without names
    // (Codex review of #455: a fast clock must not hide a different, later arrival).
    if (previous && previous.dismissed !== undefined) { if (dismissed.includes(arrivalKey(arrival))) return false; }
    else if (previous && time(previous.clearedAt) && previous.clearedAt <= now && arrival.recordedAt <= previous.clearedAt) return false;
    store?.setItem(ARRIVAL_KEY, JSON.stringify({ ...kept(arrival), ...(dismissed.length ? { dismissed } : {}) }));
  } catch { /* Device-local convenience only. */ }
  return true;
}
