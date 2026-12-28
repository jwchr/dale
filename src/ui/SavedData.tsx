import { useEffect, useRef } from 'react';
import { agencyRssLink, alertPostedAt, LATEST_GROUPS, type LatestItem, type LatestSource } from '../domain/latestReadings';
import { crossingLine, lastTryFailed, readingAge, readingTime } from './dataFormat';
import { dataStrings, forecastPlaces } from './dataStrings';
import { strings, type Lang } from './i18n';
import { useLatest } from './useLatest';
import './savedData.css';

const REFRESH_MS = 60_000;
const titleKeys = ['title', 'subject', 'event', 'headsign', 'textdescription', 'shortforecast'];
const proseKeys = ['description', 'message', 'sentmessage', 'headline', ...titleKeys];
const timeKeys = ['senttime', 'startdate', 'updateddate', 'lastupdated', 'pubdate', 'effective', 'expires', 'timestamp', 'starttime'];

function sourceName(name: string, lang: Lang): string {
  const s = dataStrings[lang];
  const [kind, place] = name.split('/');
  if (kind === 'nws-observation' && place) return s.station(place);
  if (kind === 'nws-forecast' && place) return s.forecast(forecastPlaces[place] ?? place);
  return Object.hasOwn(s.sources, name) ? s.sources[name as keyof typeof s.sources] : name;
}

function agencyName(source: LatestSource, lang: Lang): string {
  return source.group === 'weather' ? dataStrings[lang].nws : source.agency;
}

function SourceAge({ source, now, lang }: { source: LatestSource; now: number; lang: Lang }) {
  // Each phrase stays on one line so a narrow screen never strands a single word (design check).
  const age = <span className="nowrap">{readingAge(source, now, lang)}</span>;
  if (!lastTryFailed(source)) return age;
  return <><span className="nowrap saved-data-failed">{dataStrings[lang].failed}</span>{source.receivedAt !== undefined && <> · {age}</>}</>;
}

export function SavedData({ api, lang, name, now, onOpen }: {
  api?: string; lang: Lang; name?: string; now: number; onOpen: (name: string) => void;
}) {
  const s = dataStrings[lang], heading = useRef<HTMLHeadingElement>(null);
  const [data, retry] = useLatest(api, REFRESH_MS, { page: name });
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [name]);

  const source = name ? data?.sources.find(entry => entry.name === name) : undefined;
  return <section className="saved-data">
    <h1 tabIndex={-1} ref={heading}>{name ? sourceName(name, lang) : s.title}</h1>
    {(!api || data === null || (name && data && !source)) ? <div className="card">
      <p role="status">{s.unavailable}</p>
      <button type="button" onClick={retry}>{s.retry}</button>
    </div> : data === undefined ? <p role="status">{s.loading}</p> : source ? <>
      <p className="muted">{agencyName(source, lang)} · <SourceAge source={source} now={now} lang={lang} /></p>
      {source.group === 'transit-notices' && <p className="small muted">{strings[lang].notRealTime}</p>}
      {s.agencyText && source.items.length > 0 && <p className="small muted">{s.agencyText}</p>}
      {source.items.length ? <ul className="saved-data-items" role="list">
        {source.items.map((item, index) => <li className="card" key={index}>
          {name === 'crossingTimes' ? <>{crossingLine(item, lang)}
            {(typeof item.timeStamp === 'string' || typeof item.timeStamp === 'number') && <p className="small muted">{readingTime(item.timeStamp, lang)}</p>}
            {typeof item.infomationalText === 'string' && <p lang="en">{item.infomationalText}</p>}
          </> : <DataItem item={item} lang={lang} forecast={source.name.startsWith('nws-forecast/')} />}
        </li>)}
      </ul> : source.receivedAt !== undefined && !source.omitted && <p className="muted">{s.empty}</p>}
      {!!source.omitted && <p className="small muted">{s.omitted(source.omitted)}</p>}
    </> : LATEST_GROUPS.map(group => <section className="card saved-data-group" key={group}>
      <h2>{s.groups[group]}</h2>
      <ul className="saved-data-items" role="list">
        {data.sources.filter(entry => entry.group === group).map(entry => <li key={entry.name}>
          <button type="button" className="tab-row saved-data-row" onClick={() => onOpen(entry.name)}>
            <span>
              <strong>{sourceName(entry.name, lang)}</strong>
              <span className="small muted">{agencyName(entry, lang)} · <SourceAge source={entry} now={now} lang={lang} />
                {/* A feed that has never answered has no reading to count; "0 items" would look like a quiet feed. */}
                {entry.receivedAt !== undefined && <> · <span className="nowrap">{s.count(entry.items.length + (entry.omitted ?? 0))}</span></>}</span>
            </span>
          </button>
        </li>)}
      </ul>
    </section>)}
  </section>;
}

function DataItem({ item, lang, forecast }: { item: LatestItem; lang: Lang; forecast: boolean }) {
  const s = dataStrings[lang];
  const fields = Object.entries(item).map(([key, value]) => [key.toLowerCase(), value] as const);
  const title = titleKeys.map(key => fields.find(([field]) => key === field)).find(Boolean);
  const link = typeof item.link === 'string' ? agencyRssLink(item.link) : undefined;
  // An alert's date and clock are one moment in UTC, so they show as one Eastern time.
  const posted = alertPostedAt(item);
  const details = fields.filter(([key]) => Object.hasOwn(s.fields, key) && !(posted && key === 'sentdate'));

  return <>
    {title && <h2 lang="en">{title[1]}</h2>}
    {fields.filter(field => field !== title && proseKeys.includes(field[0])).map(([key, value], index) =>
      <p key={key + index} lang="en">{value}</p>)}
    {details.length > 0 && <dl>{details.map(([key, value], index) => {
      const label = s.fields[key as keyof typeof s.fields];
      const display = typeof value === 'boolean' ? '' : timeKeys.includes(key) ? readingTime(posted && key === 'senttime' ? posted : value, lang)
        : key === 'temperature' ? `${value}°${forecast ? item.temperatureUnit ?? '' : 'C'}`
        : key === 'windspeed' ? `${value} km/h` : key === 'visibility' ? `${value} m`
        : key === 'probabilityofprecipitation' ? `${value}%` : value;
      return <div key={key + index}><dt>{label}</dt><dd>{display}</dd></div>;
    })}</dl>}
    {link && <a className="link" href={link} rel="noreferrer"
      aria-label={title ? `${s.openLink} · ${title[1]}` : undefined}>{s.openLink}</a>}
  </>;
}
