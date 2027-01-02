import { STATS_OFTEN_MAX, STATS_ZONE, YESTERDAY_ROUTES, isStatsDate, statsClock, statsDate, type AvailableStats, type GhostStats, type StatsRecords, type StatsResponse, type TerminalStats, type YesterdayRoute, type YesterdayStats } from '../src/domain/stats';
import { hasWrongTripNames } from '../src/domain/holidayCorrections';
import { addDays, localYmd } from '../src/domain/time';
import { DATABASE_HEADROOM_BYTES } from './arrival-confidence';
import { ghostRunsComplete, ghostRunsCurrent, oftenMissingRuns, TROUBLE_ROUTES, type GhostRollup } from './ghost-rollup';
import type { HistoryBucket } from './history-archive';
import type { HistoryJournal, HistoryStorage } from './history-journal';
import { OwnerHistory } from './owner-history';
import { readGhostRollup } from './owner-routes';
import { vehicleLocationRows } from './busdv-archive';
import { RECOUNTED_DAYS } from './stats-recount';
import { createStatsTally, STATS_CLOCK_SKEW_MS } from './stats-tally';
import { NJ_COUNTIES } from './nj-counties';
import { readGhostRuns, readGhostSkippedDays } from './transit-trouble';
import { METHOD_VERSION, parseTroubleDay, parseTroubleSummary } from './transit-trouble-summary';
import { readSavedTrains, withPlaces, type TrainFleet } from './train-fleet';
import { EstimateStatsStore } from './estimate-stats';
import type { RawHeldStorage } from './raw-held';
import { TrainStatsStore } from './train-stats';

// Save after every answer (they come about 30 s apart): Cloudflare drops an idle Durable Object from memory after
// about 10 seconds, so nearly every wake starts from the saved copy. A 5-minute save lost most of Dec 21 and 22, 2026.
const KEY = 'stats-v1', CACHE_MS = 60_000, GHOST_CACHE_MS = 900_000, CHECKPOINT_MS = 20_000, KEEP_WRITES = 2500;
export const STATS_OFF = { statsVersion: 1, state: 'off' } as const;
type Storage = HistoryStorage & { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> };
type Checkpoint = { at: number; tally: string; trains?: unknown };
type Budget = Pick<HistoryJournal, 'reserveSpareWrites' | 'reserveReadWrites'>;
const shift = (date: string, days: number) => statsDate(addDays(date.replaceAll('-', ''), days));
const emptyDelayGroup = () => ({ runsChecked: 0, late5: 0, late10: 0 });

function restoreCheckpoint(tally: ReturnType<typeof createStatsTally>, saved: Checkpoint, now: number) {
  return Number.isSafeInteger(saved.at) && saved.at <= now + STATS_CLOCK_SKEW_MS && tally.restore(saved.tally, now);
}

export function yesterday(storage: Pick<HistoryStorage, 'sql'>, date: string): YesterdayStats | null {
  const body = storage.sql.exec('SELECT body FROM dale_trouble_days WHERE method=? AND day=?', METHOD_VERSION, date).toArray()[0]?.body;
  const day = parseTroubleDay(body);
  if (!day || day.date !== date || day.coverage.status === 'missing') return null;
  const routes = {} as YesterdayStats['routes'];
  for (const route of YESTERDAY_ROUTES) {
    const groups = day.rush.filter(g => g.route === route);
    const total: YesterdayRoute = { ...emptyDelayGroup(), rush: emptyDelayGroup(), normal: emptyDelayGroup(), worstDelayMs: null };
    for (const group of groups) {
      for (const period of ['rush', 'normal'] as const) {
        const counts = group[period];
        total[period].runsChecked += counts.measuredBuses;
        total[period].late5 += counts.late5;
        total[period].late10 += counts.late10;
        if (counts.worstDelayMs !== null) total.worstDelayMs = Math.max(total.worstDelayMs ?? 0, counts.worstDelayMs);
      }
    }
    for (const key of ['runsChecked', 'late5', 'late10'] as const) total[key] = total.rush[key] + total.normal[key];
    routes[route] = total.runsChecked ? total : null;
  }
  // The saved day keeps its own coverage, so a day with left-out trips is not replayed again as if polls were missing.
  return { date, partial: day.coverage.status === 'partial' || hasWrongTripNames(date.replaceAll('-', '')), routes };
}

const attempt = <T>(read: () => T): T | null => {
  try { return read(); } catch { return null; }
};

