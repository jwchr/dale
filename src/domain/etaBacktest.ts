import { validServiceDate } from './time';
import type { ArrivalEvent } from './arrivalConfidence';
// True ETA research (#102): reconstruct observed stop arrivals from official history samples and
// compare simple delay baselines on held-out days. Research only: nothing here reaches riders.
// Each prediction uses only service days strictly before the day it predicts, so no future data leaks.
import type { VehicleObservation } from './lock';

/** One observed arrival at a stop, bounded by the samples around it. */
export interface ObservedArrival {
  tripInstanceId: string;
  stopIndex: number;
  stopId: string;
  /** First official sample reporting a stop here, or the GPS estimate. */
  observedAt: number;
  /** Latest earlier sample of the same trip that was not stopped here; the arrival lies after it. Undefined when none. */
  notBefore?: number;
  /** Later bounding fix for an interpolated GPS arrival. */
  notAfter?: number;
  how?: 'at-stop' | 'between-fixes' | 'stop-call' | 'terminal';
}

/** Reconstruct arrivals from explicit official stop calls only. Positions without a stop call never become arrivals. */
export function observedArrivals(samples: readonly VehicleObservation[]): ObservedArrival[] {
  const byTrip = new Map<string, VehicleObservation[]>();
  for (const s of samples) {
    const list = byTrip.get(s.tripInstanceId);
    if (list) list.push(s); else byTrip.set(s.tripInstanceId, [s]);
  }
  const out: ObservedArrival[] = [];
  for (const [trip, list] of byTrip) {
    list.sort((a, b) => a.observedAt - b.observedAt);
    const seen = new Set<number>();
    for (let i = 0; i < list.length; i++) {
      const call = list[i]!.stopCall;
      if (!call || call.status !== 'stopped_at' || seen.has(call.stopIndex)) continue;
      seen.add(call.stopIndex);
      let notBefore: number | undefined;
      for (let j = i - 1; j >= 0; j--) {
        const earlier = list[j]!;
        // Only an explicit stop call elsewhere (or approaching this stop) proves the bus had not arrived; a sample
        // without one is unknown, so it is skipped rather than used as a lower bound.
        if (earlier.stopCall && earlier.observedAt < list[i]!.observedAt) { notBefore = earlier.observedAt; break; }
      }
      const arrival: ObservedArrival = { tripInstanceId: trip, stopIndex: call.stopIndex, stopId: call.stopId,
        observedAt: list[i]!.observedAt, ...(notBefore !== undefined ? { notBefore } : {}) };
      // Keep the evidence label out of the existing serialized arrival.
      Object.defineProperty(arrival, 'how', { value: 'stop-call' });
      out.push(arrival);
    }
  }
  return out;
}

/** A scheduled-vs-observed pair, grouped by a caller-chosen key. */
export interface DelaySample {
  key: string;
  /** YYYY-MM-DD service date in the agency timezone. */
  serviceDate: string;
  scheduledAt: number;
  observedAt: number;
  /** Seconds from the point observation to each end of its arrival bracket, when known. */
  earlySeconds?: number;
  lateSeconds?: number;
}

export function delaySamples(events: readonly ArrivalEvent[], keyType: 'cell' | 'hour', againstArrival = false): DelaySample[] {
  return events.map(({ key, serviceDate, arrivedAt, delaySeconds, windowSeconds, lateSeconds, arrivalDiffSeconds }) => ({
    key: JSON.stringify(keyType === 'cell'
      ? [key.route, key.direction, key.stopId, key.schedMinute, key.dayType]
      : [key.route, key.direction, key.stopId, key.dayType, Math.floor(key.schedMinute / 60)]),
    serviceDate: serviceDate.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'),
    scheduledAt: arrivedAt - (delaySeconds + (againstArrival ? arrivalDiffSeconds ?? 0 : 0)) * 1000,
    observedAt: arrivedAt,
    ...(windowSeconds !== undefined && lateSeconds !== undefined ? { earlySeconds: windowSeconds, lateSeconds } : {}),
  }));
}

export type Baseline = 'schedule' | 'recent20' | 'allHistory';
export const BASELINES: readonly Baseline[] = ['schedule', 'recent20', 'allHistory'];
/** Fewer earlier days than this and a history baseline abstains instead of guessing. */
export const MIN_HISTORY = 5;
/** The recent baseline uses every sample from the latest 20 distinct earlier service days for its key. */
export const RECENT_HISTORY_DAYS = 20;

