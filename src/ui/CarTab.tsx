import type { DriveDirection } from '../domain/crossingForecast';
import { drivingNow, type Crossing, type DriveReport } from '../domain/driving';
import { insidePhoto, isRoadAhead, ROAD_AHEAD_PATH, type RoadSide } from '../domain/roadAhead';
import { addDays, formatTime12, localYmd, tzOffsetMinutes } from '../domain/time';
import { carStrings } from './carStrings';
import { CrossingForecast } from './CrossingForecast';
import { readingTime } from './dataFormat';
import type { Lang } from './i18n';
import { RoadAhead } from './RoadAhead';
import { useLatest, usePolled } from './useLatest';
import './carTab.css';

const EASTERN = 'America/New_York';
/** Port Authority measures each crossing about once a minute. */
const REFRESH_MS = 60_000;
/** Each look at the live traffic is one of the server's 120 a day. */
const TRAFFIC_MS = 3 * 60_000;
const SHOWN = 4;

/** Google works out the drive from the phone's own location; Dale never sees it. The bridge is a stop on the way, so the route keeps to it.
 * The ends are street corners: Google reads "Henry Hudson Pkwy & W 96th St" as W 239th St in the Bronx. */
const drive = (destination: string, bridge = true) =>
  `https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=${encodeURIComponent(destination)}${bridge ? '&waypoints=George+Washington+Bridge' : ''}`;

/** New York City's own camera page, opened at four pictures: both sides of the bridge ramps at 178th and 179th St, then the Harlem River Drive ramp and the Henry Hudson at 158th.
 * Only a link: showing the pictures inside Dale needs the city's signed data-sharing agreement. */
const BRIDGE_CAMERAS = `https://webcams.nyctmc.org/map?cameras=${[
  'd8e022cc-c262-45ac-a939-8e86e20853fd', 'ad3df063-d5d6-458c-84e7-1242060649cf',
  '936d479d-402f-468a-b1c6-b2c2a68a0b4c', '5531396b-856d-429b-8bde-a845ef87aead',
].join(',')}`;

type Strings = (typeof carStrings)[Lang];

function Time({ crossing, s }: { crossing: Crossing; s: Strings }) {
  if (crossing.closed) return <strong className="car-none">{s.closed}</strong>;
  if (crossing.minutes === undefined) return <span className="car-none">{s.noTime}</span>;
  return <strong className="car-min">{crossing.minutes}<small> {s.min}</small></strong>;
}

/** Its own reading time, only when it is not the one at the top of the page. */
const ownTime = (crossing: Crossing, shown: string | null | undefined, lang: Lang) => crossing.at && crossing.at !== shown ? readingTime(crossing.at, lang) : undefined;

const Pace = ({ crossing, s }: { crossing: Crossing; s: Strings }) => crossing.pace ? <span className="car-pace" data-pace={crossing.pace}>{s.pace[crossing.pace]} · {s.mph(crossing.mph!)}</span> : null;

