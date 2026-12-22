import { useEffect, useRef } from 'react';
import type { BusSession, BusSessionEvent } from '../domain/busLock';
import type { EarlierBus } from '../domain/earlierBuses';
import { LIVE_MAX_AGE_MS } from '../domain/liveBus';
import { alightableIndex, canBoardAt, samePlace } from '../domain/place';
import { tripStopTimes } from '../domain/schedule';
import type { Dataset, Departure } from '../domain/types';
import { ButtonLabel } from './BilingualButtons';
import { earlierClock, EarlierSource, followTitle } from './EarlierBuses';
import { displayStopName, strings, type Lang, type Strings } from './i18n';
import { FollowMap } from './FollowMap';
import type { useLiveBus } from './useLiveBus';

export interface FollowOrigin { index: number; bus: EarlierBus }

interface Props {
  ds: Dataset; dep: Departure; session: BusSession; lang: Lang; now: number;
  live: ReturnType<typeof useLiveBus>; origin?: FollowOrigin;
  /** The rider's destination: Wait here is offered only before it. */
  toStopId?: string;
  onChooseStop: (dep: Departure) => void;
}

export function FollowBus({ onUnlock, onEvent, ...props }: Props & {
  onUnlock: () => void; onEvent: (event: BusSessionEvent) => void;
}) {
  const { ds, dep, session, lang, now, live } = props;
  const t = strings[lang], s = t.earlierBuses;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    window.scrollTo(0, 0);
    heading.current?.focus({ preventScroll: true });
  }, []);
  const last = session.lock.last;
  return <section className="card follow-bus" aria-labelledby="follow-heading">
    <div className="row-between lock-heading">
      <h1 id="follow-heading" ref={heading} tabIndex={-1}>{followTitle(ds, t, dep)}</h1>
      <button type="button" className="ghost" onClick={onUnlock}><ButtonLabel translate={other => other.earlierBuses.stopFollowing}>{s.stopFollowing}</ButtonLabel></button>
    </div>
    {session.lock.status === 'cancelled' && <p className="warn" role="status">{t.live.cancelled}</p>}
    {session.lock.status !== 'cancelled' && session.lock.status !== 'needs_confirmation' && (live?.state === 'unreachable'
      ? <p className="small warn" role="status">{t.live.unreachable}{last && <> {t.live.lastGps(Math.max(0, Math.floor((now - last.observedAt) / 1000)))}</>}</p>
      : (live?.state === 'missing' || ['stale', 'vanished'].includes(session.lock.status)) &&
      <p className="small warn" role="status">{s.notReporting}{last && <> · {s.gpsShort} · {t.busLock.age(Math.max(0, Math.floor((now - last.observedAt) / 1000)))}</>}</p>)}
    {live?.state === 'ambiguous' && <p className="small warn" role="status">{t.live.ambiguous}</p>}
    <LockConflict session={session} now={now} t={t} onEvent={onEvent} />
    <FollowStops {...props} />
  </section>;
}

export function LockConflict({ session, now, t, onEvent }: {
  session: BusSession; now: number; t: Strings; onEvent: (event: BusSessionEvent) => void;
}) {
  const { lock, departure } = session, b = t.busLock;
  if (lock.status !== 'needs_confirmation' || !lock.pending) return null;
  return <div className="warn">
    <p>{b.conflict}</p><p>{b.candidate(lock.pending.vehicleId)}</p>
    {lock.pending.tripInstanceId === departure.tripInstanceId
      ? <button type="button" onClick={() => onEvent({ type: 'confirm_pending', now })}>{b.acceptVehicle}</button>
      : <p>{b.otherTrip}</p>}
    <button type="button" onClick={() => onEvent({ type: 'reject_pending', now })}>{b.keepVehicle}</button>
  </div>;
}

