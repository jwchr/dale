import { digestHex as hex, sha256 as sha } from './archive-digest';
import { archiveUsage, debitArchiveUsage } from './archive-ledger';
import { HistoryJournal, type ArchiveReceipt, type HistoryStorage } from './history-journal';

interface ArchiveObject { size: number; arrayBuffer(): Promise<ArrayBuffer> }
export interface HistoryBucket {
  put(key: string, body: ArrayBuffer, options: { onlyIf: { etagDoesNotMatch: string }; sha256: ArrayBuffer; storageClass: 'Standard'; httpMetadata: { contentType: string; cacheControl: string } }): Promise<unknown>;
  get(key: string): Promise<ArchiveObject | null>;
}
// D86, paid R2 (Jeff, Nov 26, 2026, on raising the guards: "Yeah, okay, sure, do that to Cloudflare. I just signed up for
// some $5 plan, but sure, I don't care."). D120 (Jeff, Dec 25, 2026) raised storage from 500 GB to 1 TB. Fixed ceilings,
// never unlimited: 1 TB stored is at most about $18.32 a month (R2 Standard, $0.0185 per GB-month from March 15, 2027, $0.015 before,
// above the free 10 GB); 3,000,000 Class A per guard window is at most about $9 a month
// above the free 1,000,000 ($4.50 per million); 9,000,000 Class B stays inside the free 10,000,000 a month.
// At Dec 25 rates (about 2.6 GB a day, 15% of 500 GB used) the 1 TB guard lasts until about December 2027.
const BYTE_LIMIT = 1_000_000_000_000;
export const A_LIMIT = 3_000_000, B_LIMIT = 9_000_000;
// Corridor history feeds Dale's predictions, so statewide raw saving stops early and leaves it room
// (Jeff, Nov 24, 2026, D78): 2 GB of storage and 150,000 of each operation class per guard window.
// Corridor history used about 256 MB and 92,000 Class A operations in its first 16 days.
export const CORRIDOR_RESERVE = { bytes: 2_000_000_000, a: 150_000, b: 150_000 };
const RAW_BYTE_LIMIT = BYTE_LIMIT - CORRIDOR_RESERVE.bytes, RAW_A_LIMIT = A_LIMIT - CORRIDOR_RESERVE.a, RAW_B_LIMIT = B_LIMIT - CORRIDOR_RESERVE.b;
const DAY = 86400_000, HOUR = 3600_000;
/** One slot an hour for 32 days, each reused when its hour comes round again, so old marks need no deletes. */
const MARK_SLOTS = 768;
interface ArchiveState { v: 1; reservedBytes: number; verifiedObjects: number; failures: number; reason: string; lastAttemptAt?: number; lastSuccessAt?: number; nextAt?: number; markedAt?: number }
const initial = (): ArchiveState => ({ v: 1, reservedBytes: 0, verifiedObjects: 0, failures: 0, reason: 'waiting' });
const date = (now: number) => new Date(now).toISOString().slice(0, 10);
const encode = (text: string) => new TextEncoder().encode(text);
async function deadline<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('archive-timeout')), 12_000); })]); }
  finally { clearTimeout(timer!); }
}
async function verifyLossless(compressed: Uint8Array<ArrayBuffer>, raw: Uint8Array<ArrayBuffer>) {
  const reader = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  let offset = 0;
  try {
    for (;;) {
      const part = await deadline(reader.read()); if (part.done) break;
      if (offset + part.value.byteLength > raw.byteLength) throw new Error('archive-expanded-size');
      for (let i = 0; i < part.value.byteLength; i++) if (part.value[i] !== raw[offset + i]) throw new Error('archive-content-mismatch');
      offset += part.value.byteLength;
    }
    if (offset !== raw.byteLength) throw new Error('archive-truncated');
  } finally { await reader.cancel().catch(() => {}); }
}

/** Same-account private R2, with immutable objects and readback before any hot prune.
 * Reservations are persisted BEFORE external I/O, including failed/ambiguous calls.
 * No list/head/delete, multipart upload, public URL or new credential is used. */
