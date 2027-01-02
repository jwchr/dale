// "How sure are we?" aggregates (#91), kept in the collector's own SQLite object. See docs/ARRIVAL_CONFIDENCE.md.
// Folds run inside the history alarm, at most hourly, from the private hot batches, and reserve SQLite writes only
// from the collector's spare daily margin (never the normal collection/archive/prune reservations). Rows are
// aggregate cells only: no vehicle ID, coordinate, trip ID or raw sample is stored or returned here. Coordinates are
// read from the batches only to estimate stop passes; continuity keeps a position along the trip and a short bus tag
// (`busTag`) for at most 30 minutes, never a coordinate or a bus number.
import { addToCell, alreadyCounted, cellId, deriveArrivals, deriveTerminalArrivals, emptyRow, rowId, summarize, summarizeSeasons, MIN_CONFIDENCE_SAMPLES,
  type ArrivalEvent, type ConfidenceAnswer, type ConfidenceKey, type ConfidenceRow, type Continuity, type GpsContinuity, type TerminalContinuity } from '../src/domain/arrivalConfidence';
import { comparableDates, comparedWith, isOrdinaryDate, type DayWeather } from '../src/domain/comparableDays';
import { busTag, standInPositions, validFix } from '../src/domain/gpsArrivals';
import type { VehicleObservation } from '../src/domain/lock';
import { LIVE_SOURCE } from '../src/domain/liveBus';
import type { Dataset } from '../src/domain/types';
import { addDays, localYmd } from '../src/domain/time';
import type { OldNew, ReplayCheck } from '../src/domain/arrivalDaysCompare';
import { ArrivalDays, MAX_ROW_BYTES, noDays, type DaysCounters, type HourPlace } from './arrival-days';
import { terminalStats } from './terminal-stats';
import type { TerminalStats } from '../src/domain/stats';
import type { HistoryStorage } from './history-journal';
import type { ScheduleCopy } from './schedule-copy';

/**
 * Which history answers: the one kept by day, since the archive replay checked it (docs/ARRIVAL_CONFIDENCE.md). Both are
 * still written, so changing this back to false loses nothing.
 */
export const ANSWER_FROM_DAYS = true;
export const CONFIDENCE_SOURCE = `${LIVE_SOURCE}, measured by Dale`;
/** What an ordinary question is compared with. Its three day types are apart already. */
const ORDINARY = 'ordinary';
export const FOLD_MS = 3600_000, CATCH_UP_MS = 300_000, MAX_FOLD_BATCHES = 240, FIRST_CONTEXT_MS = 15 * 60_000;
// D121: 900 MB beside the 400 MB journal still leaves the other side stores about 500 MB under the shared 1.8 GB room.
export const MAX_CONFIDENCE_BYTES = 900_000_000, DATABASE_HEADROOM_BYTES = 1_800_000_000;
/** Reserve units from the collector's spare daily write margin; false = not now. `keep` leaves margin for others. */
export type SpareWrites = (units: number, now: number, keep?: number) => boolean;
export interface FoldCounters { arrivals: number; duplicates: number; refusedRowLimit: number; skipped: Record<string, number>; dayArrivals: number }
interface Meta extends Omit<FoldCounters, 'dayArrivals'> {
  v: 1; reason: 'waiting' | 'ready' | 'write-budget' | 'storage-limit' | 'error';
  checkpoint?: number; continuity: Continuity; gps?: GpsContinuity; terminal?: TerminalContinuity; folds: number; cells: number; rows: number; bytes: number;
  possibleGaps: number; otherSchedule: number; failures: number; lastFoldAt?: number;
  /** The same history kept by day (`arrival-days.ts`), written in the same transactions. */
  days?: DaysCounters;
}
/** What the weather was on a date, the date of an unusual day, and today's date while storm warnings are out. */
export interface Asked { weather: (serviceDate: string) => DayWeather; date?: string; stormDate?: string }
/** Both kinds of history share one cap; passing it undoes the whole transaction. */
class HistoryFull extends Error {}
const initial = (): Meta => ({ v: 1, reason: 'waiting', continuity: {}, folds: 0, cells: 0, rows: 0, bytes: 0, arrivals: 0, duplicates: 0,
  refusedRowLimit: 0, skipped: {}, possibleGaps: 0, otherSchedule: 0, failures: 0 });
