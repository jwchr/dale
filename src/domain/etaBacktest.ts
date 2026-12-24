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
  /** First official sample reporting the bus stopped at this stop. */
  observedAt: number;
  /** Latest earlier sample of the same trip that was not stopped here; the arrival lies after it. Undefined when none. */
  notBefore?: number;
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
      out.push({ tripInstanceId: trip, stopIndex: call.stopIndex, stopId: call.stopId, observedAt: list[i]!.observedAt, ...(notBefore !== undefined ? { notBefore } : {}) });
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
}

export function delaySamples(events: readonly ArrivalEvent[], keyType: 'cell' | 'hour'): DelaySample[] {
  return events.map(({ key, serviceDate, arrivedAt, delaySeconds }) => ({
    key: JSON.stringify(keyType === 'cell'
      ? [key.route, key.direction, key.stopId, key.schedMinute, key.dayType]
      : [key.route, key.direction, key.stopId, key.dayType, Math.floor(key.schedMinute / 60)]),
    serviceDate: serviceDate.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'),
    scheduledAt: arrivedAt - delaySeconds * 1000,
    observedAt: arrivedAt,
  }));
}

export type Baseline = 'schedule' | 'recent20' | 'allHistory';
export const BASELINES: readonly Baseline[] = ['schedule', 'recent20', 'allHistory'];
/** Fewer earlier days than this and a history baseline abstains instead of guessing. */
export const MIN_HISTORY = 5;
/** The recent baseline uses every sample from the latest 20 distinct earlier service days for its key. */
export const RECENT_HISTORY_DAYS = 20;

export interface BaselineScore {
  baseline: Baseline;
  predicted: number;
  abstained: number;
  /** Mean, median and 90th-percentile absolute error, in seconds; null when nothing was predicted. */
  mae: number | null;
  medianAbs: number | null;
  p90Abs: number | null;
  /** Share of predicted samples whose observed delay fell inside the 10th-90th percentile interval; null for schedule or no intervals. */
  coverage80: number | null;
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

/** Score each baseline on every sample, chronologically: only strictly earlier service days inform a prediction. */
export function backtest(samples: readonly DelaySample[]): BaselineScore[] {
  const valid = samples.filter(s => realDate(s.serviceDate) && Number.isFinite(s.scheduledAt) && Number.isFinite(s.observedAt));
  const byKey = new Map<string, Map<string, number[]>>();
  for (const s of valid) {
    const days = byKey.get(s.key) ?? new Map<string, number[]>();
    const delays = days.get(s.serviceDate) ?? [];
    delays.push((s.observedAt - s.scheduledAt) / 1000);
    days.set(s.serviceDate, delays);
    byKey.set(s.key, days);
  }
  const daysByKey = [...byKey.values()].map(days => [...days.keys()].sort().map(date => days.get(date)!));
  return BASELINES.map(baseline => {
    const errors: number[] = [];
    let abstained = 0, inside = 0, intervals = 0;
    for (const days of daysByKey) {
      for (const [index, targets] of days.entries()) {
        if (baseline === 'schedule') {
          for (const target of targets) errors.push(Math.abs(target));
          continue;
        }
        if (index < MIN_HISTORY) { abstained += targets.length; continue; }
        const start = baseline === 'recent20' ? Math.max(0, index - RECENT_HISTORY_DAYS) : 0;
        const history = days.slice(start, index).flat().sort((a, b) => a - b);
        const median = quantile(history, 0.5), low = quantile(history, 0.1), high = quantile(history, 0.9);
        intervals += targets.length;
        for (const target of targets) {
          errors.push(Math.abs(target - median));
          if (target >= low && target <= high) inside++;
        }
      }
    }
    errors.sort((a, b) => a - b);
    return {
      baseline, predicted: errors.length, abstained,
      mae: errors.length ? errors.reduce((a, b) => a + b, 0) / errors.length : null,
      medianAbs: errors.length ? quantile(errors, 0.5) : null,
      p90Abs: errors.length ? quantile(errors, 0.9) : null,
      coverage80: intervals ? inside / intervals : null,
    };
  });
}
