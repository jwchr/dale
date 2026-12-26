// Trains in "Get me home" (D103): scheduled trains from New York Penn to the stations nearest the rider's stop.
import { useEffect, useMemo, useState } from 'react';
import { loadWalks } from '../data/rescueSchedule';
import { loadRailSchedule, roadDrives } from '../data/trainsHome';
import { railLineByCode, inkOn } from '../domain/railLines';
import type { RailSchedule, RailTrip } from '../domain/railSchedule';
import type { Drive, RoadPoint } from '../domain/roads';
import type { NyNowWindow } from '../domain/nyNow';
import { stationWalkM } from '../domain/walks';
import { homeStations, PABT_TO_PENN, trainsHome, trainsToNy, type LastLeg, type TrainHome } from '../domain/trainsHome';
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

/** Trains into New York for a rider starting at `origin`. `noDrive`: stations are near, but the road map has no drive to them. */
export function useTrainsToNy(origin: RoadPoint | undefined, window: NyNowWindow | undefined) {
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
    ? trainsToNy(schedule, stations, drives, { mode, start, end }) : undefined, [schedule, stations, drives, mode, start, end]);
  return {
    // The search runs once a minute; a train whose leave-by time has passed since then is dropped at once, as buses are.
    trains: result?.state === 'ok' && window ? result.trains.filter(train => train.leaveBy >= window.start) : [],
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
  const result = useMemo(() => schedule && stations.length ? trainsHome(schedule, stations, minute * 60_000, legs?.from) : undefined, [schedule, stations, minute, legs]);
  // The search runs once a minute; a train whose leave-by time has passed since then is dropped at once.
  const trains = legs && result?.state === 'ok' ? result.trains.filter(train => train.departs - PABT_TO_PENN.minutes * 60_000 >= now) : [];
  return { outside: result?.state === 'outside-timetable', trains, legs: legs?.from, mapDate: legs?.mapDate };
}

/** The line's name on its own color, as NJ Transit's maps show it. */
export function LineName({ code }: { code: string }) {
  const line = railLineByCode(code);
  return line ? <span className="train-line" style={{ background: line.color, color: inkOn(line.color) }}>{line.name}</span> : null;
}

/** The change at Secaucus: how long there is, and which line leaves next and when. */
export function TrainChange({ train: { change, legs }, lang, clock }: { train: RailTrip; lang: Lang; clock: (at: number) => string }) {
  const s = trainsHomeStrings[lang], next = legs[1];
  if (!change || !next) return null;
  return <span className="train-change">
    <span>{change.tight && <><strong className="train-tight">{s.tight}</strong>{': '}</>}{s.change(Math.round(change.waitMs / 60_000))}</span>
    <span><LineName code={next.line} /> {s.next(clock(next.departs))}</span>
  </span>;
}

/** When a rider on this train gets to their own stop; undefined while the way from the station is not known. */
export const trainHomeAt = (train: TrainHome, leg: LastLeg | undefined) => leg && train.arrives + leg.minutes * 60_000;

export function TrainRow({ train, leg, lang, clock, day }: {
  train: TrainHome; leg?: LastLeg; lang: Lang; clock: (at: number) => string; day: (at: number) => string;
}) {
  const s = trainsHomeStrings[lang], first = train.legs[0], home = trainHomeAt(train, leg);
  return (
    <li>
      <div className="dep train-dep">
        <span className="train-head"><span className="route-badge">{s.train}</span><LineName code={first.line} /></span>
        <strong className="train-leave">{s.leaveBy(clock(train.departs - PABT_TO_PENN.minutes * 60_000), PABT_TO_PENN.minutes)}</strong>
        <span><span className="dep-sub">{s.leaves}</span> <span className="dep-time">{day(train.departs)}{clock(train.departs)}</span></span>
        <TrainChange train={train} lang={lang} clock={clock} />
        <span className="dep-sub">{s.arrives(clock(train.arrives), train.station.name)}</span>
        {leg && home && <span className="dep-sub">{(leg.onFoot ? s.onFoot : s.drive)(leg.minutes, leg.metres)}{', '}
          <strong className="train-home">{s.home(clock(home))}</strong></span>}
      </div>
    </li>
  );
}
