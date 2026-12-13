import { isOfficialFeedGap, type BusSession } from './busLock';
import { DEFAULT_TIMING } from './lock';

/** Loss means an actual previously received fix aged out; never infer a whole-agency outage. */
export function gpsLost(session: BusSession, now: number): boolean {
  const last = session.lock.last;
  // A lock already marked stale or vanished stays lost even if the latest check could not reach Dale (Neon Dec12 g).
  return !!last && (now - last.observedAt > DEFAULT_TIMING.staleAfterMs || isOfficialFeedGap(session.officialFeed?.state)
    || session.lock.status === 'stale' || session.lock.status === 'vanished')
    && !['cancelled', 'ended', 'needs_confirmation'].includes(session.lock.status);
}
export function offerAlternatives(session: BusSession, now: number): boolean {
  if (session.phase === 'passed') return true;
  if (!['viewing', 'waiting'].includes(session.phase)) return false;
  return gpsLost(session, now) || session.lock.status === 'cancelled'
    || (session.phase === 'waiting' && (now >= session.departure.departs
      || session.reports.some((r) => r.kind === 'passed_without_stopping' && r.stopIndex === session.departure.stopIndex)));
}
