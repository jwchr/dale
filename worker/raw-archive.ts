import type { BoardSighting } from './ghost-rollup';
import bindings from 'gtfs-realtime-bindings';
import type { HistoryArchive, HistoryBucket } from './history-archive';
import type { RegionFilter } from './region-raw';
import { countJson, type RecordCount } from './record-count';
import { inPool } from './pool';
import { FEED_RULES, isCheckFeed, type FeedAnswers, type TimedCount } from './data-checks';
import type { RawHeldStore } from './raw-held';

// Alerts are saved raw only (D84: "All the data, save all the data."); nothing in Dale reads them yet.
export type RawFeed = 'getVehiclePositions' | 'getTripUpdates' | 'getAlerts' | 'rail-getVehiclePositions' | 'rail-getTripUpdates' | 'rail-getAlerts'
  // RailData (D84): one JSON bundle per poll, the two daily answers whole, and per-method names for failures only.
  | 'raildata-poll' | 'raildata-getStationList' | 'raildata-getStationSchedule'
  | 'raildata-getVehicleData' | 'raildata-getTrainSchedule' | 'raildata-getStationMSG'
  | 'busdv-poll' | 'busdv-getLocations' | 'busdv-getBusRoutes'
  | 'busdv-authenticateUser' | 'busdv-getVehicleLocations' | 'busdv-getBusDV' | 'busdv-getTripStops'
  // Crossings and incidents: one JSON bundle a minute, and per-source names for failures only.
  | 'traffic-poll' | 'panynj-crossingTimes' | 'panynj-crossingAlerts' | '511nj-events' | 'panynj-incidents' | 'panynj-path' | 'njt-rss'
  | 'weather-poll' | 'nws-alerts' | 'nws-observation' | 'nws-forecast';
const isJson = (feed: RawFeed) => feed.startsWith('raildata-') || feed.startsWith('busdv-') || feed === 'traffic-poll' || feed === 'weather-poll';
export interface RawResponse { feed: RawFeed; bytes: Uint8Array<ArrayBuffer>; receivedAt: number;
  /** Original bus bytes are checked for secrets but never saved after filtering. */
  sourceBytes?: Uint8Array<ArrayBuffer>; filtered?: RegionFilter;
  /** Which variant of a daily answer this is (BUSDV2 mode: BUS, NLR, HBLR, RL). */
  label?: string;
  /** Called once the original passes R2 readback or is held in SQLite. A daily answer that could not
   *  be saved can be requested again in an hour instead of waiting a day. */
  onAccepted?: () => void;
  /** Private metadata for verified busdv-poll receipts. This is outside the archived bytes and manifest. */
  boardSightings?: BoardSighting[]; boardIndexDropped?: true }
/** In-memory diagnostics for one capture. Only aggregated check state is persisted. */
export interface RawCheckPoll { answers: FeedAnswers; positions: TimedCount[] }
export function noteRawCheckFailure(checks: RawCheckPoll, stream: string, code: string, at: number) {
  try {
    if (!isCheckFeed(stream) || checks.answers[stream]?.invalid) return;
    const answer = { at, records: null };
    if (code === 'invalid-response') checks.answers[stream] = { ...answer, invalid: true };
    else if (code === 'empty-response') checks.answers[stream] = { ...answer, emptyBody: true };
    else if (!checks.answers[stream]) checks.answers[stream] = { ...answer, missed: true };
  } catch { /* Archive failure counts are independent of the diagnostics. */ }
}
interface Counts { count: number; rawBytes: number; gzipBytes: number; identical: number }
interface Manifest extends Counts {
  v: 1; feed: RawFeed; receivedAt: number; sha256: string; gzipSHA256: string;
  upstreamHeaderTimestamp: number | null;
  filtered?: RegionFilter; label?: string;
}
interface Pending { key: string; manifest: Manifest; boardSightings?: BoardSighting[]; originalVerified?: true }
const streamOf = ({ feed, label }: { feed: RawFeed; label?: string }) => label ? `${feed}:${label}` : feed;
/** save() returns false when the rows were not indexed. failed() takes the bundle's receipt time. */
interface BoardIndex { save(rows: BoardSighting[], now: number): boolean; failed(receivedAt: number): void }
/** A pending original still failing recovery a day after it was received (Neon DEEP Nov 26). */
const STUCK_MS = 86_400_000, STUCK_KEPT = 64, STUCK_RETRY_MS = 3_600_000, UPLOAD_CONNECTIONS = 4;
// Keep optional board metadata small even during an extended upload outage. The relay's existing
// state-v1 value also holds the normalized feeds and raw receipts and has its own size limit.
const BOARD_CHECKPOINT_MAX_BYTES = 64 * 1024;
const RECEIPT_CHECKPOINT_MAX_BYTES = 192 * 1024;
export const PENDING_PER_FEED = 32;
const PENDING_TOTAL = 256;
const PROBE_FEED: RawFeed = 'getVehiclePositions';
/** Volatile fallback for the daily SQLite write-budget stop. */
const HELD_MAX_BYTES = 24 * 1_048_576;
// A call is not started with under R2_MIN_CALL_MS left in the capture: it could not finish (Neon, #483).
const R2_CAPTURE_MS = 15_000, R2_CALL_MS = 12_000, R2_MIN_CALL_MS = 1_000, RECOVER_RECEIPTS_PER_POLL = 8;
// Held and overflow answers can drain at up to 32 per capture (3,840 an hour at a 30 s pace).
// Start serially until recovery succeeds and stop starting new items after the first failure.
export const RECOVER_PER_POLL = 32;
// After a failed recovery the next tries wait 30 seconds, doubling to at most 8 minutes, so a long R2 outage does not
// spend one failed get a poll for hours. Any original or manifest that saves resets the wait (Neon Dec03 c on #392).
export const RECOVER_WAIT_MIN_MS = 30_000, RECOVER_WAIT_MAX_MS = 8 * 60_000;
interface Ledger { hour: string; feeds: Partial<Record<RawFeed, Counts>>; events?: Partial<Record<RawFeed, Record<string, number>>> }
export interface RawArchiveState {
  v: 1; credit: { bytes: number; a: number; b: number; writes: number; day: string };
  /** Keyed by feed, or feed:label for BUSDV2 modes. */
  last: Partial<Record<string, string>>; lastAt: Partial<Record<string, number>>; ledgers: Record<string, Ledger>;
  /** failures counts only our own save errors (R2, checksum, ledger). A source that timed out or answered with an
   *  error is a sourceError instead: nothing was lost on our side (Jeff, Nov 30, 2026: "why do we have 47 errors?").
   *  sourceErrors is absent in older checkpoints, whose failures still include source errors from before this split. */
  pending: Pending[]; reason: string; failures: number; missing: number; blockedSecrets: number; sourceErrors?: number;
  /** When a storage, operation or SQL guard last refused raw saving (absent in older checkpoints). */
  budgetAt?: number;
  /** Records in each stream's last saved answer, for the status page (absent in older checkpoints). */
  records?: Record<string, RecordCount>;
  /** Originals moved out of pending after a day of failed recovery, so they stop holding their hour and
   *  feed open. Each keeps its whole manifest (the only copy until it is in R2) and is retried once an
   *  hour; none is ever dropped, so at STUCK_KEPT the next one stays pending (CodeRabbit, #321).
   *  The R2 originals are never touched. */
  /** Save errors by step and fixed code, so a Cloudflare R2 failure can be named (Jeff, Dec 2, 2026). */
  errors?: Record<string, { n: number; first: string; last: string }>;
  stuck?: Pending[]; stuckCount?: number; stuckRecovered?: number; retrySaved?: number; stuckTriedAt?: number;
  pendingFirst?: true;
  /** Originals saved on a later poll from bytes kept after their first upload failed (absent in older checkpoints). */
  heldSaved?: number;
  overflowSaved?: number;
  overflowProbeArmed?: true;
}
export const newRawArchiveState = (): RawArchiveState => ({ v: 1, credit: { bytes: 0, a: 0, b: 0, writes: 0, day: '' },
  last: {}, lastAt: {}, ledgers: {}, pending: [], reason: 'waiting', failures: 0, missing: 0, blockedSecrets: 0 });
