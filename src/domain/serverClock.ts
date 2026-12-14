// Dale's Worker stamps each live answer with its own clock, so the app can tell when the phone's clock is wrong.
export const LIVE_ANSWERED_AT_HEADER = 'x-dale-answered-at';
/** Gaps up to this size are network delay or ordinary drift: leave the phone clock alone. */
export const CLOCK_SKEW_IGNORE_MS = 10_000;
/** A gap over a day is more likely a broken header than a broken phone: ignore it. */
export const CLOCK_SKEW_MAX_MS = 86_400_000;

/**
 * How far to move the phone clock to match the Worker (milliseconds; positive when the phone is slow), from one answer
 * that reached the phone at `phoneArrivedAt`. 0 when the gap is small. Undefined when the header is missing or not a
 * millisecond time, so the caller keeps what it knew before.
 */
export function serverClockOffset(answeredAt: string | null | undefined, phoneArrivedAt: number): number | undefined {
  if (answeredAt == null || !/^\d{13}$/.test(answeredAt) || !Number.isFinite(phoneArrivedAt)) return undefined;
  const gap = Number(answeredAt) - phoneArrivedAt;
  if (Math.abs(gap) > CLOCK_SKEW_MAX_MS) return undefined;
  return Math.abs(gap) > CLOCK_SKEW_IGNORE_MS ? gap : 0;
}
