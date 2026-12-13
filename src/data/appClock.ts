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
const monotonic = () => globalThis.performance?.now() ?? Date.now();

// Start with the correction learned on an earlier visit, so a reload on a wrong phone clock does not judge saved
// locks and arrivals by the raw clock before the first live answer (Codex review of #455).
function savedOffset(): number {
  if (pinned()) return 0;
  try {
    const value: unknown = JSON.parse(storage()?.getItem(OFFSET_KEY) ?? 'null');
    if (!value || typeof value !== 'object') return 0;
    const { offsetMs, learnedAt } = value as { offsetMs?: unknown; learnedAt?: unknown };
    if (typeof offsetMs !== 'number' || typeof learnedAt !== 'number' || !Number.isFinite(offsetMs) || !Number.isFinite(learnedAt)) return 0;
    if (Math.abs(offsetMs) <= CLOCK_SKEW_IGNORE_MS || Math.abs(offsetMs) > CLOCK_SKEW_MAX_MS) return 0;
    return Math.abs(Date.now() + offsetMs - learnedAt) <= OFFSET_KEEP_MS ? offsetMs : 0;
  } catch { return 0; }
}

let offsetMs = savedOffset(), renderedOffsetMs = offsetMs, renderedPhone = Date.now(), renderedMonotonic = monotonic();

/** Current correction in milliseconds (0 when the phone clock is close enough or the clock is pinned). */
export const serverOffset = (): number => offsetMs;

/** The app clock calls this as it renders, so live answers can tell which correction the shown time used. */
export function renderedServerNow(phoneNow: number): number {
  renderedOffsetMs = offsetMs; renderedPhone = Date.now(); renderedMonotonic = monotonic();
  return phoneNow + offsetMs;
}

/**
 * Learn from one live answer the moment it arrives, then return the time to judge that answer by: the shown time
 * (`rendered`), moved by any correction learned since it was drawn. A missing or bad header changes nothing. If the
 * phone clock itself jumped since the render (the phone fixed its own time), that jump is not a new correction.
 */
export function noteServerClock(answeredAt: string | null, rendered: number): number {
  if (pinned()) return rendered;
  const next = serverClockOffset(answeredAt, Date.now());
  // Only a fresh header can tell a phone that fixed its own time from a new correction.
  const phoneJump = next === undefined ? 0 : Math.round((Date.now() - renderedPhone) - (monotonic() - renderedMonotonic));
  if (next !== undefined && next !== offsetMs) {
    offsetMs = next;
    try { storage()?.setItem(OFFSET_KEY, JSON.stringify({ offsetMs, learnedAt: Date.now() + offsetMs })); } catch { /* Storage is optional. */ }
    for (const listener of listeners) listener();
  }
  return rendered + offsetMs - renderedOffsetMs + (Math.abs(phoneJump) > CLOCK_SKEW_IGNORE_MS ? phoneJump : 0);
}

export function onServerClockChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Tests only. */
export function resetServerClock(): void {
  offsetMs = 0; renderedOffsetMs = 0; renderedPhone = Date.now(); renderedMonotonic = monotonic(); listeners.clear();
  try { storage()?.removeItem(OFFSET_KEY); } catch { /* Storage is optional. */ }
}

/** Tests only: read the saved correction again, as a reload would. */
export function reloadServerClock(): void { offsetMs = savedOffset(); renderedOffsetMs = offsetMs; }
