import type { DriveDirection } from '../domain/crossingForecast';
import { drivingNow, type Crossing, type DriveReport } from '../domain/driving';
import { addDays, formatTime12, localYmd, tzOffsetMinutes } from '../domain/time';
import { carStrings } from './carStrings';
import { CrossingForecast } from './CrossingForecast';
import { readingTime } from './dataFormat';
import type { Lang } from './i18n';
import { useLatest } from './useLatest';
import './carTab.css';

const EASTERN = 'America/New_York';
/** Port Authority measures each crossing about once a minute. */
const REFRESH_MS = 60_000;
const SHOWN = 4;

/** Google works out the drive from the phone's own location; Dale never sees it. The bridge is a stop on the way, so the route keeps to it.
 * The ends are street corners: Google reads "Henry Hudson Pkwy & W 96th St" as W 239th St in the Bronx. */
const drive = (destination: string, bridge = true) =>
  `https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=${encodeURIComponent(destination)}${bridge ? '&waypoints=George+Washington+Bridge' : ''}`;

type Strings = (typeof carStrings)[Lang];

function Time({ crossing, s }: { crossing: Crossing; s: Strings }) {
  if (crossing.closed) return <strong className="car-none">{s.closed}</strong>;
  if (crossing.minutes === undefined) return <span className="car-none">{s.noTime}</span>;
  return <strong className="car-min">{crossing.minutes}<small> {s.min}</small></strong>;
}

/** Its own reading time, only when it is not the one at the top of the page. */
const ownTime = (crossing: Crossing, shown: string | null | undefined, lang: Lang) => crossing.at && crossing.at !== shown ? readingTime(crossing.at, lang) : undefined;

function Sign({ crossing, name, faster, own, s }: { crossing: Crossing; name: string; faster: boolean; own?: string; s: Strings }) {
  return <li className="car-sign">
    <span className="car-sign-name">{name}</span>{faster && <span className="car-faster">{s.faster}</span>}
    <Time crossing={crossing} s={s} />
    {crossing.usual !== undefined && <span className="car-usual">{s.usually(crossing.usual)}</span>}
    {own && <span className="car-usual">{own}</span>}
    {crossing.pace && <span className="car-pace" data-pace={crossing.pace}>{s.pace[crossing.pace]} · {s.mph(crossing.mph!)}</span>}
  </li>;
}

/** "3 mile backup, local lanes", or nothing when the agency calls it something else. */
const headline = (report: DriveReport, s: Strings) => {
  const what = report.miles ? s.backup(report.miles) : /^delays?$/i.test(report.kind) ? s.delays : undefined;
  return what && [what, report.lanes && s.lanes[report.lanes]].filter(Boolean).join(', ');
};

/** "5:14 PM", "yesterday, 9:38 PM", or only the day for older work: "Dec 4". */
function postedWhen(posted: number, now: number, lang: Lang) {
  const day = localYmd(posted, EASTERN), today = localYmd(now, EASTERN), time = formatTime12(posted, EASTERN, lang);
  if (day === today) return time;
  return day === addDays(today, -1) ? `${carStrings[lang].yesterday}, ${time}` : new Date(posted).toLocaleDateString(lang === 'es' ? 'es-US' : 'en-US', { timeZone: EASTERN, month: 'short', day: 'numeric' });
}

function Reports({ reports, lang, now, s }: { reports: DriveReport[]; lang: Lang; now: number; s: Strings }) {
  const row = (report: DriveReport) => {
    const what = headline(report, s);
    return <li key={report.id}>
    <div className="car-report-head"><span className="car-road">{report.road}</span>
      {what ? <strong>{what}</strong> : /\w/.test(report.kind) && !/^other$/i.test(report.kind) && <strong lang="en">{report.kind}</strong>}</div>
    <p lang="en">{report.text}</p>
    {report.posted !== undefined && <span className="small muted">{s.posted(postedWhen(report.posted, now, lang))}</span>}
    </li>;
  };
  const rest = reports.slice(SHOWN);
  return <>
    <ul className="car-reports" role="list">{reports.slice(0, SHOWN).map(row)}</ul>
    {rest.length > 0 && <details className="car-more"><summary>{s.more(rest.length)}</summary><ul className="car-reports" role="list">{rest.map(row)}</ul></details>}
  </>;
}

