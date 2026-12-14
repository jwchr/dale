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
// Whether a live Worker answer on this page has confirmed the correction. A saved one from an earlier visit is a guess
// until then (Neon review of #455).
let confirmed = false;
// The correction as it stood when a live answer last turned `confirmed` on, kept apart from later changes (a phone clock
// set back mid-visit moves offsetMs before listeners hear it), so a screen that held data from before the confirmation
// can still take the first confirmed correction later (Neon review of #463).
let firstConfirmed: number | undefined;

// The phone clock minus the steady clock when last read. A backward jump in it is the phone being set back. Reset
// whenever a correction is learned from the current phone clock, so one rollback is never counted twice: once in the
// correction and again as a jump (Codex review of #455).
let lastDrift: number | undefined;
const markWallClock = () => { if (typeof performance !== 'undefined') lastDrift = Date.now() - performance.now(); };

// A correction no live answer has confirmed for a week is dropped while the page stays open too, not only on reload:
// the phone may have been fixed since (Codex review of #455). Another tab may have saved a newer correction, so read
// storage again first and keep that one if it is still good; only a correction that is old everywhere is removed.
function liveOffset(): number {
  if (offsetMs !== 0 && Math.abs(Date.now() + offsetMs - learnedAt) > OFFSET_KEEP_MS) {
    ({ offsetMs, learnedAt } = savedOffset());
    confirmed = false;
    if (offsetMs === 0) try { storage()?.removeItem(OFFSET_KEY); } catch { /* Storage is optional. */ }
    // Screens already drawn with the old correction hear it too; later, so a reader in mid-render is not interrupted.
    queueMicrotask(() => { for (const listener of listeners) listener(); });
  }
  return offsetMs;
}

/** The correction when a live answer first confirmed it on this page (since it was last dropped); undefined until then. */
export const firstConfirmedOffset = (): number | undefined => { liveOffset(); return confirmed ? firstConfirmed : undefined; };

/** Current correction in milliseconds (0 when the phone clock is close enough or the clock is pinned). */
export const serverOffset = (): number => liveOffset();

/** Whether a live Worker answer on this page has confirmed the current correction (a saved one is not confirmed yet). */
export const serverOffsetConfirmed = (): boolean => { liveOffset(); return confirmed; };

/** The app's time for a phone reading: the phone clock moved by the current correction. */
export const serverNow = (phoneNow: number): number => phoneNow + liveOffset();

/** When a live request was sent, read on both clocks; pass it back to `noteServerClock` with the answer. */
export interface ClockSample { mono: number; wall: number }
export const clockSample = (): ClockSample => ({ mono: performance.now(), wall: Date.now() });

/**
 * Learn from one live answer's Worker clock the moment its headers arrive, before the body, so a slow body is not
 * taken for a slow phone clock. A missing or bad header changes nothing. Every fresh header renews the correction's
 * week, even when it matches what was already known. A phone that fixed its own time simply reads close to the Worker
 * now, so the correction goes back to 0.
 */
export function noteServerClock(answeredAt: string | null, sent?: ClockSample): void {
  if (pinned()) return;
  // A jump the tick has not seen yet is heard first, so learning below never swallows it (Codex review of #455). Screens
  // hear it only once this answer is learned, so none pulls a stamp back to a time the answer is about to correct
  // (CodeRabbit review of #455).
  let notify = noteWallClock(false);
  try { notify = learnServerClock(answeredAt, sent) || notify; } finally { if (notify) for (const listener of listeners) listener(); }
}

