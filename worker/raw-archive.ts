import type { BoardSighting } from './ghost-rollup';
import bindings from 'gtfs-realtime-bindings';
import type { HistoryArchive, HistoryBucket } from './history-archive';
import type { RegionFilter } from './region-raw';
import { countJson, type RecordCount } from './record-count';
import { inPool } from './pool';
import { FEED_RULES, isCheckFeed, type FeedAnswers, type TimedCount } from './data-checks';
import type { RawHeldStore } from './raw-held';
import { holdRoom, ledgerKey, RawPacking, rawHour as hour, rawHourDue, sumRawCounts, type RawFeed } from './raw-packing';

// Alerts are saved raw only (D84: "All the data, save all the data."); nothing in Dale reads them yet.
export { type RawFeed } from './raw-packing';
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
export interface Counts { count: number; rawBytes: number; gzipBytes: number; identical: number }
export interface Manifest extends Counts {
  v: 1; feed: RawFeed; receivedAt: number; sha256: string; gzipSHA256: string;
  upstreamHeaderTimestamp: number | null;
  filtered?: RegionFilter; label?: string;
}
interface Pending { key: string; ledgerHour?: string; manifest: Manifest; boardSightings?: BoardSighting[]; originalVerified?: true }
const streamOf = ({ feed, label }: { feed: RawFeed; label?: string }) => label ? `${feed}:${label}` : feed;
/** save() returns false when the rows were not indexed. failed() takes the bundle's receipt time. */
interface BoardIndex {
  save(rows: BoardSighting[], now: number): boolean;
  failed(receivedAt: number): void;
  prepare?(rows: BoardSighting[], now: number): (() => void) | undefined;
  committed?(): void;
}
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
// The capture window gates new calls. An issued call gets its full per-call limit.
const R2_CAPTURE_MS = 15_000, R2_CALL_MS = 12_000, R2_MIN_CALL_MS = 1_000, RECOVER_RECEIPTS_PER_POLL = 8;
// Held and overflow answers can drain at up to 32 per capture (3,840 an hour at a 30 s pace).
// Start serially until recovery succeeds and stop starting new items after the first failure.
export const RECOVER_PER_POLL = 32;
// After a failed recovery the next tries wait 30 seconds, doubling to at most 8 minutes, so a long R2 outage does not
// spend one failed get a poll for hours. Any original or manifest that saves resets the wait (Neon Dec03 c on #392).
export const RECOVER_WAIT_MIN_MS = 30_000, RECOVER_WAIT_MAX_MS = 8 * 60_000;
export interface Ledger { hour: string; feeds: Partial<Record<RawFeed, Counts>>; events?: Partial<Record<RawFeed, Record<string, number>>> }
export interface RawArchiveState {
  v: 1; credit: { bytes: number; a: number; b: number; writes: number; day: string };
  /** Keyed by feed, or feed:label for BUSDV2 modes. */
  last: Partial<Record<string, string>>; lastAt: Partial<Record<string, number>>; ledgers: Record<string, Ledger>;
  /** failures counts only our own save errors (R2, checksum, ledger). A source that timed out or answered with an
   *  error is a sourceError instead: nothing was lost on our side (Jeff, Nov 30, 2026: "why do we have 47 errors?").
   *  sourceErrors is absent in older checkpoints, whose failures still include source errors from before this split. */
  pending: Pending[]; reason: string; failures: number; missing: number; blockedSecrets: number; sourceErrors?: number;
  lastLimit?: { reason: 'free-storage-budget' | 'free-operation-budget' | 'sql-write-budget'; at: number };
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
  pendingFirst?: true; // Give pending receipts one turn after a stuck retry runs out of starts.
  /** Originals saved on a later poll from bytes kept after their first upload failed (absent in older checkpoints). */
  heldSaved?: number;
  overflowSaved?: number;
  overflowProbeArmed?: true;
}
export const newRawArchiveState = (): RawArchiveState => ({ v: 1, credit: { bytes: 0, a: 0, b: 0, writes: 0, day: '' },
  last: {}, lastAt: {}, ledgers: {}, pending: [], reason: 'waiting', failures: 0, missing: 0, blockedSecrets: 0 });
