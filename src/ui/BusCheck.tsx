// Bus check (Jeff, Dec 2, 2026: "Yes, build it", mock-up v2): one glance to know the bus is alive and coming.
// Every live number is NJ Transit's own (GPS and predictions, with their age); speed is measured along the bus's
// road route from consecutive GPS fixes, and nothing live is shown once its source goes quiet.
import { FullTag } from './DepartureTimes';
import { useEffect, useId, useMemo, useState } from 'react';
import { confidenceKeyFor, historyDeparture, type ConfidenceAnswer } from '../domain/arrivalConfidence';
import { addRoadSample, LATE_BANDS, sampleKeyFor, lastKnownSpeeds, lateBands, minutesLate, nearestStop, roadEstimate, roadSpeeds, usualBand, type RoadSample } from '../domain/busCheck';
import { departureBatchFromLock, departureEvidence, departureKey, requestFor } from '../domain/liveDepartures';
import { byId } from '../domain/datasetIndex';
import { parseLaneGate } from '../domain/gate';
import { BOARD_STALE_MS, boardLeaves, boardRowFor, boardSavedAt } from '../domain/pabtBoard';
import type { LiveBusSnapshot } from '../domain/liveBus';
import type { LiveRequestState } from './useLiveBus';
import { formatTime12, localYmd } from '../domain/time';
import type { Dataset, Departure } from '../domain/types';
import { serverOffset } from '../data/appClock';
import { checkPrintedGate } from '../data/printedGateCheck';
import { loadArrivalConfidence, type ConfidenceResult } from '../data/arrivalConfidence';
import { ButtonLabel } from './BilingualButtons';
import { LiveSpeeds, Speeds } from './BusSpeeds';
import { busCheckStrings, type BusCheckStrings } from './busCheckStrings';
import { demoAnswer, tooFewPast } from './HowSure';
import { howSureHourRange, howSureStrings } from './howSureStrings';
import { comparedName } from './comparedStrings';
import { stopNameCase } from '../domain/stopNameCase';
import type { Lang, Strings } from './i18n';
import type { MapStop } from './RouteMap';
import { mapIsDark } from './SkinBackdrop';
import { StreetMap } from './StreetMap';
import { useDepartureDistances } from './useDepartureDistances';
import { useLiveDepartures } from './useLiveDepartures';
import { BusPictureKey, SmallBus } from './SmallBus';
import { usePabtBoard } from './usePabtBoard';

type Ready = Extract<ConfidenceAnswer, { state: 'ready' }>;
interface Props {
  ds: Dataset; dep: Departure; toStopId: string; lang: Lang; t: Strings; now: number; api: string | undefined;
  routeBadge: React.ReactNode; place: string; stopName: string;
  /** Shown only while no bus is locked; the lock panel takes over once one is. */
  lock?: { another: boolean; onLock: () => void; onUnlockOther?: () => void };
  /** A bus is locked: its panel already shows the live map and past trips, so this card leaves them out. */
  locked?: boolean;
  lockedLive?: { state: LiveRequestState; snapshot?: LiveBusSnapshot; judgedAt?: number };
  /** The locked bus's vehicle number: GPS from any other bus is left out until the rider confirms it in the lock panel. */
  lockedVehicleId?: string;
  /** The locked ride already knows the bus is past the rider's stop, so this card stops counting down to it (review, Dec 23, 2026). */
  lockedPassed?: 'official' | 'gps';
}

const Heart = () => <svg width="30" height="30" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 21s-7.5-4.6-9.5-9.2C1 8.3 3.3 5 6.6 5c2 0 3.6 1.1 5.4 3 1.8-1.9 3.4-3 5.4-3C20.7 5 23 8.3 21.5 11.8 19.5 16.4 12 21 12 21z" /></svg>;