const historyBytes = (meta: Meta) => meta.bytes + (meta.days?.bytes ?? 0);
const bytesOf = (text: string) => new TextEncoder().encode(text).byteLength;

/**
 * Only the normalized stop-call fields and position of a private batch. A bus number becomes a short tag right here; a
 * coordinate that is not finite, out of range or 0,0 becomes 0,0, which every consumer treats as no fix.
 */
export function batchSamples(body: unknown): VehicleObservation[] {
  const records = (body as { records?: unknown })?.records;
  if (!Array.isArray(records)) return [];
  const out: VehicleObservation[] = [];
  for (const r of records) {
    const o = (r as { observation?: Partial<VehicleObservation> })?.observation;
    if (!o || typeof o.tripInstanceId !== 'string' || o.tripInstanceId.length > 256 || !Number.isSafeInteger(o.observedAt) || o.observedAt! <= 0) continue;
    const call = o.stopCall;
    const stopCall = call && call.status === 'stopped_at' && typeof call.stopId === 'string' && Number.isSafeInteger(call.stopIndex) && call.stopIndex >= 0
      ? { status: 'stopped_at' as const, stopId: call.stopId, stopIndex: call.stopIndex } : undefined;
    const fix = validFix(o) ? { lat: o.lat, lon: o.lon } : { lat: 0, lon: 0 };
    out.push({ tripInstanceId: o.tripInstanceId, vehicleId: busTag(o.vehicleId), observedAt: o.observedAt!, ...fix, ...(stopCall ? { stopCall } : {}) });
  }
  return out;
}

/** Every position arrivals are worked out from: the main feed's records, then the second feed's. The estimate scorer keeps to `batchSamples`. */
export const arrivalSamples = (body: unknown): VehicleObservation[] =>
  [...batchSamples(body), ...batchSamples({ records: standInPositions(body).map(observation => ({ observation })) })];

