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

/** When a late bus gets there with no live time for it yet: the timetable's time plus how late NJ Transit has it at the
 * rider's stop, marked as an estimate. A bus an hour late was still shown arriving on time (seen Dec 28, 2026). An early
 * bus keeps the timetable's time, since it may wait along the way. */
export function lateArrival<T extends { at: number; estimated: boolean }>(arrival: T | undefined, scheduledBoarding: number, liveBoarding: number | undefined): T | undefined {
  if (!arrival || liveBoarding === undefined || !['late', 'very-late'].includes(onTimeState(scheduledBoarding, liveBoarding).state)) return arrival;
  return { ...arrival, at: arrival.at + liveBoarding - scheduledBoarding, estimated: true };
}

function bucketAtRank(buckets: readonly ConfidenceBucket[], rank: number): ConfidenceBucket | undefined {
  let cumulative = 0;
  for (const bucket of buckets) {
    cumulative += bucket.count;
    if (cumulative >= rank) return bucket;
  }
}

/** How late the middle one of the measured days was, in whole minutes (early is negative), and the days it is from. `orMore`: at least that late. */
export function usualDelay(answer: ConfidenceAnswer): { minutes: number; orMore: boolean; days: number; first: string; last: string } | undefined {
  if (answer.state !== 'ready' || answer.scope === 'hour' || answer.samples === 0) return;
  // An even number of days has two middle ones: the figure is halfway between them, not the lower one.
  const lower = bucketAtRank(answer.oneMinute, Math.ceil(answer.samples / 2)), upper = bucketAtRank(answer.oneMinute, Math.floor(answer.samples / 2) + 1);
  // The bucket of the earliest buses has no start, so it does not say how early.
  if (!lower || !upper || lower.fromMinute === null || upper.fromMinute === null) return;
  return { minutes: Math.round((lower.fromMinute + upper.fromMinute) / 2), orMore: upper.toMinute === null, days: answer.samples, first: answer.firstServiceDate, last: answer.lastServiceDate };
}

/** The outside edges of the buckets containing the 10th and 90th percentiles: one day in ten is left out at each end, the same number at
 *  both. (Until Jan 1, 2027 the early end kept one day more than the late end at exactly 10, 20 or 30 days.) */
export function usualRange(answer: ConfidenceAnswer): { fromMinute: number; toMinute: number; days: number; first: string; last: string; scheduledDays?: MeasuredDays } | undefined {
  if (answer.state !== 'ready' || answer.scope === 'hour' || answer.samples === 0) return;
  const buckets = answer.oneMinute;
  const total = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  if (total === 0) return;
  const fromMinute = bucketAtRank(buckets, Math.floor(total / 10) + 1)?.fromMinute;
  const toMinute = bucketAtRank(buckets, Math.ceil(total * 9 / 10))?.toMinute;
  // The overflow buckets do not tell us where the corresponding percentile ends.
  if (fromMinute == null || toMinute == null) return;
  return { fromMinute, toMinute, days: answer.samples, first: answer.firstServiceDate, last: answer.lastServiceDate, scheduledDays: answer.scheduledDays };
}