/** The day with the largest New Jersey value, from complete days only: a partial day's totals are lower bounds.
 *  Days counted again from the saved originals stand in for the rows Stats saved for them. */
function bestCompleteDay(storage: HistoryStorage, field: 'distinct' | 'miles') {
  const completeMiles = field === 'miles' ? " AND COALESCE(json_extract(body, '$.milesPartial'), 0) = 0" : '';
  // The table is made with the first finished day.
  const saved = storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dale_stats_days'").toArray().length > 0;
  const row = !saved ? undefined : storage.sql.exec(`SELECT day, json_extract(body, '$.regions.nj.${field}') AS value FROM dale_stats_days
    WHERE day > ? AND json_extract(body, '$.partial') = 0${completeMiles} ORDER BY value DESC, day LIMIT 1`, RECOUNTED_DAYS.at(-1)?.[0] ?? '').toArray()[0];
  const value = row?.value;
  let best: { date: string; value: number } | null = null;
  for (const [date, distinct, miles] of RECOUNTED_DAYS) {
    const recounted = field === 'miles' ? miles : distinct;
    if (!best || recounted > best.value) best = { date, value: recounted };
  }
  if (isStatsDate(row?.day) && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && (!best || value > best.value))
    best = { date: row.day, value };
  return best;
}
const recountedSince = (since: string) => {
  const first = RECOUNTED_DAYS[0]?.[0];
  return first && first < since ? first : since;
};
function busiestDay(storage: HistoryStorage): StatsRecords['busiestDay'] {
  const best = bestCompleteDay(storage, 'distinct');
  return best && { date: best.date, distinct: best.value };
}
function mostMiles(storage: HistoryStorage): StatsRecords['mostMiles'] {
  const best = bestCompleteDay(storage, 'miles');
  return best && { date: best.date, miles: best.value };
}

function worstDelay(storage: HistoryStorage): StatsRecords['worstDelay'] {
  const row = storage.sql.exec('SELECT body FROM dale_trouble_summary WHERE method=?', METHOD_VERSION).toArray()[0];
  const summary = parseTroubleSummary(row?.body), delayMs = summary?.running.worstDelayMs;
  if (delayMs == null || !summary) return null;
  const since = summary.running.firstDate;
  return { delayMs, since: isStatsDate(since) ? since : null, sourceAt: summary.computedAt };
}

function ghostCounts(days: GhostRollup[]) {
  const totals = { scheduled: 0, moved: 0, gpsNotMoved: 0, boardNoGps: 0, neither: 0 };
  for (const day of days) {
    for (const group of day.groups) {
      for (const key of ['scheduled', 'moved', 'gpsNotMoved', 'boardNoGps', 'neither'] as const) {
        // A day with no bus GPS record says nothing about trips the board never listed: the headline leaves them out, and so does this.
        if (key !== 'neither' || day.gpsCoverage !== 'missing') totals[key] += group[key];
      }
    }
  }
  return totals;
}

/** What an app asked for: the bus numbers alone, with the trains, with those and NJ Transit's estimates, or with the times at Port Authority too. */
export type StatsParts = 'bus' | 'trains' | 'estimates' | 'terminal';
/** The days it sums are over; only a replay of old days still changes them. */
const TERMINAL_CACHE_MS = 3600_000;

export class StatsStore {
  private tally: ReturnType<typeof createStatsTally>;
  private saving?: Promise<void>;
  private lastCheckpointAttempt?: number;
  private dayTable = false;
  private cached?: { until: number; data: Promise<StatsResponse>; bodies: Partial<Record<StatsParts, Promise<string>>> };
  private trainStats: TrainStatsStore;
  private estimateStats: EstimateStatsStore;
  private terminalCache?: { until: number; value: TerminalStats | undefined };
  private ghostCache?: { day: string; until: number; value: GhostStats | null };
  /** False until the saved checkpoint was read (or found missing), so a failed read never lets a new answer overwrite it. */
  private ready = false;
  /** The newest train answer. It rides in the checkpoint: this object leaves memory seconds after each wake. */
  private trains?: TrainFleet;
  private trainsUnsaved = false;
  constructor(private storage: Storage, private budget: Budget, now: number,
    private bucket?: HistoryBucket, private troubleEnabled = false,
    private stopped?: (reason: 'storage-limit' | 'write-budget', at: number) => void,
    private terminalNow?: (now: number) => TerminalStats | undefined) {
    this.tally = createStatsTally({ now, counties: NJ_COUNTIES });
    this.trainStats = new TrainStatsStore(storage);
    this.estimateStats = new EstimateStatsStore(storage as unknown as RawHeldStorage);
  }

