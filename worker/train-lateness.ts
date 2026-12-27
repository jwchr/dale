import { STATS_ZONE } from '../src/domain/stats';
import { addDays, localYmd, validServiceDate } from '../src/domain/time';
import { createTrainLatenessState, finishTrainDay, foldTrainUpdates, parseTrainLatenessState, trainLatenessWindow,
  type TrainDayRow, type TrainLatenessState, type TrainUpdateFeed } from '../src/domain/trainLateness';
import { digestHex, sha256, sha256BytesHex } from './archive-digest';
import { archiveUsage, debitArchiveUsage } from './archive-ledger';
import { DATABASE_HEADROOM_BYTES } from './arrival-confidence';
import { MAX_ROW_BYTES } from './arrival-days';
import type { ArchiveReader } from './arrival-backfill';
import { A_LIMIT, B_LIMIT, CORRIDOR_RESERVE, type HistoryArchive, type HistoryBucket } from './history-archive';
import type { HistoryJournal, HistoryStorage, LimitReason } from './history-journal';
import { RAW_RESPONSE_MAX_BYTES } from './njt-client';
import { RawOriginals, originalsCursor, type OriginalsCursor } from './raw-originals';
import { decodeTrainLatenessFeed } from './train-lateness-feed';
import { ArchiveFailure, STEP_MS, archiveIO } from './transit-trouble-archive';
import { DAY_MS, integer, isoDate, object, utcDate } from './transit-trouble-reducer';

export const TRAIN_LATENESS_METHOD = 1;
/** One day saved as single files holds up to 3,120 answers in its 26 hours, two reads each, so about 6,240 reads and 100 steps.
 * Dec 27, 2026: 7,200 reads had no room for the end of the day before, so the count stopped at 94%. These fit about 12 days,
 * so every saved day since November 25 is counted within about three (31 days are about 195,000 of the 9 million Class B
 * operations of 32 days), and afterwards one day a night. */
export const TRAIN_LATENESS_LIMITS = { steps: 2_000, a: 3_000, b: 100_000, writes: 12_500 } as const;
/** Room for one whole day of single files and its retries. An older day starts only with this much left today, so filling in
 * old days never runs into a limit or takes the newest day's share. */
const ONE_DAY = { steps: 150, a: 200, b: 8_000, writes: 1_000 } as const;
const METHOD = TRAIN_LATENESS_METHOD, LIMITS = TRAIN_LATENESS_LIMITS;
export const TRAIN_LATENESS_FEED = 'rail-getTripUpdates';
/** The first service day with any saved rail answer. Nothing can ever appear before it. */
const FIRST_DAY = '2026-11-25';
/** A finished day the archive held nothing for. It is kept so older days are still reached, and never shown. */
const HAS_DATA = "json_extract(body,'$.empty') IS NULL";
const MINUTE = 60_000, KEEP_WRITES = 2500;
const midnight = (date: string) => Date.parse(date + 'T00:00:00Z');
const nextUtc = (now: number) => midnight(utcDate(now)) + DAY_MS;
const refusalRetry = ({ reason, at }: Event<Refusal>) =>
  reason === 'spare-writes' || reason === 'database-size' ? at + MINUTE : nextUtc(at);
const count = (value: unknown): value is number => integer(value) && value >= 0;
const compact = (date: string) => date.replaceAll('-', '');
const dateString = (date: unknown): date is string => typeof date === 'string' && validServiceDate(compact(date)) && isoDate(compact(date)) === date;
const zero = () => ({ steps: 0, a: 0, b: 0, writes: 0 });
type Budget = ReturnType<typeof zero>;
const REFUSALS = ['steps', 'class-a', 'class-b', 'writes', 'spare-writes', 'database-size', 'archive-space', 'checkpoint-size'] as const;
type Refusal = typeof REFUSALS[number];
const FAILURES = ['archive-retry', 'archive-timeout', 'checkpoint-invalid', 'result-readback', 'step-failed'] as const;
type Failure = typeof FAILURES[number];
type Event<T> = { reason: T; at: number };
/** `allowed` is the daily limit that stopped the job, so a stop lasts only while that limit stands. */
type LimitEvent = Event<Refusal> & { allowed?: number };
const dailyLimit = (reason: Refusal): number | undefined => reason === 'steps' ? LIMITS.steps : reason === 'class-a' ? LIMITS.a
  : reason === 'class-b' ? LIMITS.b : reason === 'writes' ? LIMITS.writes : undefined;