const encode = (text: string) => new TextEncoder().encode(text);
// Leave room to remember a verified original while its manifest is still pending.
const receiptBytes = ({ key, manifest }: Pending) => encode(JSON.stringify({ key, manifest, originalVerified: true })).byteLength + 1;
function receiptRoom(pending: Pending[], stuck: Pending[]) {
  const counts = new Map<RawFeed, number>();
  let count = stuck.length, bytes = stuck.reduce((sum, item) => sum + receiptBytes(item), 0);
  const add = (item: Pending) => {
    const { feed } = item.manifest;
    counts.set(feed, (counts.get(feed) ?? 0) + 1);
    count++;
    bytes += receiptBytes(item);
  };
  for (const item of pending) add(item);
  const full = (feed: RawFeed) => count >= PENDING_TOTAL || (counts.get(feed) ?? 0) >= PENDING_PER_FEED;
  const fullBytes = (item: Pending) => bytes + receiptBytes(item) > RECEIPT_CHECKPOINT_MAX_BYTES;
  return { add, full, fullBytes };
}
function updateRecords(records: Record<string, RecordCount>, stream: string, counted: Record<string, RecordCount>) {
  // A readable bundle replaces its whole-bundle count; an empty one also clears old per-answer counts.
  if (!(stream in counted)) delete records[stream];
  else if (counted[stream]!.records === 0) for (const key of Object.keys(records)) if (key.startsWith(`${stream}/`)) delete records[key];
  Object.assign(records, counted);
}
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(n => n.toString(16).padStart(2, '0')).join('');
const digest = async (bytes: Uint8Array<ArrayBuffer>) => crypto.subtle.digest('SHA-256', bytes);
const hash = async (bytes: Uint8Array<ArrayBuffer>) => hex(await digest(bytes));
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
type R2Ops = { a: number; b: number };
const R2_NOT_STARTED = new Error('raw-notstarted');
class CaptureR2 {
  private timedOut = false;
  constructor(private deadline: number) {}
  get available() { return !this.timedOut && this.deadline - Date.now() >= R2_MIN_CALL_MS; }
  async run<T>(ops: R2Ops, kind: keyof R2Ops, call: () => Promise<T>): Promise<T> {
    if (!this.available) throw R2_NOT_STARTED;
    ops[kind]--;
    let timer!: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('raw-timeout')), R2_CALL_MS);
      }), call()]);
    } catch (error) {
      if (errorCode(error) === 'raw-timeout') this.timedOut = true;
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
  private backOffRecovery(now: number, elapsed = 0) {
    this.recoverWait = Math.min(RECOVER_WAIT_MAX_MS, Math.max(RECOVER_WAIT_MIN_MS, this.recoverWait * 2));
    this.recoverAfter = now + Math.floor(Math.max(0, elapsed) / 1000) * 1000 + this.recoverWait;
  }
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
  private async restore(item: Pending, now: number, r2: CaptureR2, ops: R2Ops) {
    const { key, manifest } = item;
    const gzip = this.held.get(key) ?? this.durable?.read(key, manifest.gzipBytes, manifest.gzipSHA256);
    if (gzip === undefined) return false;
    const sum = gzip && await digest(gzip);
    if (!gzip || !sum || gzip.byteLength !== manifest.gzipBytes || hex(sum) !== manifest.gzipSHA256) {
      this.release(key, now);
      this.noteError('hold', new Error('raw-checksum'), now);
      return false;
    }
    await this.put(r2, ops, key, gzip, 'application/gzip', sum);
    // A saved original shows R2 is taking writes, so a later manifest failure waits the shortest time (CodeRabbit, #393).
    this.recovered();
    this.state.heldSaved = (this.state.heldSaved ?? 0) + 1;
    return true;
  }
  constructor(private state: RawArchiveState, private archive: Pick<HistoryArchive, 'reserveRaw'>,
    private bucket: HistoryBucket, private checkpoint: () => Promise<void>, private boardIndex?: BoardIndex,
    private durable?: RawHeldStore, private overflowEnabled = false, private packing?: RawPacking) {
    if (!overflowEnabled) delete state.overflowProbeArmed;
    // After a restart, a saved original with board rows may wait many polls for recovery, maybe past that night's
    // count, so its receipt time is marked now; saving it later still indexes its rows (CodeRabbit, #428).
    for (const item of [...state.pending, ...state.stuck ?? []]) this.boardLost(item.manifest.receivedAt, item);
  }

  /** `keepBytes` must remain after this use: storage held back so each open hourly ledger can
   *  always be closed, even once the raw byte stop refuses new originals (Neon, #278). */
  private credit(bytes: number, a: number, b: number, now: number, keepBytes = 0, checkpointWrites = 1): boolean {
    const c = this.state.credit, day = new Date(now).toISOString().slice(0, 10);
    // SQL grants are daily. Operation grants expire after the UTC day they were bought in:
    // their durable rolling-day reservation must never be reused after it ages out.
    if (c.day !== day) { c.writes = 0; c.a = 0; c.b = 0; c.day = day; }
    const need = bytes + keepBytes;
    let addBytes = c.bytes < need ? Math.ceil((need - c.bytes) / 8_388_608) * 8_388_608 : 0;
    const shortA = Math.max(0, a - c.a), shortB = Math.max(0, b - c.b);
    let addA = shortA ? Math.max(64, shortA) : 0, addB = shortB ? Math.max(64, shortB) : 0;
    const addWrites = c.writes < checkpointWrites ? 128 : 0;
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
        this.noteBudgetStop(reason, now);
        return false;
      }
      c.bytes += addBytes; c.a += addA; c.b += addB; c.writes += addWrites;
    }
    c.bytes -= bytes; c.a -= a; c.b -= b; c.writes -= checkpointWrites;
    return true;
  }
  private noteBudgetStop(reason: string, now: number) {
    // Repeated refusals keep the original stop time so rail gets its hourly retry.
    if (!BUDGET_REASONS.includes(this.state.reason) || this.state.budgetAt === undefined) this.state.budgetAt = now;
    if (reason === 'free-storage-budget' || reason === 'free-operation-budget' || reason === 'sql-write-budget')
      this.state.lastLimit = { reason, at: now };
    this.state.reason = reason;
  }
  private refundOps({ a, b }: R2Ops) { this.state.credit.a += a; this.state.credit.b += b; }
  /** `known` is the SHA-256 the caller already took of these exact bytes, so each body is hashed once (Neon DEEP Nov 26). */
  private async put(r2: CaptureR2, ops: R2Ops, key: string, bytes: Uint8Array<ArrayBuffer>, contentType: string, known?: ArrayBuffer) {
    const sum = known ?? await digest(bytes);
    // A conditional-create collision proceeds to the same mandatory readback as a new write.
    await r2.run(ops, 'a', () => this.bucket.put(key, bytes.buffer, { onlyIf: { etagDoesNotMatch: '*' }, sha256: sum, storageClass: 'Standard',
      httpMetadata: { contentType, cacheControl: 'private, no-store' } }));
    if (!await this.verifiedRead(r2, ops, key, bytes.byteLength, hex(sum))) throw new Error('raw-size');
  }
  private async proveCreate(r2: CaptureR2, ops: R2Ops, key: string, bytes: Uint8Array<ArrayBuffer>, contentType: string, sum: ArrayBuffer) {
    const stored = await r2.run(ops, 'a', () => this.bucket.put(key, bytes.buffer, {
      onlyIf: { etagDoesNotMatch: '*' }, sha256: sum, storageClass: 'Standard',
      httpMetadata: { contentType, cacheControl: 'private, no-store' },
    })) as { size?: number } | null;
    if (stored !== null) {
      if (stored?.size !== bytes.byteLength) throw new Error('raw-size');
    } else if (!await this.verifiedRead(r2, ops, key, bytes.byteLength, hex(sum))) throw new Error('raw-size');
  }

  private async verifiedRead(r2: CaptureR2, ops: R2Ops, key: string, size: number, sha256: string) {
    const bytes = await r2.run(ops, 'b', async () => {
      const object = await this.bucket.get(key);
      if (!object) return null;
      if (object.size !== size) throw new Error('raw-size');
      return new Uint8Array(await object.arrayBuffer());
    });
    if (!bytes) return false;
    if (bytes.byteLength !== size || await hash(bytes) !== sha256) throw new Error('raw-checksum');
    return true;
  }
  /** A pending item keeps just its key and manifest in the checkpoint. One immediate retry, on its own
   *  operation credit, saves it while the bytes are still here (Dec 1, 2026: 15 captures lost in 50 rush-hour
   *  minutes). The conditional create makes a retry safe when the first put landed but answered late. */
  private async putOriginal(r2: CaptureR2, ops: R2Ops, key: string, gzip: Uint8Array<ArrayBuffer>, gzipSum: ArrayBuffer, now: number) {
    // Record the first error here. The caller accounts for the outcome after any retry.
    try { await this.put(r2, ops, key, gzip, 'application/gzip', gzipSum); this.recovered(); return; } catch (error) {
      if (error === R2_NOT_STARTED) throw error;
      this.noteError('first-try', error, now);
      if (!r2.available || !this.credit(0, 1, 1, now)) throw error;
    }
    // The retry's debit is saved before its R2 calls, so a restart cannot spend the same credit twice
    // (Codex and CodeRabbit, #357). A failed save stops the retry and counts as this item's failure.
    await this.checkpoint();
    const retry = { a: 1, b: 1 };
    try { await this.put(r2, retry, key, gzip, 'application/gzip', gzipSum); }
    catch (error) {
      if (error === R2_NOT_STARTED) this.refundOps(retry);
      throw error;
    }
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
    const m = item.manifest, receiptHour = hour(m.receivedAt);
    const h = this.countHour(item.ledgerHour ?? receiptHour, now);
    const current = this.state.ledgers[h] ??= { hour: h, feeds: {} };
    sumRawCounts(current, m.feed, m);
    if (h !== receiptHour) this.addEvent(current, m.feed, 'late:' + receiptHour);
    this.state.pending = this.state.pending.filter(p => p !== item);
  }
  private countHour(receipt: string, now: number) {
    return this.packing?.mark(receipt) ? hour(now) : receipt;
  }
  private addEvent(ledger: Ledger, feed: RawFeed, code: string) {
    const events = (ledger.events ??= {})[feed] ??= {};
    events[code] = (events[code] ?? 0) + 1;
  }
  private get packClosing() {
    return !!this.packing && (this.packing.configured || this.packing.packedCount() > 0 || this.packing.count() > 0
      || this.packing.marks().some(mark => mark.closedAt === null));
  }
  private openHours() {
    return new Set([...Object.keys(this.state.ledgers), ...this.packing?.hours() ?? [],
      ...this.state.pending.map(item => item.ledgerHour ?? hour(item.manifest.receivedAt))]
      .filter(h => !this.packing?.mark(h)));
  }
  private newLedgerHour(receipt: string, now: number) {
    if (this.packing?.mark(receipt)) return hour(now);
    // A previous Worker could have closed this hour without a seal, or its seal may have expired.
    if ((this.packing?.configured || this.packing?.hasTables) && rawHourDue(receipt, now) && !this.openHours().has(receipt)
      && !this.durable?.hasOverflowInHour(receipt)) return hour(now);
    return receipt;
  }

  private recoveryCost(item: Pending) {
    if (item.originalVerified) return { a: 1, b: 1 };
    const kept = this.hasHeld(item.key) ? 1 : 0;
    return { a: 1 + kept, b: 2 + kept };
  }
  /** Resolve a raw receipt to its verified original, uploading it again from held bytes if R2 lacks it. */
  private async reconcile(item: Pending, now: number, r2: CaptureR2, ops: R2Ops) {
    const { key, manifest } = item;
    if (!item.originalVerified) {
      if (!await this.verifiedRead(r2, ops, key, manifest.gzipBytes, manifest.gzipSHA256)
        && !await this.restore(item, now, r2, ops)) return false;
      item.originalVerified = true;
    }
    try {
      await this.put(r2, ops, key + '.manifest.json', encode(JSON.stringify(manifest)), 'application/json');
      this.release(key, now);
    } catch (error) {
      if (error !== R2_NOT_STARTED) delete item.originalVerified;
      throw error;
    }
    return true;
  }
  /** One stuck original an hour gets its manifest written. Its hour already closed, so its ledger is not
   *  reopened (that would write a second ledger for a finished hour): it is counted as recovered instead. */
  private async retryStuck(now: number, r2: CaptureR2) {
    const stuck = this.state.stuck, item = stuck?.[0];
    if (!stuck || !item || !r2.available || now < this.recoverAfter || now - (this.state.stuckTriedAt ?? -Infinity) < STUCK_RETRY_MS) return;
    const ops = this.recoveryCost(item);
    if (!this.credit(0, ops.a, ops.b, now)) return;
    const triedBefore = this.state.stuckTriedAt;
    this.state.stuckTriedAt = now;
    await this.checkpoint();
    try {
      if (!await this.reconcile(item, now, r2, ops)) this.markMissing(item);
      else {
        this.indexBoard(item, now);
        this.state.stuckRecovered = (this.state.stuckRecovered ?? 0) + 1;
        this.recovered(); // a saved manifest shows R2 is back, so pending recovery stops waiting (CodeRabbit, #393)
      }
      stuck.shift();
    } catch (error) {
      if (error !== R2_NOT_STARTED) { this.state.failures++; this.noteError('stuck', error, now); stuck.push(stuck.shift()!); }
      // An unstarted step leaves the hourly retry available, but pending receipts get the next turn.
      else {
        this.refundOps(ops);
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
    // When the newest answer was saved (or kept for the next upload), so a stop that set no reason still shows.
    const lastSavedAt = Object.values(this.state.lastAt).reduce<number | null>((newest, at) => Math.max(newest ?? 0, at ?? 0), null);
    return { configured: true, reason: this.state.reason, lastSavedAt, failures: this.state.failures, sourceErrors: this.state.sourceErrors ?? 0, missing: this.state.missing,
      blockedSecrets: this.state.blockedSecrets, pending: this.state.pending.length, stuck: this.state.stuck?.length ?? 0, stuckRecovered: this.state.stuckRecovered ?? 0, retrySaved: this.state.retrySaved ?? 0,
      heldSaved: this.state.heldSaved ?? 0, heldNow: this.held.size + (this.durable?.count() ?? 0), errors: this.state.errors ?? {},
      overflowNow: this.durable?.overflowCount() ?? 0, overflowSaved: this.state.overflowSaved ?? 0,
      packingNow: this.packing?.count() ?? 0, packedOpen: this.packing?.packedCount() ?? 0,
      hoursUTC: this.packing?.visibleLedgers(this.state.ledgers) ?? Object.values(this.state.ledgers), records: this.state.records ?? {} };
  }
  /** Fixed codes only, never upstream error text. Oversized streams have no saved/truncated original. */
  recordFailure(feed: RawFeed, code: string, at: number, checks?: RawCheckPoll, stream: string = feed, emptyBody?: true) {
    const safe = ['response-too-large', 'request-ceiling', 'authentication-cooldown', 'sql-write-budget', 'access-denied', 'rate-limited', 'http-error', 'empty-response',
      'timed-out', 'network-error', 'invalid-token', 'invalid-response', 'redirect-refused', 'configuration-missing', 'token-limit'].includes(code) ? code : 'unknown-error';
    const h = this.countHour(hour(at), this.packing?.now(at) ?? at);
    const ledger = this.state.ledgers[h] ??= { hour: h, feeds: {} };
    this.addEvent(ledger, feed, safe);
    this.state.sourceErrors = (this.state.sourceErrors ?? 0) + 1;
    if (safe === 'response-too-large') this.state.missing++;
    if (checks) noteRawCheckFailure(checks, stream, emptyBody ? 'empty-response' : safe, at);
  }
  private reserveOverflowMoves(durable: RawHeldStore, spool: Pending[], room: ReturnType<typeof receiptRoom>, now: number) {
    const queued = new Set([...this.state.pending, ...this.state.stuck ?? []].map(p => p.key));
    const hours = this.openHours();
    const fullFeeds = new Set<RawFeed>(), moved: Pending[] = [];
    for (const item of spool) {
      const { feed, receivedAt, gzipBytes } = item.manifest;
      if (queued.has(item.key) || fullFeeds.has(feed) || room.full(feed)) continue;
      const ledgerHour = this.countHour(item.ledgerHour ?? hour(receivedAt), now), bytes = gzipBytes + 4096;
      const keep = (hours.size + (hours.has(ledgerHour) ? 0 : 1)) * 4096;
      // Recovery pays for the R2 operations. The move pays for bytes and the later SQLite delete.
      if (room.fullBytes(item) || !this.credit(bytes, 0, 0, now, keep)) {
        fullFeeds.add(feed);
        continue;
      }
      if (!durable.reserveOverflowDelete(now)) {
        this.state.credit.bytes += bytes;
        this.state.credit.writes++;
        break;
      }
      moved.push(item);
      room.add(item);
      hours.add(ledgerHour);
    }
    return moved;
  }
  private async recoverPending(now: number, entered: number, r2: CaptureR2, blocked: Set<string>, hasOverflow: boolean) {
    if (!r2.available || now < this.recoverAfter || !this.state.pending.length) return 'idle';
    const catchUp = hasOverflow || this.state.pending.some(p => this.hasHeld(p.key));
    const limit = catchUp ? RECOVER_PER_POLL : RECOVER_RECEIPTS_PER_POLL;
    let recovering = this.state.pending.filter(p => !blocked.has(p.key)).slice(0, limit);
    if (!recovering.length) return 'idle';
    // Reserve the original lookup, the manifest and its readback, plus any restore from held bytes.
    // Near a budget stop, recover the largest batch that still fits before giving up (Neon, #483).
    const cost = (items: Pending[]) => items.map(item => this.recoveryCost(item))
      .reduce((t, c) => ({ a: t.a + c.a, b: t.b + c.b }), { a: 0, b: 0 });
    const before = { reason: this.state.reason, budgetAt: this.state.budgetAt, lastLimit: this.state.lastLimit };
    for (let total = cost(recovering); !this.credit(0, total.a, total.b, now); total = cost(recovering)) {
      if (recovering.length === 1) return 'budget';
      recovering = recovering.slice(0, Math.ceil(recovering.length / 2));
      // A smaller batch that fits is not a budget stop, so the refusal above must not show as one.
      Object.assign(this.state, before);
    }
    const costs = new Map(recovering.map(item => [item, this.recoveryCost(item)]));
    await this.checkpoint();
    let failed: Pending | undefined;
    const unfinished: Pending[] = [];
    const recover = async (item: Pending) => {
      if (failed || !r2.available) return false;
      const ops = costs.get(item)!;
      try {
        const reconciled = await this.reconcile(item, now, r2, ops);
        costs.delete(item);
        if (!reconciled) {
          this.markMissing(item);
          this.state.pending = this.state.pending.filter(p => p !== item);
          return false;
        }
        this.acknowledge(item, now); this.recovered();
        return true;
      } catch (error) {
        if (error !== R2_NOT_STARTED) {
          costs.delete(item);
          failed ??= item;
          this.state.failures++; this.noteError('recover', error, now); this.boardLost(item.manifest.receivedAt, item);
        } else unfinished.push(item);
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
    // Only operations never issued can be refunded. A crash before checkpoint keeps the debit.
    for (const ops of costs.values()) this.refundOps(ops);
    if (unfinished.length) {
      const moved = new Set(unfinished);
      this.state.pending = [...this.state.pending.filter(p => !moved.has(p)),
        ...this.state.pending.filter(p => moved.has(p))];
    }
    if (failed) {
      this.backOffRecovery(now, Date.now() - entered);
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
  private drainingPacks = false;
  async capture(responses: RawResponse[], now: number, secrets: string[], checks?: RawCheckPoll): Promise<void> {
    const r2 = new CaptureR2(Date.now() + R2_CAPTURE_MS);
    await this.captureSingles(responses, now, secrets, checks, r2);
    const packing = this.packing;
    if (!packing || (!packing.hasTables && !packing.configured) || this.drainingPacks) return;
    this.drainingPacks = true;
    try {
      await packing.drain(this.state, now, {
        available: at => r2.available && at >= this.recoverAfter,
        blocked: h => this.state.pending.some(p => (p.ledgerHour ?? hour(p.manifest.receivedAt)) === h)
          || !!this.durable?.hasOverflowInHour(h),
        openHours: () => this.openHours(),
        credit: (bytes, a, b, at, keep, writes) => this.credit(bytes, a, b, at, keep, writes),
        checkpoint: () => this.checkpoint(),
        refund: ops => this.refundOps(ops),
        writeBudgetStop: at => this.noteBudgetStop('sql-write-budget', at),
        prove: async (ops, key, bytes, type, sum, at) => {
          if (hour(packing.now(at)).slice(0, 10) !== hour(at).slice(0, 10)) throw R2_NOT_STARTED;
          try { await this.proveCreate(r2, ops, key, bytes, type, sum); }
          catch (error) {
            if (error !== R2_NOT_STARTED) this.backOffRecovery(packing.now(at));
            throw error;
          }
          this.recovered();
        },
        failed: async (step, error, at) => {
          if (error === R2_NOT_STARTED) return;
          this.state.failures++;
          this.noteError(step, error, at);
          this.state.reason = 'archive-error';
          if (this.credit(0, 0, 0, at)) await this.checkpoint();
        },
      });
    } finally { this.drainingPacks = false; }
  }

  private async captureSingles(responses: RawResponse[], now: number, secrets: string[], checks: RawCheckPoll | undefined, r2: CaptureR2): Promise<void> {
    // `now` is read just before this call, so time spent here is measured from this point (CodeRabbit, #393).
    const entered = Date.now();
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
          const { probe, ledgerHour, ...receipt } = JSON.parse(manifest) as Manifest & { probe?: true; ledgerHour?: string };
          const item = { key, manifest: receipt, ...(ledgerHour ? { ledgerHour } : {}) };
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
      ? await this.recoverPending(now, entered, r2, blocked, spool.length > 0)
      : undefined;
    delete this.state.pendingFirst;
    if (!blocked.has(this.state.stuck?.[0]?.key ?? '')) await this.retryStuck(now, r2);
    const probeArmed = this.state.overflowProbeArmed;
    let overflowChanged = false;
    // Stage receipt comparisons until credit and recovery allow the new intents to commit.
    const last = { ...this.state.last }, lastAt = { ...this.state.lastAt };
    const remember = ({ manifest }: Pending, counted: Record<string, RecordCount>, state = this.state) => {
      const stream = streamOf(manifest);
      if ((state.lastAt[stream] ?? -Infinity) <= manifest.receivedAt) {
        state.last[stream] = manifest.sha256;
        state.lastAt[stream] = manifest.receivedAt;
        updateRecords(state.records ??= {}, stream, counted);
      }
    };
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
      observation: RawCheckPoll; accepted: (() => void)[];
      counted: Record<string, RecordCount>; spill: () => boolean; spillForOrder: boolean }[] = [];
    const unresolved = [...this.state.pending, ...this.state.stuck ?? []];
    const initialRoom = receiptRoom(this.state.pending, this.state.stuck ?? []);
    for (const response of responses) {
      // A label (BUSDV2 mode) makes answers received in the same millisecond distinct responses.
      const duplicate = unresolved.find(p => p.manifest.feed === response.feed && p.manifest.receivedAt === response.receivedAt && p.manifest.label === response.label);
      if (duplicate) {
        if (response.onAccepted && (duplicate.originalVerified || durable?.has(duplicate.key))) response.onAccepted();
        continue;
      }
      if (this.packing?.hasAnswer(response.feed, response.receivedAt, response.label) || durable?.hasOverflowAnswer(response.feed, response.receivedAt, response.label)) { response.onAccepted?.(); continue; }
      const full = initialRoom.full(response.feed);
      const receiptHour = hour(response.receivedAt), ledgerHour = this.newLedgerHour(receiptHour, now);
      const pack = ledgerHour === receiptHour && this.packing?.eligible(response.feed, response.receivedAt, now);
      if (full && !this.overflowEnabled && !pack) {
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
        const item: Pending = { key, manifest, ...(ledgerHour !== receiptHour ? { ledgerHour } : {}) };
        const receiptFull = initialRoom.fullBytes(item);
        if (receiptFull && !this.overflowEnabled && !pack) {
          this.state.missing++; this.boardLost(response.receivedAt, response); continue;
        }
        // A probe tests the spool without changing the path for other answers.
        const hasBacklog = this.overflowEnabled && (durable?.hasOverflowBacklog(response.feed) ?? false);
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
        if (pack) {
          const packing = this.packing!, holdAt = packing.now(now), bytes = holdRoom(manifest);
          const open = this.openHours();
          open.add(receiptHour);
          const boardRows = response.boardSightings, boardIndex = this.boardIndex;
          const prepareBoard = boardRows?.length && boardIndex ? () => boardIndex.prepare?.(boardRows, holdAt) : undefined;
          let kept = false;
          if (this.credit(bytes, 0, 0, holdAt, open.size * 4096, 0)) {
            // Its bytes are set aside by now, so an earlier storage stop is over. A secret refused in this same poll still shows.
            const over = ['waiting', 'free-storage-budget'].includes(this.state.reason)
              || (this.state.reason === 'secret-response-rejected' && this.state.blockedSecrets === blockedBefore);
            const next = { ...this.state, reason: over ? 'ready' : this.state.reason, last: { ...this.state.last }, lastAt: { ...this.state.lastAt }, records: { ...this.state.records } };
            remember(item, counted, next);
            if (response.boardIndexDropped) this.boardLost(response.receivedAt);
            try {
              kept = packing.hold(manifest, gzip, holdAt, next, prepareBoard);
            } catch { /* A refused SQLite commit leaves the original available for the direct path. */ }
            if (!kept) this.state.credit.bytes += bytes;
            else {
              Object.assign(this.state, next);
              packing.committed(manifest);
              if (prepareBoard) boardIndex?.committed?.();
              publishObserved(observation);
              last[stream] = sha256; lastAt[stream] = response.receivedAt;
              for (const accept of accepted) accept();
              continue;
            }
          }
          if (!this.overflowEnabled && (full || receiptFull)) {
            this.state.missing++;
            this.boardLost(response.receivedAt, response);
            continue;
          }
        }
        const saveOverflow = (probe: boolean) => {
          let result: 'saved' | 'limit' | 'budget' | undefined;
          try {
            result = durable?.saveOverflow(key, gzip, manifest.gzipSHA256, now, { feed: response.feed, at: response.receivedAt,
              manifest: JSON.stringify({ ...manifest, ...(probe ? { probe: true } : {}),
                ...(item.ledgerHour ? { ledgerHour: item.ledgerHour } : {}) }) }) ?? 'budget';
          } catch (error) {
            this.state.failures++; this.noteError('overflow', error, now);
          }
          if (result === 'saved') {
            if (probe) delete this.state.overflowProbeArmed;
            else spilledFeeds.add(response.feed);
            overflowChanged = true;
            remember(item, counted);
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
          if (saveOverflow(!!probe)) {
            last[stream] = sha256; lastAt[stream] = response.receivedAt;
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
        // The checkpoint cap is applied after recovery, once recovered receipts have left pending.
        const boardSightings = this.boardIndex && response.boardSightings?.length ? response.boardSightings : undefined;
        if (response.boardIndexDropped) this.boardLost(response.receivedAt);
        if (boardSightings) item.boardSightings = boardSightings;
        prepared.push({ item, original, observation, accepted, counted,
          spill: () => saveOverflow(false), spillForOrder: checkMovesFirst });
        initialRoom.add(item);
        last[stream] = sha256; lastAt[stream] = response.receivedAt;
      } catch (error) { this.state.failures++; this.noteError('prepare', error, now); this.boardLost(response.receivedAt, response); }
    }
    // Recovery buys no new bytes: each pending receipt already has room for its manifest.
    const recovery = earlyRecovery ?? await this.recoverPending(now, entered, r2, blocked, spool.length > 0)
      .catch(error => { this.dropBoards(prepared); throw error; });
    const room = receiptRoom(this.state.pending, this.state.stuck ?? []);
    // With overflow switched off, reserve space for new answers before draining existing rows:
    // there is no spill fallback for the new answers in this mode.
    if (!this.overflowEnabled) for (const { item } of prepared) room.add(item);
    const moved = durable && spool.length && recovery !== 'budget' && now >= this.recoverAfter
      ? this.reserveOverflowMoves(durable, spool, room, now) : [];
    const movedSet = new Set(moved);
    const admittedCandidates: typeof prepared = [];
    // Feeds that spilled an older answer in this loop: a newer answer must not be admitted ahead of it.
    const spilledNow = new Set<RawFeed>();
    for (const p of prepared) {
      const feed = p.item.manifest.feed;
      const backlogRemains = spilledFeeds.has(feed) || backlog.get(feed)?.some(item => !movedSet.has(item));
      const fits = !this.overflowEnabled || !(room.full(feed) || room.fullBytes(p.item));
      if ((!fits || spilledNow.has(feed) || (p.spillForOrder && backlogRemains)) && p.spill()) {
        spilledNow.add(feed);
        for (const accept of p.accepted) accept();
      } else if (fits) {
        if (this.overflowEnabled) room.add(p.item);
        admittedCandidates.push(p);
        Object.assign(observed.answers, p.observation.answers);
        observed.positions.push(...p.observation.positions);
      } else {
        this.state.missing++;
        this.boardLost(p.item.manifest.receivedAt, p.item);
      }
    }
    prepared = admittedCandidates;
    if (recovery === 'budget') {
      // New originals are lost when recovery stops on the budget, so they count as missing like any other refusal.
      // A budget stop can lose this health count on restart before the next checkpoint. Saved data is unaffected.
      this.state.missing += prepared.length;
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
    const packClosing = this.packClosing;
    const closingHours = new Set(Object.keys(this.state.ledgers).filter(h => !packClosing && !this.packing?.mark(h) && h < hour(now)
      && !this.state.pending.some(p => (p.ledgerHour ?? hour(p.manifest.receivedAt)) === h)
      && !prepared.some(p => (p.item.ledgerHour ?? hour(p.item.manifest.receivedAt)) === h)
      && !durable?.hasOverflowInHour(h)));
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
    // Finished hours close on their own reservation even when the budget refuses new originals.
    // Their bytes were kept back when their originals were reserved (keepBytes below).
    const closing = closingHours.size > 0 && r2.available && now >= this.recoverAfter
      && this.credit(closingHours.size * 4096, closingHours.size, closingHours.size, now);
    // New originals/manifests and readbacks, keeping 4096 bytes for every ledger still open afterwards.
    const stillOpen = new Set([...Object.keys(this.state.ledgers).filter(h => !this.packing?.mark(h) && !(closing && closingHours.has(h))),
      ...(this.state.overflowSaved || moved.length ? [...this.state.pending, ...moved]
        .map(p => this.countHour(p.ledgerHour ?? hour(p.manifest.receivedAt), now)).filter(h => !this.packing?.mark(h)) : []),
      ...prepared.map(p => p.item.ledgerHour ?? hour(p.item.manifest.receivedAt)),
      ...[...this.packing?.hours() ?? []].filter(h => !this.packing?.mark(h))]);
    const bytes = prepared.reduce((sum, p) => sum + p.original.gzip.byteLength + 4096, 0);
    const admitted = prepared.length > 0 && this.credit(bytes, 2 * prepared.length, 2 * prepared.length, now, stillOpen.size * 4096);
    if (!admitted && prepared.length) {
      // A budget stop can lose this health count on restart before the next checkpoint. Saved data is unaffected.
      this.state.missing += prepared.length;
      this.dropBoards(prepared);
    }
    if (!closing && !admitted && !moved.length) {
      // Refused originals are lost; recovered acknowledgments still need saving.
      if ((recovery === 'attempted' || overflowChanged) && this.credit(0, 0, 0, now)) await this.checkpoint();
      return;
    }
    if (moved.length) {
      this.state.pending.push(...moved);
      this.state.overflowSaved = (this.state.overflowSaved ?? 0) + moved.length;
    }
    if (admitted) {
      for (const { item, counted } of prepared) {
        remember(item, counted);
        this.state.pending.push(item);
      }
      publishObserved(observed);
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
      const ops = { a: 1, b: 1 };
      const ledger = this.state.ledgers[h]!;
      try {
        await this.put(r2, ops, ledgerKey(ledger), encode(JSON.stringify(ledger)), 'application/json');
        delete this.state.ledgers[h];
      } catch (error) {
        if (error === R2_NOT_STARTED) {
          this.refundOps(ops);
          if (ops.a) this.state.credit.bytes += 4096;
        } else { this.state.failures++; this.noteError('ledger', error, now); }
      }
    }
    if (prepared.length && !admitted) {
      if (hasArchiveError()) this.state.reason = 'archive-error';
      return;
    }
    // A few at a time: Cloudflare queues calls past six open connections, and a queued put could time out
    // before it starts (Neon DEEP Nov 26, B1-1). Each original still goes before its manifest.
    await inPool(prepared, UPLOAD_CONNECTIONS, async ({ item, original, accepted }) => {
      if (!r2.available || now < this.recoverAfter) {
        this.state.credit.a += 2; this.state.credit.b += 2;
        if (this.hold(item, original.gzip, now)) for (const accept of accepted) accept();
        this.boardLost(item.manifest.receivedAt, item);
        return;
      }
      let step = 'original';
      const ops = { a: 2, b: 2 };
      try {
        await this.putOriginal(r2, ops, item.key, original.gzip, original.sum, now);
        item.originalVerified = true;
        step = 'manifest';
        for (const accept of accepted) accept();
        await this.put(r2, ops, item.key + '.manifest.json', encode(JSON.stringify(item.manifest)), 'application/json');
        this.acknowledge(item, now);
      } catch (error) {
        if (step === 'original' && this.hold(item, original.gzip, now)) for (const accept of accepted) accept();
        // Recovery saves it later, maybe after that night's count, so the count is marked partial now (Neon, #428).
        if (error === R2_NOT_STARTED) this.refundOps(ops);
        else { delete item.originalVerified; this.state.failures++; this.noteError(step, error, now); }
        this.boardLost(item.manifest.receivedAt, item);
      }
    });
    updateReason();
  }
}
