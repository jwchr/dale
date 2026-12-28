import { useMemo } from 'react';
import { localYmd, parseYmd } from '../domain/time';
import { tripLines, tripNotices } from '../domain/tripNotices';
import type { Dataset } from '../domain/types';
import { strings, type Lang } from './i18n';
import { tripNoticeStrings } from './tripNoticeStrings';
import { useLatest } from './useLatest';

const EASTERN = 'America/New_York';
/** Dale's server asks the agencies on its own schedule; reading its answer more often than this would show nothing newer. */
const REFRESH_MS = 5 * 60_000;

const postedDate = (ymd: string, lang: Lang) => {
  const [y, m, d] = parseYmd(ymd);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(lang === 'es' ? 'es-US' : 'en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
};

/**
 * Under a saved trip's stop: NJ Transit's posted notices for its lines. The tunnel's time moved to the Car tab (Jeff,
 * Dec 27, 2026). Nothing shows when there is nothing to say, and an empty space never means "no notices".
 */
export function TripNotices({ api, ds, lang, now, routeIds, fromStopId, toStopId }: {
  api?: string; ds: Dataset; lang: Lang; now: number; routeIds: readonly string[]; fromStopId: string; toStopId: string;
}) {
  const s = tripNoticeStrings[lang];
  const [data] = useLatest(api, REFRESH_MS, { keepLast: true });
  const routes = routeIds.join(' ');
  const lines = useMemo(() => tripLines(ds, routes ? routes.split(' ') : [], fromStopId, toStopId), [ds, routes, fromStopId, toStopId]);
  if (!data) return null;
  const notices = tripNotices(data, lines, localYmd(now, EASTERN), now);
  const named = lines.filter(line => notices.some(notice => notice.lines.includes(line)));
  const first = notices[0], detours = notices.filter(notice => notice.detour).length;
  if (!first) return null;
  return <div className="trip-notices">
    <details className="trip-notice-list">
      <summary>{notices.length > 1 ? [s.notices(notices.length), ...(detours ? [s.detours(detours)] : [])].join(', ') : first.detour ? s.detour(named) : s.notice(named)}</summary>
      <ul role="list">{notices.map(notice => <li key={notice.text}>
        {notice.link ? <a className="link" href={notice.link} target="_blank" rel="noreferrer"><span lang="en">{notice.text}</span><span className="sr-only"> ({s.newTab})</span></a>
          : <span lang="en">{notice.text}</span>}
        {notice.posted && <span className="small muted">{s.posted(postedDate(notice.posted, lang))}</span>}
      </li>)}</ul>
      <p className="small muted">{strings[lang].notRealTime}</p>
    </details>
  </div>;
}
