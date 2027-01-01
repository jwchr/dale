import { STATS_ZONE } from '../src/domain/stats';
import { addDays, localYmd } from '../src/domain/time';
import { createTrainLatenessState, finishTrainDay, foldTrainUpdates, parseTrainLatenessState, trainLatenessWindow,
  type TrainDayRow, type TrainLatenessState, type TrainUpdateFeed } from '../src/domain/trainLateness';
import { debitArchiveUsage } from './archive-ledger';
import { DATABASE_HEADROOM_BYTES } from './arrival-confidence';
import { MAX_ROW_BYTES } from './arrival-days';
import type { ArchiveReader } from './arrival-backfill';
import type { HistoryArchive, HistoryBucket } from './history-archive';
import type { HistoryJournal, HistoryStorage, LimitReason } from './history-journal';
import { HAS_DATA, MINUTE, NightlyCount, compact, count, dateString, hasNightlySchema, midnight, nightlyHealth, type Control,
  type NightlySpec } from './nightly-count';
import { RAW_RESPONSE_MAX_BYTES } from './njt-client';
import { RawOriginals, originalsCursor, type OriginalsCursor } from './raw-originals';
import { decodeTrainLatenessFeed } from './train-lateness-feed';
import { integer, isoDate, object, utcDate } from './transit-trouble-reducer';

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
type Checkpoint = { cursor: OriginalsCursor; state: TrainLatenessState; unreadable: number; found: boolean; done: boolean };
type Day = ReturnType<typeof finishTrainDay>;
export type SavedTrainDay = { date: string; completeness: Day['completeness']; unknownLine: number; unreadable: number };

const SPEC: NightlySpec = {
  method: METHOD, limits: LIMITS, oneDay: ONE_DAY, firstDay: FIRST_DAY, prefix: 'dale_train',
  extraTables: ['CREATE TABLE dale_train_lines (method INTEGER, day TEXT, line TEXT, body TEXT NOT NULL, PRIMARY KEY(method,day,line)) WITHOUT ROWID'],
  window: trainLatenessWindow,
  newestReady(now) {
    const yesterday = addDays(localYmd(now, STATS_ZONE), -1);
    return isoDate(now >= trainLatenessWindow(yesterday).cutoff + 15 * MINUTE ? yesterday : addDays(yesterday, -1));
  },
};
const hasSchema = (storage: HistoryStorage) => hasNightlySchema(storage, SPEC.prefix);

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

export const trainLatenessHealth = (reason?: Parameters<typeof nightlyHealth>[1]) => nightlyHealth(SPEC, reason);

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

export class TrainLateness extends NightlyCount {
  private readonly originals: RawOriginals<TrainUpdateFeed>;

  constructor(storage: HistoryStorage, journal: Pick<HistoryJournal, 'reserveSpareWrites'>,
    bucket: ArchiveReader & Pick<HistoryBucket, 'put'>, archive: Pick<HistoryArchive, 'reserveDerivedBytes'>,
    stopped?: (reason: LimitReason, at: number) => void, unsaved?: (from: number, to: number) => boolean) {
    super(SPEC, storage, journal, bucket, archive, stopped, unsaved);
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

  protected async count(now: number, deadline: number, control: Control, day: string) {
    const date = compact(day), sql = this.storage.sql;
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
    if (!await this.publish(now, deadline, control, day, 'trains', { ...report, rows }, reserved)) return;
    if (!this.reserve(control, now, { extra: old + rows.length + 2 })) return;
    this.storage.transactionSync(() => {
      sql.exec('DELETE FROM dale_train_lines WHERE method=? AND day=?', METHOD, day);
      for (const row of rows) sql.exec('INSERT INTO dale_train_lines(method,day,line,body) VALUES(?,?,?,?)', METHOD, day, row.line, JSON.stringify(row));
      sql.exec('INSERT INTO dale_train_days(method,day,body) VALUES(?,?,?) ON CONFLICT(method,day) DO UPDATE SET body=excluded.body',
        METHOD, day, JSON.stringify(report));
      sql.exec('DELETE FROM dale_train_checkpoints WHERE method=? AND day=?', METHOD, day);
    });
  }
}