  private restoring?: Promise<void>;

  /** Read the saved checkpoint once; callers that arrive while a read is running share it. */
  restore(now: number): Promise<void> {
    if (this.ready) return Promise.resolve();
    this.restoring ??= this.read(now).finally(() => { this.restoring = undefined; });
    return this.restoring;
  }

  private async read(now: number) {
    const saved = await this.storage.get<Checkpoint>(KEY);
    // Allow some clock skew: after a backward clock correction the saved tally is still the newest counted history.
    // A checkpoint that does not parse is left to be replaced; otherwise stats could never resume.
    if (saved && restoreCheckpoint(this.tally, saved, now)) this.lastCheckpointAttempt = Math.min(now, saved.at, this.tally.snapshot(now).sourceAt ?? now); // when it last counted: a save of places alone is no count
    // The train list is checked by itself, so it survives a tally that has no bus answer to restore yet.
    // An answer that arrived while the checkpoint was still being read is newer than the saved one.
    if (saved) this.trains ??= readSavedTrains(saved.trains);
    this.ready = true;
  }

  /** Every vehicle seen in the newest answer. Undefined before any answer; null when the saved checkpoint cannot be read. */
  async fleet(now: number) {
    await this.restore(now).catch(() => { /* Reported as null below. */ });
    return this.ready ? this.tally.fleet(now) : null;
  }

  async fleet2(now: number, trainMaxAgeMs?: number, places?: boolean) {
    await this.restore(now).catch(() => { /* Reported as null below. */ });
    return this.ready ? this.tally.fleet2(now, this.trains, trainMaxAgeMs, places) : null;
  }

  /** Saved with the next checkpoint, which a new train answer does not let wait. */
  setTrains(trains: TrainFleet) {
    if (this.trains && trains.sourceAt <= this.trains.sourceAt) return;
    this.trains = withPlaces(trains, this.trains); this.trainsUnsaved = true;
  }

  addVehicleAnswer(bytes: Uint8Array, at: number, now = at) {
    return this.addVehicleRows(vehicleLocationRows(bytes), at, now);
  }

  async addVehicleRows(rows: unknown[] | undefined, at: number, now = at, ownTimes = false) {
    if (!this.ready) {
      // Retry the startup read first; while it keeps failing, skip counting rather than replace saved history.
      try { await this.restore(now); } catch { return; }
    }
    while (this.saving) await this.saving;
    const day = this.tally.serviceDay();
    if (!this.tally.addVehicleRows(rows, at, ownTimes)) return;
    const rolled = this.tally.serviceDay() !== day;
    if (!rolled && !this.trainsUnsaved && this.lastCheckpointAttempt !== undefined && now - this.lastCheckpointAttempt < CHECKPOINT_MS) return;
    const days = this.tally.finishedDays().filter(finished => !rolled || finished.date < day);
    this.lastCheckpointAttempt = now;
    this.saving = this.persist(now, days);
    try { await this.saving; } finally { this.saving = undefined; }
  }

  /** The main GPS feed's places for the live map. `save` for an answer that no bus list follows at once: this object leaves memory
   *  seconds after each wake, and the map would go back to older places. */
  async addOwnPlaces(rows: readonly unknown[] | undefined, at: number, now: number, save: boolean) {
    if (!rows) return;
    if (!this.ready) { try { await this.restore(now); } catch { return; } }
    while (this.saving) await this.saving;
    if (!this.tally.addOwnPlaces(rows, at) || !save) return;
    // Its own save: it never counts as the one a poll's counts wait for (Codex and CodeRabbit on #706).
    this.saving = this.persist(now, []);
    try { await this.saving; } finally { this.saving = undefined; }
  }

  /** Saves a train answer that no bus answer carried into a checkpoint, as when the bus feed fails on this wake. */
  async saveTrains(now: number) {
    if (!this.trainsUnsaved) return;
    // After a restart nothing else may have read the checkpoint yet; never save over one that was not read.
    if (!this.ready) await this.restore(now);
    if (!this.ready) return;
    while (this.saving) await this.saving;
    if (!this.trainsUnsaved) return;
    this.lastCheckpointAttempt = now;
    this.saving = this.persist(now, []);
    try { await this.saving; } finally { this.saving = undefined; }
  }

