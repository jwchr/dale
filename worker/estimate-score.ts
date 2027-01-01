import { deriveArrivals, type Continuity, type GpsContinuity } from '../src/domain/arrivalConfidence';
import type { EstimateDayCounts } from '../src/domain/estimateDay';
import { EstimateReplay, LATE_ROOM_MS, serviceSpan, tripOver, type SavedEstimateDay } from '../src/domain/estimateScore';
import { STATS_ZONE } from '../src/domain/stats';
import { addDays, localYmd, serviceTimeToInstant } from '../src/domain/time';
import type { Dataset } from '../src/domain/types';
import { DATABASE_HEADROOM_BYTES, batchSamples } from './arrival-confidence';
import type { ArchiveReader } from './arrival-backfill';
import { gunzipCapped } from './bounded-body';
import type { HistoryArchive, HistoryBucket } from './history-archive';
import type { HistoryJournal, LimitReason } from './history-journal';
import { HAS_DATA, MINUTE, NightlyCount, compact, count, hasNightlySchema, midnight, nightlyHealth, type Control,
  type NightlySpec } from './nightly-count';
import type { RawHeldStorage } from './raw-held';
import { ArchiveFailure, BATCHES_PER_STEP, LISTS_PER_STEP, type TroubleArchive } from './transit-trouble-archive';
import { DAY_MS, isoDate, object, utcDate } from './transit-trouble-reducer';

// How far off NJ Transit's arrival estimates were, one service day a night (docs/plans/2026-12-26-estimate-score.md).
/** A day is about 29 hours of saves: 3,500 of them in 110 steps, two reads each. These fit four days and their retries. */
export const ESTIMATE_SCORE_LIMITS = { steps: 800, a: 1_600, b: 54_000, writes: 3_600 } as const;
const HOUR = 60 * MINUTE;
/** A day is used only when its saves never stop for longer than this while its buses run. */
const MAX_GAP = 10 * MINUTE;
/** The most of a day's saves that may lack the estimates, and of its trips that two buses may share. */
const MAX_SHARE = 0.05;
/** One SQLite value may hold 2 MB. The busiest save measured, on a full weekday (Dec 29, 2026), is 0.7 MB packed and 3.2 MB unpacked. */
const MAX_CHECKPOINT = 1_800_000, MAX_CHECKPOINT_RAW = 16_000_000;
/** Time a step keeps to save its work. */
const SAVE_MS = 750;
const FINISHED = '99999999';

const SPEC: NightlySpec = {
  method: 1, limits: ESTIMATE_SCORE_LIMITS, oneDay: { steps: 200, a: 400, b: 13_500, writes: 900 },
  // Earlier saves left the estimates out in busy hours, so they would describe quiet hours only.
  firstDay: '2026-12-26', prefix: 'dale_estimate',
  /** The first bus leaves at 3:55 AM and the last one is in by 5 AM the next day, plus the three hours a late one gets. */
  window(date) {
    const end = serviceTimeToInstant(date, 32 * 3600 + 15 * 60, STATS_ZONE);
    return { start: serviceTimeToInstant(date, 3 * 3600, STATS_ZONE), end, cutoff: end };
  },
  newestReady(now) {
    const yesterday = addDays(localYmd(now, STATS_ZONE), -1);
    return isoDate(now >= SPEC.window(yesterday).cutoff + 15 * MINUTE ? yesterday : addDays(yesterday, -1));
  },
};

/** Why a day is not used: its saves stopped for a while, too many lack the estimates, or two buses shared too many trips. */
export type LeftOut = 'gap' | 'no-estimates' | 'two-buses';
export interface SavedEstimateScore extends EstimateDayCounts { date: string; saves: number; unreadable: number; withoutEstimates: number; leftOut?: LeftOut }
interface Work {
  v: 1; replay: SavedEstimateDay; continuity: Continuity; gps: GpsContinuity;
  partition: string; after?: string; done: boolean;
  saves: number; unreadable: number; withoutEstimates: number; lastSave: number;
  /** Times with no save for longer than MAX_GAP. */
  gaps: [from: number, to: number][];
  /** The first and last scheduled stop of the day, over every timetable it was saved under. */
  contexts: string[]; span?: { from: number; to: number };
}

const USED = `${HAS_DATA} AND json_extract(body,'$.leftOut') IS NULL`;

export const estimateScoreHealth = (reason?: Parameters<typeof nightlyHealth>[1]) => ({ ...nightlyHealth(SPEC, reason), leftOut: [] as { day: string; reason: LeftOut }[] });

/** The dates of the newest `limit` usable days, newest first. */
export function usableEstimateDays(storage: RawHeldStorage, limit: number): string[] {
  if (!hasNightlySchema(storage, SPEC.prefix)) return [];
  return storage.sql.exec(`SELECT day FROM dale_estimate_days WHERE method=? AND ${USED} ORDER BY day DESC LIMIT ?`, SPEC.method, limit)
    .toArray().map(row => String(row.day));
}

