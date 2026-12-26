import { useEffect, useMemo, useState } from 'react';
import { localYmd, parseYmd, tzOffsetMinutes } from '../domain/time';
import { tripLines, tripNotices, tunnelReading } from '../domain/tripNotices';
import type { Dataset } from '../domain/types';
import { crossingLine, readingTime } from './dataFormat';
import { strings, type Lang } from './i18n';
import { tripNoticeStrings } from './tripNoticeStrings';
import { useLatest, type LatestRead } from './useLatest';

const EASTERN = 'America/New_York';
/** Dale's server asks the agencies on its own schedule; reading its answer more often than this would show nothing newer. */
const REFRESH_MS = 5 * 60_000;

const postedDate = (ymd: string, lang: Lang) => {
  const [y, m, d] = parseYmd(ymd);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(lang === 'es' ? 'es-US' : 'en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
};

/**
 * Port Authority's Lincoln Tunnel time, which a tap asks for again (D102). Its reading runs along Route 495 from the
 * Turnpike to New York, so it takes in the helix. Only the rider's own tap shows and says how the check went.
 */
function TunnelLine({ tunnel, lang, refresh, read }: { tunnel: NonNullable<ReturnType<typeof tunnelReading>>; lang: Lang; refresh: () => void; read: LatestRead }) {
  const s = tripNoticeStrings[lang];
  const [tap, setTap] = useState<'none' | 'checking' | 'failed'>('none'), [answer, setAnswer] = useState('');
  const at = s.tunnelAt(readingTime(tunnel.timeStamp as string, lang));
  // A tap is over when its read ends, either way: a failed one stays on the line until a newer read works, and Dale's own later reads say nothing.
  useEffect(() => {
    if (read === 'ok') { setAnswer(tap === 'checking' ? at : ''); setTap('none'); }
    else if (read === 'failed' && tap === 'checking') setTap('failed');
  }, [read]);
  const shown = tap === 'checking' ? s.checking : tap === 'failed' ? s.checkFailed(at) : at;
  // The dot and the last number each stay with the words before them on a narrow phone, and the time is bold (design checks).
  const [before, time, after] = crossingLine({ ...tunnel, crossingDisplayName: s.tunnelName }, lang).replace(' · ', '\u00a0· ').replace(/ (\d+\))$/, '\u00a0$1').split(/(\d[\d,.]* min)/, 3);
  return <>
    <button type="button" className="trip-tunnel" onClick={() => { setTap('checking'); refresh(); }}>
      {before}<strong>{time}</strong>{after}{' '}
      <span className="small muted">{shown}<span aria-hidden="true">{'\u00a0'}↻</span><span className="sr-only">. {s.refresh}</span></span>
    </button>
    <span className="sr-only" role="status">{tap === 'none' ? answer : shown}</span>
  </>;
}

/**
 * Under a saved trip's stop: NJ Transit's posted notices for its lines, and the Lincoln Tunnel's time when the trip uses
 * the Port Authority terminal. Nothing shows when there is nothing to say, and an empty space never means "no notices".
 */
export function TripNotices({ api, ds, lang, now, routeIds, fromStopId, toStopId }: {
  api?: string; ds: Dataset; lang: Lang; now: number; routeIds: readonly string[]; fromStopId: string; toStopId: string;
}) {
  const s = tripNoticeStrings[lang];
  const [data, refresh, read] = useLatest(api, REFRESH_MS, { keepLast: true });
  const routes = routeIds.join(' ');
  const lines = useMemo(() => tripLines(ds, routes ? routes.split(' ') : [], fromStopId, toStopId), [ds, routes, fromStopId, toStopId]);
  if (!data) return null;
  const terminal = (id: string) => ds.stops.find(stop => stop.id === id)?.terminal;
  const toNewYork = terminal(toStopId) === 'PABT';
  const minuteOfDay = Math.floor(now / 60_000 + tzOffsetMinutes(now, EASTERN)) % 1440;
  const tunnel = toNewYork || terminal(fromStopId) === 'PABT' ? tunnelReading(data, toNewYork, now, minuteOfDay) : undefined;
  const notices = tripNotices(data, lines, localYmd(now, EASTERN), now);
  const named = lines.filter(line => notices.some(notice => notice.lines.includes(line)));
  const first = notices[0], detours = notices.filter(notice => notice.detour).length;
  if (!first && !tunnel) return null;
  return <div className="trip-notices">
    {tunnel && <TunnelLine tunnel={tunnel} lang={lang} refresh={refresh} read={read} />}
    {first && <details className="trip-notice-list">
      <summary>{notices.length > 1 ? [s.notices(notices.length), ...(detours ? [s.detours(detours)] : [])].join(', ') : first.detour ? s.detour(named) : s.notice(named)}</summary>
      <ul role="list">{notices.map(notice => <li key={notice.text}>
        {notice.link ? <a className="link" href={notice.link} target="_blank" rel="noreferrer"><span lang="en">{notice.text}</span><span className="sr-only"> ({s.newTab})</span></a>
          : <span lang="en">{notice.text}</span>}
        {notice.posted && <span className="small muted">{s.posted(postedDate(notice.posted, lang))}</span>}
      </li>)}</ul>
      <p className="small muted">{strings[lang].notRealTime}</p>
    </details>}
  </div>;
}
