import { sha256BytesHex as digest } from './archive-digest';
import { gunzipCapped } from './bounded-body';
// Same prefix/startAfter and bounded gzip replay pattern as ArrivalBackfill.
// Here both archive manifests are mandatory and only exact recorded contexts qualify.
import { parseDataset } from '../src/domain/dataset';
import type { ArchiveReader } from './arrival-backfill';
import { MAX_BATCH_BYTES } from './history-journal';
import { matchContext, object, readBatch, utcDate, type TroubleBatch } from './transit-trouble-reducer';

export const BATCHES_PER_STEP = 32;
export const STEP_MS = 5_000;
export const LISTS_PER_STEP = 2;
const CONTEXT_LIMIT = 16_000_000;
/** Room for about 30 live batches (125 to 170 KB each). 2 MB ended four of five steps with time left (Dec 27, 2026). */
const MAX_PAGE_RAW = 5_000_000;
/** Batches read at once. One after another took about 200 ms each on the live Worker. */
const READ_AHEAD = 4;
const MANIFEST = '.manifest.json';
const KEY = /^(\d{13})-([a-f0-9]{64})\.json\.gz(?:\.manifest\.json)?$/;
const PREFIX_END = '~';

/** Why a page stopped early: out of wall time, an R2 call still running at the deadline, the raw-bytes cap, or a second schedule load. */
export type StepCause = 'deadline' | 'io-timeout' | 'raw-cap' | 'context-load';
export class ArchiveFailure extends Error {
  constructor(readonly reason: 'archive-retry' | 'step-limit' | 'context-limit', readonly cause?: StepCause) { super(reason); }
}
export function archiveIO(deadline: number) {
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    const left = deadline - performance.now();
    if (left <= 0) throw new ArchiveFailure('step-limit', 'deadline');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([fn(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ArchiveFailure('step-limit', 'io-timeout')), left);
      })]);
    } catch (error) {
      throw error instanceof ArchiveFailure ? error : new ArchiveFailure('archive-retry');
    } finally { if (timer !== undefined) clearTimeout(timer); }
  };
}
const decode = (bytes: ArrayBuffer | Uint8Array<ArrayBuffer>): unknown => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
type Receipt = { key: string; attempt: number; hash: string; conflict: boolean; after: string };
type Context = ReturnType<typeof matchContext>;

export class TroubleArchive {
  private cached?: { key: string; context: Context | undefined };
  constructor(private readonly bucket: ArchiveReader) {}

  /** Pin the first receipt, or search one replay step for a receipt that names the prior service date.
   *  null means the scan hit a limit; unavailable means a receipt or its schedule could not be verified. */
  async firstContext(start: number, end: number, deadline: number, matches?: (batch: TroubleBatch) => boolean) {
    if (end <= start) return;
    const page = this.page(start, end - 1, deadline);
    let listsLeft = LISTS_PER_STEP, readsLeft = BATCHES_PER_STEP, unreadable = false;
    for (const partition of new Set([utcDate(start), utcDate(end - 1)])) {
      let after: string | undefined;
      for (;;) {
        if (listsLeft-- <= 0) return null;
        const listing = await page.list(partition, after);
        for (const row of listing.rows) {
          if (readsLeft-- <= 0) return null;
          // Only a verified batch that fails the predicate is a nonmatch. An unreadable receipt might have matched.
          let mismatch = false;
          const value = await page.read(row, matches && (batch => !(mismatch = !matches(batch))));
          if (matches && !value) { unreadable ||= !mismatch; continue; }
          return value?.context ? { batch: value.batch, context: value.context } : 'unavailable' as const;
        }
        if (listing.exhausted) break;
        const next = listing.rows.at(-1)?.after ?? listing.after;
        if (!matches || !next || next === after || readsLeft <= 0) return null;
        after = next;
      }
    }
    if (unreadable) return 'unavailable' as const;
  }

