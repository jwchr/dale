import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { passedEvidence, type BusSession, type BusSessionEvent } from '../domain/busLock';
import type { EarlierBus } from '../domain/earlierBuses';
import { LIVE_MAX_AGE_MS } from '../domain/liveBus';
import { PARK_AND_WALK_MS, catchStops } from '../domain/catchStop';
import { chaseStops, stopPoint, type ChaseRow, type ChaseStop } from '../domain/chaseStops';
import { byId } from '../domain/datasetIndex';
import { chaseFixProblem, driveTargetsKey } from '../data/carDrives';
import { tripStopTimes } from '../domain/schedule';
import type { Dataset, Departure } from '../domain/types';
import { ButtonLabel } from './BilingualButtons';
import { earlierClock, followTitle } from './EarlierBuses';
import { displayStopName, strings, type Lang, type Strings } from './i18n';
import { FollowMap } from './FollowMap';
import { ChaseCarCard, chaseGpsProblem } from './ChaseCarCard';
import { ChaseDrive } from './ChaseDrive';
import { Intercept, interceptMargin, interceptMinutes, interceptTimes, keepClockTogether } from './Intercept';
import { canSpeak, primeSpeech } from './stopAlertOutputs';
import { useCarDrives } from './useCarDrives';
import { usePhoneFix } from './usePhoneFix';
import type { useLiveBus } from './useLiveBus';

export interface FollowOrigin { index: number; bus: EarlierBus }