/** Driving to or from New York (Jeff, Dec 27, 2026): the GW Bridge first, what is posted on the way, then the tunnels. */
export function CarTab({ api, lang, now, direction, onDirection }: { api: string; lang: Lang; now: number; direction: DriveDirection; onDirection: (way: DriveDirection) => void }) {
  const s = carStrings[lang];
  const [data, refresh, read] = useLatest(api, REFRESH_MS, { keepLast: true });
  const road = data && drivingNow(data, direction, now, Math.floor(now / 60_000 + tzOffsetMinutes(now, EASTERN)) % 1440);
  const at = road && (road.upper.at ?? road.lower.at ?? road.lincoln.at ?? road.holland.at), backup = road?.reports.find(report => report.miles);
  return <div className="car-tab">
    <h1 className="sr-only">{s.title}</h1>
    <div className="dash-panel dash-direction"><div className="dash-direction-buttons" role="group" aria-label={s.directions}>
      {(['ToNY', 'ToNJ'] as const).map(way => <button type="button" key={way} className="dash-dir" aria-pressed={direction === way} onClick={() => onDirection(way)}>
        <span className="dash-dir-label">{way === 'ToNY' ? s.toNY : s.toNJ}</span></button>)}
    </div></div>
    {!road ? <section className="dash-panel" aria-live="polite">
      <p>{data === null ? s.failed : s.loading}</p>
      {data === null && <button type="button" onClick={refresh}>{s.retry}</button>}
    </section> : <>
      <section className="dash-panel" aria-labelledby="car-bridge">
        <div className="car-head"><h2 id="car-bridge" className="dash-title">{s.bridge}</h2>
          <button type="button" className="link car-refresh" onClick={refresh}>
            {read === 'reading' ? s.checking : [read === 'failed' && s.checkFailed, at && s.at(readingTime(at, lang))].filter(Boolean).join(' · ')}
            <span aria-hidden="true"> ↻</span><span className="sr-only">. {s.refresh}</span></button></div>
        <ul className="car-signs" role="list">
          <Sign crossing={road.upper} name={s.upper} faster={road.faster === 'upper'} own={ownTime(road.upper, at, lang)} s={s} />
          <Sign crossing={road.lower} name={s.lower} faster={road.faster === 'lower'} own={ownTime(road.lower, at, lang)} s={s} />
        </ul>
        {backup && <button type="button" className="link car-backup" onClick={() => document.getElementById('car-way')?.scrollIntoView({ block: 'start' })}>
          <span className="car-road">{backup.road}</span> {headline(backup, s)}<span aria-hidden="true"> ›</span></button>}
      </section>
      <CrossingForecast api={api} lang={lang} now={now} direction={direction} live={{ upper: road.upper, lower: road.lower, lincoln: road.lincoln, holland: road.holland }} />
      <section className="dash-panel" aria-labelledby="car-way">
        <div className="car-head"><h2 id="car-way" className="car-title">{s.onTheWay}</h2><span className="small muted">{[...new Set(road.reports.length ? road.reports.map(report => report.source) : ['511NJ'])].join(', ')}</span></div>
        {road.reports.length > 0 ? <Reports reports={road.reports} lang={lang} now={now} s={s} /> : !road.reportsUnavailable && !road.reportsCut && <p className="car-clear">{s.clear[direction]}</p>}
        {road.reportsUnavailable && <p className="small muted">{s.reportsDown}</p>}
        {road.reportsCut && <p className="small muted">{s.reportsCut}</p>}
      </section>
      <section className="dash-panel" aria-labelledby="car-door">
        <h2 id="car-door" className="car-title">{s.door}</h2>
        <p className="car-stretch">{s.doorNote}</p>
        <div className="car-links">{(direction === 'ToNY'
          ? [[s.hudson, s.hudsonNote, drive('W 96th St & Riverside Dr, New York, NY')], [s.fdr, s.fdrNote, drive('E 96th St & 1st Ave, New York, NY')]]
          : [[s.toBridge, s.toBridgeNote, drive('George Washington Bridge', false)]]
        ).map(([name, note, href]) => <a key={href} href={href} target="_blank" rel="noreferrer">
          <strong>{name}</strong><span>{note}<span aria-hidden="true"> ›</span></span><span className="sr-only"> ({s.newTab})</span></a>)}</div>
      </section>
      <section className="dash-panel" aria-labelledby="car-tunnels">
        <h2 id="car-tunnels" className="car-title">{s.tunnels}</h2>
        <ul className="car-tunnels" role="list">
          {([[road.lincoln, s.lincoln, s.lincolnNote[direction]], [road.holland, s.holland, '']] as const).map(([crossing, name, note]) => <li key={crossing.id}>
            <span><strong>{name}</strong>{note && <span className="small muted">{note}</span>}</span>
            <span className="car-tunnel-time"><Time crossing={crossing} s={s} />{crossing.usual !== undefined && <span className="small muted">{s.usually(crossing.usual)}</span>}
              {ownTime(crossing, at, lang) && <span className="small muted">{ownTime(crossing, at, lang)}</span>}</span>
            {crossing.pace && <span className="car-pace" data-pace={crossing.pace}>{s.pace[crossing.pace]}</span>}
          </li>)}
        </ul>
        {road.lincolnReports.length > 0 && <Reports reports={road.lincolnReports} lang={lang} now={now} s={s} />}
      </section>
    </>}
  </div>;
}
