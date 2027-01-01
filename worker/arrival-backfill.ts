import { sha256BytesHex as sha } from './archive-digest';
import { archiveUsage, debitArchiveUsage } from './archive-ledger';
import { gunzipCapped } from './bounded-body';
// One-time replay of the private R2 archive (#91, collected since November 8, 2026) through the same arrival
// derivation as the live fold. Written, not run: it does nothing unless an operator sets the plain-text Worker
// setting ARRIVAL_BACKFILL to "dry-run:<deadline ms>", "apply:<deadline ms>" or "check:<deadline ms>" (at most 48 hours
// ahead), with an optional first day (":YYYY-MM-DD") to carry on where an earlier one stopped. Apply also notes each
// day's schedule. Check changes no history: it looks up every replayed arrival, then compares both histories. See
// docs/ARRIVAL_CONFIDENCE.md. Steps run inside the history alarms, one after a poll and more in
// the time a halfway wake has left: one list call and at most 200 object reads,
// with R2 operations reserved in the archive's own ledger and SQLite writes from the spare daily margin only.
// Replays are idempotent: every cell counts a service date once. Health shows counts only, never keys or samples.
import { deriveArrivals, deriveTerminalArrivals, type ArrivalEvent, type Continuity, type GpsContinuity, type TerminalContinuity } from '../src/domain/arrivalConfidence';
import { noOldNew, noReplayCheck, type OldNew, type ReplayCheck } from '../src/domain/arrivalDaysCompare';
import { parseDataset } from '../src/domain/dataset';
import { GPS_CONTINUITY_MS } from '../src/domain/gpsArrivals';
import { BACKFILL_FIRST_DAY, parseBackfillLease, type BackfillLease } from '../src/domain/backfillLease';
import type { VehicleObservation } from '../src/domain/lock';
import { addDays, localYmd } from '../src/domain/time';
import type { Dataset } from '../src/domain/types';
import type { HourPlace } from './arrival-days';
import { ArrivalConfidence, arrivalSamples, FIRST_CONTEXT_MS, type SpareWrites } from './arrival-confidence';
import { A_LIMIT, B_LIMIT } from './history-archive';
import { MAX_BATCH_BYTES, type HistoryStorage } from './history-journal';

