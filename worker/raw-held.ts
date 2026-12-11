import { DATABASE_HEADROOM_BYTES } from './arrival-confidence';
import type { HistorySql, HistoryStorage } from './history-journal';

export const HELD_CHUNK_BYTES = 1_500_000;
/** Maximum compressed payload kept in SQLite while R2 is unavailable. */
export const DURABLE_HELD_MAX_BYTES = 256 * 1_048_576;

// Only this store needs to bind BLOBs. Its production storage is the relay's SQLite binding.
export interface RawHeldStorage extends HistoryStorage {
  sql: HistorySql & { exec(query: string, ...bindings: (string | number | ArrayBuffer)[]): ReturnType<HistorySql['exec']> };
}

export class RawHeldStore {
  private ready: boolean;
  constructor(private storage: RawHeldStorage, private reserve: (units: number, now: number) => boolean) {
    this.ready = storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dale_raw_held'").toArray().length > 0;
  }

  has(key: string) {
    return this.ready && this.storage.sql.exec('SELECT 1 FROM dale_raw_held WHERE key=? LIMIT 1', key).toArray().length > 0;
  }

  count() {
    return this.ready ? Number(this.storage.sql.exec('SELECT COUNT(DISTINCT key) AS n FROM dale_raw_held').toArray()[0]!.n) : 0;
  }

  save(key: string, gzip: Uint8Array<ArrayBuffer>, gzipSum: string, now: number): 'saved' | 'limit' | 'budget' {
    if (this.has(key)) return 'saved';
    const { sql } = this.storage, size = sql.databaseSize, chunks = Math.ceil(gzip.byteLength / HELD_CHUNK_BYTES);
    const used = this.ready ? Number(sql.exec('SELECT COALESCE(SUM(length(gzip)),0) AS bytes FROM dale_raw_held').toArray()[0]!.bytes) : 0;
    // Leave room for B-tree pages, keys and the daily reservation. Check actual size again before commit.
    if (!Number.isSafeInteger(size) || size < 0 || size + gzip.byteLength + (chunks + 2) * 16_384 > DATABASE_HEADROOM_BYTES
      || used + gzip.byteLength > DURABLE_HELD_MAX_BYTES) return 'limit';
    if (!this.reserve(chunks + (this.ready ? 1 : 3), now)) return 'budget';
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
        if (sql.databaseSize > DATABASE_HEADROOM_BYTES) throw limit;
      });
    } catch (error) {
      if (error === limit) return 'limit';
      throw error;
    }
    this.ready = true;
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
