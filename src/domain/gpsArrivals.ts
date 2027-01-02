// Stop passes worked out from NJ Transit bus GPS positions (docs/plans/2026-12-03-gps-arrivals.md).
// NJ Transit's vehicle feed never sends STOPPED_AT, so without this no arrival is ever recorded.
// Pure and deterministic. Uses the app's own projection rules (fixPosition, stopReached), and carries
// only a position along the trip and a time between calls, never coordinates.
import { PLACE_AGE_MS } from './busCheck';
import { GPS_NOISE_M, MAX_SPEED_MPS } from './rideGuide';
import { AT_STOP_M, fixPosition, hasLocations, metres, stopReached, type Fix } from './tripProgress';
import type { Stop } from './types';

/** Two fixes further apart than this never bracket a stop: the bus could have done anything in between. */
export const GPS_BRACKET_MS = 3 * 60_000;
export const GPS_CONTINUITY_MS = 30 * 60_000, MAX_GPS_CONTINUITY = 2000;

/** FNV-1a over the stop IDs, so a changed stop sequence cannot reuse an old position. */
export const stopsKey = (stopIds: readonly string[]) => {
  let h = 0x811c9dc5;
  for (const ch of stopIds.join('\u0001')) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return h.toString(36);
};

/**
 * A short tag that tells apart the buses reporting one trip. NJ Transit sometimes names two buses on the same trip,
 * and each one's positions must be followed alone: read together, they cross stops neither bus passed. The bus
 * number itself is not kept.
 */
export function busTag(vehicleId: unknown): string {
  if (typeof vehicleId !== 'string' || !vehicleId || vehicleId.length > 256) return '';
  return stopsKey([vehicleId]).slice(-4);
}

export type GpsFix = Pick<Fix, 'at' | 'lat' | 'lon'>;

/**
 * NJ Transit's stamp is about 20 seconds newer than the place it comes with (`PLACE_AGE_MS`), so a bus reached a stop that long
 * before the time its GPS puts it there. From this service day on it is taken out of every arrival the server works out from GPS
 * (Jeff, Jan 2, 2027: "Yes, fix those too"). Earlier days keep the times they were saved with, also when the archive is read
 * again: no day holds both kinds, and nothing saved is rewritten. A bus the main feed left out is placed from NJ Transit's list,
 * whose places are older still by an amount nobody measured, so its times stay a little late.
 */
export const PLACE_AGE_FROM = '20270103';
export const placeAgeOn = (serviceDate: string): number => /^\d{8}$/.test(serviceDate) && serviceDate >= PLACE_AGE_FROM ? PLACE_AGE_MS : 0;
/** The service day a trip instance (`trip@20270103`) runs on. */
export const placeAgeOf = (tripInstanceId: string): number => placeAgeOn(tripInstanceId.slice(tripInstanceId.lastIndexOf('@') + 1));
/** A pass `ms` sooner, with the reports it lies between. The fixes and the carry keep the feed's own times. */
export function sooner<T extends { at: number; notBefore?: number; notAfter?: number }>(pass: T, ms: number): T {
  return !ms ? pass : { ...pass, at: pass.at - ms,
    ...(pass.notBefore !== undefined ? { notBefore: pass.notBefore - ms } : {}), ...(pass.notAfter !== undefined ? { notAfter: pass.notAfter - ms } : {}) };
}

/** A bus found this many stops before the last one it counted had not driven the trip to there: it starts over. */
const RESTART_STOPS = 1.5;
const restarted = (position: number, reached: number) => position < reached - RESTART_STOPS ? Math.floor(position) : reached;

/** Carried between calls: [time of last accepted fix, its position as a fractional stop index, highest stop counted],
 * plus, while one is pending, the time and position of the last refused fix (so recovery works across calls). */
export type GpsCarry = [at: number, position: number, reached: number, refusedAt?: number, refusedPosition?: number];
export interface GpsPass {
  stopIndex: number;
  /** Estimated time the bus reached the stop (ms). Always an estimate, never an exact instant. */
  at: number;
  /** The earlier fix the estimate lies after, when one within GPS_BRACKET_MS exists. */
  notBefore?: number;
  /** The later fix the true pass lies at or before, for a between-fixes estimate. */
  notAfter?: number;
  how: 'at-stop' | 'between-fixes';
}

export const validFix = (f: { lat?: unknown; lon?: unknown }): f is { lat: number; lon: number } =>
  typeof f.lat === 'number' && typeof f.lon === 'number' && Number.isFinite(f.lat) && Number.isFinite(f.lon)
  && Math.abs(f.lat) <= 90 && Math.abs(f.lon) <= 180 && !(f.lat === 0 && f.lon === 0);

/**
 * A private batch's second-feed positions: buses the main feed left out, saved in `standIns` beside its records. Only what
 * works out arrivals reads them (docs/plans/2026-12-28-after-midnight-arrivals.md). A row missing anything is skipped.
 */
export function standInPositions(body: unknown): { tripInstanceId: string; vehicleId: string; observedAt: number; lat: number; lon: number }[] {
  const rows = (body as { standIns?: unknown } | null)?.standIns;
  return (Array.isArray(rows) ? rows as (Record<string, unknown> | null)[] : []).flatMap(row => {
    const { via, tripInstanceId, vehicleId, observedAt, lat, lon } = row ?? {}, place = { lat, lon };
    return via === 'busdv2' && typeof tripInstanceId === 'string' && typeof vehicleId === 'string' && vehicleId
      && typeof observedAt === 'number' && Number.isSafeInteger(observedAt) && observedAt > 0 && validFix(place)
      ? [{ tripInstanceId, vehicleId, observedAt, ...place }] : [];
  });
}