/** The learning half of noteServerClock. Returns whether the correction changed. */
function learnServerClock(answeredAt: string | null, sent?: ClockSample): boolean {
  // An answer that took longer than the ignore band to come back cannot tell a slow network from a wrong clock, so a
  // correct phone on a slow connection is not taught a false correction. Both clocks must agree the wait was short:
  // the phone's wall clock jumps when the phone sets its own time mid-request, and Safari's performance.now() can skip
  // the time a sleeping phone spent asleep (Codex reviews of #455).
  if (sent !== undefined) {
    const mono = performance.now() - sent.mono, wall = Date.now() - sent.wall;
    if (!(mono >= 0 && mono <= CLOCK_SKEW_IGNORE_MS && wall >= 0 && wall <= CLOCK_SKEW_IGNORE_MS)) return false;
  }
  const next = serverClockOffset(answeredAt, Date.now());
  if (next === undefined) return false;
  const changed = next !== liveOffset();
  if (!confirmed) firstConfirmed = next;
  offsetMs = next; learnedAt = Date.now() + next; confirmed = true;
  // The correction now matches the phone clock as it reads now, so a jump the tick has not seen yet is already in it.
  markWallClock();
  try {
    if (next === 0) storage()?.removeItem(OFFSET_KEY);
    else storage()?.setItem(OFFSET_KEY, JSON.stringify({ offsetMs, learnedAt }));
  } catch { /* Storage is optional. */ }
  return changed;
}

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
  // A jump on this phone not yet seen here is still heard, but nothing is written: the other tab's saved answer is kept,
  // not replaced by a guess from this tab's older correction (CodeRabbit review of #455).
  const setBack = wallClockSetBack() !== 0;
  const before = offsetMs;
  ({ offsetMs, learnedAt } = savedOffset());
  markWallClock(); // the other tab learned it on this same phone clock
  if (setBack || offsetMs !== before) for (const listener of listeners) listener();
});
/**
 * Called on every clock tick. When the phone's own clock was set back by more than the ignore band, the listeners hear it
 * at once, so stamps Dale wrote on the old time are pulled back without waiting for the next Worker answer (Codex review
 * of #455). Only backward jumps count: a sleeping phone's steady clock may pause, which looks like a forward jump.
 * The part of the jump the correction already knew about is taken out of it first: a phone known to be 5 minutes fast that
 * fixes itself leaves Dale's clock where it was, so ride times are not pulled back by a correction that no longer applies
 * (Greptile review of #455). A phone known to be slow that goes further back is now that much slower, and one set back past
 * the right time is now that much slow.
 * Forward jumps are never acted on, since a sleeping phone looks the same as one whose clock moved forward (Codex review
 * of #455): a slow phone that fixes itself runs Dale fast until the next Worker answer relearns the correction, which is
 * at most one live check away while a ride is open.
 */
export function noteWallClock(notify = true): boolean {
  const jump = wallClockSetBack();
  if (jump === 0) return false;
  const known = liveOffset();
  if (known !== 0) {
    const next = known + jump;
    offsetMs = Math.abs(next) <= CLOCK_SKEW_IGNORE_MS || Math.abs(next) > CLOCK_SKEW_MAX_MS ? 0 : next;
    try {
      if (offsetMs === 0) storage()?.removeItem(OFFSET_KEY);
      else storage()?.setItem(OFFSET_KEY, JSON.stringify({ offsetMs, learnedAt }));
    } catch { /* Storage is optional. */ }
  }
  if (notify) for (const listener of listeners) listener();
  return true;
}

/** How far the phone's own clock was set back since the last look, or 0 if not past the ignore band. Moves the baseline. */
function wallClockSetBack(): number {
  if (pinned() || typeof performance === 'undefined') return 0;
  const drift = Date.now() - performance.now();
  const jump = lastDrift === undefined ? 0 : lastDrift - drift;
  lastDrift = drift;
  return jump > CLOCK_SKEW_IGNORE_MS ? jump : 0;
}

export function onServerClockChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Tests only. */
export function resetServerClock(): void {
  offsetMs = 0; learnedAt = 0; confirmed = false; firstConfirmed = undefined; lastDrift = undefined; listeners.clear();
  try { storage()?.removeItem(OFFSET_KEY); } catch { /* Storage is optional. */ }
}

/** Tests only: read the saved correction again, as a reload would. */
export function reloadServerClock(): void { ({ offsetMs, learnedAt } = savedOffset()); confirmed = false; firstConfirmed = undefined; lastDrift = undefined; }
