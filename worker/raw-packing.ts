import { encodeRawPack, rawPackName, RAW_PACK_MAX_BYTES, RAW_PACK_QUARTER_MS } from '../src/domain/rawPack';
import { digestHex, sha256, sha256BytesHex } from './archive-digest';
import { DATABASE_HEADROOM_BYTES } from './arrival-confidence';
import { DURABLE_HELD_MAX_BYTES, HELD_CHUNK_BYTES, type RawHeldStorage } from './raw-held';
import type { Ledger, Manifest, RawArchiveState } from './raw-archive';

const RAW_FEEDS = [
  'getVehiclePositions', 'getTripUpdates', 'getAlerts', 'rail-getVehiclePositions', 'rail-getTripUpdates',
  'rail-getAlerts', 'raildata-poll', 'raildata-getStationList', 'raildata-getStationSchedule', 'raildata-getVehicleData',
  'raildata-getTrainSchedule', 'raildata-getStationMSG', 'busdv-poll', 'busdv-getLocations', 'busdv-getBusRoutes',
  'busdv-authenticateUser', 'busdv-getVehicleLocations', 'busdv-getBusDV', 'busdv-getTripStops', 'traffic-poll',
  'panynj-crossingTimes', 'panynj-crossingAlerts', '511nj-events', 'panynj-incidents', 'panynj-path',
  'njt-rss', 'weather-poll', 'nws-alerts', 'nws-observation', 'nws-forecast',
] as const;
export type RawFeed = typeof RAW_FEEDS[number];
const FEEDS = new Set<string>(RAW_FEEDS);
export function rawPackFeeds(value = '') {
  const names = value.split(',').map(name => name.trim()).filter(Boolean);
  if (names.some(name => !FEEDS.has(name))) throw new Error('raw-pack-config');
  return new Set(names);
}

const HOUR = 3_600_000, WAIT = 120_000, MARK_KEEP = 48 * HOUR;
const PACK_BYTES = 8_000_000, INDEX_ALLOWANCE = 4096, HOLD_KEEP_WRITES = 150_000;
const PACKS_PER_POLL = 3;
/** Failed packs remembered at once. SQLite here takes 100 values a query, two for each. */
const ASIDE_MAX = 40;
export const rawHour = (at: number) => new Date(at).toISOString().slice(0, 13);
const hourStart = (hour: string) => Date.parse(hour + ':00:00Z');
export const rawHourDue = (hour: string, now: number) => now >= hourStart(hour) + HOUR + WAIT;
export const ledgerKey = (ledger: Ledger) => `raw/v1/${ledger.hour.slice(0, 10)}/ledgers/${ledger.hour.slice(11)}.json`;
const quarterAt = (at: number) => Math.floor(at / RAW_PACK_QUARTER_MS) * RAW_PACK_QUARTER_MS;
export const holdRoom = (manifest: Manifest) => manifest.gzipBytes + INDEX_ALLOWANCE;
const encoder = new TextEncoder();

export function sumRawCounts(ledger: Ledger, feed: RawFeed, counts: Manifest | NonNullable<Ledger['feeds'][RawFeed]>) {
  const sum = ledger.feeds[feed] ??= { count: 0, rawBytes: 0, gzipBytes: 0, identical: 0 };
  for (const field of ['count', 'rawBytes', 'gzipBytes', 'identical'] as const) sum[field] += counts[field];
}
type Held = { manifest: Manifest; chunks: number };
type Closed = { hour: string; closedAt: number | null };
type Reserve = (units: number, now: number, keep?: number) => boolean;
type Ops = { a: number; b: number };
interface PackDrain {
  available(now: number): boolean;
  blocked(hour: string): boolean;
  openHours(): Set<string>;
  credit(bytes: number, a: number, b: number, now: number, keep?: number, writes?: number): boolean;
  checkpoint(): Promise<void>;
  refund(ops: Ops): void;
  writeBudgetStop(now: number): void;
  prove(ops: Ops, key: string, bytes: Uint8Array<ArrayBuffer>, type: string, sum: ArrayBuffer, now: number): Promise<void>;
  failed(step: string, error: unknown, now: number): Promise<void>;
}

/** Short-lived compressed originals and the SQL side of the hourly ledger handoff. */
export class RawPacking {
  private packing: boolean;
  private packed: boolean;
  private closed: boolean;

