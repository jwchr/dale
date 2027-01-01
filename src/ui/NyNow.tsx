import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { liveNow } from '../data/appClock';
import { loadNyLiveStops, loadNyRoadTimes, nyLiveEvidence, nyNowRuns, readNyHome, saveNyHome, type LiveStops, type RoadResult } from '../data/nyNow';
import { corridorLine } from '../domain/corridor';
import { arrivesInTime, placingArrival, type LiveTrainTimes } from '../domain/liveTrainTimes';
import { fastestNyNow, nyNowCandidates, nyNowDepartureKey, nyNowDepartures, nyNowFirstStops, nyNowOptions, nyNowWallTime, nyNowWindow, withinRoadMiles,
  type Coordinates, type NyNowMode, type NyNowOption } from '../domain/nyNow';
import { railLineByCode } from '../domain/railLines';
import { routeHeadsign, routeNumber } from '../domain/routeDisplay';
import { formatTime12 } from '../domain/time';
import { parseTowns, townAt } from '../domain/townEntry';
import { amongRows, trainKey, type TrainToNy } from '../domain/trainsHome';
import type { Dataset } from '../domain/types';
import { BusCheck } from './BusCheck';
import { displayStopName, type Lang, type Strings } from './i18n';
import { LiveIndicator } from './LiveIndicator';
import { PathToNyLine } from './PathTrip';
import { LineName, TrainChange, TrainDepartureNote, TrainOffLine, trainReadingAge, useTrainsToNy } from './TrainsHome';
import { trainsHomeStrings } from './trainsHomeStrings';
import './nyNow.css';

type Props = { ds: Dataset; t: Strings; lang: Lang; now: number; api?: string; store?: Pick<Storage, 'getItem' | 'setItem'>;
  badge: (routeId: string) => ReactNode;
  // Opens the older list of buses from the rider's saved stops; used when there is no location and no Home.
  onOtherBuses?: () => void };
type Fix = { state: 'asking' | 'denied' | 'slow' } | { state: 'found'; point: Coordinates };
const modes: NyNowMode[] = ['now', 'leave', 'arrive'];
const stripeColors = ['#4c8dff', '#2ecc71', '#b07cff', '#ff9f1c', '#1fc7c7', '#ff5c8a'];
const nearbyNone = { stops: [], lines: [] };
let townsPromise: Promise<ReturnType<typeof parseTowns>> | undefined;

function loadTowns() {
  return townsPromise ??= fetch(`${import.meta.env.BASE_URL}data/towns.json`)
    .then(response => {
      if (!response.ok) throw new Error('Towns unavailable');
      return response.json();
    })
    .then(parseTowns)
    .catch(error => { townsPromise = undefined; throw error; });
}

const nyClock = (at: number, tz: string, lang: Lang) => formatTime12(at, tz, lang)
  .replace(/\s*(a\.?\s*m\.?|p\.?\s*m\.?)$/i, (_, period: string) => ' ' + period.replace(/[.\s]/g, '').toLowerCase());

/** Minutes between two times as the clocks show them, so a total always matches the times above it. */
const shownMinutes = (from: number, to: number) => Math.floor(to / 60_000) - Math.floor(from / 60_000);

function ClockTiles({ at, text }: { at: number; text: string }) {
  const [clock, period] = text.split(' ');
  return <time className="flap-text ny-clock" dateTime={new Date(at).toISOString()}>
    <span className="sr-only">{text}</span>
    <span aria-hidden="true">{[...clock!, period!].map((part, i) => <span className="flap-char" key={i}>{part}</span>)}</span>
  </time>;
}

const GWB_SIGN = /^(gw|george washington) bridge bus (station|terminal)\b\s*[·:-]?\s*/i;