export function BusCheck({ ds, dep, toStopId, lang, t, now, api, routeBadge, place, stopName, lock, locked, lockedLive, lockedVehicleId, lockedPassed }: Props) {
  const s = busCheckStrings[lang];
  const request = useMemo(() => requestFor(ds, dep, toStopId), [ds, dep, toStopId]);
  const requests = useMemo(() => [request], [request]);
  const unlockedLive = useLiveDepartures(ds, requests, locked ? undefined : api, now);
  const snapshot = lockedLive?.snapshot, lockJudgedAt = lockedLive?.judgedAt;
  const lockBatch = useMemo(() => snapshot && departureBatchFromLock(ds, request, snapshot, lockedVehicleId, lockJudgedAt),
    [ds, request, snapshot, lockedVehicleId, lockJudgedAt]);
  const lockState = lockBatch ? 'available' : lockedLive?.state === 'unreachable' ? 'unreachable'
    : api && lockedLive?.state === 'checking' ? 'checking' : 'unavailable';
  const live = locked && unlockedLive ? { state: lockState, batch: lockBatch } : unlockedLive;
  const batch = live?.batch;
  const item = batch?.items.find(i => departureKey(i.query) === departureKey(request));
  const rawEvidence = live?.state === 'available' ? departureEvidence(batch, item, now) : undefined;
  const rawDistance = useDepartureDistances(ds, api, requests, batch, now)(request);
  // An exact-bus lock never switches buses silently: another bus's GPS counts only after the rider confirms it.
  const otherBus = !!lockedVehicleId && !!item?.gps && item.gps.vehicleId !== lockedVehicleId;
  const evidence = otherBus && rawEvidence ? { ...rawEvidence, gpsObservedAt: undefined, gpsVia: undefined } : rawEvidence;
  const vehicle = otherBus ? undefined : item?.gps?.vehicleId;
  // The distance hook may still hold the old vehicle's fix when a poll reports a different bus.
  const distance = !otherBus && rawDistance?.vehicleId === vehicle ? rawDistance : undefined;

  // Road distance at each distinct official fix, for speed. Reset when the bus or the vehicle changes.
  const tripKey = `${dep.tripInstanceId}@${dep.stopIndex}`;
  const [seenVehicle, setSeenVehicle] = useState<{ trip: string; id?: string }>({ trip: tripKey });
  useEffect(() => { if (vehicle) setSeenVehicle(prev => prev.trip === tripKey && prev.id === vehicle ? prev : { trip: tripKey, id: vehicle }); }, [tripKey, vehicle]);
  // A newly locked bus never inherits another vehicle's samples or last spot, even before its own GPS arrives.
  const seenId = vehicle ?? (seenVehicle.trip === tripKey ? seenVehicle.id : undefined);
  const sampleKey = sampleKeyFor(tripKey, seenId, lockedVehicleId);
  const [samples, setSamples] = useState<{ trip: string; list: RoadSample[] }>({ trip: sampleKey, list: [] });
  const sampleAt = distance && !distance.stale ? distance.observedAt : undefined, sampleMeters = distance?.meters;
  useEffect(() => {
    setSamples(prev => {
      const list = prev.trip === sampleKey ? prev.list : [];
      return { trip: sampleKey, list: sampleAt !== undefined && sampleMeters !== undefined ? addRoadSample(list, { meters: sampleMeters, observedAt: sampleAt }) : list };
    });
  }, [sampleKey, sampleAt, sampleMeters]);
  const list = samples.trip === sampleKey ? samples.list : [];
  // "Now" belongs to the newest GPS report. When that report has no road distance (the bus is off its route's shape, or past the
  // stop), the last speed is up to two minutes old and the bus may be standing: the speed now is unknown. Average and top keep their minutes.
  const { nowMph, ...earlierSpeeds } = roadSpeeds(list, now);
  const speeds = sampleAt !== undefined && nowMph !== undefined ? { ...earlierSpeeds, nowMph } : earlierSpeeds;

  const gpsAt = evidence?.gpsObservedAt;
  // The last official fix for this trip and vehicle (NJ Transit keeps sending it after it goes stale), kept so a
  // quiet bus still shows where and when it was last seen. Another bus's fix never counts while one is locked.
  const fix = otherBus ? undefined : item?.gps;
  const fixAt = fix?.observedAt, fixLat = fix?.lat, fixLon = fix?.lon;
  // The GPS time is kept on its own: NJ Transit can report when a bus was last heard from without a usable position.
  const heardAt = otherBus ? undefined : item?.gpsObservedAt;
  // NJ Transit reports that now conflict make any saved spot untrustworthy, so it is dropped; the time heard stays.
  const spotDoubt = !otherBus && !!(item?.gpsProblem || item?.problem);
  const [lastSeen, setLastSeen] = useState<{ key: string; at?: number; spotAt?: number; lat?: number; lon?: number }>({ key: sampleKey });
  useEffect(() => {
    setLastSeen(prev => {
      let next = prev.key === sampleKey ? prev : { key: sampleKey };
      if (spotDoubt && next.spotAt !== undefined) next = { key: next.key, at: next.at };
      if (heardAt !== undefined && (next.at ?? 0) < heardAt) next = { ...next, at: heardAt };
      if (!spotDoubt && fixAt !== undefined && fixLat !== undefined && fixLon !== undefined && (next.spotAt ?? 0) < fixAt)
        next = { ...next, at: Math.max(next.at ?? 0, fixAt), spotAt: fixAt, lat: fixLat, lon: fixLon };
      return next;
    });
  }, [sampleKey, heardAt, fixAt, fixLat, fixLon, spotDoubt]);
  const seen = lastSeen.key === sampleKey ? lastSeen : undefined;
  const lastGps = gpsAt ?? seen?.at ?? list.at(-1)?.observedAt;
  // A bus that passed the stop, was cancelled or skips it is not coming, so it never shows as alive.
  const over = !!lockedPassed || evidence?.kind === 'cancelled' || evidence?.kind === 'passed' || evidence?.kind === 'boarding-skipped' || evidence?.kind === 'destination-skipped';
  const alive = gpsAt !== undefined && !over;
  // Older samples alone are not enough: once the newest GPS has no road distance to the stop (past it, or off the route), there is no arrival to estimate.
  const estimate = alive && sampleAt !== undefined ? roadEstimate(list, now) : undefined;
  const clock = (at: number) => formatTime12(at, ds.meta.timezone, lang);
  const boarding = evidence?.boarding;
  // D96: a bus leaving Port Authority shows the terminal board's gate, and its countdown until the bus's own GPS and estimate start.
  const atPabt = byId(ds).stops.get(dep.pattern.stopIds[dep.stopIndex]!)?.terminal === 'PABT';
  const { board } = usePabtBoard(atPabt && !over && !ds.meta.demo ? api : undefined);
  const boardAt = board ? boardSavedAt(board.receivedWall, board.ageSeconds, board.receivedOffset, serverOffset()) : 0;
  const boardAge = now - boardAt;
  const boardRow = board && !over && boardAge <= BOARD_STALE_MS && boardAge > -BOARD_STALE_MS ? boardRowFor(board.rows, dep.pattern.headsign, dep.departs) : undefined;
  const gate = parseLaneGate(boardRow?.gate);
  const checked = gate && checkPrintedGate(ds, dep, { status: 'posted', ...gate, observedAt: boardAt, source: 'njt-departurevision' });
  const disagree = checked?.status === 'posted' && checked.printed ? t.gateDisagreeRow(checked.printed.gate) : undefined;
  const leaves = boardRow && !(alive && boarding) ? boardLeaves(boardRow, boardAt) : undefined;

  let big: string, sub: string | undefined, gpsLine: string | undefined;
  // An overnight bus on another day names its weekday; Dale's own worked-out time keeps its "~".
  const day = localYmd(dep.departs, ds.meta.timezone) !== localYmd(now, ds.meta.timezone)
    ? `${new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', { weekday: 'short', timeZone: ds.meta.timezone }).format(dep.departs)} ` : '';
  const scheduled = s.scheduledAt(`${day}${dep.estimated ? '~' : ''}${clock(dep.departs)}`);
  if (leaves) {
    // Whole minutes, as the terminal's own screens count.
    big = leaves.boarding ? t.pabtBoard.boarding : s.leavesIn(Math.max(0, Math.round((leaves.at - now) / 60_000)));
    const late = Math.round((leaves.at - dep.departs) / 60_000);
    sub = late >= 2 ? s.lateLeaving(late) : undefined;
  }
  else if (!live) { big = scheduled; sub = s.noGpsYet; }
  else if (live.state === 'checking') { big = scheduled; sub = s.checking; }
  else if (live.state === 'unreachable') { big = scheduled; }
  else if (live.state === 'unavailable') { big = scheduled; sub = s.unavailable; }
  else if (evidence?.kind === 'cancelled') { big = scheduled; sub = s.cancelled; }
  else if (evidence?.kind === 'boarding-skipped') { big = scheduled; sub = s.skipped; }
  else if (evidence?.kind === 'destination-skipped') { big = scheduled; sub = s.destinationSkipped; }
  else if (lockedPassed === 'gps') { big = scheduled; sub = s.passedGps; }
  else if (lockedPassed) { big = scheduled; sub = s.passed; }
  // Only its predicted time has gone by: NJ Transit has not said the bus passed (Jan 1, 2027).
  else if (evidence?.kind === 'passed') { big = scheduled; sub = s.timePassed; }
  else {
    // Whole minutes left, counted down as the home screen does: at 1:31 to go this read "2 min away" beside its "In 1 minute".
    big = boarding ? s.away(Math.max(0, Math.floor((boarding.at - now) / 60_000))) : scheduled;
    sub = boarding ? s.late(minutesLate(boarding.at, dep.departs)) : alive ? s.coming : undefined;
  }
  if (live && live.state === 'available' && !over) {
    gpsLine = alive ? (evidence?.gpsVia ? s.gpsReceived : s.gpsLive)(Math.max(0, Math.round((now - gpsAt) / 1000)))
      : lastGps !== undefined ? s.noGpsFor(Math.floor(Math.max(0, now - lastGps) / 60_000)) : s.noGpsYet;
  }
  const showsPrediction = !leaves && !!boarding && big !== scheduled;
  const announcement = [
    leaves ? big : showsPrediction ? t.busCheckPredictedAt(clock(boarding.at)) : scheduled,
    sub,
    gate ? t.gatePosted(gate.gate, gate.door) : undefined, disagree,
    live?.state === 'available' && !over ? alive ? s.heartLive : s.heartQuiet : undefined,
  ].filter(Boolean).map(part => part!.replace(/\.$/, '')).join('. ');
  const predictedLine = showsPrediction ? s.predicted(Math.max(0, Math.round((now - boarding.observedAt) / 1000))) : undefined;
  const boardLine = leaves ? t.pabtBoard.source(t.gateReceiptAge(Math.max(0, boardAge))) : undefined;
  const estimatedNote = !showsPrediction && !leaves && dep.estimated ? t.estimatedNote : undefined;
  const miles = alive && distance && !distance.stale ? (distance.meters / 1609.344).toFixed(1) : undefined;

  // Map: the pattern's stops, the rider's stop marked, and the bus only while its GPS is live.
  const mapStops: MapStop[] = useMemo(() => dep.pattern.stopIds.flatMap((id, i) => {
    const stop = byId(ds).stops.get(id);
    return stop?.lat !== undefined && stop.lon !== undefined ? [{ id, city: stop.city, lat: stop.lat, lon: stop.lon, name: stop.name, state: i === dep.stopIndex ? 'next' as const : i < dep.stopIndex ? 'passed' as const : 'ahead' as const }] : [];
  }), [ds, dep.pattern, dep.stopIndex]);
  // GPS gone quiet: the last reported spot (gray on the map) and the speeds as they were then, never called "now".
  const quiet = !!live && live.state === 'available' && !over && !alive;
  const lastSpot = quiet && seen?.lat !== undefined && seen.lon !== undefined && seen.spotAt !== undefined ? { lat: seen.lat, lon: seen.lon, at: seen.spotAt } : undefined;
  const lastPlace = lastSpot ? nearestStop(mapStops, lastSpot) : undefined;
  const lastLine = lastSpot ? (lastPlace ? s.lastSeenNear(stopNameCase(lastPlace.name), clock(lastSpot.at)) : s.lastSeenAt(clock(lastSpot.at))) : undefined;
  const lastSpeeds = quiet && lastSpot ? lastKnownSpeeds(list, lastSpot.at) : undefined;
  // Speeds come from the last fix that had a road distance; when that is older than the spot shown, name its own time.
  const speedAt = list.at(-1)?.observedAt;
  const speedOlder = lastSpot && speedAt !== undefined && speedAt !== lastSpot.at && lastSpeeds?.nowMph !== undefined;
  const lastNowLabel = lastSpeeds?.nowMph === 0 ? (speedOlder ? s.stoppedAt(clock(speedAt)) : s.lastStopped) : speedOlder ? s.speedAt(clock(speedAt)) : s.lastSpeed;
  const bus = alive && !otherBus && item?.gps ? { lat: item.gps.lat, lon: item.gps.lon }
    : lastSpot ? { lat: lastSpot.lat, lon: lastSpot.lon, stale: `${dep.tripInstanceId}@${lastSpot.at}` } : undefined;

  return (
    <section className="bus-check" aria-labelledby="bus-check-heading">
      <h2 id="bus-check-heading" className="sr-only">{s.heading}</h2>
      <div className="bus-check-top">
        {routeBadge}
        <div><p className="bus-check-place">{s.toward(place)}</p><p className="bus-check-stop">{s.yourStop(stopName)}</p></div>
      </div>
      <div className="bus-check-hero" data-alive={alive}>
        <div className="bus-check-heart" role="img" aria-label={alive ? s.heartLive : s.heartQuiet}><Heart /></div>
        <div>
          <p className="sr-only" role="status" aria-atomic="true">{announcement}</p>
          <p className="bus-check-big">{big}</p>
          {gate && <p className="bus-check-gate">{t.gatePosted(gate.gate, gate.door).replace(/ (?=\S+$)/, '\u00a0')}</p>}
          {disagree && <p className="bus-check-sub gate-disagree">{disagree}</p>}
          {sub && <p className="bus-check-sub">{sub}</p>}
          {leaves && <p className="bus-check-sub">{scheduled}</p>}
          {miles && <p className="bus-check-miles">{s.byRoad(miles)}</p>}
          {alive && !otherBus && evidence?.load === 'full' && <p className="bus-check-full"><FullTag at={gpsAt} now={now} t={t} /></p>}
          {gpsLine && <p className="bus-check-gps">{gpsLine}</p>}
          {lastLine && <p className="bus-check-gps bus-check-last">{lastLine}</p>}
          {boardLine && <p className="bus-check-note">{boardLine}</p>}
          {predictedLine && <p className="bus-check-note">{predictedLine}</p>}
          {estimate && <p className="bus-check-note">{s.estimate(Math.max(0, Math.round((estimate.at - now) / 60_000)), clock(estimate.at).replaceAll(' ', '\u00a0'), estimate.minutes)}</p>}
          {estimatedNote && <p className="bus-check-note">{estimatedNote}</p>}
        </div>
      </div>
      {alive && <>
        <LiveSpeeds v={speeds} s={s} />
        <p className="bus-check-note">{s.speedHelp}</p>
      </>}
      {(lastSpot || lastSpeeds) && <>
        {lastSpeeds && <Speeds v={lastSpeeds} s={s} empty={s.notMeasured} stale nowLabel={lastNowLabel} avgLabel={s.lastAvg(lastSpeeds.averageMinutes && lastSpeeds.averageMinutes < 5 ? lastSpeeds.averageMinutes : 5)} />}
        <p className="bus-check-note">{s.lastHelp}</p>
      </>}
      {lock && (lock.another ? <div className="bus-check-other" role="group" aria-labelledby="bus-check-other-note"><p id="bus-check-other-note" className="small bus-check-note">{t.busLock.anotherLock}</p>
          {/* Jeff, Dec 4: unlock from the bus he is looking at. Two taps (unlock, then lock), so the lock never switches silently. */}
          {lock.onUnlockOther && <button type="button" className="wide" onClick={lock.onUnlockOther}><ButtonLabel translate={other => other.busLock.unlockOther}>{t.busLock.unlockOther}</ButtonLabel></button>}</div>
        : <button className="primary wide bus-check-lock" onClick={lock.onLock}><ButtonLabel translate={other => other.lockBus}>{t.lockBus}</ButtonLabel></button>)}
      {/* Jeff, Dec 19, 2026: the map is always up, with no Show the map button. */}
      {!locked && mapStops.length >= 2 && <div className="bus-check-map">
            <StreetMap fleet={{ ds, ownTrip: dep.tripInstanceId }} ride={{ dep, now, ...(alive && !otherBus && item?.gps ? { reports: [item.gps] } : {}) }} every simple text={t.maps} key={dep.tripInstanceId} stops={mapStops} bus={bus} dark={!!mapIsDark()} label={t.live.mapLabel} loadingText={t.progress.mapLoading} failedText={s.mapFailed} />
            <p className="bus-check-note bus-check-mapkey">{bus && <span className="bus-check-keyitem"><BusPictureKey className="bus-check-key" quiet={!!lastSpot && !alive} /> {alive ? s.mapYourBus : s.mapLastSeen}</span>}<span className="bus-check-keyitem"><SmallBus className="bus-check-key" /> {s.mapOtherBuses}</span><span className="bus-check-keyitem"><span className="bus-check-key stop" aria-hidden="true" /> {s.mapYourStop}</span><span className="bus-check-keyitem"><span className="bus-check-key stop other" aria-hidden="true" /> {s.mapOtherStops}</span></p>
      </div>}
      {!locked && <History ds={ds} dep={dep} toStopId={toStopId} place={place} api={api} s={s} lang={lang} />}
    </section>
  );
}