interface Props {
  ds: Dataset; dep: Departure; session: BusSession; lang: Lang; now: number;
  live: ReturnType<typeof useLiveBus>; origin?: FollowOrigin;
  /** The rider's destination: Wait here is offered only before it. */
  toStopId?: string;
  onChooseStop: (dep: Departure) => void;
  /** The driving view opened (with what closes it) or closed, so the phone's Back closes it first. */
  onDrive: (close?: () => void) => void;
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
    {/* The age counts up each second, so it sits outside the announced part. */}
    {session.lock.status !== 'cancelled' && session.lock.status !== 'needs_confirmation' && (live?.state === 'unreachable'
      ? <p className="small warn"><span role="status">{t.live.unreachable}</span>{last && <> {t.live.lastGps(Math.max(0, Math.floor((now - last.observedAt) / 1000)))}</>}</p>
      : (live?.state === 'missing' || ['stale', 'vanished'].includes(session.lock.status)) &&
      <p className="small warn"><span role="status">{s.notReporting}</span>{last && <> · {s.gpsShort} · {t.busLock.age(Math.max(0, Math.floor((now - last.observedAt) / 1000)))}</>}</p>)}
    {live?.state === 'ambiguous' && <p className="small warn" role="status">{t.live.ambiguous}</p>}
    <LockConflict session={session} now={now} t={t} onEvent={onEvent} />
    <FollowStops key={dep.tripInstanceId} {...props} />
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

export function FollowStops({ ds, dep, session, lang, now, live, origin, toStopId, onChooseStop, onDrive }: Props) {
  const t = strings[lang], s = t.earlierBuses;
  const clock = (at: number) => earlierClock(ds, lang, now, at);
  const age = (at: number) => t.busLock.age(Math.max(0, Math.floor((now - at) / 1000)));
  const stopName = (id: string) => displayStopName(byId(ds).stops.get(id), t);
  const { lock, departure } = session;
  // Kept apart from the 120-entry GPS history, so a long ride still knows which stops are behind the bus (Greptile, #348).
  const calls = (session.stopCalls ?? []).filter(p => p.tripInstanceId === departure.tripInstanceId && p.vehicleId === lock.vehicleId
    && dep.pattern.stopIds[p.stopCall!.stopIndex] === p.stopCall!.stopId && !session.stopChanges?.indices.includes(p.stopCall!.stopIndex));
  const furthest = calls.reduce<typeof calls[number] | undefined>((best, p) =>
    !best || p.stopCall!.stopIndex >= best.stopCall!.stopIndex ? p : best, undefined);
  // The bus's own GPS shows how far it has got, whether or not it has passed the rider's stop yet (Codex, #597).
  const gpsReached = session.gpsPass && session.gpsPass.vehicleId === lock.vehicleId ? session.gpsPass.reached : -1;
  const passed = session.phase === 'passed' ? passedEvidence(session) : undefined;
  const originGps = origin && ['gps', 'gps-estimate'].includes(origin.bus.stop.evidence?.kind ?? '') ? origin.bus.stop.evidence! : undefined;
  const originName = origin && stopName(dep.pattern.stopIds[origin.index]!);
  const stillComing = !originGps && origin && furthest?.stopCall && lock.status === 'tracked'
    && now - furthest.observedAt <= LIVE_MAX_AGE_MS && furthest.stopCall.stopIndex < origin.index && gpsReached < origin.index ? furthest : undefined;
  const originIndex = origin ? origin.index - Number(!!stillComing) : dep.stopIndex - 1;
  const from = Math.max(departure.stopIndex ?? originIndex, furthest?.stopCall?.stopIndex ?? -1,
    gpsReached);
  const times = tripStopTimes(ds, dep);
  const snapshot = live?.snapshot;
  const predictions = snapshot?.updates.state === 'ok' && !snapshot.cancelledAt && now - snapshot.receivedAt <= LIVE_MAX_AGE_MS
    && !['cancelled', 'needs_confirmation'].includes(lock.status) && live?.state !== 'ambiguous' ? snapshot.predictions : [];
  // One rule for a stop's accepted live prediction, shared by the map note and the list below.
  const accepted = (index: number, coming: boolean) => predictions.filter(p => p.stopIndex === index && p.observedAt <= now
    && now - p.observedAt <= LIVE_MAX_AGE_MS && (!coming || p.at >= now) && !snapshot?.skippedStops.includes(index))
    .sort((a, b) => b.observedAt - a.observedAt || Number(b.kind === 'departure') - Number(a.kind === 'departure'))[0];
  const predictionFor = (index: number) => accepted(index, true);
  // No time still to come, but one that has passed: the bus is due there, whatever the timetable says.
  const elapsed = (index: number) => !predictionFor(index) && !!accepted(index, false);
  const skipped = new Set([...(session.stopChanges?.indices ?? []), ...(snapshot?.skippedStops ?? [])]);
  const next = times.map((time, index) => ({ ...time, index })).filter(({ index }) => index > from && !skipped.has(index));
  const gpsAge = lock.last ? now - lock.last.observedAt : Infinity;
  const reporting = lock.status === 'tracked' && gpsAge <= LIVE_MAX_AGE_MS
    && live?.state !== 'ambiguous' && live?.state !== 'missing' && live?.state !== 'unreachable' && !snapshot?.cancelledAt;
  const stops = chaseStops({ ds, pattern: dep.pattern, times, from, skipped, toStopId, predictionFor, elapsed, reporting, now });
  const eligibleStops = new Map(stops.rows.map(stop => [stop.index, stop]));
  const canChase = lock.status !== 'cancelled' && eligibleStops.size > 0;

  // The map and the car card share one watch. The car card takes over the map's location button and lines.
  const [locationMode, setLocationMode] = useState<'off' | 'map' | 'car'>('off');
  const locationOn = locationMode !== 'off';
  const [expanded, setExpanded] = useState<string>();
  const [tracking, setTracking] = useState<{ index: number; name: string; triggerId: string }>();
  const closeDrive = useCallback(() => setTracking(undefined), []);
  const cardId = useId();
  const [locationTry, setLocationTry] = useState(0);
  const { phone, gps } = usePhoneFix(locationOn, now, locationTry, true);
  const usablePhone = locationOn && gps === 'on' ? phone : undefined;
  const carOpen = locationMode === 'car';
  const targets = {
    key: driveTargetsKey(dep.tripInstanceId, lock.vehicleId, stops.rows),
    points: [...times.map((_, index) => eligibleStops.get(index)?.point), reporting && lock.last ? stopPoint(lock.last) : undefined],
    busAt: lock.last?.observedAt,
  };
  const { state: drives, retry } = useCarDrives(carOpen && (canChase || !!tracking), targets, usablePhone, now);
  const result = carOpen && reporting && usablePhone && !chaseFixProblem(usablePhone, now)
    && drives && drives !== 'failed' && drives.result.state === 'ready'
    ? catchStops({ now, fix: drives.fix, stops, drives: drives.result.drives }) : undefined;
  const toBus = result?.state === 'ready' && drives && drives !== 'failed' && drives.result.state === 'ready' ? drives.result.drives[times.length] : undefined;
  const busSeenAt = drives && drives !== 'failed' ? drives.busAt : undefined;
  const locationFailed = gps === 'denied' || gps === 'failed' || gps === 'unsupported';
  const driveRows = result?.state === 'ready' ? result.rows : [];
  const stopLocation = () => {
    setLocationMode('off');
    setExpanded(prev => prev?.startsWith('car-') ? undefined : prev);
  };
  const sourceFor = (stop: ChaseStop) => stop.predictionAt !== undefined ? `${s.prediction} · ${age(stop.predictionAt)}`
    : stop.bus ? ds.meta.demo ? s.demoSchedule : s.scheduleSource : '';

  function intercept(index: number, car?: ChaseRow, last = false) {
    const eligible = eligibleStops.get(index)!;
    const name = stopName(eligible.stopId), stop = times[index]!;
    const key = `${car ? 'car' : 'next'}-${JSON.stringify([index, eligible.stopId, eligible.point])}`;
    const estimate = car ?? driveRows.find(row => row.index === index);
    const margin = estimate && interceptMargin(s, estimate);
    const time = interceptTimes(s, clock, eligible.bus?.at, estimate);
    const source = sourceFor(eligible), triggerId = `${cardId}-track-${car ? 'car' : 'next'}-${index}`;
    return <Intercept s={s} name={name} point={eligible.point} {...(car ? {} : { times: estimate && (margin ? `${time} · ${margin}` : time) })}
      open={expanded === key} toggle={() => setExpanded(prev => prev === key ? undefined : key)}
      startTracking={carOpen && gps === 'on' && <button type="button" className="primary chase-start" id={triggerId} aria-describedby={`${triggerId}-hint`} onClick={() => {
        if (canSpeak()) primeSpeech();
        setTracking({ index, name, triggerId });
      }}>{s.startTracking}<small id={`${triggerId}-hint`} aria-hidden="true">{s.trackingHint}</small></button>}
      onWait={() => { setExpanded(undefined); onChooseStop({ ...dep, stopIndex: index, departs: stop.at, estimated: stop.estimated }); }}>
      {car && <><strong>{name}</strong>
        <span className={car.verdict === 'maybe' ? 'chase-line small muted' : 'chase-line chase-margin'}>{margin}</span>
        <span className="chase-line">{time}{source && <span className="small muted earlier-source">{source}</span>}</span>
        {last && <span className="chase-last">{s.lastChance}</span>}</>}
    </Intercept>;
  }
  function drivingView({ index, name, triggerId }: NonNullable<typeof tracking>) {
    const stop = eligibleStops.get(index), row = driveRows.find(candidate => candidate.index === index);
    const callIndex = furthest?.stopCall?.stopIndex ?? -1;
    const gpsReport = session.gpsPass?.vehicleId === lock.vehicleId ? session.gpsPass : undefined;
    const reached = gpsReport?.reached ?? -1;
    const gpsPassed = gpsReport && (reached > index || (reached === index && gpsReport.at < gpsReport.observedAt));
    const busProblem = lock.status === 'cancelled' ? t.live.cancelled : skipped.has(index) ? s.skippedStop
      : callIndex > index || gpsPassed ? s.passedStop : callIndex === index || reached === index ? s.reportedAtStop
      : !reporting ? s.notReporting : !stop?.bus ? s.noBusTime : undefined;
    const road = drives && drives !== 'failed' ? drives : undefined;
    const phoneProblem = !usablePhone ? chaseGpsProblem(s, gps) ?? s.carWaiting : locationProblem(usablePhone);
    function locationProblem(fix: NonNullable<typeof usablePhone>) {
      const problem = chaseFixProblem(fix, now);
      return problem === 'stale' ? s.carOld : problem === 'inaccurate' ? s.carInaccurate : problem ? s.carWaiting : undefined;
    }
    const driveProblem = phoneProblem ?? (road && locationProblem(road.fix));
    const route = !driveProblem && road?.result.state === 'ready' ? road.result.drives[index] : undefined;
    const drive = route && Number.isFinite(route.seconds) && route.seconds >= 0 ? route : undefined;
    const margin = !busProblem && drive && row ? interceptMinutes(row) : undefined;
    const working = !busProblem && !driveProblem && !road && drives !== 'failed';
    const reason = driveProblem ?? (drives === 'failed' ? s.roadsFailed
      : road?.result.state === 'outside' ? s.outsideRoads : working ? s.workingDrive : !drive ? s.noDrive : s.timetableOnly);
    const missed = busProblem === s.passedStop || busProblem === s.skippedStop;
    const laterStops = missed && [...eligibleStops.keys()].some(later => later > index);
    const message = busProblem ? { title: busProblem, detail: missed && !laterStops ? s.nothingLater : undefined } : working ? { title: reason } : { title: s.cantTell, detail: reason };
    const bus = !busProblem && stop?.bus ? keepClockTogether(s.busAtStop(clock(stop.bus.at))) : undefined;
    const stopReport = busProblem === s.passedStop || busProblem === s.reportedAtStop;
    // A report of the bus at this stop does not say that it left; then the phone's own GPS reading does.
    const reportSaysIt = busProblem === s.passedStop ? callIndex > index : callIndex >= index;
    const serviceAt = busProblem === t.live.cancelled ? snapshot?.cancelledAt ?? session.cancelledAt
      : busProblem !== s.skippedStop ? undefined
      // The lock remembers a reported skip or cancellation after the live answers stop; each report keeps its own time.
      : snapshot?.skippedStops.includes(index) ? snapshot.updatedAt : session.stopChanges?.observedAt;
    const busSource = bus && stop ? sourceFor(stop)
      : serviceAt !== undefined ? `${s.report} · ${age(serviceAt)}`
      : stopReport && reportSaysIt && furthest ? `${s.report} · ${age(furthest.observedAt)}`
      : stopReport && gpsReport ? `${s.gpsPassSource} · ${age(gpsReport.observedAt)}`
      : (busProblem === s.notReporting || busProblem === s.noBusTime) && lock.last ? `${s.gpsShort} · ${age(lock.last.observedAt)}` : undefined;
    return <ChaseDrive {...{ lang, now, name, margin, message, laterStops, busNews: busProblem, bus, busSource, onDrive, triggerId }}
      drive={drive && road && !missed ? s.yourDrive(Math.ceil(drive.seconds / 60), PARK_AND_WALK_MS / 60_000) : undefined}
      phoneSource={drive && road ? s.thisPhone(age(road.fix.at)) : undefined}
      fallbackId={`${cardId}-control`} onBack={closeDrive} timezone={ds.meta.timezone} demo={!!ds.meta.demo} />;
  }
  return <section className="follow-stops">
    {tracking && drivingView(tracking)}
    {/* The rider came here from "Just left", so when it left is not news (D133); only a bus still on its way is. */}
    {session.phase === 'following' && originName && stillComing && <p>
      {s.stillComing(originName)}<span className="small muted earlier-source">{s.report} · {age(stillComing.observedAt)}</span>
    </p>}
    {passed && <p className="warn" role="status">
      <strong>{s.alreadyPassed(stopName(dep.pattern.stopIds[dep.stopIndex]!))}</strong>
      <span className="small earlier-source">{passed.source === 'gps' ? s.gpsPassSource : s.report} · {age(passed.observedAt)}</span>
    </p>}
    <FollowMap ds={ds} dep={dep} session={session} lang={lang} now={now} from={from} predictionFor={predictionFor}
      findMe={locationOn} carOpen={carOpen} bestIndex={result?.state === 'ready' ? result.best?.index : undefined} toggleLocation={() => locationOn ? stopLocation() : setLocationMode('map')} phone={locationOn ? phone : undefined} gps={gps}>
    {(canChase || carOpen) && <div className="chase-controls">
      <button type="button" id={`${cardId}-control`} className={carOpen ? undefined : 'primary'} aria-expanded={carOpen} aria-controls={cardId}
        aria-describedby={`${cardId}-privacy`}
        onClick={() => carOpen ? stopLocation() : setLocationMode('car')}>
        <ButtonLabel translate={({ earlierBuses: other }) => carOpen ? locationFailed ? other.carClose : other.hideMe : other.catchByCar}>
          {carOpen ? locationFailed ? s.carClose : s.hideMe : s.catchByCar}
        </ButtonLabel>
      </button>
      <p id={`${cardId}-privacy`} className="small muted">{s.carPrivacy}</p>
      {carOpen ? <ChaseCarCard {...{ s, now, phone: usablePhone, gps, drives, result, reporting, retry, age, stopName, hasStops: canChase }} id={cardId}
        retryLocation={() => setLocationTry(prev => prev + 1)}
        busDrive={toBus && busSeenAt !== undefined ? s.busDrive(Math.ceil(toBus.seconds / 60), clock(busSeenAt)) : undefined}
        renderMissed={row => <li key={row.index} className="chase-missed"><strong>{stopName(row.stopId)}</strong>
          <span>{interceptTimes(s, clock, row.bus?.at, row)}</span><span>{s.busFirst}</span></li>}
        renderStop={(row, best, last) => <li key={row.index} className={best ? 'chase-best' : undefined}>{intercept(row.index, row, last)}</li>} />
        : <div id={cardId} hidden />}
    </div>}
    </FollowMap>
    <h2>{s.nextStops}</h2>
    {furthest?.stopCall?.stopIndex === times.length - 1 ? <p>
      {s.lastStop(stopName(furthest.stopCall.stopId), clock(furthest.observedAt))}
      <span className="small muted earlier-source">{s.report} · {age(furthest.observedAt)}</span>
    </p> : !next.length ? <p className="muted">{s.noLaterStops}</p> : <ol className="earlier-list">
      {next.map(({ index, stopId, at, estimated }) => {
        const prediction = predictionFor(index);
        const canWait = lock.status !== 'cancelled' && eligibleStops.has(index);
        return <li className="follow-stop" key={index}>
          <div><strong>{stopName(stopId)}</strong>
            <div>{!prediction && estimated ? '~' : ''}{clock(prediction?.at ?? at)}</div>
            <div className="small muted">{prediction ? `${s.prediction} · ${age(prediction.observedAt)}` : ds.meta.demo ? s.demoSchedule : s.scheduleSource}</div>
          </div>
          {canWait && intercept(index)}
        </li>;
      })}
    </ol>}
  </section>;
}
