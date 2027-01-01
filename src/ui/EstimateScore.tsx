import { ESTIMATE_LEAD, ESTIMATE_MIN_CHECKED, type EstimateLine, type EstimateStats, type YesterdayRouteId } from '../domain/stats';
import { strings, type Lang } from './i18n';

/** How good NJ Transit's arrival times were on one line: the day shown above it, and next to it the last four weeks. */
export function EstimateScore({ data, route, day, lang, n, dayName, date }: { data: EstimateStats; route: YesterdayRouteId;
  /** The day the section is about. Its score comes a few hours after its other numbers, so until then only the longer one shows. */
  day?: string; lang: Lang; n: (value: number) => string; dayName: string; date: (day: string) => string }) {
  const s = strings[lang].stats.estimates, line = data.routes[route], sameDay = data.date === day;
  // One scored day is both of them.
  const boxes: [string, EstimateLine | null][] = [...sameDay ? [[dayName, line.day] as [string, EstimateLine | null]] : [],
    ...sameDay && data.days === 1 ? [] : [[data.days === 1 ? date(data.from) : s.days(data.days), line.recent] as [string, EstimateLine | null]]];
  return <>
    <h4 className="sm-h3 sm-part">{s.title}</h4>
    <p className="small">{s.when(ESTIMATE_LEAD)}</p>
    <div className="sm-pair">{boxes.map(([name, one]) => <div key={name}>
      <p className="sm-lbl">{name}</p>
      {one && one.usual !== null && one.checked >= ESTIMATE_MIN_CHECKED ? <>
        <p className="sm-big">{s.percent(n(Math.round(100 * one.within3 / one.checked)))}</p>
        <p className="sm-sub">{s.within}</p>
        <p className="small">{s.usual(one.usual)}</p>
        <p className="sm-sub">{s.checked(n(one.checked))}</p>
      </> : <p className="small muted">{s.few}</p>}
    </div>)}</div>
  </>;
}