type View = { state: 'loading' } | { state: 'none' } | ConfidenceResult | { state: 'demo'; answer: Ready };

/** Whose trips these are when they are not this bus's own: the other buses of its hour, or that hour on the same holiday in past years. */
export function hourNote(answer: Extract<Ready, { scope: 'hour' }>, lang: Lang): string {
  const s = busCheckStrings[lang], range = howSureHourRange(answer.hour, lang), day = answer.pastSeasons && answer.compared && comparedName(answer.compared, lang);
  return day ? s.historyPastNote(day, range) : s.historyHourNote(howSureStrings[lang].buses[answer.query.dayType], range);
}

function History({ ds, dep: boarding, toStopId, place, api, s, lang }: { ds: Dataset; dep: Departure; toStopId: string; place: string; api: string | undefined; s: BusCheckStrings; lang: Lang }) {
  const dep = useMemo(() => historyDeparture(ds, boarding, toStopId), [ds, boarding, toStopId]);
  const key = useMemo(() => confidenceKeyFor(ds, dep), [ds, dep]);
  const keyText = key && JSON.stringify(key);
  const [view, setView] = useState<View>({ state: 'loading' });
  useEffect(() => {
    if (!key) { setView({ state: 'none' }); return; }
    if (ds.meta.demo) { setView({ state: 'demo', answer: demoAnswer(key, dep.serviceDate, dep.departs) }); return; }
    if (!api) { setView({ state: 'off' }); return; }
    let on = true;
    setView({ state: 'loading' });
    void loadArrivalConfidence(api, key, dep.serviceDate, undefined, true).then(r => { if (on) setView(r); });
    return () => { on = false; };
    // keyText stands for key.
  }, [keyText, ds.meta.demo, api, dep.serviceDate, dep.departs]);
  const answer = view.state === 'demo' || view.state === 'answer' ? view.answer : undefined;
  const past = answer?.state === 'insufficient' ? tooFewPast(answer, lang) : undefined;
  let body;
  if (view.state === 'loading') body = <p className="bus-check-note">{s.historyLoading}</p>;
  else if (view.state === 'none') body = <p className="bus-check-note">{s.historyNone}</p>;
  else if (view.state === 'off' || view.state === 'unavailable') body = <p className="bus-check-note">{s.historyOff}</p>;
  else if (past) body = <><p className="bus-check-hist-lead">{past.title}</p><p className="bus-check-note">{past.help}</p></>;
  else if (answer?.state === 'insufficient') body = <><p className="bus-check-hist-lead">{s.notEnough}</p><p className="bus-check-note">{s.notEnoughHelp(answer.samples, answer.minimumSamples)}</p></>;
  else if (answer?.state === 'ready') {
    const bands = lateBands(answer);
    body = <>
      {answer.scope === 'hour' && <p className="bus-check-note">{hourNote(answer, lang)}</p>}
      <p className="bus-check-note">{s.usual[usualBand(bands)]}</p>
      <div className="bus-check-bar" aria-hidden="true">{LATE_BANDS.map(b => bands[b] > 0 && <span key={b} className={`band-${b}`} style={{ flexGrow: bands[b] }} />)}</div>
      <ul className="bus-check-legend">{LATE_BANDS.map(b => <li key={b}><span className={`band-${b}`} aria-hidden="true" />{s.band[b]} · {bands[b]}</li>)}</ul>
    </>;
  }
  return <div className="bus-check-hist">
    <h3>{answer?.state === 'ready' ? answer.scope === 'hour' ? s.historyHourTitle(answer.samples) : s.historyTitle(answer.samples) : s.historyHeading}{view.state === 'demo' && <span className="bus-check-sample"> · {s.historySample}</span>}</h3>
    {dep !== boarding && view.state !== 'none' && <p className="bus-check-note">{s.historyAt(place)}</p>}
    {body}
  </div>;
}
