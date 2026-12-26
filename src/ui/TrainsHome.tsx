// Timetable choices and live train times for the two trip searches (D103).
import { useEffect, useMemo, useState } from 'react';
import { liveNow } from '../data/appClock';
import type { LiveTrainsSnapshot } from '../data/liveTrains';
import { loadWalks } from '../data/rescueSchedule';
import { loadRailSchedule, roadDrives } from '../data/trainsHome';
import { liveTrainTimes, trainDelay, trainsShown, type LiveTrainTimes } from '../domain/liveTrainTimes';
import { railLineByCode, inkOn } from '../domain/railLines';
import type { RailSchedule, RailTrip } from '../domain/railSchedule';
import type { Drive, RoadPoint } from '../domain/roads';
import type { NyNowWindow } from '../domain/nyNow';
import { stationWalkM } from '../domain/walks';
import { homeStations, PABT_TO_PENN, TRAINS_SEARCHED, TRAINS_SHOWN, trainsHome, trainsToNy, type LastLeg, type TrainHome } from '../domain/trainsHome';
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

function useTrainReadings<T extends RailTrip>(schedule: RailSchedule | undefined, found: readonly T[] | undefined,
  visible: readonly T[], minute: number) {
  const [snapshot, setSnapshot] = useState<LiveTrainsSnapshot>();
  const wanted = visible.length > 0;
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

  // Take the ranking times at the minute search. Feed updates change the card text immediately.
  const rank = useMemo(() => new Map(schedule && found?.map(train => [train, liveTrainTimes(train, schedule.stations, wanted ? snapshot : undefined)])),
    [schedule, found, minute, wanted]);
  return schedule ? visible.map(train => {
    const times = liveTrainTimes(train, schedule.stations, snapshot);
    return { train, times, rank: rank.get(train) ?? times };
  }) : [];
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
  const result = useMemo(() => schedule && drives && mode && start !== undefined && end !== undefined
    ? trainsToNy(schedule, stations, drives, { mode, start, end }, TRAINS_SEARCHED) : undefined, [schedule, stations, drives, mode, start, end]);
  const foundTrains = result?.state === 'ok' ? result.trains : undefined;
  // The search runs once a minute; a train whose leave-by time has passed since then is dropped at once, as buses are.
  const visible = show && window && foundTrains ? foundTrains.filter(train => train.leaveBy >= window.start) : [];
  const trains = useTrainReadings(schedule, foundTrains, visible, Math.floor(now / 60_000))
    .filter(({ train, times }) => window && train.leaveBy - times.earlyMs >= window.start);
  return {
    trains: trainsShown(trains, TRAINS_SHOWN, mode === 'arrive' ? window?.end : undefined),
    mapDate: found?.mapDate,
    outside: result?.state === 'outside-timetable',
    noDrive: drives !== undefined && !drives.some(Boolean),
  };
}

/** `home` is undefined when this trip has no train to offer; nothing is loaded then. Trains wait for the way from the station, so none changes place in the list. */
export function useTrainsHome(home: RoadPoint & { id: string } | undefined, now: number) {
  const [legs, setLegs] = useState<{ from: ReadonlyMap<number, LastLeg>; mapDate?: string }>();
  const wanted = home !== undefined, lat = home?.lat ?? NaN, lon = home?.lon ?? NaN, id = home?.id ?? '';
  const schedule = useRailSchedule(wanted);
  const stations = useMemo(() => schedule && wanted ? homeStations(schedule, { lat, lon }) : [], [schedule, wanted, lat, lon]);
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
      setLegs({ from, mapDate: dates.sort((a, b) => Date.parse(a) - Date.parse(b))[0] });
    }));
    return () => { active = false; stop(); };
  }, [stations, id, lat, lon]);
  const minute = Math.floor(now / 60_000);
  const result = useMemo(() => schedule && stations.length ? trainsHome(schedule, stations, minute * 60_000, legs?.from, TRAINS_SEARCHED) : undefined, [schedule, stations, minute, legs]);
  const foundTrains = result?.state === 'ok' ? result.trains : undefined;
  // The search runs once a minute; a train whose leave-by time has passed since then is dropped at once.
  const visible = legs && foundTrains ? foundTrains.filter(train => train.departs - PABT_TO_PENN.minutes * 60_000 >= now) : [];
  const trains = useTrainReadings(schedule, foundTrains, visible, minute)
    .filter(({ times }) => times.boards - PABT_TO_PENN.minutes * 60_000 >= now).slice(0, TRAINS_SHOWN);
  return { outside: result?.state === 'outside-timetable', trains, legs: legs?.from, mapDate: legs?.mapDate };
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

export function trainReadingAge(trains: readonly { times: LiveTrainTimes }[], now: number, lang: Lang) {
  const feedAt = trains.find(({ times }) => times.feedAt !== null)?.times.feedAt;
  if (feedAt == null) return undefined;
  return trainsHomeStrings[lang].age(Math.max(0, Math.floor((liveNow(now) - feedAt) / 60_000)));
}

/** When a rider on this train gets to their own stop, if the connection and last leg can be timed. */
export const trainHomeAt = (times: LiveTrainTimes, leg: LastLeg | undefined) =>
  leg && times.arrives !== undefined ? times.arrives + leg.minutes * 60_000 : undefined;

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
