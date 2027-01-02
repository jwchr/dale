import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { STATS_PATH, STATS_REGIONS, STATS_ROUTES, STATS_ESTIMATES_ACCEPT, STATS_ZONE, YESTERDAY_ROUTES, isCalendarYesterday, parseStats, statsClock, type StatsResponse, type YesterdayRouteId } from '../domain/stats';
import { formatTime12 } from '../domain/time';
import { TerminalLate } from './TerminalLate';
import { EstimateScore } from './EstimateScore';
import { strings, type Lang } from './i18n';
import { TrainStatsCard } from './TrainStatsCard';
import './stats.css';

const CHART_REGIONS = ['nj', 'north', 'bergen'] as const;
const REFRESH_MS = 60_000;

export function Stats({ api, lang, now, page }: { api: string; lang: Lang; now: number; page?: boolean }) {
  const Title = page ? 'h1' : 'h2'; // the page's own heading when Stats is a page
  const [region, setRegion] = useState<typeof CHART_REGIONS[number]>('nj');
  const [route, setRoute] = useState<YesterdayRouteId>('165');
  const [response, setResponse] = useState<StatsResponse | null>();
  const s = strings[lang].stats;
  useEffect(() => {
    let refresh: ReturnType<typeof setTimeout> | undefined;
    let active: AbortController | undefined;
    async function load() {
      if (document.visibilityState === 'hidden') return;
      const ctrl = new AbortController();
      active = ctrl;
      const deadline = setTimeout(() => ctrl.abort(), 10_000);
      try {
        // Not yet STATS_TERMINAL_ACCEPT: a server that does not know a profile answers with the bus numbers alone, so the page asks for
        // the Port Authority times only once the server that knows them is live (the change right after this one).
        const result = await fetch(api + STATS_PATH, { signal: ctrl.signal, headers: { accept: STATS_ESTIMATES_ACCEPT } });
        const body = result.ok ? parseStats(await result.json()) : null;
        if (active !== ctrl) return;
        // A failed refresh keeps the last good numbers; the source-age warning shows once they are old.
        setResponse(prev => result.status === 404 ? { statsVersion: 1, state: 'off' } : body ?? prev ?? null);
        // When 165T drops out, the chosen chip falls back to 165 for good, so it does not jump back if 165T returns.
        if (body && !('state' in body) && !body.yesterday?.routes['165T']) setRoute(r => r === '165T' ? '165' : r);
      } catch {
        if (active === ctrl) setResponse(prev => prev ?? null);
      } finally {
        clearTimeout(deadline);
        if (active === ctrl) {
          active = undefined;
          refresh = setTimeout(load, REFRESH_MS);
        }
      }
    }
    const stopPolling = () => {
      clearTimeout(refresh);
      active?.abort();
      active = undefined;
    };
    const onVisibility = () => {
      stopPolling();
      void load();
    };
    document.addEventListener('visibilitychange', onVisibility);
    onVisibility();
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      stopPolling();
    };
  }, [api]);
  // Start the hour chart at its right end, so the latest hour shows first on a narrow phone.
  const chartScroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = chartScroll.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [response, region]);

  if (!response || 'state' in response) return <div className="stats">
    <Title>{s.title}</Title>
    <p role="status">{response === undefined ? s.loading : response ? s.off : s.unavailable}</p>
  </div>;

  const data = response;
  const locale = lang === 'es' ? 'es-US' : 'en-US';
  const n = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 1 });
  const date = (day: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(day + 'T00:00:00Z')).replace(/ /g, '\u00a0');
  const time = (at: number) => formatTime12(at, STATS_ZONE, lang);
  const value = (count: number | null | undefined, unit?: string) => count == null
    ? <span className="sm-missing">{s.unavailable}</span> : <>{n(count)}{unit && <small> {unit}</small>}</>;
  const weekday = (day: string) => new Intl.DateTimeFormat(locale, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(day + 'T00:00:00Z'));
  const age = (at: number) => s.updated(Math.max(0, Math.floor((now - at) / 60_000)));
  const source = (label: string, freshness?: string) => <p className="sm-src">{label}{freshness && <> · {freshness}</>}</p>;
  const gps = source(s.gps, age(data.sourceAt));
  const lastBucket = statsClock(data.sourceAt).bucket;
  const chart = data.regions[region]?.hourly.slice(2, lastBucket + 1) ?? [];
  const max = Math.max(-1, ...chart.map(v => v ?? -1));
  const peakIndex = chart.indexOf(max);
  const hour = (index: number) => (index + 5) % 24;
  // Hour labels come from the same Intl data as formatTime12, so "8 a.m." matches "8:14 a.m." on every device.
  const clock = new Intl.DateTimeFormat(locale, { hour: 'numeric', hour12: true, timeZone: 'UTC' });
  const clockHour = (h: number) => clock.format(Date.UTC(2026, 0, 1, h)).replace(/[\u202f\u00a0]/g, ' ');
  const period = (h: number) => clock.formatToParts(Date.UTC(2026, 0, 1, h)).find(part => part.type === 'dayPeriod')?.value ?? '';
  const hourLabel = (index: number) => clockHour(hour(index));
  const peak = data.regions.nj?.peak;
  // 165T (a 165 short turn) gets a chip only on days it has data. If a refresh drops the chosen chip, show 165.
  const yRoutes = YESTERDAY_ROUTES.filter(key => key !== '165T' || data.yesterday?.routes[key]);
  const shownRoute = yRoutes.includes(route) ? route : '165';
  const y = data.yesterday?.routes[shownRoute];
  const lateRate = (group: NonNullable<typeof y>['rush']) => group.runsChecked ? 100 * group.late5 / group.runsChecked : null;
  const rush = y && lateRate(y.rush), other = y && lateRate(y.normal);
  const pct = (v: number | null | undefined) => v == null ? s.unavailable : `${n(v)}%`;
  const ghost = data.ghost, week = ghost?.week;
  const weekNumbers = week && [week.scheduled, week.moved, week.gpsNotMoved, week.boardNoGps, week.neither];
  const records = data.records;
  const old = now - data.sourceAt > 300_000;
  const unavailable = <p className="small muted">{s.unavailable}</p>;
  const gapText = data.gaps.slice(0, 3).map(gap => s.range(time(gap.from), time(gap.to))).join(', ')
    + (data.gaps.length > 3 ? ' ' + s.more(data.gaps.length - 3) : '');

  return <div className="stats">
    <Title>{s.title}</Title>
    <p className="muted">{s.intro}</p>
    {old && <p className="status-line" data-level="warn" role="status">{s.stale}</p>}
    {data.gaps.length > 0 && <p className="status-line" data-level="warn">{s.partialDay(gapText)}</p>}
    {statsClock(now).day !== data.serviceDay && <p className="small muted">{s.day(date(data.serviceDay))}</p>}

    <section className="card sm-section">
      <div className="sm-head"><h3>{s.nowTitle}</h3><span className="small muted">{s.asOf(time(data.sourceAt))}</span></div>
      <div className="sm-tiles">
        {STATS_REGIONS.map(key => <div key={key} className={`sm-tile${key === 'lines' ? ' sm-tile-mine' : ''}`}>
          <p className="sm-big">{value(data.regions[key]?.now)}</p>
          {data.regions[key] && <p className="sm-lbl">{s.buses}</p>}
          <p className="sm-name">{s.regions[key]}</p>
          {key === 'north' && <p className="sm-sub">Bergen, Passaic, Hudson, Essex, Union</p>}
          {key === 'lines' && <p className="sm-sub">{STATS_ROUTES.join(', ')}</p>}
          {data.regions[key] && <p className="sm-age">{age(data.sourceAt)}</p>}
        </div>)}
      </div>
      {gps}
    </section>

    <section className="card sm-section">
      <h3>{s.hourTitle}</h3><p className="small muted">{s.hourSub(clockHour(hour(0)))}</p>
      <p className="small muted">{s.dayNote}</p>
      <div className="choice-list sm-switch" role="group" aria-label={s.hourTitle}>
        {CHART_REGIONS.map(key => <button key={key} className="chip" aria-pressed={region === key} onClick={() => setRegion(key)}>{s.chartRegions[key]}</button>)}
      </div>
      {lastBucket < 2 ? <p className="small muted">{s.hourEarly(clockHour(hour(0)))}</p> : max < 0 ? unavailable : <>
        <div className="sm-chart-scroll" ref={chartScroll} tabIndex={0} role="group" aria-label={s.hourTitle}>
          <div className="sm-chart" style={{ '--stats-hours': chart.length } as CSSProperties} role="img"
            aria-label={chart.map((v, i) => `${hourLabel(i)} ${v === null ? s.unavailable : n(v)}`).join(', ')}>
            {chart.map((v, i) => <div key={i} className={`sm-col${i === peakIndex ? ' peak' : ''}${i === chart.length - 1 ? ' now' : ''}`}>
              <span className="sm-val">{v !== null && (i === peakIndex || i === chart.length - 1) ? n(v) : ''}</span>
              <span className="sm-bar" style={{ height: `${100 * (v ?? 0) / Math.max(1, max)}%` }} />
              <span className="sm-hr">{hour(i) % 12 || 12}</span>
            </div>)}
          </div>
        </div>
        <p className="sm-axis small muted"><span>{period(hour(0))}</span><span>{period(hour(chart.length - 1))}</span></p>
        <p className="sm-callout">{s.busiest}{' '}<strong>{hourLabel(peakIndex)}</strong>, {n(max)} {s.buses}</p>
      </>}
      {gps}
    </section>

    <section className="card sm-section">
      <h3>{s.milesTitle}</h3>
      <div className="sm-miles">{(['nj', 'north'] as const).map(key => {
        const miles = data.regions[key]?.miles;
        const comparison = miles == null ? null : key === 'nj' ? 100 * miles / 238855 : miles / 24901;
        return <div key={key}><p className="sm-name">{s.regions[key]}</p><p className="sm-big">{value(miles, s.miles)}</p>
          {comparison !== null && comparison >= 0.05 && <p className="sm-fun">{key !== 'nj' ? s.earth(n(comparison)) : comparison < 100 ? s.moon(n(comparison)) : s.moonAndBack(n(Math.min(100, comparison - 100)))}</p>}</div>;
      })}</div>
      <p className="small muted">{s.milesNote}</p>
      {data.milesRestartAt !== null && <p className="small muted">{s.milesRestart(time(data.milesRestartAt))}</p>}
      {gps}
    </section>

    <section className="card sm-section">
      <h3>{s.soFar}</h3>
      <div className="sm-peak"><p className="sm-big">{value(peak?.count)}</p><p><strong>{s.peak}</strong><br />
        <span className="small muted">{peak?.at != null && s.asOf(time(peak.at))} · {s.regions.nj}</span></p></div>
      <div className="sm-pair">
        <div><p className="sm-lbl">{s.first}</p>{STATS_ROUTES.map(key => <p key={key} className="sm-sub">
          <strong>{key}</strong> · {data.lines[key].firstSeenAt === null ? s.unavailable : time(data.lines[key].firstSeenAt)}</p>)}</div>
        <div><p className="sm-lbl">{s.last}</p>{STATS_ROUTES.map(key => <p key={key} className="sm-sub">
          <strong>{key}</strong> · {data.lines[key].lastSeenAt === null ? s.unavailable : time(data.lines[key].lastSeenAt)}</p>)}</div>
      </div>{gps}
    </section>

    <section className="card sm-section">
      <h3>{data.yesterday && !isCalendarYesterday(data.yesterday.date, now) ? s.yOn(weekday(data.yesterday.date)) : s.yTitle}</h3>
      <div className="choice-list sm-switch" role="group" aria-label={s.route}>
        {yRoutes.map(key => <button key={key} className="chip" aria-pressed={shownRoute === key} onClick={() => setRoute(key)}>{key}</button>)}
      </div>
      {y ? <>
        <div className="sm-grid4">
          <div><p className="sm-big">{n(y.runsChecked)}</p><p className="sm-lbl">{s.seen}</p></div>
          <div><p className="sm-big">{n(y.late5)}</p><p className="sm-lbl">{s.late5}</p></div>
          <div><p className="sm-big">{n(y.late10)}</p><p className="sm-lbl">{s.late10}</p></div>
          {/* Runs were checked and none was late: that is 0 minutes, not a number still to come. */}
          <div><p className="sm-big">{value(y.worstDelayMs === null ? (y.runsChecked > 0 ? 0 : null) : y.worstDelayMs / 60_000, s.min)}</p><p className="sm-lbl">{s.worst}</p></div>
        </div>
        {/* Weekends and holidays have no rush hour to compare. */}
        {rush !== null && other !== null && <>
          <p className="sm-lbl">{s.rush}</p>
          <div className="sm-split" aria-hidden="true">
            <span className="sm-split-bar"><span style={{ width: `${rush}%` }} /></span><span className="small">{s.rushHour} · <strong>{pct(rush)}</strong></span>
            <span className="sm-split-bar other"><span style={{ width: `${other}%` }} /></span><span className="small">{s.otherHours} · <strong>{pct(other)}</strong></span>
          </div>
          <p className="small muted">{s.rushLine(pct(rush), pct(other))}</p>
        </>}
        <p className="small muted">{s.runsNote}</p>
      </> : unavailable}
      {y && data.yesterday?.partial && <p className="small muted">{s.yPartial}</p>}
      {data.estimates && <EstimateScore data={data.estimates} route={shownRoute} day={data.yesterday?.date} lang={lang} n={n} date={date}
        dayName={data.yesterday && !isCalendarYesterday(data.yesterday.date, now) ? weekday(data.yesterday.date) : s.estimates.yesterday} />}
      {source(s.ySource, y && data.yesterday ? s.from(date(data.yesterday.date)) : undefined)}
    </section>

    {data.terminal && <TerminalLate data={data.terminal} lang={lang} date={date} />}

    {data.trains && <TrainStatsCard data={data.trains} lang={lang} now={now} formatDate={date} formatWeekday={weekday} />}

    <section className="card sm-section">
      <h3>{s.ghostTitle}</h3>
      <div className="sm-peak"><p className="sm-big">{value(ghost?.latest, s.trips)}</p><p><strong>{ghost ? s.ghostOn(date(ghost.through)) : s.ghostTitle}</strong><br />
        <span className="small muted">{s.ghostTodayNote}</span></p></div>
      <h4 className="sm-h3">{s.weekTitle}</h4>
      {weekNumbers ? <table className="sm-table"><tbody>{s.weekRows.map((label, i) =>
        <tr key={label} className={i === 0 ? 'total' : ''}><th scope="row">{label}</th><td>{n(weekNumbers[i]!)}</td></tr>)}</tbody></table> : unavailable}
      {ghost?.partial && <p className="small muted">{s.ghostPartial}</p>}
      <h4 className="sm-h3">{s.oftenTitle}</h4><p className="small muted">{s.oftenNote}</p>
      {!ghost?.oftenMissing ? unavailable : ghost.oftenMissing.length === 0 ? <p className="small">{s.oftenNone}</p> : <>
        {ghost.oftenMissing.map((trip, i) => {
          const missed = trip.runs.filter(Boolean).length;
          return <div key={i} className="sm-often"><strong>{s.oftenRow(trip.route, time(trip.scheduledAt), trip.to)}</strong>
            <span className="small">{s.oftenCount(missed, trip.runs.length)}</span>
            <span className="sm-dots" aria-hidden="true">{trip.runs.map((miss, j) => <i key={j} className={miss ? 'miss' : 'ok'} />)}</span></div>;
        })}
        <p className="sm-legend" aria-hidden="true"><i className="ok" />{s.legendGps}<i className="miss" />{s.legendNo}</p>
      </>}
      {source(s.ghostSource, ghost ? s.through(date(ghost.through)) : undefined)}
    </section>

    <section className="card sm-section">
      <h3>{s.recTitle}</h3>
      <div className="sm-pair">
        <div><p className="sm-lbl">{s.recWorst}</p><p className="sm-big">{value(records?.worstDelay && records.worstDelay.delayMs / 60_000, s.min)}</p>
          {records?.worstDelay && <p className="sm-sub">{records.worstDelay.since ? s.recSince(date(records.worstDelay.since)) : s.recSinceStart}</p>}
          {source(s.gpsSchedule, records?.worstDelay ? age(records.worstDelay.sourceAt) : undefined)}</div>
        <div><p className="sm-lbl">{s.recBusy}</p><p className="sm-big">{value(records?.busiestDay?.distinct)}</p>
          {records?.busiestDay && <p className="sm-sub">{s.distinct} · {date(records.busiestDay.date)}</p>}
          {source(s.gps, records?.busiestDay ? s.through(date(records.busiestDay.date)) : undefined)}</div>
        <div className="sm-wide"><p className="sm-lbl">{s.recMiles}</p><p className="sm-big">{value(records?.mostMiles?.miles, s.miles)}</p>
          {records?.mostMiles && <p className="sm-sub">{s.regions.nj} · {date(records.mostMiles.date)}</p>}
          {source(s.gps, records?.mostMiles ? s.through(date(records.mostMiles.date)) : undefined)}</div>
      </div>
      <p className="small muted">{s.recComplete}</p>
      <p className="small muted">{s.since(date(records?.since ?? data.since))}</p>
    </section>
    <p className="foot">{s.foot}</p>
  </div>;
}