/** The newest `limit` usable days, oldest first. */
export function readEstimateScores(storage: RawHeldStorage, limit: number): SavedEstimateScore[] {
  if (!hasNightlySchema(storage, SPEC.prefix)) return [];
  return storage.sql.exec(`SELECT body FROM dale_estimate_days WHERE method=? AND ${USED} ORDER BY day DESC LIMIT ?`, SPEC.method, limit)
    .toArray().map(row => JSON.parse(String(row.body)) as SavedEstimateScore).reverse();
}

async function pack(work: Work): Promise<ArrayBuffer> {
  return new Response(new Blob([JSON.stringify(work)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
}

async function unpack(body: unknown, date: string, partitions: readonly string[]): Promise<Work | undefined> {
  try {
    if (!(body instanceof ArrayBuffer)) return;
    const work = JSON.parse(new TextDecoder().decode(await gunzipCapped(body, MAX_CHECKPOINT_RAW))) as Work;
    const prefix = `v1/${work.partition}/batches/`;
    if (work.v !== 1 || work.replay?.date !== date || !partitions.includes(work.partition) || typeof work.done !== 'boolean'
      || (work.after !== undefined && !work.after.startsWith(prefix)) || !object(work.continuity) || !object(work.gps)
      || !count(work.saves) || !count(work.unreadable) || !count(work.withoutEstimates) || !count(work.lastSave) || !Array.isArray(work.gaps)) return;
    return work;
  } catch { return; }
}

export class EstimateScore extends NightlyCount {
  constructor(private readonly store: RawHeldStorage, journal: Pick<HistoryJournal, 'reserveSpareWrites'>,
    bucket: ArchiveReader & Pick<HistoryBucket, 'put'>, archive: Pick<HistoryArchive, 'reserveDerivedBytes'>,
    private readonly saves: Pick<TroubleArchive, 'page'>,
    stopped?: (reason: LimitReason, at: number) => void, unsaved?: (from: number, to: number) => boolean) {
    super(SPEC, store, journal, bucket, archive, stopped, unsaved);
  }

  protected async count(now: number, deadline: number, control: Control, day: string) {
    const date = compact(day), sql = this.store.sql, { start, cutoff } = SPEC.window(date);
    const partitions = [...new Set([utcDate(start), utcDate(start + DAY_MS), utcDate(cutoff)])].sort();
    const saved = sql.exec('SELECT body,reserved FROM dale_estimate_checkpoints WHERE method=? AND day=?', SPEC.method, day).toArray()[0];
    let work = saved && await unpack(saved.body, date, partitions);
    if (!work) {
      if (saved) this.lastFailure = { reason: 'checkpoint-invalid', at: now };
      work = { v: 1, replay: new EstimateReplay().save(date), continuity: {}, gps: {}, partition: partitions[0]!, done: false,
        saves: 0, unreadable: 0, withoutEstimates: 0, lastSave: start, gaps: [], contexts: [] };
    }
    if (work.done) return this.finish(now, deadline, control, day, work, saved?.reserved);

    if (!this.reserve(control, now, { steps: 1, a: LISTS_PER_STEP, b: 2 * BATCHES_PER_STEP + 2, extra: 1 })) return;
    const stop = await this.read(work, date, deadline - SAVE_MS);
    const body = await pack(work);
    const refused = body.byteLength > MAX_CHECKPOINT ? 'checkpoint-size'
      : sql.databaseSize + body.byteLength >= DATABASE_HEADROOM_BYTES ? 'database-size' : undefined;
    if (refused) {
      this.refuse(refused, now);
      // The unwritten checkpoint paid for this row. Remember the stop, or every restart would read the same page again.
      this.saveControl(control);
      return;
    }
    sql.exec(`INSERT INTO dale_estimate_checkpoints(method,day,body,progress) VALUES(?,?,?,?)
      ON CONFLICT(method,day) DO UPDATE SET body=excluded.body, progress=excluded.progress, reserved=NULL`,
      SPEC.method, day, body, work.done ? cutoff : Math.max(work.lastSave, midnight(work.partition)));
    if (stop?.reason === 'archive-retry') throw stop;
  }

  /** Read on by one page of saves. What was read before a failure is kept; running out of time after some is an ordinary end. */
  private async read(work: Work, date: string, deadline: number): Promise<ArchiveFailure | undefined> {
    const { start, cutoff } = SPEC.window(date), page = this.saves.page(start, cutoff, deadline);
    const replay = EstimateReplay.restore(work.replay), mine = (id: unknown) => typeof id === 'string' && id.endsWith('@' + date);
    let dataset: Dataset | undefined, processed = 0, failure: ArchiveFailure | undefined;
    try {
      const listing = await page.list(work.partition, work.after);
      page.readAhead(listing.rows);
      for (const row of listing.rows) {
        if (work.span && row.attempt > work.span.to + LATE_ROOM_MS) { work.done = true; break; }
        if (performance.now() >= deadline) throw new ArchiveFailure('step-limit', 'deadline');
        const value = await page.read(row);
        processed++;
        work.after = row.after;
        // A save that can't be read, or whose timetable is gone, is a save that is missing.
        if (!value?.context) { work.unreadable++; continue; }
        const { batch, context } = value, omitted = batch.omissionReason === 'predictions-payload-limit';
        dataset = context.ds;
        if (!work.contexts.includes(batch.contextKey)) {
          work.contexts.push(batch.contextKey);
          const span = serviceSpan(dataset, date);
          if (span) work.span = { from: Math.min(span.from, work.span?.from ?? Infinity), to: Math.max(span.to, work.span?.to ?? 0) };
        }
        if (row.attempt - work.lastSave > MAX_GAP) work.gaps.push([work.lastSave, row.attempt]);
        work.lastSave = row.attempt;
        work.saves++;
        if (omitted) work.withoutEstimates++;
        replay.updates(batch.tripChanges?.filter(change => mine(object(change)?.tripInstanceId)), omitted, dataset, batch.receivedAt, date);
        const derived = deriveArrivals(dataset, batchSamples(batch).filter(sample => mine(sample.tripInstanceId)), work.continuity, work.gps, undefined,
          (event, observation, scheduledAt, tag) => replay.pass(event, observation, scheduledAt, date, tag));
        work.continuity = derived.continuity;
        work.gps = derived.gps;
        replay.advance(row.attempt, work.continuity);
      }
      if (!work.done && listing.exhausted) {
        work.done = work.partition === utcDate(cutoff);
        work.partition = work.done ? work.partition : utcDate(midnight(work.partition) + DAY_MS);
        delete work.after;
      } else if (!work.done && !listing.rows.length) {
        if (!listing.after || listing.after === work.after) throw new ArchiveFailure('archive-retry');
        work.after = listing.after;
      }
    } catch (error) {
      if (!(error instanceof ArchiveFailure) || !processed) throw error;
      failure = error;
    }
    if (dataset) replay.closeTrips(date, tripOver(dataset, date, work.lastSave));
    work.replay = replay.save(date);
    return failure;
  }

  private async finish(now: number, deadline: number, control: Control, day: string, work: Work, reserved: unknown) {
    const sql = this.store.sql, replay = EstimateReplay.restore(work.replay);
    replay.closeDates(FINISHED, new Map());
    const counts = replay.dayCounts(compact(day)), { span } = work;
    const gap = !span || [...work.gaps, [work.lastSave, Infinity] as const].some(([from, to]) => Math.min(to, span.to) - Math.max(from, span.from) > MAX_GAP);
    const leftOut: LeftOut | undefined = gap ? 'gap' : work.withoutEstimates > MAX_SHARE * work.saves ? 'no-estimates'
      : counts.trips > MAX_SHARE * counts.ofTrips ? 'two-buses' : undefined;
    const report: SavedEstimateScore = { date: day, saves: work.saves, unreadable: work.unreadable, withoutEstimates: work.withoutEstimates, ...(leftOut && { leftOut }), ...counts };
    const found = work.saves + work.unreadable > 0;
    if (!this.reserve(control, now, { steps: 1, b: 1 })) return;
    if (found && !await this.publish(now, deadline, control, day, 'estimates', report, reserved)) return;
    if (!this.reserve(control, now, { extra: 2 })) return;
    this.store.transactionSync(() => {
      sql.exec('INSERT INTO dale_estimate_days(method,day,body) VALUES(?,?,?) ON CONFLICT(method,day) DO UPDATE SET body=excluded.body',
        SPEC.method, day, JSON.stringify(found ? report : { date: day, empty: true }));
      sql.exec('DELETE FROM dale_estimate_checkpoints WHERE method=? AND day=?', SPEC.method, day);
    });
  }

  /** The days of the last four weeks that could not be used, and why, next to what every nightly count says of itself. */
  override health(now: number) {
    const health = super.health(now);
    try {
      const leftOut = !hasNightlySchema(this.store, SPEC.prefix) ? [] : this.store.sql.exec(
        `SELECT day,json_extract(body,'$.leftOut') AS reason FROM dale_estimate_days WHERE method=? AND day>=? AND json_extract(body,'$.leftOut') IS NOT NULL ORDER BY day DESC`,
        SPEC.method, utcDate(now - 28 * DAY_MS)).toArray().map(row => ({ day: String(row.day), reason: String(row.reason) as LeftOut }));
      return { ...health, leftOut };
    } catch { return { ...health, leftOut: [] }; }
  }
}
