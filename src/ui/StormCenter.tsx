import { useEffect, useRef, useState } from 'react';
import type { LatestSource } from '../domain/latestReadings';
import { stormCenter, type RoadReport } from '../domain/stormCenter';
import { formatTime12, localYmd, tzOffsetMinutes } from '../domain/time';
import { crossingLine, lastTryFailed, readingAge, readingTime } from './dataFormat';
import { dataStrings } from './dataStrings';
import type { Lang } from './i18n';
import { stormStrings } from './stormStrings';
import { useLatest } from './useLatest';
import './savedData.css';
import './stormCenter.css';

const EASTERN = 'America/New_York';
const REFRESH_MS = 60_000;
const ROAD_LIMIT = 8;
const CROSSINGS = ['lincoln', 'holland', 'upper', 'lower'] as const;
const weekdays = {
  en: new Intl.DateTimeFormat('en-US', { timeZone: EASTERN, weekday: 'short' }),
  es: new Intl.DateTimeFormat('es-US', { timeZone: EASTERN, weekday: 'short' }),
};

function easternTime(at: number, now: number, lang: Lang): string {
  const clock = formatTime12(at, EASTERN, lang);
  return localYmd(at, EASTERN) === localYmd(now, EASTERN) ? clock : `${weekdays[lang].format(at)} ${clock}`;
}

function SourceAge({ source, now, lang }: { source?: LatestSource; now: number; lang: Lang }) {
  const s = dataStrings[lang];
  return <>
    {source && lastTryFailed(source) && <><strong>{s.failed}</strong> · </>}
    {source && Number.isFinite(source.receivedAt) ? readingAge(source, now, lang) : s.noReading}
  </>;
}

function RoadRows({ items, now, lang }: { items: RoadReport[]; now: number; lang: Lang }) {
  const s = stormStrings[lang];
  return items.map(report => <li key={JSON.stringify([report.title, report.description])}>
    <strong lang="en">{report.title.replace(/\s+:/g, ':')}</strong>
    {report.description && <p lang="en">{report.description}</p>}
    <p className="small muted">{report.posted === undefined ? s.postingTimeUnavailable
      : <time dateTime={new Date(report.posted).toISOString()}>{s.posted(easternTime(report.posted, now, lang))}</time>}</p>
  </li>);
}

export function StormCenter({ api, lang, now }: { api: string; lang: Lang; now: number }) {
  const s = stormStrings[lang], labels = dataStrings[lang];
  const heading = useRef<HTMLHeadingElement>(null);
  const [data, retry] = useLatest(api, REFRESH_MS, { keepLast: true });
  const [showAll, setShowAll] = useState(false);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);

  const minuteOfDay = Math.floor(now / 60_000 + tzOffsetMinutes(now, EASTERN)) % 1440;
  const storm = data ? stormCenter(data, now, minuteOfDay) : undefined;
  // Port Authority stamps all its readings at once, so one time can stand for the whole list.
  const times = new Set(storm?.crossings.items.flatMap(({ item }) => item ? [item.timeStamp] : []));
  const only = times.size === 1 ? [...times][0] : undefined, sharedTime = typeof only === 'string' ? only : undefined;
  // Both road lists come from 511NJ; the older check is the honest age for the pair.
  const roadSource = storm?.roads.sources.map(reading => reading.source)
    .reduce((older, next) => (next?.receivedAt ?? 0) < (older?.receivedAt ?? 0) ? next : older);
  return <section className="saved-data storm-center">
    <h1 tabIndex={-1} ref={heading}>{s.title}</h1>
    {data === undefined ? <p role="status">{s.loading}</p> : !storm ? <div className="card">
      <p role="status">{s.unavailable}</p>
      <button type="button" onClick={retry}>{labels.retry}</button>
    </div> : <>
      <section className="card saved-data-group">
        <h2>{s.weather}</h2>
        <p className="small muted">{labels.nws} · <SourceAge source={storm.weather.source} now={now} lang={lang} /></p>
        {storm.weather.state !== 'current' ? <p>{s.unavailable}</p> : <>
          {storm.weather.items.length > 0 ? <ul className="saved-data-items storm-items" role="list">
            {storm.weather.items.map(alert => <li key={alert.event} className={alert.severity === 'Extreme' || alert.severity === 'Severe' ? 'storm-urgent' : undefined}>
              <strong><span lang="en">{alert.event}</span>{(alert.severity === 'Extreme' || alert.severity === 'Severe') && ` · ${s[alert.severity]}`}</strong>
              {alert.counties.length > 0 && <p>{alert.counties.join(', ')}</p>}
              {alert.areaCut && <p>{s.areaCut}</p>}
              {alert.expires !== undefined && <p><time dateTime={new Date(alert.expires).toISOString()}>
                {s.until(easternTime(alert.expires, now, lang), alert.count)}
              </time></p>}
            </li>)}
          </ul> : !storm.weather.source?.omitted && <p>{s.noAlerts}</p>}
          {!!storm.weather.source?.omitted && <p className="small muted">{labels.omitted(storm.weather.source.omitted)}</p>}
        </>}
      </section>
      <section className="card saved-data-group">
        <h2>{s.crossings}</h2>
        <p className="small muted">Port Authority · {sharedTime && storm.crossings.source && !lastTryFailed(storm.crossings.source)
          ? s.readingsFrom(readingTime(sharedTime, lang)) : <>
            <SourceAge source={storm.crossings.source} now={now} lang={lang} />
            {sharedTime && <> · {s.readingsFrom(readingTime(sharedTime, lang))}</>}
          </>}</p>
        {storm.crossings.state !== 'current' && <p>{s.unavailable}</p>}
        <ul className="saved-data-items storm-items" role="list">
          {CROSSINGS.map(id => <li key={id}>
            <strong>{s.facilities[id]}</strong>
            {storm.crossings.items.filter(row => row.id === id).map(({ direction, item }) => <p key={direction}>
              {crossingLine({ ...item, crossingDisplayName: '', facilityModifier: '', travelDirection: direction }, lang)}
              {!sharedTime && typeof item?.timeStamp === 'string' && <span className="small muted"> · {readingTime(item.timeStamp, lang)}</span>}
            </p>)}
          </li>)}
        </ul>
      </section>
      <section className="card saved-data-group">
        <h2>{s.roads}</h2>
        <p className="small muted">511NJ · <SourceAge source={roadSource} now={now} lang={lang} /></p>
        {storm.roads.state !== 'current' ? <p>{s.unavailable}</p> : <>
          {storm.roads.sources.some(reading => reading.state !== 'current') ? <p>{s.someRoadsUnavailable}</p>
            : !storm.roads.items.length && !storm.roads.omitted && <p>{s.noRoads}</p>}
          {storm.roads.items.length > 0 && <ul className="saved-data-items storm-items" role="list">
            <RoadRows items={storm.roads.items.slice(0, ROAD_LIMIT)} now={now} lang={lang} />
          </ul>}
          {storm.roads.items.length > ROAD_LIMIT && <>
            <button type="button" className="ghost" aria-expanded={showAll} aria-controls="storm-more-roads" onClick={() => setShowAll(value => !value)}>
              {showAll ? s.showLess : s.showAll(storm.roads.items.length)}
            </button>
            <ul className="saved-data-items storm-items" role="list" id="storm-more-roads" hidden={!showAll}>
              {showAll && <RoadRows items={storm.roads.items.slice(ROAD_LIMIT)} now={now} lang={lang} />}
            </ul>
          </>}
        </>}
        {storm.roads.omitted && <p className="small muted">{s.roadsOmitted}</p>}
      </section>
    </>}
  </section>;
}
