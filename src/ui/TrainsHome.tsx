// Timetable choices and live train times for the two trip searches (D103).
import { useEffect, useMemo, useState } from 'react';
import { liveNow } from '../data/appClock';
import type { LivePathSnapshot } from '../data/livePath';
import type { LiveTrainsSnapshot } from '../data/liveTrains';
import { loadWalks } from '../data/rescueSchedule';
import { loadRailSchedule, roadDrives } from '../data/trainsHome';
import { LIVE_PATH_MAX_AGE_MS, type PathArrival } from '../domain/livePath';
import { readTrainMarks } from '../domain/liveTrains';
import { legOff, liveTrainTimes, trainDelay, trainsShown, tripOff, type LiveTrainTimes } from '../domain/liveTrainTimes';
import { pathHome, pathToNy, type PathTiming } from '../domain/pathTrips';
import { railLineByCode, inkOn } from '../domain/railLines';
import type { RailSchedule, RailTrip, TrainRuns } from '../domain/railSchedule';
import type { Drive, RoadPoint } from '../domain/roads';
import type { NyNowWindow } from '../domain/nyNow';
import { stationWalkM } from '../domain/walks';
import { homeStations, PABT_TO_PENN, PENN_NAME, TRAINS_SEARCHED, TRAINS_SHOWN, trainsHome, trainsToNy, type LastLeg, type TrainHome, type TrainToNy } from '../domain/trainsHome';
import type { Lang } from './i18n';
import { trainsHomeStrings } from './trainsHomeStrings';

/** On foot when a walk of up to a mile was measured, else by car. */
const lastLeg = (walk: number | undefined, drive: Drive | undefined): LastLeg | undefined => walk !== undefined
  ? { onFoot: true, minutes: Math.max(1, Math.ceil(walk / 80)), metres: walk }
  : drive && { onFoot: false, minutes: Math.max(1, Math.ceil(drive.seconds / 60)), metres: drive.metres };

function useRailSchedule(wanted: boolean) {
  const [schedule, setSchedule] = useState<RailSchedule>();
  useEffect(() => {
    if (!wanted) return;
    let active = true;
    void loadRailSchedule().then(loaded => { if (active) setSchedule(loaded); });
    return () => { active = false; };
  }, [wanted]);
  return schedule;
}

function useTrainSnapshot(wanted: boolean) {
  const [snapshot, setSnapshot] = useState<LiveTrainsSnapshot>();
  useEffect(() => {
    if (!wanted) {
      setSnapshot(undefined);
      return;
    }
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void import('../data/liveTrains').then(({ subscribeLiveTrains }) => {
      if (active) unsubscribe = subscribeLiveTrains(setSnapshot);
    }).catch(() => { /* Keep the timetable if the live module could not load. */ });
    return () => { active = false; unsubscribe?.(); };
  }, [wanted]);
  return wanted ? snapshot : undefined;
}

function useTrainReadings<T extends RailTrip>(schedule: RailSchedule | undefined, found: readonly T[] | undefined,
  visible: readonly T[], minute: number, snapshot: LiveTrainsSnapshot | undefined) {
  const wanted = visible.length > 0;
  // Take the ranking times at the minute search. Feed updates change the card text immediately.
  const rank = useMemo(() => new Map(schedule && found?.map(train => [train, liveTrainTimes(train, schedule.stations, wanted ? snapshot : undefined)])),
    [schedule, found, minute, wanted]);
  return schedule ? visible.map(train => {
    const times = liveTrainTimes(train, schedule.stations, snapshot);
    return { train, times, rank: rank.get(train) ?? times };
  }) : [];
}

/** Runs a train search again without the trains NJ Transit cancelled or that skip the rider's station, so others take their place, and says which of those the timetable would have listed. */
function useTrainSearch<T extends RailTrip>(schedule: RailSchedule | undefined, search: ((runs?: TrainRuns) => { state: string; trains?: readonly T[] }) | undefined,
  snapshot: LiveTrainsSnapshot | undefined) {
  const marks = snapshot?.marks ?? '';
  const marked = useMemo(() => readTrainMarks(marks), [marks]);
  const runs = useMemo<TrainRuns | undefined>(() => schedule && marked.size ? leg => !legOff(leg, schedule.stations, marked) : undefined, [schedule, marked]);
  const planned = useMemo(() => search?.(), [search]);
  const found = useMemo(() => runs ? search?.(runs) : planned, [search, planned, runs]);
  /** `shown`: the timetable's own trains for the list. One whose first train is still listed, with another connection or station, is left out. */
  const off = (shown: readonly T[], listed: readonly { train: RailTrip }[]) => {
    if (!schedule) return [];
    const firstTrain = ({ legs: [{ trainNumber, date }] }: RailTrip) => `${trainNumber}:${date}`;
    const named = new Set(listed.map(({ train }) => firstTrain(train)));
    return shown.flatMap(train => {
      const reason = tripOff(train, schedule.stations, marked), first = firstTrain(train);
      if (!reason || named.has(first)) return [];
      named.add(first);
      return [{ train, off: reason, stations: schedule.stations }];
    });
  };
  return { state: planned?.state, planned: planned?.trains, found: found?.trains, runs, off };
}
export type OffTrain<T extends RailTrip = RailTrip> = ReturnType<ReturnType<typeof useTrainSearch<T>>['off']>[number];

