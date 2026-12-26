// Trains in "Get me home" (D103): scheduled trains from New York Penn to the stations nearest the rider's stop.
import { useEffect, useMemo, useState } from 'react';
import { loadRailSchedule, stationDrives } from '../data/trainsHome';
import { railLineByCode, inkOn } from '../domain/railLines';
import type { RailSchedule } from '../domain/railSchedule';
import type { Drive, RoadPoint } from '../domain/roads';
import { homeStations, PABT_TO_PENN, trainsHome, type TrainHome } from '../domain/trainsHome';
import type { Lang } from './i18n';
import { trainsHomeStrings, WALKABLE_M } from './trainsHomeStrings';

/** The way from the station to the rider's stop, on foot when it is short enough to walk. */
export type LastLeg = { onFoot: boolean; minutes: number; metres: number };
const lastLeg = ({ metres, seconds }: Drive): LastLeg => metres <= WALKABLE_M
  ? { onFoot: true, minutes: Math.max(1, Math.ceil(metres / 80)), metres }
  : { onFoot: false, minutes: Math.max(1, Math.ceil(seconds / 60)), metres };

/** `home` is undefined when this trip has no train to offer; nothing is loaded then. */
export function useTrainsHome(home: RoadPoint | undefined, now: number) {
  const [schedule, setSchedule] = useState<RailSchedule>();
  const [legs, setLegs] = useState<ReadonlyMap<number, LastLeg>>(new Map());
  const wanted = home !== undefined, lat = home?.lat ?? NaN, lon = home?.lon ?? NaN;
  useEffect(() => {
    if (!wanted) return;
    let active = true;
    void loadRailSchedule().then(loaded => { if (active) setSchedule(loaded); });
    return () => { active = false; };
  }, [wanted]);
  const stations = useMemo(() => schedule && wanted ? homeStations(schedule, { lat, lon }) : [], [schedule, wanted, lat, lon]);
  useEffect(() => {
    setLegs(new Map());
    if (!stations.length) return;
    let active = true;
    void stationDrives(stations, { lat, lon }).then(found => {
      if (active) setLegs(new Map(stations.flatMap((station, i) => found[i] ? [[station.index, lastLeg(found[i])] as const] : [])));
    });
    return () => { active = false; };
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