export interface ArchiveReader {
  list(options: { prefix: string; limit: number; startAfter?: string }): Promise<{ objects: { key: string; size: number }[]; truncated: boolean }>;
  get(key: string): Promise<{ size: number; arrayBuffer(): Promise<ArrayBuffer> } | null>;
}
/** One read after another, a live step got through about 50 batches in its 5 seconds (Dec 2026); four at a time, up to about 200. */
export const BACKFILL_STEP_OBJECTS = 200, BACKFILL_STEP_MS = 5_000, MAX_LEASE_MS = 48 * 3600_000;
/** The fill stops reading the archive here: three quarters of the Class B cap of the guard window. */
export const BACKFILL_B_LIMIT = B_LIMIT * 3 / 4;
const READ_AHEAD = 4;
/** Spare SQLite write units the backfill always leaves for live folds, archive catch-up and a schedule rollover. */
export const BACKFILL_KEEP_WRITES = 2500, STEP_BOOKKEEPING_WRITES = 3;
/** Different schedules remembered for one date. One more counts as a schedule that cannot be read. */
const MAX_DAY_CONTEXTS = 8, NO_SCHEDULE = '';
const BATCH_KEY = /^v1\/(\d{4}-\d{2}-\d{2})\/batches\/(\d{13})-([a-f0-9]{64})\.json\.gz$/;
// Same limit the journal writes with (Codex, #354), so every batch it stores stays readable here.
const MAX_BATCH_RAW = MAX_BATCH_BYTES, MAX_CONTEXT_RAW = 16_000_000, DAY = 86400_000;
type Mode = BackfillLease['mode'];
interface Counters {
  steps: number; listCalls: number; objectsRead: number; batchesReplayed: number; checksumFailures: number; unreadable: number;
  contextsRead: number; contextUnavailable: number; samples: number; arrivalsDerived: number; newArrivals: number; alreadyCounted: number;
  /** Arrivals new to the history kept by day, and the days whose schedule was noted there or could not be found. */
  dayArrivals: number; datesNoted: number; datesWithoutSchedule: number;
  retryableFailures: number; retries: number; skipped: Record<string, number>;
}
interface CheckState {
  replay: ReplayCheck;
  /** Where the live fold stood at the start. An arrival after that may not be saved yet, so it would look missing. */
  stopAt: number;
  /** Entries the replay found as they are saved, by service date, and the newest batch it read. */
  matched: Record<string, number>; checkedTo?: number;
  /** The entries found lately, by the step that found them: a second bus with the same one can come a step later. */
  recent?: { to: number; entries: string[] }[];
  /** Second part, after the replay: both histories side by side, and how many arrivals the days hold by service date. */
  compared?: { histories: OldNew; arrivals: Record<string, number>; after?: HourPlace };
}
interface BackfillState extends Counters {
  v: 1; lease: string; mode: Mode; deadline: number; state: 'running' | 'done' | 'expired'; day: string;
  startAfter?: string;
  /** With a first day: batches before this moment only show where each bus already was, and count nothing. */
  countFrom?: number;
  /** By Eastern date, the schedules its batches were recorded under, in order. NO_SCHEDULE is one that cannot be read. */
  dayContexts?: Record<string, string[]>;
  /** An Eastern date whose batches are all read, and its schedules still to be noted. */
  noting?: { date: string; contexts: string[]; incomplete: boolean; covered: boolean };
  check?: CheckState;
  continuity: Continuity; gps?: GpsContinuity; terminal?: TerminalContinuity; startedAt: number; lastStepAt?: number; finishedAt?: number; retryAt?: number;
}
const ymd = (day: string) => day.replaceAll('-', '');
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
const startOf = (day: string) => Date.parse(day + 'T00:00:00Z');
const nextDay = (day: string) => utcDay(startOf(day) + DAY), previousDay = (day: string) => utcDay(startOf(day) - DAY);
/** Retryable R2 trouble (a timeout or an R2 error): the cursor stays before the object, and the step backs off. */
class Transient extends Error {}
/** This step's time ran out (not an R2 error), told apart by type rather than by message or clock (Neon Nov26 h). */
class StepTimeout extends Transient { constructor() { super('backfill-timeout'); } }

