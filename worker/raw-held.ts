import { DATABASE_HEADROOM_BYTES } from './arrival-confidence';
import type { HistorySql, HistoryStorage } from './history-journal';

export const HELD_CHUNK_BYTES = 1_500_000;
/** Maximum compressed payload and overflow manifests kept in SQLite while R2 is unavailable. */
export const DURABLE_HELD_MAX_BYTES = 256 * 1_048_576;

// Only this store needs to bind BLOBs. Its production storage is the relay's SQLite binding.
export interface RawHeldStorage extends HistoryStorage {
  sql: HistorySql & { exec(query: string, ...bindings: (string | number | ArrayBuffer | null)[]): ReturnType<HistorySql['exec']> };
}

export class RawHeldStore {
  private ready: boolean;
  private overflowReady: boolean;
  constructor(private storage: RawHeldStorage, private reserve: (units: number, now: number) => boolean) {
    this.ready = storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dale_raw_held'").toArray().length > 0;
    this.overflowReady = storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dale_raw_overflow'").toArray().length > 0;
  }

  has(key: string) {
    return this.ready && this.storage.sql.exec('SELECT 1 FROM dale_raw_held WHERE key=? LIMIT 1', key).toArray().length > 0;
  }

  count() {
    return this.ready ? Number(this.storage.sql.exec('SELECT COUNT(DISTINCT key) AS n FROM dale_raw_held').toArray()[0]!.n) : 0;
  }

  overflowCount() {
    return this.overflowReady ? Number(this.storage.sql.exec('SELECT COUNT(*) AS n FROM dale_raw_overflow').toArray()[0]!.n) : 0;
  }

  hasOverflowEntries() {
    return this.overflowReady && this.storage.sql.exec('SELECT 1 FROM dale_raw_overflow LIMIT 1').toArray().length > 0;
  }

  hasOverflow(key: string) {
    return this.overflowReady && this.storage.sql.exec('SELECT 1 FROM dale_raw_overflow WHERE key=?', key).toArray().length > 0;
  }

  hasOverflowAnswer(feed: string, at: number, label: string | undefined) {
    return this.overflowReady && this.storage.sql.exec(`SELECT 1 FROM dale_raw_overflow
      WHERE feed=? AND received_at=? AND json_extract(manifest, '$.label') IS ? LIMIT 1`, feed, at, label ?? null).toArray().length > 0;
  }

  hasOverflowBetween(feed: string, from: number, to: number) {
    return this.overflowReady && this.storage.sql.exec(`SELECT 1 FROM dale_raw_overflow
      WHERE feed=? AND received_at BETWEEN ? AND ? LIMIT 1`, feed, from, to).toArray().length > 0;
  }

  hasOverflowBacklog(feed: string) {
    return this.overflowReady && this.storage.sql.exec(`SELECT 1 FROM dale_raw_overflow
      WHERE feed=? AND json_extract(manifest, '$.probe') IS NULL LIMIT 1`, feed).toArray().length > 0;
  }

  hasOverflowProbe(feed: string) {
    return this.overflowReady && this.storage.sql.exec(`SELECT 1 FROM dale_raw_overflow
      WHERE feed=? AND json_extract(manifest, '$.probe') = 1 LIMIT 1`, feed).toArray().length > 0;
  }

  hasOverflowInHour(hour: string) {
    const start = Date.parse(hour + ':00:00Z');
    return this.overflowReady && this.storage.sql.exec(`SELECT 1 FROM dale_raw_overflow
      WHERE json_extract(manifest, '$.ledgerHour')=? OR
        (json_extract(manifest, '$.ledgerHour') IS NULL AND received_at>=? AND received_at<?) LIMIT 1`,
      hour, start, start + 3_600_000).toArray().length > 0;
  }

  overflowBatch(perFeed: number) {
    if (!this.overflowReady) return [];
    const { sql } = this.storage;
    return sql.exec('SELECT DISTINCT feed FROM dale_raw_overflow').toArray().flatMap(({ feed }) =>
      sql.exec('SELECT key,manifest FROM dale_raw_overflow WHERE feed=? ORDER BY received_at,rowid LIMIT ?', String(feed), perFeed)
        .toArray().map(row => ({ key: String(row.key), manifest: String(row.manifest) })));
  }

  reserveOverflowDelete(now: number) {
    return this.reserve(3, now); // Row, primary-key index and feed index.
  }

  deleteOverflow(keys: string[]) {
    this.storage.transactionSync(() => {
      for (const key of keys) this.storage.sql.exec('DELETE FROM dale_raw_overflow WHERE key=?', key);
    });
  }

  save(key: string, gzip: Uint8Array<ArrayBuffer>, gzipSum: string, now: number): 'saved' | 'limit' | 'budget' {
    if (this.has(key)) return 'saved';
    return this.saveHeld(key, gzip, gzipSum, now);
  }

  saveOverflow(key: string, gzip: Uint8Array<ArrayBuffer>, gzipSum: string, now: number,
    overflow: { feed: string; at: number; manifest: string }) {
    return this.saveHeld(key, gzip, gzipSum, now, overflow);
  }

