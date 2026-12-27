import type { ConfidenceAnswer, ConfidenceBucket, MeasuredDays } from './arrivalConfidence';

type OnTimeState = 'early' | 'on-time' | 'late' | 'very-late';

export function onTimeState(scheduledMs: number, liveMs: number): { state: OnTimeState; minutes: number } {
  const delta = liveMs - scheduledMs;
  // Compare the whole clock minutes the rider sees, including across midnight.
  const minutes = Math.abs(Math.floor(liveMs / 60_000) - Math.floor(scheduledMs / 60_000));
  if (Math.abs(delta) <= 90_000) return { state: 'on-time', minutes };
  if (delta < 0) return { state: 'early', minutes };
  return { state: minutes >= 10 ? 'very-late' : 'late', minutes };
}

function bucketAtRank(buckets: readonly ConfidenceBucket[], rank: number): ConfidenceBucket | undefined {
  let cumulative = 0;
  for (const bucket of buckets) {
    cumulative += bucket.count;
    if (cumulative >= rank) return bucket;
  }
}

/** The outside edges of the buckets containing the 10th and 90th percentiles. */
export function usualRange(answer: ConfidenceAnswer): { fromMinute: number; toMinute: number; days: number; first: string; last: string; scheduledDays?: MeasuredDays } | undefined {
  if (answer.state !== 'ready' || answer.scope === 'hour' || answer.samples === 0) return;
  const buckets = answer.oneMinute;
  const total = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  if (total === 0) return;
  const fromMinute = bucketAtRank(buckets, Math.ceil(total / 10))?.fromMinute;
  const toMinute = bucketAtRank(buckets, Math.ceil(total * 9 / 10))?.toMinute;
  // The overflow buckets do not tell us where the corresponding percentile ends.
  if (fromMinute == null || toMinute == null) return;
  return { fromMinute, toMinute, days: answer.samples, first: answer.firstServiceDate, last: answer.lastServiceDate, scheduledDays: answer.scheduledDays };
}
