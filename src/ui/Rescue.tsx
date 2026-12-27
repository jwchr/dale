import { routeNumber, routeLabel, routeList, routeHeadsign } from '../domain/routeDisplay';
// "Get me the fuck home" (issue #32): every scheduled way home in Dale's data, ranked by arrival,
// with what was searched and what was not. Schedule only: it never claims a bus is running or that
// no other way exists. Routes from the wider official schedule load only when this screen opens.
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { loadWalks } from '../data/rescueSchedule';
import { roadDrives } from '../data/trainsHome';
import { trainKey } from '../domain/trainsHome';
import { byId } from '../domain/datasetIndex';
import { hasCoordinates } from '../domain/direction';
import { closePick, homePickSearch, homePickSearchTime, keptClose, sameBus } from '../domain/homePicks';
import type { RescueNearHome, RescueOption, RescueTransfer } from '../domain/rescue';
import { placingArrival } from '../domain/liveTrainTimes';
import type { Drive } from '../domain/roads';
import { formatTime12, localHour, localYmd } from '../domain/time';
import type { Dataset } from '../domain/types';
import type { WalkTable } from '../domain/walks';
import { BackupPlans } from './BackupPlans';
import { displayStopName, type Lang, type Strings } from './i18n';
import { rescueStrings } from './rescueStrings';
import { trainHomeAt, TrainOffLine, trainReadingAge, TrainRow, useTrainsHome } from './TrainsHome';
import { PathHomeLine } from './PathTrip';
import { trainsHomeStrings } from './trainsHomeStrings';
import { useRescueSchedule } from './useRescueSchedule';

interface Props {
  ds: Dataset;
  t: Strings;
  lang: Lang;
  now: number;
  fromStopId: string;
  homeStopId: string;
  usualRouteId?: string;
  /** 'home' when heading out of New York; 'other' for trips into Port Authority. */
  label: 'home' | 'other';
  /** The gate line for a departure boarding at Port Authority, with its source; undefined elsewhere. */
  gateText: (o: RescueOption) => string | undefined;
  onOpen: (o: RescueOption) => void;
  /** Opens the Penn Station guide. Set only while a bus is locked: then this is also where the car and Penn Station choices are. */
  onPenn?: () => void;
  badge: (routeId: string) => ReactNode;
}

function HomePickCard({ title, route, children, open }: { title: string; route?: ReactNode; children: ReactNode; open?: () => void }) {
  const id = useId();
  return <article className="dep home-pick">
    <header id={id}><h2>{title}</h2>{route}</header>
    <div id={`${id}-times`} className="home-pick-times">{children}</div>
    {open && <button type="button" aria-labelledby={id} aria-describedby={`${id}-times`} onClick={open} />}
  </article>;
}

