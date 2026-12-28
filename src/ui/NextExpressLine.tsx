import { routeNumber } from '../domain/routeDisplay';
import type { DepartureEvidence } from '../domain/liveDepartures';
import type { Departure } from '../domain/types';
import { lateArrival } from '../domain/onTime';
import { LiveIndicator } from './LiveIndicator';
import { nextExpressTime } from './nextExpressTime';
import { formatTime12 } from '../domain/time';
import type { Lang, Strings } from './i18n';

/** "Next express 165 7:40 AM, in the city 8:20 AM": one small line, never a card (Jeff, Dec 28, 2026). */
export function NextExpressLine({ ctx, dep, live, arrives: planned, toCity, showAge }: {
  ctx: { now: number; tz: string; lang: Lang; t: Strings }; dep: Departure; live: DepartureEvidence | undefined;
  arrives: { at: number; estimated: boolean } | undefined; toCity: boolean;
  /** The Dashboard's Live pill shows the source and age of every live time under it; the other cards have no pill. */
  showAge: boolean;
}) {
  const { t, now, tz, lang } = ctx, boards = live?.boarding, lands = live?.arrival;
  const arrives = lateArrival(planned, dep.departs, boards?.at);
  const guess = <><span aria-hidden="true">~</span><span className="sr-only">{t.estimatedWord} </span></>;
  const liveMark = <><LiveIndicator live /><span className="sr-only">{t.dash.live} </span></>;
  const heard = Math.min(...[boards?.observedAt, lands?.observedAt].filter((at): at is number => at !== undefined));
  return <p className="next-express" data-testid="next-express">
    <span>{t.nextExpress}</span> <span className="express-mini">{routeNumber(dep.route.shortName)}</span>{' '}
    <span className="express-time">{boards ? liveMark : dep.estimated && guess}<strong>{nextExpressTime(boards?.at ?? dep.departs, now, tz, lang)}</strong>{(lands ?? arrives) && ','}</span>{' '}
    {(lands ?? arrives) && <span className="express-time">{toCity ? t.inTheCity : t.arrives} {lands ? liveMark : arrives!.estimated && guess}<strong>{formatTime12((lands ?? arrives)!.at, tz, lang)}</strong></span>}
    {Number.isFinite(heard) && <> <span className={showAge ? 'muted' : 'sr-only'}>{t.live.rows.sourceAge(Math.max(0, Math.floor((now - heard) / 1000)))}</span></>}
  </p>;
}
