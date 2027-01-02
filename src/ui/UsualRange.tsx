import { useEffect, useMemo, useState } from 'react';
import { confidenceKeyFor, type ConfidenceAnswer, type ConfidenceKey } from '../domain/arrivalConfidence';
import { usualDelay, usualRange } from '../domain/onTime';
import { dropIndex } from '../domain/place';
import { tripStopTimes } from '../domain/schedule';
import { formatTime12, formatTime12Range } from '../domain/time';
import type { Dataset, Departure } from '../domain/types';
import { loadArrivalConfidence } from '../data/arrivalConfidence';
import { howSureStrings } from './howSureStrings';
import { strings, type Lang } from './i18n';

/** "Nov 3, 2026" / "3 nov 2026" for a YYYY-MM-DD service date. */
function serviceDay(iso: string, lang: Lang) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(Date.UTC(y!, m! - 1, d!));
}

/** The measured past of one bus at one stop. Undefined until it is known, or when there is none. */
function useHistory(ds: Dataset, dep: Pick<Departure, 'tripId' | 'serviceDate' | 'route' | 'pattern' | 'stopIndex'>, api: string): { key: ConfidenceKey; answer: ConfidenceAnswer } | undefined {
  const { tripId, serviceDate, route, pattern, stopIndex } = dep;
  const key = useMemo(() => confidenceKeyFor(ds, { tripId, serviceDate, route, pattern, stopIndex }),
    [ds, tripId, serviceDate, route, pattern, stopIndex]);
  const [history, setHistory] = useState<{ api: string; key: ConfidenceKey; answer?: ConfidenceAnswer }>();
  useEffect(() => {
    if (!key) return;
    let active = true;
    void loadArrivalConfidence(api, key, serviceDate).then(result => {
      if (active) setHistory({ api, key, ...(result.state === 'answer' ? { answer: result.answer } : {}) });
    });
    return () => { active = false; };
  }, [api, key, serviceDate]);
  return history?.answer && history.key === key && history.api === api ? { key: history.key, answer: history.answer } : undefined;
}

/**
 * When this bus usually gets to Port Authority: the middle one of its measured days, not the timetable (Jeff, Jan 1, 2027). It stays
 * beside NJ Transit's own time for today, which does not see the wait at the tunnel coming, but not once today's bus is due no sooner.
 */
export function UsualArrival({ ds, dep, toStopId, today, api, lang }: { ds: Dataset; dep: Departure; toStopId: string; today?: number | undefined; api: string; lang: Lang }) {
  const stopIndex = dropIndex(ds, dep.pattern, toStopId, dep.stopIndex + 1);
  const history = useHistory(ds, { ...dep, stopIndex }, api), usual = history && usualDelay(history.answer);
  const scheduled = tripStopTimes(ds, dep)[stopIndex]?.at;
  if (!usual || scheduled === undefined) return null;
  const at = scheduled + usual.minutes * 60_000;
  if (today !== undefined && today >= at) return null;
  const t = strings[lang].onTime;
  return <span className="dep-usual dep-usual-arrival">{t.usualArrival(usual.orMore)} <strong>{formatTime12(at, ds.meta.timezone, lang).replace(/ /g, '\u00a0')}</strong>
    <span className="sr-only"> {t.basis(usual.days, serviceDay(usual.first, lang), serviceDay(usual.last, lang))}</span></span>;
}

export function UsualRange({ ds, dep, api, lang }: { ds: Dataset; dep: Departure; api: string; lang: Lang }) {
  const history = useHistory(ds, dep, api), range = history && usualRange(history.answer);
  if (!range) return null;
  const { key } = history, { fromMinute, toMinute, days, first, last, scheduledDays } = range;
  const { from, to } = formatTime12Range(dep.departs + fromMinute * 60_000, dep.departs + toMinute * 60_000, ds.meta.timezone, lang);
  const t = strings[lang].onTime, sure = howSureStrings[lang];
  // Keep each clock time on one line ("5:26 p. m." must not break before "p. m.").
  const keep = (text: string) => text.replace(/ /g, '\u00a0');
  // Source and the measured dates travel with the range (hover text and screen readers), as every estimate must.
  const basis = t.basis(days, serviceDay(first, lang), serviceDay(last, lang)) + (scheduledDays ? ` ${sure.scheduledDays(scheduledDays.measured, scheduledDays.scheduled, sure.days[key.dayType])}` : '');
  return <span className="dep-usual" title={basis}>{t.usual(keep(from), keep(to))}<span className="sr-only"> {basis}</span></span>;
}