const encode = (text: string) => new TextEncoder().encode(text);
// Leave room for the verification marker even when a receipt has not needed it yet.
const receiptBytes = ({ key, manifest }: Pending) => encode(JSON.stringify({ key, manifest, originalVerified: true })).byteLength + 1;
function updateRecords(records: Record<string, RecordCount>, stream: string, counted: Record<string, RecordCount>) {
  // A readable bundle replaces its whole-bundle count; an empty one also clears old per-answer counts.
  if (!(stream in counted)) delete records[stream];
  else if (counted[stream]!.records === 0) for (const key of Object.keys(records)) if (key.startsWith(`${stream}/`)) delete records[key];
  Object.assign(records, counted);
}
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(n => n.toString(16).padStart(2, '0')).join('');
const digest = async (bytes: Uint8Array<ArrayBuffer>) => crypto.subtle.digest('SHA-256', bytes);
const hash = async (bytes: Uint8Array<ArrayBuffer>) => hex(await digest(bytes));
const hour = (at: number) => new Date(at).toISOString().slice(0, 13);
const totals = (): Counts => ({ count: 0, rawBytes: 0, gzipBytes: 0, identical: 0 });
const BUDGET_REASONS = ['free-storage-budget', 'free-operation-budget', 'sql-write-budget'];
/** A budget stop pauses statewide rail fetches for an hour, then lets one poll try again. The reason
 *  alone stays set until a capture succeeds, which never happens if nothing else is saved (audit DL-006). */
export const rawBudgetPausesRail = (state: RawArchiveState | undefined, now: number) =>
  !!state && BUDGET_REASONS.includes(state.reason) && now - (state.budgetAt ?? 0) < 3_600_000;
/** Starts the hourly rail retry during a budget stop: the next hour's pause begins now, so a retry that
 *  fails upstream or saves nothing still waits an hour instead of trying every minute (Neon Nov24 d, #278). */
export const startRailBudgetRetry = (state: RawArchiveState | undefined, now: number) => {
  if (state && BUDGET_REASONS.includes(state.reason)) state.budgetAt = now;
};
const ledgerKey = (ledger: Ledger) => `raw/v1/${ledger.hour.slice(0, 10)}/ledgers/${ledger.hour.slice(11)}.json`;

const ERROR_KINDS_KEPT = 40;
/** A fixed code for a save error: our own raw-* codes, an R2 error number, or one of a few known
 *  Cloudflare messages. Never the error text itself, so nothing upstream reaches the status page. */
export function errorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/^raw-[a-z]+$/.test(message)) return message;
  const code = /\((\d{5})\)/.exec(message)?.[1];
  if (code) return 'r2-' + code;
  if (/network connection lost/i.test(message)) return 'network-lost';
  if (/internal error/i.test(message)) return 'internal-error';
  if (/too many|rate limit/i.test(message)) return 'rate-limited';
  if (/timed? ?out/i.test(message)) return 'timeout';
  const name = error instanceof Error ? error.name : '';
  return /^[A-Za-z]{1,24}$/.test(name) ? 'other-' + name : 'other';
}
const R2_DEFERRED = new Error('raw-deferred');
class CaptureR2 {
  private timedOut = false;
  constructor(private deadline: number) {}
  get available() { return !this.timedOut && this.deadline - Date.now() >= R2_MIN_CALL_MS; }
  async run<T>(call: () => Promise<T>, onDeferred?: (work: Promise<T>) => void): Promise<T> {
    const left = this.deadline - Date.now();
    if (this.timedOut || left < R2_MIN_CALL_MS) throw R2_DEFERRED;
    // A healthy call cut short by this capture's own deadline is deferred, not an R2 failure:
    // only R2's own 12 second limit counts against R2 and starts a backoff (Neon, #483).
    const byDeadline = left < R2_CALL_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { this.timedOut = true; reject(byDeadline ? R2_DEFERRED : new Error('raw-timeout')); },
        byDeadline ? left : R2_CALL_MS);
    });
    let work: Promise<T> | undefined;
    try {
      work = call();
      if (byDeadline && onDeferred) {
        let callTimer: ReturnType<typeof setTimeout> | undefined;
        const callLimit = new Promise<never>((_, reject) => {
          callTimer = setTimeout(() => reject(new Error('raw-timeout')), R2_CALL_MS);
        });
        work = Promise.race([work, callLimit]).finally(() => clearTimeout(callTimer));
      }
      return await Promise.race([work, timeout]);
    } catch (error) {
      if (errorCode(error) === 'raw-timeout') this.timedOut = true;
      if (error === R2_DEFERRED && work) onDeferred?.(work);
      throw error;
    } finally { clearTimeout(timer); }
  }
}
/** One decode gives the header time and the entity count, so a large bus feed is not decoded twice. */
function decodeFeed(bytes: Uint8Array) {
  try {
    const message = bindings.transit_realtime.FeedMessage.decode(bytes), value = Number(message.header.timestamp);
    return { timestamp: Number.isSafeInteger(value) && value > 0 ? value : null, entities: message.entity };
  } catch { return { timestamp: null, entities: null }; }
}

async function entriesDigest(entities: bindings.transit_realtime.IFeedEntity[]) {
  const ordered = [...entities].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const [first] = ordered;
  if (!first) return;
  const entity = bindings.transit_realtime.FeedEntity;
  const writer = entity.encodeDelimited(first);
  for (let i = 1; i < ordered.length; i++) entity.encode(ordered[i]!, writer.fork()).ldelim();
  return (await hash(new Uint8Array(writer.finish()))).slice(0, 16);
}
/** Exact known secrets are rejected, never redacted: redaction would alter the original evidence. */
/** Searches the bytes directly: decoding a 32 MiB response into a string for each poll would
 *  double its memory inside the Worker's 128 MB limit (audit DL-007). */
function containsSecret(bytes: Uint8Array, secrets: string[]) {
  const encoder = new TextEncoder();
  return secrets.filter(Boolean).some(secret => [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)]
    .some(value => includesBytes(bytes, encoder.encode(value))));
}
function includesBytes(haystack: Uint8Array, needle: Uint8Array) {
  if (!needle.length) return true;
  const last = haystack.length - needle.length;
  for (let at = haystack.indexOf(needle[0]!); at !== -1 && at <= last; at = haystack.indexOf(needle[0]!, at + 1)) {
    let n = 1;
    while (n < needle.length && haystack[at + n] === needle[n]) n++;
    if (n === needle.length) return true;
  }
  return false;
}

