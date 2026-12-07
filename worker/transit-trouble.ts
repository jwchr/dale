import { CLOCK_SKEW_MS } from './normalize';
import type { Dataset } from '../src/domain/types';
import { GHOST_AFTER_MS, GHOST_BEFORE_MS, appendGhostRuns, ghostFixRecorder, ghostSchedule, makeGhostRollup, matchGhostBoards,
  type GhostRollup, type GhostRuns, type GhostRunsCheckpoint, type GhostTrips } from './ghost-rollup';
import type { GhostBoardStore } from './ghost-board-store';
import { GHOST_ROLLUP_MAX_BYTES, readGhostRollup, rollupKey } from './owner-routes';
import { LIVE_MAX_AGE_MS, validServiceDate } from '../src/domain/liveBus';
import { addDays, localYmd } from '../src/domain/time';
import { type ArchiveReader } from './arrival-backfill';
import { A_LIMIT, B_LIMIT, CORRIDOR_RESERVE, type HistoryArchive, type HistoryBucket } from './history-archive';
import { HISTORY_HOT_MS, type HistoryJournal, type HistoryStorage } from './history-journal';
import { ArchiveFailure, BATCHES_PER_STEP, LISTS_PER_STEP, STEP_MS, TroubleArchive } from './transit-trouble-archive';
import { DAY_MS, EASTERN, MAX_POLL_GAP, dayWindow, finishDay, flushGhostFixes, foldPoll, integer, isoDate, newWork, utcDate,
  type DayReport, type TroubleWork } from './transit-trouble-reducer';
import { DAY_ROW_LIMIT, METHOD_VERSION, parseTroubleSummary, SUMMARY_LIMIT, updateSummary } from './transit-trouble-summary';

export const TROUBLE_LIMITS = { steps: 128, writes: 2048, a: 256, b: 10_000, database: 450_000_000,
  aggregates: 32_000_000, scratch: 16_000_000, wallMs: STEP_MS, cpuMs: 100 } as const;
const MINUTE = 60_000, PREROLL = 5 * MINUTE, COLD_PREROLL = 45 * MINUTE, DAILY_START = 15 * MINUTE, KEEP_WRITES = 2500;
// Private archive retries may spend at most eight of the 128 daily steps.
const GHOST_ARCHIVE_STEPS = 8;
// 250,001 UTF-16 code units encode to at most 750,003 bytes.
const PART = 250_000;
const READS = 2 * BATCHES_PER_STEP + 2;
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const nextUtcDay = (utc: string) => utcDate(Date.parse(utc + 'T00:00:00Z') + DAY_MS);
const max = (a: number | null, b: number | null) => a === null ? b : b === null ? a : Math.max(a, b);
const REASONS = ['waiting', 'paused', 'archive-pending', 'archive-retry', 'context-limit', 'step-limit', 'sql-budget',
  'r2-budget', 'storage-limit', 'storage-unavailable', 'rollup-archive-retry', 'ready'] as const;
type Reason = typeof REASONS[number];
interface Job {
  date: string; repairing: boolean; partition: string; after?: string; finished?: boolean;
  backlog: boolean; failures: number; retryAt?: number;
  /** How far before midnight replay starts; longer when there is no carry from the day before. */
  preroll?: number;
  ghostEnd?: number;
  ghostStart?: number;
  ghostArchived?: boolean;
  /** Board index health for this day's trips, fixed when the board join is read. */
  boardCoverage?: 'complete' | 'partial';
  ghostBacklog?: boolean;
}
type GhostPending = Pick<Job, 'date' | 'boardCoverage' | 'ghostEnd' | 'backlog' | 'ghostBacklog'> & { unarchived: boolean; rows?: number };
type GhostArchiveWork = Pick<TroubleWork, 'ghost' | 'ghostAdjacent'> & { gpsCoverage: GhostRollup['gpsCoverage'] };
/**
 * A replay without the previous day's carry (a repair or a cold start) reads further back, so a bus already
 * stopped at a stop before midnight is seen there and its next report after midnight is not a new arrival
 * (CodeRabbit on #380). Its coverage still says continuity is uncertain.
 */