export function Rescue({ ds, t, lang, now, fromStopId, homeStopId, usualRouteId, label, gateText, onOpen, onPenn, badge }: Props) {
  const r = t.rescue, w = rescueStrings[lang];
  const loaded = useRescueSchedule(ds);
  const [walkTable, setWalkTable] = useState<WalkTable>();
  const needsWalks = !ds.meta.demo && !ds.meta.transcribed && hasCoordinates(byId(ds).stops.get(homeStopId));
  useEffect(() => {
    if (!needsWalks) return;
    let active = true;
    void loadWalks().then(table => { if (active) setWalkTable(table); });
    return () => { active = false; };
  }, [needsWalks]);
  // Trains leave from Penn, a measured walk from the Port Authority; from any other start they are not offered.
  const homeStop = byId(ds).stops.get(homeStopId);
  const rail = useTrainsHome(label === 'home' && !ds.meta.demo && byId(ds).stops.get(fromStopId)?.terminal === 'PABT' && hasCoordinates(homeStop)
    ? homeStop : undefined, now);
  // Any schedule version: each stop is checked against where it stood when measured (walkCovers).
  const walks = needsWalks ? walkTable : undefined;
  // Searched once a minute, not on every screen update: the one-change search walks many stops (#225).
  // The load state is a new object on most renders, so the search is keyed on what it holds.
  const searchTime = homePickSearchTime(now);
  const widerKey = loaded.state === 'ready' ? loaded.schedule : loaded.state === 'missing' ? loaded.reason : 'loading';
  const headingHome = label === 'home';
  const search = useMemo(() => homePickSearch(ds, fromStopId, homeStopId, searchTime, usualRouteId, loaded, walks, headingHome),
    [ds, fromStopId, homeStopId, searchTime, usualRouteId, widerKey, walks, headingHome]);
  const waitForWider = headingHome && loaded.state === 'loading';
  // Reuse an answer when the search updates but the ordered set of stop-to-home drives stays the same.
  const driveKey = useMemo(() => !waitForWider && search.searches.length ? JSON.stringify(search.searches) : undefined, [waitForWider, search]);
  const [roads, setRoads] = useState<{ key: string; drives?: (readonly (Drive | undefined)[])[]; mapDate?: string }>();
  useEffect(() => {
    if (!driveKey) return;
    let stop: (() => void) | undefined;
    const timer = setTimeout(() => { stop?.(); setRoads({ key: driveKey }); }, 15_000);
    stop = roadDrives(search.searches, (drives, mapDate) => { clearTimeout(timer); setRoads({ key: driveKey, drives, mapDate }); });
    return () => { clearTimeout(timer); stop?.(); };
  }, [driveKey]);
  // The list and the doorstep pick are always from the newest search. Only the close pick waits for the road map; on a new
  // minute the last one stays until the drives are in, as long as its bus can still be caught.
  const drives = !driveKey ? undefined : roads?.key === driveKey ? roads.drives : 'pending';
  const pending = waitForWider || drives === 'pending';
  const answer = useMemo(() => pending ? undefined : { close: closePick(search, drives), ds, fromStopId, homeStopId },
    [pending, search, drives, ds, fromStopId, homeStopId]);
  const [previous, setPrevious] = useState<typeof answer>();
  useEffect(() => { if (answer) setPrevious(answer); }, [answer]);
  const last = previous?.ds === ds && previous.fromStopId === fromStopId && previous.homeStopId === homeStopId ? previous : undefined;
  const { result, doorstep } = search;
  const close = answer ? answer.close : keptClose(search, last?.close);
  const checkingDrive = !answer && !close && (!last || !!last.close) && search.searches.length > 0;
  const widerSchedule = loaded.state === 'ready' ? loaded.schedule : undefined;
  const stops = useMemo(() => new Map([...ds.stops, ...(widerSchedule?.stops ?? [])].map(s => [s.id, s])), [ds, widerSchedule]);
  const name = (id: string) => displayStopName(stops.get(id), t, id);
  const clock = (at: number) => formatTime12(at, ds.meta.timezone, lang);
  const soon = result.options.filter((o) => !o.lastOnLine || o.dep.departs <= result.searchedUntil);
  const today = localYmd(now, ds.meta.timezone);
  // A row on another calendar day says which day, so 1:10 AM tomorrow never reads as 1:10 AM today.
  const day = (at: number) => localYmd(at, ds.meta.timezone) === today ? ''
    : `${new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', { weekday: 'short', timeZone: ds.meta.timezone }).format(new Date(at))} `;
  const missing = loaded.state === 'missing' ? w.missing[loaded.reason] : undefined;
  const onFoot = trainsHomeStrings[lang];

  const pickTime = (at: number, estimated: boolean) => <>
    {day(at)}{estimated && <span aria-hidden="true">~</span>}{clock(at)}
    {estimated && <span className="sr-only">, {t.estimatedWord}</span>}
  </>;
  const across = (o: RescueOption) => <>
    {o.acrossFromBoard && <span className="dep-sub">{r.acrossBoard(name(o.boardStopId))}</span>}
    {o.acrossFromHome && <span className="dep-sub">{r.acrossHome}</span>}
  </>;
  const pick = (title: string, o: RescueOption, extra?: ReactNode) => (
    <HomePickCard title={title} route={o.wider ? <span className="route-badge">{routeNumber(o.dep.route.shortName)}</span> : badge(o.dep.route.id)}
      open={o.wider ? undefined : () => onOpen(o)}>
      <span className="dep-time">{w.pickLeaves} {pickTime(o.dep.departs, o.dep.estimated)}</span>
      {extra ?? <strong className="train-home">{w.pickArrives} {pickTime(o.arrives, o.arrivesEstimated)}</strong>}
      {across(o)}
    </HomePickCard>
  );

  // Wider routes are not in the app's own schedule, so their rows are not opened as a trip screen.
  const row = (o: RescueOption, extra?: ReactNode) => {
    const gate = o.wider ? undefined : gateText(o);
    const body = (
      <>
        {o.wider ? <span className="route-badge">{routeNumber(o.dep.route.shortName)}</span> : badge(o.dep.route.id)}
        <span className="dep-main">
          <span className="dep-sub">{routeHeadsign(o.dep.pattern.headsign, o.dep.route.shortName, t.gateTurnpikeExpress)}</span>
          <span className="dep-time">{day(o.dep.departs)}{o.dep.estimated ? '~' : ''}{clock(o.dep.departs)}</span>
          <span className="dep-sub">{r.arrives(`${o.arrivesEstimated ? '~' : ''}${clock(o.arrives)}`, name(o.alightStopId))}</span>
          {extra}
          {across(o)}
          {gate && <span className="dep-gate">{gate}</span>}
        </span>
        <span className="dep-right">
          {o.lastOnLine && <span className="tag">{o.lastUnconfirmed ? r.lastUnconfirmed
            : localHour(o.dep.departs, ds.meta.timezone) >= 4 && localHour(o.dep.departs, ds.meta.timezone) < 18 ? r.lastToday : r.lastOnLine}</span>}
          {o.sameLine && !o.lastOnLine && <span className="muted small">{r.sameLine}</span>}
          {o.wider && <span className="badge-sched">{w.widerTag}</span>}
        </span>
      </>
    );
    return (
      <li key={o.dep.tripInstanceId}>
        {o.wider ? <div className="dep">{body}</div> : <button className="dep" onClick={() => onOpen(o)}>{body}</button>}
      </li>
    );
  };

  // A one-change trip opens its first bus; a first bus on a wider route has no trip screen.
  const transferRow = (x: RescueTransfer) => {
    const { first, second } = x;
    const body = (
      <>
        {first.wider ? <span className="route-badge">{routeNumber(first.dep.route.shortName)}</span> : badge(first.dep.route.id)}
        <span className="dep-main">
          <span className="dep-sub">{routeHeadsign(first.dep.pattern.headsign, first.dep.route.shortName, t.gateTurnpikeExpress)}</span>
          <span className="dep-time">{day(first.dep.departs)}{first.dep.estimated ? '~' : ''}{clock(first.dep.departs)}</span>
          <span className="dep-sub">{w.transferRide(name(x.changeStopId), `${first.arrivesEstimated ? '~' : ''}${clock(first.arrives)}`)}</span>
          <span className="dep-sub">{w.transferChange(routeLabel(second.dep.route.shortName, t.gateTurnpikeExpress), `${second.dep.estimated ? '~' : ''}${clock(second.dep.departs)}`, Math.round(x.waitMs / 60_000))}</span>
          <span className="dep-sub">{r.arrives(`${second.arrivesEstimated ? '~' : ''}${clock(second.arrives)}`, name(second.alightStopId))}</span>
          {first.acrossFromBoard && <span className="dep-sub">{r.acrossBoard(name(first.boardStopId))}</span>}
          {second.acrossFromHome && <span className="dep-sub">{r.acrossHome}</span>}
        </span>
        {(first.wider || second.wider) && <span className="dep-right"><span className="badge-sched">{w.widerTag}</span></span>}
      </>
    );
    return (
      <li key={`${first.dep.tripInstanceId}>${second.dep.tripInstanceId}`}>
        {first.wider ? <div className="dep">{body}</div> : <button className="dep" onClick={() => onOpen(first)}>{body}</button>}
      </li>
    );
  };

  const nearRow = (o: RescueNearHome) => {
    if (o.walkM === undefined) return row(o, <span className="dep-sub">{w.near}</span>);
    const minutes = Math.ceil(o.walkM / 80), at = clock(o.arrives + minutes * 60_000);
    return row(o, <span className="dep-sub">{onFoot.onFoot(minutes, o.walkM)}{label === 'home' && <>{', '}
      <strong className="train-home">{onFoot.home(at)}</strong></>}</span>);
  };
  // A train always ends at a station, with a walk or drive after it. With trains there is one list, by when each
  // way gets the rider to their own stop; only a way whose last part Dale cannot time stays under "near home".
  const withTrains = rail.trains.length + rail.off.length > 0;
  const ways: { at: number | undefined; row: ReactNode }[] = withTrains ? [
    ...result.options.map(o => ({ at: o.arrives, row: row(o) })),
    ...result.transfers.map(x => ({ at: x.arrives, row: transferRow(x) })),
    ...result.nearHome.map(o => ({ at: o.walkM === undefined ? undefined : o.arrives + Math.ceil(o.walkM / 80) * 60_000, row: nearRow(o) })),
    ...rail.trains.map(({ train, times, rank }) => {
      const leg = rail.legs?.get(train.station.index);
      const arrives = placingArrival(times, rank);
      const at = arrives === undefined ? Infinity : trainHomeAt({ arrives }, leg);
      return { at, row: <TrainRow key={trainKey(train)} train={train} times={times} leg={leg} lang={lang} clock={clock} day={day} /> };
    }),
    ...rail.off.map(entry => ({ at: trainHomeAt(entry.train, rail.legs?.get(entry.train.station.index)) ?? Infinity,
      row: <li key={trainKey(entry.train)} className="dep train-dep train-gone"><TrainOffLine {...entry} lang={lang} clock={at => `${day(at)}${clock(at)}`} /></li> })),
  ] : [];
  const list = ways.length ? ways.filter(way => way.at !== undefined).sort((a, b) => a.at! - b.at!).map(way => way.row) : result.options.map(o => row(o));
  const near = ways.length ? ways.filter(way => way.at === undefined).map(way => way.row) : result.nearHome.map(nearRow);
  // The picks and the trains can come from two copies of the map; the line under the list gives the older date.
  const mapDate = [close && roads?.mapDate, rail.trains.length || rail.path ? rail.mapDate : undefined]
    .filter(date => date !== undefined).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const oneBus = sameBus(close, doorstep);
  const trainAge = trainReadingAge(rail.feedAt, now, lang);

  return (
    <section className="rescue">
      <h1>{headingHome ? r.title : onPenn ? t.confidence.otherWays : r.otherWays}</h1>
      <p className="leg">{r.leg(name(fromStopId), name(homeStopId))}</p>
      {(close || checkingDrive || doorstep) && <div className="home-picks">
        {checkingDrive && <HomePickCard title={w.closePick}><span className="dep-sub" role="status">{w.pickChecking}</span></HomePickCard>}
        {close && pick(w.closePick, close.option, <>
          <span className="dep-sub">{w.pickOff} {pickTime(close.option.arrives, close.option.arrivesEstimated)} · {name(close.option.alightStopId)}</span>
          <span className="dep-sub">{w.pickDrive(close.minutes)}</span>
          <strong className="train-home">{w.pickHome(`${day(close.homeAt)}${clock(close.homeAt)}`)}</strong>
          {oneBus && doorstep && <>
            <span className="dep-sub">{w.doorstepPick} {pickTime(doorstep.arrives, doorstep.arrivesEstimated)}</span>
            {doorstep.acrossFromHome && <span className="dep-sub">{r.acrossHome}</span>}
          </>}
        </>)}
        {doorstep && !oneBus && pick(w.doorstepPick, doorstep)}
      </div>}
      {onPenn && <section className="other-rides" aria-labelledby="other-rides-heading">
        <h2 id="other-rides-heading" className="small">{w.ridesTitle}</h2>
        <div className="choice-list">
          <button type="button" onClick={onPenn}>{w.pennGuide}</button>
          <a className="link" href="https://m.uber.com/" target="_blank" rel="noreferrer">Uber</a>
          <a className="link" href="https://www.lyft.com/rider" target="_blank" rel="noreferrer">Lyft</a>
        </div>
        <p className="muted small">{w.ridesHelp}</p>
      </section>}
      <p className="small">{(withTrains ? trainsHomeStrings[lang].intro : r.scheduleOnly)(clock(result.searchedUntil), result.options.some((o) => o.lastOnLine))}</p>
      {loaded.state === 'loading' && <p className="muted small" role="status">{w.loading}</p>}
      {!close && !checkingDrive && !soon.length && !result.nearHome.length && !result.transfers.length && !rail.trains.length && <p className="warn" role="note">{r.none}{missing ? ` ${missing}` : ''}</p>}
      <ol className="rescue-list">{list}</ol>
      {rail.path && <PathHomeLine trip={rail.path} lang={lang} now={now} clock={at => `${day(at)}${clock(at)}`} />}
      {rail.outside && <p className="muted small">{trainsHomeStrings[lang].outside}</p>}
      {mapDate && <p className="muted small">{trainsHomeStrings[lang].roads(mapDate)}</p>}
      {near.length > 0 && (
        <>
          <h2 className="small">{w.nearTitle}</h2>
          <ol className="rescue-list">{near}</ol>
        </>
      )}
      {trainAge && <p className="muted small">{trainAge}</p>}
      {!withTrains && result.transfers.length > 0 && (
        <>
          <h2 className="small">{w.transfersTitle}</h2>
          <ol className="rescue-list">{result.transfers.map(transferRow)}</ol>
        </>
      )}
      <BackupPlans t={t} />
      {loaded.state === 'ready' && loaded.savedAt !== undefined && <p className="muted small">{w.savedCopy(clock(loaded.savedAt))}</p>}
      {missing && (close || soon.length > 0 || result.nearHome.length > 0 || result.transfers.length > 0) && <p className="muted small">{missing}</p>}
      <details className="rescue-how">
        <summary>{w.how}</summary>
        <div className="muted small">
          <p>{r.coverage(routeList(result.routesSearched, t.gateTurnpikeExpress))}</p>
          {result.widerRoutes.length > 0 && <p>{w.widerIncluded(routeList(result.widerRoutes, t.gateTurnpikeExpress))}</p>}
          <p>{result.limitations.includes('no_walking_or_transfers') ? r.noWalking : result.limitations.includes('walk_straight_line_only') ? w.walkNote : w.mappedWalkNote}</p>
          {result.limitations.includes('printed_timepoints_only') && <p>{r.printed}</p>}
        </div>
      </details>
    </section>
  );
}