  /** The last to fail is last. In memory only: after a restart every quarter is tried again, oldest first. */
  private aside = new Map<string, { feed: RawFeed; quarter: number }>();
  constructor(private storage: RawHeldStorage, private feeds: ReadonlySet<string>, private reserve: Reserve,
    private saveSync: (state: RawArchiveState, manifest?: Manifest) => void, private clock?: () => number,
    private afterHold?: (manifest: Manifest) => void) {
    const exists = (name: string) => storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name).toArray().length > 0;
    this.packing = exists('dale_raw_packing');
    this.packed = exists('dale_raw_packed');
    this.closed = exists('dale_raw_closed_hours');
  }

  now(fallback: number) { return this.clock?.() ?? fallback; }

  get configured() { return this.feeds.size > 0; }
  get hasTables() { return this.packing || this.packed || this.closed; }
  private get sql() { return this.storage.sql; }

  eligible(feed: RawFeed, at: number, now: number) {
    return this.feeds.has(feed) && at >= 1e12 && at < 1e13
      && (this.clock?.() ?? now) < quarterAt(at) + RAW_PACK_QUARTER_MS + WAIT && !this.mark(rawHour(at));
  }

  hasAnswer(feed: RawFeed, at: number, label?: string) {
    if (this.packing && this.sql.exec(`SELECT 1 FROM dale_raw_packing WHERE feed=? AND quarter=?
      AND received_at=? AND label=? AND piece=0`, feed, quarterAt(at), at, label ?? '').toArray().length) return true;
    const hour = rawHour(at), name = label ?? '';
    if (this.packed && this.sql.exec(`SELECT 1 FROM dale_raw_packed AS p, json_each(p.receipts) AS r
      WHERE p.hour=? AND p.feed=? AND json_extract(r.value,'$[0]')=? AND json_extract(r.value,'$[1]')=? LIMIT 1`,
    hour, feed, at, name).toArray().length) return true;
    return this.closed && this.sql.exec(`SELECT 1 FROM dale_raw_closed_hours AS h, json_each(h.receipts, ?) AS r
      WHERE h.hour=? AND json_extract(r.value,'$[0]')=? AND json_extract(r.value,'$[1]')=? LIMIT 1`,
    '$.' + JSON.stringify(feed), hour, at, name).toArray().length > 0;
  }

  /** Whether an answer received between these times still waits for its pack. */
  holds(feed: RawFeed, from: number, to: number) {
    return this.packing && this.sql.exec(`SELECT 1 FROM dale_raw_packing WHERE feed=?
      AND quarter>=? AND quarter<=? AND received_at>=? AND received_at<=? AND piece=0 LIMIT 1`,
    feed, quarterAt(from), quarterAt(to), from, to).toArray().length > 0;
  }

  hasHour(hour: string) {
    const start = hourStart(hour);
    return this.packing && this.sql.exec('SELECT 1 FROM dale_raw_packing WHERE quarter>=? AND quarter<? LIMIT 1',
      start, start + HOUR).toArray().length > 0;
  }

  hours() {
    const hours = new Set<string>();
    if (this.packing) for (const { start } of this.sql.exec('SELECT DISTINCT quarter-(quarter%3600000) AS start FROM dale_raw_packing WHERE piece=0').toArray())
      hours.add(rawHour(Number(start)));
    for (const hour of this.packedHours()) hours.add(hour);
    return hours;
  }

  private packedHours() {
    return this.packed ? this.sql.exec('SELECT DISTINCT hour FROM dale_raw_packed').toArray().map(row => String(row.hour)) : [];
  }

  /** The last finished hour and every open one, oldest first, with the answers still waiting for their pack: an hour's
   *  first pack comes about 17 minutes in, and until then the list would be empty. */
  visibleLedgers(state: Pick<RawArchiveState, 'ledgers' | 'lastHour'>) {
    // A closed hour's own ledger in the state is only its part outside the packs, until cleanup: the finished hour wins.
    const ledgers: Record<string, Ledger> = { ...state.ledgers, ...(state.lastHour && { [state.lastHour.hour]: state.lastHour }) };
    for (const hour of new Set([...this.hours(), ...Object.keys(state.ledgers)]))
      if (this.mark(hour)?.closedAt == null) ledgers[hour] = this.ledger(hour, state.ledgers[hour]);
    if (this.packing) for (const row of this.sql.exec(`SELECT feed,quarter,COUNT(*) AS count,SUM(json_extract(manifest,'$.rawBytes')) AS rawBytes,
      SUM(json_extract(manifest,'$.gzipBytes')) AS gzipBytes,SUM(json_extract(manifest,'$.identical')) AS identical
      FROM dale_raw_packing WHERE piece=0 GROUP BY feed,quarter`).toArray()) {
      const hour = rawHour(Number(row.quarter));
      // A closed hour's counts are the saved ones, not a copy: never add to them.
      if (this.mark(hour)?.closedAt == null) sumRawCounts(ledgers[hour]!, String(row.feed) as RawFeed, { count: Number(row.count),
        rawBytes: Number(row.rawBytes), gzipBytes: Number(row.gzipBytes), identical: Number(row.identical) });
    }
    return Object.values(ledgers).sort((a, b) => a.hour < b.hour ? -1 : 1);
  }

  count() { return this.packing ? Number(this.sql.exec('SELECT COUNT(*) AS n FROM dale_raw_packing WHERE piece=0').toArray()[0]!.n) : 0; }
  packedCount() { return this.packed ? Number(this.sql.exec('SELECT COUNT(*) AS n FROM dale_raw_packed').toArray()[0]!.n) : 0; }

  hold(manifest: Manifest, gzip: Uint8Array<ArrayBuffer>, now: number, next: RawArchiveState, prepareBoard?: () => (() => void) | undefined) {
    const text = JSON.stringify(manifest), manifestBytes = encoder.encode(text).byteLength;
    if (!this.eligible(manifest.feed, manifest.receivedAt, now) || manifestBytes + 100 > INDEX_ALLOWANCE
      || gzip.byteLength + manifestBytes + 100 > RAW_PACK_MAX_BYTES
      || (manifest.label && !/^[a-zA-Z0-9_-]+$/.test(manifest.label))) return false;
    const chunks = Math.ceil(gzip.byteLength / HELD_CHUNK_BYTES), size = this.sql.databaseSize;
    const bytes = gzip.byteLength + manifestBytes;
    if (!Number.isSafeInteger(size) || size < 0 || size + bytes + (chunks + 8) * 16_384 > DATABASE_HEADROOM_BYTES
      || this.heldBytes() + bytes > DURABLE_HELD_MAX_BYTES) return false;
    const kept = this.storage.transactionSync(() => {
      // Chunk rows, synchronous KV checkpoint and the budget row. First use also creates the table.
      if (!this.reserve(chunks + 2 + (this.packing ? 0 : 2), now, HOLD_KEEP_WRITES)) return false;
      // Include board reservations so direct fallback can pay for the board rows after a rollback.
      const writeBoard = prepareBoard?.();
      if (prepareBoard && !writeBoard) throw new Error('raw-packboard');
      if (!this.packing) this.sql.exec(`CREATE TABLE dale_raw_packing (
        feed TEXT NOT NULL, quarter INTEGER NOT NULL, received_at INTEGER NOT NULL, label TEXT NOT NULL,
        piece INTEGER NOT NULL, gzip BLOB NOT NULL, manifest TEXT,
        PRIMARY KEY(feed,quarter,received_at,label,piece)) WITHOUT ROWID`);
      for (let piece = 0; piece < chunks; piece++) {
        const start = piece * HELD_CHUNK_BYTES;
        this.sql.exec('INSERT INTO dale_raw_packing VALUES(?,?,?,?,?,?,?)', manifest.feed, quarterAt(manifest.receivedAt),
          manifest.receivedAt, manifest.label ?? '', piece, gzip.slice(start, start + HELD_CHUNK_BYTES).buffer, piece === 0 ? text : null);
      }
      writeBoard?.();
      this.saveSync(next, manifest);
      if (this.sql.databaseSize > DATABASE_HEADROOM_BYTES) throw new Error('raw-packroom');
      return true;
    });
    if (kept) this.packing = true;
    return kept;
  }

  committed(manifest: Manifest) { this.afterHold?.(manifest); }

  private heldBytes() {
    const exists = (name: string) => this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name).toArray().length > 0;
    const size = (table: string, expr: string) => Number(this.sql.exec(`SELECT COALESCE(SUM(${expr}),0) AS bytes FROM ${table}`).toArray()[0]!.bytes);
    return (this.packing ? size('dale_raw_packing', 'length(gzip)+COALESCE(length(CAST(manifest AS BLOB)),0)') : 0)
      + (exists('dale_raw_held') ? size('dale_raw_held', 'length(gzip)') : 0)
      + (exists('dale_raw_overflow') ? size('dale_raw_overflow', 'length(CAST(manifest AS BLOB))') : 0);
  }

  due(now: number) {
    if (!this.packing) return;
    // Oldest first, but packs that failed go after the others and take turns: one that can never be built must not hold any up.
    const aside = [...this.aside.values()];
    const next = this.sql.exec(`SELECT feed,quarter FROM dale_raw_packing WHERE quarter<=? AND piece=0
      ORDER BY ${aside.length ? `CASE ${aside.map((_, i) => `WHEN feed=? AND quarter=? THEN ${i + 1}`).join(' ')} ELSE 0 END,` : ''}quarter,feed LIMIT 1`,
    now - WAIT - RAW_PACK_QUARTER_MS, ...aside.flatMap(({ feed, quarter }) => [feed, quarter])).toArray()[0];
    if (!next) return;
    const feed = String(next.feed) as RawFeed, quarter = Number(next.quarter);
    const answers: Held[] = [];
    let bytes = 0, indexBytes = 64;
    // The cursor visits first pieces in receipt order. No compressed payload is selected here.
    for (const row of this.sql.exec(`SELECT manifest FROM dale_raw_packing WHERE feed=? AND quarter=? AND piece=0
      ORDER BY received_at,label`, feed, quarter).toArray()) {
      const manifest = JSON.parse(String(row.manifest)) as Manifest, length = manifest.gzipBytes;
      const manifestBytes = encoder.encode(String(row.manifest)).byteLength + 32;
      if (answers.length && (bytes + length > PACK_BYTES || bytes + length + indexBytes + manifestBytes > RAW_PACK_MAX_BYTES)) break;
      answers.push({ manifest, chunks: Math.ceil(length / HELD_CHUNK_BYTES) });
      bytes += length;
      indexBytes += manifestBytes;
    }
    return { feed, quarter, hour: rawHour(quarter), answers };
  }

  build(batch: NonNullable<ReturnType<RawPacking['due']>>) {
    const { feed, quarter, answers } = batch;
    return encodeRawPack(answers.map(answer => answer.manifest), (i, target) => {
      const { manifest, chunks } = answers[i]!;
      for (let piece = 0; piece < chunks; piece++) {
        const row = this.sql.exec('SELECT gzip FROM dale_raw_packing WHERE feed=? AND quarter=? AND received_at=? AND label=? AND piece=?',
          feed, quarter, manifest.receivedAt, manifest.label ?? '', piece).toArray()[0];
        const bytes = row?.gzip instanceof ArrayBuffer ? new Uint8Array(row.gzip) : row?.gzip;
        const start = piece * HELD_CHUNK_BYTES;
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== Math.min(HELD_CHUNK_BYTES, target.byteLength - start))
          throw new Error('raw-packpiece');
        target.set(bytes, start);
      }
    });
  }

  key(batch: NonNullable<ReturnType<RawPacking['due']>>, sha: string) {
    return `raw/v1/${batch.hour.slice(0, 10)}/${batch.feed}/${rawPackName(batch.answers, sha)}`;
  }

  reservePack(batch: NonNullable<ReturnType<RawPacking['due']>>, now: number) {
    const chunks = batch.answers.reduce((n, answer) => n + answer.chunks, 0);
    // Deleted pieces, one pack row, budget row and on first use a table creation.
    return this.reserve(chunks + 2 + (this.packed ? 0 : 2), now);
  }

  finishPack(batch: NonNullable<ReturnType<RawPacking['due']>>, key: string) {
    const { hour, feed, quarter, answers } = batch, ledger: Ledger = { hour, feeds: {} };
    const receipts = answers.map(({ manifest }) => {
      sumRawCounts(ledger, feed, manifest);
      return [manifest.receivedAt, manifest.label ?? ''];
    });
    this.storage.transactionSync(() => {
      if (!this.packed) this.sql.exec(`CREATE TABLE dale_raw_packed (
        hour TEXT NOT NULL, key TEXT NOT NULL, feed TEXT NOT NULL, counts TEXT NOT NULL, receipts TEXT NOT NULL,
        PRIMARY KEY(hour,key)) WITHOUT ROWID`);
      for (const { manifest } of answers) this.sql.exec('DELETE FROM dale_raw_packing WHERE feed=? AND quarter=? AND received_at=? AND label=?',
        feed, quarter, manifest.receivedAt, manifest.label ?? '');
      this.sql.exec('INSERT INTO dale_raw_packed VALUES(?,?,?,?,?)', hour, key, feed, JSON.stringify(ledger.feeds[feed]), JSON.stringify(receipts));
    });
    this.packed = true;
  }

  marks(): Closed[] {
    if (!this.closed) return [];
    return this.sql.exec('SELECT hour,closed_at FROM dale_raw_closed_hours ORDER BY hour').toArray()
      .map(row => ({ hour: String(row.hour), closedAt: row.closed_at === null ? null : Number(row.closed_at) }));
  }

  mark(hour: string) {
    if (!this.closed) return undefined;
    const row = this.sql.exec('SELECT closed_at FROM dale_raw_closed_hours WHERE hour=?', hour).toArray()[0];
    return row && { hour, closedAt: row.closed_at === null ? null : Number(row.closed_at) };
  }

  ledger(hour: string, checkpoint: Ledger | undefined): Ledger {
    const ledger: Ledger = checkpoint ? structuredClone(checkpoint) : { hour, feeds: {} };
    if (this.packed) for (const row of this.sql.exec('SELECT feed,counts FROM dale_raw_packed WHERE hour=? ORDER BY key', hour).toArray())
      sumRawCounts(ledger, String(row.feed) as RawFeed, JSON.parse(String(row.counts)));
    return ledger;
  }

  seal(hour: string, now: number, state: RawArchiveState) {
    // Seal and checkpoint together: a restart cannot see the seal with stale direct counts.
    if (!this.reserve(3 + (this.closed ? 0 : 2), now)) return false;
    // Keep receipt identities with the short-lived seal. Once packed rows are removed,
    // a repeated response from this hour can still be recognized before the late path.
    const receipts: Partial<Record<RawFeed, [number, string][]>> = {};
    if (this.packed) for (const row of this.sql.exec('SELECT feed,receipts FROM dale_raw_packed WHERE hour=?', hour).toArray()) {
      const feed = String(row.feed) as RawFeed;
      (receipts[feed] ??= []).push(...JSON.parse(String(row.receipts)) as [number, string][]);
    }
    this.storage.transactionSync(() => {
      if (!this.closed) this.sql.exec(`CREATE TABLE dale_raw_closed_hours (
        hour TEXT PRIMARY KEY, closed_at INTEGER, receipts TEXT NOT NULL) WITHOUT ROWID`);
      this.sql.exec('INSERT INTO dale_raw_closed_hours(hour,receipts) VALUES(?,?)', hour, JSON.stringify(receipts));
      this.saveSync(state);
    });
    this.closed = true;
    return true;
  }

  reserveCheckpoint(now: number) { return this.reserve(2, now); }
  reserveClose(now: number) { return this.reserve(3, now); } // Budget row, closing time and checkpoint removal.
  close(hour: string, now: number) { this.sql.exec('UPDATE dale_raw_closed_hours SET closed_at=? WHERE hour=?', now, hour); }

  cleanPacked(hour: string, now: number) {
    if (!this.packed) return false;
    const n = Number(this.sql.exec('SELECT COUNT(*) AS n FROM dale_raw_packed WHERE hour=?', hour).toArray()[0]!.n);
    if (!n || !this.reserve(n + 1, now)) return false;
    this.sql.exec('DELETE FROM dale_raw_packed WHERE hour=?', hour);
    return true;
  }

  expire(mark: Closed, now: number) {
    if (mark.closedAt !== null && now - mark.closedAt >= MARK_KEEP && !this.hasHour(mark.hour)
      && !(this.packed && this.sql.exec('SELECT 1 FROM dale_raw_packed WHERE hour=? LIMIT 1', mark.hour).toArray().length)
      && this.reserve(2, now))
      this.sql.exec('DELETE FROM dale_raw_closed_hours WHERE hour=?', mark.hour);
  }

  async drain(state: RawArchiveState, at: number, io: PackDrain) {
    const failuresBefore = state.failures;
    let recovered = false, saved = false, stopped = false;
    const writeBudgetStop = (now: number, refund = false) => {
      if (refund) {
        io.refund({ a: 1, b: 1 });
        state.credit.writes++;
      }
      io.writeBudgetStop(now);
      stopped = true;
    };
    const attempt = async (step: string, now: number, action: (ops: Ops) => Promise<void>) => {
      const ops = { a: 1, b: 1 };
      try { await action(ops); }
      catch (error) {
        await io.failed(step, error, now);
        return false;
      } finally { io.refund(ops); }
      recovered = saved = true;
      return true;
    };
    const cleanup = async (h: string, now: number, checkpointReserved = false) => {
      const ledger = state.ledgers[h];
      if (ledger) {
        if (!checkpointReserved && !this.reserveCheckpoint(now)) return;
        delete state.ledgers[h];
        try { await io.checkpoint(); }
        catch (error) { state.ledgers[h] = ledger; throw error; }
      }
      return this.cleanPacked(h, now) || !!ledger;
    };
    for (const mark of this.marks()) if (mark.closedAt !== null) {
      const now = this.now(at);
      recovered = await cleanup(mark.hour, now) || recovered;
      if (!state.ledgers[mark.hour]) this.expire(mark, now);
    }

    for (let i = 0; i < PACKS_PER_POLL && io.available(this.now(at)); i++) {
      const now = this.now(at), batch = this.due(now);
      if (!batch) break;
      const id = `${batch.feed}/${batch.quarter}`;
      // Operations first: they can be given back, while SQLite writes set aside on every poll of a long stop cannot.
      if (!io.credit(0, 1, 1, now)) { stopped = true; break; }
      if (!this.reservePack(batch, now)) {
        writeBudgetStop(now, true);
        break;
      }
      await io.checkpoint();
      if (!await attempt('pack', now, async ops => {
        const bytes = this.build(batch);
        let start = 0;
        for (const { manifest } of batch.answers) {
          const end = start + manifest.gzipBytes;
          if (await sha256BytesHex(bytes.subarray(start, end)) !== manifest.gzipSHA256) throw new Error('raw-checksum');
          start = end;
        }
        const sum = await sha256(bytes), key = this.key(batch, digestHex(sum));
        await io.prove(ops, key, bytes, 'application/octet-stream', sum, now);
        this.finishPack(batch, key);
      })) {
        this.aside.delete(id);
        if (this.aside.size >= ASIDE_MAX) this.aside.delete(this.aside.keys().next().value!);
        this.aside.set(id, { feed: batch.feed, quarter: batch.quarter });
        break;
      }
      this.aside.delete(id);
    }

    for (const h of [...new Set([...io.openHours(), ...this.marks().filter(mark => mark.closedAt === null).map(mark => mark.hour)])].sort()) {
      const now = this.now(at), mark = this.mark(h);
      if (!io.available(now) || !rawHourDue(h, now) || this.hasHour(h)
        || (!mark && io.blocked(h))) continue;
      const ledger = this.ledger(h, state.ledgers[h]);
      const bytes = encoder.encode(JSON.stringify(ledger));
      if (!mark) {
        // Spend the kept bytes exactly once, as part of sealing; a retry only buys operations.
        const keep = [...io.openHours()].filter(other => other !== h).length * 4096;
        const room = Math.max(4096, bytes.byteLength);
        if (!io.credit(room, 0, 0, now, keep, 0)) { stopped = true; continue; }
        let sealed = false;
        // Saved with the seal. An older hour that closes late never replaces a newer one.
        if (h >= (state.lastHour?.hour ?? '')) state.lastHour = ledger;
        try { sealed = this.seal(h, now, state); }
        finally { if (!sealed) state.credit.bytes += room; }
        if (!sealed) { writeBudgetStop(now); continue; }
      }
      if (!io.credit(0, 1, 1, now)) { stopped = true; continue; }
      if (!this.reserveClose(now)) { writeBudgetStop(now, true); continue; }
      await io.checkpoint();
      if (!await attempt('ledger', now, async ops => {
        await io.prove(ops, ledgerKey(ledger), bytes, 'application/json', await sha256(bytes), now);
        this.close(h, this.now(now));
      })) break;
      await cleanup(h, now, true);
    }
    // A pack or ledger that went through ends an operation or SQLite stop, as a direct save does. Otherwise rail polls
    // would stay at one an hour once every feed is packed.
    const over = saved && !stopped && (state.reason === 'free-operation-budget' || state.reason === 'sql-write-budget');
    if ((over || state.reason === 'archive-error' || state.reason === 'waiting') && !state.pending.length) {
      // A successful retry clears the active error while leaving the existing error totals intact.
      if (recovered && state.failures === failuresBefore && io.credit(0, 0, 0, this.now(at))) {
        state.reason = 'ready';
        await io.checkpoint();
      }
    }
  }
}