interface MedianScores {
  predicted: number;
  medianAbs: number | null;
  /** Median best and worst possible absolute error in seconds, null if any predicted target is unbounded. */
  medianAbsBest: number | null;
  medianAbsWorst: number | null;
}

export interface BaselineScore extends MedianScores {
  baseline: Baseline;
  abstained: number;
  /** Mean and 90th-percentile absolute error, in seconds; null when nothing was predicted. */
  mae: number | null;
  p90Abs: number | null;
  /** Share of predicted samples whose observed delay fell inside the 10th-90th percentile interval; null for schedule or no intervals. */
  coverage80: number | null;
  /** Only targets for which all baselines made a prediction. */
  shared: MedianScores;
}

/** Linear-interpolated quantile of an already sorted list. */
export function quantile(sorted: readonly number[], q: number): number {
  if (!sorted.length) throw new Error('empty');
  const at = (sorted.length - 1) * q, lo = Math.floor(at), hi = Math.ceil(at);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

/** A real calendar date in YYYY-MM-DD form; rejects shapes like 2026-02-30 that Date.UTC would roll over. */
export function realDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && validServiceDate(value.replaceAll('-', ''));
}

type Target = { delay: number; early?: number; late?: number };
type PredictionError = { absolute: number; bounds?: { best: number; worst: number } };

function predictionError({ delay, early, late }: Target, prediction: number): PredictionError {
  const absolute = Math.abs(delay - prediction);
  if (early === undefined || late === undefined) return { absolute };
  const low = delay - early, high = delay + late;
  return { absolute, bounds: {
    best: Math.max(0, low - prediction, prediction - high),
    worst: Math.max(Math.abs(low - prediction), Math.abs(high - prediction)),
  } };
}

function summarizeErrors(errors: readonly PredictionError[]): { absolute: number[]; summary: MedianScores } {
  const absolute = errors.map(error => error.absolute).sort((a, b) => a - b);
  const best: number[] = [], worst: number[] = [];
  for (const { bounds } of errors) {
    if (bounds === undefined) break;
    best.push(bounds.best);
    worst.push(bounds.worst);
  }
  const bounded = absolute.length > 0 && best.length === absolute.length;
  return { absolute, summary: {
    predicted: absolute.length,
    medianAbs: absolute.length ? quantile(absolute, 0.5) : null,
    medianAbsBest: bounded ? quantile(best.sort((a, b) => a - b), 0.5) : null,
    medianAbsWorst: bounded ? quantile(worst.sort((a, b) => a - b), 0.5) : null,
  } };
}

/** Only strictly earlier days inform predictions. Dates outside scoredDates still supply history. */
export function backtest(samples: readonly DelaySample[], scoredDates?: ReadonlySet<string>): BaselineScore[] {
  const valid = samples.filter(s => realDate(s.serviceDate) && Number.isFinite(s.scheduledAt) && Number.isFinite(s.observedAt));
  const byKey = new Map<string, Map<string, Target[]>>();
  for (const s of valid) {
    const days = byKey.get(s.key) ?? new Map<string, Target[]>();
    const targets = days.get(s.serviceDate) ?? [];
    targets.push({ delay: (s.observedAt - s.scheduledAt) / 1000, early: s.earlySeconds, late: s.lateSeconds });
    days.set(s.serviceDate, targets);
    byKey.set(s.key, days);
  }
  const daysByKey = [...byKey.values()].map(days => [...days].sort(([a], [b]) => a.localeCompare(b)));
  return BASELINES.map(baseline => {
    const errors: PredictionError[] = [], scheduleShared: PredictionError[] = [];
    let abstained = 0, inside = 0, intervals = 0;
    for (const days of daysByKey) {
      for (const [index, [date, targets]] of days.entries()) {
        if (scoredDates && !scoredDates.has(date)) continue;
        let prediction = 0;
        let interval: [low: number, high: number] | undefined;
        if (baseline !== 'schedule') {
          if (index < MIN_HISTORY) { abstained += targets.length; continue; }
          const start = baseline === 'recent20' ? Math.max(0, index - RECENT_HISTORY_DAYS) : 0;
          const history = days.slice(start, index).flatMap(([, day]) => day.map(target => target.delay)).sort((a, b) => a - b);
          prediction = quantile(history, 0.5);
          interval = [quantile(history, 0.1), quantile(history, 0.9)];
          intervals += targets.length;
        }
        for (const target of targets) {
          const error = predictionError(target, prediction);
          errors.push(error);
          if (baseline === 'schedule' && index >= MIN_HISTORY) scheduleShared.push(error);
          if (interval && target.delay >= interval[0] && target.delay <= interval[1]) inside++;
        }
      }
    }
    const { absolute, summary } = summarizeErrors(errors);
    return {
      baseline, ...summary, abstained,
      mae: absolute.length ? absolute.reduce((a, b) => a + b, 0) / absolute.length : null,
      p90Abs: absolute.length ? quantile(absolute, 0.9) : null,
      coverage80: intervals ? inside / intervals : null,
      shared: baseline === 'schedule' ? summarizeErrors(scheduleShared).summary : summary,
    };
  });
}

