import { emptyCadenceSummary, recordCadencePoll, publicCadenceSummary, upgradeCadenceSummary, type CadenceSummary, type CadenceClocks } from './cadence-summary';
import { withoutUnmatchedFixes, type NormalizedFeed, type NormalizedUpdate, type VehiclePresence } from './normalize';
import { createHistorySelector, type HistoryWatermark } from './history-evidence';
import type { VehicleObservation } from '../src/domain/lock';
import type { Dataset } from '../src/domain/types';
import { LIVE_MAX_AGE_MS, LIVE_SOURCE } from '../src/domain/liveBus';

interface Cursor { toArray(): Record<string, unknown>[] }
export interface HistorySql { readonly databaseSize: number; exec(query: string, ...bindings: (string | number | null)[]): Cursor }
export interface HistoryStorage { sql: HistorySql; transactionSync<T>(callback: () => T): T }
export const HISTORY_INTERVAL_MS = 30_000;
const MIN_POLL_GAP_MS = 10_000;
/** When the poll after one at `last` is due: the next half minute on the clock, at least 10 seconds later. Counting
 * 30 seconds from each start instead added every late start to the next one and lost about 2 polls in 100 (G8).
 * At most one poll falls in each half minute, so a feed never gets more than 2,880 a day, and the wait is never
 * over 40 seconds, inside the 45 that Stats counts as a gap. The five-second cadence test keeps counting from
 * its last start. */
export const nextPollAt = (last: number, interval = HISTORY_INTERVAL_MS): number =>
  interval < HISTORY_INTERVAL_MS ? last + interval : Math.ceil((last + MIN_POLL_GAP_MS) / interval) * interval;
// One journal row per poll. The rush-hour cap leaves room under SQLite's 2 MB row limit.
export const MAX_BATCH_BYTES = 512_000;
/** In v2 an absent ghost omission marker means no omission; in v1 it can mean unknown. */
export const HISTORY_BATCH_VERSION = 2;
/** Compact form of censusAvailable:true plus ghostFixesOmitted:true at the batch cap. */
export const CENSUS_WITH_GHOST_OMISSION = 1;
// D106 (Jeff, Dec 13, 2026): the shared Durable Object database may grow to 2 GB (Workers Paid allows 10 GB).
// Plan #523 item 5 raises the journal from 250 MB to 400 MB so an archive outage can last longer before a save is refused.
const MAX_JOURNAL_BYTES = 400_000_000, MAX_DATABASE_BYTES = 2_000_000_000;
// Predictions are optional and the raw originals keep them, so they must never cause a refused save:
// above 80% of the journal limit, or while the archive is 15 minutes or more behind, a batch has none.
const PREDICTION_JOURNAL_FRACTION = 0.8, PREDICTION_ARCHIVE_LAG_MS = 15 * 60_000;
// The bytes a batch's prediction omission marker adds to its JSON: `,"omissionReason":"predictions-payload-limit"`.
const PREDICTION_MARKER_BYTES = JSON.stringify({ omissionReason: 'predictions-payload-limit' }).length - 1;
// Plan #523 rollout, second deploy: the reader has been live since Dec 24, 2026, so the rows writer is on.
export const PREDICTION_ROWS_WRITER = true;
// Conservative per-attempt reservation covers journal insert/metadata,
// existing relay cache writes, authentication rollover and one alarm reschedule.
// 1,000,000 SQL rows written a day on Workers Paid (D85; 31 days is 31 million, inside the 50 million included
// a month). Writes this counter does not see (alarms, small state saves) also count toward the account. Statewide raw saving gets its own share of each interval, RAW_LANE, which
// other optional work must leave free (Jeff, Nov 26, 2026, P0: "Nothing is more important than getting this data
// saved"; raw saving had been squeezed out of the 75,000 cap from about 8:50 AM ET).
const WRITE_RESERVATION = 12, DAILY_WRITE_BUDGET = 1_000_000, RAW_LANE = 6, ARCHIVE_PASS_WRITES = 8 + 8 + 2;
export const HISTORY_HOT_MS = 6 * 3600_000;
export interface ArchiveReceipt { key: string; manifestKey: string; rawSHA256: string; gzipSHA256: string; rawBytes: number; gzipBytes: number; contextManifestKey?: string }
export async function historyContextKey(ds: Dataset) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(ds)));
  return ds.meta.feedVersion + ':' + [...new Uint8Array(hash)].map(n => n.toString(16).padStart(2, '0')).join('');
}
export type LimitReason = 'payload-limit' | 'storage-limit' | 'quota-paused' | 'context-limit' | 'step-limit'
  | 'sql-budget' | 'write-budget' | 'r2-budget' | 'free-storage-budget' | 'free-operation-budget' | 'sql-write-budget' | 'read-failed';
