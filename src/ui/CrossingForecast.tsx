import { useEffect, useState } from 'react';
import { dayGuesses, FORECAST_PATH, holidayKind, isHolidayTime, SLOT_MINUTES, SLOTS, type CrossingId, type CrossingKey, type DriveDirection, type ForecastResponse } from '../domain/crossingForecast';
import type { Crossing } from '../domain/driving';
import { addDays, localYmd, parseYmd, tzOffsetMinutes, weekdayIndex } from '../domain/time';
import { carStrings } from './carStrings';
import { DayGraph } from './DayGraph';
import type { Lang } from './i18n';

const EASTERN = 'America/New_York';
/** Another day's graph starts at 5 AM; the hours before it are always quick. */
const FIRST_SLOT = 5 * 60 / SLOT_MINUTES, MORNING_SLOT = 8 * 60 / SLOT_MINUTES;
const PAIRS = { bridge: ['upper', 'lower'], tunnels: ['lincoln', 'holland'] } as const satisfies Record<string, readonly CrossingId[]>;

function useForecast(api: string) {
  const [data, setData] = useState<ForecastResponse | null>(), [tries, setTries] = useState(0), [asking, setAsking] = useState(false);
  useEffect(() => {
    const stop = new AbortController();
    fetch(api + FORECAST_PATH, { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]) })
      .then(async response => {
        // A server from before the forecast has nothing to say, which is not a failure.
        if (response.status === 404) return;
        const next = response.ok ? await response.json() as ForecastResponse : null;
        setData(next?.v === 2 && next.crossings && typeof next.crossings === 'object' ? next : null);
      }).catch(() => { if (!stop.signal.aborted) setData(null); }).finally(() => { if (!stop.signal.aborted) setAsking(false); });
    return () => stop.abort();
  }, [api, tries]);
  return { data, asking, retry: () => { setAsking(true); setTries(count => count + 1); } };
}

