import { forecastFrom, SLOTS, type CrossingKey, type ForecastResponse, type HalfHours } from '../src/domain/crossingForecast';
import type { LatestItem } from '../src/domain/latestReadings';
import { crossingRows } from '../src/domain/stormCenter';
import { addDays, localYmd, tzOffsetMinutes } from '../src/domain/time';
import type { HistoryStorage, LimitReason } from './history-journal';

const EASTERN = 'America/New_York';
/** The forecast looks back 28 days. */
const READ_DAYS = 29;
/** Refused this long, a save is reported. Nothing is lost while this process lives: the next answer saves it all. */
const REPORT_AFTER_MS = 30 * 60_000;

/** One date: the middle of each half hour so far, and the readings of the one under way, so a restart goes on from there. */
interface Day { middles: HalfHours; now?: { slot: number; minutes: Partial<Record<CrossingKey, number[]>> } }
const middle = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/**
 * The middle of each half hour's crossing minutes, one small row a date, so the Car tab can say what an hour usually looks
 * like (Jeff, Dec 27, 2026). The day's row is written with each answer, about 1,440 writes a day. Every original answer is
 * in the raw archive too. `earlier` holds the dates from before this table existed, worked out from that archive.
 */
export class CrossingHistory {
  /** Today, and any earlier date whose last save was refused. */
  private readonly open = new Map<string, Day>();
  private refusedSince?: number;
  private made?: { today: string; body: ForecastResponse };

  constructor(private readonly storage: HistoryStorage, private readonly reserve: (units: number, now: number) => boolean,
    private readonly stopped: (reason: LimitReason, at: number) => void, private readonly earlier: Record<string, HalfHours> = {}) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_crossing_days (date TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID');
  }

  /** One accepted Port Authority answer, about once a minute. */
  observe(at: number, items: LatestItem[]): void {
    const date = localYmd(at, EASTERN), minuteOfDay = (Math.floor(at / 60_000) + tzOffsetMinutes(at, EASTERN) + 1440) % 1440, slot = Math.floor(minuteOfDay / 30);
    const readings = crossingRows({ state: 'current', source: { name: 'crossingTimes', group: 'crossings', agency: '', receivedAt: at, items } }, at, minuteOfDay)
      .flatMap(({ id, direction, item }) => {
        const minutes = Number(item?.routeTravelTime);
        return item && item.isCrossingClosed !== true && Number.isFinite(minutes) && minutes > 0 ? [{ key: `${id}-${direction}` as CrossingKey, minutes }] : [];
      });
    if (readings.length) {
      const day = this.day(date) ?? { middles: {} };
      this.open.set(date, day);
      if (day.now?.slot !== slot) day.now = { slot, minutes: {} };
      for (const { key, minutes } of readings) {
        const samples = day.now.minutes[key] ??= [];
        samples.push(minutes);
        (day.middles[key] ??= Array<null>(SLOTS).fill(null))[slot] = middle(samples);
      }
    }
    if (readings.length || this.refusedSince !== undefined) this.save(at, date);
  }

  private save(now: number, today: string): void {
    for (const [date, day] of this.open) {
      if (!this.write(date, day, now)) {
        this.refusedSince ??= now;
        if (now - this.refusedSince >= REPORT_AFTER_MS) this.stopped('write-budget', now);
        return;
      }
      if (date !== today) this.open.delete(date);
    }
    this.refusedSince = undefined;
  }

  /** Never throws: the raw archive must not wait for this. */
  private write(date: string, day: Day, now: number): boolean {
    try {
      if (!this.reserve(1, now)) return false;
      this.storage.sql.exec('INSERT INTO dale_crossing_days(date,body) VALUES(?,?) ON CONFLICT(date) DO UPDATE SET body=excluded.body', date, JSON.stringify(day));
      return true;
    } catch { return false; }
  }

  private day(date: string): Day | undefined {
    const open = this.open.get(date);
    if (open) return open;
    const row = this.storage.sql.exec('SELECT body FROM dale_crossing_days WHERE date=?', date).toArray()[0];
    return row && JSON.parse(String(row.body)) as Day;
  }

  /** Worked out once a day: only whole past days count. */
  forecast(now: number): ForecastResponse {
    const today = localYmd(now, EASTERN);
    if (this.made?.today === today) return this.made.body;
    const days = new Map<string, HalfHours>();
    for (let back = 1; back < READ_DAYS; back++) {
      const date = addDays(today, -back), saved = this.day(date)?.middles, earlier = this.earlier[date];
      if (!saved && !earlier) continue;
      const day: HalfHours = { ...earlier, ...saved };
      // The first date here is part archive, part live.
      if (saved && earlier) for (const key of Object.keys(saved) as CrossingKey[]) day[key] = saved[key]!.map((value, slot) => value ?? earlier[key]?.[slot] ?? null);
      days.set(date, day);
    }
    this.made = { today, body: forecastFrom(days, today, now) };
    return this.made.body;
  }
}
