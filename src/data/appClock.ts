import { pinnedAppTime } from './pinnedTime';
import { serverClockOffset } from '../domain/serverClock';

// One correction for the whole app: live data stays in NJ Transit's clock, and only Dale's idea of "now" moves to match
// the Worker. Ages, countdowns, timetable comparisons and printed times then all use the same clock.
let offsetMs = 0, renderedOffsetMs = 0;
const listeners = new Set<() => void>();

const pinned = () => pinnedAppTime(globalThis.location?.search ?? '', 'America/New_York') !== undefined;

/** Current correction in milliseconds (0 when the phone clock is close enough or the clock is pinned). */
export const serverOffset = (): number => offsetMs;

/** The app clock calls this as it renders, so live answers can tell which correction the shown time used. */
export function renderedServerNow(phoneNow: number): number { renderedOffsetMs = offsetMs; return phoneNow + offsetMs; }

/**
 * Learn from one live answer the moment it arrives, then return the time to judge that answer by: the shown time
 * (`rendered`), moved by any correction learned since it was drawn. A missing or bad header changes nothing.
 */
export function noteServerClock(answeredAt: string | null, rendered: number): number {
  if (!pinned()) {
    const next = serverClockOffset(answeredAt, Date.now());
    if (next !== undefined && next !== offsetMs) { offsetMs = next; for (const listener of listeners) listener(); }
  }
  return rendered + offsetMs - renderedOffsetMs;
}

export function onServerClockChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Tests only. */
export function resetServerClock(): void { offsetMs = 0; renderedOffsetMs = 0; listeners.clear(); }