/**
 * One trip's stop passes from its fixes. A stop counts when a fix is at it (stopReached, within AT_STOP_M at
 * the matching position) or when two fixes at most GPS_BRACKET_MS apart bracket it; the bracketed time is
 * interpolated by distance along the stop line. The first stop never counts (a bus waits there before it
 * leaves) and the last stop (Port Authority on trips into New York) counts only at a fix that is at it.
 * A fix that moves back more than GPS_NOISE_M is ignored, so a street that doubles back never adds a stop,
 * and so is a fix that would need a speed over MAX_SPEED_MPS to reach.
 *
 * When a bus is later found well before the stops it had "reached", those stops can count again: it had not driven
 * this trip to them yet. A bus still finishing the trip before, or driving out to its first stop, passes these same
 * stops the other way; counted at one of them, it kept its real passes of every stop before that one from counting
 * (Jan 1, 2027: on the saved GPS of Dec 17, 2026 that lost 663 stop times of 139,609, and 234 of 91,690 on Dec 8).
 */
export function gpsPasses(stops: readonly (Stop | undefined)[], fixes: readonly GpsFix[], carry?: GpsCarry): { passes: GpsPass[]; carry?: GpsCarry } {
  if (!hasLocations(stops)) return { passes: [], carry };
  const line = stops as (Stop & { lat: number; lon: number })[], last = line.length - 1;
  const along = [0];
  for (let i = 1; i <= last; i++) along.push(along[i - 1]! + metres(line[i - 1]!, line[i]!));
  const dist = (p: number) => {
    const i = Math.max(0, Math.min(last - 1, Math.floor(p)));
    return along[i]! + (p - i) * (along[i + 1]! - along[i]!);
  };
  const passes: GpsPass[] = [];
  let state: GpsCarry | undefined = carry && [carry[0], carry[1], carry[2]];
  // The last refused fix, placed from the start of the trip. Two refused fixes that agree with each other (CodeRabbit
  // review on #383) replace a bad carry, so one glitch can never block a trip; the replacement itself counts nothing.
  // Kept in the carry between calls (Codex review on #383): batches often hold one new fix per bus.
  let refused: [at: number, position: number] | undefined =
    carry && Number.isFinite(carry[3]) && Number.isFinite(carry[4]) ? [carry[3]!, carry[4]!] : undefined;
  const refuse = (at: number, fix: { lat: number; lon: number; at: number; accuracyM: number }) => {
    const p = fixPosition(line, 0, fix, at);
    if (p !== undefined && state && refused && at > refused[0] && at - refused[0] <= GPS_BRACKET_MS && dist(p) >= dist(refused[1]) - GPS_NOISE_M
      && (Math.abs(dist(p) - dist(refused[1])) - GPS_NOISE_M) / ((at - refused[0]) / 1000) <= MAX_SPEED_MPS) {
      state = [at, p, restarted(p, state[2])]; refused = undefined; return;
    }
    refused = p === undefined ? undefined : [at, p];
  };
  for (const f of [...fixes].sort((a, b) => a.at - b.at)) {
    if (!validFix(f) || !Number.isSafeInteger(f.at) || (state && f.at <= state[0]) || (refused && f.at <= refused[0])) continue;
    const fix = { lat: f.lat, lon: f.lon, at: f.at, accuracyM: 0 };
    const position = fixPosition(line, state ? Math.floor(state[1]) : 0, fix, f.at);
    if (position === undefined) { if (state) refuse(f.at, fix); continue; }
    const d = dist(position), recent = !!state && f.at - state[0] <= GPS_BRACKET_MS;
    const before = state ? dist(state[1]) : undefined;
    let reached = state ? state[2] : -1;
    if (state && before !== undefined && (Math.abs(d - before) - GPS_NOISE_M) / ((f.at - state[0]) / 1000) > MAX_SPEED_MPS) {
      // Faster than any bus (Codex review on #383): a GPS glitch. Never counted and never moves the carry,
      // except after a gap, when the new fix replaces the old position as with a backward jump.
      if (!recent) { state = [f.at, position, restarted(position, reached)]; refused = undefined; } else refuse(f.at, fix);
      continue;
    }
    if (state && before !== undefined && d < before - GPS_NOISE_M) {
      // Backward beyond GPS noise: never counted. After a gap the new fix replaces the old position,
      // so one bad fix cannot block the rest of the trip.
      if (!recent) { state = [f.at, position, restarted(position, reached)]; refused = undefined; } else refuse(f.at, fix);
      continue;
    }
    refused = undefined;
    // A stop this fix is at counts at the fix itself, not by bracketing.
    const atStop = stopReached(line, reached, fix, position);
    if (recent && before !== undefined && d > before) {
      for (let k = Math.max(1, reached + 1); k < last && k < (atStop ?? Infinity) && along[k]! <= d; k++) {
        if (along[k]! <= before) continue;
        const at = Math.round(state![0] + ((along[k]! - before) / (d - before)) * (f.at - state![0]));
        passes.push({ stopIndex: k, at, notBefore: state![0], notAfter: f.at, how: 'between-fixes' });
        reached = k;
      }
    }
    if (atStop !== undefined && atStop >= 1) {
      passes.push({ stopIndex: atStop, at: f.at, ...(recent ? { notBefore: state![0] } : {}), how: 'at-stop' });
      reached = atStop;
    }
    state = [f.at, before !== undefined && d < before ? state![1] : position, reached];
  }
  return { passes, carry: state && refused ? [state[0], state[1], state[2], refused[0], refused[1]] : state };
}