  private saveHeld(key: string, gzip: Uint8Array<ArrayBuffer>, gzipSum: string, now: number,
    overflow?: { feed: string; at: number; manifest: string }): 'saved' | 'limit' | 'budget' {
    const { sql } = this.storage, size = sql.databaseSize, chunks = Math.ceil(gzip.byteLength / HELD_CHUNK_BYTES);
    const used = this.ready ? Number(sql.exec('SELECT COALESCE(SUM(length(gzip)),0) AS bytes FROM dale_raw_held').toArray()[0]!.bytes) : 0;
    const manifestUsed = this.overflowReady ? Number(sql.exec('SELECT COALESCE(SUM(length(CAST(manifest AS BLOB))),0) AS bytes FROM dale_raw_overflow').toArray()[0]!.bytes) : 0;
    const packing = sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dale_raw_packing'").toArray().length > 0;
    const packingUsed = packing ? Number(sql.exec('SELECT COALESCE(SUM(length(gzip)+COALESCE(length(CAST(manifest AS BLOB)),0)),0) AS bytes FROM dale_raw_packing').toArray()[0]!.bytes) : 0;
    const bytes = gzip.byteLength + (overflow ? new TextEncoder().encode(overflow.manifest).byteLength : 0);
    const overflowWrites = overflow ? (this.overflowReady ? 3 : 6) : 0;
    // Normal holds and the overflow share one cap (plan item 6, D107). Nothing already held is ever pushed out; once the cap is
    // full a normal hold still falls back to the memory hold, while an overflow answer is counted missing (CodeRabbit, #473).
    // Leave room for B-tree pages, keys and the daily reservation. Check actual size again before commit.
    if (!Number.isSafeInteger(size) || size < 0 || size + bytes + (chunks + 2 + overflowWrites) * 16_384 > DATABASE_HEADROOM_BYTES
      || used + manifestUsed + packingUsed + bytes > DURABLE_HELD_MAX_BYTES) return 'limit';
    if (!this.reserve(chunks + (this.ready ? 1 : 3) + overflowWrites, now)) return 'budget';
    const limit = new Error('raw-heldlimit');
    try {
      this.storage.transactionSync(() => {
        if (!this.ready) sql.exec(`CREATE TABLE IF NOT EXISTS dale_raw_held (
          key TEXT NOT NULL, chunk INTEGER NOT NULL, gzip BLOB NOT NULL, gzip_sum TEXT NOT NULL,
          PRIMARY KEY(key, chunk)
        ) WITHOUT ROWID`);
        for (let chunk = 0; chunk < chunks; chunk++) {
          const start = chunk * HELD_CHUNK_BYTES;
          sql.exec('INSERT INTO dale_raw_held(key,chunk,gzip,gzip_sum) VALUES(?,?,?,?)', key, chunk,
            gzip.slice(start, start + HELD_CHUNK_BYTES).buffer, gzipSum);
        }
        if (overflow) {
          if (!this.overflowReady) {
            sql.exec(`CREATE TABLE IF NOT EXISTS dale_raw_overflow (
              key TEXT PRIMARY KEY, feed TEXT NOT NULL, received_at INTEGER NOT NULL, manifest TEXT NOT NULL)`);
            sql.exec('CREATE INDEX IF NOT EXISTS dale_raw_overflow_feed_at ON dale_raw_overflow(feed,received_at)');
          }
          sql.exec('INSERT INTO dale_raw_overflow(key,feed,received_at,manifest) VALUES(?,?,?,?)', key, overflow.feed, overflow.at, overflow.manifest);
        }
        if (sql.databaseSize > DATABASE_HEADROOM_BYTES) throw limit;
      });
    } catch (error) {
      if (error === limit) return 'limit';
      throw error;
    }
    this.ready = true;
    if (overflow) this.overflowReady = true;
    return 'saved';
  }

  /** Undefined means no held copy. Null means the chunk sequence or its recorded checksum is damaged. */
  read(key: string, size: number, sum: string): Uint8Array<ArrayBuffer> | null | undefined {
    const rows = this.rows(key);
    if (!rows) return;
    if (rows !== Math.ceil(size / HELD_CHUNK_BYTES)) return null;
    const gzip = new Uint8Array(size);
    // Read one BLOB at a time to avoid loading another full copy of a large original.
    for (let chunk = 0; chunk < rows; chunk++) {
      const row = this.storage.sql.exec('SELECT gzip,gzip_sum FROM dale_raw_held WHERE key=? AND chunk=?', key, chunk).toArray()[0];
      if (!row || row.gzip_sum !== sum) return null;
      const bytes = row.gzip instanceof ArrayBuffer ? new Uint8Array(row.gzip) : row.gzip;
      const start = chunk * HELD_CHUNK_BYTES;
      if (!(bytes instanceof Uint8Array) || bytes.byteLength !== Math.min(HELD_CHUNK_BYTES, size - start)) return null;
      gzip.set(bytes, start);
    }
    return gzip;
  }

  remove(key: string, now: number) {
    const rows = this.rows(key);
    if (!rows) return;
    if (!this.reserve(rows + 1, now)) throw new Error('raw-heldbudget');
    this.storage.sql.exec('DELETE FROM dale_raw_held WHERE key=?', key);
  }

  private rows(key: string) {
    return this.ready ? Number(this.storage.sql.exec('SELECT COUNT(*) AS n FROM dale_raw_held WHERE key=?', key).toArray()[0]!.n) : 0;
  }
}
