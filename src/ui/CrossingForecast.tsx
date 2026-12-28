import { useEffect, useState } from 'react';
import { hourGuesses, isHolidayTime, OLD_FORECAST_PATH, type CrossingId, type CrossingKey, type DriveDirection, type HalfHourResponse, type HourGuess } from '../domain/crossingForecast';
import type { Crossing } from '../domain/driving';
import { addDays, localYmd, parseYmd, tzOffsetMinutes, weekdayIndex } from '../domain/time';
import { carStrings } from './carStrings';
import type { Lang } from './i18n';

const EASTERN = 'America/New_York';
/** Another day's list starts here; the hours before it are always quick. */
const FIRST_HOUR = 5;
const PAIRS = { bridge: ['upper', 'lower'], tunnels: ['lincoln', 'holland'] } as const satisfies Record<string, readonly CrossingId[]>;

function useForecast(api: string) {
  const [data, setData] = useState<HalfHourResponse | null>(), [tries, setTries] = useState(0), [asking, setAsking] = useState(false);
  useEffect(() => {
    const stop = new AbortController();
    fetch(api + OLD_FORECAST_PATH, { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]) })
      .then(async response => {
        // A server from before the forecast has nothing to say, which is not a failure.
        if (response.status === 404) return;
        const next = response.ok ? await response.json() as HalfHourResponse : null;
        setData(next?.v === 1 && next.crossings && typeof next.crossings === 'object' ? next : null);
      }).catch(() => { if (!stop.signal.aborted) setData(null); }).finally(() => { if (!stop.signal.aborted) setAsking(false); });
    return () => stop.abort();
  }, [api, tries]);
  return { data, asking, retry: () => { setAsking(true); setTries(count => count + 1); } };
}

/** What the coming hours usually look like at the crossings (Jeff, Dec 27, 2026), leaning toward how they run right now. */
export function CrossingForecast({ api, lang, now, direction, live }: { api: string; lang: Lang; now: number; direction: DriveDirection; live: Record<CrossingId, Crossing> }) {
  const s = carStrings[lang], { data, asking, retry } = useForecast(api);
  const [picked, setPicked] = useState<string>(), [pair, setPair] = useState<keyof typeof PAIRS>('bridge');
  if (!data) return data === null ? <section className="dash-panel"><h2 className="car-title">{s.ahead}</h2><p className="small muted">{s.aheadFailed}</p><button type="button" onClick={retry}>{asking ? s.checking : s.retry}</button></section> : null;
  const minuteOfDay = Math.floor(now / 60_000 + tzOffsetMinutes(now, EASTERN)) % 1440;
  // From 11 PM no hour of today is left to look at.
  const today = localYmd(now, EASTERN), nearest = minuteOfDay >= 23 * 60 ? 1 : 0;
  // A picked day stays the same day past midnight.
  const ahead = Math.max(nearest, Array.from({ length: 7 }, (_, offset) => addDays(today, offset)).indexOf(picked ?? today));
  const date = addDays(today, ahead), weekday = weekdayIndex(date);
  const first = ahead ? FIRST_HOUR : Math.floor(minuteOfDay / 60) + 1;
  const columns = PAIRS[pair].map(id => {
    const slots = data.crossings[`${id}-${direction}` as CrossingKey]?.[weekday], minutes = live[id].minutes;
    const hours = hourGuesses(slots, first, ahead || minutes === undefined ? undefined : { minuteOfDay, minutes });
    return { id, hours, fastest: Math.min(...(slots ?? []).flatMap(slot => slot ? [slot[0]] : [])) };
  });
  const dayName = (offset: number, weekdayStyle: 'short' | 'long') => {
    const [y, m, d] = parseYmd(addDays(today, offset));
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(lang === 'es' ? 'es-US' : 'en-US', { timeZone: 'UTC', weekday: weekdayStyle });
  };
  const monthDay = (day: string) => { const [y, m, d] = parseYmd(day); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(lang === 'es' ? 'es-US' : 'en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }); };
  const clock = (hour: number) => new Date(Date.UTC(2026, 0, 1, hour)).toLocaleTimeString(lang === 'es' ? 'es-US' : 'en-US', { timeZone: 'UTC', hour: 'numeric' }).replace(/\s/g, ' ');
  const rows = Array.from({ length: 24 - first }, (_, index) => ({ hour: first + index, cells: columns.map(({ hours }) => hours[index] ?? null) })).filter(({ cells }) => cells.some(Boolean));
  const best = (cells: (HourGuess | null)[]) => Math.min(...cells.map(cell => cell?.likely ?? Infinity));
  const quick = rows.reduce<typeof rows[number] | undefined>((a, b) => !a || best(b.cells) < best(a.cells) ? b : a, undefined);
  const slow = rows.reduce<typeof rows[number] | undefined>((a, b) => !a || best(b.cells) > best(a.cells) ? b : a, undefined);
  const quickest = columns.filter((_, index) => quick && quick.cells[index]?.likely === best(quick.cells));
  const pace = (cell: HourGuess, fastest: number) => cell.likely <= fastest * 1.5 ? 'moving' : cell.likely <= fastest * 3 ? 'slow' : 'jammed';
  return <section className="dash-panel" aria-labelledby="car-ahead">
    <h2 id="car-ahead" className="car-title">{s.ahead}</h2>
    <div className="car-days" role="group" aria-label={s.aheadDay}>{Array.from({ length: 7 - nearest }, (_, index) => index + nearest).map(offset => <button type="button" key={offset} aria-pressed={ahead === offset} onClick={() => setPicked(offset ? addDays(today, offset) : undefined)}
      aria-label={offset ? dayName(offset, 'long') : s.today}>{offset ? dayName(offset, 'short') : s.today}</button>)}</div>
    <div className="car-days car-pair" role="group" aria-label={s.aheadCrossing}>{(['bridge', 'tunnels'] as const).map(which => <button type="button" key={which} aria-pressed={pair === which} onClick={() => setPair(which)}>
      {which === 'bridge' ? s.bridge : s.tunnels}</button>)}</div>
    {rows.length === 0 ? <p className="small muted">{s.aheadNone}</p> : <>
      {quick && slow && best(slow.cells) - best(quick.cells) >= 3 && <p className="car-best">
        <span>{s.quickest(clock(quick.hour), best(quick.cells), quickest.length === 1 ? s.on[quickest[0]!.id] : undefined)} </span>
        <span>{s.slowest(clock(slow.hour), best(slow.cells), Math.max(...slow.cells.map(cell => cell?.likely ?? 0)))}</span></p>}
      <p className="small muted">{rows.some(({ cells }) => cells.some(cell => cell && cell.low < cell.high)) ? s.aheadRange : s.aheadPlain}</p>
      <table className="car-hours">
        <thead><tr><th scope="col"><span className="sr-only">{s.time}</span></th>{columns.map(({ id }) => <th key={id} scope="col">{s[id]}</th>)}</tr></thead>
        <tbody>{rows.map(({ hour, cells }) => <tr key={hour}><th scope="row">{clock(hour)}</th>{cells.map((cell, index) => <td key={columns[index]!.id} data-pace={cell ? pace(cell, columns[index]!.fastest) : undefined}>
          {cell ? <><strong>{cell.likely}</strong>{cell.low < cell.high && <> <span>{cell.low}–{cell.high}</span></>}</> : <span>–</span>}</td>)}</tr>)}</tbody>
      </table>
      <p className="small muted">{s.aheadNote(monthDay(data.from))}{isHolidayTime(date) && ` ${s.holiday}`}</p>
    </>}
  </section>;
}
