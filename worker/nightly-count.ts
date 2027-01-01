import { addDays, validServiceDate } from '../src/domain/time';
import { digestHex, sha256, sha256BytesHex } from './archive-digest';
import { archiveUsage, debitArchiveUsage } from './archive-ledger';
import type { ArchiveReader } from './arrival-backfill';
import { DATABASE_HEADROOM_BYTES } from './arrival-confidence';
import type { HistoryArchive, HistoryBucket } from './history-archive';
import type { HistoryJournal, HistoryStorage, LimitReason } from './history-journal';
import { TROUBLE_LEDGER_LIMITS } from './transit-trouble';
import { ArchiveFailure, STEP_MS, archiveIO } from './transit-trouble-archive';
import { DAY_MS, integer, isoDate, utcDate } from './transit-trouble-reducer';

/** A finished day the archive held nothing for. It is kept so older days are still reached, and never shown. */
export const HAS_DATA = "json_extract(body,'$.empty') IS NULL";
export const MINUTE = 60_000, KEEP_WRITES = 2500;
export const midnight = (date: string) => Date.parse(date + 'T00:00:00Z');
const nextUtc = (now: number) => midnight(utcDate(now)) + DAY_MS;
const refusalRetry = ({ reason, at }: Event<Refusal>) =>
  reason === 'spare-writes' || reason === 'database-size' ? at + MINUTE : nextUtc(at);
export const count = (value: unknown): value is number => integer(value) && value >= 0;
export const compact = (date: string) => date.replaceAll('-', '');
export const dateString = (date: unknown): date is string => typeof date === 'string' && validServiceDate(compact(date)) && isoDate(compact(date)) === date;
const zero = () => ({ steps: 0, a: 0, b: 0, writes: 0 });
export type Budget = ReturnType<typeof zero>;
const REFUSALS = ['steps', 'class-a', 'class-b', 'writes', 'spare-writes', 'database-size', 'archive-space', 'checkpoint-size'] as const;
type Refusal = typeof REFUSALS[number];
const FAILURES = ['archive-retry', 'archive-timeout', 'checkpoint-invalid', 'result-readback', 'step-failed'] as const;
type Failure = typeof FAILURES[number];
type Event<T> = { reason: T; at: number };
/** `allowed` is the daily limit that stopped the job, so a stop lasts only while that limit stands. */
type LimitEvent = Event<Refusal> & { allowed?: number };
export type Control = {
  utc: string; used: Budget;
  lastFailure?: Event<Failure>; lastLimit?: LimitEvent;
};
/** What one nightly count of saved answers is: its daily allowance, its tables and the days it covers. */
export interface NightlySpec {
  method: number;
  limits: Readonly<Budget>;
  /** Room for one whole day and its retries. An older day starts only with twice this much left today, so filling in
   *  old days never runs into a limit or takes the newest day's share. */
  oneDay: Readonly<Budget>;
  /** The first service day that can be counted. */
  firstDay: string;
  /** Tables are named <prefix>_control, _checkpoints and _days, plus `extraTables`. */
  prefix: string;
  extraTables?: readonly string[];
  window(date: string): { start: number; end: number; cutoff: number };
  /** The newest service day, in ISO form, whose saved answers are all in. */
  newestReady(now: number): string;
}

export function nightlyHealth({ method, limits }: Pick<NightlySpec, 'method' | 'limits'>, reason: 'waiting' | 'storage-unavailable' | 'paused' = 'waiting') {
  return { methodVersion: method, state: 'waiting', reason, inProgress: null, newestCountedDay: null, countedDays: 0,
    budget: { used: zero(), allowed: limits }, lastFailure: null, lastRefusedLimit: null, retryAt: null };
}

export function hasNightlySchema(storage: HistoryStorage, prefix: string) {
  return !!storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", `${prefix}_control`).toArray().length;
}

/** One count of a finished service day at a time, from the private archive, in small steps with a checkpoint after each:
 *  the newest day first, then older ones. Every step is paid for before it runs. */
