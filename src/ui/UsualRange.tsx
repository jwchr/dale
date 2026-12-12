import { useEffect, useMemo, useState } from 'react';
import { confidenceKeyFor, type ConfidenceKey } from '../domain/arrivalConfidence';
import { usualRange } from '../domain/onTime';
import { formatTime12Range } from '../domain/time';
import type { Dataset, Departure } from '../domain/types';
import { loadArrivalConfidence } from '../data/arrivalConfidence';
import { strings, type Lang } from './i18n';

export function UsualRange({ ds, dep, api, lang }: { ds: Dataset; dep: Departure; api: string; lang: Lang }) {
  const { tripId, serviceDate, route, pattern, stopIndex } = dep;
  const key = useMemo(() => confidenceKeyFor(ds, { tripId, serviceDate, route, pattern, stopIndex }),
    [ds, tripId, serviceDate, route, pattern, stopIndex]);
  const [history, setHistory] = useState<{ api: string; key: ConfidenceKey; range: ReturnType<typeof usualRange> }>();
  useEffect(() => {
    if (!key) return;
    let active = true;
    void loadArrivalConfidence(api, key).then(result => {
      if (active) setHistory({ api, key, range: result.state === 'answer' ? usualRange(result.answer) : undefined });
    });
    return () => { active = false; };
  }, [api, key]);

  if (!history?.range || history.key !== key || history.api !== api) return null;
  const { fromMinute, toMinute, days } = history.range;
  const { from, to } = formatTime12Range(dep.departs + fromMinute * 60_000, dep.departs + toMinute * 60_000, ds.meta.timezone, lang);
  const t = strings[lang].onTime;
  // Keep each clock time on one line ("5:26 p. m." must not break before "p. m.").
  const keep = (text: string) => text.replace(/ /g, '\u00a0');
  return <span className="dep-usual" title={t.days(days)}>{t.usual(keep(from), keep(to))}</span>;
}
