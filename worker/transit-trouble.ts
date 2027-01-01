import { archiveUsage, debitArchiveUsage } from './archive-ledger';
import { DATABASE_HEADROOM_BYTES } from './arrival-confidence';
import { CLOCK_SKEW_MS } from './normalize';
import type { Dataset } from '../src/domain/types';
import { GHOST_AFTER_MS, GHOST_BEFORE_MS, RETIRED_HOLIDAY_DAYS, ghostBucket, appendGhostRuns, ghostRunsCurrent, restartGhostRuns, settleGhostPending, ghostFixRecorder, ghostSchedule, makeGhostRollup, otherGhostRuns, matchGhostBoards, reconcileGhostBoardGps,
  type GhostBoardWindow, type GhostRollup, type GhostRuns, type GhostRunsCheckpoint, type GhostTrips } from './ghost-rollup';
import { BOARD_KEEP_MS, BOARD_LOOKBACK_MS, type GhostBoardStore, type RebuiltBoardSpan } from './ghost-board-store';
import { GHOST_ROLLUP_MAX_BYTES, parseGhostRollup, readGhostRollupVersion, rollupKey, type GhostSkippedDay } from './owner-routes';
import { LIVE_MAX_AGE_MS, validServiceDate } from '../src/domain/liveBus';
import { addDays, localYmd, serviceTimeToInstant } from '../src/domain/time';
import { type ArchiveReader } from './arrival-backfill';
import { A_LIMIT, B_LIMIT, CORRIDOR_RESERVE, type HistoryArchive, type HistoryBucket } from './history-archive';
import { HISTORY_HOT_MS, type HistoryJournal, type HistoryStorage, type LimitReason } from './history-journal';
import { ArchiveFailure, BATCHES_PER_STEP, LISTS_PER_STEP, STEP_MS, TroubleArchive, archiveIO, type StepCause } from './transit-trouble-archive';
import { GhostOriginals, ORIGINALS_PER_STEP, boardRange, finishBoardRebuild, mainReportBatch, mainReports, nextOriginalPartition,
  originalsCursor, pruneMainReports, rebuildBoardBundle, secondRanges, type BoardRebuild, type MainReports,
  type OriginalError, type OriginalsCursor, type SecondRange } from './ghost-originals';
import { createSecondFeed, secondPositions, type SecondFeedState } from './second-feed';
import { ARCHIVE_TURN_MS } from './pool';
import { vehicleLocationRows } from './busdv-archive';
import { DAY_MS, EASTERN, MAX_POLL_GAP, carriedStops, dayWindow, finishDay, flushGhostFixes, foldGhostPoll, foldPoll, integer, isoDate, newWork, object, utcDate, type matchContext,
  type DayReport, type GhostFixRow, type TroubleBatch, type TroubleWork } from './transit-trouble-reducer';
import { DAY_ROW_LIMIT, METHOD_VERSION, parseTroubleSummary, SUMMARY_LIMIT, updateSummary } from './transit-trouble-summary';

// Daily caps (Dec 15, 2026): live batches average about 168 KB raw, so one replay step's 2 MB page holds about 11 polls,
// and a statewide day has about 2,800 polls. The old 128 steps (256 Class A, 10,000 Class B) replayed about half a day
// per UTC day, so finished days fell about a week behind. These caps replay about two days per UTC day; per-step CPU,
// wall time and page size are unchanged. Worst case adds about 23,000 Class A and 900,000 Class B a month, inside D86.
// Dec 24, 2026: 512 steps finished only about 1.4 days a night live, and a partial day's repair needs a second replay
// from the same caps, so one restarted day left the summary stuck. Three times the steps clear about four days a UTC day.
// Private ghost steps get their own cap: the last tracked weekday bus starts near 3:35 AM, so one ghost day reads about
// 500 polls past midnight (about 45 pages, then its boards and rollup). The old eight a day could never finish one.
// These are ceilings; a caught-up day stops when its work is done.
// Dec 25, 2026: 256 ghost steps could not finish one day replayed from its originals (about 335 steps), so every later day
// was skipped, and 16,384 writes ran out before the steps did. Live, a step reserves about 10 writes, 2 Class A and 69
// Class B, so these fit every step allowed; a big day's step writes up to about 60 rows. All 32 days at the full ceiling
// would be 197,000 Class A and 5.8 million Class B, and the 32-day guards in history-archive.ts still stop it first.
// Dec 26, 2026: an old day costs about 500 private steps (3 Class A and about 100 Class B each), and the newest day about 335,
// so 1,024 steps recounted little more than one old day a UTC day. Live, about 77 steps an hour get a turn, 1,850 a day, so
// 2,048 leaves the clock as the only brake. 32 days at these ceilings would be 262,000 Class A and 7.7 million Class B; on
// Dec 26 the archive held 1.9 of 3 million and 3.3 of 9 million, and its 32-day guards still stop this work first.
// Dec 27, 2026: old days take several steps per wake (HISTORY_STEPS_PER_WAKE in service.ts) and each step reads about twice as
// much, so a day needs about 250 steps and 25,000 Class B. These leave room for about ten old days beside the newest day's share.
// They are for a catch-up: a caught-up job uses a fraction, and the 32-day guards above still stop it before raw saving.
export const TROUBLE_LIMITS = { steps: 1536, ghostSteps: 6144, writes: 98_304, a: 16_384, b: 360_000, database: DATABASE_HEADROOM_BYTES,
  // Scratch was measured on a real weekday (Dec 21, 2026): a step needs about 25 MB for the schedule plus about five times
  // the saved work, so work of 16 MB already takes about 100 MB of the 128 MB a Worker gets, and 32 MB cannot run at all.
  aggregates: 32_000_000, scratch: 16_000_000, wallMs: STEP_MS, cpuMs: 100 } as const;
// Raw saving stops at the shared limits less the corridor reserve. Stats work stops this much earlier, about 10 days of raw
// saving's writes (about 28,000 Class A a day), so a recount can never use up the room live answers need (CodeRabbit, #607).
export const RAW_FIRST = { a: 300_000, b: 1_000_000 } as const;
export const TROUBLE_LEDGER_LIMITS = { a: A_LIMIT - CORRIDOR_RESERVE.a - RAW_FIRST.a, b: B_LIMIT - CORRIDOR_RESERVE.b - RAW_FIRST.b } as const;
const MINUTE = 60_000, PREROLL = 5 * MINUTE, COLD_PREROLL = 45 * MINUTE, DAILY_START = 15 * MINUTE, KEEP_WRITES = 2500;
const DAY_REPAIR_LIMIT = 2;
// 250,001 UTF-16 code units encode to at most 750,003 bytes.
const PART = 250_000;
const READS = 2 * BATCHES_PER_STEP + 2;
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const boardDigest = async (rows: ReturnType<GhostBoardStore['sightings']>) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(rows)))).join('.');
const nextUtcDay = (utc: string) => utcDate(Date.parse(utc + 'T00:00:00Z') + DAY_MS);
const max = (a: number | null, b: number | null) => a === null ? b : b === null ? a : Math.max(a, b);
const REASONS = ['waiting', 'paused', 'archive-pending', 'archive-retry', 'context-limit', 'step-limit', 'sql-budget',
  'r2-budget', 'storage-limit', 'storage-unavailable', 'step-failed', 'reducer-error', 'scratch-invalid', 'control-invalid', 'summary-invalid', 'rollup-archive-retry', 'ready'] as const;
type Reason = typeof REASONS[number];
const NEWEST_SHARE = { steps: 500, writes: 5500, a: 1000, b: 35000 };
type GhostAllowance = 'ghost-steps' | 'database-writes' | 'class-a' | 'class-b' | 'storage-space';
type GhostIssue = OriginalError | 'archive-retry' | 'archive-timeout' | 'context-limit';
type ScratchKind = 'carry' | 'work' | 'ghost-pending' | 'ghost-old' | 'ghost-runs' | 'ghost-runs-rebuild';
type GhostSlot = 'ghostPending' | 'ghostOld';
type SecondReplay = {
  ranges: SecondRange[]; index: number; raw: OriginalsCursor; main: OriginalsCursor;
  reports: MainReports; feed?: SecondFeedState; mainUnknownUntil?: number;
  // A batch's receipt can follow the raw answer even when its attempt comes first.
  queued?: { at: number; reports: MainReports }[];
  partial?: true; lastAt?: number;
};
class StepFailure extends Error {
  constructor(readonly reason: Reason) { super(reason); }
}
interface Job {
  date: string; repairing: boolean; partition: string; after?: string; finished?: boolean;
  backlog: boolean; failures: number; retryAt?: number; awaitingArchive?: boolean;
  /** How far before midnight replay starts; longer when there is no carry from the day before. */
  preroll?: number;
  ghostEnd?: number;
  ghostStart?: number;
  ghostReadyAt?: number;
  ghostReplayFrom?: number;
  ghostContext?: string;
  ghostFeedVersion?: string;
  ghostSkip?: GhostSkippedDay['reason'];
  /** Board index health for this day's trips, fixed when the board join is read. */
  boardCoverage?: 'complete' | 'partial';
  boardEvidence?: string;
  boardContextIncomplete?: boolean;
  ghostBacklog?: boolean;
}
type GhostPending = Pick<Job, 'date' | 'boardCoverage' | 'boardEvidence' | 'boardContextIncomplete' | 'ghostStart' | 'ghostEnd' | 'ghostReadyAt' | 'ghostContext'
  | 'ghostFeedVersion' | 'backlog' | 'ghostBacklog'> & {
  unarchived: boolean; rows?: number; archivePutAttempted?: true; archiveReservedBytes?: number;
  probePreroll?: number; probeCoverage?: GhostRollup['gpsCoverage'];
  replay?: { start: number; partition: string; after?: string; at?: number };
  rebuild?: BoardRebuild;
  rebuilt?: RebuiltBoardSpan;
  secondDone?: true;
  secondPartial?: true;
  phasePercent?: number;
  issue?: GhostIssue;
  waitingOn?: GhostAllowance;
  archiveFailures?: number;
  archiveRetryAt?: number;
  replayRestarted?: true;
  fromV1?: true;
  /** When an old day's recount began, so the real-data check can say when one is stuck. */
  startedAt?: number;
};
type GhostArchiveWork = Pick<TroubleWork, 'ghost' | 'ghostAdjacent' | 'ghostNeighbors' | 'deferredBoardFixes'> & {
  gpsCoverage: GhostRollup['gpsCoverage']; replay?: TroubleWork; second?: SecondReplay;
};
/**
 * A replay without the previous day's carry (a repair or a cold start) reads further back, so a bus already
 * stopped at a stop before midnight is seen there and its next report after midnight is not a new arrival
 * (CodeRabbit on #380). Its coverage still says continuity is uncertain.
 */
export const replayPreroll = (cold: boolean) => cold ? COLD_PREROLL : PREROLL;
interface Control {
  day: string; steps: number; ghostSteps?: number; writes: number; a: number; b: number;
  aggregateBytes: number; ghostRunRows?: number; ghostRunBytes?: number; workRows: number; carryRows: number; carryBytes: number; carryDate?: string;
  /** The day of the last carry limited to trips that could still report. An older Worker saves whole carries and leaves
   *  this alone, so a carry of any other day is still whole (CodeRabbit on #548). */
  carryLimitedDate?: string;
  nextDate: string; lastRepairOn?: string; job?: Job; ghostPending?: GhostPending; ghostSkippedDays?: (string | GhostSkippedDay)[];
  ghostOld?: GhostPending; ghostOldRows?: number; ghostOldBytes?: number; ghostOldEvicted?: true;
  ghostV2Dates?: string[]; ghostNewestCounted?: string; ghostV1On?: string; ghostV1After?: string;
  ghostRecountsDropped?: { date: string; reason: GhostSkippedDay['reason']; at: number; againAt?: number }[];
  ghostRunRebuild?: { rows: number; bytes: number; through?: string };
  reason: Reason; lastAttemptAt?: number; lastSuccessAt?: number; latest?: DayReport['coverage']; replay?: ReplayStats;
  /** The most scratch held on a UTC day, public and private work together, and on the working day before it. */
  scratchPeak?: { day: string; bytes: number; before: number };
}
/** How a public replay step ended: its whole page was read, it stopped early (and why), or it failed and backs off. */
const STEP_ENDS = ['page-done', 'deadline', 'io-timeout', 'raw-cap', 'context-load', 'archive-retry', 'context-limit'] as const;
type StepEnd = typeof STEP_ENDS[number];
/** Today's public replay steps, counted in the control row the step already writes, so they cost no extra writes. */
interface ReplayStats { steps: number; batches: number; rawBytes: number; ms: number; contextLoads: number; ends: Partial<Record<StepEnd, number>> }
const newControl = (day: string, nextDate: string): Control =>
  ({ day, steps: 0, writes: 0, a: 0, b: 0, aggregateBytes: 0, workRows: 0, carryRows: 0, carryBytes: 0, nextDate, reason: 'waiting' });
/** Earliest ghost-window poll a trip needs: 10 minutes before its scheduled time, less clock skew. */
const ghostEarlyStart = (trips: GhostTrips, dayStart: number) =>
  Object.values(trips).reduce((start, trip) => Math.min(start, trip.scheduledAt - GHOST_BEFORE_MS - CLOCK_SKEW_MS), dayStart);
const ghostReceiptEnd = (trips: GhostBoardWindow[], earliest: number) =>
  trips.reduce((end, trip) => Math.max(end, trip.scheduledAt + GHOST_AFTER_MS + LIVE_MAX_AGE_MS), earliest);
const hasInWindowGhostFix = (trips: GhostTrips) => Object.values(trips).some(trip => [trip.gps, trip.boardGps].some(gps =>
  Object.values(gps?.vehicles ?? {}).some(vehicle => vehicle.inWindow)));
/** The day's label forgives short gaps. The ghost count does not: a bus could have shown up during one. */
const strictCoverage = ({ status, gaps, archiveGaps }: DayReport['coverage']): GhostRollup['gpsCoverage'] =>
  status === 'complete' && (gaps || archiveGaps) ? 'partial' : status;
function ghostGpsCoverage(job: GhostPending, work: TroubleWork, trips: GhostTrips, coverage: GhostRollup['gpsCoverage'], window: ReturnType<typeof dayWindow>) {
  const extendedGap = work.ghostHasGap || (ghostEarlyStart(trips, window.start) < window.start && !work.ghostEarlyDone)
    || (job.ghostEnd !== undefined && job.ghostEnd > window.end + LIVE_MAX_AGE_MS
      && (work.ghostThrough ?? 0) < job.ghostEnd - MAX_POLL_GAP);
  if (coverage === 'missing' && (work.ghostThrough || hasInWindowGhostFix(trips))) return 'partial';
  if (coverage === 'complete' && (job.unarchived || job.backlog || job.ghostBacklog || extendedGap)) return 'partial';
  return coverage;
}