export class HistoryArchive {
  private pending?: Promise<void>;
  constructor(private storage: HistoryStorage, private journal: HistoryJournal, private bucket: HistoryBucket,
    private stopped?: (reason: 'sql-write-budget' | 'free-storage-budget' | 'free-operation-budget', at: number) => void, private clock: () => number = Date.now) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_archive_meta (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_archive_days (day TEXT PRIMARY KEY, class_a INTEGER NOT NULL, class_b INTEGER NOT NULL) WITHOUT ROWID');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_archive_marks (slot INTEGER PRIMARY KEY, at INTEGER NOT NULL, bytes INTEGER NOT NULL)');
  }
  /** Notes the total once an hour, before that hour's first reservation, so the Data page can say how much was saved
   * in the last day, week and month (E13). One row an hour, inside the units each reservation already holds. */
  private mark(state: ArchiveState, startedAt: number) {
    // An upload can start before the hour and reserve after it: the total belongs to the moment it is reserved, not to the start.
    const now = Math.max(startedAt, this.clock());
    if (Math.floor(now / HOUR) <= Math.floor((state.markedAt ?? -HOUR) / HOUR)) return;
    this.storage.sql.exec('INSERT INTO dale_archive_marks(slot,at,bytes) VALUES(?,?,?) ON CONFLICT(slot) DO UPDATE SET at=excluded.at,bytes=excluded.bytes', Math.floor(now / HOUR) % MARK_SLOTS, now, state.reservedBytes);
    state.markedAt = now;
  }
  /** Storage reserved since 1, 7 and 30 days ago, to the nearest hour. While the marks are younger than that,
   * `since` is the first mark, so a short count never passes for a whole month. Undefined before the first mark. */
  private savedLately(total: number, now: number) {
    const marks = this.storage.sql.exec('SELECT at,bytes FROM dale_archive_marks ORDER BY at').toArray().map(row => ({ at: Number(row.at), bytes: Number(row.bytes) }));
    if (!marks.length) return undefined;
    const last = (days: number) => {
      const from = (Math.round(now / HOUR) - days * 24) * HOUR;
      // An hour with no mark reserved nothing, so the next mark still holds the total at `from`.
      const start = marks.find(mark => mark.at >= from);
      return { bytes: start ? total - start.bytes : 0, since: Math.max(from, marks[0]!.at) };
    };
    return { day: last(1), week: last(7), month: last(30) };
  }
  private read(): ArchiveState {
    const row = this.storage.sql.exec('SELECT body FROM dale_archive_meta WHERE id=1').toArray()[0];
    if (!row) return initial();
    const state = JSON.parse(String(row.body)) as ArchiveState;
    if (state.v !== 1 || !Number.isSafeInteger(state.reservedBytes) || state.reservedBytes < 0
      || !Number.isSafeInteger(state.verifiedObjects) || !Number.isSafeInteger(state.failures)) throw new Error('archive-state-invalid');
    return state;
  }
  private write(state: ArchiveState) {
    this.storage.sql.exec('INSERT INTO dale_archive_meta(id,body) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body', JSON.stringify(state));
  }
  private reserve(bytes: number, now: number) {
    if (!this.journal.reserveStorageWrites(8, now)) { this.stopped?.('sql-write-budget', now); return false; }
    return this.storage.transactionSync(() => {
      const state = this.read(), totals = archiveUsage(this.storage.sql, now);
      if (state.reservedBytes + bytes > BYTE_LIMIT || totals.a + 2 > A_LIMIT || totals.b + 2 > B_LIMIT) {
        const reason = state.reservedBytes + bytes > BYTE_LIMIT ? 'free-storage-budget' : 'free-operation-budget';
        state.reason = reason;
        this.stopped?.(reason, now);
        // The 33-day window drops a day only at UTC midnight, so retry then rather than a full day later (Neon DEEP Nov 26, B1-5).
        state.nextAt = Date.parse(date(now) + 'T00:00:00Z') + DAY; this.write(state); return false;
      }
      this.mark(state, now);
      state.reservedBytes += bytes; state.lastAttemptAt = now; state.reason = 'archiving';
      debitArchiveUsage(this.storage.sql, now, 2, 2);
      this.write(state); return true;
    });
  }
  private success(now: number) {
    const state = this.read(); state.verifiedObjects++; state.lastSuccessAt = now; state.failures = 0; state.reason = 'ready'; delete state.nextAt; this.write(state);
  }
  private failure(now: number) {
    if (!this.journal.reserveStorageWrites(2, now)) return;
    this.storage.transactionSync(() => {
      const state = this.read(); state.failures++; state.reason = 'archive-error'; state.nextAt = now + Math.min(3600_000, 30_000 * 2 ** Math.min(state.failures, 7)); this.write(state);
    });
  }
  /** Raw feeds buy durable blocks, rather than writing one SQL reservation per file.
   * The caller checkpoints consumption before I/O. Lost blocks are never refunded.
   * Spare-write accounting preserves the corridor collector's remaining normal day. */
  reserveRaw(bytes: number, a: number, b: number, writes: number, now: number): string | undefined {
    const before = this.read(), usage = archiveUsage(this.storage.sql, now);
    // A grant for no new bytes (recovery, ledger closes from kept bytes) never meets the byte stop: corridor
    // history may push the shared total past the raw limit, and receipts already in R2 must still be
    // acknowledged (CodeRabbit, #278). Operation and SQL write limits still apply.
    if (bytes > 0 && before.reservedBytes + bytes >= RAW_BYTE_LIMIT) return 'free-storage-budget';
    if (usage.a + a > RAW_A_LIMIT || usage.b + b > RAW_B_LIMIT) return 'free-operation-budget';
    if (!this.journal.reserveRawWrites(writes + 4, now)) return 'sql-write-budget';
    return this.storage.transactionSync(() => {
      const state = this.read(), totals = archiveUsage(this.storage.sql, now);
      if (bytes > 0 && state.reservedBytes + bytes >= RAW_BYTE_LIMIT) return 'free-storage-budget';
      if (totals.a + a > RAW_A_LIMIT || totals.b + b > RAW_B_LIMIT) return 'free-operation-budget';
      this.mark(state, now);
      state.reservedBytes += bytes;
      debitArchiveUsage(this.storage.sql, now, a, b);
      this.write(state);
      return undefined;
    });
  }
  /** The derived job already reserved SQL and R2 operations. Call within its SQL transaction. */
  reserveDerivedBytes(bytes: number, now: number): boolean {
    const state = this.read();
    if (state.reservedBytes + bytes >= RAW_BYTE_LIMIT) return false;
    this.mark(state, now);
    state.reservedBytes += bytes;
    this.write(state);
    return true;
  }
  private async upload(body: string, kind: 'schedule' | 'batch', version: string, now: number, attempt?: number, contextManifestKey?: string): Promise<ArchiveReceipt | undefined> {
    const raw = encode(body), rawDigest = await sha(raw), rawSHA256 = hex(rawDigest);
    const versionHash = hex(await sha(encode(version))).slice(0, 24);
    const key = kind === 'schedule' ? `v1/schedules/${versionHash}/${rawSHA256}.json.gz`
      : `v1/${date(attempt!)}/batches/${attempt}-${rawSHA256}.json.gz`;
    const compressed = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    if (!this.reserve(compressed.byteLength + 4096, now)) return;
    // Conditional create preserves the first immutable version on crash/retry.
    await deadline(this.bucket.put(key, compressed.buffer, { onlyIf: { etagDoesNotMatch: '*' }, sha256: await sha(compressed), storageClass: 'Standard',
      httpMetadata: { contentType: 'application/gzip', cacheControl: 'private, no-store' } }));
    const object = await deadline(this.bucket.get(key));
    if (!object || object.size > raw.byteLength + 65_536 || object.size > 20_000_000) throw new Error('archive-object-size');
    const readback = new Uint8Array(await deadline(object.arrayBuffer()));
    if (readback.byteLength !== object.size) throw new Error('archive-object-truncated');
    await verifyLossless(readback, raw);
    const gzipSHA256 = hex(await sha(readback)), manifestKey = key + '.manifest.json';
    const manifest = encode(JSON.stringify({ v: 1, kind, feedVersion: version, attempt, rawSHA256, rawBytes: raw.byteLength,
      gzipSHA256, gzipBytes: readback.byteLength, contextManifestKey }));
    if (manifest.byteLength > 4096) throw new Error('archive-manifest-size');
    const manifestDigest = await sha(manifest);
    await deadline(this.bucket.put(manifestKey, manifest.buffer, { onlyIf: { etagDoesNotMatch: '*' }, sha256: manifestDigest, storageClass: 'Standard',
      httpMetadata: { contentType: 'application/json', cacheControl: 'private, no-store' } }));
    const receiptObject = await deadline(this.bucket.get(manifestKey));
    if (!receiptObject || receiptObject.size !== manifest.byteLength) throw new Error('archive-manifest-missing');
    const receiptBytes = new Uint8Array(await deadline(receiptObject.arrayBuffer()));
    if (hex(await sha(receiptBytes)) !== hex(manifestDigest)) throw new Error('archive-manifest-mismatch');
    return { key, manifestKey, rawSHA256, gzipSHA256, rawBytes: raw.byteLength, gzipBytes: readback.byteLength, ...(contextManifestKey ? { contextManifestKey } : {}) };
  }
  async flush(now: number): Promise<void> {
    if (this.pending) return this.pending;
    this.pending = this.run(now).finally(() => { this.pending = undefined; });
    return this.pending;
  }
  private async run(now: number) {
    if ((this.read().nextAt ?? 0) > now) return;
    try {
      for (let i = 0; i < 2; i++) {
        if (i > 0 && !this.journal.canCatchUpArchive(now)) break;
        const next = this.journal.nextUnarchived(); if (!next) break;
        const context = this.journal.scheduleContext(next.contextKey);
        let contextReceipt = context.receipt;
        if (!contextReceipt) {
          const expectedHash = next.contextKey.split(':').pop();
          if (!expectedHash || !/^[a-f0-9]{64}$/.test(expectedHash) || hex(await sha(encode(context.body!))) !== expectedHash)
            throw new Error('archive-context-checksum');
          contextReceipt = await this.upload(context.body!, 'schedule', next.feedVersion, now);
          if (!contextReceipt) break;
          this.journal.acknowledgeSchedule(next.contextKey, contextReceipt, () => this.success(now));
        }
        const receipt = await this.upload(next.body, 'batch', next.feedVersion, now, next.attempt, contextReceipt.manifestKey);
        if (!receipt) break;
        this.journal.acknowledgeBatch(next.attempt, receipt, () => this.success(now));
      }
    } catch { this.failure(now); }
  }
  status(now: number) {
    const { markedAt: _markedAt, ...state } = this.read(), totals = archiveUsage(this.storage.sql, now);
    const sqlWriteBudgetRemaining = this.journal.storageWritesRemaining(now);
    const oldestUnarchivedAt = this.journal.oldestUnarchivedAt();
    return { configured: true, ...state, saved: this.savedLately(state.reservedBytes, now), ...(sqlWriteBudgetRemaining < 8 ? { reason: 'sql-write-budget' } : {}), sqlWriteBudgetRemaining,
      classAReserved32Days: totals.a, classBReserved32Days: totals.b,
      oldestUnarchivedAt, backlogAgeMs: oldestUnarchivedAt === null ? 0 : Math.max(0, now - oldestUnarchivedAt),
      byteLimit: BYTE_LIMIT, classALimit32Days: A_LIMIT, classBLimit32Days: B_LIMIT, rawByteLimit: RAW_BYTE_LIMIT, rawClassALimit32Days: RAW_A_LIMIT, rawClassBLimit32Days: RAW_B_LIMIT };
  }
}
