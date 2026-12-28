import { isNjtHoliday } from './holidays';
import { addDays, weekdayIndex } from './time';

/** Dale's own guess at a crossing's minutes, from what Port Authority reported in the past four weeks. */
export const FORECAST_PATH = '/v1/crossing-forecast';
export const SLOTS = 48;
const SPAN_DAYS = 28, MIN_DATES = 2;

export type DriveDirection = 'ToNY' | 'ToNJ';
export type CrossingId = 'upper' | 'lower' | 'lincoln' | 'holland';
export type CrossingKey = `${CrossingId}-${DriveDirection}`;
/** One date: the middle reading of each half hour, Eastern time. */
export type HalfHours = Partial<Record<CrossingKey, (number | null)[]>>;
/** Seven of ten past days fell between `low` and `high` in the check of Dec 8-23, 2026. */
export type Guess = [low: number, likely: number, high: number];
export interface ForecastResponse {
  v: 1; at: number;
  /** The first and last dates (YYYYMMDD) counted, and how many. */
  from: string; to: string; dates: number;
  /** By weekday (0 = Monday), then half hour. */
  crossings: Partial<Record<CrossingKey, (Guess | null)[][]>>;
}

const group = (weekday: number) => Math.max(4, weekday);
const at = (sorted: number[], part: number) => sorted[Math.round(part * (sorted.length - 1))]!;

/**
 * Weekdays are guessed from all recent weekdays, the same weekday counted twice; Saturdays and Sundays each from their own.
 * The half hours on either side count too. On saved days this beat "the same time last week" at every crossing. Holidays
 * are left out with the days beside them that NJ Transit lists, as they look like no ordinary week.
 */
export function forecastFrom(days: ReadonlyMap<string, HalfHours>, today: string, now: number): ForecastResponse {
  const dates = Array.from({ length: SPAN_DAYS }, (_, back) => addDays(today, -back - 1)).filter(date => days.has(date) && !isNjtHoliday(date));
  const keys = [...new Set(dates.flatMap(date => Object.keys(days.get(date)!)))] as CrossingKey[];
  const guess = (key: CrossingKey, weekday: number, slot: number): Guess | null => {
    const minutes: number[] = [], used = new Set<string>();
    for (const date of dates) {
      const day = weekdayIndex(date);
      if (group(day) !== group(weekday)) continue;
      for (const near of [slot - 1, slot, slot + 1]) {
        const value = days.get(date)![key]?.[near];
        if (typeof value !== 'number') continue;
        used.add(date);
        minutes.push(value);
        if (day === weekday) minutes.push(value);
      }
    }
    if (used.size < MIN_DATES) return null;
    minutes.sort((a, b) => a - b);
    return [at(minutes, .15), at(minutes, .5), at(minutes, .85)];
  };
  return {
    v: 1, at: now, from: dates.at(-1) ?? '', to: dates[0] ?? '', dates: dates.length,
    crossings: Object.fromEntries(keys.map(key => [key, Array.from({ length: 7 }, (_, weekday) => Array.from({ length: SLOTS }, (_, slot) => guess(key, weekday, slot)))])),
  };
}

/** How much of today's difference from usual still holds this many minutes from now, measured on saved days. */
const carry = (ahead: number) => ahead <= 45 ? .75 : ahead <= 90 ? .5 : ahead <= 150 ? .25 : 0;

export interface HourGuess { hour: number; low: number; likely: number; high: number }

/** One crossing's guesses for each hour of a weekday. With `live`, the next hours lean toward how the crossing is running now. */
export function hourGuesses(slots: readonly (Guess | null)[] | undefined, fromHour: number, live?: { minuteOfDay: number; minutes: number }): (HourGuess | null)[] {
  const usual = live && slots?.[Math.floor(live.minuteOfDay / 30)];
  return Array.from({ length: 24 - fromHour }, (_, index) => {
    const hour = fromHour + index, guess = slots?.[hour * 2];
    if (!guess) return null;
    const shift = live && usual ? carry(hour * 60 - live.minuteOfDay) * (live.minutes - usual[1]) : 0;
    const fastest = Math.min(...slots!.flatMap(slot => slot ? [slot[0]] : []));
    const [low, likely, high] = guess.map(value => Math.max(fastest, Math.round(value + shift))) as Guess;
    return { hour, low, likely, high };
  });
}