type Control = {
  utc: string; used: Budget;
  lastFailure?: Event<Failure>; lastLimit?: LimitEvent;
};
type Checkpoint = { cursor: OriginalsCursor; state: TrainLatenessState; unreadable: number; found: boolean; done: boolean };
type Day = ReturnType<typeof finishTrainDay>;
export type SavedTrainDay = { date: string; completeness: Day['completeness']; unknownLine: number; unreadable: number };

function newestReady(now: number) {
  const yesterday = addDays(localYmd(now, STATS_ZONE), -1);
  return isoDate(now >= trainLatenessWindow(yesterday).cutoff + 15 * MINUTE ? yesterday : addDays(yesterday, -1));
}

function hasSchema(storage: HistoryStorage) {
  return !!storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dale_train_control'").toArray().length;
}

/** Seven dates suffice to find the newest day and any other days in its calendar week. */
export function recentTrainLatenessDates(storage: HistoryStorage): string[] {
  if (!hasSchema(storage)) return [];
  return storage.sql.exec(`SELECT day FROM dale_train_days WHERE method=? AND ${HAS_DATA} ORDER BY day DESC LIMIT 7`, METHOD)
    .toArray().map(row => String(row.day));
}

/** Inclusive ISO dates, using the current method. All lines and coverage, from committed results only. */
export function readTrainLateness(storage: HistoryStorage, from: string, to: string): { days: SavedTrainDay[]; rows: TrainDayRow[] } {
  if (!dateString(from) || !dateString(to) || from > to || !hasSchema(storage)) return { days: [], rows: [] };
  const read = <T>(table: 'dale_train_days' | 'dale_train_lines') =>
    storage.sql.exec(`SELECT body FROM ${table} WHERE method=? AND day BETWEEN ? AND ? AND ${HAS_DATA} ORDER BY day${table === 'dale_train_lines' ? ',line' : ''}`,
      METHOD, from, to).toArray().map(row => JSON.parse(String(row.body)) as T);
  return { days: read<SavedTrainDay>('dale_train_days'), rows: read<TrainDayRow>('dale_train_lines') };
}

export function trainLatenessHealth(reason: 'waiting' | 'storage-unavailable' | 'paused' = 'waiting') {
  return { methodVersion: METHOD, state: 'waiting', reason, inProgress: null, newestCountedDay: null, countedDays: 0,
    budget: { used: zero(), allowed: LIMITS }, lastFailure: null, lastRefusedLimit: null, retryAt: null };
}

function parseCheckpoint(body: string, date: string, range: { from: number; to: number }): Checkpoint | undefined {
  try {
    const value = object(JSON.parse(body));
    if (!value) return;
    const { unreadable, done, found } = value;
    const state = parseTrainLatenessState(value.state), cursor = object(value.cursor);
    if (state?.date !== date || !count(unreadable) || typeof done !== 'boolean' || typeof found !== 'boolean'
      || !cursor || !dateString(cursor.partition) || cursor.partition < utcDate(range.from) || cursor.partition > utcDate(range.to)) return;
    const { partition, after, bad } = cursor, prefix = `raw/v1/${partition}/${TRAIN_LATENESS_FEED}/`;
    if (after !== undefined && (typeof after !== 'string' || !after.startsWith(prefix)
      || !/^\d{13}-(?:[a-f0-9]{64}\.pb\.gz\.manifest\.json)?$/.test(after.slice(prefix.length))
      || utcDate(Number(after.slice(prefix.length, prefix.length + 13))) !== partition)) return;
    if (bad !== undefined && (!Array.isArray(bad) || !bad.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)))) return;
    if (!found && (unreadable || state.lastFeedAt !== null)) return;
    return { cursor: { partition, after, bad }, state, unreadable, done, found };
  } catch { return; }
}

export class TrainLateness {
  private readonly originals: RawOriginals<TrainUpdateFeed>;
  private pending = false;
  private failures = 0;
  private retryAt = 0;
  private lastFailure?: Event<Failure>;
  private lastLimit?: LimitEvent;