function Level({ crossing, name, faster, own, s }: { crossing: Crossing; name: string; faster: boolean; own?: string; s: Strings }) {
  return <li className="car-level">
    <span className="car-level-line"><strong>{name}</strong>{crossing.usual !== undefined && <span className="car-usual">{s.usually(crossing.usual)}</span>}</span>
    <span className="car-level-line"><Time crossing={crossing} s={s} />{faster && <span className="car-faster">{s.faster}</span>}</span>
    {own && <span className="car-usual">{own}</span>}
    <Pace crossing={crossing} s={s} />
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

/** The reports pinned on the photo, in the order of their numbers. */
const pinned = (reports: DriveReport[]) => reports.filter(({ spot }) => spot && insidePhoto(spot));

function Reports({ reports, lang, now, s, pins = [] }: { reports: DriveReport[]; lang: Lang; now: number; s: Strings; pins?: DriveReport[] }) {
  const row = (report: DriveReport) => {
    const what = headline(report, s);
    return <li key={report.id}>
    <div className="car-report-head">{pins.includes(report) && <span className="road-pin">{pins.indexOf(report) + 1}</span>}<span className="car-road">{report.road}</span>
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

/** Driving to or from New York (Jeff, Dec 27, 2026): the GW Bridge and the Lincoln Tunnel side by side, the hours ahead, then what is posted on the way. */
export function CarTab({ api, lang, now, direction, onDirection }: { api: string; lang: Lang; now: number; direction: DriveDirection; onDirection: (way: DriveDirection) => void }) {
  const s = carStrings[lang];
  const [data, refresh, read] = useLatest(api, REFRESH_MS, { keepLast: true });
  const [traffic, lookAgain, looking] = usePolled(direction === 'ToNY' ? api + ROAD_AHEAD_PATH : undefined, isRoadAhead, TRAFFIC_MS, { keepLast: true });
  const road = data && drivingNow(data, direction, now, Math.floor(now / 60_000 + tzOffsetMinutes(now, EASTERN)) % 1440);
  const at = road && (road.upper.at ?? road.lower.at ?? road.lincoln.at ?? road.holland.at), backup = road?.reports.find(report => report.miles);
  const pins = direction === 'ToNY' && road ? pinned(road.reports) : [];
  /** What is posted on the way: under the photo on the way in, in a panel of its own on the way home. */
  const onTheWay = (Heading: 'h2' | 'h3') => road && <>
    <div className="car-head"><Heading id="car-way" className="car-title">{s.onTheWay}</Heading><span className="small muted">{[...new Set(road.reports.length ? road.reports.map(report => report.source) : ['511NJ'])].join(', ')}</span></div>
    {road.reports.length > 0 ? <Reports reports={road.reports} lang={lang} now={now} s={s} pins={pins} /> : !road.reportsUnavailable && !road.reportsCut && <p className="car-clear">{s.clear[direction]}</p>}
    {road.reportsUnavailable && <p className="small muted">{s.reportsDown}</p>}
    {road.reportsCut && <p className="small muted">{s.reportsCut}</p>}
  </>;
  // Also there when the minutes are not: that is when a look at the bridge helps most.
  const cameras = <a className="car-cameras" href={BRIDGE_CAMERAS} target="_blank" rel="noreferrer">
    <strong>{s.cameras}</strong><span className="car-usual">{s.camerasNote}<span aria-hidden="true"> ›</span></span><span className="sr-only"> ({s.camerasTab})</span></a>;
  const ahead = (closures?: Record<RoadSide, boolean>) => <RoadAhead data={traffic} looking={looking === 'reading'} lang={lang} now={now} closures={closures} pins={pins}>{onTheWay('h3')}</RoadAhead>;
  return <div className="car-tab">
    <h1 className="sr-only">{s.title}</h1>
    <div className="dash-panel dash-direction"><div className="dash-direction-buttons" role="group" aria-label={s.directions}>
      {(['ToNY', 'ToNJ'] as const).map(way => <button type="button" key={way} className="dash-dir" aria-pressed={direction === way} onClick={() => onDirection(way)}>
        <span className="dash-dir-label">{way === 'ToNY' ? s.toNY : s.toNJ}</span></button>)}
    </div></div>
    {!road ? <><section className="dash-panel" aria-live="polite">
      <p>{data === null ? s.failed : s.loading}</p>
      {data === null && <button type="button" onClick={refresh}>{s.retry}</button>}
      {cameras}
    </section>
      {data === null && traffic && ahead()}
    </> : <>
      <section className="dash-panel" aria-labelledby="car-now">
        <div className="car-head"><h2 id="car-now" className="dash-title">{s.rightNow}</h2>
          <button type="button" className="link car-refresh" onClick={() => { refresh(); lookAgain(); }}>
            {read === 'reading' ? s.checking : [read === 'failed' && s.checkFailed, at && s.at(readingTime(at, lang))].filter(Boolean).join(' · ')}
            <span aria-hidden="true"> ↻</span><span className="sr-only">. {s.refresh}</span></button></div>
        <div className="car-signs">
          <div className="car-sign"><h3 className="car-sign-name">{s.bridge}</h3>
            <ul className="car-levels" role="list">{(['upper', 'lower'] as const).map(level =>
              <Level key={level} crossing={road[level]} name={s.levels[level]} faster={road.faster === level} own={ownTime(road[level], at, lang)} s={s} />)}</ul></div>
          <div className="car-sign"><h3 className="car-sign-name">{s.lincoln}</h3>
            <div className="car-one"><Time crossing={road.lincoln} s={s} />
            {road.lincoln.usual !== undefined && <span className="car-usual">{s.usually(road.lincoln.usual)}</span>}
            {s.lincolnNote[direction] && <span className="car-usual">{s.lincolnNote[direction]}</span>}
            {ownTime(road.lincoln, at, lang) && <span className="car-usual">{ownTime(road.lincoln, at, lang)}</span>}</div>
            <Pace crossing={road.lincoln} s={s} /></div>
        </div>
        {backup && <button type="button" className="link car-backup" onClick={() => document.getElementById('car-way')?.scrollIntoView({ block: 'start' })}>
          <span className="car-road">{backup.road}</span> {headline(backup, s)}<span aria-hidden="true"> ›</span></button>}
        {cameras}
      </section>
      {direction === 'ToNY' && ahead(road.closuresKnown ? { local: road.lower.closed, express: road.upper.closed } : undefined)}
      <CrossingForecast api={api} lang={lang} now={now} direction={direction} live={{ upper: road.upper, lower: road.lower, lincoln: road.lincoln, holland: road.holland }} />
      {direction === 'ToNJ' && <section className="dash-panel" aria-labelledby="car-way">{onTheWay('h2')}</section>}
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
          <li>
            <strong>{s.holland}</strong>
            <span className="car-tunnel-time"><Time crossing={road.holland} s={s} />{road.holland.usual !== undefined && <span className="small muted">{s.usually(road.holland.usual)}</span>}
              {ownTime(road.holland, at, lang) && <span className="small muted">{ownTime(road.holland, at, lang)}</span>}</span>
            {road.holland.pace && <span className="car-pace" data-pace={road.holland.pace}>{s.pace[road.holland.pace]}</span>}
          </li>
        </ul>
        {road.lincolnReports.length > 0 && <Reports reports={road.lincolnReports} lang={lang} now={now} s={s} />}
      </section>
    </>}
  </div>;
}