export function NyNowCard({ option, fastest, home, town, stop, color, open, onToggle, isTomorrow, ...props }: Omit<Props, 'store'> & {
  option: NyNowOption; fastest: boolean; home: boolean; town?: string; stop: string; color: string;
  open: boolean; onToggle: () => void; isTomorrow: (at: number) => boolean;
}) {
  const { ds, lang, t, now, api, badge } = props;
  const { dep, evidence, road, leaveBy, boarding, arrival, predictionAt, liveBoarding, liveArrival } = option;
  const s = t.nyNow;
  const terminalStop = ds.stops.find(stop => stop.id === option.terminalStopId);
  const gwb = terminalStop?.terminal === 'GWB';
  const number = routeNumber(dep.route.shortName);
  const words = s.routeWords(routeHeadsign(dep.pattern.headsign, dep.route.shortName, s.turnpike)
    .replace(/^\d+[a-z]*\s*/i, '').replace(/^new york\s*/i, '').replace(/^\s*[·:-]\s*/, '')
    // GWB trips: the sign already names the station, so NJ Transit's English "GW BRIDGE BUS STATION" is not repeated.
    .replace(GWB_SIGN, match => gwb ? '' : match));
  const clock = (at: number) => nyClock(at, ds.meta.timezone, lang);
  const age = (at: number) => Math.max(0, Math.floor((now - at) / 1000));
  const gpsAt = evidence?.gpsObservedAt;
  // GPS without predictions still uses timetable times, so each time says so.
  const mixed = liveBoarding !== liveArrival || (gpsAt !== undefined && predictionAt === undefined);
  const feedIssue = evidence?.kind === 'stale' || evidence?.kind === 'unavailable' ? t.live.rows.reasons[evidence.kind] : undefined;
  const shownStop = town ? `${stop}, ${town}` : stop;
  const dayTag = (at: number) => isTomorrow(at) && <small className="ny-day">{s.tomorrow}</small>;

  return <li data-trip-instance={dep.tripInstanceId}>
    <article className="ny-card" data-fastest={fastest} style={{ '--ny-stripe': color } as CSSProperties}>
      {fastest && <span className="ny-fastest">{s.fastest}</span>}
      <div className="ny-sign-row">
        <div className="led-bar ny-sign">
          <span className="led-key">{number}</span>
          <span className="led-line ny-destination">{gwb ? t.commuteGwbShort : s.destination}{words && <small>{words}</small>}</span>
        </div>
        {gpsAt !== undefined
          && <button type="button" className="ny-gps" aria-expanded={open} onClick={onToggle}><LiveIndicator live />
            <span>{s.liveGps}<small>{s.seconds(age(gpsAt))}</small></span></button>}
      </div>
      {predictionAt !== undefined
        ? <p className="ny-source">{t.live.rows.sourceAge(age(predictionAt))}</p>
        : feedIssue && <p className="ny-feed-status">{feedIssue}</p>}
      {gpsAt !== undefined && evidence?.gpsVia && <p className="ny-source">{s.gpsReceived}</p>}
      {road && leaveBy !== undefined && <div className="ny-step">
        <ClockTiles at={leaveBy} text={clock(leaveBy)} />
        <span>{home ? s.leaveHome : Math.abs(leaveBy - now) <= 60_000 ? s.leaveNow : s.leaveHere}{dayTag(leaveBy)}<span className="ny-drive">
          <span>{s.miles(road.driveMiles.toFixed(1))}</span>{' · '}<span>🚗{s.minutes(road.driveMin)}</span>
          {road.walkMin !== null && <>{' · '}<span>🚶{s.minutes(road.walkMin)}</span></>}
        </span></span>
      </div>}
      <div className="ny-step"><ClockTiles at={boarding} text={clock(boarding)} /><span>{s.bus(shownStop)}{dayTag(boarding)}
        {!liveBoarding && dep.estimated ? <small className="ny-clock-source">{t.estimatedWord}</small>
          : mixed && !liveBoarding && <small className="ny-clock-source">{s.scheduledTime}</small>}</span></div>
      {arrival === undefined ? <p className="ny-unknown">{s.arrivalUnknown}</p>
        : <div className="ny-step"><ClockTiles at={arrival} text={clock(arrival)} /><span>{s.arrives(gwb ? t.commuteGwb : t.commutePabt)}{dayTag(arrival)}
          {option.arrivalEstimated ? <small className="ny-clock-source">{t.estimatedWord}</small>
            : mixed && !liveArrival && <small className="ny-clock-source">{s.scheduledTime}</small>}</span></div>}
      {road === undefined && <p className="ny-unknown">{s.travelUnknown}</p>}
      {arrival !== undefined && <p className="ny-total">{leaveBy === undefined ? s.byBus(s.minutes(shownMinutes(boarding, arrival)))
        : s.total(s.minutes(shownMinutes(leaveBy, arrival)), s.minutes(shownMinutes(boarding, arrival)))}</p>}
    </article>
    {open && gpsAt !== undefined && <BusCheck ds={ds} dep={dep} toStopId={option.terminalStopId} lang={lang} t={t} now={now} api={api}
      routeBadge={badge(dep.route.id)} place={displayStopName(terminalStop, t)} stopName={stop} />}
  </li>;
}