export function FollowStops({ ds, dep, session, lang, now, live, origin, toStopId, onChooseStop }: Props) {
  const t = strings[lang], s = t.earlierBuses;
  const clock = (at: number) => earlierClock(ds, lang, now, at);
  const age = (at: number) => t.busLock.age(Math.max(0, Math.floor((now - at) / 1000)));
  const stopName = (id: string) => displayStopName(ds.stops.find(z => z.id === id), t);
  const { lock, departure } = session;
  // Kept apart from the 120-entry GPS history, so a long ride still knows which stops are behind the bus (Greptile, #348).
  const calls = (session.stopCalls ?? []).filter(p => p.tripInstanceId === departure.tripInstanceId && p.vehicleId === lock.vehicleId
    && dep.pattern.stopIds[p.stopCall!.stopIndex] === p.stopCall!.stopId).sort((a, b) => a.observedAt - b.observedAt);
  const furthest = calls.reduce<typeof calls[number] | undefined>((best, p) =>
    !best || p.stopCall!.stopIndex >= best.stopCall!.stopIndex ? p : best, undefined);
  // A later official call at a different place is the evidence for the passed message.
  let passedIndex = dep.stopIndex;
  while (passedIndex + 1 < dep.pattern.stopIds.length && samePlace(ds, dep.pattern.stopIds[passedIndex + 1]!, dep.pattern.stopIds[dep.stopIndex]!)) passedIndex++;
  const passedReport = calls.slice().reverse().find(p => p.stopCall!.stopIndex > passedIndex);
  const gps = origin && ['gps', 'gps-estimate'].includes(origin.bus.stop.evidence?.kind ?? '') ? origin.bus.stop.evidence! : undefined;
  const originTime = gps?.at ?? origin?.bus.stop.scheduledAt;
  const originName = origin && stopName(dep.pattern.stopIds[origin.index]!);
  const stillComing = !gps && origin && furthest?.stopCall && lock.status === 'tracked'
    && now - furthest.observedAt <= LIVE_MAX_AGE_MS && furthest.stopCall.stopIndex < origin.index ? furthest : undefined;
  const originIndex = origin ? origin.index - Number(!!stillComing) : dep.stopIndex - 1;
  const from = Math.max(departure.stopIndex ?? originIndex, furthest?.stopCall?.stopIndex ?? -1);
  const times = tripStopTimes(ds, dep);
  const snapshot = live?.snapshot;
  const predictions = snapshot?.updates.state === 'ok' && !snapshot.cancelledAt && now - snapshot.receivedAt <= LIVE_MAX_AGE_MS
    && !['cancelled', 'needs_confirmation'].includes(lock.status) && live?.state !== 'ambiguous' ? snapshot.predictions : [];
  // One rule for a stop's accepted live prediction, shared by the map note and the list below.
  const predictionFor = (index: number) => predictions.filter(p => p.stopIndex === index && p.observedAt <= now
    && now - p.observedAt <= LIVE_MAX_AGE_MS && p.at >= now && !snapshot?.skippedStops.includes(index))
    .sort((a, b) => b.observedAt - a.observedAt || Number(b.kind === 'departure') - Number(a.kind === 'departure'))[0];
  const next = times.map((time, index) => ({ ...time, index })).filter(({ index }) =>
    index > from && !session.stopChanges?.indices.includes(index));
  return <section className="follow-stops">
    {session.phase === 'following' && origin && originName && originTime != null && <p>
      {stillComing ? s.stillComing(originName) : gps ? s.leftAt(originName, `${gps.kind === 'gps-estimate' ? '~' : ''}${clock(originTime)}`) : s.scheduledAt(originName, clock(originTime))}
      <span className="small muted earlier-source">{stillComing ? `${s.report} · ${age(stillComing.observedAt)}`
        : <EarlierSource bus={origin.bus} ds={ds} lang={lang} now={now} />}</span>
    </p>}
    {session.phase === 'passed' && <p className="warn" role="status">
      <strong>{s.alreadyPassed(stopName(dep.pattern.stopIds[dep.stopIndex]!))}</strong>
      <span className="small earlier-source">{s.report}{passedReport && <> · {age(passedReport.observedAt)}</>}</span>
    </p>}
    <FollowMap ds={ds} dep={dep} session={session} lang={lang} now={now} from={from} predictionFor={predictionFor} />
    <h2>{s.nextStops}</h2>
    {furthest?.stopCall?.stopIndex === times.length - 1 ? <p>
      {s.lastStop(stopName(furthest.stopCall.stopId), clock(furthest.observedAt))}
      <span className="small muted earlier-source">{s.report} · {age(furthest.observedAt)}</span>
    </p> : !next.length ? <p className="muted">{s.noLaterStops}</p> : <ol className="earlier-list">
      {next.map(({ index, stopId, at, estimated }) => {
        const prediction = predictionFor(index);
        const canWait = canBoardAt(ds, dep.pattern, index) && lock.status !== 'cancelled'
          && (!toStopId || alightableIndex(ds, dep.pattern, toStopId, index + 1) > index);
        return <li className="follow-stop" key={index}>
          <div><strong>{stopName(stopId)}</strong>
            <div>{!prediction && estimated ? '~' : ''}{clock(prediction?.at ?? at)}</div>
            <div className="small muted">{prediction ? `${s.prediction} · ${age(prediction.observedAt)}` : ds.meta.demo ? s.demoSchedule : s.scheduleSource}</div>
          </div>
          {canWait && <button type="button" onClick={() => onChooseStop({ ...dep, stopIndex: index, departs: at, estimated })}>
            <ButtonLabel translate={other => other.earlierBuses.waitHere}>{s.waitHere}</ButtonLabel>
            <span className="sr-only"> · {stopName(stopId)}</span>
          </button>}
        </li>;
      })}
    </ol>}
  </section>;
}