  constructor(private readonly storage: HistoryStorage, private readonly journal: Pick<HistoryJournal, 'reserveSpareWrites'>,
    private readonly bucket: ArchiveReader & Pick<HistoryBucket, 'put'>, private readonly archive: Pick<HistoryArchive, 'reserveDerivedBytes'>,
    private readonly stopped?: (reason: LimitReason, at: number) => void,
    private readonly unsaved?: (from: number, to: number) => boolean) {
    this.originals = new RawOriginals(bucket, {
      feed: TRAIN_LATENESS_FEED, extension: 'pb.gz', maxRaw: RAW_RESPONSE_MAX_BYTES,
      singlePerStep: 40, packedPerStep: 100, readAhead: 4,
      validTimestamp: timestamp => integer(timestamp) && timestamp > 0,
      decode(raw, at, timestamp) {
        const value = decodeTrainLatenessFeed(raw, at);
        if (value?.header.timestamp === timestamp) return value;
      },
    });
  }

  private readControl(now: number): Control {
    const row = this.storage.sql.exec('SELECT body FROM dale_train_control WHERE method=?', METHOD).toArray()[0];
    const control: Control = row ? JSON.parse(String(row.body)) : { utc: utcDate(now), used: zero() };
    if (control.utc !== utcDate(now)) return { ...control, utc: utcDate(now), used: zero() };
    if (!(Object.keys(LIMITS) as (keyof Budget)[]).every(key => count(control.used?.[key]))) throw new Error('train-budget-invalid');
    return control;
  }

  private saveControl(control: Control) {
    control.lastFailure = this.lastFailure ?? control.lastFailure;
    control.lastLimit = this.lastLimit ?? control.lastLimit;
    this.storage.sql.exec('INSERT INTO dale_train_control(method,body) VALUES(?,?) ON CONFLICT(method) DO UPDATE SET body=excluded.body',
      METHOD, JSON.stringify(control));
  }

  /** The next day to count. `unsaved` means some of its answers are still waiting to reach the archive. */
  private selection(now: number, control: Control) {
    const next = this.nextDay(now);
    if (!next) return;
    if (next.older && (Object.keys(LIMITS) as (keyof Budget)[]).some(key => control.used[key] + 2 * ONE_DAY[key] > LIMITS[key])
      && !this.storage.sql.exec('SELECT 1 FROM dale_train_checkpoints WHERE method=? AND day=?', METHOD, next.day).toArray().length) return;
    const { start, cutoff } = trainLatenessWindow(compact(next.day));
    return { ...next, unsaved: this.unsaved?.(start, cutoff) ?? false };
  }

  private nextDay(now: number) {
    const newest = newestReady(now), sql = this.storage.sql;
    const counted = (day: string) => sql.exec('SELECT 1 FROM dale_train_days WHERE method=? AND day=?', METHOD, day).toArray().length > 0;
    if (!counted(newest)) return { day: newest, older: false };
    let day = isoDate(addDays(compact(newest), -1));
    if (counted(day)) {
      // Find the nearest hole, including a day preempted by a newer ready day.
      const gap = sql.exec(`SELECT date(done.day,'-1 day') AS day FROM dale_train_days done
        WHERE done.method=? AND done.day<=? AND NOT EXISTS (
          SELECT 1 FROM dale_train_days prior WHERE prior.method=done.method AND prior.day=date(done.day,'-1 day'))
        ORDER BY done.day DESC LIMIT 1`, METHOD, day).toArray()[0];
      if (!dateString(gap?.day)) return;
      day = gap.day;
    }
    if (day < FIRST_DAY) return;
    return { day, older: true };
  }

  hasWork(now: number): boolean {
    if (this.pending || now < this.retryAt) return false;
    try {
      if (!hasSchema(this.storage)) return true;
      const control = this.readControl(now);
      const next = now >= this.limitRetry(control) ? this.selection(now, control) : undefined;
      return !!next && !next.unsaved;
    } catch { return true; } // step reports the failure and applies backoff.
  }

  async step(now: number, timeLeft: number) {
    if (this.pending || now < this.retryAt || timeLeft < 250 || nextUtc(now) - now <= STEP_MS) return;
    this.pending = true;
    try {
      await this.run(now, performance.now() + Math.min(timeLeft, STEP_MS) - 150);
      if (this.retryAt <= now) this.failures = 0;
    } catch (error) {
      const reason = error instanceof ArchiveFailure
        ? error.reason === 'archive-retry' ? 'archive-retry' : 'archive-timeout'
        : error instanceof ResultReadbackFailure ? 'result-readback' : 'step-failed';
      this.lastFailure = { reason, at: now };
      this.retryAt = now + Math.min(60 * MINUTE, MINUTE * 2 ** Math.min(this.failures++, 6));
    } finally { this.pending = false; }
  }