/** Private immutable originals. Metadata-only intents are checkpointed together for the whole poll
 * using the relay's existing state. Hourly ledgers and last hashes survive eviction. An interrupted
 * data upload is reconciled by checksum before its manifest/count is acknowledged. */
export class RawArchive {
  private held = new Map<string, Uint8Array<ArrayBuffer>>();
  private heldBytes = 0;
  async armOverflowProbe(reserve: () => boolean) {
    if (!this.overflowEnabled || !this.durable || this.state.overflowProbeArmed || this.durable.hasOverflowEntries()) return 'busy';
    if (!reserve()) return 'unavailable';
    this.state.overflowProbeArmed = true;
    try { await this.checkpoint(); }
    catch (error) { delete this.state.overflowProbeArmed; throw error; }
    return 'armed';
  }
  /** Memory only: a restart tries recovery at once, which is the right first step after a restart anyway. */
  private recoverWait = 0;
  private recoverAfter = -Infinity;
  private recovered() { this.recoverWait = 0; this.recoverAfter = -Infinity; }
  private verifying = new Set<string>();
  private hasHeld(key: string) { return this.held.has(key) || !!this.durable?.has(key); }
  /** The return value says whether SQLite holds the bytes. */
  private hold(item: Pending, gzip: Uint8Array<ArrayBuffer>, now: number) {
    const { key, manifest } = item;
    try {
      const result = this.durable?.save(key, gzip, manifest.gzipSHA256, now);
      if (result === 'saved') return true;
      // A full SQLite hold or database still leaves the smaller memory hold as a last chance before the next poll (Neon).
      if (result === 'limit') this.noteError('hold', new Error('raw-heldlimit'), now);
      if (result === 'budget') this.noteError('hold', new Error('raw-heldbudget'), now);
    } catch (error) { this.noteError('hold', error, now); }
    if (!this.held.has(key) && this.heldBytes + gzip.byteLength <= HELD_MAX_BYTES) {
      this.held.set(key, gzip); this.heldBytes += gzip.byteLength;
    }
    return false;
  }
  private release(key: string, now: number) {
    this.durable?.remove(key, now);
    const entry = this.held.get(key);
    if (entry) { this.heldBytes -= entry.byteLength; this.held.delete(key); }
  }
  /** Uploads a missing original again from its verified held bytes. The caller booked its R2 credit. */
  private async restore(item: Pending, now: number, r2: CaptureR2) {
    const { key, manifest } = item;
    const gzip = this.held.get(key) ?? this.durable?.read(key, manifest.gzipBytes, manifest.gzipSHA256);
    if (gzip === undefined) return false;
    const sum = gzip && await digest(gzip);
    if (!gzip || !sum || gzip.byteLength !== manifest.gzipBytes || hex(sum) !== manifest.gzipSHA256) {
      this.release(key, now);
      this.noteError('hold', new Error('raw-checksum'), now);
      return false;
    }
    await this.put(r2, key, gzip, 'application/gzip', sum);
    // A saved original shows R2 is taking writes, so a later manifest failure waits the shortest time (CodeRabbit, #393).
    this.recovered();
    this.state.heldSaved = (this.state.heldSaved ?? 0) + 1;
    return true;
  }
  constructor(private state: RawArchiveState, private archive: Pick<HistoryArchive, 'reserveRaw'>,
    private bucket: HistoryBucket, private checkpoint: () => Promise<void>, private boardIndex?: BoardIndex,
    private durable?: RawHeldStore, private overflowEnabled = false,
    private keepAlive?: (work: Promise<void>) => void) {
    if (!overflowEnabled) delete state.overflowProbeArmed;
    // After a restart, a saved original with board rows may wait many polls for recovery, maybe past that night's
    // count, so its receipt time is marked now; saving it later still indexes its rows (CodeRabbit, #428).
    for (const item of [...state.pending, ...state.stuck ?? []]) this.boardLost(item.manifest.receivedAt, item);
  }