export type LimitJob = 'bus-history' | 'tidy-archive' | 'raw-archive' | 'arrival-history' | 'earlier-buses' | 'stats' | 'transit-trouble' | 'train-lateness' | 'estimate-score' | 'pabt-gates' | 'latest-readings' | 'crossing-history';
export type LimitStop = { job: LimitJob; reason: LimitReason; at: number };
export type DroppedBatches = { count: number; lastAt: number };
type Reason = 'disabled' | 'starting' | 'collecting' | 'feed-gap' | 'quota-paused' | 'payload-limit' | 'storage-limit' | 'schedule-context-unavailable';
interface InterruptedAttempt { attemptAt: number; detectedAt: number; contextKey?: string; contextUnknown: boolean }
interface WindowAttribution { expiresAt: number; count: number; unknownDetails: number }
interface PendingInterruptions { windowAttribution?: WindowAttribution; details: InterruptedAttempt[]; omittedAttemptDetails: number; firstOmittedAttemptAt?: number; lastOmittedAttemptAt?: number }
const interruptionCount = (p?: PendingInterruptions) => p ? p.details.length + p.omittedAttemptDetails : 0;
function attributeInterruptions(p: PendingInterruptions, expiresAt: number): WindowAttribution {
  if (p.windowAttribution?.expiresAt === expiresAt) return p.windowAttribution;
  const start = expiresAt - 180_000;
  let count = p.details.filter(d=>d.attemptAt >= start && d.attemptAt < expiresAt).length, unknownDetails = 0;
  if (p.omittedAttemptDetails) {
    if (p.firstOmittedAttemptAt !== undefined && p.lastOmittedAttemptAt !== undefined
      && p.firstOmittedAttemptAt >= start && p.lastOmittedAttemptAt < expiresAt) count += p.omittedAttemptDetails;
    else if (!(p.lastOmittedAttemptAt !== undefined && p.lastOmittedAttemptAt < start)
      && !(p.firstOmittedAttemptAt !== undefined && p.firstOmittedAttemptAt >= expiresAt)) unknownDetails = p.omittedAttemptDetails;
  }
  return p.windowAttribution = {expiresAt,count,unknownDetails};
}
const interruptionEvidence = (p: PendingInterruptions) => ({ kind: 'interrupted-collector-attempt' as const,
  details: p.details.map(d=>({attemptAt:d.attemptAt,detectedAt:d.detectedAt,...(d.contextKey?{contextKey:d.contextKey}:{}),contextUnknown:d.contextUnknown})),
  ...(p.windowAttribution?{windowAttribution:{expiresAt:p.windowAttribution.expiresAt,count:p.windowAttribution.count,unknownDetails:p.windowAttribution.unknownDetails}}:{}),
  omittedAttemptDetails:p.omittedAttemptDetails,...(p.firstOmittedAttemptAt!==undefined?{firstOmittedAttemptAt:p.firstOmittedAttemptAt,lastOmittedAttemptAt:p.lastOmittedAttemptAt}:{}),
});
type WriteBudget = { enabled: boolean; budgetDay: string; reservedWrites: number };
interface JournalState {
  v: 1; enabled: boolean; reason: Reason; startedAt?: number; lastAttemptAt?: number; completedAttempt?: number;
  cadenceTest?: { expiresAt: number; attempts: number; summary?: CadenceSummary };
  cadenceClocks?: CadenceClocks;
  lastAttemptContextKey?: string; lastRecordedInterruptionAt?: number; pendingCollectorInterruptions?: PendingInterruptions;
  lastSuccessAt?: number; lastObservationAt?: number; gapSince?: number;
  observations: number; batches: number; bytes: number; duplicates: number; rejected: number; conflicts: number; outOfOrder: number;
  /** Time of the second-feed position last saved for each bus and trip, kept while it is young enough to be offered again, so none is saved twice. */
  standInMarks?: Record<string, number>;
  lastLimit?: LimitStop; droppedBatches?: DroppedBatches;
  budgetDay: string; reservedWrites: number; watermarks: Record<string, HistoryWatermark>;
}
const day = (now: number) => new Date(now).toISOString().slice(0, 10);
const initial = (now: number): JournalState => ({ v: 1, enabled: false, reason: 'disabled', observations: 0, batches: 0, bytes: 0,
  duplicates: 0, rejected: 0, conflicts: 0, outOfOrder: 0, budgetDay: day(now), reservedWrites: 0, watermarks: {} });

type PredictionRow = [stopIndex: number, seconds: number, kind01: 0 | 1];
type HistoryTripChange = Omit<NormalizedUpdate, 'predictions'> & {
  predictions?: NormalizedUpdate['predictions'];
  predictionRows?: PredictionRow[];
};

const copyPredictions = (update: NormalizedUpdate) => update.predictions.map(({ stopIndex, at, observedAt, kind }) => ({ stopIndex, at, observedAt, kind }));
function encodePredictions(update: NormalizedUpdate) {
  const predictionRows: PredictionRow[] = [];
  for (const p of update.predictions) {
    const delta = p.at - update.observedAt;
    const seconds = delta / 1000;
    if (p.observedAt !== update.observedAt || !Number.isSafeInteger(p.at) || delta % 1000 !== 0 || !Number.isSafeInteger(seconds)
      || (p.kind !== 'arrival' && p.kind !== 'departure')) {
      return { predictions: copyPredictions(update) };
    }
    predictionRows.push([p.stopIndex, seconds, p.kind === 'arrival' ? 0 : 1]);
  }
  return { predictionRows };
}

/** Private normalized bundles use SQLite rows, not public files or a rider trace.
 * One row per poll avoids a per-bus index/write multiplier on the Free plan.
 * The journal and dedupe checkpoint commit in the same synchronous transaction. */
