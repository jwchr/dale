import { dayGroup } from './dayGroup';
import { isNjtHoliday } from './holidays';
import { addDays, weekdayIndex } from './time';

/** Dale's own guess at a crossing's minutes, from what Port Authority reported in the past weeks. */
export const FORECAST_PATH = '/v2/crossing-forecast';
/** The half-hour answer from before Dec 28, 2026, for an app that has not updated itself yet. */
export const OLD_FORECAST_PATH = '/v1/crossing-forecast';
/** Port Authority changes its times about every five minutes (Jeff, Dec 27, 2026: "Half-hour steps? No. 5 minute."). */
export const SLOT_MINUTES = 5, SLOTS = 24 * 60 / SLOT_MINUTES;
/** A slot counts the readings this many slots before and after it too: on saved days that guessed as well as any width up to an hour, with less jitter than fewer. */
const NEAR_SLOTS = 2;
/** How far back a forecast looks: weekdays, and Saturdays and Sundays. */
const SPAN_DAYS = 28;
export const WEEKEND_SPAN_DAYS = 56;
/** Two dates give a guess, but it takes three to say how much the days differ. */
const MIN_DATES = 2, RANGE_DATES = 3;

export type DriveDirection = 'ToNY' | 'ToNJ';
export type CrossingId = 'upper' | 'lower' | 'lincoln' | 'holland';
export type CrossingKey = `${CrossingId}-${DriveDirection}`;
/** One date, slot by slot, Eastern time. */
export type DaySlots = Partial<Record<CrossingKey, (number | null)[]>>;
/** About half of the days fell between `low` and `high` in the check of Dec 8-23, 2026, and two of three weekend days. All three are the same when too few dates are known for a range. */
export type Guess = [low: number, likely: number, high: number];
export interface ForecastResponse {
  v: 2; at: number;
  /** The first and last dates (YYYYMMDD) counted, and how many. */
  from: string; to: string; dates: number;
  /** By weekday (0 = Monday), then slot. */
  crossings: Partial<Record<CrossingKey, (Guess | null)[][]>>;
  /** The kinds of holiday-time days in the coming week, each guessed from such days alone. `low` and `high` are the quickest and slowest of them. */
  holidays?: Partial<Record<HolidayKind, HolidayGuess>>;
}
export type HolidayKind = 'off' | 'around' | 'saturday' | 'sunday';
export interface HolidayGuess { from: string; dates: number; crossings: Partial<Record<CrossingKey, (Guess | null)[]>> }

const group = (weekday: number) => Math.max(4, weekday);

/** The value `part` of the way through sorted samples, between two of them when it falls there. */
function along(sorted: number[], part: number): number {
  const place = part * (sorted.length - 1), below = Math.floor(place), low = sorted[below]!;
  return low + ((sorted[below + 1] ?? low) - low) * (place - below);
}

/** The average of each slot and its neighbors, where there are at least two. One reading more or less then changes little, and no single reading is told apart. */
export function smoothed(day: DaySlots): DaySlots {
  return Object.fromEntries(Object.entries(day).map(([key, slots]) => [key, slots.map((_, slot) => {
    const near = slots.slice(Math.max(0, slot - NEAR_SLOTS), slot + NEAR_SLOTS + 1).filter(value => value !== null);
    return near.length > 1 ? near.reduce((sum, value) => sum + value, 0) / near.length : null;
  })]));
}

/** A holiday, a day beside one that NJ Transit lists, Christmas week, or a weekend with a holiday anywhere from its Friday to its Monday: none of them looks like an ordinary week. */
export function isHolidayTime(date: string): boolean {
  const day = weekdayIndex(date);
  return dayGroup(date).kind !== 'ordinary' || day > 4 && [4, 5, 6, 7].some(near => isNjtHoliday(addDays(date, near - day)));
}

