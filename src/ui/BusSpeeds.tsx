import type { RoadSpeeds } from '../domain/busCheck';
import type { BusCheckStrings } from './busCheckStrings';

/** Now, average and top speed, side by side; shared by the bus page and the chase page. */
export function Speeds({ v, s, empty, nowLabel, avgLabel, stale }: { v: RoadSpeeds; s: BusCheckStrings; empty: string; nowLabel: string; avgLabel: string; stale?: boolean }) {
  const num = (mph: number | undefined) => mph !== undefined ? <>{mph} <small aria-hidden="true">{s.mph}</small><span className="sr-only">{s.mphLong}</span></> : <span className="bus-check-measuring">{empty}</span>;
  return <div className="bus-check-speed" data-stale={stale || undefined}>
    <div><p className="bus-check-num">{num(v.nowMph)}</p><p className="bus-check-lbl">{nowLabel}</p></div>
    <div><p className="bus-check-num">{num(v.averageMph)}</p><p className="bus-check-lbl">{avgLabel}</p></div>
    <div><p className="bus-check-num">{num(v.topMph)}</p><p className="bus-check-lbl">{(stale ? s.lastTop : s.speedTop)(v.topMinutes)}</p></div>
  </div>;
}

export function LiveSpeeds({ v, s }: { v: RoadSpeeds; s: BusCheckStrings }) {
  return <Speeds v={v} s={s} empty={s.measuring} nowLabel={v.nowMph === 0 ? s.stoppedNow : s.speedNow} avgLabel={s.speedAvg(v.averageMinutes && v.averageMinutes < 5 ? v.averageMinutes : 5)} />;
}