export class ArrivalBackfill {
  private pending?: Promise<void>;
  private nextStepAt = 0;
  private contexts = new Map<string, Dataset | null>();
  private stepEnd = 0;
  private deferred?: { key: string; body: { contextKey: string; feedVersion: string } };
  private stepError = false;
  constructor(private readonly storage: HistoryStorage, private readonly confidence: ArrivalConfidence, private readonly bucket: ArchiveReader,
    private readonly ds: Dataset, private readonly contextKey: string, private readonly setting: string | undefined, private readonly timer: () => number = Date.now,
    private readonly stopped?: (reason: 'write-budget' | 'r2-budget', at: number) => void) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_archive_days (day TEXT PRIMARY KEY, class_a INTEGER NOT NULL, class_b INTEGER NOT NULL) WITHOUT ROWID');
  }
  private read(): BackfillState | undefined {
    const value = this.confidence.readExtra() as BackfillState | undefined;
    if (value !== undefined && (value.v !== 1 || typeof value.lease !== 'string')) throw new Error('backfill-state-invalid');
    return value;
  }
  /** Shared R2 ledger: the same 34-day buckets as the archive. The backfill reads until three quarters of the Class B cap are used, so
   *  a quarter is always left to live saving: over two weeks of its reads at the Jan 1, 2027 rate. Half was the share before: live
   *  saving alone reached it that day (4,500,211 of 9,000,000), and the fill of Port Authority arrivals stood still at Dec 9. */
  private reserveOperations(a: number, b: number, now: number): boolean {
    return this.storage.transactionSync(() => {
      const row = archiveUsage(this.storage.sql, now);
      // Class A here is one list per step and is checked against the full cap: raw saving alone passes half
      // of it within about a month, which would stop the backfill for good (Neon DEEP Nov 26, B1-4).
      if (row.a + a > A_LIMIT || row.b + b > BACKFILL_B_LIMIT) return false;
      debitArchiveUsage(this.storage.sql, now, a, b);
      return true;
    });
  }
  /** True when another step can follow at once: the lease still runs and this step met no trouble and no limit. */
  async step(now: number, reserve: SpareWrites): Promise<boolean> {
    if (this.pending || now < this.nextStepAt) return false;
    this.pending = this.run(now, reserve).then(() => { this.stepError = false; }).catch(() => { this.stepError = true; this.nextStepAt = now + 3600_000; }).finally(() => { this.pending = undefined; });
    await this.pending;
    if (this.stepError || now < this.nextStepAt || !parseBackfillLease(this.setting)) return false;
    const state = this.read();
    return state?.lease === this.setting && state?.state === 'running';
  }
  private save(state: BackfillState) { this.storage.transactionSync(() => this.confidence.writeExtra(state)); }
  /** Any R2 wait, bounded by what is left of this step's single deadline. A timeout or an R2 error is retryable. */
  private async io<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const left = this.stepEnd - this.timer();
    try {
      if (left <= 0) throw new StepTimeout();
      return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new StepTimeout()), left); })]);
    } catch (error) { throw error instanceof StepTimeout ? error : new Transient(error instanceof Error ? error.message : 'r2'); }
    finally { if (timer) clearTimeout(timer); }
  }
  /** Running out of step time is retryable; a corrupt stream or an oversized object is not. */
  private gunzip(compressed: ArrayBuffer, limit: number) {
    return gunzipCapped(compressed, limit, async read => {
      const left = this.stepEnd - this.timer();
      if (left <= 0) throw new StepTimeout();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([read(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new StepTimeout()), left); })]);
      } finally { clearTimeout(timer); }
    });
  }
  /** Retryable R2 trouble: back off 1 minute, doubling to 1 hour. The lease deadline bounds the retries. */
  private backOff(state: BackfillState, now: number) {
    state.retryableFailures++; state.retries++;
    state.retryAt = now + Math.min(3600_000, 60_000 * 2 ** Math.min(state.retries - 1, 6));
    this.nextStepAt = state.retryAt;
  }
  private async run(now: number, reserve: SpareWrites) {
    const lease = parseBackfillLease(this.setting);
    if (!lease) return;
    let state = this.read();
    if (!state || state.lease !== this.setting) {
      // A lease starts once, only before its deadline; the same lease can never restart after it finishes or expires.
      if (lease.deadline <= now || lease.deadline - now > MAX_LEASE_MS) return;
      state = { v: 1, lease: this.setting!, mode: lease.mode, deadline: lease.deadline, state: 'running', day: BACKFILL_FIRST_DAY, continuity: {}, startedAt: now,
        steps: 0, listCalls: 0, objectsRead: 0, batchesReplayed: 0, checksumFailures: 0, unreadable: 0, contextsRead: 0, contextUnavailable: 0,
        samples: 0, arrivalsDerived: 0, newArrivals: 0, alreadyCounted: 0, dayArrivals: 0, datesNoted: 0, datesWithoutSchedule: 0, retryableFailures: 0, retries: 0, skipped: {},
        ...(lease.mode === 'check' ? { check: { replay: noReplayCheck(), stopAt: this.confidence.foldedTo() ?? 0, matched: {} } } : {}) };
      if (lease.firstDay !== undefined && lease.firstDay > BACKFILL_FIRST_DAY) {
        // Start 15 minutes early, so a bus already at a stop when the first day begins is not a new arrival.
        const from = startOf(lease.firstDay), key = from - FIRST_CONTEXT_MS;
        state.countFrom = from; state.day = utcDay(key); state.startAfter = `v1/${state.day}/batches/${key}`;
      }
    }
    if (state.state !== 'running') return;
    if (state.retryAt !== undefined && now < state.retryAt && now < state.deadline) { this.nextStepAt = state.retryAt; return; }
    // Three units, one per row this step pays for: the journal's own reservation row, the R2 ledger row and the
    // backfill state row (in apply mode that row is written inside the aggregate transaction). Live folds and a
    // rollover keep their margin.
    if (!reserve(STEP_BOOKKEEPING_WRITES, now, BACKFILL_KEEP_WRITES)) {
      this.stopped?.('write-budget', now); this.nextStepAt = now + 3600_000; return;
    }
    if (now >= state.deadline) { state.state = 'expired'; state.finishedAt = now; this.save(state); return; }
    if (state.check?.compared) return this.compare(state, now);
    if (state.day > utcDay(now)) {
      if (state.check) this.startCompare(state); else { state.state = 'done'; state.finishedAt = now; }
      this.save(state); return;
    }
    if (state.noting) return this.note(state, now, reserve);
    // One list, up to 200 batch reads and one schedule read.
    if (!this.reserveOperations(1, BACKFILL_STEP_OBJECTS + 1, now)) {
      this.stopped?.('r2-budget', now); this.nextStepAt = now + 3600_000; this.save(state); return;
    }
    // One deadline for the whole step: listing, batch reads and the schedule load all share it.
    this.stepEnd = this.timer() + BACKFILL_STEP_MS;
    const next: BackfillState = structuredClone(state);
    next.steps++; next.listCalls++; next.lastStepAt = now;
    const prefix = `v1/${state.day}/batches/`;
    let listing: Awaited<ReturnType<ArchiveReader['list']>>;
    try { listing = await this.io(this.bucket.list({ prefix, limit: 2 * BACKFILL_STEP_OBJECTS + 2, ...(state.startAfter ? { startAfter: state.startAfter } : {}) })); }
    catch { this.backOff(next, now); this.save(next); return; }
    const listed = listing.objects.map((o) => o.key).filter((k) => typeof k === 'string' && k.startsWith(prefix));
    const batches = listed.filter((k) => BATCH_KEY.exec(k)?.[1] === state.day).slice(0, BACKFILL_STEP_OBJECTS);
    const stopAt = next.check?.stopAt ?? Infinity, keys = batches.filter((k) => Number(BATCH_KEY.exec(k)![2]) <= stopAt);
    if (!keys.length) {
      if (batches.length) { this.startCompare(next); next.retries = 0; delete next.retryAt; this.save(next); return; }
      if (listing.truncated && listed.length) next.startAfter = listed[listed.length - 1];
      else {
        // An Eastern date ends hours into the next archive day, so the date before `day` now has all its batches. It gets
        // every schedule that was in force on it, as the live collector does. Today and yesterday are that collector's own
        // work: two writers with different schedules would each start an unfinished date over (Neon, #581).
        const date = ymd(previousDay(state.day)), contexts = next.dayContexts?.[date] ?? [], readable = contexts.filter(c => c !== NO_SCHEDULE);
        const wanted = next.mode === 'apply' && date >= ymd(state.countFrom === undefined ? BACKFILL_FIRST_DAY : utcDay(state.countFrom)) && date < addDays(this.easternDate(now), -1);
        // With none readable, the date still has to lose a "complete" mark it got earlier.
        if (wanted && contexts.length) next.noting = { date, contexts: readable.length ? readable : [NO_SCHEDULE], incomplete: readable.length < contexts.length, covered: false };
        else { if (wanted) next.datesWithoutSchedule++; this.endDay(next, now); }
      }
      next.retries = 0; delete next.retryAt;
      this.save(next); return;
    }
    const events: ArrivalEvent[] = [];
    let processed = 0, failed = false;
    const reading = new Map<string, ReturnType<ArrivalBackfill['readBatch']>>();
    for (const [i, key] of keys.entries()) {
      if (this.timer() >= this.stepEnd) break;
      for (const ahead of keys.slice(i, i + READ_AHEAD)) {
        if (reading.has(ahead) || this.deferred?.key === ahead) continue;
        const value = this.readBatch(ahead);
        // A step can stop before it takes a batch it began to read; that read's failure is then nobody's.
        value.catch(() => {});
        reading.set(ahead, value);
      }
      try {
        let body;
        if (this.deferred?.key === key) body = this.deferred.body;
        else {
          // Counts batches used. The ledger has paid for every read, taken or not.
          next.objectsRead++;
          const value = await reading.get(key)!;
          reading.delete(key);
          if (typeof value === 'string') next[value]++; else body = value;
        }
        if (body) {
          // A schedule not yet in memory loads only as the first object of a step, so it has the step's time.
          if (processed > 0 && body.contextKey !== this.contextKey && !this.contexts.has(body.contextKey)) {
            this.deferred = { key, body };
            break;
          }
          const ds = await this.context(body.contextKey, next);
          const seen = (next.dayContexts ??= {})[this.easternDate(Number(BATCH_KEY.exec(key)![2]))] ??= [];
          const schedule = ds && (seen.includes(body.contextKey) || seen.length < MAX_DAY_CONTEXTS) ? body.contextKey : NO_SCHEDULE;
          if (!seen.includes(schedule)) seen.push(schedule);
          if (!ds) next.contextUnavailable++;
          else {
            try {
              const samples = arrivalSamples(body), derived = deriveArrivals(ds, samples, next.continuity, next.gps ?? {}), atTerminal = deriveTerminalArrivals(ds, samples, next.terminal);
              next.batchesReplayed++; next.samples += samples.length;
              next.continuity = derived.continuity; next.gps = derived.gps; next.terminal = atTerminal.continuity; if (Number(BATCH_KEY.exec(key)![2]) >= (next.countFrom ?? 0)) events.push(...derived.events, ...atTerminal.events);
              for (const [reason, n] of [...Object.entries(derived.skipped), ...Object.entries(atTerminal.skipped)]) next.skipped[reason] = (next.skipped[reason] ?? 0) + n;
            } catch { next.unreadable++; }
          }
        }
      } catch (error) {
        if (!(error instanceof Transient)) throw error;
        // The cursor stays before this object. Running out of step time after real progress is a normal end
        // (the next step reads it again with no back-off); an R2 error, or no progress at all, backs off.
        failed = !(processed > 0 && error instanceof StepTimeout); break;
      }
      if (this.deferred?.key === key) this.deferred = undefined;
      next.startAfter = key; processed++;
      if (next.check) next.check.checkedTo = Number(BATCH_KEY.exec(key)![2]);
    }
    // Reads begun but not taken end (by this step's deadline at the latest) before another step can begin its own four.
    await Promise.allSettled(reading.values());
    next.arrivalsDerived += events.length;
    if (failed) this.backOff(next, now);
    else { next.retries = 0; delete next.retryAt; }
    if (next.check) {
      const check = next.check, to = check.checkedTo ?? 0;
      const recent = check.recent ?? [], entries = this.confidence.checkReplay(events, check.replay, check.matched, new Set(recent.flatMap(r => r.entries)));
      // Dropped only after use: this step can read more than GPS_CONTINUITY_MS of batches, and its first ones still need them.
      check.recent = (entries.length ? [...recent, { to, entries }] : recent).filter(r => to - r.to <= GPS_CONTINUITY_MS);
      this.save(next);
      return;
    }
    if (next.mode === 'dry-run') {
      const { fresh, counted, dayArrivals } = this.confidence.countNew(events);
      next.newArrivals += fresh; next.alreadyCounted += counted; next.dayArrivals += dayArrivals;
      this.save(next);
      return;
    }
    // Rows, aggregate meta and this cursor commit in one transaction, so a crash can only repeat a step, and a
    // repeated step adds nothing because each cell already counted those service dates.
    const applied = this.confidence.apply(events, now, reserve, { keep: BACKFILL_KEEP_WRITES, commit: (counters) => {
      next.newArrivals += counters.arrivals; next.alreadyCounted += counters.duplicates; next.dayArrivals += counters.dayArrivals; this.confidence.writeExtra(next);
    } });
    if (!applied) { this.deferred = undefined; this.nextStepAt = now + 3600_000; this.save(state); }
  }
  private easternDate(at: number) { return localYmd(at, this.ds.meta.timezone); }
  private endDay(next: BackfillState, now: number) {
    // Batches of this archive day's evening belong to the Eastern date that ends in the next one.
    next.dayContexts = Object.fromEntries(Object.entries(next.dayContexts ?? {}).filter(([date]) => date >= ymd(next.day)));
    next.day = nextDay(next.day); delete next.startAfter; delete next.noting;
    if (next.day <= utcDay(now)) return;
    if (next.check) this.startCompare(next);
    else { next.state = 'done'; next.finishedAt = now; }
  }
  private startCompare(next: BackfillState) { next.check!.compared = { histories: noOldNew(), arrivals: {} }; delete next.check!.recent; }
  /** A few hours of both histories side by side. Reads only; the one row written is this state. */
  private compare(state: BackfillState, now: number) {
    const next: BackfillState = structuredClone(state), compared = next.check!.compared!;
    next.steps++; next.lastStepAt = now;
    compared.after = this.confidence.compareHistories(compared.after, compared.histories, compared.arrivals);
    if (!compared.after) { next.state = 'done'; next.finishedAt = now; }
    this.save(next);
  }
  /** What the check found: counts and service dates only. */
  private checkResult({ replay, matched, checkedTo, compared }: CheckState, countFrom: number | undefined, finished: boolean) {
    // Dates the replay read from start to end. A date's last buses run until about 4 AM and count up to 3 hours late, so a date is finished at 9 AM.
    const from = countFrom === undefined ? '' : ymd(utcDay(countFrom)), to = checkedTo === undefined ? '' : addDays(localYmd(checkedTo - 9 * 3600_000, this.ds.meta.timezone), -1);
    const totalsDiffer: Record<string, { saved: number; replayed: number }> = {};
    if (compared && finished) for (const date of [...new Set([...Object.keys(matched), ...Object.keys(compared.arrivals)])].sort()) {
      const saved = compared.arrivals[date] ?? 0, replayed = matched[date] ?? 0;
      if (date >= from && date <= to && saved !== replayed) totalsDiffer[date] = { saved, replayed };
    }
    return { ...replay, checkedTo: checkedTo ?? null, ...(compared ? { histories: compared.histories } : {}), ...(finished ? { completeFrom: from || ymd(BACKFILL_FIRST_DAY), completeTo: to, totalsDiffer } : {}) };
  }
  /** One part of a finished date's scheduled stop times, from each schedule in force on it, one after the other. */
  private async note(state: BackfillState, now: number, reserve: SpareWrites) {
    const next: BackfillState = structuredClone(state), noting = next.noting!, contextKey = noting.contexts[0]!;
    next.steps++; next.lastStepAt = now; next.retries = 0; delete next.retryAt;
    const unreadable = contextKey === NO_SCHEDULE;
    let ds: Dataset | null | undefined = unreadable ? null : contextKey === this.contextKey ? this.ds : this.contexts.get(contextKey);
    if (ds === undefined) {
      if (!this.reserveOperations(0, 1, now)) { this.stopped?.('r2-budget', now); this.nextStepAt = now + 3600_000; return; }
      this.stepEnd = this.timer() + BACKFILL_STEP_MS;
      try { ds = await this.context(contextKey, next); }
      catch (error) { if (!(error instanceof Transient)) throw error; }
    }
    // It was read when its batches were, so a failure now is R2 trouble: try again, never finish the date without it.
    if (!ds && !unreadable) { this.contexts.delete(contextKey); next.retries = state.retries; this.backOff(next, now); this.save(next); return; }
    const finished = (covered: boolean) => {
      noting.contexts.shift(); noting.covered ||= covered;
      if (noting.contexts.length) return;
      next[noting.covered ? 'datesNoted' : 'datesWithoutSchedule']++; this.endDay(next, now);
    };
    const result = this.confidence.noteDate(ds ?? null, contextKey, noting.date, now, reserve, { keep: BACKFILL_KEEP_WRITES, recheck: true, incomplete: noting.incomplete,
      commit: done => { if (done) finished(!unreadable); this.confidence.writeExtra(next); } });
    if (result === 'refused') { this.nextStepAt = now + 3600_000; return; }
    if (result === 'done' || result === 'not-covered') { finished(result === 'done'); this.save(next); }
  }
  /** One archived batch, or the count it belongs in when it is missing, corrupt or altered. R2 trouble throws Transient. */
  private async readBatch(key: string): Promise<{ contextKey: string; feedVersion: string } | 'unreadable' | 'checksumFailures'> {
    const object = await this.io(this.bucket.get(key));
    if (!object || object.size > 4 * MAX_BATCH_RAW) return 'unreadable';
    let raw: Uint8Array<ArrayBuffer>;
    try { raw = await this.gunzip(await this.io(object.arrayBuffer()), MAX_BATCH_RAW); }
    catch (error) { if (error instanceof Transient) throw error; return 'unreadable'; }
    // The archive key carries the raw SHA-256: an altered or truncated object is refused, never replayed.
    if (await sha(raw) !== BATCH_KEY.exec(key)![3]) return 'checksumFailures';
    let body: { contextKey?: unknown; feedVersion?: unknown };
    try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return 'unreadable'; }
    if (!body || typeof body.contextKey !== 'string' || typeof body.feedVersion !== 'string') return 'unreadable';
    return body as { contextKey: string; feedVersion: string };
  }
  /**
   * The schedule a batch was recorded under, from its immutable archived copy, checksum-verified. A missing or
   * invalid schedule is null (cached and counted). R2 timeouts and errors throw Transient and are never cached.
   */
  private async context(contextKey: string, state: BackfillState): Promise<Dataset | null> {
    if (contextKey === this.contextKey) return this.ds;
    if (this.contexts.has(contextKey)) return this.contexts.get(contextKey)!;
    // One old schedule in memory at a time, let go before the next is read: each takes about 25 of the object's 128 MB,
    // beside the current one and the counting job's own.
    for (const [key, kept] of this.contexts) if (kept) this.contexts.delete(key);
    const split = contextKey.lastIndexOf(':'), version = contextKey.slice(0, split), hash = contextKey.slice(split + 1);
    let ds: Dataset | null = null;
    if (split > 0 && /^[a-f0-9]{64}$/.test(hash)) {
      const versionHash = (await sha(new TextEncoder().encode(version))).slice(0, 24);
      state.contextsRead++;
      const object = await this.io(this.bucket.get(`v1/schedules/${versionHash}/${hash}.json.gz`));
      if (object && object.size <= MAX_CONTEXT_RAW) {
        let raw: Uint8Array<ArrayBuffer> | undefined;
        try { raw = await this.gunzip(await this.io(object.arrayBuffer()), MAX_CONTEXT_RAW); }
        catch (error) { if (error instanceof Transient) throw error; }
        if (raw && await sha(raw) === hash) {
          try { const parsed = parseDataset(JSON.parse(new TextDecoder().decode(raw))); if (parsed.meta.feedVersion === version) ds = parsed; }
          catch { ds = null; }
        }
      }
    }
    this.contexts.set(contextKey, ds);
    return ds;
  }
  /** Health: mode, progress day and counts only. No object keys, cursor, trips or samples. */
  status() {
    const state = this.read();
    const diagnostic = this.stepError ? { error: 'step-failed', retryAt: this.nextStepAt } : {};
    if (!state) return { configured: parseBackfillLease(this.setting) !== undefined, state: 'not-started', ...diagnostic };
    const { continuity: _c, gps: _g, terminal: _t, startAfter: _s, lease: _l, dayContexts: _d, noting: _n, countFrom, check, ...counts } = state;
    return { configured: parseBackfillLease(this.setting) !== undefined, ...counts, ...(check ? { check: this.checkResult(check, countFrom, state.state === 'done') } : {}), ...diagnostic };
  }
}