/** Printed as holidays, but the roads run near normal: a guess from Christmas week would be further off than the usual day. Dec 18, 2026, the Friday before Christmas, had a full rush. */
const NEAR_NORMAL = new Set(['mlk', 'presidents', 'good-friday', 'juneteenth', 'columbus', 'veterans', 'friday-before-christmas']);
const DAY_OFF = new Set(['new-years-day', 'memorial', 'july-4', 'labor', 'thanksgiving', 'christmas']);

/** Which days a holiday-time date is like: a holiday itself (or the Friday or Monday off for one on a weekend), a weekday around one, or either day of a holiday weekend. */
export function holidayKind(date: string): HolidayKind | undefined {
  const named = (away: number) => { const group = dayGroup(addDays(date, away)); return group.kind === 'named' ? group.name : group.kind; };
  const big = (away: number) => { const name = named(away); return name !== 'ordinary' && !NEAR_NORMAL.has(name); };
  const day = weekdayIndex(date);
  if (day > 4) return [4, 5, 6, 7].some(near => big(near - day)) ? day === 5 ? 'saturday' : 'sunday' : undefined;
  if (DAY_OFF.has(named(0)) || day === 4 && DAY_OFF.has(named(1)) || day === 0 && DAY_OFF.has(named(-1))) return 'off';
  return big(0) ? 'around' : undefined;
}

/**
 * A holiday-time date from the days like it in the past eight weeks (Jeff, Dec 31, 2026, on 20 minutes at 6 PM: "Are you
 * sure it's New Year's Eve?"). They differ far more than ordinary days (the upper level at 6 PM took 7 minutes on Dec 28 and
 * 43 on Dec 29), so none is dropped and the range is all of them. On Nov 27 to Dec 31, 2026 this missed by less than the
 * ordinary days did, and its range held the real time twice as often.
 */
function holidayGuess(days: ReadonlyMap<string, DaySlots>, today: string, kind: HolidayKind): HolidayGuess | undefined {
  const dates = Array.from({ length: WEEKEND_SPAN_DAYS }, (_, back) => addDays(today, -back - 1)).filter(day => days.has(day) && holidayKind(day) === kind);
  if (dates.length < MIN_DATES) return;
  const keys = [...new Set(dates.flatMap(day => Object.keys(days.get(day)!)))] as CrossingKey[];
  return {
    from: dates.at(-1)!, dates: dates.length,
    crossings: Object.fromEntries(keys.map(key => [key, Array.from({ length: SLOTS }, (_, slot): Guess | null => {
      const known = dates.flatMap(day => days.get(day)![key]?.[slot] ?? []).sort((a, b) => a - b);
      return known.length < MIN_DATES ? null : (known.length < RANGE_DATES ? [.5, .5, .5] : [0, .5, 1]).map(part => Math.round(along(known, part))) as Guess;
    })])),
  };
}

/** Is a day near enough the rest to count? One far from them (a crash, a closure) says nothing about a normal day. */
function ordinaryDay(sorted: number[]): (value: number) => boolean {
  const usual = along(sorted, .5), spread = along(sorted.map(value => Math.abs(value - usual)).sort((a, b) => a - b), .5);
  // Twice a normal spread (1.48 turns this middle distance into one), but never less than a quarter of the time or 4 minutes.
  const allowed = Math.max(2 * 1.48 * spread, usual / 4, 4);
  return value => Math.abs(value - usual) <= allowed;
}

/**
 * Weekdays are guessed from the last four weeks of weekdays, the same weekday counted twice; Saturdays and Sundays each
 * from their own, up to eight weeks, as holidays take many of them. `days` holds `smoothed` dates, so each date gives one
 * number. Odd days are dropped, then the middle half of the rest is the range (Jeff, Dec 27, 2026: "Those ranges
 * are so broad that they're meaningless ... take out the outliers"). Holidays and holiday weekends are left out,
 * and the coming ones get a guess of their own (`holidayGuess`).
 */
