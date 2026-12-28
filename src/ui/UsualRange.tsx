import { useEffect, useMemo, useState } from 'react';
import { confidenceKeyFor, type ConfidenceKey } from '../domain/arrivalConfidence';
import { usualRange } from '../domain/onTime';
import { formatTime12Range } from '../domain/time';
import type { Dataset, Departure } from '../domain/types';
import { loadArrivalConfidence } from '../data/arrivalConfidence';
import { howSureStrings } from './howSureStrings';
import { strings, type Lang } from './i18n';

/** "Nov 3, 2026" / "3 nov 2026" for a YYYY-MM-DD service date. */
function serviceDay(iso: string, lang: Lang) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(Date.UTC(y!, m! - 1, d!));
}

export function UsualRange({ ds, dep, api, lang }: { ds: Dataset; dep: Departure; api: string; lang: Lang }) {
  const { tripId, serviceDate, route, pattern, stopIndex } = dep;
  const key = useMemo(() => confidenceKeyFor(ds, { tripId, serviceDate, route, pattern, stopIndex }),
    [ds, tripId, serviceDate, route, pattern, stopIndex]);
  const [history, setHistory] = useState<{ api: string; key: ConfidenceKey; range: ReturnType<typeof usualRange> }>();
  useEffect(() => {
    if (!key) return;
    let active = true;
    void loadArrivalConfidence(api, key, serviceDate).then(result => {
      if (active) setHistory({ api, key, range: result.state === 'answer' ? usualRange(result.answer) : undefined });
    });
    return () => { active = false; };
  }, [api, key, serviceDate]);

  if (!history?.range || history.key !== key || history.api !== api) return null;
  const { fromMinute, toMinute, days, first, last, scheduledDays } = history.range;
  const { from, to } = formatTime12Range(dep.departs + fromMinute * 60_000, dep.departs + toMinute * 60_000, ds.meta.timezone, lang);
  const t = strings[lang].onTime, sure = howSureStrings[lang];
  // Keep each clock time on one line ("5:26 p. m." must not break before "p. m.").
  const keep = (text: string) => text.replace(/ /g, '\u00a0');
  // Source and the measured dates travel with the range (hover text and screen readers), as every estimate must.
  const basis = t.basis(days, serviceDay(first, lang), serviceDay(last, lang)) + (scheduledDays ? ` ${sure.scheduledDays(scheduledDays.measured, scheduledDays.scheduled, sure.days[key!.dayType])}` : '');
  return <span className="dep-usual" title={basis}>{t.usual(keep(from), keep(to))}<span className="sr-only"> {basis}</span></span>;
}