/** A train to New York Penn, in the same steps as a bus: leave, board, arrive. */
function NyTrainCard({ train, times, fastest, home, t, lang, tz, now, isTomorrow }: {
  train: TrainToNy; times: LiveTrainTimes; fastest: boolean; home: boolean; t: Strings; lang: Lang; tz: string; now: number; isTomorrow: (at: number) => boolean;
}) {
  const s = t.nyNow, r = trainsHomeStrings[lang], first = train.legs[0], line = railLineByCode(first.line);
  const { drive } = train, { departs, arrives } = times, leaveBy = train.leaveBy - times.earlyMs;
  const clock = (at: number) => nyClock(at, tz, lang);
  const step = (at: number, words: ReactNode, below?: ReactNode, note?: ReactNode) => <div className="ny-step"><ClockTiles at={at} text={clock(at)} />
    <span>{words}{isTomorrow(at) && <small className="ny-day">{s.tomorrow}</small>}{note}{below}</span></div>;
  return <li>
    <article className="ny-card" data-fastest={fastest} style={{ '--ny-stripe': line?.color } as CSSProperties}>
      {fastest && <span className="ny-fastest">{s.fastest}</span>}
      <div className="ny-sign-row">
        <div className="led-bar ny-sign">
          <span className="led-key">{r.train}</span>
          <span className="led-line ny-destination">{s.destination}</span>
        </div>
      </div>
      {step(leaveBy, home ? s.leaveHome : Math.abs(leaveBy - now) <= 60_000 ? s.leaveNow : s.leaveHere, <span className="ny-drive">
        <span>{s.miles((drive.metres / 1609.344).toFixed(1))}</span>{' · '}<span>🚗{s.minutes(Math.ceil(drive.seconds / 60))}</span>
      </span>)}
      {step(times.boards, r.boards(train.station.name), <><span className="ny-train-line"><LineName code={first.line} /></span>
        <TrainChange train={train} times={times} lang={lang} clock={clock} /></>,
        <TrainDepartureNote train={train} times={times} lang={lang} clock={at => `${clock(at)}${isTomorrow(at) ? ` ${s.tomorrow}` : ''}`} />)}
      {arrives === undefined ? <p className="ny-unknown">{s.arrivalUnknown}</p> : <>
        {step(arrives, r.arrivesPenn)}
        <p className="ny-total">{r.total(s.minutes(shownMinutes(leaveBy, arrives)), s.minutes(shownMinutes(departs, arrives)))}</p></>}
    </article>
  </li>;
}