/** `search` is undefined while there is nothing to search. The live board is asked for whenever there is, because a live train can make the only connection. */
function usePathChoice<T extends { path: PathTiming }>(search: ((rows: readonly PathArrival[]) => T | undefined) | undefined,
  now: number, stillCatchable: (trip: T) => boolean) {
  const [snapshot, setSnapshot] = useState<LivePathSnapshot>();
  const minute = Math.floor(now / 60_000);
  // Sample the board with the minute search, so polling cannot keep changing the chosen trip.
  const sampled = useMemo(() => {
    const rows = snapshot?.trains;
    return search && rows?.length ? { choice: search(rows) } : undefined;
  }, [search, minute]);
  const usual = useMemo(() => search?.([]), [search]);
  const at = liveNow(now);
  const timing = sampled?.choice?.path;
  const usable = sampled && snapshot?.state === 'live' && (timing?.kind !== 'live' || at - timing.at <= LIVE_PATH_MAX_AGE_MS);
  const choice = usable ? sampled.choice : usual;
  const wanted = search !== undefined;
  useEffect(() => {
    if (!wanted) return;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void import('../data/livePath').then(({ subscribeLivePath }) => {
      if (active) unsubscribe = subscribeLivePath(setSnapshot);
    }).catch(() => { /* Keep the usual gap if live PATH cannot load. */ });
    return () => { active = false; unsubscribe?.(); };
  }, [wanted]);
  return choice && stillCatchable(choice) ? choice : undefined;
}

/** Trains into New York for a rider starting at `origin`. `noDrive`: stations are near, but the road map has no drive to them. */
export function useTrainsToNy(origin: RoadPoint | undefined, window: NyNowWindow | undefined, now: number, show: boolean) {
  const schedule = useRailSchedule(origin !== undefined);
  const stations = useMemo(() => schedule && origin ? homeStations(schedule, origin) : [], [schedule, origin]);
  const [found, setFound] = useState<{ stations: typeof stations; drives: readonly (Drive | undefined)[]; mapDate?: string }>();
  useEffect(() => {
    if (!origin || !stations.length) return;
    return roadDrives([{ from: origin, stops: stations }], (drives, mapDate) => setFound({ stations, drives: drives?.[0] ?? [], mapDate }));
  }, [origin, stations]);
  const drives = found?.stations === stations ? found.drives : undefined;
  const mode = window?.mode, start = window && Math.floor(window.start / 60_000) * 60_000, end = window && Math.floor(window.end / 60_000) * 60_000;
  const minute = Math.floor(now / 60_000);
  const reachable = show && !!drives?.some(Boolean);
  const pathWindow = useMemo(() => reachable && mode && start !== undefined && end !== undefined
    ? { mode, start, end, now: minute * 60_000 } : undefined, [reachable, mode, start, end, minute]);
  const snapshot = useTrainSnapshot(pathWindow !== undefined);
  const search = useMemo(() => schedule && drives && mode && start !== undefined && end !== undefined
    ? (runs?: TrainRuns) => trainsToNy(schedule, stations, drives, { mode, start, end }, TRAINS_SEARCHED, runs) : undefined, [schedule, stations, drives, mode, start, end]);
  const { state, planned, found: foundTrains, runs, off } = useTrainSearch(schedule, search, snapshot);
  // The search runs once a minute; a train whose leave-by time has passed since then is dropped at once, as buses are.
  const inTime = (train: TrainToNy) => show && !!window && train.leaveBy >= window.start;
  const visible = foundTrains?.filter(inTime) ?? [];
  const trainBoard = useMemo(() => snapshot, [pathWindow, schedule, drives]);
  const pathTrainBoard = snapshot?.state === 'live' && trainBoard?.state === 'live' ? trainBoard : undefined;
  const searchPath = useMemo(() => schedule && drives && pathWindow
    ? (rows: readonly PathArrival[]) => pathToNy(schedule, stations, drives, pathWindow, rows, pathTrainBoard
      ? train => liveTrainTimes(train, schedule.stations, pathTrainBoard) : undefined, runs)
    : undefined, [schedule, drives, stations, pathWindow, pathTrainBoard, runs]);
  const path = usePathChoice(searchPath, now, trip => !!window && trip.train.leaveBy >= window.start);
  const trains = useTrainReadings(schedule, foundTrains, visible, minute, snapshot)
    .filter(({ train, times }) => window && train.leaveBy - times.earlyMs >= window.start);
  const listed = trainsShown(trains, TRAINS_SHOWN, mode === 'arrive' ? window?.end : undefined);
  const timetable = planned?.filter(inTime) ?? [];
  const cancelled = off(mode === 'arrive' ? timetable.slice(-TRAINS_SHOWN) : timetable.slice(0, TRAINS_SHOWN), listed);
  return {
    trains: listed,
    off: cancelled,
    feedAt: readingTime(listed, cancelled, snapshot),
    path: path && schedule ? { trip: path, times: liveTrainTimes(path.train, schedule.stations, pathTrainBoard) } : undefined,
    mapDate: found?.mapDate,
    outside: state === 'outside-timetable',
    noDrive: drives !== undefined && !drives.some(Boolean),
  };
}

