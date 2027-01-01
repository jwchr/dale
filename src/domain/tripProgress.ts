import { hasCoordinates, type Located } from './direction';
// Trip progress while riding (owner request 2026-11-04): where the bus is along the line and whether
// it is ahead of or behind the timetable, from the freshest evidence available. Evidence, best first
// when equally fresh: the matched bus's GPS, the rider's own phone GPS (they are on the bus), and the
// rider's taps ("we're at this stop"). Without any, the position is the timetable's, labeled as such,
// and no ahead/behind is claimed. Pure: positions are passed in, nothing is stored here.
import { DEFAULT_TIMING } from './lock';
import { progressAlong } from './rideGuide';
import type { Stop } from './types';

export interface Fix { lat: number; lon: number; at: number; accuracyM: number }
export type EvidenceSource = 'tap' | 'phone_gps' | 'bus_gps';
export interface Milestone {
  index: number; at: number; source: EvidenceSource;
  /** Pulled back to now by clampMilestones: its real time is unknown, so it marks the stop reached but never times the bus. */
  clamped?: true;
}

/**
 * Marks a clock correction left stamped after `now` are pulled back to it, the same rule as Bus Lock's clampFutureStamps.
 * Their real time is unknown, so they keep the stop reached but are never used to place or time the bus, and their time
 * shows as an estimate (Codex reviews of #455). The caller saves the result, so a pulled-back mark keeps that time on later
 * ticks instead of moving forward with the clock. Returns the same array when nothing moved.
 */
export function clampMilestones(milestones: Milestone[], now: number): Milestone[] {
  if (!milestones.some((m) => m.at > now)) return milestones;
  return milestones.map((m) => (m.at > now ? { ...m, at: now, clamped: true as const } : m));
}

export interface ProgressInput {
  /** The trip's stops in order, with scheduled times (epoch ms). */
  stops: readonly (Stop | undefined)[];
  times: readonly number[];
  boardIndex: number;
  alightIndex: number;
  now: number;
  milestones: readonly Milestone[];
  phone?: Fix;
  bus?: Fix;
}

export type ProgressBasis = EvidenceSource | 'timetable';

export interface TripProgress {
  /** Fractional stop index (3.5 = halfway between stops 3 and 4). */
  position: number;
  /** True when the position is carried forward from older evidence at the same pace, not observed now. */
  projected: boolean;
  basis: ProgressBasis;
  observedAt?: number;
  /** Minutes behind (+) or ahead (−) of the timetable, rounded; 0 = within a minute; undefined without evidence. */
  delayMin?: number;
  /** Highest stop index confirmed reached (by a tap or a GPS fix at the stop). */
  reachedIndex: number;
  /** Scheduled arrival at the rider's stop, and the same shifted by the delay ("if it keeps this pace"). */
  alight: { scheduled: number; projected?: number };
}

/** A GPS fix this old or less precise is not used. */
export const FIX_MAX_AGE_MS = DEFAULT_TIMING.staleAfterMs;
export const FIX_MAX_ACCURACY_M = 150;
/** A fix this close to a stop counts as reaching it (and must itself be at least this precise). */
export const AT_STOP_M = 80;
/** A bus this near its first stop, in scheduled driving time, before its time is waiting there, not running ahead. */
export const FIRST_STOP_WAIT_MS = 2 * 60_000;
/** A tap says where the bus was then; after this long it no longer says anything about now. */
export const TAP_MAX_AGE_MS = 20 * 60_000;
const OFF_ROUTE_M = 400;

export const hasLocations = (stops: readonly (Stop | undefined)[]) => stops.length > 1 && stops.every(hasCoordinates);

/** Scheduled time at a fractional position along the trip. */
export function scheduledAt(times: readonly number[], p: number): number {
  const i = Math.max(0, Math.min(times.length - 2, Math.floor(p)));
  const f = Math.max(0, Math.min(1, p - i));
  return times[i]! + f * (times[i + 1]! - times[i]!);
}

/** Where the timetable puts the bus at `t`, as a fractional stop index, clamped to the trip. */
export function timetablePosition(times: readonly number[], t: number): number {
  if (t <= times[0]!) return 0;
  for (let i = 0; i < times.length - 1; i++) {
    const a = times[i]!, b = times[i + 1]!;
    if (t < b) return b > a ? i + (t - a) / (b - a) : i + 1;
  }
  return times.length - 1;
}