  /** `keepBytes` must remain after this use: storage held back so each open hourly ledger can
   *  always be closed, even once the raw byte stop refuses new originals (Neon, #278). */
  private credit(bytes: number, a: number, b: number, now: number, keepBytes = 0): boolean {
    const c = this.state.credit, day = new Date(now).toISOString().slice(0, 10);
    // SQL grants are daily. Operation grants expire after the UTC day they were bought in:
    // their durable rolling-day reservation must never be reused after it ages out.
    if (c.day !== day) { c.writes = 0; c.a = 0; c.b = 0; c.day = day; }
    const need = bytes + keepBytes;
    let addBytes = c.bytes < need ? Math.ceil((need - c.bytes) / 8_388_608) * 8_388_608 : 0;
    const shortA = Math.max(0, a - c.a), shortB = Math.max(0, b - c.b);
    let addA = shortA ? Math.max(64, shortA) : 0, addB = shortB ? Math.max(64, shortB) : 0;
    const addWrites = c.writes < 1 ? 128 : 0;
    if (addBytes || addA || addB || addWrites) {
      let reason = this.archive.reserveRaw(addBytes, addA, addB, addWrites, now);
      // At the byte stop a whole 8 MB block may no longer fit; buy only what this step needs, so a ledger
      // whose first close failed can still close (Neon Nov24 c, #278). The byte check fails before any write.
      if (reason === 'free-storage-budget' && addBytes > need - c.bytes) {
        addBytes = need - c.bytes; reason = this.archive.reserveRaw(addBytes, addA, addB, addWrites, now);
      }
      if (reason === 'free-operation-budget' && need === 0 && (addA > shortA || addB > shortB)) {
        addA = shortA; addB = shortB;
        reason = this.archive.reserveRaw(0, addA, addB, addWrites, now);
      }
      if (reason) {
        // A refusal during a budget stop keeps the stop's start, so bus refusals every poll never push back
        // statewide rail's hourly retry (CodeRabbit, #278). startRailBudgetRetry re-arms it at each retry.
        if (!BUDGET_REASONS.includes(this.state.reason) || this.state.budgetAt === undefined) this.state.budgetAt = now;
        this.state.reason = reason; return false;
      }
      c.bytes += addBytes; c.a += addA; c.b += addB; c.writes += addWrites;
    }
    c.bytes -= bytes; c.a -= a; c.b -= b; c.writes--;
    return true;
  }
  /** `known` is the SHA-256 the caller already took of these exact bytes, so each body is hashed once (Neon DEEP Nov 26). */
  private async put(r2: CaptureR2, key: string, bytes: Uint8Array<ArrayBuffer>, contentType: string, known?: ArrayBuffer) {
    const sum = known ?? await digest(bytes);
    await r2.run(() => this.bucket.put(key, bytes.buffer, { onlyIf: { etagDoesNotMatch: '*' }, sha256: sum, storageClass: 'Standard',
      httpMetadata: { contentType, cacheControl: 'private, no-store' } }));
    const object = await r2.run(() => this.bucket.get(key));
    if (!object) throw new Error('raw-size');
    await this.verifyObject(r2, object, bytes.byteLength, hex(sum));
  }
  /** A pending item keeps just its key and manifest in the checkpoint. One immediate retry, on its own
   *  operation credit, saves it while the bytes are still here (Dec 1, 2026: 15 captures lost in 50 rush-hour
   *  minutes). The conditional create makes a retry safe when the first put landed but answered late. */
  private async putOriginal(r2: CaptureR2, key: string, gzip: Uint8Array<ArrayBuffer>, gzipSum: ArrayBuffer, now: number) {
    // A failure counts once, in the caller's catch, whether or not the retry runs.
    try { await this.put(r2, key, gzip, 'application/gzip', gzipSum); this.recovered(); return; } catch (error) {
      if (error === R2_DEFERRED) throw error;
      this.noteError('first-try', error, now);
      if (!r2.available || !this.credit(0, 1, 1, now)) throw error;
    }
    // The retry's debit is saved before its R2 calls, so a restart cannot spend the same credit twice
    // (Codex and CodeRabbit, #357). A failed save stops the retry and counts as this item's failure.
    await this.checkpoint();
    await this.put(r2, key, gzip, 'application/gzip', gzipSum);
    this.recovered();
    this.state.retrySaved = (this.state.retrySaved ?? 0) + 1;
  }
  private indexBoard(item: Pending, now: number) {
    if (!item.boardSightings?.length) return;
    // Index failures never interrupt raw archive receipts. Recovery of an unacknowledged receipt can safely upsert again.
    try { if (this.boardIndex && !this.boardIndex.save(item.boardSightings, now)) this.boardLost(item.manifest.receivedAt); }
    catch { this.boardLost(item.manifest.receivedAt); }
  }
  /** Board rows that will not be indexed (now, or before the nightly count) mark their receipt time as a failure
   *  span, so that day's ghost count says partial instead of looking complete (Neon, #428). */
  /** Every path that drops prepared originals drops their board rows too (CodeRabbit, #428). */
  private dropBoards(prepared: { item: Pending }[]) { for (const { item } of prepared) this.boardLost(item.manifest.receivedAt, item); }
  private boardLost(receivedAt: number, rows?: { boardSightings?: unknown[]; boardIndexDropped?: true }) {
    if (rows && !rows.boardSightings?.length && !rows.boardIndexDropped) return;
    try { this.boardIndex?.failed(receivedAt); } catch { /* health is advisory; raw saving goes on */ }
  }
  private acknowledge(item: Pending, now: number) {
    this.indexBoard(item, now);
    const m = item.manifest, h = hour(m.receivedAt);
    const current = this.state.ledgers[h] ??= { hour: h, feeds: {} };
    const counts = current.feeds[m.feed] ??= totals();
    for (const name of ['count', 'rawBytes', 'gzipBytes', 'identical'] as const) counts[name] += m[name];
    this.state.pending = this.state.pending.filter(p => p !== item);
  }
  private recoveryCost(item: Pending) {
    if (item.originalVerified) return { a: 1, b: 1 };
    const kept = this.hasHeld(item.key) ? 1 : 0;
    return { a: 1 + kept, b: 2 + kept };
  }
  /** Resolve a raw receipt to its verified original, uploading it again from held bytes if R2 lacks it. */
  private async reconcile(item: Pending, now: number, r2: CaptureR2) {
    const { key, manifest } = item;
    if (!item.originalVerified) {
      if (this.verifying.has(key)) throw R2_DEFERRED;
      const object = await r2.run(() => this.bucket.get(key));
      if (object) {
        await this.verifyObject(r2, object, manifest.gzipBytes, manifest.gzipSHA256, work => {
          // Let the already-started read finish in its original request context and within its
          // per-call limit. Only verified readback of the immutable original carries forward.
          this.verifying.add(key);
          const finishing = work.then(() => { item.originalVerified = true; }, () => {
            // A failed late read leaves the receipt unchanged for another attempt.
          }).finally(() => this.verifying.delete(key));
          this.keepAlive?.(finishing);
        });
      } else if (!await this.restore(item, now, r2)) return false;
      item.originalVerified = true;
    }
    try {
      await this.put(r2, key + '.manifest.json', encode(JSON.stringify(manifest)), 'application/json');
      this.release(key, now);
    } catch (error) {
      if (error !== R2_DEFERRED) delete item.originalVerified;
      throw error;
    }
    return true;
  }
  /** One stuck original an hour gets its manifest written. Its hour already closed, so its ledger is not
   *  reopened (that would write a second ledger for a finished hour): it is counted as recovered instead. */
  private async retryStuck(now: number, r2: CaptureR2) {
    const stuck = this.state.stuck, item = stuck?.[0];
    if (!stuck || !item || !r2.available || now < this.recoverAfter || now - (this.state.stuckTriedAt ?? -Infinity) < STUCK_RETRY_MS) return;
    const { a, b } = this.recoveryCost(item);
    if (!this.credit(0, a, b, now)) return;
    const triedBefore = this.state.stuckTriedAt;
    this.state.stuckTriedAt = now;
    await this.checkpoint();
    try {
      if (!await this.reconcile(item, now, r2)) this.markMissing(item);
      else {
        this.indexBoard(item, now);
        this.state.stuckRecovered = (this.state.stuckRecovered ?? 0) + 1;
        this.recovered(); // a saved manifest shows R2 is back, so pending recovery stops waiting (CodeRabbit, #393)
      }
      stuck.shift();
    } catch (error) {
      if (error !== R2_DEFERRED) { this.state.failures++; this.noteError('stuck', error, now); stuck.push(stuck.shift()!); }
      // Cut short by the capture deadline, not by R2: try again next poll instead of in an hour (Greptile, #483).
      else {
        this.state.stuckTriedAt = triedBefore;
        this.state.pendingFirst = true;
      }
    }
    await this.checkpoint();
  }
  private markMissing(item: Pending) {
    this.state.missing++;
    this.boardLost(item.manifest.receivedAt, item);
    const stream = streamOf(item.manifest);
    if (this.state.lastAt[stream] === item.manifest.receivedAt) {
      delete this.state.lastAt[stream];
      delete this.state.last[stream];
    }
  }
  /** Counts each save error by step and fixed code, with its first and last time; a full table counts the rest as overflow. */
  private noteError(step: string, error: unknown, now: number) {
    this.noteErrorKind(step + ':' + errorCode(error), now);
  }
  private noteErrorKind(kind: string, now: number) {
    const errors = this.state.errors ??= {}, at = new Date(now).toISOString();
    if (kind !== 'overflow:limit' && kind !== 'overflow:budget' && !errors[kind]
      && Object.keys(errors).length >= ERROR_KINDS_KEPT) kind = 'overflow';
    const entry = errors[kind] ??= { n: 0, first: at, last: at };
    entry.n++; entry.last = at;
  }
  /** Only safe totals leave the private checkpoint. Hashes, keys and bodies stay private. */
  status() {
    return { configured: true, reason: this.state.reason, failures: this.state.failures, sourceErrors: this.state.sourceErrors ?? 0, missing: this.state.missing,
      blockedSecrets: this.state.blockedSecrets, pending: this.state.pending.length, stuck: this.state.stuck?.length ?? 0, stuckRecovered: this.state.stuckRecovered ?? 0, retrySaved: this.state.retrySaved ?? 0,
      heldSaved: this.state.heldSaved ?? 0, heldNow: this.held.size + (this.durable?.count() ?? 0), errors: this.state.errors ?? {},
      overflowNow: this.durable?.overflowCount() ?? 0, overflowSaved: this.state.overflowSaved ?? 0,
      hoursUTC: Object.values(this.state.ledgers), records: this.state.records ?? {} };
  }
  /** Fixed codes only, never upstream error text. Oversized streams have no saved/truncated original. */
  recordFailure(feed: RawFeed, code: string, at: number, checks?: RawCheckPoll, stream: string = feed, emptyBody?: true) {
    const safe = ['response-too-large', 'request-ceiling', 'authentication-cooldown', 'sql-write-budget', 'access-denied', 'rate-limited', 'http-error', 'empty-response',
      'timed-out', 'network-error', 'invalid-token', 'invalid-response', 'redirect-refused', 'configuration-missing', 'token-limit'].includes(code) ? code : 'unknown-error';
    const h = hour(at), ledger = this.state.ledgers[h] ??= { hour: h, feeds: {} };
    const events = (ledger.events ??= {})[feed] ??= {};
    events[safe] = (events[safe] ?? 0) + 1;
    this.state.sourceErrors = (this.state.sourceErrors ?? 0) + 1;
    if (safe === 'response-too-large') this.state.missing++;
    if (checks) noteRawCheckFailure(checks, stream, emptyBody ? 'empty-response' : safe, at);
  }
  private reserveOverflowMoves(durable: RawHeldStore, spool: Pending[], prepared: Pending[], now: number) {
    const pending = [...this.state.pending, ...prepared];
    const remaining = [...pending, ...this.state.stuck ?? []];
    const queued = new Set(remaining.map(p => p.key));
    const counts = new Map<RawFeed, number>();
    for (const { manifest: { feed } } of pending) counts.set(feed, (counts.get(feed) ?? 0) + 1);
    const hours = new Set([...Object.keys(this.state.ledgers), ...this.state.pending.map(p => hour(p.manifest.receivedAt))]);
    const fullFeeds = new Set<RawFeed>(), moved: Pending[] = [];
    let receiptSize = remaining.reduce((sum, item) => sum + receiptBytes(item), 0);
    for (const item of spool) {
      if (remaining.length + moved.length >= PENDING_TOTAL) break;
      const { feed, receivedAt, gzipBytes } = item.manifest;
      const count = counts.get(feed) ?? 0;
      if (queued.has(item.key) || fullFeeds.has(feed) || count >= PENDING_PER_FEED) continue;
      const size = receiptBytes(item), ledgerHour = hour(receivedAt), bytes = gzipBytes + 4096;
      const keep = (hours.size + (hours.has(ledgerHour) ? 0 : 1)) * 4096;
      // Recovery pays for the R2 operations. The move pays for bytes and the later SQLite delete.
      if (receiptSize + size > RECEIPT_CHECKPOINT_MAX_BYTES || !this.credit(bytes, 0, 0, now, keep)) {
        fullFeeds.add(feed);
        continue;
      }
      if (!durable.reserveOverflowDelete(now)) {
        this.state.credit.bytes += bytes;
        this.state.credit.writes++;
        break;
      }
      moved.push(item);
      receiptSize += size;
      counts.set(feed, count + 1);
      hours.add(ledgerHour);
    }
    return moved;
  }
  private async recoverPending(now: number, entered: number, r2: CaptureR2, blocked: Set<string>,
    hasOverflow: boolean, onMissing: (item: Pending) => void) {
    if (!r2.available || now < this.recoverAfter || !this.state.pending.length) return 'idle';
    const catchUp = hasOverflow || this.state.pending.some(p => this.hasHeld(p.key));
    const limit = catchUp ? RECOVER_PER_POLL : RECOVER_RECEIPTS_PER_POLL;
    let recovering = this.state.pending.filter(p => !blocked.has(p.key)).slice(0, limit);
    if (!recovering.length) return 'idle';
    // Reserve the original lookup, the manifest and its readback, plus any restore from held bytes.
    // Near a budget stop, recover the largest batch that still fits before giving up (Neon, #483).
    const cost = (items: Pending[]) => items.map(item => this.recoveryCost(item))
      .reduce((t, c) => ({ a: t.a + c.a, b: t.b + c.b }), { a: 0, b: 0 });
    const before = { reason: this.state.reason, budgetAt: this.state.budgetAt };
    for (let total = cost(recovering); !this.credit(0, total.a, total.b, now); total = cost(recovering)) {
      if (recovering.length === 1) return 'budget';
      recovering = recovering.slice(0, Math.ceil(recovering.length / 2));
      // A smaller batch that fits is not a budget stop, so the refusal above must not show as one.
      this.state.reason = before.reason; this.state.budgetAt = before.budgetAt;
    }
    const costs = new Map(recovering.map(item => [item, this.recoveryCost(item)]));
    await this.checkpoint();
    let failed: Pending | undefined;
    const deferred: Pending[] = [];
    const recover = async (item: Pending) => {
      if (failed || !r2.available) return false;
      costs.delete(item);
      try {
        if (!await this.reconcile(item, now, r2)) {
          this.markMissing(item);
          onMissing(item);
          this.state.pending = this.state.pending.filter(p => p !== item);
          return false;
        }
        this.acknowledge(item, now); this.recovered();
        return true;
      } catch (error) {
        if (error !== R2_DEFERRED) {
          failed ??= item;
          this.state.failures++; this.noteError('recover', error, now); this.boardLost(item.manifest.receivedAt, item);
        } else deferred.push(item);
        return false;
      }
    };
    let next = 0;
    while (next < Math.min(recovering.length, RECOVER_RECEIPTS_PER_POLL) && !failed && r2.available) {
      if (await recover(recovering[next++]!) && catchUp) {
        // Start receipts in queue order. Each lane finishes any item it has already started.
        await inPool(recovering.slice(next), UPLOAD_CONNECTIONS, async item => { await recover(item); });
        break;
      }
    }
    // Unstarted items refund only their unused operations. A restart before this is checkpointed
    // keeps the conservative debit. In-flight lanes may finish, but a failure starts only one wait.
    for (const { a, b } of costs.values()) { this.state.credit.a += a; this.state.credit.b += b; }
    // A receipt started but cut short by the capture deadline goes behind the others: it is not an R2
    // failure, but one slow receipt must not take the front of the queue every poll (Greptile, #483).
    if (deferred.length) {
      const moved = new Set(deferred);
      this.state.pending = [...this.state.pending.filter(p => !moved.has(p)),
        ...this.state.pending.filter(p => moved.has(p))];
    }
    if (failed) {
      this.recoverWait = Math.min(RECOVER_WAIT_MAX_MS, Math.max(RECOVER_WAIT_MIN_MS, this.recoverWait * 2));
      const slow = Math.floor(Math.max(0, Date.now() - entered) / 1000) * 1000;
      this.recoverAfter = now + slow + this.recoverWait;
      const stuck = this.state.stuck ??= [];
      this.state.pending = this.state.pending.filter(p => p !== failed);
      if (now - failed.manifest.receivedAt > STUCK_MS && stuck.length < STUCK_KEPT) {
        if (!stuck.length) this.state.stuckTriedAt = now;
        stuck.push(failed);
        this.state.stuckCount = (this.state.stuckCount ?? 0) + 1;
      } else this.state.pending.push(failed);
    }
    return 'attempted';
  }
  async capture(responses: RawResponse[], now: number, secrets: string[], checks?: RawCheckPoll): Promise<void> {
    // `now` is read just before this call, so time spent here is measured from this point (CodeRabbit, #393).
    const entered = Date.now();
    const r2 = new CaptureR2(entered + R2_CAPTURE_MS);
    const failuresBefore = this.state.failures, blockedBefore = this.state.blockedSecrets;
    const durable = this.durable;
    const drainingAllowed = now >= this.recoverAfter;
    const blocked = new Set<string>();
    let spool: Pending[] = [];
    const spoolCounts = new Map<RawFeed, number>();
    const backlog = new Map<RawFeed, Pending[]>();
    const spilledFeeds = new Set<RawFeed>();
    if (durable?.hasOverflowEntries()) {
      // The probe row may have committed just before a restart interrupted the checkpoint.
      if (this.state.overflowProbeArmed && durable.hasOverflowProbe(PROBE_FEED)) delete this.state.overflowProbeArmed;
      const cleanup: string[] = [];
      for (const { key } of [...this.state.pending, ...this.state.stuck ?? []]) {
        if (!durable.hasOverflow(key)) continue;
        if (durable.reserveOverflowDelete(now)) cleanup.push(key);
        else blocked.add(key);
      }
      if (cleanup.length) try { durable.deleteOverflow(cleanup); }
      catch (error) {
        this.state.failures++; this.noteError('overflow-delete', error, now);
        for (const key of cleanup) blocked.add(key);
      }
      if (drainingAllowed) {
        // Read one extra per feed so a truncated spool never looks like the whole backlog.
        spool = durable.overflowBatch(PENDING_PER_FEED + 1).map(({ key, manifest }) => {
          const { probe, ...receipt } = JSON.parse(manifest) as Manifest & { probe?: true };
          const item = { key, manifest: receipt };
          spoolCounts.set(receipt.feed, (spoolCounts.get(receipt.feed) ?? 0) + 1);
          if (!probe) {
            const items = backlog.get(receipt.feed) ?? [];
            items.push(item); backlog.set(receipt.feed, items);
          }
          return item;
        });
      }
    }
    // A stuck retry that used the last capture's window yields once, then gets its turn again.
    const earlyRecovery = this.state.pendingFirst
      ? await this.recoverPending(now, entered, r2, blocked, spool.length > 0, () => {})
      : undefined;
    delete this.state.pendingFirst;
    if (!blocked.has(this.state.stuck?.[0]?.key ?? '')) await this.retryStuck(now, r2);
    const probeArmed = this.state.overflowProbeArmed;
    let overflowChanged = false;
    // Stage receipt comparisons until credit and recovery allow the new intents to commit.
    const last = { ...this.state.last }, lastAt = { ...this.state.lastAt }, records = { ...this.state.records };
    const observed: RawCheckPoll = { answers: {}, positions: [] };
    // An answer saved in the overflow publishes at once and queued ones at the end, so the newest answer per feed wins (CodeRabbit, #473).
    const publishedAt: Record<string, number> = {};
    const publishObserved = (poll: RawCheckPoll) => {
      if (checks) try {
        for (const [key, answer] of Object.entries(poll.answers)) if (isCheckFeed(key)) {
          if ((publishedAt[key] ?? -Infinity) > answer!.at) continue;
          publishedAt[key] = answer!.at;
          // A malformed saved answer can also have an invalid-response event. Count the poll once.
          const event = checks.answers[key];
          checks.answers[key] = event?.invalid && !answer!.tooLarge ? { ...answer!, invalid: true } : answer;
        }
        checks.positions.push(...poll.positions);
      } catch { /* Diagnostics never prevent the archive checkpoint. */ }
    };
    // Prepare bounded originals independently; a bad/failed feed never prevents the other.
    let prepared: { item: Pending; original: { gzip: Uint8Array<ArrayBuffer>; sum: ArrayBuffer };
      manifestBytes: Uint8Array<ArrayBuffer>; observation: RawCheckPoll; accepted: (() => void)[]; spillForOrder?: () => Promise<boolean> }[] = [];
    const countsByFeed = new Map<RawFeed, number>();
    for (const { manifest: { feed } } of this.state.pending) countsByFeed.set(feed, (countsByFeed.get(feed) ?? 0) + 1);
    const unresolved = [...this.state.pending, ...this.state.stuck ?? []];
    let receiptCheckpointBytes = unresolved.reduce((sum, item) => sum + receiptBytes(item), 0);
    for (const response of responses) {
      // A label (BUSDV2 mode) makes answers received in the same millisecond distinct responses.
      const duplicate = unresolved.find(p => p.manifest.feed === response.feed && p.manifest.receivedAt === response.receivedAt && p.manifest.label === response.label);
      if (duplicate) {
        if (response.onAccepted && (duplicate.originalVerified || durable?.has(duplicate.key))) response.onAccepted();
        continue;
      }
      if (durable?.hasOverflowAnswer(response.feed, response.receivedAt, response.label)) { response.onAccepted?.(); continue; }
      const feedCount = countsByFeed.get(response.feed) ?? 0;
      const full = feedCount >= PENDING_PER_FEED || unresolved.length + prepared.length >= PENDING_TOTAL;
      if (full && !this.overflowEnabled) {
        this.state.missing++; this.boardLost(response.receivedAt, response); continue;
      }
      if (containsSecret(response.sourceBytes ?? response.bytes, secrets)) { this.state.blockedSecrets++; this.state.reason = 'secret-response-rejected'; this.boardLost(response.receivedAt, response); continue; }
      try {
        const sha256 = await hash(response.bytes);
        // Each BUSDV2 mode is its own stream, compared only with its own last answer (Flash, #304).
        const stream = streamOf(response);
        if (lastAt[stream] === response.receivedAt && last[stream] === sha256) {
          if (response.onAccepted) {
            const staged = prepared.find(p => streamOf(p.item.manifest) === stream && p.item.manifest.receivedAt === response.receivedAt);
            if (staged) staged.accepted.push(response.onAccepted);
            else response.onAccepted();
          }
          continue;
        }
        const feedInfo = isJson(response.feed) ? undefined : decodeFeed(response.bytes);
        const gzip = new Uint8Array(await new Response(new Blob([response.bytes]).stream()
          .pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
        const original = { gzip, sum: await digest(gzip) };
        const manifest: Manifest = { v: 1, feed: response.feed, receivedAt: response.receivedAt,
          count: 1, rawBytes: response.bytes.byteLength, gzipBytes: gzip.byteLength, sha256,
          gzipSHA256: hex(original.sum), identical: last[stream] === sha256 ? 1 : 0,
          upstreamHeaderTimestamp: feedInfo ? feedInfo.timestamp : null, ...(response.filtered ? { filtered: response.filtered } : {}),
          ...(response.label ? { label: response.label } : {}) };
        const key = `raw/v1/${new Date(response.receivedAt).toISOString().slice(0, 10)}/${response.feed}/${response.receivedAt}-${response.label ? `${response.label}-` : ''}${sha256}.${isJson(response.feed) ? 'json' : 'pb'}.gz`;
        const item: Pending = { key, manifest };
        const incoming = receiptBytes(item);
        const receiptFull = receiptCheckpointBytes + incoming > RECEIPT_CHECKPOINT_MAX_BYTES;
        if (receiptFull && !this.overflowEnabled) {
          this.state.missing++; this.boardLost(response.receivedAt, response); continue;
        }
        // A probe tests the spool without changing the path for other answers.
        const hasBacklog = this.overflowEnabled && durable?.hasOverflowBacklog(response.feed);
        const spoolCount = spoolCounts.get(response.feed) ?? 0;
        const checkMovesFirst = hasBacklog && spoolCount > 0 && spoolCount <= PENDING_PER_FEED && !spilledFeeds.has(response.feed);
        const spill = this.overflowEnabled && (full || receiptFull || (hasBacklog && !checkMovesFirst));
        const probe = probeArmed && this.state.overflowProbeArmed && response.feed === PROBE_FEED && !spill && drainingAllowed && r2.available && !spool.length;
        const invalid = new Set<string>(), jsonEntries = new Map<string, string>();
        const observe = checks ? {
          invalid: (key: string) => { invalid.add(key); },
          entries: (key: string) => {
            if (!isCheckFeed(key) || !('digest' in FEED_RULES[key])) return;
            return (entries: unknown[]) => {
              try {
                if (entries.length) jsonEntries.set(key, JSON.stringify(entries.map(entry => JSON.stringify(entry)).sort()));
              } catch { /* A digest is optional for recording. */ }
            };
          },
        } : undefined;
        const counted: Record<string, RecordCount> = feedInfo
          ? { [stream]: { at: response.receivedAt, records: feedInfo.entities?.length ?? null, ...(!response.bytes.byteLength ? { emptyBody: true } : {}) } }
          : countJson(stream, response.bytes, response.receivedAt, observe);
        // Feed health sees every saved answer, kept in the overflow or queued (Codex, #473).
        const noteObserved = async (observed: RawCheckPoll) => {
          if (checks) try {
            const at = response.receivedAt;
            if (response.feed === 'getVehiclePositions' && feedInfo?.entities) observed.positions.push({ at,
              count: response.filtered?.entities ?? feedInfo.entities.length });
            if (!(stream in counted) && isCheckFeed(stream) && Object.values(counted).some(c => c.answers !== c.failed)) {
              observed.answers[stream] = { at, records: 1 };
            }
            for (const [key, count] of Object.entries(counted)) {
              if (isCheckFeed(key) && (invalid.has(key) || count.answers === undefined || count.answers !== count.failed)) {
                observed.answers[key] = { at, records: response.filtered?.entities ?? count.records, emptyBody: invalid.has(key) ? undefined : count.emptyBody, tooLarge: count.tooLarge,
                  invalid: invalid.has(key) ? true : undefined };
                const entries = jsonEntries.get(key);
                if (entries !== undefined) observed.answers[key]!.digest = (await hash(encode(entries))).slice(0, 16);
              }
            }
            if (isCheckFeed(stream) && 'digest' in FEED_RULES[stream] && feedInfo?.entities) {
              const answer = observed.answers[stream];
              if (answer) answer.digest = await entriesDigest(response.filtered && response.sourceBytes
                ? decodeFeed(response.sourceBytes).entities ?? [] : feedInfo.entities);
            }
          } catch { /* Diagnostics never reject an original. */ }
        };
        const accepted = response.onAccepted ? [response.onAccepted] : [];
        const observation: RawCheckPoll = { answers: {}, positions: [] };
        await noteObserved(observation);
        const saveOverflow = async (probe: boolean) => {
          let result: 'saved' | 'limit' | 'budget' | undefined;
          try {
            result = durable?.saveOverflow(key, gzip, manifest.gzipSHA256, now, { feed: response.feed, at: response.receivedAt,
              manifest: JSON.stringify(probe ? { ...manifest, probe: true } : manifest) }) ?? 'budget';
          } catch (error) {
            this.state.failures++; this.noteError('overflow', error, now);
          }
          if (result === 'saved') {
            if (probe) delete this.state.overflowProbeArmed;
            else spilledFeeds.add(response.feed);
            overflowChanged = true;
            if ((this.state.lastAt[stream] ?? -Infinity) <= response.receivedAt) {
              this.state.last[stream] = sha256;
              this.state.lastAt[stream] = response.receivedAt;
              updateRecords(this.state.records ??= {}, stream, counted);
            }
            this.boardLost(response.receivedAt, response);
            // Already saved, so its health observation is published now, not only when new originals are admitted.
            publishObserved(observation);
            return true;
          }
          if (result) this.noteErrorKind('overflow:' + result, now);
          // A failed probe disarms so it is not retried (and counted again) on every poll; the owner can arm it again (Neon, #473).
          if (probe) { delete this.state.overflowProbeArmed; overflowChanged = true; }
          return false;
        };
        if (spill || probe) {
          if (await saveOverflow(!!probe)) {
            last[stream] = sha256; lastAt[stream] = response.receivedAt;
            updateRecords(records, stream, counted);
            for (const accept of accepted) accept();
            continue;
          }
          // Spilled only to keep arrival order behind a backlog: the queue has room, so saving out of order beats losing it.
          if (spill && (full || receiptFull)) {
            this.state.missing++;
            this.boardLost(response.receivedAt, response);
            continue;
          }
        }
        updateRecords(records, stream, counted);
        // The checkpoint cap is applied after recovery, once recovered receipts have left pending.
        const boardSightings = this.boardIndex && response.boardSightings?.length ? response.boardSightings : undefined;
        if (response.boardIndexDropped) this.boardLost(response.receivedAt);
        if (boardSightings) item.boardSightings = boardSightings;
        prepared.push({ item, original, manifestBytes: encode(JSON.stringify(manifest)), observation, accepted,
          ...(checkMovesFirst ? { spillForOrder: () => saveOverflow(false) } : {}) });
        countsByFeed.set(response.feed, feedCount + 1);
        receiptCheckpointBytes += incoming;
        last[stream] = sha256; lastAt[stream] = response.receivedAt;
      } catch (error) { this.state.failures++; this.noteError('prepare', error, now); this.boardLost(response.receivedAt, response); }
    }
    // Recovery buys no new bytes: each pending receipt already has room for its manifest.
    const recovery = earlyRecovery ?? await this.recoverPending(now, entered, r2, blocked, spool.length > 0, item => {
      const stream = streamOf(item.manifest);
      if (lastAt[stream] === item.manifest.receivedAt) { delete lastAt[stream]; delete last[stream]; }
    }).catch(error => { this.dropBoards(prepared); throw error; });
    const moved = durable && spool.length && recovery !== 'budget' && now >= this.recoverAfter
      ? this.reserveOverflowMoves(durable, spool, prepared.map(p => p.item), now) : [];
    const movedSet = new Set(moved);
    const admittedCandidates: typeof prepared = [];
    for (const p of prepared) {
      const feed = p.item.manifest.feed;
      const backlogRemains = spilledFeeds.has(feed) || backlog.get(feed)?.some(item => !movedSet.has(item));
      if (p.spillForOrder && backlogRemains && await p.spillForOrder()) {
        for (const accept of p.accepted) accept();
      } else {
        admittedCandidates.push(p);
        Object.assign(observed.answers, p.observation.answers);
        observed.positions.push(...p.observation.positions);
      }
    }
    prepared = admittedCandidates;
    if (recovery === 'budget') {
      this.dropBoards(prepared);
      if (overflowChanged && this.credit(0, 0, 0, now)) await this.checkpoint();
      return;
    }
    // Board metadata is capped against receipts still pending or stuck after recovery (CodeRabbit, #428).
    const sightingBytes = (rows: BoardSighting[]) => encode(JSON.stringify(rows)).byteLength + 32;
    let boardCheckpointBytes = [...this.state.pending, ...this.state.stuck ?? []]
      .reduce((sum, item) => sum + (item.boardSightings ? sightingBytes(item.boardSightings) : 0), 0);
    for (const { item } of prepared) {
      if (!item.boardSightings) continue;
      const incoming = sightingBytes(item.boardSightings);
      if (boardCheckpointBytes + incoming <= BOARD_CHECKPOINT_MAX_BYTES) boardCheckpointBytes += incoming;
      else { this.boardLost(item.manifest.receivedAt); delete item.boardSightings; }
    }
    // An hour closes only when nothing from it is pending, including originals received in it this
    // poll before the clock crossed the hour (Neon, #278).
    const closingHours = new Set(Object.keys(this.state.ledgers).filter(h => h < hour(now)
      && !this.state.pending.some(p => hour(p.manifest.receivedAt) === h)
      && !prepared.some(p => hour(p.item.manifest.receivedAt) === h)
      && !durable?.hasOverflowInHour(Date.parse(h + ':00:00Z'))));
    const hasArchiveError = () => this.state.pending.some(p => !movedSet.has(p)) || this.state.failures > failuresBefore;
    const updateReason = () => {
      // Preserve a budget stop until a capture can take new originals again.
      const stillStopped = !prepared.length && BUDGET_REASONS.includes(this.state.reason);
      this.state.reason = hasArchiveError() ? 'archive-error' : this.state.blockedSecrets > blockedBefore ? 'secret-response-rejected' : stillStopped ? this.state.reason : 'ready';
    };
    if (!prepared.length && !closingHours.size && !moved.length) {
      // Save recovered acknowledgments even when nothing new is due.
      if (recovery === 'attempted' || overflowChanged) {
        updateReason();
        if (this.credit(0, 0, 0, now)) await this.checkpoint();
      }
      return;
    }
    // Finished hours close on their own reservation, so new originals waiting for budget never hold
    // them open. Their bytes were kept back when their originals were reserved (keepBytes below).
    const closing = closingHours.size > 0 && r2.available && now >= this.recoverAfter
      && this.credit(closingHours.size * 4096, closingHours.size, closingHours.size, now);
    // New originals/manifests and readbacks, keeping 4096 bytes for every ledger still open afterwards.
    const stillOpen = new Set([...Object.keys(this.state.ledgers).filter(h => !(closing && closingHours.has(h))),
      ...(this.state.overflowSaved || moved.length ? [...this.state.pending, ...moved].map(p => hour(p.manifest.receivedAt)) : []),
      ...prepared.map(p => hour(p.item.manifest.receivedAt))]);
    const bytes = prepared.reduce((sum, p) => sum + p.original.gzip.byteLength + 4096, 0);
    const admitted = prepared.length > 0 && this.credit(bytes, 2 * prepared.length, 2 * prepared.length, now, stillOpen.size * 4096);
    if (!admitted) this.dropBoards(prepared);
    if (!closing && !admitted && !moved.length) {
      // New originals wait for budget; recovered acknowledgments still need saving.
      if ((recovery === 'attempted' || overflowChanged) && this.credit(0, 0, 0, now)) await this.checkpoint();
      return;
    }
    if (admitted) {
      this.state.last = last; this.state.lastAt = lastAt; this.state.records = records;
      this.state.pending.push(...prepared.map(p => p.item));
      publishObserved(observed);
    }
    if (moved.length) {
      this.state.pending.push(...moved);
      this.state.overflowSaved = (this.state.overflowSaved ?? 0) + moved.length;
    }
    try { await this.checkpoint(); }
    catch (error) {
      // Until the checkpoint lands, SQLite owns these receipts and their held bytes.
      if (moved.length) {
        this.state.pending = this.state.pending.filter(p => !moved.includes(p));
        this.state.overflowSaved! -= moved.length;
        this.state.credit.bytes += moved.reduce((sum, p) => sum + p.manifest.gzipBytes + 4096, 0);
        this.state.credit.writes += moved.length;
      }
      throw error;
    }
    if (moved.length) try { durable!.deleteOverflow(moved.map(p => p.key)); }
    catch (error) { this.state.failures++; this.noteError('overflow-delete', error, now); }
    // Pending originals from an older hour must be reconciled before closing it. Ledgers
    // remain in the checkpoint until readback, so a crash retries the exact same body.
    if (closing) for (const h of closingHours) {
      if (!r2.available || now < this.recoverAfter) {
        this.state.credit.bytes += 4096; this.state.credit.a++; this.state.credit.b++;
        continue;
      }
      const ledger = this.state.ledgers[h]!;
      try {
        await this.put(r2, ledgerKey(ledger), encode(JSON.stringify(ledger)), 'application/json');
        delete this.state.ledgers[h];
      } catch (error) {
        if (error !== R2_DEFERRED) { this.state.failures++; this.noteError('ledger', error, now); }
      }
    }
    if (prepared.length && !admitted) {
      if (hasArchiveError()) this.state.reason = 'archive-error';
      return;
    }
    // A few at a time: Cloudflare queues calls past six open connections, and a queued put could time out
    // before it starts (Neon DEEP Nov 26, B1-1). Each original still goes before its manifest.
    await inPool(prepared, UPLOAD_CONNECTIONS, async ({ item, original, manifestBytes, accepted }) => {
      if (!r2.available || now < this.recoverAfter) {
        this.state.credit.a += 2; this.state.credit.b += 2;
        if (this.hold(item, original.gzip, now)) for (const accept of accepted) accept();
        this.boardLost(item.manifest.receivedAt, item);
        return;
      }
      let step = 'original';
      try {
        await this.putOriginal(r2, item.key, original.gzip, original.sum, now);
        step = 'manifest';
        for (const accept of accepted) accept();
        await this.put(r2, item.key + '.manifest.json', manifestBytes, 'application/json');
        this.acknowledge(item, now);
      } catch (error) {
        if (step === 'original' && this.hold(item, original.gzip, now)) for (const accept of accepted) accept();
        // Recovery saves it later, maybe after that night's count, so the count is marked partial now (Neon, #428).
        if (error !== R2_DEFERRED) { this.state.failures++; this.noteError(step, error, now); }
        this.boardLost(item.manifest.receivedAt, item);
      }
    });
    updateReason();
  }
  private async verifyObject(r2: CaptureR2, object: { size: number; arrayBuffer(): Promise<ArrayBuffer> }, size: number, sha256: string,
    onDeferred?: (work: Promise<void>) => void) {
    if (object.size !== size) throw new Error('raw-size');
    const verify = async (buffer: ArrayBuffer) => {
      const bytes = new Uint8Array(buffer);
      if (bytes.byteLength !== size || await hash(bytes) !== sha256) throw new Error('raw-checksum');
    };
    await verify(await r2.run(() => object.arrayBuffer(), onDeferred && (work => onDeferred(work.then(verify)))));
  }
}