  private reserveStatsWrite(now: number) {
    const size = this.storage.sql.databaseSize;
    const hasSpace = Number.isSafeInteger(size) && size < DATABASE_HEADROOM_BYTES;
    if (hasSpace && this.budget.reserveSpareWrites(1, now, KEEP_WRITES)) return true;
    this.stopped?.(hasSpace ? 'write-budget' : 'storage-limit', now);
    return false;
  }

  private async persist(now: number, days: ReturnType<typeof this.tally.finishedDays>) {
    // A newly finished day enters the checkpoint before an ensuing save publishes it as an immutable row.
    if (days.length) {
      try {
        this.dayTable ||= this.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dale_stats_days'").toArray().length > 0;
        if (!this.dayTable && this.reserveStatsWrite(now)) {
          this.storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_stats_days(day TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID');
          this.dayTable = true;
        }
        if (this.dayTable) {
          // Keep pending days in order so a refused write leaves that day and all later days for retry.
          for (const day of days.sort((a, b) => a.date.localeCompare(b.date))) {
            if (!this.reserveStatsWrite(now)) break;
            // A crash before the next checkpoint can replay an inserted row. Its original body wins.
            this.storage.sql.exec('INSERT INTO dale_stats_days(day,body) VALUES(?,?) ON CONFLICT(day) DO NOTHING',
              day.date, JSON.stringify(day));
            this.tally.markFinishedThrough(day.date);
          }
        }
      } catch { /* Pending finished days remain in memory for retry. */ }
    }
    try {
      if (this.reserveStatsWrite(now)) {
        const trains = this.trains;
        await this.storage.put(KEY, { at: now, tally: this.tally.serialize(), trains });
        if (trains === this.trains) this.trainsUnsaved = false;
      }
    } catch { /* Keep counting and retry at the next checkpoint. */ }
  }

  /** Null while the saved checkpoint cannot be read, so the caller answers "try again" instead of "not turned on". */
  async body(now: number, parts: StatsParts = 'bus'): Promise<string | null> {
    if (!this.ready) { try { await this.restore(now); } catch { return null; } }
    const slice = this.tally.snapshot(now);
    if (slice.sourceAt === null || slice.since === null) return JSON.stringify(STATS_OFF);
    // After a short backward clock correction the last answer looks newer than now: hold publishing until the clock
    // passes it, so the page keeps its last good numbers instead of getting an answer it must reject.
    if (slice.sourceAt > now) return null;
    if (!this.cached || now >= this.cached.until) {
      const base = { ...slice, sourceAt: slice.sourceAt, since: slice.since };
      this.cached = { until: now + CACHE_MS, data: this.build(base), bodies: {} };
    }
    const cache = this.cached;
    return cache.bodies[parts] ??= cache.data.then(body => {
      // A failed read of the trains or the estimates has no bearing on the bus numbers.
      const trains = parts === 'bus' ? undefined : attempt(() => this.trainStats.read());
      const estimates = parts === 'estimates' || parts === 'terminal' ? attempt(() => this.estimateStats.read()) : undefined;
      const terminal = parts === 'terminal' ? attempt(() => this.terminal(now)) : undefined;
      return JSON.stringify({ ...body, ...(trains && { trains }), ...(estimates && { estimates }), ...(terminal && { terminal }) });
    });
  }

  private terminal(now: number): TerminalStats | undefined {
    if (!this.terminalCache || now >= this.terminalCache.until) this.terminalCache = { until: now + TERMINAL_CACHE_MS, value: this.terminalNow?.(now) };
    return this.terminalCache.value;
  }

  private async build(base: Omit<AvailableStats, 'yesterday' | 'ghost' | 'records'>): Promise<StatsResponse> {
    const today = statsClock(base.generatedAt).day;
    const delays = this.troubleEnabled ? attempt(() => yesterday(this.storage, shift(today, -1))) : null;
    const records: StatsRecords = {
      since: recountedSince(base.since),
      worstDelay: this.troubleEnabled ? attempt(() => worstDelay(this.storage)) : null,
      busiestDay: attempt(() => busiestDay(this.storage)),
      mostMiles: attempt(() => mostMiles(this.storage)),
    };
    // Ghost rollups are searched from the Eastern calendar date, so midnight (not 3 AM) moves the two-day window.
    const ghost = await this.ghost(statsDate(localYmd(base.generatedAt, STATS_ZONE)), base.generatedAt);
    return { ...base, yesterday: delays, records, ghost };
  }

  private async ghost(today: string, now: number) {
    if (!this.bucket || !this.troubleEnabled) return null;
    if (this.ghostCache?.day === today && now < this.ghostCache.until) return this.ghostCache.value;
    let timer: ReturnType<typeof setTimeout> | undefined, expired = false;
    const value = await Promise.race([this.readGhost(today, now, () => expired).catch(() => null),
      new Promise<null>(resolve => { timer = setTimeout(() => { expired = true; resolve(null); }, 5_000); })])
      .finally(() => clearTimeout(timer));
    this.ghostCache = { day: today, until: now + (value === null ? CACHE_MS : GHOST_CACHE_MS), value };
    return value;
  }

  private async readGhost(today: string, now: number, expired: () => boolean): Promise<GhostStats | null> {
    const bucket = this.bucket!;
    // Dates run from today back 8 days. Today never has a rollup, so the newest is yesterday's or, before that is
    // written, the day before; if neither exists there is no ghost section. Then read the 7 days ending on it.
    const dates = Array.from({ length: 9 }, (_, i) => shift(today, -i));
    if (!new OwnerHistory(this.storage).reserve(0, 2 * dates.length, now,
      (units, at) => this.budget.reserveReadWrites(units, at, KEEP_WRITES))) return null;
    const days: (GhostRollup | null)[] = [];
    let start = -1;
    for (const date of dates) {
      if (expired()) return null;
      if (start < 0 && days.length === 3) return null;
      if (start >= 0 && days.length === start + 7) break;
      const day = await readGhostRollup(bucket, date);
      if (start < 0 && day) start = days.length;
      days.push(day);
    }
    if (start < 0) return null;
    const latest = days[start]!, daily = ghostCounts([latest]);
    const weekDays = days.slice(start, start + 7).filter((day): day is GhostRollup => day !== null);
    const oftenMissing = attempt(() => {
      const checkpoint = readGhostRuns(this.storage);
      // Runs judged under an older rule restart at the next nightly save.
      if (!checkpoint?.through || checkpoint.through !== latest.date || !ghostRunsCurrent(checkpoint)) return null;
      // A skipped day matters only while some kept run history reaches back to it; older skips no longer change any row.
      const oldest = Object.values(checkpoint.runs).reduce((min, group) => {
        const date = group.runs.at(-1)?.[0];
        return date && date < min ? date : min;
      }, latest.date);
      if (readGhostSkippedDays(this.storage)?.some(day => {
        const date = typeof day === 'string' ? day : day.date;
        return date >= oldest && date <= latest.date;
      })) return null;
      const flagged = new Set(TROUBLE_ROUTES.flatMap(route => oftenMissingRuns(checkpoint.runs, route, latest.date))
        .map(trip => JSON.stringify(trip.key)));
      // After a restart an empty list is not yet evidence while an erased key could still hide a miss.
      if (flagged.size === 0 && !ghostRunsComplete(checkpoint)) return null;
      // Route, time, last stop name and the run pattern only: no trip or stop IDs leave the Worker.
      return Object.values(checkpoint.runs).filter(group => flagged.has(JSON.stringify(group.key))).map(group => ({
        route: group.key[0], scheduledAt: group.scheduledAt, to: group.stopNames?.[1]?.slice(0, 80) || null,
        runs: group.runs.slice(0, 7).reverse().map(([, missed]) => missed) })).sort((a, b) => b.runs.filter(Boolean).length - a.runs.filter(Boolean).length || a.scheduledAt - b.scheduledAt)
        .slice(0, STATS_OFTEN_MAX);
    });
    // Headline counts only trips with no bus GPS (plan 2026-12-07); GPS that never moved stays in the week table.
    // A day with no bus GPS record at all says nothing about trips the board never listed (the Often missing rule).
    return { through: latest.date, latest: daily.boardNoGps + (latest.gpsCoverage === 'missing' ? 0 : daily.neither),
      week: weekDays.length === 7 ? ghostCounts(weekDays) : null,
      partial: weekDays.some(day => day.gpsCoverage !== 'complete' || day.boardCoverage !== 'complete'
        || day.groups.some(g => g.gpsUnknown > 0)), oftenMissing };
  }
}