/** Compare only shared targets, calling a winner when the median error ranges are strictly separated. */
export function clearlyBetter(scores: readonly BaselineScore[]): { a: Baseline; b: Baseline; better: Baseline | null }[] {
  return scores.flatMap(({ baseline: a, shared: left }, i) =>
    scores.slice(i + 1).map(({ baseline: b, shared: right }) => ({ a, b, better: betterMedian(a, left, b, right) })));
}

function betterMedian<T>(a: T, left: MedianScores, b: T, right: MedianScores): T | null {
  const { medianAbsBest: aBest, medianAbsWorst: aWorst } = left;
  const { medianAbsBest: bBest, medianAbsWorst: bWorst } = right;
  if (aBest === null || aWorst === null || bBest === null || bWorst === null) return null;
  if (aWorst < bBest) return a;
  if (bWorst < aBest) return b;
  return null;
}

export const NJT_HORIZONS = [5, 10, 15, 20, 30] as const;
export type EstimateKind = 'arrival' | 'departure';
export type EstimateAbstention = 'passed-first' | 'skipped-over' | 'none';
export type EstimateOutcome = EstimateAbstention | {
  kind: EstimateKind; milliseconds: number; error: PredictionError; scheduleError: PredictionError;
};

export function compareEstimate(event: Pick<ArrivalEvent, 'arrivedAt'>, estimate: { at: number; kind: EstimateKind }, scheduledAt: number,
  notBefore?: number, notAfter?: number): EstimateOutcome {
  const { arrivedAt } = event;
  const milliseconds = arrivedAt - estimate.at;
  // Compare in integer milliseconds so exactly touching error ranges cannot split after conversion to seconds.
  const bounds = notBefore !== undefined && notAfter !== undefined
    ? { early: arrivedAt - notBefore, late: notAfter - arrivedAt } : {};
  return { kind: estimate.kind, milliseconds, error: predictionError({ delay: milliseconds, ...bounds }, 0),
    scheduleError: predictionError({ delay: arrivedAt - scheduledAt, ...bounds }, 0) };
}

export function scoreNjtEstimates(outcomes: readonly EstimateOutcome[]) {
  const abstained = { 'passed-first': 0, 'skipped-over': 0, none: 0 };
  const kinds = { arrival: 0, departure: 0 };
  const signed: number[] = [], errors: PredictionError[] = [], scheduleErrors: PredictionError[] = [];
  let within1 = 0, within3 = 0, early = 0;
  for (const outcome of outcomes) {
    if (typeof outcome === 'string') { abstained[outcome]++; continue; }
    kinds[outcome.kind]++;
    signed.push(outcome.milliseconds);
    errors.push(outcome.error);
    scheduleErrors.push(outcome.scheduleError);
    if (outcome.error.absolute <= 60_000) within1++;
    if (outcome.error.absolute <= 180_000) within3++;
    if (outcome.milliseconds < -60_000) early++;
  }
  const { absolute, summary } = summarizeErrors(errors), schedule = summarizeErrors(scheduleErrors).summary;
  const scored = summary.predicted;
  const seconds = (ms: number | null) => ms === null ? null : ms / 1000;
  return {
    scored, abstained, kinds, medianSeconds: scored ? quantile(signed.sort((a, b) => a - b), 0.5) / 1000 : null,
    medianAbsSeconds: seconds(summary.medianAbs), medianAbsBest: seconds(summary.medianAbsBest), medianAbsWorst: seconds(summary.medianAbsWorst),
    p90AbsSeconds: scored ? quantile(absolute, 0.9) / 1000 : null,
    within1Min: scored ? within1 / scored : null, within3Min: scored ? within3 / scored : null,
    earlyOver1Min: scored ? early / scored : null,
    schedule: { medianAbsSeconds: seconds(schedule.medianAbs), clearlyBetter: betterMedian('njt', summary, 'schedule', schedule) },
  };
}