export const replayPreroll = (cold: boolean) => cold ? COLD_PREROLL : PREROLL;
interface Control {
  day: string; steps: number; ghostSteps?: number; writes: number; a: number; b: number;
  aggregateBytes: number; ghostRunRows?: number; ghostRunBytes?: number; workRows: number; carryRows: number; carryBytes: number; carryDate?: string;
  nextDate: string; lastRepairOn?: string; job?: Job; ghostPending?: GhostPending; ghostSkippedDays?: string[];
  reason: Reason; lastAttemptAt?: number; lastSuccessAt?: number; latest?: DayReport['coverage'];
}
const newControl = (day: string, nextDate: string): Control =>
  ({ day, steps: 0, writes: 0, a: 0, b: 0, aggregateBytes: 0, workRows: 0, carryRows: 0, carryBytes: 0, nextDate, reason: 'waiting' });
/** Earliest ghost-window poll a trip needs: 10 minutes before its scheduled time, less clock skew. */
const ghostEarlyStart = (trips: GhostTrips, dayStart: number) =>
  Object.values(trips).reduce((start, trip) => Math.min(start, trip.scheduledAt - GHOST_BEFORE_MS - CLOCK_SKEW_MS), dayStart);
function ghostGpsCoverage(job: GhostPending, work: TroubleWork, coverage: GhostRollup['gpsCoverage'], window: ReturnType<typeof dayWindow>) {
  const trips = work.ghost ?? {};
  const extendedGap = work.ghostHasGap || (ghostEarlyStart(trips, window.start) < window.start && !work.ghostEarlyDone)
    || (job.ghostEnd !== undefined && job.ghostEnd > window.end + LIVE_MAX_AGE_MS
      && (work.ghostThrough ?? 0) < job.ghostEnd - MAX_POLL_GAP);
  if (coverage === 'missing' && (work.ghostThrough || Object.values(trips).some(trip => trip.gps))) return 'partial';
  if (coverage === 'complete' && (job.unarchived || job.backlog || job.ghostBacklog || extendedGap)) return 'partial';
  return coverage;
}
const nextUtc = (now: number) => Date.parse(nextUtcDay(utcDate(now)) + 'T00:00:00Z');
const emptyHealth = (reason: Reason) => ({ operation: 'transit-trouble', methodVersion: METHOD_VERSION, reason });
const count = (v: unknown) => integer(v) && v >= 0 ? v : 0;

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
  return rows.length ? JSON.parse(rows.map(row => String(row.body)).join('')) as T : undefined;
}

function ghostRunsCheckpoint(storage: HistoryStorage): GhostRunsCheckpoint | undefined {
  const saved = readScratch<GhostRuns | GhostRunsCheckpoint>(storage, 'ghost-runs');
  if (!saved) return;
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
  return row ? JSON.parse(String(row.body)) as Control : undefined;
}