/** The trip position a GPS fix shows, or undefined when it is old, imprecise, off the route or ambiguous. */
export function fixPosition(stops: readonly (Stop | undefined)[], from: number, fix: Fix, now: number): number | undefined {
  if (!hasLocations(stops) || now - fix.at > FIX_MAX_AGE_MS || fix.at > now + 60_000 || fix.accuracyM > FIX_MAX_ACCURACY_M) return undefined;
  const line = stops as Located[];
  const r = progressAlong(line, Math.max(0, from - 1), line.length - 1, fix);
  return r && r.offM <= OFF_ROUTE_M ? r.progress : undefined;
}

/**
 * The stop a fix is at, for an automatic milestone: only the stop nearest the fix's own position along
 * the route (`position`, from fixPosition, which already refuses ambiguous fixes), only beyond `after`,
 * within AT_STOP_M, and only from a fix at least that precise. A street that doubles back can never
 * mark a later stop on the parallel side.
 */
export function stopReached(stops: readonly (Stop | undefined)[], after: number, fix: Fix, position: number | undefined): number | undefined {
  if (position === undefined || fix.accuracyM > AT_STOP_M) return undefined;
  const i = Math.round(position);
  const s = stops[i];
  return i > after && hasCoordinates(s) && metres(s, fix) <= AT_STOP_M ? i : undefined;
}

export function metres(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const kx = Math.cos((a.lat * Math.PI) / 180) * 111_320;
  return Math.hypot((a.lon - b.lon) * kx, (a.lat - b.lat) * 110_540);
}

/** NJ Transit can label a bus with its next trip while it finishes the one before, often on the same streets the
 *  other way. Fixes from more than this long before the trip leaves its first stop say nothing about this trip. */
export const GPS_BEFORE_START_MS = 3 * 60_000;

/**
 * Whether a fix can belong to the run itself. A bus waiting at Port Authority for its next trip into New York already
 * reports that trip, sometimes hours ahead: read as progress it had "reached" the last stop, and the real run was
 * never counted (Dec 26, 2026). So nothing counts from before the start, and a fix at the last stop does not count in
 * the first half of the scheduled run, when a bus still there has yet to drive out to its first stop.
 */
export function onTripRun(fix: Pick<Fix, 'at' | 'lat' | 'lon'>, startsAt: number, endsAt: number, last: Stop | undefined): boolean {
  if (fix.at < startsAt - GPS_BEFORE_START_MS) return false;
  return fix.at >= startsAt + (endsAt - startsAt) / 2 || last?.lat === undefined || last.lon === undefined
    || metres({ lat: last.lat, lon: last.lon }, fix) > AT_STOP_M;
}

/**
 * Whether a bus's reported position may be drawn along this trip, or measured along its road. As onTripRun, plus a bus
 * already waiting at the trip's first stop: that is where the trip begins, however early it got there.
 */
export function placedOnTrip(fix: Pick<Fix, 'at' | 'lat' | 'lon'>, startsAt: number, endsAt: number, first: Stop | undefined, last: Stop | undefined): boolean {
  return onTripRun(fix, startsAt, endsAt, last)
    || first?.id !== last?.id && hasCoordinates(first) && metres(first, fix) <= AT_STOP_M;
}

