// Which dates had a storm or flood warning (docs/plans/2026-12-04-unusual-days.md, section 3). One small row a date, from the
// NWS list Dale already saves every minute; the lists themselves are in the raw archive.
import { CHECKED_WEATHER, checkedWeather, type DayWeather } from '../src/domain/comparableDays';
import { noteWeather, stormDate, stormWarningsNow, weatherOf, weatherQuarter, type WeatherDay } from '../src/domain/stormDays';
import { addDays, localYmd, validServiceDate } from '../src/domain/time';
import type { HistoryStorage, LimitReason } from './history-journal';

const EASTERN = 'America/New_York';
/** Refused this long, a save is reported: a longer gap makes the date not known. */
const REPORT_AFTER_MS = 30 * 60_000;

export class WeatherDays {
  /** Every row, kept because one question asks for all of them. An unreadable row stays, and its date is not known. */
  private readonly rows = new Map<string, WeatherDay | undefined>();
  /** Dates whose row in memory is not saved yet, and whether it holds a new warning. */
  private readonly unsaved = new Map<string, boolean>();
  private refusedSince?: number;

  constructor(private readonly storage: HistoryStorage, private readonly reserve: (units: number, now: number) => boolean,
    private readonly stopped: (reason: LimitReason, at: number) => void) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_weather_days (date TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID');
    for (const row of storage.sql.exec('SELECT date,body FROM dale_weather_days').toArray()) {
      let day: WeatherDay | undefined;
      try { day = JSON.parse(String(row.body)) as WeatherDay; } catch { /* Not known. */ }
      this.rows.set(String(row.date), day);
    }
  }

  /** One saved NWS list, about once a minute. Never throws: the raw archive must not wait for this. */
  observe(at: number, text: string): void {
    this.note(at, text);
    // A refused save is tried again with every list, also after 10 PM.
    for (const [date, warned] of this.unsaved) {
      if (this.write(date, warned, at)) { this.unsaved.delete(date); this.refusedSince = undefined; continue; }
      this.refusedSince ??= at;
      if (at - this.refusedSince >= REPORT_AFTER_MS) this.stopped('write-budget', at);
    }
  }
  private note(at: number, text: string): void {
    const now = weatherQuarter(at);
    if (!now || (this.rows.has(now.date) && !this.rows.get(now.date))) return;
    let warnings: string[] | undefined;
    try { warnings = stormWarningsNow(JSON.parse(text), at); } catch { /* An unreadable list says nothing. */ }
    if (!warnings) return;
    const before = this.rows.get(now.date), day = noteWeather(before, now.quarter, warnings, this.rows.size === 0);
    if (day === before) return;
    this.rows.set(now.date, day);
    this.unsaved.set(now.date, this.unsaved.get(now.date) || day.warnings.length > (before?.warnings.length ?? 0));
  }
  /**
   * A new warning is written even when no spare writes are left, a few rows a storm day at most: with only memory holding it,
   * a restart would turn that day clear. A quarter hour can wait, since a day with too many missing is not known.
   */
  private write(date: string, warned: boolean, now: number): boolean {
    try {
      if (!this.reserve(1, now) && !warned) return false;
      this.storage.sql.exec('INSERT INTO dale_weather_days(date,body) VALUES(?,?) ON CONFLICT(date) DO UPDATE SET body=excluded.body', date, JSON.stringify(this.rows.get(date)));
      return true;
    } catch { return false; }
  }

  /** The dates checked by hand win. A date with no row is not known. */
  on(serviceDate: string, now: number): DayWeather { return checkedWeather(serviceDate) ?? weatherOf(serviceDate, this.rows.get(serviceDate), now); }
  /** Today, when a storm warning was in force today and the list is still being read. */
  storm(now: number): string | undefined {
    const today = localYmd(now, EASTERN);
    return stormDate(today, this.rows.get(today), now);
  }
  /** Finished dates only: a day under way is not a problem. */
  health(now: number): { leftOutDates: number; unknownDates: number } {
    const today = localYmd(now, EASTERN);
    let leftOutDates = 0, unknownDates = 0;
    for (let date: string = CHECKED_WEATHER.from; date < today && validServiceDate(date); date = addDays(date, 1)) {
      const weather = this.on(date, now);
      if (weather === 'left_out') leftOutDates++; else if (weather === 'unknown') unknownDates++;
    }
    return { leftOutDates, unknownDates };
  }
}