/** `home` is undefined when this trip has no train to offer; nothing is loaded then. Trains wait for the way from the station, so none changes place in the list. */
export function useTrainsHome(home: RoadPoint & { id: string } | undefined, now: number) {
  const wanted = home !== undefined, lat = home?.lat ?? NaN, lon = home?.lon ?? NaN, id = home?.id ?? '';
  const schedule = useRailSchedule(wanted);
  const stations = useMemo(() => schedule && wanted ? homeStations(schedule, { lat, lon }) : [], [schedule, wanted, lat, lon]);
  const [found, setLegs] = useState<{ stations: typeof stations; id: string; from: ReadonlyMap<number, LastLeg>; mapDate?: string }>();
  const legs = found?.stations === stations && found.id === id ? found : undefined;
  useEffect(() => {
    setLegs(undefined);
    if (!stations.length) return;
    let active = true;
    const stop = roadDrives(stations.map(from => ({ from, stops: [{ lat, lon }] })), (found, mapDate) => void loadWalks().then(walks => {
      if (!active) return;
      const from = new Map(stations.flatMap((station, i) => {
        const leg = lastLeg(walks && stationWalkM(walks, station, { id, lat, lon }), found?.[i]?.[0]);
        return leg ? [[station.index, leg] as const] : [];
      }));
      // Walks and drives come from two copies of the map; the line under the list gives the older date of those it uses.
      const dates = [...from.values()].map(leg => leg.onFoot ? walks?.osmBase : mapDate).filter(date => date !== undefined);
      setLegs({ stations, id, from, mapDate: dates.sort((a, b) => Date.parse(a) - Date.parse(b))[0] });
    }));
    return () => { active = false; stop(); };
  }, [stations, id, lat, lon]);
  const minute = Math.floor(now / 60_000);
  const search = useMemo(() => schedule && stations.length
    ? (runs?: TrainRuns) => trainsHome(schedule, stations, minute * 60_000, legs?.from, TRAINS_SEARCHED, runs) : undefined, [schedule, stations, minute, legs]);
  const snapshot = useTrainSnapshot(!!legs);
  const { state, planned, found: foundTrains, runs, off } = useTrainSearch(schedule, search, snapshot);
  // The search runs once a minute; a train whose leave-by time has passed since then is dropped at once.
  const inTime = (train: TrainHome) => !!legs && train.departs - PABT_TO_PENN.minutes * 60_000 >= now;
  const visible = foundTrains?.filter(inTime) ?? [];
  const searchPath = useMemo(() => schedule && legs?.from.size
    ? (rows: readonly PathArrival[]) => pathHome(schedule, stations, legs.from, minute * 60_000, rows, runs) : undefined, [schedule, stations, legs, minute, runs]);
  const path = usePathChoice(searchPath, now, trip => trip.leaveBy >= now);
  const trains = useTrainReadings(schedule, foundTrains, visible, minute, snapshot)
    .filter(({ times }) => times.boards - PABT_TO_PENN.minutes * 60_000 >= now).slice(0, TRAINS_SHOWN);
  const cancelled = off(planned?.filter(inTime).slice(0, TRAINS_SHOWN) ?? [], trains);
  return { outside: state === 'outside-timetable', trains, off: cancelled, feedAt: readingTime(trains, cancelled, snapshot), legs: legs?.from, mapDate: legs?.mapDate, path };
}