  page(start: number, end: number, deadline: number) {
    let contextLoads = 0, rawRead = 0;
    const io = archiveIO(deadline);
    const get = async (key: string, maxBytes: number, context = false) => {
      const file = await io(() => this.bucket.get(key));
      if (!file) return;
      if (file.size > maxBytes && context) throw new ArchiveFailure('context-limit');
      if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > maxBytes) return;
      const bytes = await io(() => file.arrayBuffer());
      if (bytes.byteLength === file.size) return bytes;
    };
    const unpack = async (key: string, manifest: Record<string, unknown>, hash: string, maxBytes: number, context = false) => {
      const size = manifest.rawBytes;
      if (typeof size === 'number' && size > maxBytes && context) throw new ArchiveFailure('context-limit');
      if (manifest.v !== 1 || manifest.rawSHA256 !== hash || typeof size !== 'number'
        || !Number.isSafeInteger(size) || size < 1 || size > maxBytes) return;
      if (!context) {
        if (rawRead + size > MAX_PAGE_RAW) throw new ArchiveFailure('step-limit', 'raw-cap');
        rawRead += size;
      }
      const gzip = await get(key, maxBytes + 65_536, context);
      if (!gzip || manifest.gzipBytes !== gzip.byteLength || await io(() => digest(gzip)) !== manifest.gzipSHA256) return;
      let raw;
      try {
        raw = await gunzipCapped(gzip, size, async read => {
          const part = await io(() => read().catch(() => null));
          if (!part) throw new Error('unreadable-gzip');
          return part;
        }, true);
      } catch (error) {
        if (error instanceof ArchiveFailure) throw error;
        return;
      }
      if (raw.byteLength !== size || await io(() => digest(raw)) !== hash) return;
      try { return decode(raw); } catch { return; }
    };
    const manifestFor = async (key: string) => {
      const bytes = await get(key + MANIFEST, 4096);
      try { return bytes && object(decode(bytes)); } catch { return; }
    };
    const schedule = async (version: string, contextKey: string, pointer: unknown, pinned = false) => {
      if (version.length < 1 || version.length > 256 || !contextKey.startsWith(version + ':')) return;
      const hash = contextKey.slice(version.length + 1);
      if (!/^[a-f0-9]{64}$/.test(hash)) return;
      const key = `v1/schedules/${(await io(() => digest(new TextEncoder().encode(version)))).slice(0, 24)}/${hash}.json.gz`;
      if (!pinned && pointer !== key + MANIFEST) return;
      if (this.cached?.key === key) return this.cached.context;
      if (contextLoads >= 1) throw new ArchiveFailure('step-limit', 'context-load');
      contextLoads++;
      const manifest = await manifestFor(key);
      const value = manifest?.kind === 'schedule' && manifest.feedVersion === version
        ? await unpack(key, manifest, hash, CONTEXT_LIMIT, true) : undefined;
      let context: Context | undefined;
      if (value) {
        try {
          const ds = parseDataset(value);
          if (ds.meta.feedVersion === version && !ds.meta.demo && !ds.meta.transcribed && ds.meta.timezone === 'America/New_York')
            context = matchContext(ds);
        } catch { /* Invalid original schedule. */ }
      }
      // Cache a validated context before the deadline check, so a late load is reused next run (CodeRabbit on #380).
      // A missing archive object can be reconciled by a later job.
      if (context) this.cached = { key, context };
      if (performance.now() >= deadline) throw new ArchiveFailure('step-limit', 'deadline');
      return context;
    };
    const readBatchOnly = async (receipt: Receipt) => {
      if (receipt.conflict) return;
      const manifest = await manifestFor(receipt.key);
      if (!manifest || manifest.kind !== 'batch' || manifest.attempt !== receipt.attempt) return;
      const batch = readBatch(await unpack(receipt.key, manifest, receipt.hash, MAX_BATCH_BYTES), receipt.attempt);
      if (batch && batch.feedVersion === manifest.feedVersion) return { batch, pointer: manifest.contextManifestKey };
    };
    const ahead = new Map<Receipt, ReturnType<typeof readBatchOnly>>();
    let upcoming: readonly Receipt[] = [];
    return {
      /** The caller will read these receipts in this order and has paid for all of them. */
      readAhead: (rows: readonly Receipt[]) => { upcoming = rows; },
      /** Raw batch bytes requested (by manifest size) and schedule loads tried so far, for the public step counters. */
      pinnedSchedule: (version: string, key: string) => schedule(version, key, undefined, true),
      stats: () => ({ rawBytes: rawRead, contextLoads }),
      list: async (partition: string, after?: string) => {
        const prefix = `v1/${partition}/batches/`;
        const lower = utcDate(start) === partition ? prefix + (start - 1) + '-' + PREFIX_END : undefined;
        const listed = await io(() => this.bucket.list({ prefix, limit: 2 * (BATCHES_PER_STEP + 1), startAfter: after ?? lower }));
        const receipts = new Map<number, Receipt>();
        let pastEnd = false;
        for (const { key } of listed.objects) {
          const match = key.startsWith(prefix) && KEY.exec(key.slice(prefix.length));
          if (!match) continue;
          const attempt = Number(match[1]);
          if (attempt < start || utcDate(attempt) !== partition) continue;
          if (attempt > end) { pastEnd = true; break; }
          const original = key.endsWith(MANIFEST) ? key.slice(0, -MANIFEST.length) : key;
          const prior = receipts.get(attempt);
          if (prior) prior.conflict ||= prior.key !== original;
          else receipts.set(attempt, { key: original, attempt, hash: match[2]!, conflict: false, after: prefix + attempt + '-' + PREFIX_END });
        }
        const rows = [...receipts.values()].sort((a, b) => a.attempt - b.attempt);
        // The last timestamp in a truncated listing might have another receipt on the next page.
        // With only one distinct timestamp in a full page, reject that entire ambiguous timestamp and advance.
        if (listed.truncated && !pastEnd && rows.length > 1) rows.pop();
        if (listed.truncated && !pastEnd && rows.length === 1 && receipts.size === 1 && !rows[0]!.conflict) {
          const row = rows[0]!;
          // R2 can return a short page. Look past the last listed key before deciding
          // whether this attempt has a second original, or just a split manifest.
          const siblings = await io(() => this.bucket.list({ prefix: prefix + row.attempt + '-', limit: 1, startAfter: row.key + MANIFEST }));
          row.conflict = siblings.objects.length > 0 || siblings.truncated;
        }
        return { rows: rows.slice(0, BATCHES_PER_STEP), exhausted: (!listed.truncated || pastEnd) && rows.length <= BATCHES_PER_STEP,
          after: rows.length === 0 ? listed.objects.at(-1)?.key : undefined };
      },
      readBatchOnly,
      read: async (receipt: Receipt, matches?: (batch: TroubleBatch) => boolean) => {
        for (let i = upcoming.indexOf(receipt); i >= 0 && i < upcoming.length && ahead.size < READ_AHEAD; i++) {
          const row = upcoming[i]!;
          if (ahead.has(row)) continue;
          const reading = readBatchOnly(row);
          // A step can stop before it takes a batch it began to read; that read's failure is then nobody's.
          reading.catch(() => {});
          ahead.set(row, reading);
        }
        const reading = ahead.get(receipt) ?? readBatchOnly(receipt);
        ahead.delete(receipt);
        const value = await reading;
        if (!value || (matches && !matches(value.batch))) return;
        const { batch, pointer } = value;
        const context = await schedule(batch.feedVersion, batch.contextKey, pointer);
        return { batch, context };
      },
    };
  }
}