export function readGhostSkippedDays(storage: HistoryStorage) {
  if (!storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dale_trouble_control'").toArray().length) return;
  return readControl(storage)?.ghostSkippedDays;
}

interface GhostJobInputs {
  ds: Dataset; board: GhostBoardStore; bucket: HistoryBucket; archive: HistoryArchive;
}

export class TransitTrouble {
  private archive: TroubleArchive;
  private pending = false;
  private retryAt = 0;
  private ghostRetryAt = 0;
  private ghostRetryReason?: Reason;
  private reason?: Reason;
  private initialized = false;

  constructor(private readonly storage: HistoryStorage, private readonly journal: HistoryJournal, reader: ArchiveReader, private readonly ghost?: GhostJobInputs) {
    this.archive = new TroubleArchive(reader);
  }

  async step(now: number, timeLeft: number) {
    if (this.pending || now < this.retryAt || timeLeft < 250) return;
    this.pending = true;
    try { await this.run(now, Math.min(STEP_MS, timeLeft)); }
    catch {
      this.reason = 'storage-unavailable';
      this.retryAt = now + MINUTE;
    } finally { this.pending = false; }
  }

  private read(): Control | undefined {
    return readControl(this.storage);
  }

  private save(state: Control) {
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
        this.storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_trouble_days (method INTEGER, day TEXT, body TEXT NOT NULL, bytes INTEGER NOT NULL, peak INTEGER, worst INTEGER, repair_at INTEGER, PRIMARY KEY(method,day)) WITHOUT ROWID');
        this.storage.sql.exec('CREATE INDEX IF NOT EXISTS dale_trouble_repairs ON dale_trouble_days(method,repair_at,day) WHERE repair_at IS NOT NULL');
        this.storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_trouble_summary (method INTEGER PRIMARY KEY, body TEXT NOT NULL)');
        this.save({ ...newControl(utc, firstDate), writes: schemaWrites });
      });
    }
    this.initialized = true;
    return true;
  }

  // Debit capacity in a durable transaction before touching R2 or writing a page. A lost reservation
  // stays spent. Class A/B are conservative credits, including the list, both batch reads and a schedule pair.
  private reserve(state: Control, now: number, writes: number, steps = 0, a = 0, b = 0, archiveBytes = 0, ghostStep = false) {
    const utc = utcDate(now);
    if (state.day !== utc) Object.assign(state, { day: utc, steps: 0, ghostSteps: 0, writes: 0, a: 0, b: 0 });
    if (ghostStep && (state.ghostSteps ?? 0) >= GHOST_ARCHIVE_STEPS) return this.pause('step-limit', now, nextUtc(now));
    if (this.storage.sql.databaseSize >= TROUBLE_LIMITS.database) return this.pause('storage-limit', now);
    if (state.writes + writes > TROUBLE_LIMITS.writes || state.steps + steps > TROUBLE_LIMITS.steps)
      return this.pause('sql-budget', now, nextUtc(now));
    if (state.a + a > TROUBLE_LIMITS.a || state.b + b > TROUBLE_LIMITS.b) return this.pause('r2-budget', now, nextUtc(now));
    if (a || b) {
      const row = this.storage.sql.exec('SELECT COALESCE(SUM(class_a),0) AS a,COALESCE(SUM(class_b),0) AS b FROM dale_archive_days WHERE day>=?',
        utcDate(now - 33 * DAY_MS)).toArray()[0]!;
      // Optional replay leaves the entire corridor reserve available for preserving originals.
      if (Number(row.a) + a > A_LIMIT - CORRIDOR_RESERVE.a || Number(row.b) + b > B_LIMIT - CORRIDOR_RESERVE.b)
        return this.pause('r2-budget', now, nextUtc(now));
    }
    if (!this.journal.reserveSpareWrites(writes, now, KEEP_WRITES)) return this.pause('sql-budget', now);
    return this.storage.transactionSync(() => {
      if (archiveBytes && !this.ghost?.archive.reserveDerivedBytes(archiveBytes)) return this.pause('r2-budget', now, nextUtc(now));
      if (a || b) this.storage.sql.exec('INSERT INTO dale_archive_days(day,class_a,class_b) VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET class_a=class_a+excluded.class_a,class_b=class_b+excluded.class_b',
        utc, a, b);
      state.writes += writes; state.a += a; state.b += b; state.steps += steps;
      if (ghostStep) state.ghostSteps = (state.ghostSteps ?? 0) + 1;
      this.save(state);
      return true;
    });
  }

  private pause(reason: Reason, now: number, retryAt = now + MINUTE): false {
    this.reason = reason; this.retryAt = retryAt;
    return false;
  }

  private scratch<T>(kind: 'carry' | 'work' | 'ghost-pending'): T | undefined { return readScratch<T>(this.storage, kind); }

  private writeScratch(kind: 'carry' | 'work' | 'ghost-pending' | 'ghost-runs', value: string, previous: number) {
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
    let job = state.job;
    let ghostTrips: GhostTrips | undefined;
    let adjacentWindows: TroubleWork['ghostAdjacent'];
    if (!job) {
      if (this.ghost && state.ghostPending && state.nextDate > due) {
        if (now >= this.ghostRetryAt) {
          await this.retryGhost(state, now, deadline);
          return;
        }
        // Let a transient retry finish before taking a repair slot. Storage and budget limits
        // can last much longer, so repairs may proceed while the pending rollup stays on disk.
        if (this.ghostRetryReason === 'rollup-archive-retry') return;
      }
      const repair = state.nextDate > due && state.lastRepairOn !== today
        ? this.storage.sql.exec('SELECT day FROM dale_trouble_days WHERE method=? AND repair_at<=? ORDER BY repair_at,day LIMIT 1',
          METHOD_VERSION, now).toArray()[0]?.day : undefined;
      const date = state.nextDate <= due ? state.nextDate : typeof repair === 'string' ? repair.replaceAll('-', '') : undefined;
      if (!date) { this.retryAt = now + MINUTE; return; }
      const repairing = typeof repair === 'string', preroll = replayPreroll(repairing || state.carryDate !== addDays(date, -1));
      const window = dayWindow(date);
      const start = window.start - preroll;
      job = { date, repairing, partition: utcDate(start), backlog: false, failures: 0, preroll };
      if (this.ghost && !repairing && !state.ghostPending) {
        const trips = ghostSchedule(this.ghost.ds, date);
        // If the installed schedule does not cover the date, leave the owner rollup missing.
        if (Object.keys(trips).length || Object.values(this.ghost.ds.calendars).some(calendar =>
          date >= calendar.start && date <= calendar.end)) {
          ghostTrips = trips;
          job.ghostStart = start;
          job.ghostEnd = window.end + LIVE_MAX_AGE_MS;
          const currentTrips = Object.values(trips);
          for (const trip of currentTrips) {
            job.ghostStart = Math.min(job.ghostStart, trip.scheduledAt - GHOST_BEFORE_MS - CLOCK_SKEW_MS);
            job.ghostEnd = Math.max(job.ghostEnd, Math.max(trip.endsAt, trip.scheduledAt + GHOST_AFTER_MS) + LIVE_MAX_AGE_MS);
          }
          // Overnight runs can share a board bus with yesterday's or tomorrow's service. Only
          // neighboring departures whose GPS windows overlap can challenge this day's join.
          const span = GHOST_BEFORE_MS + GHOST_AFTER_MS;
          const ds = this.ghost.ds;
          const neighbors = (offset: number) => Object.fromEntries(Object.entries(ghostSchedule(ds, addDays(date, offset)))
            .filter(([, trip]) => currentTrips.some(current => Math.abs(current.scheduledAt - trip.scheduledAt) <= span)));
          const earlier = neighbors(-1), later = neighbors(1), adjacentTrips = { ...earlier, ...later };
          const readyAt = Object.values(adjacentTrips).reduce((end, trip) =>
            Math.max(end, trip.scheduledAt + GHOST_AFTER_MS + LIVE_MAX_AGE_MS), job.ghostEnd);
          if (now <= readyAt) { this.retryAt = readyAt + 1; return; }
          job.partition = utcDate(job.ghostStart);
          try {
            const sightings = this.ghost.board.sightings({ ...trips, ...adjacentTrips }, now);
            matchGhostBoards(trips, sightings);
            matchGhostBoards(earlier, sightings);
            matchGhostBoards(later, sightings);
            adjacentWindows = Object.values(adjacentTrips).map(({ scheduledAt, boardBuses }) => ({ scheduledAt, boardBuses }));
            job.boardCoverage = this.ghost.board.coverage(trips, now, adjacentWindows);
          } catch { job.boardCoverage = 'partial'; }
        }
      }
      state.job = job;
      if (ghostTrips) {
        // Save the roster and board join before reading batches. A Worker restart or schedule rollover
        // during replay sees the exact same trip windows and board numbers.
        const seeded = state.carryDate === addDays(job.date, -1);
        const work = newWork(seeded ? this.scratch<TroubleWork['stops']>('carry') : undefined, seeded);
        work.ghost = ghostTrips;
        work.ghostAdjacent = adjacentWindows;
        work.ghostFixes = {};
        const body = JSON.stringify(work), size = bytes(body);
        if (size + state.carryBytes + (state.ghostRunBytes ?? 0) + this.ghostPendingBytes(state) > TROUBLE_LIMITS.scratch
          || this.storage.sql.databaseSize + size >= TROUBLE_LIMITS.database) { this.pause('storage-limit', now); return; }
        // The reservation may save the control row, so leave the new cursor out until scratch commits.
        delete state.job;
        if (!this.reserve(state, now, 3 + Math.max(state.workRows, Math.ceil(body.length / PART)), 1)) return;
        this.storage.transactionSync(() => {
          state.workRows = this.writeScratch('work', body, state.workRows);
          state.job = job;
          this.save(state);
        });
        return;
      }
    }
    if ((job.retryAt ?? 0) > now) { this.retryAt = job.retryAt!; return; }
    this.reason = undefined;
    const window = dayWindow(job.date), troubleStart = window.start - (job.preroll ?? PREROLL);
    const start = job.ghostStart ?? troubleStart, end = job.ghostEnd ?? window.end + LIVE_MAX_AGE_MS;
    const hasUnarchived = (start: number, end: number) => !!this.storage.sql.exec(
      'SELECT 1 FROM dale_history_batches WHERE attempt>=? AND attempt<=? AND archive_receipt IS NULL LIMIT 1', start, end).toArray().length;
    const unarchived = hasUnarchived(start, end);
    const troubleEnd = window.end + LIVE_MAX_AGE_MS;
    const troubleUnarchived = unarchived && (start === troubleStart && end === troubleEnd || hasUnarchived(troubleStart, troubleEnd));
    if (unarchived && now < end + HISTORY_HOT_MS - LIVE_MAX_AGE_MS) {
      if (state.reason !== 'archive-pending' || state.lastAttemptAt === undefined) {
        state.reason = 'archive-pending'; state.lastAttemptAt = now;
        if (!this.reserve(state, now, 2, 1)) return;
      }
      this.pause('archive-pending', now, Math.min(now + MINUTE, end + HISTORY_HOT_MS - LIVE_MAX_AGE_MS));
      return;
    }

    const priorDate = addDays(job.date, -1);
    const seeded = !job.repairing && state.carryDate === priorDate;
    // Older checkpoints left pending private work in the public scratch slot.
    const legacyPending = state.ghostPending?.rows === undefined ? state.ghostPending : undefined;
    const work = (!legacyPending ? this.scratch<TroubleWork>('work') : undefined)
      ?? newWork(seeded ? this.scratch<TroubleWork['stops']>('carry') : undefined, seeded);
    if (job.finished) {
      const finished = { ...job, backlog: job.backlog || troubleUnarchived };
      const ghostPending = this.ghost && work.ghost && !job.ghostArchived ? { ...finished, unarchived } : undefined;
      this.finish(state, finished, work, now, ghostPending);
      if (ghostPending && state.ghostPending === ghostPending) await this.retryGhost(state, now, deadline);
      return;
    }
    // Don't initiate operations with credits belonging to a UTC day about to end.
    if (nextUtc(now) - now <= STEP_MS) { this.retryAt = nextUtc(now); return; }
    if (performance.now() >= deadline) return;
    const next: Job = { ...job, backlog: job.backlog || troubleUnarchived };
    if (work.ghost && unarchived) next.ghostBacklog = true;
    state.lastAttemptAt = now;
    state.reason = 'waiting';
    if (!this.reserve(state, now, 3, 1, LISTS_PER_STEP, READS)) return;
    const page = this.archive.page(start, end, deadline);
    const ghost = work.ghost && { record: ghostFixRecorder(work.ghost, work.ghostAdjacent), troubleStart, earlyStart: ghostEarlyStart(work.ghost, window.start) };
    let processed = 0;
    try {
      const listing = await page.list(next.partition, next.after);
      if (ghost && !work.ghostFixes && Object.values(work.ghost!).some(trip => trip.gps)) work.ghostHasGap = true;
      for (const row of listing.rows) {
        if (performance.now() >= deadline) throw new ArchiveFailure('step-limit');
        const value = await page.read(row);
        foldPoll(work, window, row.attempt, value?.batch, value?.context, ghost);
        next.after = row.after;
        processed++;
      }
      if (listing.exhausted) {
        if (next.partition === utcDate(end)) {
          if (ghost) flushGhostFixes(work, ghost.record);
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
      if (error.reason === 'step-limit' && processed > 0) {
        next.failures = 0;
        delete next.retryAt;
      } else {
        // An incomplete page is replayed after backoff. Its private mutations stay in this invocation.
        job.failures++;
        job.retryAt = now + Math.min(60 * MINUTE, MINUTE * 2 ** Math.min(job.failures - 1, 6));
        state.reason = error.reason;
        if (this.reserve(state, now, 2)) this.pause(error.reason, now, job.retryAt);
        return;
      }
    }

    const body = JSON.stringify(work);
    const size = bytes(body);
    if (size + state.carryBytes + (state.ghostRunBytes ?? 0) + this.ghostPendingBytes(state) > TROUBLE_LIMITS.scratch || this.storage.sql.databaseSize + size >= TROUBLE_LIMITS.database) {
      this.pause('storage-limit', now); return;
    }
    // Keep the old job/cursor in the reservation row until the private scratch and new cursor commit together.
    const writeRows = legacyPending ? state.workRows + Math.ceil(body.length / PART) : Math.max(state.workRows, Math.ceil(body.length / PART));
    if (!this.reserve(state, now, 3 + writeRows)) return;
    this.storage.transactionSync(() => {
      if (legacyPending) this.separateGhostWork(state, legacyPending);
      state.workRows = this.writeScratch('work', body, state.workRows);
      state.job = next;
      this.save(state);
    });
  }

  private async retryGhost(state: Control, now: number, deadline: number) {
    const publicRetryAt = this.retryAt;
    this.reason = undefined;
    try {
      const work = this.scratch<TroubleWork | GhostArchiveWork>(state.ghostPending!.rows === undefined ? 'work' : 'ghost-pending');
      await this.archiveGhost(state, state.ghostPending!, work, now, deadline);
    } catch { this.pause('rollup-archive-retry', now); }
    finally {
      this.ghostRetryReason = this.reason;
      this.ghostRetryAt = Math.max(now + MINUTE, this.retryAt);
      this.retryAt = publicRetryAt;
    }
  }

  private async archiveGhost(state: Control, job: GhostPending, work: TroubleWork | GhostArchiveWork | undefined, now: number, deadline: number) {
    const input = this.ghost!;
    if (performance.now() >= deadline || nextUtc(now) - now <= STEP_MS) return;
    const date = isoDate(job.date);
    // Check the deadline before reserving, so a step that cannot start never debits the counters.
    const until = deadline - performance.now();
    if (until <= 0) return;
    // Recover an existing object with one read. Reserve storage and create/readback only for a new object.
    if (!this.reserve(state, now, 2, 1, 0, 1, 0, true)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const save = async () => {
        const previous = await readGhostRollup(input.bucket, date);
        if (previous) return previous;
        if (performance.now() >= deadline) throw new Error('ghost-rollup-deadline');
        if (!work?.ghost) throw new Error('ghost-rollup-scratch');
        const trips = work.ghost, window = dayWindow(job.date);
        const coverage = 'gpsCoverage' in work ? work.gpsCoverage
          : ghostGpsCoverage(job, work, finishDay(work, job.date, window).coverage.status, window);
        const boardCoverage = job.boardCoverage === 'complete' ? input.board.coverage(trips, now, work.ghostAdjacent) : 'partial';
        const rollup = makeGhostRollup(date, trips, coverage, boardCoverage);
        const data = new TextEncoder().encode(JSON.stringify(rollup));
        if (performance.now() >= deadline) throw new Error('ghost-rollup-deadline');
        if (data.byteLength > GHOST_ROLLUP_MAX_BYTES) { this.pause('storage-limit', now); return; }
        const sha256 = await crypto.subtle.digest('SHA-256', data);
        if (performance.now() >= deadline) throw new Error('ghost-rollup-deadline');
        if (!this.reserve(state, now, 3, 0, 1, 1, data.byteLength)) return undefined;
        await input.bucket.put(rollupKey(date), data.buffer, { onlyIf: { etagDoesNotMatch: '*' }, sha256, storageClass: 'Standard',
          httpMetadata: { contentType: 'application/json', cacheControl: 'private, no-store' } });
        if (performance.now() >= deadline) throw new Error('ghost-rollup-deadline');
        return readGhostRollup(input.bucket, date);
      };
      const saved = await Promise.race([save(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('ghost-rollup-deadline')), until);
      })]);
      if (saved === undefined) return;
      if (!saved) throw new Error('ghost-rollup-readback');
      // The validated immutable object is authoritative, including after a lost put acknowledgement.
      const checkpoint = ghostRunsCheckpoint(this.storage) ?? { runs: {}, through: undefined };
      if (!checkpoint.through || saved.date > checkpoint.through) {
        const names = new Map(Object.values(work?.ghost ?? {}).flatMap(trip => [
          [trip.key[2], trip.stopNames[0]], [trip.key[3], trip.stopNames[1]],
        ] as const));
        appendGhostRuns(checkpoint.runs, saved, names);
        checkpoint.through = saved.date;
      }
      const runBody = JSON.stringify(checkpoint), runBytes = bytes(runBody);
      const pendingRows = job.rows ?? state.workRows;
      // The pending rows are deleted in the same transaction, so only the new runs record and the carry remain.
      if (runBytes + state.carryBytes > TROUBLE_LIMITS.scratch
        || this.storage.sql.databaseSize + runBytes >= TROUBLE_LIMITS.database) { this.pause('storage-limit', now); return; }
      const runRows = Math.max(state.ghostRunRows ?? 0, Math.ceil(runBody.length / PART));
      if (!this.reserve(state, now, 2 + runRows + pendingRows)) return;
      this.storage.transactionSync(() => {
        state.ghostRunRows = this.writeScratch('ghost-runs', runBody, state.ghostRunRows ?? 0);
        state.ghostRunBytes = runBytes;
        this.writeScratch(job.rows === undefined ? 'work' : 'ghost-pending', '', pendingRows);
        if (job.rows === undefined) state.workRows = 0;
        delete state.ghostPending;
        this.save(state);
      });
      this.reason = undefined;
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }

  private finish(state: Control, job: Job, work: TroubleWork, now: number, ghostPending?: GhostPending) {
    const window = dayWindow(job.date);
    if (job.backlog) work.archiveGaps = Math.max(1, work.archiveGaps);
    const report = finishDay(work, job.date, window);
    const body = JSON.stringify(report), size = bytes(body);
    const previousRow = this.storage.sql.exec('SELECT body FROM dale_trouble_summary WHERE method=?', METHOD_VERSION).toArray()[0];
    const previous = parseTroubleSummary(previousRow?.body);
    if (previousRow && !previous) throw new Error('trouble-summary-invalid');
    const old = this.storage.sql.exec('SELECT body,bytes FROM dale_trouble_days WHERE method=? AND day=?', METHOD_VERSION, report.date).toArray()[0];
    const replaced = old && JSON.parse(String(old.body)) as DayReport;
    const carry = job.repairing ? '' : JSON.stringify(Object.fromEntries(Object.entries(work.stops)
      .filter(([, stop]) => stop.at >= window.end - 2 * DAY_MS)));
    const carryBytes = bytes(carry);
    const growth = size - Number(old?.bytes ?? 0);
    if (size > DAY_ROW_LIMIT || carryBytes > TROUBLE_LIMITS.scratch || state.aggregateBytes + growth > TROUBLE_LIMITS.aggregates
      || this.storage.sql.databaseSize + size + carryBytes + SUMMARY_LIMIT >= TROUBLE_LIMITS.database) {
      this.pause('storage-limit', now); return;
    }
    // Keep the private roster and final GPS coverage for retry. The public reducer state is no longer needed.
    const pendingWork: GhostArchiveWork | undefined = ghostPending && {
      ghost: work.ghost, ghostAdjacent: work.ghostAdjacent, gpsCoverage: ghostGpsCoverage(ghostPending, work, report.coverage.status, window),
    };
    const pendingBody = pendingWork ? JSON.stringify(pendingWork) : '';
    const pendingBytes = bytes(pendingBody);
    const keepGhost = ghostPending && pendingBytes + carryBytes + (state.ghostRunBytes ?? 0) <= TROUBLE_LIMITS.scratch
      && this.storage.sql.databaseSize + size + carryBytes + SUMMARY_LIMIT + pendingBytes < TROUBLE_LIMITS.database;
    // Budget the journal/control reservation rows, the daily and summary rows, the final control row,
    // all scratch rows written or deleted, and up to three changes to the partial repair index.
    const carryRows = job.repairing ? 0 : Math.max(state.carryRows, Math.ceil(carry.length / PART));
    const pendingRows = keepGhost ? Math.ceil(pendingBody.length / PART) : 0;
    if (!this.reserve(state, now, 8 + state.workRows + carryRows + pendingRows, 1)) return;
    try {
      this.storage.transactionSync(() => {
        // Retry incomplete input in later jobs. At most one repair starts per Eastern date, behind new dates.
        const repairAt = job.backlog || report.coverage.status !== 'complete' ? now + DAY_MS : null;
        this.storage.sql.exec('INSERT INTO dale_trouble_days(method,day,body,bytes,peak,worst,repair_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(method,day) DO UPDATE SET body=excluded.body,bytes=excluded.bytes,peak=excluded.peak,worst=excluded.worst,repair_at=excluded.repair_at',
          METHOD_VERSION, report.date, body, size, report.peak, report.worstDelayMs, repairAt);
        // A repair that changed this day can move a stop's first sighting across midnight, so the
        // following day is replayed too, even if it looked complete (Codex review on #380). The chain
        // stops at the first repair that changes nothing.
        if (job.repairing && old && String(old.body) !== body) {
          this.storage.sql.exec('UPDATE dale_trouble_days SET repair_at=COALESCE(repair_at,?) WHERE method=? AND day=?',
            now + DAY_MS, METHOD_VERSION, isoDate(addDays(job.date, 1)));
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
        if (job.repairing) state.lastRepairOn = localYmd(now, EASTERN);
        else {
          // Keep missed private days visible for the owner's 14-day window without queuing more replay work.
          if (this.ghost && !ghostPending && state.ghostPending)
            state.ghostSkippedDays = [...(state.ghostSkippedDays ?? []).slice(-13), report.date];
          state.carryRows = this.writeScratch('carry', carry, state.carryRows);
          state.carryBytes = carryBytes;
          state.carryDate = job.date;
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

  health(now: number) {
    try {
      const state = this.initialized || this.schemaExists() ? this.read() : undefined;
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
          classAReserved: sameDay ? count(state?.a) : 0, classBReserved: sameDay ? count(state?.b) : 0 } };
    } catch { return emptyHealth('storage-unavailable'); }
  }
}
