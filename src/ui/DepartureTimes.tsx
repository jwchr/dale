import { SignText } from './SignText';
import { LiveIndicator } from './LiveIndicator';
import type { ReactNode } from 'react';
import type { DepartureEvidence } from '../domain/liveDepartures';
import { lateArrival, onTimeState } from '../domain/onTime';
import type { Strings } from './i18n';
/** A bus that is cancelled, gone or skipping the rider's stop says nothing about room on it. */
const NOT_COMING = new Set<DepartureEvidence['kind']>(['cancelled', 'passed', 'boarding-skipped', 'destination-skipped']);
/** NJ Transit's "Full" with its source and the age of the GPS report that said it. */
/** `aged`: the row already shows that same report's source and age. */
export function FullTag({ at, now, t, aged }: { at: number; now: number; t: Strings; aged?: boolean }) {
  return <><strong className="load-full">{t.live.rows.full}</strong>{!aged && <> <span className="load-source">{t.live.rows.fullSource(Math.max(0, Math.round((now - at) / 1000)))}</span></>}</>;
}
/** The two clocks name their locations and qualify their sources independently. */
export function DepartureTimes({ evidence, boarding, boardingEstimated, arrival, destination, t, time, usual, usualArrival, showBoardingSource, now, gpsShownAt }: {
  evidence: DepartureEvidence; boarding: number; boardingEstimated: boolean;
  arrival?: { at: number; estimated: boolean }; destination: string; t: Strings;
  time: (at: number, estimated: boolean) => ReactNode; usual?: ReactNode; showBoardingSource?: boolean; now: number;
  /** When this bus usually gets there, given when it is due there today (undefined while only the timetable says). */
  usualArrival?: (today: number | undefined) => ReactNode;
  /** The GPS report whose source and age this row already shows, if any. */
  gpsShownAt?: number;
}) {
  const r = t.live.rows, liveBoard = evidence.boarding, liveArrival = evidence.arrival;
  const due = lateArrival(arrival, boarding, liveBoard?.at);
  const status = liveBoard && onTimeState(boarding, liveBoard.at);
  const badgeText = status && (status.state === 'on-time' ? t.onTime.label
    : status.state === 'early' ? t.onTime.early(status.minutes) : t.onTime.late(status.minutes));
  const late = status && <strong className={`ontime ontime-${status.state}`}>{badgeText}</strong>;
  const full = evidence.load === 'full' && !NOT_COMING.has(evidence.kind) && evidence.gpsObservedAt !== undefined && <FullTag at={evidence.gpsObservedAt} now={now} t={t} aged={gpsShownAt === evidence.gpsObservedAt} />;
  const signal = (live: boolean) => live ? <LiveIndicator live /> : <svg className="live-symbol scheduled-warning" data-live="false" viewBox="0 0 24 24" role="img" aria-label={evidence.kind === 'unavailable' || evidence.kind === 'stale' ? r.reasons[evidence.kind] : r.reasons['no-prediction']} focusable="false" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
    <path d="M12 4v10" /><circle cx="12" cy="19" r="1" fill="currentColor" />
  </svg>;
  return <span className="dep-paired">
    <span className="dep-clock boarding-clock">
      <span className="dep-place">{r.atYourStop}</span>
      <span className="dep-clock-line">{signal(!!liveBoard)}<span className="dep-time">{time(liveBoard?.at ?? boarding, liveBoard ? false : boardingEstimated)}</span></span>
      {liveBoard && showBoardingSource && <strong className="badge-live">{t.dash.live}</strong>}
      {full ? <span className="dep-tags">{late}{full}</span> : late}
      {liveBoard && <span className="dep-original">{r.scheduleShort} {time(boarding, boardingEstimated)}</span>}
    </span>
    {usual}
    <span className="dep-clock destination-clock">
      <span className="dep-place">{destination}</span>
      <span className="dep-clock-line">{(liveArrival || arrival) && signal(!!liveArrival)}{liveArrival ? <span className="dep-arrival-time">{time(liveArrival.at, false)}</span>
        : due ? <span className="dep-arrival-scheduled">{time(due.at, due.estimated)}</span> : null}</span>
      {liveArrival && <strong className="badge-destination-live"><SignText text={r.live} /></strong>}
      {liveArrival && arrival && <span className="dep-destination-original">{r.scheduleShort} {time(arrival.at, arrival.estimated)}</span>}
    </span>
    {!NOT_COMING.has(evidence.kind) && usualArrival?.(liveArrival?.at ?? (due?.at === arrival?.at ? undefined : due?.at))}
  </span>;
}