export function NyNow(props: Props) {
  const { ds, t, lang, now, api, store } = props;
  const s = t.nyNow, tz = ds.meta.timezone;
  const [from, setFrom] = useState<'here' | 'home'>('here');
  const [home, setHome] = useState(() => readNyHome(store));
  const [fix, setFix] = useState<Fix>({ state: 'asking' });
  const [gpsRequest, requestFix] = useState(0);
  const [mode, setMode] = useState<NyNowMode>('now');
  const [hhmm, setHhmm] = useState(() => new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(now + 3600_000));
  // The chosen time is resolved to a date when it is picked, so the clock passing it never moves it to tomorrow.
  const [anchor, setAnchor] = useState(now);
  const [homeKept, setHomeKept] = useState(true);
  const [hiddenLines, setHiddenLines] = useState<ReadonlySet<string>>(() => new Set());
  const [openTrip, setOpenTrip] = useState<string>();
  const [towns, setTowns] = useState<ReturnType<typeof parseTowns>>([]);
  const nowRef = useRef(now);
  useLayoutEffect(() => { nowRef.current = now; }, [now]);

  const getFix = from === 'here' || !home;
  useEffect(() => {
    if (!getFix) return;
    let current = true;
    setFix({ state: 'asking' });
    // Only a refusal is about permission; no answer in time (code 3) or no position (code 2) is worth another try.
    const denied = (error?: Pick<GeolocationPositionError, 'code'>) => { if (current) setFix({ state: error && error.code !== 1 ? 'slow' : 'denied' }); };
    if (navigator.geolocation) navigator.geolocation.getCurrentPosition(({ coords }) => {
      if (current) setFix({ state: 'found', point: { lat: coords.latitude, lon: coords.longitude } });
    }, denied, { enableHighAccuracy: true, timeout: 10_000, maximumAge: 0 });
    else denied();
    return () => { current = false; };
  }, [getFix, gpsRequest]);

  useEffect(() => {
    if (ds.stops.every(stop => stop.city || stop.lat === undefined || stop.lon === undefined)) return;
    let mounted = true;
    void loadTowns()
      .then(towns => { if (mounted) setTowns(towns); })
      .catch(() => undefined);
    return () => { mounted = false; };
  }, [ds]);

  const point = fix.state === 'found' ? fix.point : undefined;
  const origin = from === 'home' ? home : point;
  const nearby = useMemo(() => origin ? nyNowCandidates(ds, origin) : nearbyNone, [ds, origin]);
  const roadSearch = useMemo(() => ({ origin, from, nearby, api }), [origin, from, nearby, api]);
  const [roadResult, setRoadResult] = useState<{ search: typeof roadSearch; road: RoadResult }>();
  const [roadRuns] = useState(nyNowRuns);
  useEffect(() => {
    if (!roadSearch.origin) return;
    const { origin, from, nearby, api } = roadSearch;
    const show = (road: RoadResult) => setRoadResult({ search: roadSearch, road });
    void roadRuns.run(signal => loadNyRoadTimes({ api, origin, stops: nearby.stops, home: from === 'home', store, signal, now: nowRef.current }, show), show);
    return () => roadRuns.cancel();
  }, [roadSearch, roadRuns, store]);

  const road = roadResult?.search === roadSearch ? roadResult.road : undefined;
  const roads = useMemo(() => road && road.state !== 'unavailable' ? withinRoadMiles(road.answer?.stops ?? []) : undefined, [road]);
  const stopIds = useMemo(() => roads ? [...roads.keys()] : nearby.stops.map(stop => stop.id), [roads, nearby]);
  const lines = useMemo(() => new Set(nearby.lines.filter(line => !hiddenLines.has(line))), [nearby, hiddenLines]);
  const at = mode === 'now' ? undefined : nyNowWallTime(hhmm, anchor, tz);
  const passed = at !== undefined && at < now;
  const window = passed ? undefined : nyNowWindow(mode, now, at);
  const minute = Math.floor(now / 60_000) * 60_000;
  const includeLookback = !!window && window.lookback < window.start;
  // A minute-wide discovery buffer keeps the schedule scan off the per-second source-age updates.
  // The ranking and the actual request window still use the current instant.
  const discovery = useMemo(() => {
    const window = nyNowWindow(mode, minute, at);
    if (!road || !window) return [];
    if (includeLookback) window.lookback = window.start - 2 * 3600_000;
    if (mode === 'now') window.end += 59_999;
    return nyNowDepartures(ds, stopIds, window, lines);
  }, [ds, stopIds, roads, lines, mode, minute, at, road, includeLookback]);
  const candidates = window ? discovery.filter(c => c.dep.departs >= window.lookback && c.dep.departs <= window.end) : [];
  const first = roads ? nyNowFirstStops(candidates, roads) : candidates;
  const latest = useRef<LiveStops>(undefined);
  useLayoutEffect(() => { latest.current = window && { first, all: candidates, window, roads }; });
  // Line toggles, and a stop only the server could reach, fetch again at once but keep the live answers already shown;
  // walking times that come in later change nothing here.
  const roadReady = road && roadSearch;
  const reached = stopIds.join();
  const liveSearch = useMemo(() => ({ ds, api, roadReady, mode, at, hhmm }), [ds, api, roadReady, mode, at, hhmm]);
  const [liveRuns] = useState(nyNowRuns);
  const [liveResult, setLiveResult] = useState<{ search: typeof liveSearch; live: Awaited<ReturnType<typeof loadNyLiveStops>> }>();
  useEffect(() => {
    if (!api || !roadReady || ds.meta.demo || ds.meta.transcribed || ds.meta.realtime?.provider !== 'njt-bus-g2') return;
    const poll = () => {
      const stops = latest.current;
      if (document.visibilityState === 'hidden' || !stops?.first.length) return;
      void liveRuns.run(signal => loadNyLiveStops(ds, stops, api, () => liveNow(nowRef.current), signal),
        live => setLiveResult({ search: liveSearch, live }));
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    const visible = () => {
      clearInterval(timer);
      if (document.visibilityState === 'hidden') { liveRuns.cancel(); return; }
      poll();
      timer = setInterval(poll, 30_000);
    };
    visible();
    document.addEventListener('visibilitychange', visible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
      liveRuns.cancel();
    };
  }, [liveSearch, liveRuns, ds, api, roadReady, reached, lines]);

  const live = liveResult?.search === liveSearch ? liveResult.live : undefined;
  // A stop nobody asked about is left out: its timetable time could show a bus that has already gone.
  const firstStops = new Set(first);
  const shown = live ? candidates.filter(c => firstStops.has(c) || live.asked.has(nyNowDepartureKey(c))) : first;
  const options = road && window ? nyNowOptions(shown, window, roads, c => nyLiveEvidence(live, c, now), live?.failedTrips) : [];
  const rail = useTrainsToNy(ds.meta.demo ? undefined : origin, window, now, !!road);
  const fastestBus = fastestNyNow(options);
  const busTotal = options.find(option => option.dep.tripInstanceId === fastestBus)?.total ?? Infinity;
  // A late train that no longer makes the "Arrive by" time cannot lead the list or be the fastest.
  const by = mode === 'arrive' ? window?.end : undefined;
  const trainTotal = ({ train, times }: (typeof rail.trains)[number]) => (arrivesInTime(times, by) ?? Infinity) - (train.leaveBy - times.earlyMs);
  const quickest = rail.trains.reduce<(typeof rail.trains)[number] | undefined>((best, entry) =>
    trainTotal(entry) < (best ? trainTotal(best) : busTotal) ? entry : best, undefined);
  const fastest = quickest ? undefined : fastestBus;
  // Trains take their place among the buses by the order the rider picked: first there, first to leave, or latest that still makes it.
  const place = (arrival: number | undefined, leave: number) => arrival === undefined ? Infinity : mode === 'leave' ? leave : mode === 'arrive' ? -arrival : arrival;
  const rows = amongRows(options, [...rail.trains, ...rail.off], option => place(option.arrival, option.leaveBy ?? option.boarding),
    entry => 'off' in entry ? place(entry.train.arrives, entry.train.leaveBy) : place(placingArrival(entry.times, entry.rank, by), entry.train.leaveBy - entry.rank.earlyMs));
  const trainAge = trainReadingAge(rail.feedAt, now, lang);
  const toggleLine = (line: string) => setHiddenLines(previous => {
    const next = new Set(previous);
    if (next.has(line)) next.delete(line); else next.add(line);
    return next;
  });
  const homeButton = () => setFrom('home');
  const refresh = () => { setFix({ state: 'asking' }); requestFix(value => value + 1); };
  const chooseHere = () => {
    if (from === 'here') return;
    refresh();
    setFrom('here');
  };
  const saveHome = () => { if (point) { setHomeKept(saveNyHome(store, point)); setHome(point); } };
  const stopsById = useMemo(() => new Map(ds.stops.map(stop => [stop.id, stop])), [ds]);
  const dayFormat = useMemo(() => new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }), [tz]);
  const calendarDate = (at: number) => {
    const parts = dayFormat.formatToParts(at);
    const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value;
    return `${value('year')}-${value('month')}-${value('day')}`;
  };
  // Advance the calendar date in UTC so a local clock change cannot move it a day off.
  const nextDate = new Date(`${calendarDate(now)}T00:00:00Z`);
  nextDate.setUTCDate(nextDate.getUTCDate() + 1);
  const tomorrow = nextDate.toISOString().slice(0, 10);
  const isTomorrow = (at: number) => calendarDate(at) === tomorrow;

  return <section className="ny-now">
    <h1>{s.title}</h1>
    <div className="ny-controls" role="group" aria-label={s.startFrom}>
      <span>{s.startFrom}</span>
      <button type="button" className="ny-segment" aria-pressed={from === 'here'} onClick={chooseHere}>{s.here}</button>
      {(home || (fix.state !== 'denied' && fix.state !== 'slow') || from === 'home') && <button type="button" className="ny-segment" aria-pressed={from === 'home'} onClick={homeButton}>{s.home}</button>}
      {getFix && fix.state !== 'asking' && <button type="button" className="chip" onClick={refresh}>{s.refresh}</button>}
    </div>
    <div className="ny-controls" role="group" aria-label={s.when}>
      <span>{s.when}</span>
      {modes.map(value => <button type="button" key={value} className="ny-segment" aria-pressed={mode === value}
        onClick={() => { setMode(value); setAnchor(now); }}>{s.modes[value]}</button>)}
      {mode !== 'now' && <input type="time" aria-label={s.time} value={hhmm} onChange={event => { setHhmm(event.target.value); setAnchor(now); }} />}
    </div>
    {!!nearby.lines.length && <fieldset className="ny-lines"><legend>{s.lines}</legend>
      {nearby.lines.map(line => <label key={line}><input type="checkbox" checked={lines.has(line)} onChange={() => toggleLine(line)} />{line}</label>)}
    </fieldset>}
    {from === 'home' && !home && <p className="small">{s.noHome}{' '}
      {point && <button type="button" className="chip" onClick={saveHome}>{s.saveHome}</button>}</p>}
    {!homeKept && from === 'home' && <p role="status" className="warn">{s.homeNotSaved}</p>}
    {passed && <p role="status" className="warn">{s.timePassed}</p>}
    {getFix && fix.state === 'asking' && <p role="status">{s.finding}</p>}
    {getFix && fix.state === 'slow' && <p role="status" className="warn">{s.gpsSlow}</p>}
    {getFix && fix.state === 'denied' && <p role="status" className="warn">{home ? s.gpsError : s.gpsErrorNoHome}{' '}
      {home && <button type="button" className="chip" onClick={homeButton}>{s.home}</button>}
      {!home && props.onOtherBuses && <button type="button" className="chip" onClick={props.onOtherBuses}>{t.rescue.otherWays}</button>}</p>}
    {origin && !road && <p role="status">{s.routing}</p>}
    {(road?.state === 'unavailable' || road?.outage) && <p role="status" className="warn">{s.roadUnavailable}</p>}
    {(road?.state === 'partial' || road?.limited) && <p role="status" className="warn">{s.someStops}</p>}
    {road && window && !options.length && <p role="status">{s.none}</p>}
    <ol className="ny-list">
      {rows.map(entry => {
        if ('train' in entry) {
          if ('off' in entry.train) return <li key={trainKey(entry.train.train)}><p className="ny-card ny-off"><TrainOffLine {...entry.train} lang={lang}
            clock={at => `${nyClock(at, tz, lang)}${isTomorrow(at) ? ` ${s.tomorrow}` : ''}`} /></p></li>;
          const { train, times } = entry.train;
          return <NyTrainCard key={trainKey(train)} train={train} times={times} fastest={entry.train === quickest} home={from === 'home'}
            t={t} lang={lang} tz={tz} now={now} isTomorrow={isTomorrow} />;
        }
        const option = entry.row;
        const id = option.dep.tripInstanceId;
        const stop = stopsById.get(option.stopId);
        const town = stop?.city ?? (stop?.lat !== undefined && stop.lon !== undefined ? townAt(stop.lat, stop.lon, towns)?.name : undefined);
        const lineIndex = nearby.lines.indexOf(corridorLine(option.dep.route.shortName) ?? '');
        return <NyNowCard key={id} {...props} option={option} town={town} stop={displayStopName(stop, t)}
          color={stripeColors[Math.max(0, lineIndex) % stripeColors.length]!}
          home={from === 'home'} fastest={id === fastest} open={openTrip === id} isTomorrow={isTomorrow}
          onToggle={() => setOpenTrip(openTrip === id ? undefined : id)} />;
      })}
    </ol>
    {rail.path && <PathToNyLine {...rail.path} lang={lang} now={now} words={s} home={from === 'home'}
      clock={at => `${formatTime12(at, tz, lang)}${isTomorrow(at) ? ` ${s.tomorrow}` : ''}`} />}
    {road && (rail.outside || rail.noDrive) && <p className="small">{rail.outside ? trainsHomeStrings[lang].outside : trainsHomeStrings[lang].noDrive}</p>}
    <footer className="ny-notes small muted">
      {road?.state === 'saved' && road.answer && <p>{s.savedDate(road.answer.askedAt, tz)}</p>}
      {!road?.mapDate && (!!rail.trains.length || rail.path) && rail.mapDate && <p>{trainsHomeStrings[lang].roads(rail.mapDate)}</p>}
      {trainAge && <p>{trainAge}</p>}
      <p>{s.roadIntro}<a href="https://www.openstreetmap.org/copyright">{s.osmCredit}</a>{s.roadCredit(road?.mapDate)}</p>
      <p><a href="https://www.openstreetmap.org/fixthemap">{s.mapError}</a></p>
    </footer>
  </section>;
}
