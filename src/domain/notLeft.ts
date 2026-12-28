import type { DepartureEvidence } from './liveDepartures';
import type { Departure } from './types';

type Call = Pick<Departure, 'tripInstanceId' | 'stopIndex'>;
/** Buses NJ Transit says have not left a stop yet, and until when that holds. On this phone, in memory only. */
const waiting = new Map<string, number>();
const key = (d: Call) => `${d.tripInstanceId}|${d.stopIndex}`;
/** A cancelled or stop-skipping bus never leaves the stop; its notice is read again on every live check. */
const NOTICE_MS = 5 * 60_000;

/** Remember what the live check just said, so "Just left" and the list of buses that left never name a late bus
 *  the same page still shows as coming (Dec 28, 2026). */
export function noteLive(d: Call, evidence: DepartureEvidence | undefined, now: number) {
  if (evidence?.kind === 'live' && evidence.boarding) waiting.set(key(d), evidence.boarding.at);
  else if (evidence?.kind === 'cancelled' || evidence?.kind === 'boarding-skipped') waiting.set(key(d), now + NOTICE_MS);
  else if (evidence?.kind === 'passed') waiting.delete(key(d));
}

export const notLeftYet = (d: Call, now: number) => (waiting.get(key(d)) ?? 0) > now;
