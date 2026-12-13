// Bus check (Dec 2, 2026 mock-up v2): road speed from NJ Transit GPS and a plain lateness summary.
// Pure and deterministic. Speed comes only from official GPS fixes projected onto the bus's own road route
// (`reportedRouteDistance`), never from the timetable, and is withheld once the newest fix is too old.
import type { ConfidenceAnswer } from './arrivalConfidence';
import { distanceM } from './direction';
import { LIVE_MAX_AGE_MS } from './liveBus';
import { serverClockTime } from './phoneClock';
import { MAX_SPEED_MPS } from './rideGuide';

/** One official fix, as road meters left to the rider's stop at the moment NJ Transit observed it. */
export interface RoadSample { meters: number; observedAt: number; clockOffsetMs?: number }
const sampleTime = (sample: RoadSample) => serverClockTime(sample.observedAt, sample.clockOffsetMs);
export const SPEED_WINDOW_MS = 5 * 60_000;
/** Two fixes closer than this are too noisy for a speed; farther apart and "now" is no longer now. */
export const MIN_GAP_MS = 10_000, MAX_GAP_MS = 3 * 60_000;
/** The average needs at least this much time between its two ends. */
export const MIN_AVERAGE_MS = 2 * 60_000;
/** GPS can wobble backwards a little at a stop; more than this means the fixes disagree, so no speed. */
export const BACKWARD_NOISE_M = 60;
const MAX_SAMPLES = 60, MPS_TO_MPH = 3600 / 1609.344;

/** Keep fixes in time order, one per observation time, only as far back as the average needs. */
export function addRoadSample(list: readonly RoadSample[], sample: RoadSample): RoadSample[] {
  if (!Number.isFinite(sample.meters) || sample.meters < 0 || !Number.isSafeInteger(sample.observedAt)) return [...list];
  const at = sampleTime(sample);
  if (list.some(s => sampleTime(s) === at)) return [...list];
  const all = [...list, sample].sort((a, b) => sampleTime(a) - sampleTime(b));
  const newest = sampleTime(all[all.length - 1]!);
  return all.filter(s => newest - sampleTime(s) <= SPEED_WINDOW_MS + MAX_GAP_MS).slice(-MAX_SAMPLES);
}

function mph(from: RoadSample, to: RoadSample): number | undefined {
  const seconds = (sampleTime(to) - sampleTime(from)) / 1000, progress = from.meters - to.meters;
  if (seconds <= 0 || progress < -BACKWARD_NOISE_M) return;
  const mps = Math.max(0, progress) / seconds;
  return mps > MAX_SPEED_MPS ? undefined : Math.round(mps * MPS_TO_MPH);
}

export interface RoadSpeeds { nowMph?: number; averageMph?: number; averageMinutes?: number }
/** Speed now (the two newest fixes) and the average over up to the last five minutes. Empty when GPS is old. */
export function roadSpeeds(samples: readonly RoadSample[], now: number, maxAgeMs = LIVE_MAX_AGE_MS): RoadSpeeds {
  const last = samples[samples.length - 1];
  if (!last || now - last.observedAt > maxAgeMs) return {};
  const out: RoadSpeeds = {};
  const ago = (s: RoadSample) => sampleTime(last) - sampleTime(s);
  // The newest earlier fix far enough back to measure (fixes a few seconds apart are skipped, not a reason to stop).
  const before = [...samples.slice(0, -1)].reverse().find(s => ago(s) >= MIN_GAP_MS);
  if (before && ago(before) <= MAX_GAP_MS) { const v = mph(before, last); if (v !== undefined) out.nowMph = v; }
  const first = samples.find(s => ago(s) <= SPEED_WINDOW_MS);
  if (first && ago(first) >= MIN_AVERAGE_MS) {
    const v = mph(first, last);
    if (v !== undefined) { out.averageMph = v; out.averageMinutes = Math.round(ago(first) / 60_000); }
  }
  return out;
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
/** The largest group, for the one-line note. Ties go to the earlier (better) group. */
export function usualBand(bands: Record<LateBand, number>): LateBand {
  return LATE_BANDS.reduce((best, b) => (bands[b] > bands[best] ? b : best), 'onTime' as LateBand);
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