export function retainGhostBoardFixes(trips: GhostTrips, target: Pick<TroubleWork, 'deferredBoardFixes'>) {
  // Keep a board-only fix only inside some trip's -10/+30 minute window, the only place the later join can use it.
  // The span between the first and last trip is not enough: unmatched buses would pile up for hours (CodeRabbit, #428).
  const starts = Object.values(trips).map(trip => trip.scheduledAt).sort((a, b) => a - b);
  const inSomeWindow = (at: number) => {
    let lo = 0, hi = starts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid]! < at - GHOST_AFTER_MS) lo = mid + 1; else hi = mid; }
    return lo < starts.length && starts[lo]! <= at + GHOST_BEFORE_MS;
  };
  const recordExact = ghostFixRecorder(trips);
  return (fix: GhostFixRow, receivedAt: number) => {
    if (fix.tripInstanceId) return recordExact(fix, receivedAt);
    if (inSomeWindow(fix.observedAt)) (target.deferredBoardFixes ??= []).push([fix, receivedAt]);
  };
}

function joinRetainedGhostFixes(fixes: TroubleWork['deferredBoardFixes'], trips: GhostTrips, adjacent?: GhostBoardWindow[]) {
  if (!fixes) return true;
  const record = ghostFixRecorder(trips, adjacent);
  let unambiguous = true;
  for (const [fix, receivedAt] of fixes) if (record(fix, receivedAt) === false) unambiguous = false;
  return unambiguous;
}
function referencesServiceDate(batch: TroubleBatch, date: string) {
  const matches = (row: unknown) => {
    const instance = object(row)?.tripInstanceId;
    return typeof instance === 'string' && instance.endsWith('@' + date);
  };
  return batch.census?.some(matches) || batch.records.some(row => matches(object(row)?.observation));
}

/** Longer than the board rows a second try needs are kept. */
const GHOST_SKIPS_KEPT = 40;
function noteGhostSkip(state: Control, date: string, reason: GhostSkippedDay['reason'], now: number) {
  const days = state.ghostSkippedDays ?? [], old = days.find(day => typeof day !== 'string' && day.date === date);
  // The archive may only have been unreachable, and the count may even be saved, so the day gets one more turn a day later.
  const againAt = typeof old === 'object' && old.againAt !== undefined ? old.againAt : reason === 'archive-errors' ? now + DAY_MS : undefined;
  state.ghostSkippedDays = [...days.filter(day => (typeof day === 'string' ? day : day.date) !== date).slice(1 - GHOST_SKIPS_KEPT),
    { date, reason, at: now, ...(typeof old === 'object' && old.retriedAt ? { retriedAt: old.retriedAt } : {}),
      ...(typeof old === 'object' && old.recounted ? { recounted: true as const } : {}),
      ...(reason === 'schedule-context-unavailable' ? { schedulesCompared: 2 as const } : {}), ...(againAt === undefined ? {} : { againAt }) }];
}
/** The day's first count stays, so it is not a skipped day, but giving up its recount is still reported, and one the archive
 *  failed gets its one more turn like a skipped day (Codex and CodeRabbit on #569). */
function noteRecountDropped(state: Control, date: string, reason: GhostSkippedDay['reason'], now: number) {
  const days = state.ghostRecountsDropped ?? [], old = days.find(day => day.date === date);
  const againAt = old?.againAt ?? (reason === 'archive-errors' ? now + DAY_MS : undefined);
  state.ghostRecountsDropped = [...days.filter(day => day !== old).slice(1 - GHOST_SKIPS_KEPT), { date, reason, at: now, ...(againAt === undefined ? {} : { againAt }) }];
}
const nextUtc = (now: number) => Date.parse(nextUtcDay(utcDate(now)) + 'T00:00:00Z');
const budgetLimits = { steps: TROUBLE_LIMITS.steps, sqlWritesReserved: TROUBLE_LIMITS.writes,
  classAReserved: TROUBLE_LIMITS.a, classBReserved: TROUBLE_LIMITS.b };
const emptyHealth = (reason: Reason) => ({ operation: 'transit-trouble', methodVersion: METHOD_VERSION, reason,
  budget: { steps: 0, sqlWritesReserved: 0, classAReserved: 0, classBReserved: 0, limits: budgetLimits } });
const count = (v: unknown) => integer(v) && v >= 0 ? v : 0;
/** Today's public replay step counters: totals plus how each step ended, all counts (no keys, times or IDs). */
const replayHealth = (stats: ReplayStats | undefined): ReplayStats & { ends: Record<StepEnd, number> } => {
  const ends = object(stats?.ends) ?? {};
  return { steps: count(stats?.steps), batches: count(stats?.batches), rawBytes: count(stats?.rawBytes), ms: count(stats?.ms),
    contextLoads: count(stats?.contextLoads), ends: Object.fromEntries(STEP_ENDS.map(end => [end, count(ends[end])])) as Record<StepEnd, number> };
};

export function troubleNotReady() {
  return Response.json({ status: 'not-ready' }, { status: 503, headers: { 'cache-control': 'no-store' } });
}
export function readTrouble(storage: HistoryStorage | undefined): Response {
  try {
    const value = storage?.sql.exec('SELECT body FROM dale_trouble_summary WHERE method=?', METHOD_VERSION).toArray()[0]?.body;
    const summary = parseTroubleSummary(value);
    if (summary) return Response.json(summary, { headers: { 'cache-control': 'public, max-age=600' } });
  } catch { /* Missing table and storage errors are both unavailable. */ }
  return troubleNotReady();
}

function readScratch<T>(storage: HistoryStorage, kind: string): T | undefined {
  const rows = storage.sql.exec('SELECT body FROM dale_trouble_scratch WHERE method=? AND kind=? ORDER BY part', METHOD_VERSION, kind).toArray();
  if (!rows.length) return;
  try { return JSON.parse(rows.map(row => String(row.body)).join('')) as T; }
  catch { throw new StepFailure('scratch-invalid'); }
}

function ghostRunsCheckpoint(storage: HistoryStorage): GhostRunsCheckpoint | undefined {
  const saved = readScratch<GhostRuns | GhostRunsCheckpoint>(storage, 'ghost-runs');
  if (!saved) return;
  if (Object.hasOwn(saved, 'runs')) return saved as GhostRunsCheckpoint;
  if (typeof saved.through === 'string') return saved as GhostRunsCheckpoint;
  // Legacy checkpoints only contain run groups. Their latest recorded run is the last known applied date.
  const runs = saved as GhostRuns;
  let through: string | undefined;
  for (const group of Object.values(runs)) {
    const latest = group.runs[0]?.[0];
    if (latest && (!through || latest > through)) through = latest;
  }
  return { through, runs };
}

