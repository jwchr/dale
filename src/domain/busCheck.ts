// Bus check (Dec 2, 2026 mock-up v2): road speed from NJ Transit GPS and a plain lateness summary.
// Pure and deterministic. Speed comes only from official GPS fixes projected onto the bus's own road route
// (`reportedRouteDistance`), never from the timetable, and is withheld once the newest fix is too old.
import type { ConfidenceAnswer } from './arrivalConfidence';
import { distanceM } from './direction';
import { LIVE_MAX_AGE_MS } from './liveBus';
import { MAX_SPEED_MPS } from './rideGuide';

/** One official fix, as road meters left to the rider's stop at the moment NJ Transit observed it. */
export interface RoadSample { meters: number; observedAt: number }
export const SPEED_WINDOW_MS = 5 * 60_000;
export const ESTIMATE_WINDOW_MS = 15 * 60_000;
/** Two fixes closer than this are too noisy for a speed; farther apart and "now" is no longer now. */
export const MIN_GAP_MS = 10_000, MAX_GAP_MS = 3 * 60_000;
/** A speed is measured between fixes at least this far apart. NJ Transit's stamps slip by seconds from one report to the next, so two
 *  fixes 10 seconds apart can have a bus at twice its speed: on Jan 1, 2027, 1 to 2 PM, the top speed of 691 buses over that hour was a
 *  median 59 mph, and 70 mph or more for 29 in 100 of them, from fixes 10 seconds apart; from fixes 30 seconds apart, 47 mph and 16. */
export const SPEED_GAP_MS = 30_000;
/** The average needs at least this much time between its two ends. */
export const MIN_AVERAGE_MS = 2 * 60_000;
/** GPS can wobble backwards a little at a stop; more than this means the fixes disagree, so no speed. */
export const BACKWARD_NOISE_M = 60;
const MAX_SAMPLES = (ESTIMATE_WINDOW_MS + MAX_GAP_MS) / MIN_GAP_MS + 1;
const METERS_PER_MILE = 1609.344, MPS_TO_MPH = 3600 / METERS_PER_MILE, MIN_ESTIMATE_MPS = 2 * METERS_PER_MILE / 3600;

/** Keep fixes in time order, with enough slack to pair a fix at the start of the speed window. */
export function addRoadSample(list: readonly RoadSample[], sample: RoadSample): RoadSample[] {
  if (!Number.isFinite(sample.meters) || sample.meters < 0 || !Number.isSafeInteger(sample.observedAt)) return [...list];
  if (list.some(s => s.observedAt === sample.observedAt)) return [...list];
  const all = [...list, sample].sort((a, b) => a.observedAt - b.observedAt);
  const newest = all[all.length - 1]!.observedAt;
  return all.filter(s => newest - s.observedAt <= ESTIMATE_WINDOW_MS + MAX_GAP_MS).slice(-MAX_SAMPLES);
}

function mph(from: RoadSample, to: RoadSample): number | undefined {
  const seconds = (to.observedAt - from.observedAt) / 1000, progress = from.meters - to.meters;
  if (seconds <= 0 || progress < -BACKWARD_NOISE_M) return;
  const mps = Math.max(0, progress) / seconds;
  return mps > MAX_SPEED_MPS ? undefined : Math.round(mps * MPS_TO_MPH);
}

function speedPair(samples: readonly RoadSample[], index: number): { from: RoadSample; speed: number } | undefined {
  const to = samples[index]!;
  // Use the newest earlier fix far enough back to measure, even if other fixes are closer.
  for (let i = index - 1; i >= 0; i--) {
    const from = samples[i]!, gap = to.observedAt - from.observedAt;
    if (gap < SPEED_GAP_MS) continue;
    if (gap > MAX_GAP_MS) return;
    const speed = mph(from, to);
    return speed === undefined ? undefined : { from, speed };
  }
}

export interface RoadSpeeds { nowMph?: number; averageMph?: number; averageMinutes?: number; topMph?: number; topMinutes?: number }
/** Current speed, five-minute average and recent top speed. Empty when GPS is old. */
export function roadSpeeds(samples: readonly RoadSample[], now: number, maxAgeMs = LIVE_MAX_AGE_MS): RoadSpeeds {
  const last = samples[samples.length - 1];
  if (!last || now - last.observedAt > maxAgeMs) return {};
  const out: RoadSpeeds = {};
  const cutoff = last.observedAt - ESTIMATE_WINDOW_MS;
  let count = 0, top = 0, start = last.observedAt;
  for (let i = samples.length - 1; i >= 0 && samples[i]!.observedAt >= cutoff; i--) {
    const pair = speedPair(samples, i);
    if (!pair) continue;
    if (i === samples.length - 1) out.nowMph = pair.speed;
    top = Math.max(top, pair.speed);
    // A reading at the edge can use an older anchor, but the displayed window stays within 15 minutes.
    start = Math.max(cutoff, pair.from.observedAt);
    count++;
  }
  if (count >= 2) { out.topMph = top; out.topMinutes = Math.max(1, Math.floor((last.observedAt - start) / 60_000)); }
  const first = samples.find(s => last.observedAt - s.observedAt <= SPEED_WINDOW_MS);
  if (first && last.observedAt - first.observedAt >= MIN_AVERAGE_MS) {
    const v = mph(first, last);
    if (v !== undefined) { out.averageMph = v; out.averageMinutes = Math.round((last.observedAt - first.observedAt) / 60_000); }
  }
  return out;
}