/** What the rest of the day usually looks like at the crossings (Jeff, Dec 27, 2026), leaning toward how they run right now. */
export function CrossingForecast({ api, lang, now, direction, live }: { api: string; lang: Lang; now: number; direction: DriveDirection; live: Record<CrossingId, Crossing> }) {
  const s = carStrings[lang], { data, asking, retry } = useForecast(api);
  const [picked, setPicked] = useState<string>(), [pair, setPair] = useState<keyof typeof PAIRS>('bridge');
  if (!data) return data === null ? <section className="dash-panel"><h2 className="car-title">{s.ahead[direction]}</h2><p className="small muted">{s.aheadFailed}</p><button type="button" onClick={retry}>{asking ? s.checking : s.retry}</button></section> : null;
  const minuteOfDay = Math.floor(now / 60_000 + tzOffsetMinutes(now, EASTERN)) % 1440;
  // From 11 PM little of today is left to look at.
  const today = localYmd(now, EASTERN), nearest = minuteOfDay >= 23 * 60 ? 1 : 0;
  // A picked day stays the same day past midnight.
  const ahead = Math.max(nearest, Array.from({ length: 7 }, (_, offset) => addDays(today, offset)).indexOf(picked ?? today));
  const date = addDays(today, ahead), weekday = weekdayIndex(date);
  const first = ahead ? FIRST_SLOT : Math.floor(minuteOfDay / SLOT_MINUTES);
  // Around a holiday the days like it say more than an ordinary week does.
  const kind = holidayKind(date), holiday = kind && data.holidays?.[kind];
  const lines = PAIRS[pair].map(id => {
    // A crossing that is shut right now has no time today, so today's graph leaves it out and says Closed; another day keeps its usual hours.
    // One that Port Authority says opens again today keeps its usual hours from then on.
    const { minutes, until } = live[id], opens = !ahead && live[id].closed && until !== undefined && localYmd(until, EASTERN) === today ? Math.floor(until / 60_000 + tzOffsetMinutes(until, EASTERN)) % 1440 : undefined;
    const closed = !ahead && live[id].closed && opens === undefined;
    const slots = dayGuesses(closed ? undefined : holiday ? holiday.crossings[`${id}-${direction}` as CrossingKey] : data.crossings[`${id}-${direction}` as CrossingKey]?.[weekday], ahead || minutes === undefined ? undefined : { minuteOfDay: first * SLOT_MINUTES, minutes });
    return { id, name: s[id], closed, slots: opens === undefined ? slots : slots.map((slot, i) => i * SLOT_MINUTES < opens ? null : slot) };
  });
  const dayName = (offset: number, weekdayStyle: 'short' | 'long') => {
    const [y, m, d] = parseYmd(addDays(today, offset));
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(lang === 'es' ? 'es-US' : 'en-US', { timeZone: 'UTC', weekday: weekdayStyle });
  };
  const monthDay = (day: string) => { const [y, m, d] = parseYmd(day); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(lang === 'es' ? 'es-US' : 'en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }); };
  const clock = (minute: number, short = false) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toLocaleTimeString(lang === 'es' ? 'es-US' : 'en-US', { timeZone: 'UTC', hour: 'numeric', ...(short ? {} : { minute: '2-digit' }) }).replace(/\s/g, ' ');
  const minutes = lines.flatMap(({ slots }) => slots.slice(first).flatMap(slot => slot ? [slot[1]] : [])), low = Math.min(...minutes), high = Math.max(...minutes);
  /** The first time any line on the graph reads this, and which one when it is the only one. */
  const when = (value: number) => {
    const slot = Array.from({ length: SLOTS - first }, (_, index) => first + index).find(slot => lines.some(({ slots }) => slots[slot]?.[1] === value))!, there = lines.filter(({ slots }) => slots[slot]?.[1] === value);
    return [clock(slot * SLOT_MINUTES), value, there.length === 1 ? s.on[there[0]!.id] : undefined] as const;
  };
  return <section className="dash-panel" aria-labelledby="car-ahead">
    <h2 id="car-ahead" className="car-title">{s.ahead[direction]}</h2>
    <div className="car-days" role="group" aria-label={s.aheadDay}>{Array.from({ length: 7 - nearest }, (_, index) => index + nearest).map(offset => <button type="button" key={offset} aria-pressed={ahead === offset} onClick={() => setPicked(offset ? addDays(today, offset) : undefined)}
      aria-label={offset ? dayName(offset, 'long') : s.today}>{offset ? dayName(offset, 'short') : s.today}</button>)}</div>
    <div className="car-days car-pair" role="group" aria-label={s.aheadCrossing}>{(['bridge', 'tunnels'] as const).map(which => <button type="button" key={which} aria-pressed={pair === which} onClick={() => setPair(which)}>
      {which === 'bridge' ? s.bridge : s.tunnels}</button>)}</div>
    {minutes.length === 0 ? <p className="small muted">{lines.every(({ closed }) => closed) ? s.aheadClosed : s.aheadNone}</p> : <>
      {high - low >= 3 && <p className="car-best"><span>{s.quickest(...when(low))} </span><span>{s.slowest(...when(high))}</span></p>}
      <DayGraph lines={lines} first={first} start={ahead ? MORNING_SLOT : first} clock={clock} words={{ min: s.min, pick: s.aheadPick, earlier: s.earlier, later: s.later, between: holiday ? s.holidayBetween : s.between, none: s.noGuess, closed: s.closed }} />
      <p className="small muted">{lines.some(({ slots }) => slots.slice(first).some(slot => slot && slot[0] < slot[2])) ? holiday ? s.holidayRange : s.aheadRange : s.aheadPlain}</p>
      <p className="small muted">{holiday ? s.holidayNote(holiday.dates, monthDay(holiday.from)) : <>{s.aheadNote(monthDay(data.from))}{isHolidayTime(date) && ` ${s.holiday}`}</>}</p>
    </>}
  </section>;
}
