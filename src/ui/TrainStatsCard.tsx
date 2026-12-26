import { useId, useState } from 'react';
import { railLineByCode } from '../domain/railLines';
import { isCalendarYesterday, trainLineTotal, trainOnTimePercent, type TrainPercentile, type TrainStats } from '../domain/stats';
import { strings, type Lang } from './i18n';

export function TrainStatsCard({ data, lang, now, formatDate, formatWeekday }: {
  data: TrainStats; lang: Lang; now: number;
  formatDate: (date: string) => string; formatWeekday: (date: string) => string;
}) {
  const [weekly, setWeekly] = useState(false);
  const id = useId();
  const s = strings[lang].stats, t = s.trains;
  const locale = lang === 'es' ? 'es-US' : 'en-US';
  const number = (n: number) => n.toLocaleString(locale);
  const window = weekly ? data.week : data.yesterday;
  const lines = [...window.lines].sort((a, b) => trainLineTotal(b) - trainLineTotal(a));
  const date = data.yesterday.date;
  const labels = [t.onTime, t.typical, t.nineInTen];
  const delay = (minutes: Exclude<TrainPercentile, null>, upper: boolean) => {
    if (minutes === 'early') return t.early;
    if (minutes === 'over') return t.over;
    if (upper) return t.within(number(minutes));
    return minutes === 0 ? t.underOne : t.minutes(number(minutes));
  };
  const coverage = weekly ? [
    data.week.countedDays < 7 && t.countedDays(number(data.week.countedDays)),
    data.week.partial > 0 && t.partialDays(data.week.partial, number(data.week.partial)),
  ] : [data.yesterday.partial && t.partialDay];
  const reported = window.unknownLine + lines.reduce((sum, row) => sum + trainLineTotal(row), 0);

  return <section className="card sm-section sm-trains" aria-labelledby={id}>
    <h3 id={id}>{t.title}</h3>
    <div className="choice-list sm-switch" role="group" aria-label={t.period}>
      <button className="chip" aria-pressed={!weekly} onClick={() => setWeekly(false)}>
        {isCalendarYesterday(date, now) ? t.yesterday : formatWeekday(date)}
      </button>
      <button className="chip" aria-pressed={weekly} onClick={() => setWeekly(true)}>{t.week}</button>
    </div>
    {lines.length > 0 && <div className="sm-train-grid sm-train-head" aria-hidden="true">
      {labels.map(label => <span key={label}>{label}</span>)}
    </div>}
    {lines.map(line => {
      const rail = railLineByCode(line.line)!;
      const metrics = line.onTimeShare !== null && line.median !== null && line.nineInTen !== null
        ? [t.percent(number(trainOnTimePercent(line.onTimeShare))), delay(line.median, false), delay(line.nineInTen, true)] : null;
      const breakdown = [
        line.measured > 0 && t.measured(number(line.measured)),
        line.notMeasured > 0 && t.notMeasured(number(line.notMeasured)),
        line.cutShort > 0 && t.cutShort(number(line.cutShort)),
        line.canceled > 0 && t.canceled(number(line.canceled)),
        weekly && line.knownDays < line.allDays && t.knownDays(number(line.knownDays), number(line.allDays)),
        !metrics && (line.zeroOnly ? t.zeroOnly : t.noMeasure),
      ].filter(Boolean).join(' · ');
      return <details className="sm-train-row" key={line.line}>
        <summary className="sm-train-grid">
          <span className="sm-train-name"><span className="sm-train-dot" aria-hidden="true" style={{ backgroundColor: rail.color }} />
            <span>{rail.name.replace(/( Rail)? Line$/, '')}</span></span>
          {metrics ? metrics.map((value, i) => <span className="sm-train-metric" key={labels[i]}>
            <span className="sm-train-metric-label">{labels[i]} </span><span>{value}</span>
          </span>) : <span className="sm-train-unknown">{t.unknown}</span>}
        </summary>
        <p className="small muted sm-train-breakdown">{breakdown}</p>
      </details>;
    })}
    <p className="small muted">{[
      t.reported(reported, number(reported)), window.unknownLine > 0 && t.unknownLine(number(window.unknownLine)), ...coverage,
    ].filter(Boolean).join(' · ')}</p>
    <p className="sm-src">{t.source} · {s.through(formatDate(date))}</p>
  </section>;
}