export abstract class NightlyCount {
  protected pending = false;
  private failures = 0;
  protected retryAt = 0;
  protected lastFailure?: Event<Failure>;
  private lastLimit?: LimitEvent;

  constructor(protected readonly spec: NightlySpec, protected readonly storage: HistoryStorage,
    private readonly journal: Pick<HistoryJournal, 'reserveSpareWrites'>,
    protected readonly bucket: ArchiveReader & Pick<HistoryBucket, 'put'>, private readonly archive: Pick<HistoryArchive, 'reserveDerivedBytes'>,
    private readonly stopped?: (reason: LimitReason, at: number) => void,
    private readonly unsaved?: (from: number, to: number) => boolean) {}

  /** Read on from the day's checkpoint, or finish the day. */
  protected abstract count(now: number, deadline: number, control: Control, day: string): Promise<void>;

  private hasSchema() { return hasNightlySchema(this.storage, this.spec.prefix); }

  private dailyLimit(reason: Refusal): number | undefined {
    const { steps, a, b, writes } = this.spec.limits;
    return reason === 'steps' ? steps : reason === 'class-a' ? a : reason === 'class-b' ? b : reason === 'writes' ? writes : undefined;
  }

  private readControl(now: number): Control {
    const row = this.storage.sql.exec(`SELECT body FROM ${this.spec.prefix}_control WHERE method=?`, this.spec.method).toArray()[0];
    const control: Control = row ? JSON.parse(String(row.body)) : { utc: utcDate(now), used: zero() };
    if (control.utc !== utcDate(now)) return { ...control, utc: utcDate(now), used: zero() };
    if (!(Object.keys(this.spec.limits) as (keyof Budget)[]).every(key => count(control.used?.[key]))) throw new Error('nightly-budget-invalid');
    return control;
  }

  protected saveControl(control: Control) {
    control.lastFailure = this.lastFailure ?? control.lastFailure;
    control.lastLimit = this.lastLimit ?? control.lastLimit;
    this.storage.sql.exec(`INSERT INTO ${this.spec.prefix}_control(method,body) VALUES(?,?) ON CONFLICT(method) DO UPDATE SET body=excluded.body`,
      this.spec.method, JSON.stringify(control));
  }

  /** The next day to count. `unsaved` means some of its answers are still waiting to reach the archive. */
  private selection(now: number, control: Control) {
    const next = this.nextDay(now);
    if (!next) return;
    if (next.older && (Object.keys(this.spec.limits) as (keyof Budget)[]).some(key => control.used[key] + 2 * this.spec.oneDay[key] > this.spec.limits[key])
      && !this.storage.sql.exec(`SELECT 1 FROM ${this.spec.prefix}_checkpoints WHERE method=? AND day=?`, this.spec.method, next.day).toArray().length) return;
    const { start, cutoff } = this.spec.window(compact(next.day));
    return { ...next, unsaved: this.unsaved?.(start, cutoff) ?? false };
  }

  private nextDay(now: number) {
    const newest = this.spec.newestReady(now), sql = this.storage.sql;
    const counted = (day: string) => sql.exec(`SELECT 1 FROM ${this.spec.prefix}_days WHERE method=? AND day=?`, this.spec.method, day).toArray().length > 0;
    if (!counted(newest)) return { day: newest, older: false };
    let day = isoDate(addDays(compact(newest), -1));
    if (counted(day)) {
      // Find the nearest hole, including a day preempted by a newer ready day.
      const gap = sql.exec(`SELECT date(done.day,'-1 day') AS day FROM ${this.spec.prefix}_days done
        WHERE done.method=? AND done.day<=? AND NOT EXISTS (
          SELECT 1 FROM ${this.spec.prefix}_days prior WHERE prior.method=done.method AND prior.day=date(done.day,'-1 day'))
        ORDER BY done.day DESC LIMIT 1`, this.spec.method, day).toArray()[0];
      if (!dateString(gap?.day)) return;
      day = gap.day;
    }
    if (day < this.spec.firstDay) return;
    return { day, older: true };
  }