/** NJ Transit stamps a whole batch of buses with one time, and that time is newer than the places: on Dec 31, 2026 buses passed 8,268
 *  stops a median of 20 seconds before their stamped places did, by the feed's own times at those stops, at every speed and 4 seconds
 *  either way for one bus. So a bus is already this far past the place it is given. */
export const PLACE_AGE_MS = 20_000;

/** Estimate from net progress in the newest uninterrupted stretch of official road fixes. The bus was at its newest place
 *  `PLACE_AGE_MS` before that report's time, so it gets there that much sooner (Jan 1, 2027: the estimate ran 20 seconds late). */
export function roadEstimate(samples: readonly RoadSample[], now: number, maxAgeMs = LIVE_MAX_AGE_MS): { at: number; minutes: number } | undefined {
  const last = samples[samples.length - 1];
  if (!last || now - last.observedAt > maxAgeMs) return;
  let first = last;
  for (let i = samples.length - 2; i >= 0; i--) {
    const prev = samples[i]!;
    if (last.observedAt - prev.observedAt > ESTIMATE_WINDOW_MS || first.observedAt - prev.observedAt > MAX_GAP_MS) break;
    first = prev;
  }
  const elapsed = last.observedAt - first.observedAt;
  if (elapsed < SPEED_WINDOW_MS) return;
  const speed = (first.meters - last.meters) / (elapsed / 1000);
  if (speed < MIN_ESTIMATE_MPS || speed > MAX_SPEED_MPS) return;
  const at = last.observedAt - PLACE_AGE_MS + 1000 * last.meters / speed;
  if (at - now > 60 * 60_000) return;
  return { at: Math.max(now, at), minutes: Math.round(elapsed / 60_000) };
}

/** Minutes vs the timetable, rounded; positive is late. */
export const minutesLate = (predictedAt: number, scheduledAt: number) => Math.round((predictedAt - scheduledAt) / 60_000);

export type LateBand = 'onTime' | 'five' | 'ten' | 'fifteen';
export const LATE_BANDS: readonly LateBand[] = ['onTime', 'five', 'ten', 'fifteen'];
/** Measured arrivals in four plain groups: under 5 min late (early counts here), 5-10, 10-15, 15 or more. */
export function lateBands(answer: Extract<ConfidenceAnswer, { state: 'ready' }>): Record<LateBand, number> {
  const out: Record<LateBand, number> = { onTime: 0, five: 0, ten: 0, fifteen: 0 };
  for (const b of answer.oneMinute) {
    const from = b.fromMinute ?? -Infinity;
    out[from < 5 ? 'onTime' : from < 10 ? 'five' : from < 15 ? 'ten' : 'fifteen'] += b.count;
  }
  return out;
}
/** The group holding the middle trip, for the one-line note, so the note can never contradict the bars.
 *  'varies' when that group holds half the trips or fewer: no group is the usual one. */
export function usualBand(bands: Record<LateBand, number>): LateBand | 'varies' {
  const total = LATE_BANDS.reduce((n, b) => n + bands[b], 0);
  let seen = 0;
  for (const b of LATE_BANDS) {
    seen += bands[b];
    if (total > 0 && seen * 2 >= total) return bands[b] * 2 > total ? b : 'varies';
  }
  return 'varies';
}

/** Speeds as they were at the newest fix, for a bus whose GPS has gone quiet. Labelled as "when last seen", never as now. */
/** Key for one bus's samples and last spot on one trip. A locked bus whose own GPS has not arrived yet gets its own
 *  empty key, so it never inherits another vehicle's spot or speed. */
export function sampleKeyFor(tripKey: string, seenVehicleId: string | undefined, lockedVehicleId: string | undefined): string {
  return `${tripKey}#${lockedVehicleId && seenVehicleId !== lockedVehicleId ? `lock:${lockedVehicleId}` : seenVehicleId ?? ''}`;
}

/** asOf is the last spot's time: a speed measured more than two minutes before that spot is not shown beside it. */
export function lastKnownSpeeds(samples: readonly RoadSample[], asOf?: number): RoadSpeeds {
  const last = samples[samples.length - 1];
  return last ? roadSpeeds(samples, asOf ?? last.observedAt) : {};
}

/** A stop is named for the last GPS spot only when it is this close; farther off, Dale names no place. */
export const NEAR_STOP_M = 400;
export function nearestStop<T extends { lat: number; lon: number }>(stops: readonly T[], at: { lat: number; lon: number }, maxM = NEAR_STOP_M): T | undefined {
  let best: T | undefined, bestM = Infinity;
  for (const s of stops) { const m = distanceM(s, at); if (m < bestM) { best = s; bestM = m; } }
  return bestM <= maxM ? best : undefined;
}
