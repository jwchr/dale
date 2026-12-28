import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { afterEach } from 'vitest';
import type { ArchiveReader } from '../../worker/arrival-backfill';
import { ArrivalConfidence } from '../../worker/arrival-confidence';
import { HistoryJournal, type HistoryStorage } from '../../worker/history-journal';
import { liveDataset as ds, NOW } from './liveBus';

// Synthetic batches only: invented trips, a fake vehicle id and fake coordinates that must never reach any output.
/** Closed after each test. */
export const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
export function harness() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const storage: HistoryStorage = {
    sql: { get databaseSize() { return Number(db.prepare('PRAGMA page_count').get()!.page_count) * Number(db.prepare('PRAGMA page_size').get()!.page_size); }, exec(query, ...bindings) {
      const statement = db.prepare(query);
      if (query.startsWith('SELECT attempt,context_key,body FROM dale_history_batches WHERE attempt>?')) return {
        [Symbol.iterator]: () => statement.iterate(...bindings),
        toArray: () => { throw new Error('fold must iterate batch bodies'); },
      };
      const rows = statement.all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    } },
    transactionSync<T>(callback: () => T): T {
      db.exec('BEGIN'); try { const result = callback(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
  const journal = new HistoryJournal(storage, ds, ds.meta.feedVersion);
  journal.setEnabled(true, NOW);
  const spare = (units: number, now: number, keep?: number) => journal.reserveSpareWrites(units, now, keep);
  return { db, storage, journal, spare, confidence: new ArrivalConfidence(storage, ds, 'ctx') };
}
export const at = (date: string, hhmm: string) => Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T${hhmm}:00-05:00`);
export const record = (trip: string, observedAt: number, stop?: [number, string]) => ({ source: 'synthetic', route: '165', direction: 0,
  observation: { tripInstanceId: trip, vehicleId: 'SECRET-BUS-4417', observedAt, lat: 40.912345, lon: -74.054321,
    ...(stop ? { stopCall: { status: 'stopped_at', stopIndex: stop[0], stopId: stop[1] } } : {}) } });
export const body = (contextKey: string, records: unknown[], feedVersion = ds.meta.feedVersion, standIns?: unknown) => ({ v: 1, feedVersion, contextKey, records, standIns });
export function insert(db: DatabaseSync, attempt: number, records: unknown[], contextKey = 'ctx', standIns?: unknown) {
  const text = JSON.stringify(body(contextKey, records, undefined, standIns));
  db.prepare('INSERT INTO dale_history_batches(attempt,received_at,feed_version,context_key,bytes,body) VALUES(?,?,?,?,?,?)').run(attempt, attempt, ds.meta.feedVersion, contextKey, text.length, text);
}

// A fake private archive in the real key layout, gzip and raw SHA-256 included.
export function archive() {
  const objects = new Map<string, Uint8Array>();
  const sha = (raw: Uint8Array | string) => createHash('sha256').update(raw).digest('hex');
  const putBatch = (attempt: number, records: unknown[], contextKey: string, feedVersion = ds.meta.feedVersion, standIns?: unknown) => {
    const raw = Buffer.from(JSON.stringify(body(contextKey, records, feedVersion, standIns)));
    const key = `v1/${new Date(attempt).toISOString().slice(0, 10)}/batches/${String(attempt).padStart(13, '0')}-${sha(raw)}.json.gz`;
    objects.set(key, gzipSync(raw)); return key;
  };
  const putSchedule = (version: string, change?: (copy: typeof ds) => void) => {
    const copy = structuredClone(ds); copy.meta.feedVersion = version; change?.(copy);
    const raw = Buffer.from(JSON.stringify(copy)), hash = sha(raw);
    const key = `v1/schedules/${sha(version).slice(0, 24)}/${hash}.json.gz`, gzip = gzipSync(raw);
    objects.set(key, gzip);
    objects.set(`${key}.manifest.json`, Buffer.from(JSON.stringify({ v: 1, kind: 'schedule', feedVersion: version, rawSHA256: hash, rawBytes: raw.byteLength,
      gzipSHA256: sha(gzip), gzipBytes: gzip.byteLength })));
    return `${version}:${hash}`;
  };
  let lists = 0, gets = 0;
  // Test hooks: make the next R2 call slow, failing or hanging.
  const hooks: { onList?: () => void; onGet?: (key: string) => Promise<void> | undefined } = {};
  const reader: ArchiveReader = {
    async list({ prefix, limit, startAfter }) {
      lists++; hooks.onList?.();
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && (!startAfter || k > startAfter)).sort();
      return { objects: keys.slice(0, limit).map((k) => ({ key: k, size: objects.get(k)!.byteLength })), truncated: keys.length > limit };
    },
    async get(k) {
      gets++;
      await hooks.onGet?.(k);
      const bytes = objects.get(k);
      return bytes ? { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer } : null;
    },
  };
  return { objects, reader, hooks, putBatch, putSchedule, counts: () => ({ lists, gets }) };
}