/** The line's name on its own color, as NJ Transit's maps show it. */
export function LineName({ code }: { code: string }) {
  const line = railLineByCode(code);
  return line ? <span className="train-line" style={{ background: line.color, color: inkOn(line.color) }}>{line.name}</span> : null;
}

/** The change at Secaucus: how long there is, and which line leaves next and when. */
export function TrainChange({ train, times, lang, clock }: { train: RailTrip; times: LiveTrainTimes; lang: Lang; clock: (at: number) => string }) {
  const s = trainsHomeStrings[lang], next = train.legs[1], { change } = times;
  if (!change || !next) return null;
  const delay = trainDelay(times.legs[1]?.departure, next.departs);
  return <span className="train-change">
    <span>{change.missed ? <strong className="train-tight">{s.missed}</strong> : <>
      {change.tight && <><strong className="train-tight">{s.tight}</strong>{': '}</>}{s.change(Math.floor(change.waitMs / 60_000))}</>}</span>
    <span><LineName code={next.line} /> {s.next(clock(times.legs[1]!.departs))}
      {delay && <>{', '}<span className="nowrap">{s.delay[delay.status](delay.minutes).toLowerCase()}</span></>}</span>
  </span>;
}

export function TrainDepartureNote({ train, times, lang, clock }: { train: RailTrip; times: LiveTrainTimes; lang: Lang; clock: (at: number) => string }) {
  const delay = trainDelay(times.legs[0]?.departure, train.departs);
  if (!delay) return null;
  const s = trainsHomeStrings[lang];
  return <span className="train-delay">{s.delay[delay.status](delay.minutes)}{delay.status === 'late' && <>{', '}<span className="nowrap">{clock(times.departs)}</span></>}</span>;
}

/** When NJ Transit reported what the list shows, if anything in it is live. */
const readingTime = (trains: readonly { times: LiveTrainTimes }[], off: readonly unknown[], snapshot: LiveTrainsSnapshot | undefined) =>
  trains.find(({ times }) => times.feedAt !== null)?.times.feedAt ?? (off.length ? snapshot?.feedAt : null);

export function trainReadingAge(feedAt: number | null | undefined, now: number, lang: Lang) {
  if (feedAt == null) return undefined;
  return trainsHomeStrings[lang].age(Math.max(0, Math.floor((liveNow(now) - feedAt) / 60_000)));
}

/** When a rider on this train gets to their own stop, if the connection and last leg can be timed. */
export const trainHomeAt = (times: Pick<LiveTrainTimes, 'arrives'>, leg: LastLeg | undefined) =>
  leg && times.arrives !== undefined ? times.arrives + leg.minutes * 60_000 : undefined;

/** A train the timetable lists that the rider cannot take, in one short line where it would have been. */
export function TrainOffLine({ train, off, stations, lang, clock }: OffTrain & { lang: Lang; clock: (at: number) => string }) {
  const s = trainsHomeStrings[lang].off, first = train.legs[0], from = stations[first.from]!.name, connection = off.leg > 0;
  const name = s.train(clock(first.departs), from === PENN_NAME ? undefined : from);
  return <span className="train-off"><LineName code={train.legs[off.leg]!.line} />{' '}
    <strong className="train-tight">{off.kind === 'cancelled' ? s.cancelled(name, connection) : s.skips(name, connection, stations[off.station]!.name)}</strong></span>;
}

export function TrainRow({ train, times, leg, lang, clock, day }: {
  train: TrainHome; times: LiveTrainTimes; leg?: LastLeg; lang: Lang; clock: (at: number) => string; day: (at: number) => string;
}) {
  const s = trainsHomeStrings[lang], first = train.legs[0], home = trainHomeAt(times, leg);
  const departure = (at: number) => `${day(at)}${clock(at)}`;
  return (
    <li>
      <div className="dep train-dep">
        <span className="train-head"><span className="route-badge">{s.train}</span><LineName code={first.line} /></span>
        <strong className="train-leave">{s.leaveBy(clock(times.boards - PABT_TO_PENN.minutes * 60_000), PABT_TO_PENN.minutes)}</strong>
        <span><span className="dep-sub">{s.leaves}</span> <span className="dep-time">{departure(times.boards)}</span>{' '}
          <span className="dep-sub"><TrainDepartureNote train={train} times={times} lang={lang} clock={departure} /></span></span>
        <TrainChange train={train} times={times} lang={lang} clock={clock} />
        {times.arrives !== undefined && <span className="dep-sub">{s.arrives(clock(times.arrives), train.station.name)}</span>}
        {leg && home && <span className="dep-sub">{(leg.onFoot ? s.onFoot : s.drive)(leg.minutes, leg.metres)}{', '}
          <strong className="train-home">{s.home(clock(home))}</strong></span>}
      </div>
    </li>
  );
}
