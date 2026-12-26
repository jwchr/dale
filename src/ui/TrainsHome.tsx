// Trains in "Get me home" (D103): scheduled trains from New York Penn to the stations nearest the rider's stop.
import { useEffect, useMemo, useState } from 'react';
import { loadRailSchedule, roadDrives } from '../data/trainsHome';
import { railLineByCode, inkOn } from '../domain/railLines';
import type { RailSchedule } from '../domain/railSchedule';
import type { Drive, RoadPoint } from '../domain/roads';
import type { NyNowWindow } from '../domain/nyNow';
import { homeStations, PABT_TO_PENN, trainsHome, trainsToNy, type TrainHome } from '../domain/trainsHome';
import type { Lang } from './i18n';
import { trainsHomeStrings, WALKABLE_M } from './trainsHomeStrings';

/** The way from the station to the rider's stop, on foot when it is short enough to walk. */
export type LastLeg = { onFoot: boolean; minutes: number; metres: number };
const lastLeg = ({ metres, seconds }: Drive): LastLeg => metres <= WALKABLE_M
  ? { onFoot: true, minutes: Math.max(1, Math.ceil(metres / 80)), metres }
  : { onFoot: false, minutes: Math.max(1, Math.ceil(seconds / 60)), metres };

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
  const [found, setFound] = useState<{ stations: typeof stations; drives: readonly (Drive | undefined)[] }>();
  useEffect(() => {
    if (!origin || !stations.length) return;
    return roadDrives([{ from: origin, stops: stations }], drives => setFound({ stations, drives: drives?.[0] ?? [] }));
  }, [origin, stations]);
  const drives = found?.stations === stations ? found.drives : undefined;
  const mode = window?.mode, start = window && Math.floor(window.start / 60_000) * 60_000, end = window && Math.floor(window.end / 60_000) * 60_000;
  const result = useMemo(() => schedule && drives && mode && start !== undefined && end !== undefined
    ? trainsToNy(schedule, stations, drives, { mode, start, end }) : undefined, [schedule, stations, drives, mode, start, end]);
  return {
    trains: result?.state === 'ok' ? result.trains : [],
    outside: result?.state === 'outside-timetable',
    noDrive: drives !== undefined && !drives.some(Boolean),
  };
}

/** `home` is undefined when this trip has no train to offer; nothing is loaded then. */
export function useTrainsHome(home: RoadPoint | undefined, now: number) {
  const [legs, setLegs] = useState<ReadonlyMap<number, LastLeg>>(new Map());
  const wanted = home !== undefined, lat = home?.lat ?? NaN, lon = home?.lon ?? NaN;
  const schedule = useRailSchedule(wanted);
  const stations = useMemo(() => schedule && wanted ? homeStations(schedule, { lat, lon }) : [], [schedule, wanted, lat, lon]);
  useEffect(() => {
    setLegs(new Map());
    if (!stations.length) return;
    return roadDrives(stations.map(from => ({ from, stops: [{ lat, lon }] })), found => setLegs(new Map(stations.flatMap((station, i) => {
      const drive = found?.[i]?.[0];
      return drive ? [[station.index, lastLeg(drive)] as const] : [];
    }))));
  }, [stations, lat, lon]);
  const minute = Math.floor(now / 60_000);
  const result = useMemo(() => schedule && stations.length ? trainsHome(schedule, stations, minute * 60_000) : undefined, [schedule, stations, minute]);
  return { outside: result?.state === 'outside-timetable', trains: result?.state === 'ok' ? result.trains : [], legs };
}

export function TrainRow({ train, leg, lang, clock, day }: {
  train: TrainHome; leg?: LastLeg; lang: Lang; clock: (at: number) => string; day: (at: number) => string;
}) {
  const s = trainsHomeStrings[lang], line = railLineByCode(train.legs.at(-1)!.line);
  return (
    <li>
      <div className="dep train-dep" style={{ borderInlineStartColor: line?.color }}>
        <span className="dep-main">
          {line && <span><span className="train-line" style={{ background: line.color, color: inkOn(line.color) }}>{line.name}</span></span>}
          <span className="dep-time">{day(train.departs)}{clock(train.departs)}</span>
          <span className="dep-sub">{s.leaves(PABT_TO_PENN.minutes)}</span>
          {train.change && <span className="dep-sub">{s.change(Math.round(train.change.waitMs / 60_000), train.change.tight)}</span>}
          <span className="dep-sub">{s.arrives(clock(train.arrives), train.station.name)}</span>
          {leg && <span className="dep-sub">{leg.onFoot ? s.onFoot(leg.minutes, leg.metres) : s.drive(leg.minutes, leg.metres)}</span>}
        </span>
      </div>
    </li>
  );
}