  hasWork(now: number): boolean {
    if (this.pending || now < this.retryAt) return false;
    try {
      if (!this.hasSchema()) return true;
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
    return event && control?.lastLimit?.allowed === this.dailyLimit(event.reason) ? refusalRetry(event) : 0;
  }

  protected refuse(reason: Refusal, now: number): false {
    this.lastLimit = { reason, at: now, allowed: this.dailyLimit(reason) };
    this.retryAt = refusalRetry(this.lastLimit);
    const kind: LimitReason = reason === 'steps' ? 'step-limit'
      : reason === 'class-a' || reason === 'class-b' || reason === 'archive-space' ? 'r2-budget'
      : reason === 'database-size' || reason === 'checkpoint-size' ? 'storage-limit' : 'sql-budget';
    this.stopped?.(kind, now);
    return false;
  }

  private prepare(now: number) {
    if (this.hasSchema()) return true;
    const writes = 12; // Schema, control row and shared reservation.
    if (this.storage.sql.databaseSize >= DATABASE_HEADROOM_BYTES) return this.refuse('database-size', now);
    if (!this.journal.reserveSpareWrites(writes, now, KEEP_WRITES)) return this.refuse('spare-writes', now);
    this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      const { prefix, extraTables = [] } = this.spec;
      sql.exec(`CREATE TABLE ${prefix}_control (method INTEGER PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID`);
      sql.exec(`CREATE TABLE ${prefix}_checkpoints (method INTEGER, day TEXT, body TEXT NOT NULL, progress INTEGER NOT NULL, reserved TEXT, PRIMARY KEY(method,day)) WITHOUT ROWID`);
      sql.exec(`CREATE TABLE ${prefix}_days (method INTEGER, day TEXT, body TEXT NOT NULL, PRIMARY KEY(method,day)) WITHOUT ROWID`);
      for (const table of extraTables) sql.exec(table);
      this.saveControl({ utc: utcDate(now), used: { ...zero(), writes } });
    });
    return true;
  }

  protected operations(control: Control, now: number, a: number, b: number) {
    if (control.used.a + a > this.spec.limits.a) return this.refuse('class-a', now);
    if (control.used.b + b > this.spec.limits.b) return this.refuse('class-b', now);
    if (a || b) {
      const used = archiveUsage(this.storage.sql, now);
      // A count can be redone, a live answer that was not saved is gone: stop well before raw saving does.
      if (used.a + a > TROUBLE_LEDGER_LIMITS.a) return this.refuse('class-a', now);
      if (used.b + b > TROUBLE_LEDGER_LIMITS.b) return this.refuse('class-b', now);
    }
    return true;
  }

  /** Prepay the shared journal, then debit the durable ledgers before any of the reserved work. */
  protected reserve(control: Control, now: number, { steps = 0, a = 0, b = 0, extra = 0 } = {},
    archive?: { bytes: number; mark: () => void }) {
    const writes = 2 + Number(!!(a || b)) + extra + (archive ? 3 : 0);
    if (control.used.steps + steps > this.spec.limits.steps) return this.refuse('steps', now);
    if (control.used.writes + writes > this.spec.limits.writes) return this.refuse('writes', now);
    if (this.storage.sql.databaseSize >= DATABASE_HEADROOM_BYTES) return this.refuse('database-size', now);
    if (!this.operations(control, now, a, b)) return false;
    if (!this.journal.reserveSpareWrites(writes, now, KEEP_WRITES)) return this.refuse('spare-writes', now);
    return this.storage.transactionSync(() => {
      if (archive && !this.archive.reserveDerivedBytes(archive.bytes, now)) {
        // The journal reservation already wrote a row. Its allowance was checked above.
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
    await this.count(now, deadline, control, selection.day);
  }

  /** Put a finished day's result in the archive, named by its content, and read it back. True once it is there. */
  protected async publish(now: number, deadline: number, control: Control, day: string, folder: string, value: object, reserved: unknown): Promise<boolean> {
    const data = new TextEncoder().encode(JSON.stringify({ methodVersion: this.spec.method, ...value }));
    const io = archiveIO(deadline), sha = await io(() => sha256(data)), hash = digestHex(sha);
    const key = `rollups/v1/${folder}/${day}/m${this.spec.method}-${hash}.json`;
    const verify = async (file: NonNullable<Awaited<ReturnType<ArchiveReader['get']>>> | null) => {
      if (!file || file.size !== data.byteLength) throw new ResultReadbackFailure();
      const body = await io(() => file.arrayBuffer());
      if (body.byteLength !== data.byteLength || await io(() => sha256BytesHex(body)) !== hash) throw new ResultReadbackFailure();
    };
    let file = await io(() => this.bucket.get(key));
    if (!file) {
      if (!this.reserve(control, now, { a: 1, b: 1 }, reserved === hash ? undefined : {
        bytes: data.byteLength,
        mark: () => { this.storage.sql.exec(`UPDATE ${this.spec.prefix}_checkpoints SET reserved=? WHERE method=? AND day=?`, hash, this.spec.method, day); },
      })) return false;
      await io(() => this.bucket.put(key, data.buffer, { onlyIf: { etagDoesNotMatch: '*' }, sha256: sha, storageClass: 'Standard',
        httpMetadata: { contentType: 'application/json', cacheControl: 'private, no-store' } }));
      file = await io(() => this.bucket.get(key));
    }
    await verify(file);
    return performance.now() < deadline;
  }

  health(now: number) {
    try {
      const initialized = this.hasSchema(), base = nightlyHealth(this.spec);
      const control = initialized ? this.readControl(now) : undefined;
      const choice = control && this.selection(now, control);
      const sql = this.storage.sql;
      const day = choice && sql.exec(`SELECT progress FROM ${this.spec.prefix}_checkpoints WHERE method=? AND day=?`, this.spec.method, choice.day).toArray()[0];
      const totals = control && sql.exec(`SELECT COUNT(*) AS n,MAX(day) AS newest FROM ${this.spec.prefix}_days WHERE method=? AND ${HAS_DATA}`, this.spec.method).toArray()[0];
      let inProgress: { day: string; percent: number } | null = null;
      if (choice && day) {
        const { start, end } = this.spec.window(compact(choice.day));
        inProgress = { day: choice.day, percent: Math.max(0, Math.min(100, Math.floor((Number(day.progress) - start) * 100 / (end - start)))) };
      }
      const lastFailure = healthEvent(this.lastFailure ?? control?.lastFailure, FAILURES);
      const lastRefusedLimit = healthEvent(this.lastLimit ?? control?.lastLimit, REFUSALS);
      const retryAt = Math.max(this.retryAt, this.limitRetry(control)), waiting = now < retryAt;
      const limited = waiting && lastRefusedLimit && (!lastFailure || lastRefusedLimit.at >= lastFailure.at);
      return { ...base, state: waiting ? limited ? 'limited' : 'retrying' : choice && !choice.unsaved ? 'counting' : 'waiting',
        reason: waiting ? limited ? lastRefusedLimit.reason : lastFailure?.reason ?? 'waiting' : choice?.unsaved ? 'archive-pending' : choice ? 'counting' : 'waiting',
        inProgress, newestCountedDay: dateString(totals?.newest) ? totals.newest : null, countedDays: Number(totals?.n ?? 0),
        budget: { used: control?.used ?? base.budget.used, allowed: this.spec.limits }, lastFailure, lastRefusedLimit,
        retryAt: waiting ? retryAt : null };
    } catch { return nightlyHealth(this.spec, 'storage-unavailable'); }
  }
}

class ResultReadbackFailure extends Error {}

function healthEvent<T extends string>(event: Event<T> | undefined, allowed: readonly T[]) {
  return event && allowed.includes(event.reason) && count(event.at) ? { reason: event.reason, at: event.at } : null;
}
