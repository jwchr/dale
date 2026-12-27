import { forecastFrom, SLOTS, type CrossingKey, type ForecastResponse, type HalfHours } from '../src/domain/crossingForecast';
import type { LatestItem } from '../src/domain/latestReadings';
import { crossingRows } from '../src/domain/stormCenter';
import { addDays, localYmd, tzOffsetMinutes } from '../src/domain/time';
import type { HistoryStorage, LimitReason } from './history-journal';

const EASTERN = 'America/New_York';
/** The forecast looks back 28 days. */
const READ_DAYS = 29;
/** Half hours waiting for a refused write. Four hours of them; after that the oldest is dropped and reported. */
const MAX_WAITING = 8;
/** The one row that is no date: the half hour being gathered and any that wait, so a restart loses none of them. */
const UNFINISHED = 'unfinished';

type Middles = Partial<Record<CrossingKey, number>>;
interface HalfHour { date: string; slot: number; minutes: Partial<Record<CrossingKey, number[]>> }
interface Waiting { date: string; slot: number; middles: Middles }
const middle = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

function halfHourOf(at: number) {
  const minuteOfDay = (Math.floor(at / 60_000) + tzOffsetMinutes(at, EASTERN) + 1440) % 1440;
  return { date: localYmd(at, EASTERN), slot: Math.floor(minuteOfDay / 30), minuteOfDay };
}

/**
 * The middle of each half hour's crossing minutes, kept by date, so the Car tab can say what an hour usually looks like
 * (Jeff, Dec 27, 2026). One small row a date, written once a half hour, and one for the half hour under way, written with
 * each answer (about 1,500 row writes a day). Every original answer is in the raw archive too.
 * `earlier` holds the dates from before this table existed, worked out from that archive.
 */
export class CrossingHistory {
  private current?: HalfHour;
  private waiting: Waiting[] = [];
  private made?: { today: string; body: ForecastResponse };

  constructor(private readonly storage: HistoryStorage, private readonly reserve: (units: number, now: number) => boolean,
    private readonly stopped: (reason: LimitReason, at: number) => void, private readonly earlier: Record<string, HalfHours> = {}) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_crossing_days (date TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID');
    const row = storage.sql.exec('SELECT body FROM dale_crossing_days WHERE date=?', UNFINISHED).toArray()[0];
    const { current, waiting = [] } = row ? JSON.parse(String(row.body)) as { current?: HalfHour; waiting?: Waiting[] } : {};
    this.current = current;
    this.waiting = waiting;
  }

  /** One accepted Port Authority answer, about once a minute. */
  observe(at: number, items: LatestItem[]): void {
    const { date, slot, minuteOfDay } = halfHourOf(at);
    if (this.current && (this.current.date !== date || this.current.slot !== slot)) this.close();
    this.current ??= { date, slot, minutes: {} };
    for (const { id, direction, item } of crossingRows({ state: 'current', source: { name: 'crossingTimes', group: 'crossings', agency: '', receivedAt: at, items } }, at, minuteOfDay)) {
      const minutes = Number(item?.routeTravelTime);
      if (item && item.isCrossingClosed !== true && Number.isFinite(minutes) && minutes > 0) (this.current.minutes[`${id as 'upper'}-${direction}`] ??= []).push(minutes);
    }
    this.save(at);
    this.keep(at);
  }

  private close() {
    const { date, slot, minutes } = this.current!;
    this.current = undefined;
    const middles = Object.fromEntries(Object.entries(minutes).map(([key, values]) => [key, middle(values)])) as Middles;
    if (Object.keys(middles).length) this.waiting.push({ date, slot, middles });
  }

  /** A refused or failed write waits and is tried again with the next answer, so it never holds up the raw archive. */
  private save(now: number): void {
    while (this.waiting.length) {
      if (!this.write(this.waiting[0]!, now)) {
        if (this.waiting.length > MAX_WAITING) { this.waiting.shift(); this.stopped('write-budget', now); }
        return;
      }
      this.waiting.shift();
    }
  }

  /** After the finished half hours are written, so a restart in between only writes the same middles again. */
  private keep(now: number): void {
    try {
      if (this.reserve(1, now)) this.put(UNFINISHED, { current: this.current, waiting: this.waiting });
    } catch { /* The next answer tries again; until then only this process holds them. */ }
  }

  private put(date: string, body: object): void {
    this.storage.sql.exec('INSERT INTO dale_crossing_days(date,body) VALUES(?,?) ON CONFLICT(date) DO UPDATE SET body=excluded.body', date, JSON.stringify(body));
  }

  private write({ date, slot, middles }: Waiting, now: number): boolean {
    try {
      if (!this.reserve(1, now)) return false;
      const day = this.read(date) ?? {};
      for (const [key, value] of Object.entries(middles) as [CrossingKey, number][]) (day[key] ??= Array<null>(SLOTS).fill(null))[slot] = value;
      this.put(date, day);
      // The last half hour of a day, or one that had to wait, can land after that day's forecast was made.
      if (this.made && date < this.made.today) this.made = undefined;
      return true;
    } catch { return false; }
  }

  private read(date: string): HalfHours | undefined {
    const row = this.storage.sql.exec('SELECT body FROM dale_crossing_days WHERE date=?', date).toArray()[0];
    return row && JSON.parse(String(row.body)) as HalfHours;
  }

  /** Worked out once a day, and again when a past day gains a half hour. */
  forecast(now: number): ForecastResponse {
    const today = localYmd(now, EASTERN);
    if (this.made?.today === today) return this.made.body;
    const days = new Map<string, HalfHours>();
    for (let back = 1; back < READ_DAYS; back++) {
      const date = addDays(today, -back), saved = this.read(date), earlier = this.earlier[date];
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