  private limitRetry(control?: Control) {
    const event = healthEvent(control?.lastLimit, REFUSALS);
    // A Worker with another limit tries again at once, instead of waiting for the UTC reset of the old one.
    return event && control?.lastLimit?.allowed === dailyLimit(event.reason) ? refusalRetry(event) : 0;
  }

  private refuse(reason: Refusal, now: number): false {
    this.lastLimit = { reason, at: now, allowed: dailyLimit(reason) };
    this.retryAt = refusalRetry(this.lastLimit);
    const kind: LimitReason = reason === 'steps' ? 'step-limit'
      : reason === 'class-a' || reason === 'class-b' || reason === 'archive-space' ? 'r2-budget'
      : reason === 'database-size' || reason === 'checkpoint-size' ? 'storage-limit' : 'sql-budget';
    this.stopped?.(kind, now);
    return false;
  }

  private prepare(now: number) {
    if (hasSchema(this.storage)) return true;
    const writes = 12; // Schema, control row and shared reservation.
    if (this.storage.sql.databaseSize >= DATABASE_HEADROOM_BYTES) return this.refuse('database-size', now);
    if (!this.journal.reserveSpareWrites(writes, now, KEEP_WRITES)) return this.refuse('spare-writes', now);
    this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      sql.exec('CREATE TABLE dale_train_control (method INTEGER PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID');
      sql.exec('CREATE TABLE dale_train_checkpoints (method INTEGER, day TEXT, body TEXT NOT NULL, progress INTEGER NOT NULL, reserved TEXT, PRIMARY KEY(method,day)) WITHOUT ROWID');
      sql.exec('CREATE TABLE dale_train_days (method INTEGER, day TEXT, body TEXT NOT NULL, PRIMARY KEY(method,day)) WITHOUT ROWID');
      sql.exec('CREATE TABLE dale_train_lines (method INTEGER, day TEXT, line TEXT, body TEXT NOT NULL, PRIMARY KEY(method,day,line)) WITHOUT ROWID');
      this.saveControl({ utc: utcDate(now), used: { ...zero(), writes } });
    });
    return true;
  }

  private operations(control: Control, now: number, a: number, b: number) {
    if (control.used.a + a > LIMITS.a) return this.refuse('class-a', now);
    if (control.used.b + b > LIMITS.b) return this.refuse('class-b', now);
    if (a || b) {
      const used = archiveUsage(this.storage.sql, now);
      if (used.a + a > A_LIMIT - CORRIDOR_RESERVE.a) return this.refuse('class-a', now);
      if (used.b + b > B_LIMIT - CORRIDOR_RESERVE.b) return this.refuse('class-b', now);
    }
    return true;
  }

  /** Prepay the shared journal, then debit the durable ledgers before any of the reserved work. */
  private reserve(control: Control, now: number, { steps = 0, a = 0, b = 0, extra = 0 } = {},
    archive?: { bytes: number; mark: () => void }) {
    const writes = 2 + Number(!!(a || b)) + extra + (archive ? 3 : 0);
    if (control.used.steps + steps > LIMITS.steps) return this.refuse('steps', now);
    if (control.used.writes + writes > LIMITS.writes) return this.refuse('writes', now);
    if (this.storage.sql.databaseSize >= DATABASE_HEADROOM_BYTES) return this.refuse('database-size', now);
    if (!this.operations(control, now, a, b)) return false;
    if (!this.journal.reserveSpareWrites(writes, now, KEEP_WRITES)) return this.refuse('spare-writes', now);
    return this.storage.transactionSync(() => {
      if (archive && !this.archive.reserveDerivedBytes(archive.bytes, now)) {
        // The journal reservation already wrote a row. Its train allowance was checked above.
        control.used.writes += 2;
        this.refuse('archive-space', now);
        this.saveControl(control);
        return false;
      }
      archive?.mark();
      if (a || b) debitArchiveUsage(this.storage.sql, now, a, b);
      control.used = { steps: control.used.steps + steps, writes: control.used.writes + writes, a: control.used.a + a, b: control.used.b + b };
      this.saveControl(control);
      return true;
    });
  }

  private async run(now: number, deadline: number) {
    if (!this.prepare(now)) return;
    const control = this.readControl(now);
    if (now < this.limitRetry(control)) return;
    const selection = this.selection(now, control);
    if (!selection || selection.unsaved) return;
    const { day } = selection, date = compact(day), sql = this.storage.sql;
    const { start, end, cutoff } = trainLatenessWindow(date), range = { from: start, to: cutoff };
    const saved = sql.exec('SELECT body,progress,reserved FROM dale_train_checkpoints WHERE method=? AND day=?', METHOD, day).toArray()[0];
    const previous = saved && parseCheckpoint(String(saved.body), date, range);
    let work = previous;
    if (!work) {
      if (saved) this.lastFailure = { reason: 'checkpoint-invalid', at: now };
      work = { state: createTrainLatenessState(date), unreadable: 0, found: false, done: false, cursor: originalsCursor(range) };
    }
    if (work.done) return this.finish(now, deadline, control, day, work, saved?.reserved);

    // Two prepaid bookkeeping rows for the later Class B debit, one for the checkpoint.
    if (!this.reserve(control, now, { steps: 1, a: 1, extra: 3 })) return;
    let progress = previous && count(saved?.progress) ? saved.progress : start;
    const page = await this.originals.step(range, work.cursor, deadline, (at, value) => {
      work.found = true;
      progress = Math.max(progress, at);
      if (typeof value === 'string') work.unreadable++;
      else work.state = foldTrainUpdates(work.state, value);
      return true;
    }, () => this.reserve(control, now, { a: 1 }), {
      reserveReads: b => {
        if (!this.operations(control, now, 0, b)) {
          // The page already reserved these control writes. Remember the stop across eviction.
          this.saveControl(control);
          return false;
        }
        this.storage.transactionSync(() => {
          debitArchiveUsage(sql, now, 0, b);
          control.used.b += b;
          this.saveControl(control);
        });
        return true;
      },
      doneBefore: at => at > end && !work.state.running,
    });
    // What was read before a failure is kept. Out of time after some reads is an ordinary end of a step.
    if (page.error && !page.processed && page.error.cause !== 'deadline') throw page.error;
    if (this.retryAt > now) return;
    work.cursor = page.cursor;
    work.done = page.done;
    progress = Math.max(progress, midnight(work.cursor.partition));
    const body = JSON.stringify(work), bytes = new TextEncoder().encode(body).byteLength;
    const refused = bytes > MAX_ROW_BYTES ? 'checkpoint-size' : sql.databaseSize + bytes >= DATABASE_HEADROOM_BYTES ? 'database-size' : undefined;
    if (refused) {
      this.refuse(refused, now);
      // The unwritten checkpoint paid for this row. Remember the stop, or every restart would read the same page again.
      this.saveControl(control);
      return;
    }
    sql.exec(`INSERT INTO dale_train_checkpoints(method,day,body,progress) VALUES(?,?,?,?)
      ON CONFLICT(method,day) DO UPDATE SET body=excluded.body, progress=excluded.progress, reserved=NULL`,
      METHOD, day, body, work.done ? cutoff : progress);
    if (page.error?.reason === 'archive-retry') throw page.error;
  }

  private async finish(now: number, deadline: number, control: Control, day: string, work: Checkpoint, reserved: unknown) {
    const sql = this.storage.sql;
    // A rerun replaces what an earlier count left.
    const old = Number(sql.exec('SELECT COUNT(*) AS n FROM dale_train_lines WHERE method=? AND day=?', METHOD, day).toArray()[0]?.n ?? 0);
    if (!work.found) {
      if (!this.reserve(control, now, { steps: 1, extra: old + 3 })) return;
      this.storage.transactionSync(() => {
        this.saveControl(control);
        sql.exec('DELETE FROM dale_train_lines WHERE method=? AND day=?', METHOD, day);
        sql.exec('INSERT INTO dale_train_days(method,day,body) VALUES(?,?,?) ON CONFLICT(method,day) DO UPDATE SET body=excluded.body',
          METHOD, day, JSON.stringify({ date: day, empty: true }));
        sql.exec('DELETE FROM dale_train_checkpoints WHERE method=? AND day=?', METHOD, day);
      });
      return;
    }

    if (!this.reserve(control, now, { steps: 1, b: 1 })) return;
    const { rows, completeness, unknownLine } = finishTrainDay(work.state);
    const report: SavedTrainDay = { date: day, completeness, unknownLine, unreadable: work.unreadable };
    const data = new TextEncoder().encode(JSON.stringify({ methodVersion: METHOD, ...report, rows }));
    const io = archiveIO(deadline), sha = await io(() => sha256(data)), hash = digestHex(sha);
    const key = `rollups/v1/trains/${day}/m${METHOD}-${hash}.json`;
    const verify = async (file: NonNullable<Awaited<ReturnType<ArchiveReader['get']>>> | null) => {
      if (!file || file.size !== data.byteLength) throw new ResultReadbackFailure();
      const body = await io(() => file.arrayBuffer());
      if (body.byteLength !== data.byteLength || await io(() => sha256BytesHex(body)) !== hash) throw new ResultReadbackFailure();
    };
    let file = await io(() => this.bucket.get(key));
    if (!file) {
      if (!this.reserve(control, now, { a: 1, b: 1 }, reserved === hash ? undefined : {
        bytes: data.byteLength,
        mark: () => { sql.exec('UPDATE dale_train_checkpoints SET reserved=? WHERE method=? AND day=?', hash, METHOD, day); },
      })) return;
      await io(() => this.bucket.put(key, data.buffer, { onlyIf: { etagDoesNotMatch: '*' }, sha256: sha, storageClass: 'Standard',
        httpMetadata: { contentType: 'application/json', cacheControl: 'private, no-store' } }));
      file = await io(() => this.bucket.get(key));
    }
    await verify(file);
    if (performance.now() >= deadline || !this.reserve(control, now, { extra: old + rows.length + 2 })) return;
    this.storage.transactionSync(() => {
      sql.exec('DELETE FROM dale_train_lines WHERE method=? AND day=?', METHOD, day);
      for (const row of rows) sql.exec('INSERT INTO dale_train_lines(method,day,line,body) VALUES(?,?,?,?)', METHOD, day, row.line, JSON.stringify(row));
      sql.exec('INSERT INTO dale_train_days(method,day,body) VALUES(?,?,?) ON CONFLICT(method,day) DO UPDATE SET body=excluded.body',
        METHOD, day, JSON.stringify(report));
      sql.exec('DELETE FROM dale_train_checkpoints WHERE method=? AND day=?', METHOD, day);
    });
  }

  health(now: number) {
    try {
      const initialized = hasSchema(this.storage), base = trainLatenessHealth();
      const control = initialized ? this.readControl(now) : undefined;
      const choice = control && this.selection(now, control);
      const sql = this.storage.sql;
      const day = choice && sql.exec('SELECT progress FROM dale_train_checkpoints WHERE method=? AND day=?', METHOD, choice.day).toArray()[0];
      const totals = control && sql.exec(`SELECT COUNT(*) AS n,MAX(day) AS newest FROM dale_train_days WHERE method=? AND ${HAS_DATA}`, METHOD).toArray()[0];
      let inProgress: { day: string; percent: number } | null = null;
      if (choice && day) {
        const { start, end } = trainLatenessWindow(compact(choice.day));
        inProgress = { day: choice.day, percent: Math.max(0, Math.min(100, Math.floor((Number(day.progress) - start) * 100 / (end - start)))) };
      }
      const lastFailure = healthEvent(this.lastFailure ?? control?.lastFailure, FAILURES);
      const lastRefusedLimit = healthEvent(this.lastLimit ?? control?.lastLimit, REFUSALS);
      const retryAt = Math.max(this.retryAt, this.limitRetry(control)), waiting = now < retryAt;
      const limited = waiting && lastRefusedLimit && (!lastFailure || lastRefusedLimit.at >= lastFailure.at);
      return { ...base, state: waiting ? limited ? 'limited' : 'retrying' : choice && !choice.unsaved ? 'counting' : 'waiting',
        reason: waiting ? limited ? lastRefusedLimit.reason : lastFailure?.reason ?? 'waiting' : choice?.unsaved ? 'archive-pending' : choice ? 'counting' : 'waiting',
        inProgress, newestCountedDay: dateString(totals?.newest) ? totals.newest : null, countedDays: Number(totals?.n ?? 0),
        budget: { used: control?.used ?? base.budget.used, allowed: LIMITS }, lastFailure, lastRefusedLimit,
        retryAt: waiting ? retryAt : null };
    } catch { return trainLatenessHealth('storage-unavailable'); }
  }
}

class ResultReadbackFailure extends Error {}

function healthEvent<T extends string>(event: Event<T> | undefined, allowed: readonly T[]) {
  return event && allowed.includes(event.reason) && count(event.at) ? { reason: event.reason, at: event.at } : null;
}