export class ArrivalConfidence {
  private nextCheckAt = 0;
  private nextNoteAt = 0;
  private readonly days: ArrivalDays;
  /** The earlier schedule the next batches were saved under: its key alone until it is loaded, null when it has no valid copy. */
  private earlier?: { contextKey: string; ds?: Dataset | null };
  /** Why the last apply() refused, so health names the real limit (Neon DEEP Nov 26). */
  private refusal: 'storage-limit' | 'write-budget' = 'write-budget';
  constructor(private readonly storage: HistoryStorage, private readonly ds: Dataset, private readonly contextKey: string,
    private readonly stopped?: (reason: 'storage-limit' | 'write-budget', at: number) => void, private readonly fromDays = ANSWER_FROM_DAYS,
    private readonly copy?: ScheduleCopy) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_arrival_meta (id INTEGER PRIMARY KEY CHECK(id IN (1,2)), body TEXT NOT NULL)');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_arrival_rows (route TEXT NOT NULL, direction INTEGER NOT NULL, day_type TEXT NOT NULL, hour INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(route,direction,day_type,hour)) WITHOUT ROWID');
    this.days = new ArrivalDays(storage);
  }
  private read(): Meta {
    const row = this.storage.sql.exec('SELECT body FROM dale_arrival_meta WHERE id=1').toArray()[0];
    if (!row) return initial();
    const meta = JSON.parse(String(row.body)) as Meta;
    if (meta.v !== 1 || !Number.isSafeInteger(meta.bytes) || meta.bytes < 0) throw new Error('confidence-state-invalid');
    return meta;
  }
  private write(meta: Meta) {
    this.storage.sql.exec('INSERT INTO dale_arrival_meta(id,body) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body', JSON.stringify(meta));
  }
  readExtra(): unknown {
    const row = this.storage.sql.exec('SELECT body FROM dale_arrival_meta WHERE id=2').toArray()[0];
    return row ? JSON.parse(String(row.body)) : undefined;
  }
  writeExtra(value: unknown) {
    this.storage.sql.exec('INSERT INTO dale_arrival_meta(id,body) VALUES(2,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body', JSON.stringify(value));
  }
  private row(key: ConfidenceKey): { row: ConfidenceRow; bytes: number } | undefined {
    const id = rowId(key);
    const found = this.storage.sql.exec('SELECT body FROM dale_arrival_rows WHERE route=? AND direction=? AND day_type=? AND hour=?', id.route, id.direction, id.dayType, id.hour).toArray()[0];
    if (!found) return;
    const text = String(found.body), row = JSON.parse(text) as ConfidenceRow;
    if (row.v !== 1 || typeof row.cells !== 'object' || row.cells === null) throw new Error('confidence-row-invalid');
    return { row, bytes: bytesOf(text) };
  }
  /**
   * The endpoint's answer for one key, aggregates only. With `asked`, like is compared with like: only ordinary days without
   * a storm count, or for a holiday or Christmas-week date the same days of past seasons.
   */
  answer(key: ConfidenceKey, pool = false, asked?: Asked): ConfidenceAnswer {
    if (this.fromDays) return this.answerFromDays(key, pool, asked);
    // The old table has no dates, so it cannot answer for one day of the year.
    if (asked?.date !== undefined) throw new Error('confidence-dates-unavailable');
    const cells = this.row(key)?.row.cells, id = cellId(key);
    return summarize(cells && Object.hasOwn(cells, id) ? cells[id] : undefined, key, CONFIDENCE_SOURCE, pool ? cells : undefined);
  }
  private answerFromDays(key: ConfidenceKey, pool: boolean, asked?: Asked): ConfidenceAnswer {
    const counts = asked && comparableDates(asked.weather, asked.date), timeZone = this.ds.meta.timezone;
    const compared = asked && { compared: asked.date === undefined ? ORDINARY : comparedWith(asked.date), ...(asked.stormDate ? { stormDate: asked.stormDate } : {}) };
    if (asked?.date !== undefined && !isOrdinaryDate(asked.date)) return { ...summarizeSeasons(this.days.cells(key, timeZone, true, counts), key, CONFIDENCE_SOURCE), ...compared };
    const cells = this.days.cells(key, timeZone, pool, counts);
    const answer = { ...summarize(cells[cellId(key)], key, CONFIDENCE_SOURCE, pool ? cells : undefined), ...compared };
    if (answer.state === 'ready' && answer.scope === 'hour') return answer;
    const meta = this.read(), days = meta.checkpoint === undefined ? undefined : this.days.scheduled(key, meta.checkpoint, meta.days?.since?.[key.route], timeZone, counts);
    return days ? { ...answer, scheduledDays: days } : answer;
  }
  /** How late each line really reached Port Authority on the ordinary weekdays of the last weeks: totals only, for Stats. */
  terminalStats(now: number, weatherOn: (serviceDate: string) => DayWeather): TerminalStats | undefined { return terminalStats(this.ds, this.days, now, weatherOn); }
  /** The proof before the switch: a replayed batch, and then both histories side by side. No write. */
  checkReplay(events: readonly ArrivalEvent[], out: ReplayCheck, matched: Record<string, number>, recent: ReadonlySet<string>) { return this.days.check(this.days.batch(events), out, matched, recent); }
  compareHistories(after: HourPlace | undefined, out: OldNew, arrivals: Record<string, number>) { return this.days.compare(after, this.ds.meta.timezone, out, arrivals); }
  /** The newest batch the live fold has counted. */
  foldedTo(): number | undefined { return this.read().checkpoint; }
  /** Dry run: how many events would be new, without any write. */
  countNew(events: readonly ArrivalEvent[]) {
    const cache = new Map<string, ConfidenceRow | undefined>();
    let fresh = 0, counted = 0;
    const seen = new Set<string>();
    for (const e of events) {
      if (e.how === 'terminal') continue; // `apply` leaves them out of the old table too
      const rk = JSON.stringify(rowId(e.key));
      if (!cache.has(rk)) cache.set(rk, this.row(e.key)?.row);
      const cells = cache.get(rk)?.cells, id = cellId(e.key), mark = JSON.stringify([rk, id, e.serviceDate]);
      if (seen.has(mark) || alreadyCounted(cells && Object.hasOwn(cells, id) ? cells[id] : undefined, e.serviceDate)) counted++;
      else { fresh++; seen.add(mark); }
    }
    return { fresh, counted, dayArrivals: this.days.countNew(this.days.batch(events)) };
  }
  /**
   * Merge events into both histories. Reserves the most rows it can write, plus 2 and `extraUnits`, then
   * commits rows, meta and `commit` (the caller's own checkpoint) in one transaction. Returns undefined when the
   * write budget or storage guard refuses, so the caller keeps its checkpoint and retries later.
   */
  apply(events: readonly ArrivalEvent[], now: number, reserve: SpareWrites, options: { keep?: number; extraUnits?: number; update?: (meta: Meta) => void; commit?: (counters: FoldCounters) => void } = {}): FoldCounters | undefined {
    const meta = this.read();
    const counters: FoldCounters = { arrivals: 0, duplicates: 0, refusedRowLimit: 0, skipped: {}, dayArrivals: 0 };
    const rows = new Map<string, { key: ConfidenceKey; row: ConfidenceRow; before: number; isNew: boolean; added: number; newCells: number }>();
    for (const e of events) {
      // The old table does not say how a time was measured, so it could never let go of these again. Only the history by day takes them.
      if (e.how === 'terminal') continue;
      const rk = JSON.stringify(rowId(e.key));
      let entry = rows.get(rk);
      if (!entry) {
        const found = this.row(e.key);
        entry = { key: e.key, row: found?.row ?? emptyRow(), before: found?.bytes ?? 0, isNew: !found, added: 0, newCells: 0 };
        rows.set(rk, entry);
      }
      const id = cellId(e.key), old = Object.hasOwn(entry.row.cells, id) ? entry.row.cells[id] : undefined, next = addToCell(old, e);
      if (next === old) { counters.duplicates++; continue; }
      entry.row.cells[id] = next; entry.added++; if (!old) entry.newCells++;
    }
    let delta = 0, cells = 0, newRows = 0;
    const writes: { key: ConfidenceKey; text: string }[] = [];
    for (const entry of rows.values()) {
      if (!entry.added) continue;
      const text = JSON.stringify(entry.row), size = bytesOf(text);
      // A full row keeps its existing cells; its new arrivals are refused and counted, never silently dropped.
      if (size > MAX_ROW_BYTES) { counters.refusedRowLimit += entry.added; continue; }
      writes.push({ key: entry.key, text }); delta += size - entry.before; cells += entry.newCells; counters.arrivals += entry.added;
      if (entry.isNew) newRows++;
    }
    rows.clear(); // the parsed rows are written as text; free them before the rows kept by day are read
    const byDay = this.days.batch(events);
    const size = this.storage.sql.databaseSize;
    // Leave the collector's own 2 GB database guard well clear, and keep these aggregates within their own cap.
    if (events.length && (!Number.isSafeInteger(size) || size >= DATABASE_HEADROOM_BYTES)) return this.refuse('storage-limit', now);
    // Known to pass the cap already: refuse before paying for writes. commit() checks again with the rows kept by day.
    if (delta > 0 && historyBytes(meta) + delta > MAX_CONFIDENCE_BYTES) return this.refuse('storage-limit', now);
    if (!reserve(writes.length + this.days.units(byDay) + 2 + (options.extraUnits ?? 0), now, options.keep)) return this.refuse('write-budget', now);
    return this.commit(now, latest => {
      for (const w of writes) {
        const id = rowId(w.key);
        this.storage.sql.exec('INSERT INTO dale_arrival_rows(route,direction,day_type,hour,body) VALUES(?,?,?,?,?) ON CONFLICT(route,direction,day_type,hour) DO UPDATE SET body=excluded.body',
          id.route, id.direction, id.dayType, id.hour, w.text);
      }
      counters.dayArrivals = this.days.write(byDay, latest.days ??= noDays());
      latest.bytes += delta; latest.cells += cells; latest.rows += newRows; latest.arrivals += counters.arrivals;
      latest.duplicates += counters.duplicates; latest.refusedRowLimit += counters.refusedRowLimit;
      options.update?.(latest);
    }, () => options.commit?.(counters)) && counters;
  }
  private refuse(reason: 'storage-limit' | 'write-budget', now: number): undefined { this.refusal = reason; this.stopped?.(reason, now); }
  /** One transaction: the change, the counters and the caller's own checkpoint. Undone and refused when it would pass the cap. */
  private commit(now: number, change: (meta: Meta) => void, after?: () => void): true | undefined {
    try {
      this.storage.transactionSync(() => {
        const meta = this.read(), before = historyBytes(meta);
        change(meta);
        if (historyBytes(meta) > Math.max(before, MAX_CONFIDENCE_BYTES)) throw new HistoryFull();
        this.write(meta);
        after?.();
      });
      return true;
    } catch (error) { if (!(error instanceof HistoryFull)) throw error; return this.refuse('storage-limit', now); }
  }
  /**
   * Note some of a service date's scheduled stop times, so a later answer can say on how many scheduled days a time was
   * measured. `incomplete` when another schedule of that date cannot be read. 'saved' after the last part, 'done' when there was nothing
   * left to note, 'not-covered' when the schedule has no trip that day, 'refused' at a limit.
   */
  noteDate(ds: Dataset | null, contextKey: string, date: string, now: number, reserve: SpareWrites, options: { keep?: number; recheck?: boolean; incomplete?: boolean; commit?: (done: boolean) => void } = {}): 'saved' | 'done' | 'more' | 'not-covered' | 'refused' {
    const step = this.days.nextStep(ds, contextKey, date, options.recheck, options.incomplete);
    if (typeof step === 'string') return step;
    const size = this.storage.sql.databaseSize;
    if (!Number.isSafeInteger(size) || size >= DATABASE_HEADROOM_BYTES || historyBytes(this.read()) >= MAX_CONFIDENCE_BYTES) { this.refuse('storage-limit', now); return 'refused'; }
    if (!reserve(step.rows.length + 3, now, options.keep)) { this.refuse('write-budget', now); return 'refused'; }
    if (!this.commit(now, meta => this.days.writeStep(step, meta.days ??= noDays()), () => options.commit?.(step.done))) return 'refused';
    return step.done ? 'saved' : 'more';
  }
  /**
   * Today's scheduled stop times, a part at each call, and yesterday's if they were not finished. Early in the day on
   * purpose: the next weekly schedule no longer has the days before it. A schedule that arrives later today is noted
   * too; yesterday keeps the one it ran under. Never throws into collection: a refusal or a
   * failure waits an hour, and a failure is counted apart from the live fold's.
   */
  noteToday(now: number, reserve: SpareWrites): void {
    if (now < this.nextNoteAt) return;
    try {
      const today = localYmd(now, this.ds.meta.timezone);
      for (const date of [addDays(today, -1), today]) {
        const result = this.noteDate(this.ds, this.contextKey, date, now, reserve, { recheck: date === today });
        if (result === 'more' || result === 'saved') return;
        if (result === 'refused') { this.nextNoteAt = now + FOLD_MS; return; }
      }
      this.nextNoteAt = now + CATCH_UP_MS;
    } catch {
      this.nextNoteAt = now + FOLD_MS;
      this.countFailure(now, reserve, meta => { (meta.days ??= noDays()).noteFailures++; });
    }
  }
  /** Two units: the journal's reservation row and this meta row. With no spare budget the failure goes uncounted. */
  private countFailure(now: number, reserve: SpareWrites, count: (meta: Meta) => void) {
    try { if (reserve(2, now)) this.storage.transactionSync(() => { const meta = this.read(); count(meta); this.write(meta); }); } catch { /* counted next time */ }
  }
  /** Hourly live fold over the private hot batches. Never throws into collection; failures back off and are counted. */
  fold(now: number, reserve: SpareWrites): void {
    if (now < this.nextCheckAt) return;
    try { this.foldOnce(now, reserve); }
    catch {
      this.nextCheckAt = now + FOLD_MS;
      this.countFailure(now, reserve, meta => { meta.failures++; meta.reason = 'error'; });
    }
  }
  /** The fold in the collection alarm. Batches from before a schedule switch wait here for the schedule they were saved under. */
  async foldAll(now: number, reserve: SpareWrites): Promise<void> {
    this.fold(now, reserve);
    const contextKey = this.earlier?.contextKey;
    if (contextKey === undefined || !this.copy) return;
    try {
      this.earlier = { contextKey, ds: await this.copy(contextKey, now, reserve) };
      this.fold(now, reserve);
    } catch {
      // Tried again while the batches are in the 6-hour hot table. The checkpoint has not moved.
      this.nextCheckAt = now + CATCH_UP_MS;
      this.countFailure(now, reserve, meta => { meta.failures++; });
    } finally { this.earlier = undefined; }
  }
  private foldOnce(now: number, reserve: SpareWrites) {
    const meta = this.read();
    const oldest = this.storage.sql.exec('SELECT MIN(attempt) AS a FROM dale_history_batches').toArray()[0]?.a;
    if (oldest === null || oldest === undefined) { this.nextCheckAt = now + FOLD_MS; return; }
    let checkpoint = meta.checkpoint, continuity = meta.continuity, gps = meta.gps ?? {}, terminal = meta.terminal ?? {}, missed = 0;
    const firstFold = checkpoint === undefined;
    // First fold: the first 15 retained minutes only seed continuity, so a bus already stopped is not a new arrival.
    if (checkpoint === undefined) checkpoint = Number(oldest) - 1;
    else if (Number(oldest) > checkpoint + 45_000) { missed = 1; continuity = {}; gps = {}; terminal = {}; }
    const rows = this.storage.sql.exec('SELECT attempt,context_key,body FROM dale_history_batches WHERE attempt>? ORDER BY attempt LIMIT ?', checkpoint, MAX_FOLD_BATCHES);
    const events: ArrivalEvent[] = [], skipped: Record<string, number> = {};
    let count = 0, other = 0, last = checkpoint, contextKey: string | undefined, ds: Dataset | null = this.ds, switched = false;
    // Read one batch after another, exactly as the replay does (`ArrivalBackfill.run`), so both work out the same arrivals
    // whatever order the two feeds' positions come in. The Worker cursor is iterable, so raw bodies are released one at a time.
    for (const row of rows as typeof rows & Iterable<Record<string, unknown>>) {
      // One fold reads batches of one schedule. After a switch the next fold goes on with the next one.
      if (contextKey === undefined) {
        contextKey = String(row.context_key);
        if (contextKey !== this.contextKey) {
          const copy = this.earlier?.contextKey === contextKey ? this.earlier.ds : undefined;
          if (copy === undefined && this.copy) { this.earlier = { contextKey }; return; }
          ds = copy ?? null;
        }
      } else if (String(row.context_key) !== contextKey) { switched = true; break; }
      count++; last = Number(row.attempt);
      if (!ds) { other++; continue; }
      const samples = arrivalSamples(JSON.parse(String(row.body))), derived = deriveArrivals(ds, samples, continuity, gps), atTerminal = deriveTerminalArrivals(ds, samples, terminal);
      continuity = derived.continuity; gps = derived.gps; terminal = atTerminal.continuity;
      if (firstFold && last <= Number(oldest) + FIRST_CONTEXT_MS) continue;
      events.push(...derived.events, ...atTerminal.events);
      for (const [reason, n] of [...Object.entries(derived.skipped), ...Object.entries(atTerminal.skipped)]) skipped[reason] = (skipped[reason] ?? 0) + n;
    }
    if (!count) { this.nextCheckAt = now + FOLD_MS; return; }
    const more = switched || count === MAX_FOLD_BATCHES;
    const result = this.apply(events, now, reserve, { update: (m) => {
      m.checkpoint = last; m.continuity = continuity; m.gps = gps; m.terminal = terminal; m.folds++; m.lastFoldAt = now; m.reason = 'ready';
      m.possibleGaps += missed; m.otherSchedule += other;
      for (const [reason, n] of Object.entries(skipped)) m.skipped[reason] = (m.skipped[reason] ?? 0) + n;
    } });
    if (!result) {
      this.nextCheckAt = now + FOLD_MS;
      const reason = this.refusal;
      if (meta.reason !== reason && reserve(2, now)) this.storage.transactionSync(() => { const m = this.read(); m.reason = reason; this.write(m); });
      return;
    }
    this.nextCheckAt = now + (more ? CATCH_UP_MS : FOLD_MS);
  }
  /** Health: counts and limits only. */
  status() {
    const all = this.read(), { continuity: _private, gps: _gps, terminal: _terminal, checkpoint, ...meta } = all;
    return { available: true, ...meta, bytes: historyBytes(all), days: { ...(meta.days ?? noDays()), ...this.days.dates() }, checkpointAt: checkpoint ?? null, minimumSamples: MIN_CONFIDENCE_SAMPLES,
      byteLimit: MAX_CONFIDENCE_BYTES, rowByteLimit: MAX_ROW_BYTES, foldIntervalMs: FOLD_MS };
  }
}