export class HistoryJournal {
  private readonly select;
  private readonly feedVersion: string;
  constructor(private readonly storage: HistoryStorage, private readonly ds: Dataset, private readonly contextKey: string, private readonly keepPredictions = false,
    private readonly predictionRows = PREDICTION_ROWS_WRITER) {
    this.select = createHistorySelector(ds);
    this.feedVersion = ds.meta.feedVersion;
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_history_meta (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_history_budget (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, day TEXT NOT NULL, reserved INTEGER NOT NULL)');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_history_batches (attempt INTEGER PRIMARY KEY, received_at INTEGER NOT NULL, feed_version TEXT NOT NULL, context_key TEXT, bytes INTEGER NOT NULL, body TEXT NOT NULL, archive_receipt TEXT)');
    if (!storage.sql.exec('PRAGMA table_info(dale_history_batches)').toArray().some(row => row.name === 'archive_receipt'))
      storage.sql.exec('ALTER TABLE dale_history_batches ADD COLUMN archive_receipt TEXT');
    if (!storage.sql.exec('PRAGMA table_info(dale_history_batches)').toArray().some(row => row.name === 'context_key'))
      storage.sql.exec('ALTER TABLE dale_history_batches ADD COLUMN context_key TEXT');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS dale_history_pending ON dale_history_batches(attempt) WHERE archive_receipt IS NULL');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS dale_history_archived ON dale_history_batches(attempt) WHERE archive_receipt IS NOT NULL');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_history_schedules (feed_version TEXT NOT NULL, part INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(feed_version,part)) WITHOUT ROWID');
    storage.sql.exec("CREATE INDEX IF NOT EXISTS dale_history_cold_contexts ON dale_history_schedules(feed_version) WHERE part=-1 AND json_extract(body,'$.archiveReceipt.manifestKey') IS NOT NULL AND json_extract(body,'$.localRemoved') IS NULL");
    this.reconcileBudget();
  }
  /** An older Worker writes only the meta record. After a rollback and redeploy the budget row can be stale, so it is
   * reconciled once when the journal opens: on/off always comes from meta, a newer UTC day wins, and on the same day
   * the larger count is kept. Meta is rewritten on every attempt, so it lags the row by at most one interval (Neon, #437). */
  private reconcileBudget() {
    const row = this.readBudgetRow(), body = this.storage.sql.exec('SELECT body FROM dale_history_meta WHERE id=1').toArray()[0]?.body;
    if (!row || body === undefined) return;
    const meta = JSON.parse(String(body)) as Partial<JournalState>;
    if (typeof meta.enabled !== 'boolean' || typeof meta.budgetDay !== 'string'
      || !Number.isSafeInteger(meta.reservedWrites) || meta.reservedWrites! < 0) return;
    const next: WriteBudget = meta.budgetDay > row.budgetDay ? { enabled: meta.enabled, budgetDay: meta.budgetDay, reservedWrites: meta.reservedWrites! }
      : meta.budgetDay < row.budgetDay ? { ...row, enabled: meta.enabled }
      : { enabled: meta.enabled, budgetDay: row.budgetDay, reservedWrites: Math.max(row.reservedWrites, meta.reservedWrites!) };
    if (next.enabled !== row.enabled || next.budgetDay !== row.budgetDay || next.reservedWrites !== row.reservedWrites) this.writeBudget(next);
  }
  private readMeta(now: number): JournalState {
    const row = this.storage.sql.exec('SELECT body FROM dale_history_meta WHERE id=1').toArray()[0];
    if (!row) return initial(now);
    const state = JSON.parse(String(row.body)) as JournalState;
    if (state.v !== 1 || typeof state.enabled !== 'boolean' || !Number.isSafeInteger(state.bytes) || state.bytes < 0
      || !Number.isSafeInteger(state.reservedWrites) || state.reservedWrites < 0) throw new Error('history-state-invalid');
    if (state.cadenceTest?.summary) upgradeCadenceSummary(state.cadenceTest.summary);
    return state;
  }
  private readBudgetRow(): WriteBudget | undefined {
    const row = this.storage.sql.exec('SELECT enabled,day,reserved FROM dale_history_budget WHERE id=1').toArray()[0];
    if (!row) return;
    if ((row.enabled !== 0 && row.enabled !== 1) || typeof row.day !== 'string'
      || typeof row.reserved !== 'number' || !Number.isSafeInteger(row.reserved) || row.reserved < 0)
      throw new Error('history-budget-invalid');
    return { enabled: row.enabled === 1, budgetDay: row.day, reservedWrites: row.reserved };
  }
  private readBudget(now: number): WriteBudget {
    // The first write after upgrading carries forward the existing UTC day's reservation.
    return this.readBudgetRow() ?? this.readMeta(now);
  }
  private read(now: number): JournalState {
    const state = this.readMeta(now), budget = this.readBudgetRow();
    if (budget) {
      state.budgetDay = budget.budgetDay;
      state.reservedWrites = budget.reservedWrites;
    }
    return state;
  }
  private writeBudget(state: WriteBudget) {
    this.storage.sql.exec('INSERT INTO dale_history_budget(id,enabled,day,reserved) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,day=excluded.day,reserved=excluded.reserved',
      state.enabled ? 1 : 0, state.budgetDay, state.reservedWrites);
  }
  private write(state: JournalState) {
    // Every caller writes inside the relevant journal transaction. Completion does not rewrite an unchanged budget.
    const budget = this.readBudgetRow();
    if (!budget || state.enabled !== budget.enabled || state.budgetDay !== budget.budgetDay
      || state.reservedWrites !== budget.reservedWrites) this.writeBudget(state);
    this.storage.sql.exec('INSERT INTO dale_history_meta(id,body) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body', JSON.stringify(state));
  }
  private databaseFull() {
    const size = this.storage.sql.databaseSize;
    return !Number.isSafeInteger(size) || size < 0 || size >= MAX_DATABASE_BYTES;
  }
  private contextStored() {
    return this.storage.sql.exec('SELECT part FROM dale_history_schedules WHERE feed_version=? AND part=-1', this.contextKey).toArray().length === 1;
  }
  private ensureContext(state: JournalState, now: number) {
    if (this.contextStored()) return false;
    const body = JSON.stringify(this.ds), bytes = new TextEncoder().encode(body).byteLength;
    if (bytes > 16_000_000 || state.bytes + bytes > MAX_JOURNAL_BYTES || this.databaseFull()) throw new Error('history-schedule-capacity');
    const parts: string[] = [];
    for (let start = 0; start < body.length;) {
      let end = Math.min(start + 32_000, body.length);
      // Never split a Unicode surrogate pair across SQL strings.
      const last = body.charCodeAt(end - 1);
      if (end < body.length && last >= 0xD800 && last <= 0xDBFF) end--;
      parts.push(body.slice(start, end)); start = end;
    }
    if (state.budgetDay !== day(now)) { state.budgetDay = day(now); state.reservedWrites = 0; }
    const reservation = 2 * parts.length + 4;
    if (state.reservedWrites + reservation > DAILY_WRITE_BUDGET) throw new Error('history-schedule-budget');
    for (const [part, text] of parts.entries()) this.storage.sql.exec('INSERT INTO dale_history_schedules(feed_version,part,body) VALUES(?,?,?)', this.contextKey, part, text);
    this.storage.sql.exec('INSERT INTO dale_history_schedules(feed_version,part,body) VALUES(?,-1,?)', this.contextKey,
      JSON.stringify({ v: 1, parts: parts.length, bytes, encoding: 'utf8-json' }));
    state.bytes += bytes; state.reservedWrites += reservation;
    return true;
  }
  setEnabled(enabled: boolean, now: number) {
    this.storage.transactionSync(() => {
      const state = this.read(now);
      // Preserve complete trip/stop/calendar context before the first observation
      // under each static version, including after an enabled redeployment.
      const addedContext = enabled && this.ensureContext(state, now);
      if (state.enabled === enabled && !addedContext) return;
      state.enabled = enabled; state.reason = enabled ? 'starting' : 'disabled';
      if (enabled) { state.startedAt ??= now; state.gapSince ??= now; }
      this.write(state);
    });
  }
  /** Manual protected-main control supplies one absolute deadline. Persist once;
   * the same expired/exhausted deadline cannot renew after actor restart. */
  setCadenceTest(value: string | undefined, now: number) {
    if (!value || !/^[0-9]{13}$/.test(value)) return;
    const expiresAt = Number(value);
    this.storage.transactionSync(() => {
      const state = this.read(now);
      if (!state.enabled || expiresAt <= now || expiresAt - now > 180_000
        || state.cadenceTest !== undefined || this.databaseFull()) return;
      if (day(now) !== state.budgetDay) { state.budgetDay = day(now); state.reservedWrites = 0; }
      if (state.reservedWrites + 1 > DAILY_WRITE_BUDGET) return;
      state.cadenceTest = { expiresAt, attempts: 0 }; state.reservedWrites++;
      this.write(state);
    });
  }
  intervalMs(now: number): number {
    return this.effectiveInterval(this.read(now), now);
  }
  private effectiveInterval(state: Pick<JournalState, 'enabled' | 'cadenceTest'>, now: number): number {
    const test = state.cadenceTest;
    return state.enabled && test && Number.isSafeInteger(test.expiresAt) && Number.isSafeInteger(test.attempts)
      && test.attempts >= 0 && test.attempts < 36 && now < test.expiresAt && test.expiresAt - now <= 180_000 ? 5000 : HISTORY_INTERVAL_MS;
  }
  beginAttempt(now: number): number | undefined {
    return this.storage.transactionSync(() => {
      const state = this.read(now);
      const interval = this.effectiveInterval(state, now);
      if (!state.enabled || (state.lastAttemptAt !== undefined && now < nextPollAt(state.lastAttemptAt, interval))) return;
      let capturedInterruption = false;
      if (state.lastAttemptAt !== undefined && state.completedAttempt !== state.lastAttemptAt && state.lastRecordedInterruptionAt !== state.lastAttemptAt) {
        const pending = state.pendingCollectorInterruptions ??= {details:[],omittedAttemptDetails:0};
        if (state.cadenceTest) {
          const attribution = attributeInterruptions(pending,state.cadenceTest.expiresAt);
          if (state.lastAttemptAt >= attribution.expiresAt - 180_000 && state.lastAttemptAt < attribution.expiresAt) attribution.count++;
        }
        const contextKey = typeof state.lastAttemptContextKey === 'string' && state.lastAttemptContextKey.length <= 256 ? state.lastAttemptContextKey : undefined;
        if (pending.details.length < 16) pending.details.push({attemptAt:state.lastAttemptAt,detectedAt:now,...(contextKey?{contextKey}:{}),contextUnknown:contextKey===undefined});
        else {
          if (!Number.isSafeInteger(pending.omittedAttemptDetails + 1)) throw new Error('history-interruption-limit');
          pending.omittedAttemptDetails++;pending.firstOmittedAttemptAt ??= state.lastAttemptAt;pending.lastOmittedAttemptAt = state.lastAttemptAt;
        }
        state.lastRecordedInterruptionAt = state.lastAttemptAt;capturedInterruption = true;
      }
      if (!this.contextStored()) {
        if (capturedInterruption || state.reason !== 'schedule-context-unavailable') { state.reason = 'schedule-context-unavailable'; state.gapSince ??= now; this.write(state); }
        return;
      }
      if (this.databaseFull()) {
        if (capturedInterruption || state.reason !== 'storage-limit') { state.reason = 'storage-limit'; state.gapSince ??= now; state.lastLimit = { job: 'bus-history', reason: state.reason, at: now }; this.write(state); }
        return;
      }
      if (day(now) !== state.budgetDay) { state.budgetDay = day(now); state.reservedWrites = 0; }
      if (state.reservedWrites + WRITE_RESERVATION > DAILY_WRITE_BUDGET) {
        if (capturedInterruption || state.reason !== 'quota-paused') { state.reason = 'quota-paused'; state.gapSince ??= now; state.lastLimit = { job: 'bus-history', reason: state.reason, at: now }; this.write(state); }
        return;
      }
      if (state.lastAttemptAt !== undefined && state.completedAttempt !== state.lastAttemptAt) state.gapSince ??= state.lastAttemptAt;
      if (interval === 5000) state.cadenceTest!.attempts++;
      state.lastAttemptAt = now; state.lastAttemptContextKey = this.contextKey; state.reservedWrites += WRITE_RESERVATION;
      this.write(state); return now;
    });
  }
  complete(attempt: number, feed: NormalizedFeed, receivedAt: number, updates?: NormalizedFeed, upstreamVehicleAttempted = false,
    ghostFixesOmitted?: true, standIns: readonly VehicleObservation[] = []): void {
    this.storage.transactionSync(() => {
      const state = this.read(receivedAt);
      if (!state.enabled || state.lastAttemptAt !== attempt || state.completedAttempt === attempt) return;
      const test = state.cadenceTest;
      if (test && attempt >= test.expiresAt - 180_000 && attempt < test.expiresAt) {
        test.summary ??= emptyCadenceSummary(); state.cadenceClocks ??= {};
        recordCadencePoll(test.summary, state.cadenceClocks, feed, receivedAt, upstreamVehicleAttempted);
      } else if (test && attempt >= test.expiresAt) delete state.cadenceClocks;
      const selected = this.select(feed, receivedAt, state.watermarks);
      state.completedAttempt = attempt;
      state.duplicates += selected.duplicates; state.rejected += selected.rejected;
      state.conflicts += selected.conflicts; state.outOfOrder += selected.outOfOrder;
      const diagnostics = Object.fromEntries(Object.entries(feed.diagnostics ?? {}).filter(([key, value]) =>
        ['entities', 'knownTrips', 'corridorRoutes', 'missingServiceDates', 'missingObservationTimes'].includes(key)
        && Number.isSafeInteger(value) && value >= 0));
      const pendingAttribution = test && state.pendingCollectorInterruptions ? attributeInterruptions(state.pendingCollectorInterruptions,test.expiresAt) : undefined;
      const quality = { ...(state.pendingCollectorInterruptions ? {collectorInterruptions:interruptionEvidence(state.pendingCollectorInterruptions)} : {}), source: LIVE_SOURCE, feedState: feed.feed.state, generatedAt: feed.feed.timestamp, diagnostics,
        censusAvailable: feed.presence !== undefined,
        updateFeedState: updates?.feed.state ?? 'unavailable', updateGeneratedAt: updates?.feed.timestamp,
        duplicates: selected.duplicates, rejected: selected.rejected, conflicts: selected.conflicts, outOfOrder: selected.outOfOrder };
      // Preserve known cancellations/skips and their source clock as context,
      // separately from GPS evidence. #250 optionally retains bounded normalized predictions too.
      const liveUpdates = updates?.feed.state === 'ok' && updates.feed.timestamp !== undefined
        && updates.feed.timestamp <= receivedAt && receivedAt - updates.feed.timestamp <= LIVE_MAX_AGE_MS
        ? updates.updates.filter(u => u.observedAt <= receivedAt && receivedAt - u.observedAt <= LIVE_MAX_AGE_MS) : [];
      // Only a batch that had predictions to keep is ever marked as leaving them out.
      const hasPredictions = this.keepPredictions && liveUpdates.some(u => u.predictions.length > 0);
      const oldestWaiting = hasPredictions ? this.oldestUnarchivedAt() : null;
      const omitForJournal = hasPredictions && (state.bytes > PREDICTION_JOURNAL_FRACTION * MAX_JOURNAL_BYTES
        || (oldestWaiting !== null && receivedAt - oldestWaiting >= PREDICTION_ARCHIVE_LAG_MS));
      const savePredictions = this.keepPredictions && !omitForJournal;
      const tripChanges: HistoryTripChange[] = liveUpdates.map(u => ({ tripInstanceId: u.tripInstanceId, observedAt: u.observedAt, ...(u.sourceAt !== undefined ? { sourceAt: u.sourceAt } : {}),
            cancelled: u.cancelled, skippedStops: [...u.skippedStops], ...(savePredictions && u.predictions.length > 0 ? this.predictionRows ? encodePredictions(u) : { predictions: copyPredictions(u) } : {}) }));
      const census: VehiclePresence[] = (feed.presence ?? []).map(p => ({ vehicleId: p.vehicleId, tripId: p.tripId, tripInstanceId: p.tripInstanceId, routeId: p.routeId,
        observedAt: p.observedAt, qualification: p.qualification, lat: p.lat, lon: p.lon }));
      state.reason = selected.feedUsable ? 'collecting' : 'feed-gap';
      const payload = { v: HISTORY_BATCH_VERSION, feedVersion: this.feedVersion, contextKey: this.contextKey, receivedAt, quality, census, tripChanges, records: selected.records,
        ghostConflicts: selected.conflicts || selected.outOfOrder ? selected.ghostConflicts : undefined };
      const encoder = new TextEncoder();
      const size = (body: string) => encoder.encode(body).byteLength;
      const { diagnostics: _diagnostics, duplicates: _duplicates, rejected: _rejected, ...requiredQuality } = quality;
      const withoutPredictions = () => tripChanges.map(({ predictions: _predictions, predictionRows: _predictionRows, ...change }) => change);
      const ghostConflicts = payload.ghostConflicts;
      let omitted = ghostFixesOmitted ?? false, fullQuality: Partial<typeof quality> = quality, max = MAX_BATCH_BYTES;
      const overLimit = (body: string) => size(body) > max;
      const encode = (omissionReason?: string, batchQuality: Partial<typeof quality> = fullQuality) => {
        const body = JSON.stringify({ ...payload, quality: { ...batchQuality, ghostFixesOmitted: omitted || undefined }, omissionReason });
        return omitted && quality.censusAvailable && overLimit(body)
          ? JSON.stringify({ ...payload, quality: { ...batchQuality, censusAvailable: CENSUS_WITH_GHOST_OMISSION }, omissionReason })
          : body;
      };
      // Sizes the evidence without predictions, leaving `room` bytes under the cap and the journal's space.
      const fit = (room: number) => {
        max = MAX_BATCH_BYTES - room;
        omitted = ghostFixesOmitted ?? false;
        fullQuality = quality;
        Object.assign(payload, { census, tripChanges: withoutPredictions(), records: selected.records, ghostConflicts });
        let body = encode(), trimmed = false, reason: 'payload-limit' | undefined;
        // The optional per-batch counts are always the first thing to go, whether the batch is over its own cap
        // or over the journal's remaining room (Codex review rounds 2 and 3).
        if (overLimit(body) || state.bytes + size(body) + room > MAX_JOURNAL_BYTES) {
          fullQuality = requiredQuality;
          body = encode();
        }
        // A missing conflict list tells private replay to discard any still-fresh provisional fix.
        if (payload.ghostConflicts && overLimit(body)) {
          payload.ghostConflicts = undefined;
          body = encode();
        }
        if (overLimit(body)) {
          const smaller = withoutUnmatchedFixes(census);
          if (smaller) {
            omitted = trimmed = true;
            payload.census = smaller;
            body = encode();
            if (ghostConflicts) {
              payload.ghostConflicts = ghostConflicts;
              const withConflicts = encode();
              if (overLimit(withConflicts)) payload.ghostConflicts = undefined;
              else body = withConflicts;
            }
          }
        }
        if (overLimit(body) || size(JSON.stringify(selected.watermarks)) > 256_000) {
          reason = 'payload-limit';
          trimmed = true;
          // This marker also covers left-out predictions, so the full cap applies from here.
          max = MAX_BATCH_BYTES;
          payload.records = [];
          payload.ghostConflicts = ghostConflicts;
          body = encode(reason);
          if (payload.ghostConflicts && overLimit(body)) {
            payload.ghostConflicts = undefined;
            body = encode(reason);
          }
          if (overLimit(body)) {
            // Without a census, the conflict markers alone let replay drop the earlier fixes they contradict.
            const minimal = (conflicts?: [string, number][]) => JSON.stringify({ v: HISTORY_BATCH_VERSION, feedVersion: this.feedVersion, contextKey: this.contextKey, receivedAt,
              quality: { ...quality, censusAvailable: false, ghostFixesOmitted: omitted || undefined }, omissionReason: 'payload-limit', records: [], ghostConflicts: conflicts });
            body = minimal(ghostConflicts);
            if (overLimit(body)) body = minimal();
          }
        }
        max = MAX_BATCH_BYTES;
        return { body, trimmed, reason };
      };
      // Predictions are optional, so the evidence is sized first without them (plan #523: they never cost it).
      // With prediction saving on, every batch, with or without predictions, keeps room for the omission marker
      // under both caps, so no batch's evidence depends on its predictions (Codex rounds 4, 6 and 7).
      const reserve = this.keepPredictions ? PREDICTION_MARKER_BYTES : 0;
      let { body, trimmed, reason } = fit(reserve);
      const evidenceBytes = size(body);
      if (hasPredictions && reason === undefined) {
        let full: string | undefined;
        // Added only when fit() trimmed no records, after dropping the optional counts. fit() may still have dropped
        // the ghost conflict list for size; that happens the same with or without predictions, since the evidence is
        // sized first, so predictions never cost it (Codex round 8; Neon on #529).
        if (savePredictions && !trimmed) {
          payload.tripChanges = tripChanges;
          for (const batchQuality of [fullQuality, requiredQuality]) {
            const candidate = encode(undefined, batchQuality), bytes = size(candidate);
            if (bytes <= MAX_BATCH_BYTES && state.bytes + bytes <= MAX_JOURNAL_BYTES) { full = candidate; break; }
          }
          payload.tripChanges = withoutPredictions();
        }
        // The reserved room always holds the marker.
        body = full ?? encode('predictions-payload-limit');
      }
      // Second-feed positions of buses the main feed left out (docs/plans/2026-12-28-after-midnight-arrivals.md), in a
      // field of their own that only the arrival readers use. Added last: they give way to everything else.
      // Marked by bus and trip: a bus standing still can be left out by the main feed after another bus's newer place was saved.
      const mark = (o: VehicleObservation) => JSON.stringify([o.tripInstanceId, o.vehicleId]), marks = state.standInMarks ?? {};
      // Never older than a main-feed report of the same bus and trip already saved.
      const mainAt = (o: VehicleObservation) => selected.watermarks[JSON.stringify([this.feedVersion, o.tripInstanceId, o.vehicleId])]?.observedAt ?? 0;
      const fresh = standIns.filter(o => o.observedAt > Math.max(marks[mark(o)] ?? 0, mainAt(o)) && o.observedAt <= receivedAt);
      let standInsLeftOut = false;
      if (fresh.length) {
        const rows = fresh.map(({ tripInstanceId, vehicleId, observedAt, lat, lon }) => ({ tripInstanceId, vehicleId, observedAt, lat, lon, via: 'busdv2' }));
        const join = (to: string, field: string) => `${to.slice(0, -1)},${field}}`;
        const fits = (text: string) => size(text) <= MAX_BATCH_BYTES && state.bytes + size(text) <= MAX_JOURNAL_BYTES;
        const whole = join(body, `"standIns":${JSON.stringify(rows)}`), marked = join(body, '"standInsOmitted":true');
        standInsLeftOut = !fits(whole);
        // The mark itself never costs the batch its place: with no room for it, only the limit stop below says so.
        if (!standInsLeftOut) body = whole; else if (fits(marked)) body = marked;
      }
      if (reason) state.reason = reason;
      const bytes = encoder.encode(body).byteLength;
      // A poll is kept or refused on its evidence alone, the same with or without predictions.
      if (this.databaseFull() || state.bytes + evidenceBytes + reserve > MAX_JOURNAL_BYTES || state.bytes + bytes > MAX_JOURNAL_BYTES) state.reason = 'storage-limit';
      else {
        // Empty/error polls retain quality evidence too, so a recovered feed does
        // not erase prior missing-date, stale-feed or rejected-report intervals.
        this.storage.sql.exec('INSERT INTO dale_history_batches(attempt,received_at,feed_version,context_key,bytes,body) VALUES(?,?,?,?,?,?)',
          attempt, receivedAt, this.feedVersion, this.contextKey, bytes, body);
        if (reason === 'payload-limit' && selected.records.length)
          state.droppedBatches = { count: (state.droppedBatches?.count ?? 0) + 1, lastAt: receivedAt };
        if (state.pendingCollectorInterruptions) {
          if (test && pendingAttribution) {
            test.summary ??= emptyCadenceSummary();
            test.summary.interruptedCollectorAttempts += pendingAttribution.count;
            if (pendingAttribution.unknownDetails) test.summary.interruptionCoverage = 'since-upgrade';
          }
          // The insert and metadata acknowledgment commit atomically. Failed
          // insert/ack or storage refusal retains pending evidence for recovery.
          delete state.pendingCollectorInterruptions;
        }
        // A mark lasts as long as its position can still be offered, also through a poll that offers none.
        const kept = [...Object.entries(marks).filter(([, at]) => receivedAt - at <= LIVE_MAX_AGE_MS),
          ...(standInsLeftOut ? [] : fresh.map(o => [mark(o), o.observedAt] as const))];
        if (kept.length) state.standInMarks = Object.fromEntries(kept); else delete state.standInMarks;
        state.bytes += bytes; state.batches++; state.observations += payload.records.length;
        if (payload.records.length) state.lastObservationAt = Math.max(...payload.records.map(r => r.observation.observedAt));
      }
      if (state.reason === 'collecting') {
        state.watermarks = selected.watermarks;
        state.lastSuccessAt = receivedAt; delete state.gapSince;
      }
      if (state.reason !== 'collecting') state.gapSince ??= receivedAt;
      if (state.reason === 'storage-limit' || state.reason === 'payload-limit')
        state.lastLimit = { job: 'bus-history', reason: state.reason, at: receivedAt };
      else if (standInsLeftOut) state.lastLimit = { job: 'bus-history', reason: 'payload-limit', at: receivedAt };
      this.write(state);
    });
  }
  reserveStorageWrites(units: number, now: number): boolean {
    return this.storage.transactionSync(() => {
      const state = this.readBudget(now);
      if (!state.enabled || !Number.isSafeInteger(units) || units < 1) return false;
      if (state.budgetDay !== day(now)) { state.budgetDay = day(now); state.reservedWrites = 0; }
      if (state.reservedWrites + units > DAILY_WRITE_BUDGET) return false;
      state.reservedWrites += units; this.writeBudget(state); return true;
    });
  }
  /** Optional derived work (arrival confidence, #91) may use only the spare margin: the rest of today's normal
   * collection/archive/prune reservations stay reserved, plus `keep` units left for other optional work. */
  reserveSpareWrites(units: number, now: number, keep = 0): boolean {
    return this.reserveOptionalWrites(units, now, keep, true, false);
  }
  /** Statewide raw saving (bus and rail originals and the rail state saves behind them): it may use the raw lane
   *  that every other optional use leaves free, ahead of derived work. */
  reserveRawWrites(units: number, now: number): boolean {
    return this.reserveOptionalWrites(units, now, 0, true, true);
  }
  /** Owner reads charge the same spare budget even while collection is paused; never enable it. */
  reserveReadWrites(units: number, now: number, keep = 0): boolean {
    return this.reserveOptionalWrites(units, now, keep, false, false);
  }
  private reserveOptionalWrites(units: number, now: number, keep: number, requireEnabled: boolean, raw: boolean): boolean {
    return this.storage.transactionSync(() => {
      const state = this.readBudget(now);
      if ((requireEnabled && !state.enabled) || !Number.isSafeInteger(units) || units < 1 || !Number.isSafeInteger(keep) || keep < 0) return false;
      if (state.budgetDay !== day(now)) { state.budgetDay = day(now); state.reservedWrites = 0; }
      const untilMidnight = Date.parse(day(now) + 'T00:00:00Z') + 86400_000 - now;
      const intervals = Math.ceil(untilMidnight / HISTORY_INTERVAL_MS);
      const normal = intervals * (raw ? 24 : 24 + RAW_LANE) + 16;
      if (DAILY_WRITE_BUDGET - state.reservedWrites - units < normal + keep) return false;
      state.reservedWrites += units; this.writeBudget(state); return true;
    });
  }
  canCatchUpArchive(now: number, passWrites = ARCHIVE_PASS_WRITES) {
    const state = this.readBudget(now), used = state.budgetDay === day(now) ? state.reservedWrites : 0;
    const untilMidnight = Date.parse(day(now) + 'T00:00:00Z') + 86400_000 - now;
    // Keep the rest of today's normal collection/archive/prune reservations, and raw saving's own lane,
    // ahead of optional backlog catch-up work (CodeRabbit, #324: the same reserve the catch-up step itself uses).
    // The whole catch-up pass (a schedule context and a batch, 8 writes each, plus a 2-write failure record)
    // must fit above that reserve, not just start above it (CodeRabbit, #323).
    return DAILY_WRITE_BUDGET - used - passWrites >= Math.ceil(untilMidnight / HISTORY_INTERVAL_MS) * (24 + RAW_LANE) + 16;
  }
  storageWritesRemaining(now: number) {
    const state = this.readBudget(now);
    return DAILY_WRITE_BUDGET - (state.budgetDay === day(now) ? state.reservedWrites : 0);
  }
  nextUnarchived(): { attempt: number; feedVersion: string; contextKey: string; body: string } | undefined {
    const row = this.storage.sql.exec('SELECT attempt,feed_version,context_key,body FROM dale_history_batches WHERE archive_receipt IS NULL ORDER BY attempt LIMIT 1').toArray()[0];
    return row ? { attempt: Number(row.attempt), feedVersion: String(row.feed_version), contextKey: String(row.context_key ?? row.feed_version), body: String(row.body) } : undefined;
  }
  oldestUnarchivedAt(): number | null {
    const row = this.storage.sql.exec('SELECT attempt FROM dale_history_batches WHERE archive_receipt IS NULL ORDER BY attempt LIMIT 1').toArray()[0];
    return row ? Number(row.attempt) : null;
  }
  scheduleContext(version: string): { body?: string; receipt?: ArchiveReceipt } {
    const rows = this.storage.sql.exec('SELECT part,body FROM dale_history_schedules WHERE feed_version=? ORDER BY part', version).toArray();
    const manifest = rows.find(row => row.part === -1);
    if (!manifest) throw new Error('history-context-missing');
    const meta = JSON.parse(String(manifest.body));
    if (meta.archiveReceipt) return { receipt: meta.archiveReceipt as ArchiveReceipt };
    const parts = rows.filter(row => Number(row.part) >= 0);
    if (parts.length !== meta.parts || parts.some((row, index) => row.part !== index)) throw new Error('history-context-incomplete');
    const body = parts.map(row => String(row.body)).join('');
    if (new TextEncoder().encode(body).byteLength !== meta.bytes) throw new Error('history-context-size');
    return { body };
  }
  acknowledgeSchedule(version: string, receipt: ArchiveReceipt, onAcknowledged: () => void) {
    this.storage.transactionSync(() => {
      const row = this.storage.sql.exec('SELECT body FROM dale_history_schedules WHERE feed_version=? AND part=-1', version).toArray()[0];
      if (!row) throw new Error('history-context-missing');
      const meta = JSON.parse(String(row.body));
      if (!meta.archiveReceipt) {
        meta.archiveReceipt = receipt;
        this.storage.sql.exec('UPDATE dale_history_schedules SET body=? WHERE feed_version=? AND part=-1', JSON.stringify(meta), version);
        onAcknowledged();
      }
    });
  }
  acknowledgeBatch(attempt: number, receipt: ArchiveReceipt, onAcknowledged: () => void) {
    this.storage.transactionSync(() => {
      const row = this.storage.sql.exec('SELECT archive_receipt FROM dale_history_batches WHERE attempt=?', attempt).toArray()[0];
      if (!row) throw new Error('history-batch-missing');
      if (!row.archive_receipt) {
        this.storage.sql.exec('UPDATE dale_history_batches SET archive_receipt=? WHERE attempt=?', JSON.stringify(receipt), attempt);
        onAcknowledged();
      }
    });
  }
  pruneVerified(now: number) {
    this.storage.transactionSync(() => {
      const state = this.read(now);
      let changed = false;
      // Two rows per call let cleanup outpace the one new batch per poll after an archive outage
      // longer than the hot window; the second row only uses spare catch-up budget.
      const rows = this.storage.sql.exec('SELECT attempt,bytes,feed_version,context_key,archive_receipt FROM dale_history_batches WHERE attempt<=? AND archive_receipt IS NOT NULL ORDER BY attempt LIMIT 8', now - HISTORY_HOT_MS).toArray();
      if (!state.enabled) return;
      if (state.budgetDay !== day(now)) { state.budgetDay = day(now); state.reservedWrites = 0; }
      const untilMidnight = Date.parse(day(now) + 'T00:00:00Z') + 86400_000 - now;
      const catchUpReserve = Math.ceil(untilMidnight / HISTORY_INTERVAL_MS) * (24 + RAW_LANE) + 16;
      // Up to two rows per call, from the oldest eight: a row that cannot be proven saved is kept and stepped
      // over, so one bad receipt never stops cleanup of the verified rows after it (Neon DEEP Nov 26).
      let pruned = 0;
      for (const row of rows) {
        if (pruned >= 2 || state.reservedWrites + 4 > DAILY_WRITE_BUDGET) break;
        if (pruned > 0 && DAILY_WRITE_BUDGET - state.reservedWrites - 4 < catchUpReserve) break;
        // A bad receipt or a missing schedule context keeps the row and steps over it (Neon Nov26 h).
        let receipt: ArchiveReceipt, context: ArchiveReceipt | undefined;
        try {
          receipt = JSON.parse(String(row.archive_receipt)) as ArchiveReceipt;
          context = this.scheduleContext(String(row.context_key ?? row.feed_version)).receipt;
        } catch { continue; }
        if (!(typeof context?.manifestKey === 'string' && context.manifestKey !== '' && receipt?.contextManifestKey === context.manifestKey && /^[a-f0-9]{64}$/.test(String(receipt?.rawSHA256)))) continue;
        pruned++;
        this.storage.sql.exec('DELETE FROM dale_history_batches WHERE attempt=?', Number(row.attempt));
        state.bytes -= Number(row.bytes); state.batches--; state.reservedWrites += 4;
        changed = true;
      }
      const oldContext = this.storage.sql.exec("SELECT feed_version,body FROM dale_history_schedules WHERE part=-1 AND feed_version!=? AND json_extract(body,'$.archiveReceipt.manifestKey') IS NOT NULL AND json_extract(body,'$.localRemoved') IS NULL LIMIT 1", this.contextKey).toArray()[0];
      if (oldContext) {
        const meta = JSON.parse(String(oldContext.body)), reservation = 2 * Number(meta.parts) + 4;
        if (Number.isSafeInteger(reservation) && reservation > 0 && state.reservedWrites + reservation <= DAILY_WRITE_BUDGET) {
          // Complete original context remains in its verified immutable archive.
          this.storage.sql.exec('DELETE FROM dale_history_schedules WHERE feed_version=? AND part>=0', String(oldContext.feed_version));
          meta.localRemoved = true;
          this.storage.sql.exec('UPDATE dale_history_schedules SET body=? WHERE feed_version=? AND part=-1', JSON.stringify(meta), String(oldContext.feed_version));
          state.bytes -= Number(meta.bytes); state.reservedWrites += reservation;
          changed = true;
        }
      }
      if (changed) this.write(state);
    });
  }
  limits(now: number) {
    const { lastLimit, droppedBatches } = this.readMeta(now);
    return { lastLimit, droppedBatches };
  }
  status(now: number) {
    const { lastLimit: _lastLimit, droppedBatches: _droppedBatches, watermarks: _privateCheckpoint, standInMarks: _privateStandIns, cadenceClocks: _privateCadenceClocks, pendingCollectorInterruptions: _privateInterruptions, lastRecordedInterruptionAt: _privateInterruptionCheckpoint, lastAttemptContextKey: _privateAttemptContext, ...state } = this.read(now);
    const interval = this.effectiveInterval(state, now);
    const oldest = this.storage.sql.exec('SELECT attempt FROM dale_history_batches ORDER BY attempt LIMIT 1').toArray()[0];
    return { ...state, pendingInterruptionCount: interruptionCount(_privateInterruptions), ...(state.cadenceTest ? { cadenceTest: { expiresAt: state.cadenceTest.expiresAt, attempts: state.cadenceTest.attempts,
      ...(state.cadenceTest.summary ? { summary: publicCadenceSummary(state.cadenceTest.summary) } : {}) } } : {}), effectiveIntervalMs: interval, retention: 'indefinite-archive-before-hot-prune', hotHours: 6, scheduleVersion: this.feedVersion, scheduleContextStored: this.contextStored(),
      oldestRetainedAt: oldest ? Number(oldest.attempt) : null,
      incompleteAttempt: state.lastAttemptAt !== state.completedAttempt,
      stale: state.enabled && now - (state.lastSuccessAt ?? state.startedAt ?? now) > 120_000,
      byteLimit: MAX_JOURNAL_BYTES, databaseBytes: this.storage.sql.databaseSize, databaseByteLimit: MAX_DATABASE_BYTES,
      dailyWriteReservationLimit: DAILY_WRITE_BUDGET,
      nextAttemptAt: !state.enabled ? null : state.reason === 'quota-paused' && state.budgetDay === day(now)
        ? Date.parse(day(now) + 'T00:00:00Z') + 86400_000 : ['storage-limit', 'schedule-context-unavailable'].includes(state.reason)
          ? now + 3600_000 : Math.max(now, nextPollAt(state.lastAttemptAt ?? 0, interval)) };
  }
}