export function forecastFrom(days: ReadonlyMap<string, DaySlots>, today: string, now: number): ForecastResponse {
  const dates = Array.from({ length: WEEKEND_SPAN_DAYS }, (_, back) => addDays(today, -back - 1))
    .filter((date, back) => (back < SPAN_DAYS || weekdayIndex(date) > 4) && days.has(date) && !isHolidayTime(date));
  const keys = [...new Set(dates.flatMap(date => Object.keys(days.get(date)!)))] as CrossingKey[];
  const guess = (key: CrossingKey, weekday: number, slot: number): Guess | null => {
    const known: { average: number; times: number }[] = [];
    for (const date of dates) {
      const day = weekdayIndex(date);
      if (group(day) !== group(weekday)) continue;
      const average = days.get(date)![key]?.[slot] ?? null;
      if (average !== null) known.push({ average, times: day === weekday ? 2 : 1 });
    }
    if (known.length < MIN_DATES) return null;
    const sorted = (list: typeof known) => list.flatMap(({ average, times }) => Array<number>(times).fill(average)).sort((a, b) => a - b);
    const ordinary = ordinaryDay(sorted(known));
    // Of two dates, neither can be called the odd one.
    const normal = known.length < RANGE_DATES ? known : known.filter(({ average }) => ordinary(average)), minutes = sorted(normal);
    return (normal.length < RANGE_DATES ? [.5, .5, .5] : [.25, .5, .75]).map(part => Math.round(along(minutes, part))) as Guess;
  };
  // A day further than the app shows, for a page left open past midnight.
  const kinds = new Set(Array.from({ length: 8 }, (_, ahead) => holidayKind(addDays(today, ahead))));
  const holidays = [...kinds].flatMap(kind => {
    const found = kind && holidayGuess(days, today, kind);
    return found ? [[kind, found] as const] : [];
  });
  return {
    v: 2, at: now, from: dates.at(-1) ?? '', to: dates[0] ?? '', dates: dates.length,
    crossings: Object.fromEntries(keys.map(key => [key, Array.from({ length: 7 }, (_, weekday) => Array.from({ length: SLOTS }, (_, slot) => guess(key, weekday, slot)))])),
    ...(holidays.length ? { holidays: Object.fromEntries(holidays) } : {}),
  };
}

/** Every half hour of an answer, as the app read it before Dec 28, 2026. */
export function halfHourly({ crossings, holidays: _, ...rest }: ForecastResponse) {
  const every = 30 / SLOT_MINUTES;
  return { ...rest, v: 1, crossings: Object.fromEntries(Object.entries(crossings).map(([key, week]) => [key, week.map(slots => slots.filter((_, slot) => slot % every === 0))])) };
}

/**
 * How long until half of today's difference from usual is gone. A jam clears within hours, but an easy day stays easy:
 * of the ways tried on the saved days from Nov 26 to Dec 25, 2026, this one came closest, most of all on holidays.
 */
const JAM_HALF_LIFE = 60, EASY_HALF_LIFE = 240;

/** One crossing's guesses for a weekday, slot by slot. With `live`, the coming hours lean toward how the crossing is running now. */
export function dayGuesses(slots: readonly (Guess | null)[] | undefined, live?: { minuteOfDay: number; minutes: number }): (Guess | null)[] {
  if (!slots) return Array<null>(SLOTS).fill(null);
  const usual = live && slots[Math.floor(live.minuteOfDay / SLOT_MINUTES)], fastest = Math.min(...slots.flatMap(slot => slot ? [slot[0]] : []));
  return slots.map((guess, slot) => {
    const ahead = live ? slot * SLOT_MINUTES - live.minuteOfDay : -1;
    if (!guess || !live || !usual || ahead < 0) return guess;
    // An easy day takes a share of the usual time, so a crossing at a third of it at 6:40 stays well under it at the peak.
    const easy = live.minutes < usual[1], share = (live.minutes / usual[1]) ** (.5 ** (ahead / EASY_HALF_LIFE)), extra = .5 ** (ahead / JAM_HALF_LIFE) * (live.minutes - usual[1]);
    return guess.map(value => Math.max(fastest, Math.round(easy ? value * share : value + extra))) as Guess;
  });
}