export function readGhostRuns(storage: HistoryStorage) {
  if (!storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dale_trouble_scratch'").toArray().length) return;
  return ghostRunsCheckpoint(storage);
}

function readControl(storage: HistoryStorage): Control | undefined {
  const row = storage.sql.exec('SELECT body FROM dale_trouble_control WHERE method=?', METHOD_VERSION).toArray()[0];
  if (!row) return;
  try { return JSON.parse(String(row.body)) as Control; }
  catch { throw new StepFailure('control-invalid'); }
}

export function readGhostSkippedDays(storage: HistoryStorage) {
  if (!storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dale_trouble_control'").toArray().length) return;
  return readControl(storage)?.ghostSkippedDays;
}

interface GhostJobInputs {
  ds: Dataset; board: GhostBoardStore; bucket: HistoryBucket; archive: HistoryArchive;
}

export class TransitTrouble {
  /** The last schedule comparison, because every batch after a switch asks the same question. */
  private compared?: { ds: Dataset; date: string; ghostContext?: string; ghostFeedVersion?: string; others: ReturnType<typeof otherGhostRuns> };
  /** One timetable in memory for every job that reads the saves. */
  readonly archive: TroubleArchive;
  private originals: GhostOriginals;
  private oldStep = false;
  private oldAllowance?: GhostAllowance;
  private oldWaitUntil = 0;
  /** An old day's step saved progress, so its next one need not wait a minute. */
  private oldMoved = false;
  private pending = false;
  private retryAt = 0;
  private ghostRetryAt = 0;
  private ghostRetryReason?: Reason;
  private reason?: Reason;
  private initialized = false;
  private stepFailures = 0;
  // Health sees only committed control state, and a write invalidates it even if its transaction rolls back.
  private healthControl?: { state: Control | undefined };
  /** Scratch was written since the last save, which then measures it once for the peak. */
  private scratchChanged = false;

  constructor(private readonly storage: HistoryStorage, private readonly journal: HistoryJournal, private readonly reader: ArchiveReader, private readonly ghost?: GhostJobInputs, private readonly stopped?: (reason: LimitReason, at: number) => void,
    private readonly heldBusDv?: (from: number, to: number) => boolean) {
    this.archive = new TroubleArchive(reader);
    this.originals = new GhostOriginals(reader);
  }

  newestDayDone(now: number): boolean {
    try {
      if (!this.schemaExists()) return false;
      const due = addDays(localYmd(now - DAILY_START, EASTERN), -1), date = isoDate(due);
      const state = this.read();
      return !!state && state.nextDate > due
        && (!this.ghost || state.ghostNewestCounted === date || state.ghostV2Dates?.includes(date) === true)
        && this.storage.sql.exec('SELECT 1 FROM dale_trouble_days WHERE method=? AND day=?', METHOD_VERSION, date).toArray().length > 0;
    } catch { return false; }
  }

  /** True when an old day moved and can take another step at once. */
  async step(now: number, timeLeft: number): Promise<boolean> {
    if (this.pending || now < this.retryAt || timeLeft < 250) return false;
    this.pending = true;
    this.oldMoved = false;
    if (this.stepFailures) { this.reason = undefined; this.healthControl = undefined; }
    try {
      await this.run(now, Math.min(STEP_MS, timeLeft));
      this.stepFailures = 0;
    } catch (error) {
      this.reason = error instanceof StepFailure || error instanceof ArchiveFailure ? error.reason : 'step-failed';
      this.retryAt = now + Math.min(60 * MINUTE, MINUTE * 2 ** Math.min(this.stepFailures++, 6));
      return false;
    } finally { this.pending = false; }
    return this.oldMoved;
  }

  private read(): Control | undefined {
    return readControl(this.storage);
  }

  private save(state: Control) {
    this.healthControl = undefined;
    if (this.scratchChanged) {
      this.scratchChanged = false;
      const used = Number(this.storage.sql.exec('SELECT COALESCE(SUM(LENGTH(CAST(body AS BLOB))),0) AS n FROM dale_trouble_scratch WHERE method=?',
        METHOD_VERSION).toArray()[0]?.n ?? 0), peak = state.scratchPeak;
      state.scratchPeak = peak?.day === state.day ? { ...peak, bytes: Math.max(peak.bytes, used) } : { day: state.day, bytes: used, before: count(peak?.bytes) };
    }
    this.storage.sql.exec('INSERT INTO dale_trouble_control(method,body) VALUES(?,?) ON CONFLICT(method) DO UPDATE SET body=excluded.body',
      METHOD_VERSION, JSON.stringify(state));
  }

  private schemaExists() {
    return this.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dale_trouble_control'").toArray().length > 0;
  }

  private prepare(now: number, firstDate: string) {
    if (this.initialized) return true;
    if (!this.schemaExists()) {
      const utc = utcDate(now);
      if (this.storage.sql.databaseSize >= TROUBLE_LIMITS.database) { this.pause('storage-limit', now); return false; }
      // Includes schema/metadata headroom, the reservation write and the initial control row.
      const schemaWrites = 16;
      if (!this.journal.reserveSpareWrites(schemaWrites, now, KEEP_WRITES)) { this.pause('sql-budget', now); return false; }
      this.storage.transactionSync(() => {
        this.storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_trouble_control (method INTEGER PRIMARY KEY, body TEXT NOT NULL)');
        this.storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_trouble_scratch (method INTEGER, kind TEXT, part INTEGER, body TEXT NOT NULL, PRIMARY KEY(method,kind,part)) WITHOUT ROWID');
        this.storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_trouble_days (method INTEGER, day TEXT, body TEXT NOT NULL, bytes INTEGER NOT NULL, peak INTEGER, worst INTEGER, repair_at INTEGER, repairs INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(method,day)) WITHOUT ROWID');
        this.storage.sql.exec('CREATE INDEX IF NOT EXISTS dale_trouble_repairs ON dale_trouble_days(method,repair_at,day) WHERE repair_at IS NOT NULL');
        this.storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_trouble_summary (method INTEGER PRIMARY KEY, body TEXT NOT NULL)');
        this.save({ ...newControl(utc, firstDate), writes: schemaWrites });
      });
    } else if (!this.storage.sql.exec('PRAGMA table_info(dale_trouble_days)').toArray().some(row => row.name === 'repairs')) {
      if (!this.journal.reserveSpareWrites(4, now, KEEP_WRITES)) return this.pause('sql-budget', now);
      this.storage.sql.exec('ALTER TABLE dale_trouble_days ADD COLUMN repairs INTEGER NOT NULL DEFAULT 0');
    }
    this.initialized = true;
    return true;
  }

  // Debit capacity in a durable transaction before touching R2 or writing a page. A lost reservation
  // stays spent. Class A/B are conservative credits, including the list, both batch reads and a schedule pair.
  /** `headroom` keeps one public replay page of R2 credits free, for optional private probes that must never take them. */
  private reserve(state: Control, now: number, writes: number, steps = 0, a = 0, b = 0, archiveBytes = 0, ghostStep = false, headroom = false) {
    const ha = headroom ? LISTS_PER_STEP : 0, hb = headroom ? READS : 0;
    const utc = utcDate(now);
    if (state.day !== utc) Object.assign(state, { day: utc, steps: 0, ghostSteps: 0, writes: 0, a: 0, b: 0, replay: undefined });
    const share = this.oldStep && (state.ghostNewestCounted ?? '') < isoDate(addDays(localYmd(nextUtc(now) - DAILY_START - 1, EASTERN), -1))
      ? NEWEST_SHARE : { steps: 0, writes: 0, a: 0, b: 0 };
    // The day's own counters come back at the UTC reset. Database size and the journal's spare writes can
    // free up any minute (the spare share grows through the day), so those are asked again a minute later.
    // An old day waiting for its turn is the plan, not a stopped job: `ghostOldProgress` shows it, and it raises
    // no limit warning. Only a lack of space does (Neon on #569).
    const wait = (allowance: GhostAllowance, reason: Reason, retryAt = nextUtc(now)) => {
      if (this.oldStep) {
        this.oldAllowance = allowance;
        if (allowance !== 'storage-space') { this.oldWaitUntil = retryAt; return false; }
      }
      return this.pause(reason, now, retryAt);
    };
    if (ghostStep && (state.ghostSteps ?? 0) + steps + share.steps > TROUBLE_LIMITS.ghostSteps) return wait('ghost-steps', 'step-limit');
    if (this.storage.sql.databaseSize >= TROUBLE_LIMITS.database) return wait('storage-space', 'storage-limit', now + MINUTE);
    if (!ghostStep && state.steps + steps > TROUBLE_LIMITS.steps) return this.pause('step-limit', now, nextUtc(now));
    if (state.writes + writes + share.writes > TROUBLE_LIMITS.writes) return wait('database-writes', 'sql-budget');
    if (state.a + a + ha + share.a > TROUBLE_LIMITS.a) return wait('class-a', 'r2-budget');
    if (state.b + b + hb + share.b > TROUBLE_LIMITS.b) return wait('class-b', 'r2-budget');
    if (a || b) {
      const row = archiveUsage(this.storage.sql, now);
      // Optional replay stops well before raw saving does: a count can be redone, a live answer that was not saved is gone.
      if (row.a + a + ha + share.a > TROUBLE_LEDGER_LIMITS.a) return wait('class-a', 'r2-budget');
      if (row.b + b + hb + share.b > TROUBLE_LEDGER_LIMITS.b) return wait('class-b', 'r2-budget');
    }
    if (!this.journal.reserveSpareWrites(writes, now, KEEP_WRITES + share.writes)) return wait('database-writes', 'sql-budget', now + MINUTE);
    return this.storage.transactionSync(() => {
      if (archiveBytes && !this.ghost?.archive.reserveDerivedBytes(archiveBytes, now)) return wait('storage-space', 'r2-budget');
      if (a || b) debitArchiveUsage(this.storage.sql, now, a, b);
      state.writes += writes; state.a += a; state.b += b;
      if (ghostStep) state.ghostSteps = (state.ghostSteps ?? 0) + steps;
      else state.steps += steps;
      this.save(state);
      return true;
    });
  }

  private pause(reason: Reason, now: number, retryAt = now + MINUTE): false {
    if (reason === 'step-limit' || reason === 'sql-budget' || reason === 'r2-budget'
      || reason === 'storage-limit' || reason === 'context-limit') this.stopped?.(reason, now);
    this.reason = reason; this.retryAt = retryAt;
    return false;
  }

  private scratch<T>(kind: ScratchKind): T | undefined { return readScratch<T>(this.storage, kind); }

  private writeScratch(kind: ScratchKind, value: string, previous: number) {
    this.scratchChanged = true;
    let rows = 0;
    for (let from = 0; from < value.length; rows++) {
      let to = from + PART;
      if (value.charCodeAt(to) >= 0xDC00 && value.charCodeAt(to) <= 0xDFFF) to++;
      this.storage.sql.exec('INSERT INTO dale_trouble_scratch(method,kind,part,body) VALUES(?,?,?,?) ON CONFLICT(method,kind,part) DO UPDATE SET body=excluded.body',
        METHOD_VERSION, kind, rows, value.slice(from, to));
      from = to;
    }
    if (previous > rows) this.storage.sql.exec('DELETE FROM dale_trouble_scratch WHERE method=? AND kind=? AND part>=?', METHOD_VERSION, kind, rows);
    return rows;
  }

  private freeScratchFor(state: Control, now: number, foregroundBytes: number) {
    if (foregroundBytes + (state.ghostOldBytes ?? 0) + (state.ghostRunRebuild?.bytes ?? 0) <= TROUBLE_LIMITS.scratch) return true;
    const oldRows = state.ghostOldEvicted ? 0 : state.ghostOldRows ?? 0;
    const rebuild = state.ghostRunRebuild;
    const dropRebuild = rebuild && foregroundBytes + rebuild.bytes > TROUBLE_LIMITS.scratch;
    if (!this.reserve(state, now, 2 + oldRows + (dropRebuild ? rebuild.rows : 0))) return false;
    this.storage.transactionSync(() => {
      if (oldRows) {
        this.writeScratch('ghost-old', '', oldRows);
        state.ghostOldBytes = 0;
        state.ghostOldRows = 0;
        state.ghostOldEvicted = true;
      }
      if (dropRebuild) {
        this.writeScratch('ghost-runs-rebuild', '', rebuild.rows);
        state.ghostRunRebuild = { bytes: 0, rows: 0 };
      }
      this.save(state);
    });
    return true;
  }

  /** Trim a carry saved before it was limited, in a step of its own, before any day, repair or ghost count needs the room.
   *  Left whole, it stopped a repair for good and cost a new day its ghost count (Neon on #548). */
  private limitCarry(state: Control, now: number) {
    const carry = JSON.stringify(carriedStops(this.scratch<TroubleWork['stops']>('carry') ?? {}, dayWindow(state.carryDate!).end));
    if (!this.reserve(state, now, 3 + Math.max(state.carryRows, Math.ceil(carry.length / PART)))) return;
    this.storage.transactionSync(() => {
      state.carryRows = this.writeScratch('carry', carry, state.carryRows);
      state.carryBytes = bytes(carry);
      state.carryLimitedDate = state.carryDate;
      this.save(state);
    });
  }

  /** Bytes of private ghost work still waiting in scratch; they share the scratch budget with new work. */
  private ghostPendingBytes(state: Control) {
    const pending = state.ghostPending;
    if (!pending) return 0;
    const row = this.storage.sql.exec('SELECT COALESCE(SUM(LENGTH(CAST(body AS BLOB))),0) AS n FROM dale_trouble_scratch WHERE method=? AND kind=?',
      METHOD_VERSION, pending.rows === undefined ? 'work' : 'ghost-pending').toArray()[0];
    return Number(row?.n ?? 0);
  }

  private separateGhostWork(state: Control, pending: GhostPending) {
    this.storage.sql.exec("UPDATE dale_trouble_scratch SET kind='ghost-pending' WHERE method=? AND kind='work'", METHOD_VERSION);
    pending.rows = state.workRows;
    state.workRows = 0;
  }

  hasUnarchived(start: number, end: number) {
    return !!this.storage.sql.exec('SELECT 1 FROM dale_history_batches WHERE attempt>=? AND attempt<=? AND archive_receipt IS NULL LIMIT 1',
      start, end).toArray().length;
  }

  private async joinGhostBoards(job: Pick<Job, 'boardContextIncomplete' | 'boardCoverage' | 'boardEvidence'> & { rebuilt?: RebuiltBoardSpan },
    trips: GhostTrips, neighbors: GhostTrips, now: number) {
    const board = this.ghost!.board, roster = { ...trips, ...neighbors };
    job.boardCoverage = 'partial';
    delete job.boardEvidence;
    try {
      const sightings = board.sightings(roster, now);
      const digest = await boardDigest(sightings);
      for (const trip of Object.values(roster)) { trip.onBoard = false; trip.boardBuses = []; }
      const unambiguous = matchGhostBoards(roster, sightings);
      const adjacent = Object.values(neighbors).map(({ scheduledAt, boardBuses }) => ({ scheduledAt, boardBuses }));
      if (unambiguous && !job.boardContextIncomplete && job.rebuilt?.complete !== false) job.boardCoverage = board.coverage(trips, now, adjacent, job.rebuilt);
      job.boardEvidence = digest;
      return adjacent;
    } catch { /* A failed board read cannot certify the join. */ }
  }

  private async seedGhost(state: Control, job: Job, now: number, deadline: number, pinned?: GhostPending) {
    const input = this.ghost!, date = job.date, window = dayWindow(date);
    const start = window.start - job.preroll!;
    const skip = (reason: GhostSkippedDay['reason'] = 'schedule-context-unavailable') => { job.ghostSkip = reason; };
    const noteLimit = () => { this.stopped?.('context-limit', now); };
    // Three Eastern dates, at most two UTC partitions and one sibling check per partition.
    // Reserve before probing. Optional probes cannot put the public replay into backoff.
    if (!this.reserve(state, now, 2, 1, 12, 12, 0, true, true)) return;
    const probe = (day: ReturnType<typeof dayWindow>, matches?: (batch: TroubleBatch) => boolean) =>
      this.archive.firstContext(day.start, Math.min(day.end, now), deadline, matches);
    try {
      // The day goes by the schedule in force once its own buses run: the nightly switch comes between 2 and 4 AM, and a new file can
      // give the whole day new trip IDs. Without a receipt from 4 AM on, the first one of the day tells.
      let current = await probe({ ...window, start: serviceTimeToInstant(date, 4 * 3600, EASTERN) });
      if (current === undefined) {
        if (!this.reserve(state, now, 2, 0, 4, 4, 0, true, true)) return;
        current = await probe(window);
      }
      if (current === null) { noteLimit(); return skip('context-limit'); }
      if (current === 'unavailable') return skip();
      const nextDate = addDays(date, 1), previousDate = addDays(date, -1);
      // Each call has its own page counters. The reservation above already covers all three dates.
      // A neighbor whose schedule is over the size limit answers null, like a read limit: this day is still counted.
      const neighbor = (...args: Parameters<typeof probe>) => probe(...args).catch(error => {
        if (!(error instanceof ArchiveFailure) || error.reason !== 'context-limit') throw error;
        return null;
      });
      const [nextContext, priorContext] = await Promise.all([neighbor(dayWindow(nextDate)), neighbor(dayWindow(previousDate))]);
      const next = nextContext === 'unavailable' ? undefined : nextContext ?? undefined;
      const previous = priorContext === 'unavailable' ? undefined : priorContext ?? undefined;
      let limited = nextContext === null || priorContext === null;
      // An overnight batch that explicitly names this service date can pin a day without daytime receipts.
      let dated = current ?? (next && referencesServiceDate(next.batch, date) ? next : undefined);
      let overnightIncomplete = false;
      if (!dated && nextContext !== undefined) {
        // Reserve one bounded scan, including possible sibling listings and one schedule load.
        // This belongs to the private probe and does not debit a public replay step.
        // A spent allowance is not a size limit: nothing was read, so the day waits for the allowance to come back.
        if (!this.reserve(state, now, 2, 0, 2 * LISTS_PER_STEP, READS, 0, true, true)) return;
        const overnight = await neighbor(dayWindow(nextDate), batch => referencesServiceDate(batch, date));
        limited ||= overnight === null;
        overnightIncomplete = overnight === null || overnight === 'unavailable';
        dated = overnight === 'unavailable' ? undefined : overnight ?? undefined;
      }
      // A limit on a neighboring date only leaves the board match partial. The day itself is still counted.
      if (limited) noteLimit();
      // A board-only day with no dated GPS receipt uses the installed schedule if its calendar covers the date.
      const ds = dated?.context.ds ?? input.ds;
      if (pinned?.ghostFeedVersion && (pinned.ghostFeedVersion !== ds.meta.feedVersion
        || (pinned.ghostContext && pinned.ghostContext !== dated?.batch.contextKey))) return skip();
      if (!dated && !(Date.parse(ds.meta.builtAt) <= window.start)) return skip(limited ? 'context-limit' : undefined);
      if (!Object.values(ds.calendars).some(calendar => calendar.added.includes(date) || (date >= calendar.start && date <= calendar.end))) return skip();
      const trips = ghostSchedule(ds, date), currentTrips = Object.values(trips);
      const ghostStart = currentTrips.reduce((from, trip) =>
        Math.min(from, trip.scheduledAt - GHOST_BEFORE_MS - CLOCK_SKEW_MS), start);
      const ghostEnd = ghostReceiptEnd(currentTrips, window.end + LIVE_MAX_AGE_MS);
      // Neighboring dates use their own archived contexts when available. Only windows that can compete
      // with this date's GPS or board assignment are retained.
      const span = GHOST_BEFORE_MS + GHOST_AFTER_MS;
      const neighbors = (day: string, schedule: Dataset) => Object.fromEntries(Object.entries(ghostSchedule(schedule, day))
        .filter(([, trip]) => currentTrips.some(current => Math.abs(current.scheduledAt - trip.scheduledAt) <= span)));
      const adjacentRoster = { ...neighbors(previousDate, previous?.context.ds ?? input.ds), ...neighbors(nextDate, next?.context.ds ?? input.ds) };
      job.boardContextIncomplete = limited || priorContext === 'unavailable' || nextContext === 'unavailable' || overnightIncomplete;
      const adjacent = await this.joinGhostBoards(Object.assign(job, { rebuilt: pinned?.rebuilt }), trips, adjacentRoster, now);
      const ghostReadyAt = ghostReceiptEnd(Object.values(adjacentRoster), ghostEnd);
      Object.assign(job, { ghostStart, ghostEnd, ghostContext: dated?.batch.contextKey, ghostFeedVersion: ds.meta.feedVersion,
        ghostReadyAt });
      if (now <= ghostReadyAt) job.ghostReplayFrom = window.end + LIVE_MAX_AGE_MS + 1;
      return { trips, adjacent, adjacentRoster };
    } catch (error) {
      // A slow read is not a limit: the caller keeps the day and tries it again.
      if (!(error instanceof ArchiveFailure) || error.reason !== 'context-limit') throw error;
      noteLimit(); return skip('context-limit');
    }
  }

  /** A warm public day can start after the earliest ghost window. Fold this small prefix in clock
   * order before sharing the public receipts. Failed optional reads leave the private day partial. */
  private async readGhostPrefix(state: Control, job: Job, work: TroubleWork, now: number, deadline: number) {
    const window = dayWindow(job.date), start = job.ghostStart!, end = window.start - job.preroll! - 1;
    if (start > end) return;
    if (this.hasUnarchived(start, end)) {
      job.ghostReplayFrom = start;
      return;
    }
    if (!this.reserve(state, now, 2, 1, LISTS_PER_STEP, READS, 0, true, true)) {
      work.ghostHasGap = true;
      return;
    }
    const page = this.archive.page(start, end, deadline);
    const ghost = { record: retainGhostBoardFixes(work.ghost!, work), earlyStart: ghostEarlyStart(work.ghost!, window.start) };
    try {
      const { rows, exhausted } = await page.list(utcDate(start));
      for (const row of rows) {
        const value = await page.read(row);
        const usable = !this.wrongGhostContext(job, value?.batch, row.attempt, window, value?.context, work.ghost!);
        foldGhostPoll(work, window, row.attempt, usable ? value?.batch : undefined, value?.context, ghost);
      }
      if (!exhausted) work.ghostHasGap = true;
    } catch (error) {
      if (!(error instanceof ArchiveFailure)) throw error;
      work.ghostHasGap = true;
    }
  }

  private async run(now: number, stepMs: number) {
    const deadline = performance.now() + stepMs - 150;
    const today = localYmd(now, EASTERN), todayStart = dayWindow(today).start;
    if (!this.initialized && now < todayStart + DAILY_START) {
      // Resume an existing job even before 00:15, without starting the first job early.
      if (!this.schemaExists()) { this.retryAt = todayStart + DAILY_START; return; }
    }
    const due = addDays(localYmd(now - DAILY_START, EASTERN), -1);
    if (!this.prepare(now, due)) return;
    const state = this.read() ?? newControl(utcDate(now), due);
    if (state.carryDate && state.carryBytes && state.carryLimitedDate !== state.carryDate) { this.limitCarry(state, now); return; }
    if (this.ghost && state.ghostPending && state.ghostSkippedDays?.some(day => typeof day !== 'string'
      && !!day.retriedAt && !day.filled && day.date === isoDate(state.ghostPending!.date))) {
      await this.migrateGhostRetry(state, now);
    }
    let job = state.job;
    if (job?.awaitingArchive) {
      const waiting = dayWindow(job.date);
      if (!this.hasUnarchived(waiting.start - job.preroll!, waiting.end + LIVE_MAX_AGE_MS)) job = undefined;
    }
    if (!job) {
      if (this.ghost && state.ghostPending && state.nextDate <= due) {
        // Behind: finish this day's private pages before the next day starts, or that day loses its ghost count
        // ('prior-rollup-pending'). Only while it moves: any failure or limit lets the public day start right away.
        if (now >= this.ghostRetryAt) await this.retryGhost(state, now, deadline);
        if (this.ghostRetryReason === undefined) return;
      } else if (this.ghost && state.ghostPending) {
        if (now >= this.ghostRetryAt) {
          await this.retryGhost(state, now, deadline);
          if (this.ghostRetryReason !== 'storage-limit' && this.ghostRetryReason !== 'r2-budget'
            && this.ghostRetryReason !== 'step-limit' && this.ghostRetryReason !== 'sql-budget') return;
        }
        // Let a transient retry finish before taking a repair slot. Storage and budget limits
        // can last much longer, so repairs may proceed while the pending rollup stays on disk.
        if (this.ghostRetryReason === 'rollup-archive-retry') return;
      }
      const repair = state.nextDate > due && state.lastRepairOn !== today
        ? this.storage.sql.exec('SELECT day FROM dale_trouble_days WHERE method=? AND repair_at<=? AND repairs<? ORDER BY repair_at,day LIMIT 1',
          METHOD_VERSION, now, DAY_REPAIR_LIMIT).toArray()[0]?.day : undefined;
      const date = state.nextDate <= due ? state.nextDate : typeof repair === 'string' ? repair.replaceAll('-', '') : undefined;
      if (!date) {
        if (this.ghost && !state.ghostPending) await this.stepGhostBacklog(state, now, deadline);
        this.retryAt = this.oldMoved ? now : now + MINUTE; return;
      }
      const repairing = typeof repair === 'string', preroll = replayPreroll(repairing || state.carryDate !== addDays(date, -1));
      const window = dayWindow(date);
      const start = window.start - preroll;
      job = { date, repairing, partition: utcDate(start), backlog: false, failures: 0, preroll };
      const troubleEnd = window.end + LIVE_MAX_AGE_MS;
      if (this.ghost && !repairing && !state.ghostPending && !this.hasUnarchived(start, troubleEnd)) {
        const publicJob = { ...job };
        delete state.job;
        const publicRetryAt = this.retryAt;
        let roster: Awaited<ReturnType<TransitTrouble['seedGhost']>> = undefined;
        try { roster = await this.seedGhost(state, job, now, deadline); }
        catch (error) {
          if (!(error instanceof ArchiveFailure)) throw error;
          this.pause('rollup-archive-retry', now);
        }
        this.ghostRetryReason = this.reason;
        this.ghostRetryAt = this.retryAt;
        this.retryAt = publicRetryAt;
        if (roster) {
          const seeded = state.carryDate === addDays(date, -1);
          const work = newWork(seeded ? this.scratch<TroubleWork['stops']>('carry') : undefined, seeded);
          work.ghost = roster.trips;
          work.ghostAdjacent = roster.adjacent;
          work.ghostNeighbors = roster.adjacentRoster;
          work.ghostFixes = {};
          await this.readGhostPrefix(state, job, work, now, deadline);
          this.retryAt = publicRetryAt;
          const body = JSON.stringify(work), size = bytes(body);
          if (size + state.carryBytes + (state.ghostRunBytes ?? 0) + this.ghostPendingBytes(state) <= TROUBLE_LIMITS.scratch
            && this.storage.sql.databaseSize + size < TROUBLE_LIMITS.database) {
            // Debit capacity before scratch and its cursor commit together.
            if (!this.freeScratchFor(state, now, size + state.carryBytes + (state.ghostRunBytes ?? 0) + this.ghostPendingBytes(state))
              || !this.reserve(state, now, 3 + Math.max(state.workRows, Math.ceil(body.length / PART)))) return;
            this.storage.transactionSync(() => {
              state.workRows = this.writeScratch('work', body, state.workRows);
              state.job = job;
              this.save(state);
            });
            return;
          }
          job = { ...publicJob, ghostSkip: 'storage-limit' };
        } else if (!job.ghostSkip) {
          // The public cursor starts on its original bounds. A probe retry owns no public scratch.
          if (!this.reserve(state, now, 3)) return;
          state.ghostPending = { date, backlog: false, rows: 0, unarchived: false, probePreroll: preroll };
          state.job = publicJob;
          this.save(state);
        }
      } else if (this.ghost && !repairing) {
        if (state.ghostPending) job.ghostSkip = 'prior-rollup-pending';
        else job.awaitingArchive = true;
      }
      state.job = job;
    }
    if ((job.retryAt ?? 0) > now) { this.retryAt = job.retryAt!; return; }
    this.reason = undefined;
    const window = dayWindow(job.date), troubleStart = window.start - (job.preroll ?? PREROLL);
    const troubleEnd = window.end + LIVE_MAX_AGE_MS;
    const troubleUnarchived = this.hasUnarchived(troubleStart, troubleEnd);
    if (troubleUnarchived && now < window.end + HISTORY_HOT_MS) {
      if (state.reason !== 'archive-pending' || state.lastAttemptAt === undefined) {
        state.reason = 'archive-pending'; state.lastAttemptAt = now;
        if (!this.reserve(state, now, 2, 1)) return;
      }
      this.pause('archive-pending', now, Math.min(now + MINUTE, window.end + HISTORY_HOT_MS));
      return;
    }
    if (job.awaitingArchive) {
      delete job.awaitingArchive;
      job.ghostSkip = 'archive-timeout';
    }

    const seeded = !job.repairing && state.carryDate === addDays(job.date, -1);
    // Older checkpoints left pending private work in the public scratch slot.
    const legacyPending = state.ghostPending?.rows === undefined ? state.ghostPending : undefined;
    const savedWork = !legacyPending ? this.scratch<TroubleWork>('work') : undefined;
    const work = savedWork?.gps !== undefined ? savedWork
      : newWork(seeded ? this.scratch<TroubleWork['stops']>('carry') : undefined, seeded);
    const fits = (body: string) => {
      const size = bytes(body);
      return size + state.carryBytes + (state.ghostRunBytes ?? 0) + this.ghostPendingBytes(state) <= TROUBLE_LIMITS.scratch
        && this.storage.sql.databaseSize + size < TROUBLE_LIMITS.database;
    };
    const dropGhost = () => {
      delete work.ghost; delete work.ghostAdjacent; delete work.ghostNeighbors; delete work.ghostFixes; delete work.ghostAssignments; delete work.deferredBoardFixes;
    };
    if (savedWork && savedWork.gps === undefined) {
      // Replay this day with GPS from the start. The reset cursor and its empty GPS work commit together in a step
      // of their own, as a new job does, so a slow prefix read or a short budget can never repeat this branch
      // without progress (Neon, #519). The old cursor stays durable until that commit.
      // An old deferral is recomputed below from what is archived now (Neon, #519).
      job = { ...job, partition: utcDate(troubleStart), after: undefined, finished: undefined, backlog: false, ghostBacklog: undefined, ghostReplayFrom: undefined };
      if (this.ghost && savedWork.ghost && !job.ghostSkip) {
        // Reuse the pinned roster and board join. Rebuild only this job's uncommitted GPS evidence.
        work.ghost = savedWork.ghost;
        work.ghostAdjacent = savedWork.ghostAdjacent;
        work.ghostNeighbors = savedWork.ghostNeighbors;
        for (const trip of Object.values(work.ghost)) { delete trip.gps; delete trip.boardGps; }
        work.ghostFixes = {};
        const retryAt = this.retryAt;
        await this.readGhostPrefix(state, job, work, now, deadline);
        this.retryAt = retryAt;
      }
      let body = JSON.stringify(work);
      if (work.ghost && (job.ghostSkip || !fits(body))) { job.ghostSkip ??= 'storage-limit'; dropGhost(); body = JSON.stringify(work); }
      if (!fits(body)) { this.pause('storage-limit', now); return; }
      if (!this.freeScratchFor(state, now, bytes(body) + state.carryBytes + (state.ghostRunBytes ?? 0) + this.ghostPendingBytes(state))
        || !this.reserve(state, now, 3 + Math.max(state.workRows, Math.ceil(body.length / PART)))) return;
      const reset = job;
      this.storage.transactionSync(() => {
        state.workRows = this.writeScratch('work', body, state.workRows);
        state.job = reset;
        this.save(state);
      });
      return;
    }

    const ghostStart = job.ghostStart ?? troubleStart, ghostEnd = job.ghostEnd ?? troubleEnd;
    const unarchived = job.ghostStart !== undefined && this.hasUnarchived(ghostStart, ghostEnd);
    const earlyUnarchived = unarchived && ghostStart < troubleStart && this.hasUnarchived(ghostStart, troubleStart - 1);
    // An extended input can wait in its own checkpoint while the public replay finishes on its original bounds.
    if (!job.ghostSkip && job.ghostEnd !== undefined && (earlyUnarchived
      || now <= (job.ghostReadyAt ?? job.ghostEnd)
      || ghostEnd > troubleEnd)) {
      job.ghostReplayFrom = earlyUnarchived ? ghostStart : job.ghostReplayFrom ?? troubleEnd + 1;
    }
    const deferred = job.ghostReplayFrom !== undefined;
    const start = troubleStart, end = troubleEnd;
    if (job.finished || job.partition > utcDate(end)) {
      const finished = { ...job, backlog: job.backlog || troubleUnarchived };
      const replay = deferred ? { start: job.ghostReplayFrom!, partition: utcDate(job.ghostReplayFrom!) } : undefined;
      const ghostPending = this.ghost && work.ghost && !job.ghostSkip ? { ...finished, unarchived, replay } : undefined;
      this.finish(state, finished, work, now, ghostPending);
      if (ghostPending && state.ghostPending === ghostPending) await this.retryGhost(state, now, deadline);
      return;
    }
    // Don't initiate operations with credits belonging to a UTC day about to end.
    if (nextUtc(now) - now <= STEP_MS) { this.retryAt = nextUtc(now); return; }
    if (performance.now() >= deadline) return;
    const next: Job = { ...job, backlog: job.backlog || troubleUnarchived };
    if (next.partition < utcDate(start)) { next.partition = utcDate(start); delete next.after; }
    if (work.ghost && troubleUnarchived) next.ghostBacklog = true;
    state.lastAttemptAt = now;
    state.reason = 'waiting';
    if (!this.reserve(state, now, 3, 1, LISTS_PER_STEP, READS)) return;
    const page = this.archive.page(start, end, deadline), started = performance.now();
    // An extended job can defer between pages if more unarchived input is found.
    const ghost = work.ghost && !job.ghostSkip && job.ghostReplayFrom !== ghostStart
      ? { record: retainGhostBoardFixes(work.ghost, work),
        troubleStart, earlyStart: ghostEarlyStart(work.ghost, window.start) } : undefined;
    let processed = 0, batches = 0, stepEnd: StepEnd = 'page-done';
    const tally = (end: StepEnd, saved = true) => {
      // Rebuilt from clean counts each time, so a damaged saved field can never make a step throw (Codex on #531).
      const stats: ReplayStats = state.replay = replayHealth(state.replay), read = page.stats();
      // A page that is replayed again later adds no batches now, so each batch counts once (Codex on #531).
      stats.steps++; if (saved) stats.batches += batches; stats.rawBytes += read.rawBytes; stats.contextLoads += read.contextLoads;
      stats.ms += Math.max(0, Math.round(performance.now() - started));
      stats.ends[end] = (stats.ends[end] ?? 0) + 1;
    };
    try {
      const listing = await page.list(next.partition, next.after);
      page.readAhead(listing.rows);
      if (ghost && !work.ghostFixes && Object.values(work.ghost!).some(trip => trip.gps || trip.boardGps)) work.ghostHasGap = true;
      for (const row of listing.rows) {
        if (performance.now() >= deadline) throw new ArchiveFailure('step-limit', 'deadline');
        const value = await page.read(row);
        if (work.ghost && !next.ghostSkip && this.wrongGhostContext(job, value?.batch, row.attempt, window, value?.context, work.ghost))
          next.ghostSkip = 'schedule-context-unavailable';
        try { foldPoll(work, window, row.attempt, value?.batch, value?.context, ghost); }
        catch { throw new StepFailure('reducer-error'); }
        next.after = row.after;
        processed++;
        // Conflicting receipts are skipped without a batch body, so they are not counted as batches read (Codex on #531).
        if (value?.batch) batches++;
      }
      if (listing.exhausted) {
        if (next.partition === utcDate(end)) {
          if (ghost && !deferred) flushGhostFixes(work, ghost.record);
          next.finished = true;
        }
        else { next.partition = nextUtcDay(next.partition); delete next.after; }
      } else if (!processed) {
        if (!listing.after || listing.after === next.after) throw new ArchiveFailure('archive-retry');
        next.after = listing.after;
      }
      next.failures = 0;
      delete next.retryAt;
    } catch (error) {
      if (!(error instanceof ArchiveFailure)) throw error;
      stepEnd = error.cause ?? (error.reason === 'step-limit' ? 'deadline' : error.reason);
      if (error.reason === 'step-limit' && processed > 0) {
        next.failures = 0;
        delete next.retryAt;
      } else {
        // An incomplete page is replayed after backoff. Its private mutations stay in this invocation.
        const retry = state.job!;
        retry.failures++;
        retry.retryAt = now + Math.min(60 * MINUTE, MINUTE * 2 ** Math.min(retry.failures - 1, 6));
        // One slow page is an archive retry. 'step-limit' is only for a day's spent step allowance (Neon on #565).
        const reason = error.reason === 'step-limit' ? 'archive-retry' : error.reason;
        state.reason = reason;
        tally(stepEnd, false);
        if (this.reserve(state, now, 2)) this.pause(reason, now, retry.retryAt);
        return;
      }
    }

    let body = JSON.stringify(work);
    if (!fits(body)) {
      // A day started before the carry was limited still holds two whole earlier days in its work.
      work.stops = carriedStops(work.stops, window.start);
      body = JSON.stringify(work);
    }
    if (work.ghost && (next.ghostSkip || !fits(body))) {
      next.ghostSkip ??= 'storage-limit';
      dropGhost();
      body = JSON.stringify(work);
    }
    if (!fits(body)) { this.pause('storage-limit', now); return; }
    // Keep the old job/cursor in the reservation row until the private scratch and new cursor commit together.
    const writeRows = legacyPending ? state.workRows + Math.ceil(body.length / PART) : Math.max(state.workRows, Math.ceil(body.length / PART));
    if (!this.freeScratchFor(state, now, bytes(body) + state.carryBytes + (state.ghostRunBytes ?? 0) + this.ghostPendingBytes(state))
      || !this.reserve(state, now, 3 + writeRows)) return;
    this.storage.transactionSync(() => {
      if (legacyPending) this.separateGhostWork(state, legacyPending);
      state.workRows = this.writeScratch('work', body, state.workRows);
      state.job = next;
      // Counted only with the cursor it describes, so a rolled-back page is not counted as done (Codex on #531).
      tally(stepEnd);
      this.save(state);
    });
  }

  private async retryGhost(state: Control, now: number, deadline: number, slot: GhostSlot = 'ghostPending') {
    const publicRetryAt = this.retryAt;
    this.reason = undefined;
    const pending = state[slot]!;
    if (slot === 'ghostOld' && (this.recountWaiting(pending.date)
      || (pending.rebuild && this.heldBusDv?.(pending.rebuild.span.from, pending.rebuild.span.to)))) return;
    // The day is already counted here; only the second feed's extra positions are still missing.
    const onlySecond = pending.probePreroll === undefined && !pending.rebuild && !pending.replay && !pending.secondDone;
    let readingSecond = false;
    try {
      if (pending.archiveRetryAt && now < pending.archiveRetryAt) {
        // Say why nothing moved, so the public day starts instead of waiting out the backoff (CodeRabbit on #569).
        if (slot === 'ghostPending') this.reason = 'rollup-archive-retry';
        return;
      }
      // Once a count may already be saved, dropping the day would hide it, so its readback gets about 17 hours
      // instead of 31 minutes. Still bounded: a file that never reads must not hold up the older days (Neon on #569).
      const stuck = (pending.archiveFailures ?? 0) >= (pending.archivePutAttempted ? 10 : 5);
      if (stuck && !onlySecond) {
        this.skipUnwrittenGhost(state, pending, now, 'archive-errors', slot);
        return;
      }
      if (slot === 'ghostOld' && state.ghostOldEvicted) {
        const restarted = { ...pending, rows: 0, probePreroll: replayPreroll(true), replayRestarted: true as const,
          replay: undefined, secondDone: undefined, secondPartial: undefined, phasePercent: 0 };
        await this.retryGhostProbe(state, restarted, now, deadline, slot);
        return;
      }
      const work = this.scratch<TroubleWork | GhostArchiveWork>(this.ghostScratch(slot, pending));
      if (pending.probePreroll !== undefined) {
        await this.retryGhostProbe(state, pending, now, deadline, slot);
      } else if (pending.rebuild) {
        if (!work || !('gpsCoverage' in work)) throw new StepFailure('scratch-invalid');
        await this.rebuildGhostBoards(state, pending, work, now, deadline);
      } else if (pending.replay) {
        if (!work || !('gpsCoverage' in work) || !work.replay) throw new StepFailure('scratch-invalid');
        await this.replayGhost(state, pending, pending.replay, work, now, deadline, slot);
      } else if (!pending.secondDone && work?.ghost) {
        readingSecond = true;
        if (stuck) { this.finishWithoutSecondFeed(state, pending, now, slot); return; }
        const complete = await this.replaySecondFeed(state, pending, work, now, deadline, slot);
        readingSecond = false;
        if (complete) {
          // No trip needs the second feed. Say so, or a failed save counts against that feed and marks the day partial.
          pending.secondDone = true;
          await this.archiveGhost(state, pending, complete, now, deadline, slot);
        }
      } else await this.archiveGhost(state, pending, work, now, deadline, slot);
    } catch (error) {
      if (slot === 'ghostPending') this.pause('rollup-archive-retry', now);
      if (error instanceof ArchiveFailure && (slot === 'ghostOld' || readingSecond)) this.ghostArchiveError(state, pending, now, error, slot, readingSecond);
      else if (slot === 'ghostOld') this.pause('rollup-archive-retry', now);
    } finally {
      if (slot === 'ghostPending') {
        this.ghostRetryReason = this.reason;
        this.ghostRetryAt = Math.max(now + MINUTE, this.retryAt);
      }
      this.retryAt = publicRetryAt;
    }
  }

  private ghostScratch(slot: GhostSlot, pending: GhostPending): ScratchKind {
    return slot === 'ghostOld' ? 'ghost-old' : pending.rows === undefined ? 'work' : 'ghost-pending';
  }

  /** Publish the day as partial. An optional extra must never lose a counted day or hold up the next one. */
  private finishWithoutSecondFeed(state: Control, pending: GhostPending, now: number, slot: GhostSlot) {
    if (!this.reserve(state, now, 2, 0, 0, 0, 0, true, true)) return;
    state[slot] = { ...pending, secondDone: true, secondPartial: true, phasePercent: 100, archiveFailures: undefined, archiveRetryAt: undefined };
    this.save(state);
  }

  private ghostArchiveError(state: Control, pending: GhostPending, now: number, error: ArchiveFailure, slot: GhostSlot, countAll: boolean) {
    if (!countAll && (error.cause === 'raw-cap' || error.cause === 'context-load' || error.cause === 'deadline')) return;
    if (!this.reserve(state, now, 2, 0, 0, 0, 0, true, true)) return;
    const failures = (pending.archiveFailures ?? 0) + 1;
    state[slot] = { ...pending, archiveFailures: failures, archiveRetryAt: now + MINUTE * 2 ** (failures - 1),
      issue: error.reason === 'step-limit' ? 'archive-timeout' : error.reason };
    this.save(state);
  }

  private async migrateGhostRetry(state: Control, now: number) {
    const pending = state.ghostPending!;
    if (state.ghostOld) return;
    const rows = pending.rows ?? state.workRows;
    if (!this.reserve(state, now, 2 + 2 * rows, 0, 0, 0, 0, true, true)) return;
    this.storage.transactionSync(() => {
      this.storage.sql.exec("UPDATE dale_trouble_scratch SET kind='ghost-old' WHERE method=? AND kind=?", METHOD_VERSION, this.ghostScratch('ghostPending', pending));
      if (pending.rows === undefined) state.workRows = 0;
      state.ghostOldBytes = this.scratchBytes('ghost-old');
      state.ghostOldRows = rows;
      // A retry saved before start times were kept counts as started now, so a stuck one is still reported.
      state.ghostOld = { ...pending, rows, startedAt: pending.startedAt ?? now };
      delete state.ghostPending;
      this.save(state);
    });
  }

  private scratchBytes(kind: ScratchKind) {
    return Number(this.storage.sql.exec('SELECT COALESCE(SUM(LENGTH(CAST(body AS BLOB))),0) AS n FROM dale_trouble_scratch WHERE method=? AND kind=?',
      METHOD_VERSION, kind).toArray()[0]?.n ?? 0);
  }

  private writeGhostWork(state: Control, slot: GhostSlot, pending: GhostPending, body: string, previous: number) {
    pending.rows = this.writeScratch(slot === 'ghostOld' ? 'ghost-old' : 'ghost-pending', body, slot === 'ghostOld' ? state.ghostOldRows ?? 0 : previous);
    if (slot === 'ghostOld') {
      state.ghostOldRows = pending.rows;
      state.ghostOldBytes = bytes(body);
      delete state.ghostOldEvicted;
      delete pending.waitingOn;
    }
    delete pending.archiveFailures;
    delete pending.archiveRetryAt;
    if (slot === 'ghostOld') this.oldMoved = true;
    state[slot] = pending;
    this.save(state);
  }

  private ghostWorkFits(state: Control, slot: GhostSlot, size: number) {
    return size + state.carryBytes + (state.ghostRunBytes ?? 0)
      + (slot === 'ghostOld' ? state.ghostRunRebuild?.bytes ?? 0 : 0) <= TROUBLE_LIMITS.scratch
      && this.storage.sql.databaseSize + size < TROUBLE_LIMITS.database;
  }

  private async retryGhostProbe(state: Control, pending: GhostPending, now: number, deadline: number, slot: GhostSlot) {
    const window = dayWindow(pending.date);
    const job: Job = { date: pending.date, preroll: pending.probePreroll, repairing: false,
      partition: utcDate(window.start), backlog: false, failures: 0 };
    const old = slot === 'ghostOld';
    const roster = await this.seedGhost(state, job, now, deadline, old ? pending : undefined);
    if (!roster) {
      if (job.ghostSkip) this.skipUnwrittenGhost(state, pending, now, job.ghostSkip, slot);
      return;
    }
    const span = old && !pending.rebuilt && !pending.rebuild ? boardRange(roster.trips, roster.adjacentRoster) : undefined;
    const needsBoards = span && !this.ghost!.board.keeps(span.from, now);
    if (needsBoards && span.from < now - BOARD_KEEP_MS + DAY_MS) {
      this.skipUnwrittenGhost(state, pending, now, 'boards-expired', slot);
      return;
    }
    const rebuild = pending.rebuild ?? (needsBoards ? { span, cursor: originalsCursor(span), samples: {} } : undefined);
    const work: GhostArchiveWork = { ghost: roster.trips, ghostAdjacent: roster.adjacent, ghostNeighbors: roster.adjacentRoster,
      gpsCoverage: old || pending.probeCoverage === 'missing' ? 'missing' : 'partial', replay: { ...newWork(), ghostHasGap: !old } };
    const body = JSON.stringify(work), size = bytes(body);
    if (!this.ghostWorkFits(state, slot, size)) {
      if (old) this.oldAllowance = 'storage-space';
      else this.skipUnwrittenGhost(state, pending, now, 'storage-limit', slot);
      return;
    }
    if ((!old && !this.freeScratchFor(state, now, size + state.carryBytes + (state.ghostRunBytes ?? 0)))
      || !this.reserve(state, now, 2 + Math.max(old ? state.ghostOldRows ?? 0 : pending.rows ?? 0, Math.ceil(body.length / PART)), 0, 0, 0, 0, true, true)) return;
    this.storage.transactionSync(() => {
      this.writeGhostWork(state, slot, { ...pending, ...job, probePreroll: undefined, rebuild, phasePercent: 0, unarchived: false,
        replay: { start: job.ghostStart!, partition: utcDate(job.ghostStart!) } }, body, pending.rows ?? 0);
    });
  }

  private async stepGhostBacklog(state: Control, now: number, deadline: number) {
    if (performance.now() >= deadline || nextUtc(now) - now <= STEP_MS || now < this.oldWaitUntil) return;
    this.oldStep = true;
    this.oldAllowance = undefined;
    const publicRetryAt = this.retryAt, cursor = () => JSON.stringify([state.ghostOld, state.ghostRunRebuild]), before = cursor();
    this.reason = undefined;
    try {
      if (state.ghostRunRebuild) await this.rebuildGhostRuns(state, now, deadline);
      else if (state.ghostOld) await this.retryGhost(state, now, deadline, 'ghostOld');
      else await this.refillGhost(state, now, deadline);
      const allowance = this.oldAllowance;
      if (allowance && state.ghostOld && state.ghostOld.waitingOn !== allowance
        && this.reserve(state, now, 2, 0, 0, 0, 0, true, true)) {
        state.ghostOld.waitingOn = allowance;
        this.save(state);
      }
      this.oldAllowance = allowance;
      // Anything that waits (an allowance, a backoff, a pack being built) keeps the one-minute pace.
      this.oldMoved = (this.oldMoved || cursor() !== before) && !allowance && !this.reason && !state.ghostOld?.archiveRetryAt;
    } catch (error) {
      if (!(error instanceof ArchiveFailure)) throw error;
      this.oldMoved = false;
      this.reason = 'rollup-archive-retry';
    } finally {
      this.oldStep = false;
      this.retryAt = publicRetryAt;
    }
  }
  private wrongGhostContext(job: Pick<Job, 'date' | 'ghostContext' | 'ghostFeedVersion'>, batch: TroubleBatch | undefined,
    attempt: number, window: ReturnType<typeof dayWindow>, context: ReturnType<typeof matchContext> | undefined, trips: GhostTrips) {
    if (!batch || !(attempt >= window.start && attempt < window.end || referencesServiceDate(batch, job.date))) return false;
    if (!context) return true;
    if (job.ghostContext ? batch.contextKey === job.ghostContext : batch.feedVersion === job.ghostFeedVersion) return false;
    // The schedule was switched during the day. The day still counts when both schedules plan the same runs around the time of this
    // poll: what the other one plans for an hour it was not in force for changes nothing.
    const { ds } = context, { date, ghostContext, ghostFeedVersion } = job, last = this.compared;
    const known = last?.ds === ds && last.date === date && last.ghostContext === ghostContext && last.ghostFeedVersion === ghostFeedVersion;
    if (!known) this.compared = { ds, date, ghostContext, ghostFeedVersion, others: otherGhostRuns(trips, ds, date) };
    return this.compared!.others.some(([from, to]) => attempt >= from && attempt <= to);
  }

  private recountWaiting(date: string) {
    const { start, end } = dayWindow(date.replaceAll('-', ''));
    return this.heldBusDv?.(start - BOARD_LOOKBACK_MS, end + LIVE_MAX_AGE_MS);
  }

  /** Oldest eligible skipped day first. Once those are done, find one legacy count per UTC day. */
  private async refillGhost(state: Control, now: number, deadline: number) {
    const day = state.ghostSkippedDays?.filter((day): day is GhostSkippedDay => typeof day !== 'string' && !day.filled
      && (day.reason === 'archive-errors' ? !!day.againAt && now >= day.againAt
        // Workers before Dec 26, 2026 skipped every day with a schedule switch, and those before Jan 1, 2027 one whose new file
        // changed a gate or a run at another hour, so such a day gets one try with the comparison of today.
        : day.reason === 'schedule-context-unavailable' ? day.schedulesCompared !== 2
        : !day.recounted && (day.reason === 'prior-rollup-pending' || day.reason === 'storage-limit' || day.reason === 'context-limit')))
      .sort((a, b) => a.date.localeCompare(b.date))[0];
    if (day) {
      if (this.recountWaiting(day.date) || !this.reserve(state, now, 2, 1, 0, 0, 0, true, true)) return;
      day.retriedAt = now;
      // A try by an older Worker had neither the rebuilt boards nor the second feed, so it does not use up this one.
      day.recounted = true;
      if (day.reason === 'archive-errors') day.againAt = 0;
      state.ghostOld = { date: day.date.replaceAll('-', ''), backlog: false, rows: 0, unarchived: false, startedAt: now, probePreroll: replayPreroll(true) };
      this.save(state);
      return;
    }
    const dropped = state.ghostRecountsDropped?.find(day => day.againAt && now >= day.againAt);
    if (dropped) {
      if (this.recountWaiting(dropped.date) || !this.reserve(state, now, 2, 1, 0, 0, 0, true, true)) return;
      dropped.againAt = 0;
      state.ghostOld = { date: dropped.date.replaceAll('-', ''), backlog: false, rows: 0, unarchived: false, startedAt: now,
        fromV1: true, probePreroll: replayPreroll(true) };
      this.save(state);
      return;
    }
    if (state.ghostV1On === utcDate(now)) return;
    if (!this.reserve(state, now, 2, 1, 1, 0, 0, true, true)) return;
    const from = utcDate(now - BOARD_KEEP_MS + DAY_MS);
    const prefix = 'rollups/v1/';
    const after = state.ghostV1After && state.ghostV1After > from ? state.ghostV1After : from;
    const page = await archiveIO(deadline)(() => this.reader.list({ prefix, startAfter: prefix + after, limit: 40 }));
    for (const { key } of page.objects) {
      const date = /^rollups\/v1\/(\d{4}-\d{2}-\d{2})\.json$/.exec(key)?.[1];
      if (!date || !validServiceDate(date.replaceAll('-', '')) || date <= (state.ghostV1After ?? '')
        || date.replaceAll('-', '') >= state.nextDate) continue;
      if (state.ghostV2Dates?.includes(date) || state.ghostSkippedDays?.some(day => typeof day !== 'string' && day.date === date && !!day.recounted)) {
        state.ghostV1After = date;
        continue;
      }
      if (this.recountWaiting(date)) { this.save(state); return; }
      state.ghostV1After = date;
      state.ghostV1On = utcDate(now);
      state.ghostOld = { date: date.replaceAll('-', ''), backlog: false, rows: 0, unarchived: false,
        startedAt: now, fromV1: true, probePreroll: replayPreroll(true) };
      break;
    }
    if (!page.truncated) state.ghostV1On = utcDate(now);
    this.save(state);
  }

  private async rebuildGhostBoards(state: Control, pending: GhostPending, work: GhostArchiveWork, now: number, deadline: number) {
    const saved = pending.rebuild!, rebuild = structuredClone(saved);
    if (saved.lastAt === undefined && saved.span.from < now - BOARD_KEEP_MS + DAY_MS) {
      this.skipUnwrittenGhost(state, pending, now, 'boards-expired', 'ghostOld');
      return;
    }
    const trips = { ...work.ghost, ...work.ghostNeighbors };
    const origins = new Map<string, string[]>();
    for (const trip of Object.values(trips)) for (const stop of trip.boardStops) {
      const ids = origins.get(stop) ?? [];
      if (!ids.includes(trip.key[2])) ids.push(trip.key[2]);
      origins.set(stop, ids);
    }
    if (!this.reserve(state, now, 2, 1, 1, 2 * ORIGINALS_PER_STEP, 0, true, true)) return;
    let issue = pending.issue;
    const note = (reason: OriginalError) => { rebuild.span.complete = false; issue = reason; };
    const rows: ReturnType<typeof rebuildBoardBundle> = [];
    const page = await this.originals.step(rebuild.span, rebuild.cursor, deadline, (at, value) => {
      rows.push(...rebuildBoardBundle(rebuild, at, value, origins, note).filter(row => origins.has(row.stop)
        && row.scheduledAt >= rebuild.span.from && row.scheduledAt <= rebuild.span.to));
      return true;
    }, () => this.reserve(state, now, 2, 0, 1, 0, 0, true, true));
    if (!page.processed && page.error) throw page.error;
    if (!page.done && !page.processed && page.cursor.partition === saved.cursor.partition && page.cursor.after === saved.cursor.after) return;
    rebuild.cursor = page.cursor;
    if (page.done) {
      if (pending.fromV1 && !rebuild.verified) {
        this.skipUnwrittenGhost(state, pending, now, 'archive-timeout', 'ghostOld');
        return;
      }
      finishBoardRebuild(rebuild, new Set(Object.values(trips).map(trip => trip.key[2])), note);
    }
    const phasePercent = page.done ? 0 : this.ghostPercent(rebuild.lastAt, rebuild.span.from, rebuild.span.to);
    const result = this.ghost!.board.save(rows, now, {
      reserve: units => this.reserve(state, now, units + 1, 0, 0, 0, 0, true, true),
      checkpoint: () => {
        state.ghostOld = { ...pending, rebuild: page.done ? undefined : rebuild, rebuilt: page.done ? rebuild.span : undefined,
          issue, phasePercent, archiveFailures: undefined, archiveRetryAt: undefined, waitingOn: undefined };
        this.save(state);
      },
    });
    if (result === 'wait') this.oldAllowance ??= 'storage-space';
  }

  private ghostPercent(at: number | undefined, from: number, to: number) {
    return Math.max(0, Math.min(99, Math.floor(100 * ((at ?? from) - from) / Math.max(1, to - from))));
  }

  /** Release scratch only when the day can safely be recorded as unwritten. */
  private skipUnwrittenGhost(state: Control, pending: GhostPending, now: number, reason: GhostSkippedDay['reason'], slot: GhostSlot = 'ghostPending') {
    const old = slot === 'ghostOld', rows = old ? state.ghostOldRows ?? 0 : pending.rows ?? state.workRows;
    if (!this.reserve(state, now, 2 + rows, 0, 0, 0, 0, true, true)) return;
    this.storage.transactionSync(() => {
      this.writeScratch(this.ghostScratch(slot, pending), '', rows);
      if (old) {
        delete state.ghostOldRows;
        delete state.ghostOldBytes;
        delete state.ghostOldEvicted;
      } else if (pending.rows === undefined) state.workRows = 0;
      (pending.fromV1 ? noteRecountDropped : noteGhostSkip)(state, isoDate(pending.date), reason, now);
      delete state[slot];
      this.save(state);
    });
  }

  private async replayGhost(state: Control, pending: GhostPending, cursor: NonNullable<GhostPending['replay']>,
    saved: GhostArchiveWork, now: number, deadline: number, slot: GhostSlot) {
    const old = slot === 'ghostOld';
    const trips = saved.ghost!, window = dayWindow(pending.date);
    // Older checkpoints could still have a cutoff based on the scheduled end of a long trip.
    const end = ghostReceiptEnd(Object.values(trips), window.end + LIVE_MAX_AGE_MS);
    const readyAt = saved.ghostNeighbors ? ghostReceiptEnd(Object.values(saved.ghostNeighbors), end) : pending.ghostReadyAt ?? end;
    if (now <= readyAt) { this.pause('archive-pending', now, readyAt + 1); return; }
    if (this.hasUnarchived(cursor.start, end)) {
      if (now >= end + HISTORY_HOT_MS - LIVE_MAX_AGE_MS) this.skipUnwrittenGhost(state, pending, now, 'archive-timeout', slot);
      else this.pause('archive-pending', now, Math.min(now + MINUTE, end + HISTORY_HOT_MS - LIVE_MAX_AGE_MS));
      return;
    }
    if (performance.now() >= deadline || nextUtc(now) - now <= STEP_MS) return;
    const work = saved.replay!;
    const updated = { ...pending, ghostEnd: end, ghostReadyAt: readyAt };
    const refreshBoards = async () => {
      if (!saved.ghostNeighbors) { updated.boardCoverage = 'partial'; return false; }
      const before = updated.boardEvidence;
      saved.ghostAdjacent = await this.joinGhostBoards(updated, trips, saved.ghostNeighbors, now) ?? saved.ghostAdjacent;
      if (updated.boardEvidence && updated.boardEvidence === before) return false;
      if (updated.boardEvidence) reconcileGhostBoardGps(trips, saved.ghostAdjacent);
      else for (const trip of Object.values(trips)) delete trip.boardGps;
      // Board-only fixes wait for the final join, so only a failed refresh makes GPS coverage uncertain.
      return !updated.boardEvidence;
    };
    if (!cursor.after && cursor.partition === utcDate(cursor.start) && await refreshBoards()
      && cursor.start !== pending.ghostStart) work.ghostHasGap = true;
    const ghost = {
      earlyStart: ghostEarlyStart(trips, window.start),
      record: retainGhostBoardFixes(trips, saved),
    };
    const next = { ...cursor };
    let finished = cursor.start > end || cursor.partition > utcDate(end);
    if (!finished) {
      if (!this.reserve(state, now, 2, 1, LISTS_PER_STEP, READS, 0, true, true)) return;
      const page = this.archive.page(cursor.start, end, deadline);
      let processed = 0;
      try {
        const listing = await page.list(cursor.partition, cursor.after);
        page.readAhead(listing.rows);
        for (const row of listing.rows) {
          const value = await page.read(row);
          if (this.wrongGhostContext(pending, value?.batch, row.attempt, window, value?.context, trips)) {
            this.skipUnwrittenGhost(state, pending, now, 'schedule-context-unavailable', slot);
            return;
          }
          const usable = foldGhostPoll(work, window, row.attempt, value?.batch, value?.context, ghost);
          if (old && row.attempt >= ghost.earlyStart) {
            if (row.attempt - (next.at ?? ghost.earlyStart) > MAX_POLL_GAP || !usable) work.ghostHasGap = true;
            if (usable) next.at = work.through = row.attempt;
          }
          next.after = row.after;
          processed++;
        }
        if (listing.exhausted) {
          finished = cursor.partition === utcDate(end);
          if (!finished) { next.partition = nextUtcDay(next.partition); delete next.after; }
        } else if (!processed) {
          if (!listing.after || listing.after === next.after) throw new ArchiveFailure('archive-retry');
          next.after = listing.after;
        }
      } catch (error) {
        if (!(error instanceof ArchiveFailure && processed && (old || error.reason === 'step-limit'))) throw error;
      }
    }
    if (finished) {
      flushGhostFixes(work, ghost.record);
      if (await refreshBoards()) work.ghostHasGap = true;
      if (old) saved.gpsCoverage = !next.at ? 'missing'
        : next.at < end - MAX_POLL_GAP || work.ghostHasGap ? 'partial' : 'complete';
      saved.gpsCoverage = ghostGpsCoverage({ ...updated, unarchived: false }, work, trips, saved.gpsCoverage, window);
      delete saved.replay;
    }
    const body = JSON.stringify(saved), size = bytes(body);
    if (!this.ghostWorkFits(state, slot, size)) {
      if (old) this.oldAllowance = 'storage-space';
      else this.skipUnwrittenGhost(state, pending, now, 'storage-limit', slot);
      return;
    }
    if ((!old && !this.freeScratchFor(state, now, size + state.carryBytes + (state.ghostRunBytes ?? 0)))
      || !this.reserve(state, now, 2 + Math.max(pending.rows ?? 0, Math.ceil(body.length / PART)), 0, 0, 0, 0, true, true)) return;
    this.storage.transactionSync(() => {
      updated.replay = finished ? undefined : next;
      updated.phasePercent = finished ? 0 : this.ghostPercent(next.at ?? (next.after ? Number(/\d{13}/.exec(next.after)?.[0]) : undefined), cursor.start, end);
      this.writeGhostWork(state, slot, updated, body, pending.rows ?? 0);
    });
  }

  /** Returns the work to publish when no trip needs the second feed. */
  private async replaySecondFeed(state: Control, pending: GhostPending, work: TroubleWork | GhostArchiveWork,
    now: number, deadline: number, slot: GhostSlot): Promise<GhostArchiveWork | undefined> {
    if (performance.now() >= deadline || nextUtc(now) - now <= STEP_MS) return;
    const trips = work.ghost!, window = dayWindow(pending.date);
    const saved: GhostArchiveWork = 'gpsCoverage' in work ? work : {
      ghost: trips, ghostAdjacent: work.ghostAdjacent, ghostNeighbors: work.ghostNeighbors,
      deferredBoardFixes: work.deferredBoardFixes,
      gpsCoverage: ghostGpsCoverage(pending, work, trips, strictCoverage(finishDay(work, pending.date, window).coverage), window),
    };
    if (!saved.second) {
      const evidence = work.deferredBoardFixes ? structuredClone(trips) : trips;
      joinRetainedGhostFixes(work.deferredBoardFixes, evidence, work.ghostAdjacent);
      const ranges = secondRanges(evidence);
      if (!ranges.length) return saved;
      saved.second = this.newSecondRange(ranges, 0);
    }

    const second = saved.second, range = second.ranges[second.index]!;
    const rawRange = { ...range, to: range.to + ARCHIVE_TURN_MS };
    if (this.heldBusDv?.(rawRange.from, rawRange.to)) {
      // Say why nothing moved, so the public day starts instead of waiting for the pack (CodeRabbit on #594).
      if (slot === 'ghostPending') this.reason = 'waiting';
      return;
    }
    // One raw list, one tidy page (including a possible sibling check), and one pinned schedule pair.
    if (!this.reserve(state, now, 2, 1, 1 + LISTS_PER_STEP, 2 * ORIGINALS_PER_STEP + READS, 0, true, true)) return;
    const mainFrom = range.from - LIVE_MAX_AGE_MS - CLOCK_SKEW_MS;
    const page = this.archive.page(mainFrom, range.to, deadline);
    const context = pending.ghostContext && pending.ghostFeedVersion
      ? await page.pinnedSchedule(pending.ghostFeedVersion, pending.ghostContext) : undefined;
    const ds = context?.ds ?? (!pending.ghostContext && pending.ghostFeedVersion === this.ghost!.ds.meta.feedVersion ? this.ghost!.ds : undefined);
    if (!ds) {
      this.finishWithoutSecondFeed(state, pending, now, slot);
      return;
    }
    const takeSecond = createSecondFeed(ds);
    const standIns = Object.fromEntries(Object.entries(trips).filter(([, trip]) => ['neither', 'boardNoGps'].includes(ghostBucket(trip)))
      .map(([id, trip]) => [id, { ...trip, gps: trip.secondGps }]));
    const record = ghostFixRecorder(standIns, [], false);
    let listing: Awaited<ReturnType<typeof page.list>> | undefined, mainIndex = 0, mainProgress = false, listed = false;
    let issue = pending.issue;
    const note = (reason: GhostIssue) => { second.partial = true; issue = reason; };

    // Stream the tidy page alongside the raw answers. A capped tidy page can commit its own
    // progress, leaving the raw cursor on the same bundle until all earlier reports are known.
    const syncMain = async (at: number) => {
      const remember = (item: NonNullable<SecondReplay['queued']>[number]) => {
        if (item.at > at) { (second.queued ??= []).push(item); return; }
        for (const kind of ['buses', 'trips'] as const) for (const [id, seen] of Object.entries(item.reports[kind])) {
          if (at - seen <= LIVE_MAX_AGE_MS) second.reports[kind][id] = Math.max(seen, second.reports[kind][id] ?? 0);
        }
      };
      const queued = second.queued ?? [];
      second.queued = [];
      pruneMainReports(second.reports, at);
      for (const item of queued) remember(item);
      if (second.main.partition <= utcDate(at)) {
        if (!listing) {
          if (listed) return false;
          listing = await page.list(second.main.partition, second.main.after);
          listed = true;
        }
        for (; mainIndex < listing.rows.length; mainIndex++) {
          const row = listing.rows[mainIndex]!;
          if (row.attempt > at) break;
          const tidy = await page.readBatchOnly(row);
          if (tidy) {
            const reports = mainReports();
            mainReportBatch(tidy.batch, reports);
            remember({ at: tidy.batch.receivedAt, reports });
          } else {
            note('bundle-invalid');
            second.mainUnknownUntil = row.attempt + LIVE_MAX_AGE_MS + MAX_POLL_GAP;
          }
          second.main.after = row.after;
          mainProgress = true;
        }
        if (mainIndex === listing.rows.length) {
          if (listing.exhausted) {
            second.main = { partition: nextOriginalPartition(second.main.partition) };
            mainProgress = true;
            listing = undefined;
            mainIndex = 0;
            // Only one tidy partition is charged per step.
            if (second.main.partition <= utcDate(at)) return false;
          } else {
            if (listing.after && listing.after !== second.main.after) { second.main.after = listing.after; mainProgress = true; }
            return false;
          }
        }
      }
      return true;
    };

    let refused = false;
    const raw = await this.originals.step(rawRange, second.raw, deadline, async (at, value) => {
      if (typeof value === 'string') { note(value); return true; }
      const entry = value.entries.find(entry => entry.method === 'getVehicleLocations' && entry.mode === 'BUS' && entry.status === 'ok');
      if (!entry) return true;
      const rows = typeof entry.text === 'string' ? vehicleLocationRows(new TextEncoder().encode(entry.text)) : undefined;
      if (!rows) { note('bundle-invalid'); return true; }
      if (entry.receivedAt < range.from || entry.receivedAt > range.to || entry.receivedAt <= (second.feed?.at ?? 0)) return true;
      if (!await syncMain(entry.receivedAt)) return false;
      if (at - (second.lastAt ?? range.from) > MAX_POLL_GAP * 2) note('bundle-gap');
      second.lastAt = at;
      second.feed = takeSecond(rows, entry.receivedAt, second.feed);
      if ((second.mainUnknownUntil ?? 0) >= entry.receivedAt) return true;
      for (const fix of secondPositions(second.feed)) {
        const trip = standIns[fix.tripInstanceId];
        if (!trip || fix.observedAt !== entry.receivedAt || fix.observedAt < trip.scheduledAt - GHOST_BEFORE_MS
          || fix.observedAt > trip.scheduledAt + GHOST_AFTER_MS || Object.hasOwn(second.reports.buses, ':' + fix.vehicleId)
          || Object.hasOwn(second.reports.trips, ':' + fix.tripInstanceId.slice(0, fix.tripInstanceId.lastIndexOf('@')))) continue;
        record({ ...fix }, entry.receivedAt);
        trips[fix.tripInstanceId]!.secondGps = trip.gps;
      }
      return true;
    }, () => !(refused = !this.reserve(state, now, 2, 0, 1, 0, 0, true, true)));
    if (!mainProgress && !raw.processed && raw.error) throw raw.error;
    if (!mainProgress && !raw.done && !raw.processed && raw.cursor.partition === second.raw.partition && raw.cursor.after === second.raw.after) {
      if (refused) return; // Out of today's allowance, which is not a failure of this feed: reserve() already set the wait.
      throw new ArchiveFailure('step-limit');
    }
    second.raw = raw.cursor;
    if (raw.done && range.to - (second.lastAt ?? range.from) > MAX_POLL_GAP * 2) note('bundle-gap');
    const updated: GhostPending = { ...pending, issue, secondPartial: second.partial || pending.secondPartial,
      phasePercent: Math.min(99, Math.floor((100 * (second.index + Number(raw.done))
        + (raw.done ? 0 : this.ghostPercent(second.lastAt, range.from, range.to))) / second.ranges.length)) };
    if (raw.done) {
      const next = second.index + 1;
      if (next < second.ranges.length) saved.second = this.newSecondRange(second.ranges, next);
      else { delete saved.second; updated.secondDone = true; updated.phasePercent = 100; }
    }
    const body = JSON.stringify(saved), size = bytes(body);
    if (!this.ghostWorkFits(state, slot, size)) {
      if (slot === 'ghostOld') this.oldAllowance = 'storage-space';
      else this.finishWithoutSecondFeed(state, pending, now, slot);
      return;
    }
    if ((slot === 'ghostPending' && !this.freeScratchFor(state, now, size + state.carryBytes + (state.ghostRunBytes ?? 0)))
      || !this.reserve(state, now, 2 + Math.max(pending.rows ?? state.workRows, Math.ceil(body.length / PART)), 0, 0, 0, 0, true, true)) return;
    this.storage.transactionSync(() => {
      if (slot === 'ghostPending' && pending.rows === undefined) {
        this.writeScratch('work', '', state.workRows);
        state.workRows = 0;
      }
      this.writeGhostWork(state, slot, updated, body, pending.rows ?? 0);
    });
  }

  private newSecondRange(ranges: SecondRange[], index: number): SecondReplay {
    const range = ranges[index]!;
    return { ranges, index, raw: originalsCursor(range),
      main: originalsCursor({ ...range, from: range.from - LIVE_MAX_AGE_MS - CLOCK_SKEW_MS }), reports: mainReports() };
  }

  private async archiveGhost(state: Control, job: GhostPending, work: TroubleWork | GhostArchiveWork | undefined, now: number, deadline: number, slot: GhostSlot) {
    const old = slot === 'ghostOld';
    const input = this.ghost!;
    if (performance.now() >= deadline || nextUtc(now) - now <= STEP_MS) return;
    const date = isoDate(job.date);
    // Recover an existing object with one read. Reserve storage and create/readback only for a new object.
    if (!this.reserve(state, now, 2, 1, 0, 1, 0, true, true)) return;
    const io = archiveIO(deadline);
    const writeRollup = async () => {
      const previous = await io(() => readGhostRollupVersion(input.bucket, date, 2));
      if (previous) return previous;
      if (performance.now() >= deadline) throw new ArchiveFailure('step-limit', 'deadline');
      if (!work?.ghost) throw new Error('ghost-rollup-scratch');
      const trips = work.ghost, window = dayWindow(job.date);
      const coverage = 'gpsCoverage' in work ? work.gpsCoverage
        : ghostGpsCoverage(job, work, trips, strictCoverage(finishDay(work, job.date, window).coverage), window);
      let boardRevision = input.board.revision;
      let boardChanged = true;
      try {
        boardChanged = !job.boardEvidence || job.boardEvidence !== await boardDigest(input.board.sightings(trips, now, work.ghostAdjacent));
      } catch { /* A failed evidence read cannot certify the joined classifications. */ }
      // Changed board rows: redo the board join on copies, so a row that now names another trip clears the old match.
      // Without the neighbor roster the join could pick the wrong trip, so the earlier match stays (coverage is partial).
      const rejoin = () => {
        // Board-linked GPS is copied, then kept only where the fresh join still gives that bus to the same trip alone.
        const copy = (all: GhostTrips, keepGps = false) => Object.fromEntries(Object.entries(all).map(([id, trip]) =>
          [id, { ...trip, boardGps: keepGps && trip.boardGps ? structuredClone(trip.boardGps) : undefined, onBoard: false, boardBuses: [] as string[] }]));
        const cleared = copy(trips, true);
        const keepEarlier = () => Object.fromEntries(Object.entries(cleared).map(([id, trip]) =>
          [id, { ...trip, boardGps: undefined, onBoard: trips[id]!.onBoard, boardBuses: trips[id]!.boardBuses }]));
        if (!work.ghostNeighbors) return { evidence: keepEarlier(), joinable: false };
        try {
          const neighbors = copy(work.ghostNeighbors);
          const roster = { ...neighbors, ...cleared };
          matchGhostBoards(roster, input.board.sightings(roster, now));
          const adjacent = Object.values(neighbors);
          reconcileGhostBoardGps(cleared, adjacent);
          return { evidence: cleared, adjacent, joinable: true };
        } catch { return { evidence: keepEarlier(), joinable: false }; }
      };
      const encodeRollup = (changed: boolean) => {
        const boardCoverage = !changed && job.boardCoverage === 'complete' ? input.board.coverage(trips, now, work.ghostAdjacent, job.rebuilt) : 'partial';
        const { evidence, adjacent, joinable } = changed ? rejoin() : {
          evidence: work.deferredBoardFixes ? structuredClone(trips) : trips, adjacent: work.ghostAdjacent, joinable: true };
        const unambiguous = joinable && joinRetainedGhostFixes(work.deferredBoardFixes, evidence, adjacent);
        const partial = ((changed || !unambiguous || job.secondPartial) && coverage === 'complete')
          || (coverage === 'missing' && (hasInWindowGhostFix(evidence) || Object.values(evidence).some(trip => trip.secondGps)));
        const gpsCoverage = partial ? 'partial' : coverage;
        const rollup = makeGhostRollup(date, evidence, gpsCoverage, boardCoverage, 2);
        if (!parseGhostRollup(rollup, date, 2)) return 'rollup-invalid' as const;
        const data = new TextEncoder().encode(JSON.stringify(rollup));
        return data.byteLength > GHOST_ROLLUP_MAX_BYTES ? 'storage-limit' as const : data;
      };
      let data = encodeRollup(boardChanged);
      if (typeof data === 'string') return data;
      let sha256 = await crypto.subtle.digest('SHA-256', data);
      // Board recovery can run during any digest. Rejoin and digest again until the revision holds still, before the immutable put.
      while (input.board.revision !== boardRevision) {
        if (performance.now() >= deadline) throw new ArchiveFailure('step-limit', 'deadline');
        boardRevision = input.board.revision;
        data = encodeRollup(true);
        if (typeof data === 'string') return data;
        sha256 = await crypto.subtle.digest('SHA-256', data);
      }
      if (performance.now() >= deadline) throw new ArchiveFailure('step-limit', 'deadline');
      // A retry of an uncreated object reserves only growth beyond the bytes already debited for this key.
      const attempted = job.archivePutAttempted, reserved = job.archiveReservedBytes ?? 0;
      job.archivePutAttempted = true;
      job.archiveReservedBytes = Math.max(reserved, data.byteLength);
      if (!this.reserve(state, now, 4, 0, 1, 1, Math.max(0, data.byteLength - reserved), true, true)) {
        job.archivePutAttempted = attempted;
        if (reserved) job.archiveReservedBytes = reserved; else delete job.archiveReservedBytes;
        return undefined;
      }
      const body = data.buffer;
      await io(() => input.bucket.put(rollupKey(date), body, { onlyIf: { etagDoesNotMatch: '*' }, sha256, storageClass: 'Standard',
        httpMetadata: { contentType: 'application/json', cacheControl: 'private, no-store' } }));
      if (performance.now() >= deadline) throw new ArchiveFailure('step-limit', 'deadline');
      return io(() => readGhostRollupVersion(input.bucket, date, 2));
    };
    const saved = await writeRollup();
    if (saved === 'storage-limit' || saved === 'rollup-invalid') {
      // An earlier put may still land even after a failed or timed-out response.
      if (job.archivePutAttempted && saved === 'rollup-invalid') throw new ArchiveFailure('archive-retry');
      if (job.archivePutAttempted) this.pause('storage-limit', now);
      else this.skipUnwrittenGhost(state, job, now, saved, slot);
      return;
    }
    if (saved === undefined) return;
    if (!saved) throw new ArchiveFailure('archive-retry');
    // The validated immutable object is authoritative, including after a lost put acknowledgement.
    const checkpoint = ghostRunsCheckpoint(this.storage) ?? { runs: {}, through: undefined };
    const current = ghostRunsCurrent(checkpoint);
    const dates = [...new Set([...(state.ghostV2Dates ?? []), saved.date])].sort();
    const oldest = isoDate(addDays(dates.at(-1)!.replaceAll('-', ''), -RETIRED_HOLIDAY_DAYS));
    const knownDates = dates.filter(date => date >= oldest);
    const inOrder = !current || saved.date >= checkpoint.through!;
    const rebuilding = state.ghostRunRebuild;
    const outOfOrder = !inOrder || (!current && knownDates.length > 1);
    const startRebuild = (outOfOrder && !rebuilding)
      || (!!rebuilding?.through && saved.date <= rebuilding.through && !state.ghostV2Dates?.includes(saved.date));
    let update = false;
    if (!outOfOrder) {
      if (!current) restartGhostRuns(checkpoint, saved.date);
      if (saved.date !== checkpoint.through || !current) {
        appendGhostRuns(checkpoint.runs, saved);
        settleGhostPending(checkpoint, saved.date);
        checkpoint.through = checkpoint.ruleThrough = saved.date;
        update = true;
      }
    }
    const runBody = update ? JSON.stringify(checkpoint) : '', runBytes = update ? bytes(runBody) : state.ghostRunBytes ?? 0;
    const pendingRows = old ? state.ghostOldRows ?? 0 : job.rows ?? state.workRows;
    const foreground = runBytes + state.carryBytes;
    if (foreground > TROUBLE_LIMITS.scratch || this.storage.sql.databaseSize + runBytes >= TROUBLE_LIMITS.database) {
      if (old) this.oldAllowance = 'storage-space';
      else this.pause('storage-limit', now);
      return;
    }
    // The old scratch is released in the same transaction. A newer save can take the space of a shadow rebuild.
    const discardRebuild = !!rebuilding && (startRebuild || foreground + rebuilding.bytes > TROUBLE_LIMITS.scratch);
    if (!old && !this.freeScratchFor(state, now, foreground)) return;
    const runRows = update ? Math.max(state.ghostRunRows ?? 0, Math.ceil(runBody.length / PART)) : 0;
    if (!this.reserve(state, now, 2 + runRows + pendingRows + (discardRebuild ? rebuilding.rows : 0), 0, 0, 0, 0, true, true)) return;
    const newer = !old && saved.date > (state.ghostNewestCounted ?? '');
    this.storage.transactionSync(() => {
      if (update) {
        state.ghostRunRows = this.writeScratch('ghost-runs', runBody, state.ghostRunRows ?? 0);
        state.ghostRunBytes = runBytes;
      }
      if (discardRebuild) this.writeScratch('ghost-runs-rebuild', '', rebuilding.rows);
      if (startRebuild || discardRebuild) state.ghostRunRebuild = { rows: 0, bytes: 0 };
      this.writeScratch(this.ghostScratch(slot, job), '', pendingRows);
      if (old) {
        delete state.ghostOldRows;
        delete state.ghostOldBytes;
        delete state.ghostOldEvicted;
      } else {
        if (job.rows === undefined) state.workRows = 0;
        if (newer) state.ghostNewestCounted = saved.date;
      }
      delete state[slot];
      state.ghostV2Dates = knownDates;
      if (job.fromV1) state.ghostV1On = utcDate(now);
      state.ghostRecountsDropped = state.ghostRecountsDropped?.filter(day => day.date !== saved.date);
      if (!outOfOrder) state.ghostSkippedDays = state.ghostSkippedDays?.filter(day => (typeof day === 'string' ? day : day.date) !== saved.date);
      else for (const day of state.ghostSkippedDays ?? []) if (typeof day !== 'string' && day.date === saved.date) day.filled = true;
      this.save(state);
    });
    // The newest day no longer needs its share, so an old day waiting for it may go on now.
    if (newer) this.oldWaitUntil = 0;
    this.reason = undefined;
  }

  private async rebuildGhostRuns(state: Control, now: number, deadline: number) {
    const rebuild = state.ghostRunRebuild!, dates = state.ghostV2Dates ?? [];
    const newest = dates.at(-1);
    if (!newest) return;
    const oldest = isoDate(addDays(newest.replaceAll('-', ''), -RETIRED_HOLIDAY_DAYS));
    const date = dates.find(date => date >= oldest && date > (rebuild.through ?? ''));
    if (!date || !this.reserve(state, now, 2, 1, 0, 1, 0, true, true)) return;
    // A file that is gone or is not a count never reads, so its day is left out and named; any other failure is retried.
    const day = await archiveIO(deadline)(() => readGhostRollupVersion(this.ghost!.bucket, date, 2).catch((error: Error) => {
      if (error.message === 'ghost-rollup-invalid' || error.message === 'ghost-rollup-size') return null;
      throw error;
    }));
    if (!day) { this.dropGhostRunDay(state, date, now); return; }
    const checkpoint = this.scratch<GhostRunsCheckpoint>('ghost-runs-rebuild') ?? { through: undefined, runs: {} };
    if (!checkpoint.through) restartGhostRuns(checkpoint, date);
    appendGhostRuns(checkpoint.runs, day);
    checkpoint.through = checkpoint.ruleThrough = date;
    const done = date === newest;
    const replaced = done ? this.scratch<GhostRunsCheckpoint>('ghost-runs') : undefined;
    if (replaced) {
      // Runs the old history judged or erased may still hide a miss, so they stay noted across the swap (Neon on #569).
      if (!ghostRunsCurrent(replaced)) restartGhostRuns(replaced, date);
      checkpoint.pending = { ...replaced.pending };
      settleGhostPending(checkpoint, date);
    }
    const body = JSON.stringify(checkpoint), size = bytes(body);
    const active = done ? 0 : state.ghostRunBytes ?? 0;
    if (size + active + state.carryBytes > TROUBLE_LIMITS.scratch
      || this.storage.sql.databaseSize + size >= TROUBLE_LIMITS.database) {
      this.oldAllowance = 'storage-space';
      return;
    }
    if (!this.freeScratchFor(state, now, size + active + state.carryBytes - rebuild.bytes)) return;
    const dest = done ? 'ghost-runs' : 'ghost-runs-rebuild', previous = done ? state.ghostRunRows ?? 0 : rebuild.rows;
    if (!this.reserve(state, now, 2 + Math.max(previous, Math.ceil(body.length / PART)) + (done ? rebuild.rows : 0), 0, 0, 0, 0, true, true)) return;
    this.storage.transactionSync(() => {
      const rows = this.writeScratch(dest, body, previous);
      if (done) {
        state.ghostRunRows = rows;
        state.ghostRunBytes = size;
        this.writeScratch('ghost-runs-rebuild', '', rebuild.rows);
        delete state.ghostRunRebuild;
        const covered = new Set(dates);
        state.ghostSkippedDays = state.ghostSkippedDays?.filter(day => !covered.has(typeof day === 'string' ? day : day.date));
      } else state.ghostRunRebuild = { rows, bytes: size, through: date };
      this.save(state);
    });
  }

  /** Leave an unreadable count out of the run history, or that one day holds up every later one (CodeRabbit on #569). */
  private dropGhostRunDay(state: Control, date: string, now: number) {
    const rebuild = state.ghostRunRebuild!, dates = state.ghostV2Dates!.filter(day => day !== date);
    // The newest day ends the rebuild. Without it, start over so the day before it does.
    const restart = !dates.some(day => day > date);
    if (!this.reserve(state, now, 2 + (restart ? rebuild.rows : 0), 0, 0, 0, 0, true, true)) return;
    this.storage.transactionSync(() => {
      state.ghostV2Dates = dates;
      noteGhostSkip(state, date, 'rollup-invalid', now);
      if (restart) {
        this.writeScratch('ghost-runs-rebuild', '', rebuild.rows);
        if (dates.length) state.ghostRunRebuild = { rows: 0, bytes: 0 };
        else delete state.ghostRunRebuild;
      }
      this.save(state);
    });
  }

  private finish(state: Control, job: Job, work: TroubleWork, now: number, ghostPending?: GhostPending) {
    const window = dayWindow(job.date);
    // Not every save had reached the archive, and nothing says how many are missing, so the day stays partial.
    if (job.backlog) Object.assign(work, { archiveGaps: Math.max(1, work.archiveGaps), holes: Math.max(1, work.holes ?? 0) });
    const report = finishDay(work, job.date, window);
    const body = JSON.stringify(report), size = bytes(body);
    const previousRow = this.storage.sql.exec('SELECT body FROM dale_trouble_summary WHERE method=?', METHOD_VERSION).toArray()[0];
    const previous = parseTroubleSummary(previousRow?.body);
    if (previousRow && !previous) throw new StepFailure('summary-invalid');
    const old = this.storage.sql.exec('SELECT body,bytes,repairs FROM dale_trouble_days WHERE method=? AND day=?', METHOD_VERSION, report.date).toArray()[0];
    const replaced = old && JSON.parse(String(old.body)) as DayReport;
    let carry = job.repairing ? '' : JSON.stringify(carriedStops(work.stops, window.end));
    let carryBytes = bytes(carry);
    // An older pending rollup may already have an immutable object awaiting checkpoint. Preserve it
    // and use the existing cold-start preroll for tomorrow if there is no room for a replacement carry.
    if (!job.repairing && state.ghostPending && carryBytes + this.ghostPendingBytes(state) + (state.ghostRunBytes ?? 0) > TROUBLE_LIMITS.scratch) {
      carry = ''; carryBytes = 0;
    }
    const growth = size - Number(old?.bytes ?? 0);
    if (size > DAY_ROW_LIMIT || carryBytes > TROUBLE_LIMITS.scratch || state.aggregateBytes + growth > TROUBLE_LIMITS.aggregates
      || this.storage.sql.databaseSize + size + carryBytes + SUMMARY_LIMIT >= TROUBLE_LIMITS.database) {
      this.pause('storage-limit', now); return;
    }
    // Keep the private roster and final GPS coverage for retry. The public reducer state is no longer needed.
    const pendingWork: GhostArchiveWork | undefined = ghostPending && {
      // The neighbor roster stays until the rollup is written, so a changed board can be joined again then.
      ghost: work.ghost, ghostAdjacent: work.ghostAdjacent, ghostNeighbors: work.ghostNeighbors, deferredBoardFixes: work.deferredBoardFixes,
      gpsCoverage: ghostGpsCoverage(ghostPending, work, work.ghost!, strictCoverage(report.coverage), window),
    };
    if (ghostPending?.replay && pendingWork) {
      const restart = ghostPending.replay.start === ghostPending.ghostStart;
      if (restart) for (const trip of Object.values(work.ghost ?? {})) { delete trip.gps; delete trip.boardGps; }
      if (restart) delete pendingWork.deferredBoardFixes;
      pendingWork.gpsCoverage = strictCoverage(report.coverage);
      pendingWork.replay = { ...newWork(), through: work.through, ghostFixes: restart ? {} : work.ghostFixes,
        ghostAssignments: restart ? undefined : work.ghostAssignments,
        ghostHasGap: !restart && work.ghostHasGap, ghostEarlyThrough: restart ? undefined : work.ghostEarlyThrough,
        ghostEarlyDone: !restart && work.ghostEarlyDone, ghostThrough: restart ? undefined : work.ghostThrough };
    }
    const pendingBody = pendingWork ? JSON.stringify(pendingWork) : '';
    const pendingBytes = bytes(pendingBody);
    const keepGhost = ghostPending && pendingBytes + carryBytes + (state.ghostRunBytes ?? 0) <= TROUBLE_LIMITS.scratch
      && this.storage.sql.databaseSize + size + carryBytes + SUMMARY_LIMIT + pendingBytes < TROUBLE_LIMITS.database;
    // Budget the journal/control reservation rows, the daily and summary rows, the final control row,
    // all scratch rows written or deleted, and up to three changes to the partial repair index.
    const carryRows = job.repairing ? 0 : Math.max(state.carryRows, Math.ceil(carry.length / PART));
    const pendingRows = keepGhost ? Math.ceil(pendingBody.length / PART) : 0;
    if (!this.freeScratchFor(state, now, carryBytes + (state.ghostRunBytes ?? 0) + (keepGhost ? pendingBytes : this.ghostPendingBytes(state)))
      || !this.reserve(state, now, 8 + state.workRows + carryRows + pendingRows, 1)) return;
    try {
      this.storage.transactionSync(() => {
        // Retry incomplete input in later jobs. At most one repair starts per Eastern date, behind new dates.
        const repairs = Number(old?.repairs ?? 0) + (job.repairing ? 1 : 0);
        const repairAt = repairs < DAY_REPAIR_LIMIT && (job.backlog || report.coverage.status !== 'complete') ? now + DAY_MS : null;
        this.storage.sql.exec('INSERT INTO dale_trouble_days(method,day,body,bytes,peak,worst,repair_at,repairs) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(method,day) DO UPDATE SET body=excluded.body,bytes=excluded.bytes,peak=excluded.peak,worst=excluded.worst,repair_at=excluded.repair_at,repairs=excluded.repairs',
          METHOD_VERSION, report.date, body, size, report.peak, report.worstDelayMs, repairAt, repairs);
        // A repair that changed this day can move a stop's first sighting across midnight, so the
        // following day is replayed too, even if it looked complete (Codex review on #380). The chain
        // stops at the first repair that changes nothing.
        if (job.repairing && old && String(old.body) !== body) {
          this.storage.sql.exec('UPDATE dale_trouble_days SET repair_at=COALESCE(repair_at,?) WHERE method=? AND day=? AND repairs<?',
            now + DAY_MS, METHOD_VERSION, isoDate(addDays(job.date, 1)), DAY_REPAIR_LIMIT);
        }
        let peak = max(previous?.running.peak ?? null, report.peak);
        let worstDelayMs = max(previous?.running.worstDelayMs ?? null, report.worstDelayMs);
        if (replaced && ((replaced.peak !== null && replaced.peak === previous?.running.peak && replaced.peak !== report.peak)
          || (replaced.worstDelayMs !== null && replaced.worstDelayMs === previous?.running.worstDelayMs && replaced.worstDelayMs !== report.worstDelayMs))) {
          const result = this.storage.sql.exec('SELECT MAX(peak) AS peak, MAX(worst) AS worst FROM dale_trouble_days WHERE method=?', METHOD_VERSION).toArray()[0]!;
          peak = result.peak as number | null;
          worstDelayMs = result.worst as number | null;
        }
        const output = updateSummary(previous, report, replaced, now, { peak, worstDelayMs });
        const summary = JSON.stringify(output);
        const summarySize = bytes(summary);
        const totalBytes = state.aggregateBytes + growth + summarySize - bytes(String(previousRow?.body ?? ''));
        if (summarySize > SUMMARY_LIMIT || totalBytes > TROUBLE_LIMITS.aggregates || !parseTroubleSummary(summary)) throw new Error('trouble-aggregate-limit');
        this.storage.sql.exec('INSERT INTO dale_trouble_summary(method,body) VALUES(?,?) ON CONFLICT(method) DO UPDATE SET body=excluded.body', METHOD_VERSION, summary);
        this.writeScratch('work', '', state.workRows);
        state.workRows = 0;
        if (keepGhost) {
          ghostPending.rows = this.writeScratch('ghost-pending', pendingBody, 0);
          state.ghostPending = ghostPending;
        }
        if (state.ghostPending?.date === job.date && state.ghostPending.probePreroll !== undefined)
          state.ghostPending.probeCoverage = report.coverage.status;
        if (job.repairing) state.lastRepairOn = localYmd(now, EASTERN);
        else {
          // Keep missed private days visible for the owner's 14-day window without queuing more replay work.
          const skipped = !keepGhost && (job.ghostSkip ?? (ghostPending ? 'storage-limit' : undefined));
          if (skipped) noteGhostSkip(state, report.date, skipped, now);
          state.carryRows = this.writeScratch('carry', carry, state.carryRows);
          state.carryBytes = carryBytes;
          state.carryDate = carry ? job.date : undefined;
          state.carryLimitedDate = state.carryDate;
          state.nextDate = addDays(job.date, 1);
        }
        state.aggregateBytes = totalBytes;
        state.lastSuccessAt = now;
        state.reason = 'ready';
        state.latest = output.latestDay.coverage;
        delete state.job;
        this.save(state);
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'trouble-aggregate-limit') throw error;
      this.pause('storage-limit', now);
    }
  }

  private ghostProgress(job: GhostPending | undefined, evicted?: boolean) {
    if (!job) return null;
    const phase = job.probePreroll !== undefined || job.rebuild ? 'boards'
      : job.replay || evicted ? 'replay' : 'second-feed';
    return { phase, percent: evicted ? 0 : Math.min(100, count(job.phasePercent)), lastArchiveError: (['manifest-missing', 'bundle-missing', 'bundle-invalid', 'checksum-mismatch', 'bundle-gap', 'board-unreadable', 'board-gap',
        'too-many', 'archive-retry', 'archive-timeout', 'context-limit'] satisfies GhostIssue[]).some(reason => reason === job.issue) ? job.issue : null,
      ...(this.healthControl?.state?.ghostOld === job ? { allowance: this.oldAllowance ??
        (['ghost-steps', 'database-writes', 'class-a', 'class-b', 'storage-space'] satisfies GhostAllowance[])
          .find(reason => reason === job.waitingOn) ?? null } : {}),
      replayRestarted: !!(evicted || job.replayRestarted) };
  }

  health(now: number) {
    try {
      const { state } = this.healthControl ??= { state: this.initialized || this.schemaExists() ? this.read() : undefined };
      const fallback = state?.reason ?? 'waiting';
      const reason = this.reason ?? (REASONS.includes(fallback) ? fallback : 'storage-unavailable');
      const sameDay = state?.day === utcDate(now);
      const coverage = state?.latest;
      const pending = state?.job?.date, lastSuccessAt = count(state?.lastSuccessAt) || null;
      return { ...emptyHealth(reason), pendingDate: typeof pending === 'string' && validServiceDate(pending) ? isoDate(pending) : null,
        lastAttemptAt: count(state?.lastAttemptAt) || null, lastSuccessAt,
        retryAt: Math.max(this.retryAt, count(state?.job?.retryAt), state?.ghostPending ? this.ghostRetryAt : 0) || null,
        stale: !lastSuccessAt || now - lastSuccessAt > DAY_MS
          || (state?.nextDate ?? '') <= addDays(localYmd(now - DAILY_START, EASTERN), -1),
        coverage: coverage && ['complete', 'partial', 'missing'].includes(coverage.status) ? {
          status: coverage.status, polls: count(coverage.polls), usablePolls: count(coverage.usablePolls),
          gaps: count(coverage.gaps), exclusions: count(coverage.exclusions), archiveGaps: count(coverage.archiveGaps),
          predictionOmissions: count(coverage.predictionOmissions), continuity: coverage.continuity === 'seeded' ? 'seeded' : 'uncertain',
        } : null,
        budget: { steps: sameDay ? count(state?.steps) : 0, sqlWritesReserved: sameDay ? count(state?.writes) : 0,
          classAReserved: sameDay ? count(state?.a) : 0, classBReserved: sameDay ? count(state?.b) : 0, limits: budgetLimits },
        // A finished day leaves its room again, so its peak is kept for the real-data check to warn before a day no longer fits.
        scratch: { peakBytes: Math.max(count(state?.scratchPeak?.bytes), count(state?.scratchPeak?.before)), byteLimit: TROUBLE_LIMITS.scratch },
        // Days whose ghost-bus count was given up, so the real-data check can tell Jeff when it was for lack of space or time.
        ghostDaysSkipped: (state?.ghostSkippedDays ?? []).flatMap(day => typeof day === 'string' || day.filled ? []
          : [{ date: day.date, reason: day.reason, ...(day.retriedAt ? { retriedAt: day.retriedAt } : {}), ...(day.againAt ? { againAt: day.againAt } : {}), ...(day.at ? { at: day.at } : {}) }]),
        // Days that keep their first count because the better recount was given up.
        ghostRecountsDropped: (state?.ghostRecountsDropped ?? []).map(({ date, reason, at, againAt }) => ({ date, reason, at, ...(againAt ? { againAt } : {}) })),
        ghostPendingDate: state?.ghostPending && validServiceDate(state.ghostPending.date) ? isoDate(state.ghostPending.date) : null,
        ghostOldDate: state?.ghostOld && validServiceDate(state.ghostOld.date) ? isoDate(state.ghostOld.date) : null,
        ghostOldSince: count(state?.ghostOld?.startedAt) || null,
        ghostProgress: this.ghostProgress(state?.ghostPending),
        ghostOldProgress: this.ghostProgress(state?.ghostOld, state?.ghostOldEvicted),
        ghostRunHistoryRebuilding: !!state?.ghostRunRebuild,
        replay: replayHealth(sameDay ? state?.replay : undefined) };
    } catch (error) {
      return { ...emptyHealth(this.reason ?? (error instanceof StepFailure ? error.reason : 'storage-unavailable')),
        ...(this.retryAt ? { retryAt: this.retryAt } : {}) };
    }
  }
}
