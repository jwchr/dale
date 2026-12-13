import { pinnedAppTime } from './pinnedTime';
import { CLOCK_SKEW_IGNORE_MS, CLOCK_SKEW_MAX_MS, serverClockOffset } from '../domain/serverClock';

// One correction for the whole app: live data stays in NJ Transit's clock, and only Dale's idea of "now" moves to match
// the Worker. Ages, countdowns, timetable comparisons and printed times then all use the same clock.
const OFFSET_KEY = 'arriba.serverClock.v1';
/** A saved correction older than this is dropped: the phone may have been fixed since. */
const OFFSET_KEEP_MS = 7 * 86_400_000;
const listeners = new Set<() => void>();

const pinned = () => pinnedAppTime(globalThis.location?.search ?? '', 'America/New_York') !== undefined;
const storage = (): Storage | undefined => { try { return globalThis.localStorage; } catch { return undefined; } };

// Start with the correction learned on an earlier visit, so a reload on a wrong phone clock does not judge saved
// locks and arrivals by the raw clock before the first live answer (Codex review of #455).
function savedOffset(): { offsetMs: number; learnedAt: number } {
  const none = { offsetMs: 0, learnedAt: 0 };
  if (pinned()) return none;
  try {
    const value: unknown = JSON.parse(storage()?.getItem(OFFSET_KEY) ?? 'null');
    if (!value || typeof value !== 'object') return none;
    const { offsetMs, learnedAt } = value as { offsetMs?: unknown; learnedAt?: unknown };
    if (typeof offsetMs !== 'number' || typeof learnedAt !== 'number' || !Number.isFinite(offsetMs) || !Number.isFinite(learnedAt)) return none;
    if (Math.abs(offsetMs) <= CLOCK_SKEW_IGNORE_MS || Math.abs(offsetMs) > CLOCK_SKEW_MAX_MS) return none;
    return Math.abs(Date.now() + offsetMs - learnedAt) <= OFFSET_KEEP_MS ? { offsetMs, learnedAt } : none;
  } catch { return none; }
}

let { offsetMs, learnedAt } = savedOffset();

// A correction no live answer has confirmed for a week is dropped while the page stays open too, not only on reload:
// the phone may have been fixed since (Codex review of #455). Another tab may have saved a newer correction, so read
// storage again first and keep that one if it is still good; only a correction that is old everywhere is removed.
function liveOffset(): number {
  if (offsetMs !== 0 && Math.abs(Date.now() + offsetMs - learnedAt) > OFFSET_KEEP_MS) {
    ({ offsetMs, learnedAt } = savedOffset());
    if (offsetMs === 0) try { storage()?.removeItem(OFFSET_KEY); } catch { /* Storage is optional. */ }
  }
  return offsetMs;
}

/** Current correction in milliseconds (0 when the phone clock is close enough or the clock is pinned). */
export const serverOffset = (): number => liveOffset();

/** The app's time for a phone reading: the phone clock moved by the current correction. */
export const serverNow = (phoneNow: number): number => phoneNow + liveOffset();

/**
 * Learn from one live answer's Worker clock the moment its headers arrive, before the body, so a slow body is not
 * taken for a slow phone clock. A missing or bad header changes nothing. Every fresh header renews the correction's
 * week, even when it matches what was already known. A phone that fixed its own time simply reads close to the Worker
 * now, so the correction goes back to 0.
 */
export function noteServerClock(answeredAt: string | null, sentAt?: number): void {
  if (pinned()) return;
  // An answer that took longer than the ignore band to come back cannot tell a slow network from a wrong clock, so a
  // correct phone on a slow connection is not taught a false correction. `sentAt` is a performance.now() reading, which
  // a phone setting its own time mid-request does not move (Codex reviews of #455).
  if (sentAt !== undefined && !(performance.now() - sentAt <= CLOCK_SKEW_IGNORE_MS)) return;
  const next = serverClockOffset(answeredAt, Date.now());
  if (next === undefined) return;
  const changed = next !== liveOffset();
  offsetMs = next; learnedAt = Date.now() + next;
  try {
    if (next === 0) storage()?.removeItem(OFFSET_KEY);
    else storage()?.setItem(OFFSET_KEY, JSON.stringify({ offsetMs, learnedAt }));
  } catch { /* Storage is optional. */ }
  if (changed) for (const listener of listeners) listener();
}

/**
 * The latest the time could be: the later of the app clock and the raw phone clock. Used only to refuse saved stamps
 * from the future, so a lock saved honestly is not thrown away while an old correction is still being replaced after
 * the phone's own clock was fixed (Codex review of #455). A pinned clock never moves.
 */
export const latestNow = (shown: number): number => pinned() ? shown : Math.max(shown, serverNow(Date.now()), Date.now());

/**
 * The time to judge a live answer by, once its body has arrived: the actual corrected time at that moment, not the
 * last time drawn on screen, so neither a slow download nor the wait since the last clock tick can let a report cross
 * its freshness limit unnoticed (Codex review of #455). A pinned demo or test clock (`shown`) never moves.
 */
export const liveNow = (shown: number): number => pinned() ? shown : serverNow(Date.now());

// Another tab learned or cleared the correction: use its answer here too, so two tabs never judge by different clocks
// (Codex review of #455). The storage event fires only in the other tabs, never in the one that wrote.
globalThis.addEventListener?.('storage', (event: StorageEvent) => {
  if (event.key !== OFFSET_KEY && event.key !== null) return;
  const before = offsetMs;
  ({ offsetMs, learnedAt } = savedOffset());
  if (offsetMs !== before) for (const listener of listeners) listener();
});

export function onServerClockChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Tests only. */
export function resetServerClock(): void {
  offsetMs = 0; learnedAt = 0; listeners.clear();
  try { storage()?.removeItem(OFFSET_KEY); } catch { /* Storage is optional. */ }
}

/** Tests only: read the saved correction again, as a reload would. */
export function reloadServerClock(): void { ({ offsetMs, learnedAt } = savedOffset()); }