export function tripProgress(input: ProgressInput): TripProgress {
  const { stops, times, boardIndex, alightIndex, now, milestones } = input;
  const reachedIndex = Math.max(boardIndex, ...milestones.map((m) => m.index));
  const evidence: { position: number; at: number; source: EvidenceSource }[] = [];
  // Newest of the milestones still fresh for their own source, so an expired GPS stop never hides a
  // rider's tap that is still good (Neon DEEP Nov 26, C1-5).
  const last = milestones.filter((m) => !m.clamped && now - m.at <= (m.source === 'tap' ? TAP_MAX_AGE_MS : FIX_MAX_AGE_MS))
    .sort((a, b) => a.at - b.at || a.index - b.index).at(-1);
  if (last) evidence.push({ position: last.index, at: last.at, source: last.source });
  for (const [fix, source] of [[input.bus, 'bus_gps'], [input.phone, 'phone_gps']] as const) {
    if (!fix) continue;
    const p = fixPosition(stops, boardIndex, fix, now);
    // Never behind a stop already confirmed: GPS jitter does not move the bus backwards.
    if (p !== undefined) evidence.push({ position: Math.max(p, reachedIndex), at: fix.at, source });
  }
  const rank: Record<EvidenceSource, number> = { bus_gps: 0, phone_gps: 1, tap: 2 };
  const best = evidence.sort((a, b) => b.at - a.at || rank[a.source] - rank[b.source])[0];
  const scheduledAlight = times[alightIndex]!;
  if (!best) {
    // The timetable's position (labeled as such), never behind a stop already confirmed. It confirms
    // nothing: the strip only marks stops reached from taps or GPS.
    return { position: Math.max(boardIndex, reachedIndex, timetablePosition(times, now)), projected: false, basis: 'timetable', reachedIndex, alight: { scheduled: scheduledAlight } };
  }
  // A bus waiting at its first stop before its time is not running ahead: it leaves on time. Boarded at the terminal seven minutes
  // before departure, the ride screen read "7 min ahead" and showed the rider's stop seven minutes early (Jan 1, 2027). Waiting
  // means within two minutes' scheduled driving of that stop (a big terminal, a layover beside it); a bus really out on its
  // first leg before its time keeps its lead.
  const sinceTimetable = best.at - scheduledAt(times, best.position);
  const waiting = sinceTimetable < 0 && best.at < times[0]! && best.position < 0.5 && scheduledAt(times, best.position) - times[0]! <= FIRST_STOP_WAIT_MS;
  const delayMs = waiting ? 0 : sinceTimetable;
  // Never behind a stop already confirmed: an older tap still in use after a newer GPS stop expired
  // gives the delay, but the bus stays at or past that later stop (Neon Nov26 h, C1-5).
  const anchor = Math.max(best.position, reachedIndex);
  // Between updates, carry the bus forward at the observed pace, but only up to just before the next
  // stop: reaching a stop takes evidence, never an estimate.
  const nextStop = Math.min(times.length - 1, Math.floor(anchor + 1e-6) + 1);
  const carried = Math.min(timetablePosition(times, now - delayMs), nextStop - 0.02);
  const position = best.source === 'tap' ? Math.min(times.length - 1, Math.max(anchor, carried)) : anchor;
  return {
    // Labeled as an estimate whenever the shown position is not the selected evidence itself, including when an
    // older tap is lifted to a stop confirmed earlier (Greptile, #323).
    position, projected: position > best.position + 0.01, basis: best.source, observedAt: best.at,
    delayMin: Math.abs(delayMs) < 60_000 ? 0 : Math.round(delayMs / 60_000), reachedIndex,
    alight: { scheduled: scheduledAlight, projected: scheduledAlight + delayMs },
  };
}

/** Where the home map puts the next bus (#101): official GPS only when it lies on this trip's route, otherwise
 *  the timetable's position once the trip has started (labeled as an estimate), otherwise nothing. */
export type BusOnTrip = { kind: 'gps'; position: number; observedAt: number } | { kind: 'estimate'; position: number } | { kind: 'not-started'; startsAt: number } | { kind: 'unknown' };
export function busOnTrip(stops: readonly (Stop | undefined)[], times: readonly number[], now: number, gps?: { lat: number; lon: number; observedAt: number }): BusOnTrip {
  const fix = gps && fixPosition(stops, 0, { lat: gps.lat, lon: gps.lon, at: gps.observedAt, accuracyM: 0 }, now);
  const placed = gps && times.length > 1 && placedOnTrip({ ...gps, at: gps.observedAt }, times[0]!, times.at(-1)!, stops[0], stops.at(-1));
  if (gps && fix !== undefined && placed !== false) return { kind: 'gps', position: fix, observedAt: gps.observedAt };
  if (times.length < 2) return { kind: 'unknown' };
  if (now < times[0]!) return { kind: 'not-started', startsAt: times[0]! };
  // Due out, but GPS still shows the bus waiting at the far end: the timetable's estimate would be wrong too.
  if (fix !== undefined) return { kind: 'unknown' };
  return { kind: 'estimate', position: timetablePosition(times, now) };
}
