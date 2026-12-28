import { forecastFrom, SLOT_MINUTES, SLOTS, smoothed, WEEKEND_SPAN_DAYS, type CrossingKey, type DaySlots, type ForecastResponse } from '../src/domain/crossingForecast';
import type { LatestItem } from '../src/domain/latestReadings';
import { crossingRows } from '../src/domain/stormCenter';
import { addDays, localYmd, tzOffsetMinutes } from '../src/domain/time';
import { TUNNEL_MAX_AGE_MS } from '../src/domain/tripNotices';
import type { HistoryStorage, LimitReason } from './history-journal';

const EASTERN = 'America/New_York';
/** Refused this long, a save is reported. Nothing is lost while this process lives: the next answer saves it all. */
const REPORT_AFTER_MS = 30 * 60_000;

/** One date: the middle of each five minutes so far, and the readings of the five under way, so a restart goes on from there. */
interface Day { middles: DaySlots; now?: { slot: number; minutes: Partial<Record<CrossingKey, number[]>> }; clocks?: Clocks }
/** Each crossing's own clock and when it was first seen. */
type Clocks = Partial<Record<CrossingKey, { stamp: unknown; since: number }>>;
const middle = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/**
 * The middle of each five minutes' crossing times, one small row a date, so the Car tab can say what a time of day usually
 * looks like (Jeff, Dec 27, 2026). The day's row is written with each answer, about 1,440 writes a day. Every original answer is
 * in the raw archive too. `earlier` holds the dates from before this table kept five minutes: averages (`smoothed`), never
 * the readings themselves, as the repository is public.
 */
export class CrossingHistory {
  /** Today, and any earlier date whose last save was refused. */
  private readonly open = new Map<string, Day>();
  private refusedSince?: number;
  /** The crossings' clocks give no date, so a feed stuck since yesterday would look new for a few minutes today. Saved with each row, for a restart. */
  private readonly clocks: Clocks = {};
  private made?: { today: string; body: ForecastResponse };

  constructor(private readonly storage: HistoryStorage, private readonly reserve: (units: number, now: number) => boolean,
    private readonly stopped: (reason: LimitReason, at: number) => void, private readonly earlier: Record<string, DaySlots> = {}) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_crossing_days (date TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID');
    const last = storage.sql.exec('SELECT body FROM dale_crossing_days ORDER BY date DESC LIMIT 1').toArray()[0];
    try { if (last) this.clocks = { ...(JSON.parse(String(last.body)) as Day).clocks }; } catch { /* An unreadable row is reported when its day is next needed. */ }
  }

  /** One accepted Port Authority answer, about once a minute. Never throws: the raw archive must not wait for this. */
  observe(at: number, items: LatestItem[]): void {
    const date = localYmd(at, EASTERN), minuteOfDay = (Math.floor(at / 60_000) + tzOffsetMinutes(at, EASTERN) + 1440) % 1440, slot = Math.floor(minuteOfDay / SLOT_MINUTES);
    const readings = crossingRows({ state: 'current', source: { name: 'crossingTimes', group: 'crossings', agency: '', receivedAt: at, items } }, at, minuteOfDay)
      .flatMap(({ id, direction, item }) => {
        if (!item) return [];
        const minutes = Number(item.routeTravelTime), key = `${id}-${direction}` as CrossingKey;
        if (this.clocks[key]?.stamp !== item.timeStamp) this.clocks[key] = { stamp: item.timeStamp, since: at };
        const stuck = at - this.clocks[key]!.since > TUNNEL_MAX_AGE_MS;
        return !stuck && item.isCrossingClosed !== true && Number.isFinite(minutes) && minutes > 0 ? [{ key, minutes }] : [];
      });
    if (readings.length) {
      let day: Day;
      try { day = this.day(date) ?? { middles: {} }; } catch { this.stopped('read-failed', at); return; }
      this.open.set(date, day);
      day.clocks = this.clocks;
      // An answer fetched just before midnight can land after it, when yesterday already counts.
      if (this.made && date < this.made.today) this.made = undefined;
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
    const day = row && JSON.parse(String(row.body)) as Day;
    if (!day || Object.values(day.middles).every(slots => slots.length === SLOTS)) return day;
    // Rows from before this Worker (Dec 27 and 28, 2026) hold half hours. Each stands for its six slots until a reading replaces it, so the day keeps what it had.
    const fine = (slots: (number | null)[]) => slots.length === SLOTS ? slots : Array.from({ length: SLOTS }, (_, slot) => slots[Math.floor(slot * slots.length / SLOTS)] ?? null);
    return { middles: Object.fromEntries(Object.entries(day.middles).map(([key, slots]) => [key, fine(slots)])), clocks: day.clocks };
  }

  /** Worked out once a day: only whole past days count. */
  forecast(now: number): ForecastResponse {
    const today = localYmd(now, EASTERN);
    if (this.made?.today === today) return this.made.body;
    const days = new Map<string, DaySlots>();
    for (let back = 1; back <= WEEKEND_SPAN_DAYS; back++) {
      const date = addDays(today, -back), own = this.day(date)?.middles, saved = own && smoothed(own), earlier = this.earlier[date];
      if (!saved && !earlier) continue;
      const day: DaySlots = { ...earlier, ...saved };
      // The first date here is part archive, part live.
      if (saved && earlier) for (const key of Object.keys(saved) as CrossingKey[]) day[key] = saved[key]!.map((value, slot) => value ?? earlier[key]?.[slot] ?? null);
      days.set(date, day);
    }
    this.made = { today, body: forecastFrom(days, today, now) };
    return this.made.body;
  }
}
