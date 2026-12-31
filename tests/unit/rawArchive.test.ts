import { dueSources, TRAFFIC_SOURCES } from '../../worker/traffic-archive';
import bindings from 'gtfs-realtime-bindings';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { A_LIMIT, B_LIMIT, CORRIDOR_RESERVE, HistoryArchive, type HistoryBucket } from '../../worker/history-archive';
import { archiveUsage, debitArchiveUsage } from '../../worker/archive-ledger';
import { reserveRequests, type RequestBudget } from '../../worker/request-budget';
import { HistoryJournal, historyContextKey } from '../../worker/history-journal';
import { RawArchive, PENDING_PER_FEED, RECOVER_PER_POLL, RECOVER_WAIT_MAX_MS, RECOVER_WAIT_MIN_MS, errorCode, newRawArchiveState, type RawArchiveState, type RawCheckPoll, type RawResponse } from '../../worker/raw-archive';
import { DURABLE_HELD_MAX_BYTES, HELD_CHUNK_BYTES, RawHeldStore, type RawHeldStorage } from '../../worker/raw-held';
import { DATABASE_HEADROOM_BYTES } from '../../worker/arrival-confidence';
import { REGION_COUNTIES } from '../../worker/region-raw';
import { createFeedClass, createRouter } from '../../worker/service';
import * as dataChecks from '../../worker/data-checks';
import { VEHICLE_MODES } from '../../worker/busdv-archive';
import { ALERTS, ROTATION, ROTATION_PER_MINUTE } from '../../worker/weather-archive';
import { COUNT_MAX_BYTES, countJson } from '../../worker/record-count';
import { liveDataset as ds, NOW, binaryFeed, vehicle, update } from '../helpers/liveBus';
import { RawPacking, rawHour, rawPackFeeds } from '../../worker/raw-packing';
import { readRawPack } from '../../src/domain/rawPack';
import { GhostBoardStore } from '../../worker/ghost-board-store';
import { GhostOriginals, originalsCursor } from '../../worker/ghost-originals';
import { readFileSync } from 'node:fs';
// @ts-expect-error The Node CLI is an untyped JavaScript entry point.
import { drill } from '../../scripts/raw-drill.mjs';
import type { CrossingKey, ForecastResponse } from '../../src/domain/crossingForecast';
import { LATEST_GROUPS, type LatestResponse } from '../../src/domain/latestReadings';
const databases: DatabaseSync[] = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); for (const db of databases.splice(0)) db.close(); });
/** Runs a capture under fake timers, moving the clock only to the next timer that is set. Real work (hashing,
 *  gzip, SQLite) then takes no fake time, so a slow machine does not make a capture look longer (CI, #483). */
async function drive<T>(run: Promise<T>) {
  let done = false;
  const settled = run.then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error }),
  ).finally(() => { done = true; });
  while (!done) {
    await new Promise<void>(resolve => setImmediate(resolve));
    if (!done && vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
  }
  const result = await settled;
  if (!result.ok) throw result.error;
  return result.value;
}
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const original = () => new Uint8Array(binaryFeed([{ id: 'synthetic', vehicle: vehicle() }]));
const input = (receivedAt = NOW, bytes = original()): RawResponse => ({ feed: 'getVehiclePositions', receivedAt, bytes });
function sqlite() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const storage: RawHeldStorage = {
    sql: { get databaseSize() { return Number(db.prepare('PRAGMA page_count').get()!.page_count) * 4096; },
      exec(query, ...bindings: (string | number | ArrayBuffer | null)[]) {
        const rows = db.prepare(query).all(...bindings.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value)) as Record<string, unknown>[];
        return { toArray: () => rows };
      } },
    transactionSync<T>(callback: () => T): T {
      db.exec('SAVEPOINT transaction_sync');
      try { const result = callback(); db.exec('RELEASE transaction_sync'); return result; }
      catch (error) { db.exec('ROLLBACK TO transaction_sync; RELEASE transaction_sync'); throw error; }
    },
  };
  return { db, storage };
}
async function harness({ overflow = false, boardFailed, packs, atomicBoard = false }: {
  overflow?: boolean; boardFailed?: (at: number) => void; packs?: string; atomicBoard?: boolean;
} = {}) {
  const { db, storage } = sqlite();
  const journal = new HistoryJournal(storage, ds, await historyContextKey(ds)); journal.setEnabled(true, NOW);
  const objects = new Map<string, Uint8Array<ArrayBuffer>>(), calls: string[] = [];
  let fail = '', failOnce = '', ambiguous = 0, ambiguousKey = '';
  let packPut: ((key: string, bytes: Uint8Array<ArrayBuffer>, existed: boolean) => void | Promise<void>) | undefined;
  const simulateKv = packs !== undefined || atomicBoard;
  if (simulateKv) db.exec('CREATE TABLE fixture_kv (id INTEGER PRIMARY KEY, body TEXT)');
  const saveFixture = (state: RawArchiveState) => {
    if (simulateKv) db.prepare('INSERT OR REPLACE INTO fixture_kv VALUES(1,?)').run(JSON.stringify(state));
  };
  const bucket: HistoryBucket = {
    async put(key, bytes, options) {
      calls.push('put:' + key);
      expect(options.onlyIf).toEqual({ etagDoesNotMatch: '*' });
      expect(options.storageClass).toBe('Standard');
      expect(sha(new Uint8Array(bytes))).toBe(Buffer.from(options.sha256).toString('hex'));
      const meta = JSON.parse(String(db.prepare('SELECT body FROM dale_archive_meta').get()!.body));
      expect(meta.reservedBytes).toBeGreaterThan(bytes.byteLength);
      if (fail && key.includes(fail)) throw new Error('synthetic failure');
      if (failOnce && key.includes(failOnce)) { failOnce = ''; throw new Error('synthetic one-time failure'); }
      const existed = objects.has(key);
      if (!existed) objects.set(key, new Uint8Array(bytes.slice(0)));
      if (simulateKv && (/\.pack$|\/ledgers\//.test(key))) {
        await packPut?.(key, new Uint8Array(bytes), existed);
        return existed ? null : { size: bytes.byteLength };
      }
      // A late answer repeats for the same key, so by default it outlasts the one immediate retry of an original.
      if (ambiguous && (!ambiguousKey || key === ambiguousKey)) { ambiguous--; ambiguousKey = ambiguous ? key : ''; throw new Error('synthetic ambiguous completion'); }
      return null; // Conditional-create collisions still require identical readback.
    },
    async get(key) {
      calls.push('get:' + key); const data = objects.get(key);
      return data ? { size: data.byteLength, arrayBuffer: async () => data.slice().buffer } : null;
    },
  };
  const archive = new HistoryArchive(storage, journal, bucket, undefined, () => NOW);
  let state = newRawArchiveState(), saved = structuredClone(state), checkpoints = 0, failCheckpoint = false, onCheckpoint: (() => void) | undefined;
  let packing: RawPacking | undefined, boardStore: GhostBoardStore | undefined;
  let onSyncCheckpoint: (() => void) | undefined;
  const health = { since: NOW, failures: [] as [number, number][] };
  const make = () => {
    const reserve = (units: number, now: number, keep?: number) => journal.reserveSpareWrites(units, now, keep);
    packing = packs === undefined ? undefined : new RawPacking(storage, rawPackFeeds(packs), reserve, next => {
      saveFixture(next);
      onSyncCheckpoint?.();
    });
    const board = boardStore = atomicBoard ? new GhostBoardStore(storage, reserve, health) : undefined;
    return new RawArchive(state, archive, bucket, async () => {
      checkpoints++;
      onCheckpoint?.();
      if (failCheckpoint) { failCheckpoint = false; throw new Error('synthetic checkpoint failure'); }
      saved = structuredClone(state);
      saveFixture(state);
    }, board ? {
      save: (rows, now) => board.save(rows, now) === 'saved',
      failed: at => board.failed(at),
      prepare: (rows, now) => board.prepareLiveSave(rows, now),
      committed: () => board.committed(),
    } : boardFailed && { save: () => true, failed: boardFailed },
    new RawHeldStore(storage, (units, now) => journal.reserveRawWrites(units, now)), overflow, packing);
  };
  let raw = make();
  return { db, storage, journal, archive, objects, calls, bucket, health,
    get raw() { return raw; }, get state() { return state; }, get checkpoints() { return checkpoints; }, get packing() { return packing; },
    get boardRevision() { return boardStore?.revision; },
    sqlWrites: () => Number(db.prepare('SELECT total_changes() AS n').get()!.n),
    failNextCheckpoint: () => { failCheckpoint = true; },
    onCheckpoint: (hook?: () => void) => { onCheckpoint = hook; },
    onSyncCheckpoint: (hook?: () => void) => { onSyncCheckpoint = hook; },
    onPackPut: (hook?: typeof packPut) => { packPut = hook; },
    finish: () => { saved = structuredClone(state); saveFixture(state); },
    restart: (enabled = overflow, packSetting = packs) => {
      overflow = enabled; packs = packSetting;
      const persisted = simulateKv ? db.prepare('SELECT body FROM fixture_kv').get()?.body : undefined;
      state = persisted ? JSON.parse(String(persisted)) : structuredClone(saved);
      raw = make();
    },
    fail: (value: string) => { fail = value; }, failOnce: (value: string) => { failOnce = value; }, ambiguous: (times = 2) => { ambiguous = times; } };

}

describe('raw archive durability', () => {
  const rows = (db: DatabaseSync) => db.prepare('SELECT key, chunk, length(gzip) AS bytes, gzip_sum FROM dale_raw_held ORDER BY key, chunk').all();
  const manifest = (objects: Map<string, Uint8Array<ArrayBuffer>>, key: string) =>
    JSON.parse(new TextDecoder().decode(objects.get(key + '.manifest.json')));
  const randomBytes = (size: number) => {
    const bytes = new Uint8Array(size);
    for (let start = 0; start < bytes.length; start += 65_536) crypto.getRandomValues(bytes.subarray(start, start + 65_536));
    return bytes;
  };

  it('A1 recovers and removes chunked held bytes after a restart', async () => {
    const h = await harness(), bytes = randomBytes(HELD_CHUNK_BYTES + 100);
    h.fail('.pb.gz'); await h.raw.capture([input(NOW, bytes)], NOW, []);
    const { key, manifest: receipt } = h.state.pending[0]!;
    expect(h.calls.filter(call => call === 'put:' + key)).toHaveLength(2);
    const saved = rows(h.db);
    expect(saved).toEqual([
      { key, chunk: 0, bytes: 1_500_000, gzip_sum: receipt.gzipSHA256 },
      { key, chunk: 1, bytes: receipt.gzipBytes - 1_500_000, gzip_sum: receipt.gzipSHA256 },
    ]);
    h.restart(); h.fail('');
    await h.raw.capture([], NOW + 30_000, []);
    expect(Buffer.compare(gunzipSync(h.objects.get(key)!), bytes)).toBe(0);
    expect(h.raw.status()).toMatchObject({ pending: 0, heldSaved: 1, missing: 0, heldNow: 0 });
    expect(rows(h.db)).toEqual([]);
  });

  it('says when the newest answer of any feed was saved, and never moves it for an answer that was lost', async () => {
    const h = await harness();
    expect(h.raw.status().lastSavedAt).toBeNull();
    await h.raw.capture([input()], NOW, []);
    expect(h.raw.status().lastSavedAt).toBe(NOW);
    await h.raw.capture([{ ...input(NOW + 30_000), feed: 'getTripUpdates' }], NOW + 30_000, []);
    expect(h.raw.status().lastSavedAt).toBe(NOW + 30_000);
    // Nothing new to save, and an answer refused for safety, both leave the time where it was.
    await h.raw.capture([], NOW + 60_000, []);
    await h.raw.capture([input(NOW + 90_000, new TextEncoder().encode('synthetic-secret'))], NOW + 90_000, ['synthetic-secret']);
    expect(h.raw.status()).toMatchObject({ lastSavedAt: NOW + 30_000, blockedSecrets: 1 });
    h.restart();
    expect(h.raw.status().lastSavedAt).toBe(NOW + 30_000);
  });

  it('A2 discards corrupted chunks without uploading them', async () => {
    const h = await harness(); h.fail('.pb.gz'); await h.raw.capture([input()], NOW, []);
    h.db.exec('UPDATE dale_raw_held SET gzip=zeroblob(length(gzip))');
    h.restart(); h.fail(''); h.calls.length = 0;
    await h.raw.capture([], NOW + 30_000, []);
    expect(h.calls.some(call => call.startsWith('put:'))).toBe(false);
    expect(h.raw.status()).toMatchObject({ pending: 0, missing: 1, heldSaved: 0, heldNow: 0 });
    expect(rows(h.db)).toEqual([]);
  });

  it('retains the SQLite copy through a manifest failure and a refused cleanup reservation', async () => {
    const h = await harness(); h.fail('.pb.gz'); await h.raw.capture([input()], NOW, []);
    const { key } = h.state.pending[0]!;
    h.fail('.manifest.json'); await h.raw.capture([], NOW + 30_000, []);
    expect(h.objects.has(key)).toBe(true);
    expect(h.objects.has(key + '.manifest.json')).toBe(false);
    expect(rows(h.db)).toHaveLength(1);
    const reserve = h.journal.reserveRawWrites.bind(h.journal);
    const budget = vi.spyOn(h.journal, 'reserveRawWrites').mockImplementation((units, now) => units === 2 ? false : reserve(units, now));
    h.fail(''); await h.raw.capture([], NOW + 60_000, []);
    expect(h.objects.has(key + '.manifest.json')).toBe(true);
    expect(rows(h.db)).toHaveLength(1);
    expect(h.raw.status()).toMatchObject({ pending: 1, heldSaved: 1, missing: 0 });
    budget.mockRestore(); h.finish(); h.restart();
    await h.raw.capture([], NOW + 90_000, []);
    expect(rows(h.db)).toEqual([]);
    expect(h.raw.status()).toMatchObject({ pending: 0, heldSaved: 1, missing: 0 });
    expect(h.raw.status().hoursUTC[0]!.feeds.getVehiclePositions!.count).toBe(1);
  });

  it.each(['held cap', 'database headroom'])('A3 counts an absent original missing at the %s', async limit => {
    const h = await harness(); h.fail('.pb.gz');
    await h.raw.capture([input()], NOW, []);
    if (limit === 'held cap') {
      const exec = h.storage.sql.exec.bind(h.storage.sql);
      vi.spyOn(h.storage.sql, 'exec').mockImplementation((query, ...bindings) => query.includes('SUM(length(gzip))')
        ? { toArray: () => [{ bytes: DURABLE_HELD_MAX_BYTES }] } : exec(query, ...bindings));
    } else vi.spyOn(h.storage.sql, 'databaseSize', 'get').mockReturnValue(DATABASE_HEADROOM_BYTES - 1);
    await h.raw.capture([input(NOW + 1)], NOW + 1, []);
    expect(rows(h.db)).toHaveLength(1);
    h.restart(); h.fail(''); await h.raw.capture([], NOW + 30_000, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, missing: 1, heldSaved: 1 });
  });

  it.each(['held cap', 'database headroom'])('A3b keeps a failed upload in memory when the SQLite hold is full at the %s', async limit => {
    const h = await harness(); h.fail('.pb.gz');
    if (limit === 'held cap') {
      const exec = h.storage.sql.exec.bind(h.storage.sql);
      vi.spyOn(h.storage.sql, 'exec').mockImplementation((query, ...bindings) => query.includes('SUM(length(gzip))')
        ? { toArray: () => [{ bytes: DURABLE_HELD_MAX_BYTES }] } : exec(query, ...bindings));
    } else vi.spyOn(h.storage.sql, 'databaseSize', 'get').mockReturnValue(DATABASE_HEADROOM_BYTES - 1);
    await h.raw.capture([input()], NOW, []);
    expect(h.raw.status()).toMatchObject({ pending: 1, heldNow: 1, missing: 0 });
    h.fail(''); await h.raw.capture([], NOW + 30_000, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, heldNow: 0, missing: 0 });
  });

  it('A4 keeps a failed upload in memory when its chunk write reservation is refused', async () => {
    const h = await harness(), reserve = h.journal.reserveRawWrites.bind(h.journal);
    const budget = vi.spyOn(h.journal, 'reserveRawWrites').mockImplementation((units, now) => units === 4 ? false : reserve(units, now));
    h.fail('.pb.gz'); await h.raw.capture([input()], NOW, []);
    expect(budget).toHaveBeenCalledWith(4, NOW);
    expect(h.db.prepare("SELECT name FROM sqlite_master WHERE name='dale_raw_held'").get()).toBeUndefined();
    expect(h.raw.status()).toMatchObject({ pending: 1, heldNow: 1, missing: 0 });
    h.fail(''); await h.raw.capture([], NOW + 30_000, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, heldNow: 0, heldSaved: 1, missing: 0 });
  });

  it('A5 holds more than eight polls and bounds pending receipts on the same feed', async () => {
    const h = await harness(); h.fail('.pb.gz');
    for (let i = 0; i <= PENDING_PER_FEED; i++) {
      const at = NOW + i * 30_000;
      await h.raw.capture([input(at)], at, []);
      if (i === 8) expect(h.raw.status()).toMatchObject({ pending: 9, heldNow: 9, missing: 0 });
    }
    expect(h.raw.status()).toMatchObject({ pending: 32, heldNow: 32, missing: 1 });
    expect(rows(h.db)).toHaveLength(32);
  });

});
describe('raw overflow hold', () => {
  type Receipt = RawArchiveState['pending'][number];
  const minute = 60_000;
  const nextHour = (Math.floor(NOW / 3_600_000) + 1) * 3_600_000;
  const feeds = ['getVehiclePositions', 'getTripUpdates', 'getAlerts', 'rail-getVehiclePositions',
    'rail-getTripUpdates', 'rail-getAlerts', 'raildata-poll', 'busdv-poll', 'traffic-poll'] as const;
  const entries = (db: DatabaseSync) => db.prepare('SELECT key, feed, received_at, manifest FROM dale_raw_overflow ORDER BY feed, received_at').all();
  const receipt = (index: number, feed: RawResponse['feed'] = feeds[0], label?: string): Receipt => ({
    key: 'synthetic-pending-' + feed + '-' + index,
    manifest: { v: 1, feed, receivedAt: NOW - 2 * minute - index, count: 1, rawBytes: 0, gzipBytes: 0,
      sha256: '0'.repeat(64), gzipSHA256: '0'.repeat(64), identical: 0, upstreamHeaderTimestamp: null, label },
  });
  const fill = (h: Awaited<ReturnType<typeof harness>>, count = PENDING_PER_FEED, feed = feeds[0] as RawResponse['feed'], label?: string) => {
    h.state.pending.push(...Array.from({ length: count }, (_, i) => receipt(i, feed, label)));
  };
  const outage = (h: Awaited<ReturnType<typeof harness>>) => {
    const get = h.bucket.get.bind(h.bucket);
    return vi.spyOn(h.bucket, 'get').mockImplementation(key => {
      if (key.startsWith('synthetic-pending-')) return Promise.reject(new Error('synthetic outage'));
      return get(key);
    });
  };
  const makeSpool = async (h: Awaited<ReturnType<typeof harness>>, responses = [input()]) => {
    const down = outage(h);
    for (const feed of new Set(responses.map(r => r.feed))) fill(h, PENDING_PER_FEED, feed);
    await h.raw.capture(responses, NOW, []);
    down.mockRestore();
    h.state.pending = [];
    h.finish();
    h.restart();
  };

  it('saves the 33rd answer in SQLite and acknowledges it once', async () => {
    const h = await harness({ overflow: true }), onAccepted = vi.fn();
    h.fail('.pb.gz');
    await h.raw.capture(Array.from({ length: 32 }, (_, i) => input(NOW - 32 + i)), NOW - 1, []);
    const answer = new Uint8Array(binaryFeed([]));
    await h.raw.capture([{ ...input(NOW, answer), onAccepted }], NOW, []);
    expect(h.raw.status()).toMatchObject({ pending: 32, heldNow: 33, missing: 0, overflowNow: 1, overflowSaved: 0 });
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(h.state.last.getVehiclePositions).toBe(sha(answer));
    expect(h.state.records?.getVehiclePositions).toMatchObject({ records: 0 });
  });

  it('reports an answer saved in the overflow to feed health, so the feed does not look silent', async () => {
    const h = await harness({ overflow: true });
    h.fail('.pb.gz');
    await h.raw.capture(Array.from({ length: 32 }, (_, i) => input(NOW - 32 + i)), NOW - 1, []);
    const checks: RawCheckPoll = { answers: {}, positions: [] };
    await h.raw.capture([input(NOW)], NOW, [], checks);
    expect(h.raw.status()).toMatchObject({ overflowNow: 1, missing: 0 });
    expect(checks.answers.getVehiclePositions).toMatchObject({ at: NOW });
    expect(checks.positions).toEqual([expect.objectContaining({ at: NOW })]);
  });

  it('keeps the newest feed health answer when one capture queues an older answer and spills a newer one', async () => {
    const h = await harness({ overflow: true });
    h.fail('.pb.gz');
    await h.raw.capture(Array.from({ length: 31 }, (_, i) => input(NOW - 40 + i)), NOW - 2, []);
    const checks: RawCheckPoll = { answers: {}, positions: [] };
    await h.raw.capture([input(NOW - 1), input(NOW)], NOW, [], checks);
    expect(h.raw.status()).toMatchObject({ pending: 32, overflowNow: 1, missing: 0 });
    expect(checks.answers.getVehiclePositions).toMatchObject({ at: NOW });
  });

  it.each(['256 receipts', '192 KiB'])('spools when pending already fills %s', async cap => {
    const h = await harness({ overflow: true });
    if (cap === '256 receipts') for (const feed of feeds) fill(h, feed === feeds[8] ? 8 : 31, feed);
    else fill(h, 20, feeds[0], 'x'.repeat(10_000));
    outage(h);
    await h.raw.capture([{ ...input(), feed: feeds[8] }], NOW, []);
    expect(h.raw.status()).toMatchObject({ missing: 0, overflowNow: 1 });
  });

  it('drains more than eight from held bytes in feed order with verified manifests and one ledger count each', async () => {
    const h = await harness({ overflow: true });
    h.fail('.pb.gz');
    const responses = Array.from({ length: 44 }, (_, i) => input(NOW + i));
    await h.raw.capture(responses, NOW + 44, []);
    expect(h.raw.status()).toMatchObject({ overflowNow: 12, pending: 32 });
    const keys = entries(h.db).map(row => String(row.key));
    h.finish(); h.restart(); h.fail(''); h.calls.length = 0;
    for (let i = 1; i <= 7; i++) await h.raw.capture([], NOW + i * minute, []);
    expect(h.calls.filter(call => keys.includes(call.slice(4)) && call.startsWith('get:')).filter((call, i, calls) => calls.indexOf(call) === i))
      .toEqual(keys.map(key => 'get:' + key));
    for (const key of keys) {
      const gzip = h.objects.get(key)!;
      const manifest = JSON.parse(Buffer.from(h.objects.get(key + '.manifest.json')!).toString());
      expect(sha(gzip)).toBe(manifest.gzipSHA256);
      expect(sha(gunzipSync(gzip))).toBe(manifest.sha256);
      expect(h.calls).toContain('get:' + key + '.manifest.json');
    }
    expect(h.raw.status()).toMatchObject({ pending: 0, overflowNow: 0, overflowSaved: 12, heldNow: 0, heldSaved: 44, missing: 0 });
    expect(h.raw.status().hoursUTC[0]?.feeds.getVehiclePositions?.count).toBe(44);
  });

  it('makes no overflow moves during backoff', async () => {
    const h = await harness({ overflow: true });
    fill(h); const down = outage(h);
    await h.raw.capture([input()], NOW, []);
    down.mockRestore(); h.state.pending = [];
    await h.raw.capture([], NOW + 1, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, overflowNow: 1, overflowSaved: 0 });
  });

  it.each(['256 receipts', '192 KiB'])('stops moving at the %s checkpoint limit', async cap => {
    const h = await harness({ overflow: true });
    await makeSpool(h, Array.from({ length: 12 }, (_, i) => ({ ...input(NOW + i), feed: feeds[8] })));
    if (cap === '256 receipts') for (const feed of feeds.slice(0, 8)) fill(h, 32, feed);
    else {
      fill(h, 8);
      fill(h, 19, feeds[1], 'x'.repeat(9_000));
      const size = (p: Receipt) => Buffer.byteLength(JSON.stringify(p)) + 1;
      const used = h.state.pending.slice(8).reduce((total, p) => total + size(p), 0);
      fill(h, 1, feeds[2], 'x'.repeat(192 * 1024 - used - size(receipt(0, feeds[2], '')) - 1_200));
    }
    await h.raw.capture([], NOW + minute, []);
    const moved = h.state.pending.filter(p => p.manifest.feed === feeds[8]).length;
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThan(12);
    expect(h.state.pending).toHaveLength(cap === '256 receipts' ? 256 : 20 + moved);
    expect(Buffer.byteLength(JSON.stringify(h.state.pending))).toBeLessThanOrEqual(192 * 1024);
    expect(h.raw.status()).toMatchObject({ overflowNow: 12 - moved, overflowSaved: moved });
  });

  it('moves another feed when the first overflow feed still has 32 pending', async () => {
    const h = await harness({ overflow: true });
    await makeSpool(h, [input(), { ...input(), feed: feeds[1] }]);
    fill(h, 8, feeds[2]); fill(h);
    await h.raw.capture([], NOW + minute, []);
    expect(h.state.pending.at(-1)?.manifest.feed).toBe(feeds[1]);
    expect(entries(h.db).map(row => row.feed)).toEqual([feeds[0]]);
  });

  it('keeps older overflow receipts ahead of newer answers from the same feed', async () => {
    const h = await harness({ overflow: true });
    const older = Array.from({ length: 33 }, (_, i) => input(NOW - 33 + i));
    await makeSpool(h, older);
    await h.raw.capture([input(NOW + 1)], NOW + 1, []);
    expect(h.state.pending.map(p => p.manifest.receivedAt)).toEqual(older.slice(0, 32).map(r => r.receivedAt));
    expect(entries(h.db).map(row => row.received_at)).toEqual([NOW - 1, NOW + 1]);
  });

  it('moves 31 older overflow rows before admitting one new answer and spilling the second', async () => {
    const h = await harness({ overflow: true });
    const older = Array.from({ length: 31 }, (_, i) => input(NOW - 31 + i));
    await makeSpool(h, older);
    await h.raw.capture([input(NOW), input(NOW + 1)], NOW + 1, []);
    h.finish();
    h.restart();
    expect(h.state.pending.map(p => p.manifest.receivedAt)).toEqual(older.map(answer => answer.receivedAt));
    expect(entries(h.db).map(row => row.received_at)).toEqual([NOW + 1]);
    expect(h.raw.status()).toMatchObject({ overflowSaved: 31, overflowNow: 1, missing: 0 });
    expect(h.raw.status().hoursUTC[0]?.feeds.getVehiclePositions?.count).toBe(1);
  });

  it('queues an answer out of order instead of losing it when the overflow refuses a backlog-only spill', async () => {
    const h = await harness({ overflow: true });
    await makeSpool(h, [input(NOW - 2)]);
    vi.spyOn(h.storage.sql, 'databaseSize', 'get').mockReturnValue(DATABASE_HEADROOM_BYTES + 1);
    const reserve = h.journal.reserveRawWrites.bind(h.journal);
    vi.spyOn(h.journal, 'reserveRawWrites').mockImplementation((units, now) => units !== 3 && reserve(units, now));
    const accepted = vi.fn();
    await h.raw.capture([{ ...input(NOW + 1), onAccepted: accepted }], NOW + 1, []);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(h.raw.status()).toMatchObject({ missing: 0, errors: { 'overflow:limit': { n: 1 } } });
    expect(entries(h.db).map(row => row.received_at)).not.toContain(NOW + 1);
  });

  it('disarms an owner probe the overflow refuses, so it is not retried every poll', async () => {
    const h = await harness({ overflow: true });
    expect(await h.raw.armOverflowProbe(() => true)).toBe('armed');
    vi.spyOn(h.storage.sql, 'databaseSize', 'get').mockReturnValue(DATABASE_HEADROOM_BYTES + 1);
    await h.raw.capture([input(NOW)], NOW, []);
    await h.raw.capture([input(NOW + 1)], NOW + 1, []);
    expect(h.state.overflowProbeArmed).toBeUndefined();
    expect(h.raw.status()).toMatchObject({ missing: 0, overflowNow: 0, errors: { 'overflow:limit': { n: 1 } } });
  });

  it('counts a moved receipt that cannot reconcile missing once', async () => {
    const h = await harness({ overflow: true });
    await makeSpool(h);
    await h.raw.capture([], NOW + minute, []);
    const key = h.state.pending[0]!.key;
    h.db.prepare('DELETE FROM dale_raw_held WHERE key=?').run(key);
    await h.raw.capture([], NOW + 2 * minute, []);
    h.restart(); await h.raw.capture([], NOW + 3 * minute, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, overflowNow: 0, overflowSaved: 1, heldSaved: 0, missing: 1 });
  });

  it('restarts after R2 fails partway through a drain without counting an answer twice', async () => {
    const h = await harness({ overflow: true });
    await makeSpool(h, [input(), input(NOW + 1), input(NOW + 2)]);
    const [first, second] = entries(h.db).map(row => String(row.key));
    await h.raw.capture([], NOW + minute, []);
    h.fail(second!);
    await h.raw.capture([], NOW + 2 * minute, []);
    expect(h.objects.has(first! + '.manifest.json')).toBe(true);
    expect(h.objects.has(second!)).toBe(false);
    h.restart(); h.fail('');
    await h.raw.capture([], NOW + 3 * minute, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, overflowNow: 0, overflowSaved: 3, heldNow: 0, missing: 0 });
    expect(h.raw.status().hoursUTC[0]?.feeds.getVehiclePositions?.count).toBe(3);
  });

  it.each([false, true])('cleans a checkpointed leftover before acknowledging it, with cleanup refused initially: %s', async refused => {
    const h = await harness({ overflow: true });
    await makeSpool(h);
    const key = String(entries(h.db)[0]!.key);
    const exec = h.storage.sql.exec.bind(h.storage.sql);
    const crash = vi.spyOn(h.storage.sql, 'exec').mockImplementation((query, ...bindings) => {
      if (query.startsWith('DELETE FROM dale_raw_overflow')) throw new Error('synthetic crash before delete');
      return exec(query, ...bindings);
    });
    await h.raw.capture([], NOW + minute, []).catch(() => undefined);
    expect(entries(h.db)).toHaveLength(1);
    crash.mockRestore(); h.restart();
    expect(h.state.pending.map(p => p.key)).toEqual([key]);
    const reserve = vi.spyOn(h.journal, 'reserveRawWrites');
    if (refused) reserve.mockReturnValue(false);
    h.calls.length = 0;
    await h.raw.capture([], NOW + 2 * minute, []);
    if (refused) {
      expect(h.calls).not.toContain('get:' + key);
      expect(h.raw.status()).toMatchObject({ pending: 1, overflowNow: 1, overflowSaved: 1 });
      reserve.mockRestore();
      await h.raw.capture([], NOW + 3 * minute, []);
    }
    h.restart(); await h.raw.capture([], NOW + 4 * minute, []);
    expect(h.calls.filter(call => call === 'put:' + key + '.manifest.json')).toHaveLength(1);
    expect(h.raw.status()).toMatchObject({ pending: 0, overflowNow: 0, overflowSaved: 1, missing: 0 });
    expect(h.raw.status().hoursUTC[0]?.feeds.getVehiclePositions?.count).toBe(1);
  });

  it('keeps the spool and R2 credit when the move checkpoint fails', async () => {
    const h = await harness({ overflow: true });
    await makeSpool(h);
    const rows = entries(h.db), before = h.state.credit.bytes;
    const reserve = vi.spyOn(h.archive, 'reserveRaw');
    h.failNextCheckpoint();
    await expect(h.raw.capture([], NOW + minute, [])).rejects.toThrow('synthetic checkpoint failure');
    const bought = reserve.mock.calls.reduce((sum, call) => sum + call[0], 0);
    expect(h.state.credit.bytes).toBe(before + bought);
    expect(entries(h.db)).toEqual(rows);
    expect(h.raw.status()).toMatchObject({ pending: 0, overflowNow: 1, overflowSaved: 0, heldNow: 1 });
    await h.raw.capture([], NOW + 2 * minute, []);
    await h.raw.capture([], NOW + 3 * minute, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, overflowNow: 0, overflowSaved: 1, heldNow: 0, missing: 0 });
  });

  it('finds the overflow after restart and charges bytes only on the move', async () => {
    const h = await harness({ overflow: true });
    await makeSpool(h);
    const before = { ...h.state.credit };
    const reserve = vi.spyOn(h.archive, 'reserveRaw');
    const gzipBytes = JSON.parse(String(entries(h.db)[0]!.manifest)).gzipBytes as number;
    await h.raw.capture([], NOW + minute, []);
    const bought = reserve.mock.calls.reduce((sum, call) => sum + call[0], 0);
    expect(before.bytes + bought - h.state.credit.bytes).toBe(gzipBytes + 4096);
    expect([h.state.credit.a, h.state.credit.b]).toEqual([before.a, before.b]);
    await h.raw.capture([], NOW + 2 * minute, []);
    expect(h.raw.status()).toMatchObject({ overflowNow: 0, overflowSaved: 1, pending: 0, heldSaved: 1 });
  });

  it('checkpoints moves when every new answer of the poll goes into overflow', async () => {
    const h = await harness({ overflow: true });
    const older = Array.from({ length: 33 }, (_, i) => input(NOW - i));
    await makeSpool(h, older.flatMap(answer => [answer, { ...answer, feed: feeds[1] }]));
    await h.raw.capture([input(NOW + 1), { ...input(NOW + 1), feed: feeds[1] }], NOW + 1, []);
    h.restart();
    expect(h.state.pending).toHaveLength(64);
    expect(h.state.pending.every(p => p.manifest.receivedAt < NOW)).toBe(true);
    expect(h.raw.status()).toMatchObject({ overflowNow: 4, overflowSaved: 64, missing: 0 });
  });

  it('checkpoints the latest overflowed hash, time and record counts during the outage', async () => {
    const h = await harness({ overflow: true });
    fill(h); outage(h);
    await h.raw.capture([input()], NOW, []);
    h.restart();
    expect(h.state.last.getVehiclePositions).toBe(sha(original()));
    expect(h.state.lastAt.getVehiclePositions).toBe(NOW);
    expect(h.raw.status().records.getVehiclePositions).toEqual({ at: NOW, records: 1 });
    // Simulate an already drained row to exercise the checkpointed same-answer check.
    h.db.exec('DELETE FROM dale_raw_overflow');
    const onAccepted = vi.fn();
    await h.raw.capture([{ ...input(), onAccepted }], NOW + 1, []);
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(entries(h.db)).toHaveLength(0);
  });

  it('leaves an answer that first spills this poll in overflow even if R2 recovers', async () => {
    const h = await harness({ overflow: true }); fill(h);
    await h.raw.capture([input()], NOW, []);
    expect(entries(h.db)).toHaveLength(1);
    expect(h.state.pending.some(p => p.manifest.receivedAt === NOW)).toBe(false);
    expect(h.raw.status()).toMatchObject({ overflowSaved: 0, overflowNow: 1 });
  });

  it('keeps both streams in a mixed checkpoint and compares the second overflow answer with the first', async () => {
    const h = await harness({ overflow: true }); fill(h); outage(h);
    const accepted = vi.fn();
    await h.raw.capture([input(), { ...input(), feed: feeds[1] }, { ...input(NOW + 1), onAccepted: accepted }], NOW + 1, []);
    h.restart();
    expect(h.state.last.getVehiclePositions).toBe(sha(original()));
    expect(h.state.last.getTripUpdates).toBe(sha(original()));
    expect(h.state.lastAt).toMatchObject({ getVehiclePositions: NOW + 1, getTripUpdates: NOW });
    expect(h.raw.status().records).toMatchObject({ getVehiclePositions: { at: NOW + 1, records: 1 }, getTripUpdates: { at: NOW, records: 1 } });
    expect(entries(h.db).map(row => JSON.parse(String(row.manifest)).identical)).toEqual([0, 1]);
    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it('acknowledges a redelivered overflow answer without writing it again', async () => {
    const h = await harness({ overflow: true }); fill(h); outage(h);
    await h.raw.capture([input()], NOW, []);
    const rows = entries(h.db);
    const accepted = vi.fn();
    await h.raw.capture([{ ...input(NOW, new Uint8Array(binaryFeed([]))), onAccepted: accepted }], NOW + 1, []);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(entries(h.db)).toEqual(rows);
    expect(h.raw.status()).toMatchObject({ missing: 0, overflowNow: 1 });
  });

  it.each(['cap including manifest', 'write share', 'headroom', 'headroom at commit'])('refuses %s with no half-written answer', async failure => {
    const h = await harness({ overflow: true }); fill(h); outage(h);
    if (failure === 'cap including manifest') {
      await h.raw.capture([input()], NOW, []);
      const { gzipBytes } = JSON.parse(String(entries(h.db)[0]!.manifest));
      const exec = h.storage.sql.exec.bind(h.storage.sql);
      vi.spyOn(h.storage.sql, 'exec').mockImplementation((query, ...bindings) => query.includes('SUM(length(gzip))')
        ? { toArray: () => [{ bytes: DURABLE_HELD_MAX_BYTES - gzipBytes - 1 }] } : exec(query, ...bindings));
    } else if (failure === 'write share') vi.spyOn(h.journal, 'reserveRawWrites').mockReturnValue(false);
    else {
      const size = vi.spyOn(h.storage.sql, 'databaseSize', 'get').mockReturnValue(DATABASE_HEADROOM_BYTES + 1);
      if (failure === 'headroom at commit') size.mockReturnValueOnce(0);
    }
    const accepted = vi.fn(), kept = failure === 'cap including manifest' ? 1 : 0;
    h.state.errors = Object.fromEntries(Array.from({ length: 40 }, (_, i) =>
      ['synthetic:' + i, { n: 1, first: new Date(NOW).toISOString(), last: new Date(NOW).toISOString() }]));
    await h.raw.capture([{ ...input(NOW + 1), onAccepted: accepted }], NOW + 1, []);
    expect(accepted).not.toHaveBeenCalled();
    expect(h.raw.status()).toMatchObject({ missing: 1, heldNow: kept, overflowNow: kept,
      errors: { [failure === 'write share' ? 'overflow:budget' : 'overflow:limit']: { n: 1 } } });
    if (kept) expect(entries(h.db)).toHaveLength(1);
    else expect(h.db.prepare("SELECT name FROM sqlite_master WHERE name IN ('dale_raw_held','dale_raw_overflow')").all()).toEqual([]);
  });

  it('holds the UTC hour ledger open until its overflow answer is recovered', async () => {
    const h = await harness({ overflow: true });
    const at = nextHour - 1;
    await makeSpool(h, [input(at)]);
    h.raw.recordFailure(feeds[0], 'timed-out', at);
    const ledgerKey = 'raw/v1/' + new Date(at).toISOString().slice(0, 10) + '/ledgers/' + new Date(at).toISOString().slice(11, 13) + '.json';
    await h.raw.capture([], nextHour, []);
    expect(h.objects.has(ledgerKey)).toBe(false);
    await h.raw.capture([], nextHour + minute, []);
    const ledger = JSON.parse(Buffer.from(h.objects.get(ledgerKey)!).toString());
    expect(ledger.feeds.getVehiclePositions.count).toBe(1);
    expect(ledger.events.getVehiclePositions['timed-out']).toBe(1);
  });

  it('refuses a secret before saving an answer that would overflow', async () => {
    const h = await harness({ overflow: true }); fill(h); outage(h);
    const secret = 'synthetic-do-not-save';
    await h.raw.capture([input(NOW, new TextEncoder().encode(secret))], NOW, [secret]);
    expect(h.raw.status()).toMatchObject({ blockedSecrets: 1, heldNow: 0, overflowNow: 0, missing: 0 });
    expect(h.objects.size).toBe(0);
  });

  it('keeps the old drop and counter behavior with overflow disabled', async () => {
    const h = await harness(); fill(h); outage(h);
    await h.raw.capture([input()], NOW, []);
    expect(h.raw.status()).toMatchObject({ pending: 32, heldNow: 0, missing: 1, blockedSecrets: 0 });
    expect(h.state.last.getVehiclePositions).toBeUndefined();
    expect(h.db.prepare("SELECT name FROM sqlite_master WHERE name='dale_raw_overflow'").get()).toBeUndefined();
  });

  it('drains the existing spool after the overflow setting is turned off', async () => {
    const h = await harness({ overflow: true });
    await makeSpool(h); h.restart(false);
    await h.raw.capture([], NOW + minute, []);
    await h.raw.capture([], NOW + 2 * minute, []);
    expect(h.raw.status()).toMatchObject({ overflowSaved: 1, heldSaved: 1, overflowNow: 0, pending: 0, missing: 0 });
  });

  it('marks the board interval partial when a board answer goes to overflow', async () => {
    const boardFailed = vi.fn(), h = await harness({ overflow: true, boardFailed });
    fill(h, 32, 'busdv-poll'); outage(h);
    await h.raw.capture([{ ...input(), feed: 'busdv-poll', boardSightings: [
      { stop: 'synthetic-stop', route: '165', direction: 0, scheduledAt: NOW, bus: 'synthetic-bus', seenAt: NOW },
    ] }], NOW, []);
    expect(boardFailed).toHaveBeenCalledExactlyOnceWith(NOW);
    expect(h.raw.status()).toMatchObject({ overflowNow: 1, missing: 0 });
  });

  it('S3 clears overflow and returns to ready with positions in every capture', async () => {
    const h = await harness({ overflow: true });
    await makeSpool(h);
    const readings = [];
    for (let n = 1; n <= 5; n++) {
      const at = NOW + n * 30_000;
      await h.raw.capture([input(at)], at, []);
      const { reason, pending, overflowNow } = h.raw.status();
      readings.push({ reason, pending, overflowNow });
    }
    console.info('S3 reason/pending/overflow:', readings.map(r => [r.reason, r.pending, r.overflowNow].join('/')).join(', '));
    expect(readings[0]).toEqual({ reason: 'ready', pending: 1, overflowNow: 0 });
    for (const reading of readings.slice(1)) expect(reading).toEqual({ reason: 'ready', pending: 0, overflowNow: 0 });
    expect(h.raw.status()).toMatchObject({ overflowSaved: 1, missing: 0 });
    expect(h.raw.status().hoursUTC[0]?.feeds.getVehiclePositions?.count).toBe(6);
  });
});

describe('raw archive outage recovery', () => {
  const poll = (at: number): RawResponse[] => {
    const binaryFeeds = ['getVehiclePositions', 'getTripUpdates', 'getAlerts', 'rail-getVehiclePositions', 'rail-getTripUpdates', 'rail-getAlerts'] as const;
    const jsonFeeds = ['busdv-poll', 'raildata-poll', 'traffic-poll', 'weather-poll'] as const;
    return [...binaryFeeds.map(feed => ({ ...input(at), feed })),
      ...jsonFeeds.map(feed => ({ feed, receivedAt: at, bytes: new TextEncoder().encode(JSON.stringify({ v: 1, at, responses: [] })) }))];
  };
  const never = () => new Promise<never>(() => {});
  const originals = (h: Awaited<ReturnType<typeof harness>>) => [...h.objects.keys()].filter(key => key.endsWith('.gz'));

  it('S1 finishes hanging captures within the R2 budget and saves every held answer on recovery', { timeout: 20_000 }, async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
    const h = await harness({ overflow: true });
    const put = vi.spyOn(h.bucket, 'put').mockImplementation(never);
    const get = vi.spyOn(h.bucket, 'get').mockImplementation(never);
    const durations = [], answers = [];
    for (let n = 0; n < 6; n++) {
      const at = Date.now(), batch = poll(at);
      answers.push(...batch);
      await drive(h.raw.capture(batch, at, []));
      const elapsed = Date.now() - at;
      durations.push(elapsed);
      if (elapsed < 30_000) await vi.advanceTimersByTimeAsync(30_000 - elapsed);
    }
    const hangingPuts = put.mock.calls.length;
    put.mockRestore(); get.mockRestore();
    const held = h.raw.status();
    for (let n = 0; n < 30 && h.raw.status().pending; n++) {
      await h.raw.capture([], Date.now(), []);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    console.info('S1 capture ms:', durations.join(', '), 'hanging puts:', hangingPuts, 'held:', held.heldNow, 'saved:', originals(h).length);
    expect(Math.max(...durations)).toBeLessThanOrEqual(15_000);
    expect(hangingPuts).toBeLessThanOrEqual(4);
    expect(held).toMatchObject({ heldNow: answers.length, missing: 0 });
    expect(h.raw.status()).toMatchObject({ pending: 0, heldNow: 0, missing: 0 });
    const keys = originals(h);
    expect(keys).toHaveLength(answers.length);
    for (const answer of answers) {
      const key = keys.find(key => key.includes('/' + answer.feed + '/' + answer.receivedAt + '-'))!;
      expect(gunzipSync(h.objects.get(key)!)).toEqual(Buffer.from(answer.bytes));
      expect(h.objects.has(key + '.manifest.json')).toBe(true);
    }
  });

  it('S2 shrinks the backlog on each recovery capture at the 30 second poll pace', { timeout: 20_000 }, async () => {
    // Poll timestamps advance below. CPU scheduling in Vitest is not simulated R2 latency.
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const h = await harness({ overflow: true });
    let at = NOW;
    const down = vi.spyOn(h.bucket, 'get').mockRejectedValue(new Error('synthetic outage'));
    h.fail('.gz');
    for (let n = 0; n < 60; n++, at += 30_000) await h.raw.capture(poll(at), at, []);
    const backlog = () => h.raw.status().pending + h.raw.status().overflowNow;
    const readings = [backlog()];
    down.mockRestore(); h.fail('');
    let firstRecovery = -1;
    for (let n = 1; n <= 60; n++, at += 30_000) {
      await h.raw.capture(poll(at), at, []);
      readings.push(backlog());
      if (firstRecovery === -1 && h.raw.status().heldSaved > 0) firstRecovery = n;
      if (!backlog()) break;
    }
    console.info('S2 backlog by poll:', readings.join(', '), 'first recovery poll:', firstRecovery);
    expect(readings[0]).toBe(600);
    expect(firstRecovery).toBeGreaterThan(0);
    expect(firstRecovery).toBeLessThanOrEqual(RECOVER_WAIT_MAX_MS / 30_000 + 1);
    for (let n = firstRecovery; n < readings.length; n++) expect(readings[n]).toBeLessThan(readings[n - 1]!);
    expect(readings.at(-1)).toBe(0);
    expect(readings.length - 1).toBeLessThanOrEqual(40); // At most 20 minutes, including remaining backoff.
    expect(h.raw.status()).toMatchObject({ missing: 0, heldNow: 0 });
    expect(originals(h)).toHaveLength(10 * (60 + readings.length - 1));
  });

  it('waits for a slow original PUT before recovery can remove its receipt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
    const h = await harness();
    vi.spyOn(RawHeldStore.prototype, 'save').mockReturnValue('limit');
    h.onCheckpoint(() => vi.setSystemTime(NOW + 10_000));
    const put = h.bucket.put.bind(h.bucket);
    vi.spyOn(h.bucket, 'put').mockImplementationOnce(async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 10_000));
      return put(...args);
    });
    await drive(h.raw.capture([input()], NOW, []));
    const finishedAt = Date.now(), { key } = h.state.pending[0]!;
    h.onCheckpoint();
    h.finish(); h.restart(); // The memory hold is gone. Only the receipt and any R2 object remain.
    await drive(h.raw.capture([], Date.now(), []));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.raw.status()).toMatchObject({ pending: 0, failures: 0, missing: 0 });
    expect(h.objects.has(key + '.manifest.json')).toBe(true);
    expect(gunzipSync(h.objects.get(key)!)).toEqual(Buffer.from(original()));
    expect(finishedAt).toBe(NOW + 20_000);
  });

  it.each(['manifest', 'ledger'] as const)('finishes the %s after an 8 s PUT and an 8 s GET in one capture', async kind => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
    const h = await harness();
    let key: string;
    if (kind === 'manifest') {
      h.fail('.manifest.json');
      await h.raw.capture([input()], NOW, []);
      h.fail('');
      key = h.state.pending[0]!.key + '.manifest.json';
    } else {
      const priorHour = NOW - 3_600_000, stamp = new Date(priorHour).toISOString();
      h.raw.recordFailure('getVehiclePositions', 'timed-out', priorHour);
      key = 'raw/v1/' + stamp.slice(0, 10) + '/ledgers/' + stamp.slice(11, 13) + '.json';
    }
    const failures = h.raw.status().failures, put = h.bucket.put.bind(h.bucket), get = h.bucket.get.bind(h.bucket);
    const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    vi.spyOn(h.bucket, 'put').mockImplementation(async (...args) => {
      if (args[0] === key) await delay(8_000);
      return put(...args);
    });
    vi.spyOn(h.bucket, 'get').mockImplementation(async lookup => {
      if (lookup === key) await delay(8_000);
      return get(lookup);
    });
    h.calls.length = 0;
    await drive(h.raw.capture([], NOW, []));
    expect(h.raw.status()).toMatchObject({ pending: 0, failures, missing: 0 });
    if (kind === 'ledger') expect(h.state.ledgers).toEqual({});
    else expect(h.raw.status().hoursUTC[0]?.feeds.getVehiclePositions?.count).toBe(1);
    expect(h.calls.filter(call => call.slice(4) === key)).toEqual(['put:' + key, 'get:' + key]);
    expect(Date.now()).toBe(NOW + 16_000);
  });

  it('counts a corrupt body returned after 15 s as a recovery failure and backs off', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
    const h = await harness();
    h.fail('.manifest.json'); await h.raw.capture([input()], NOW, []);
    h.fail('');
    const { key } = h.state.pending[0]!, failures = h.raw.status().failures;
    const get = h.bucket.get.bind(h.bucket);
    const slow = vi.spyOn(h.bucket, 'get').mockImplementation(async lookup => {
      const object = await get(lookup);
      if (lookup !== key || !object) return object;
      await new Promise(resolve => setTimeout(resolve, 3_000));
      return { size: object.size, arrayBuffer: async () => {
        await new Promise(resolve => setTimeout(resolve, 5_000));
        return new ArrayBuffer(object.size);
      } };
    });
    h.onCheckpoint(() => { h.onCheckpoint(); vi.setSystemTime(NOW + 8_000); });
    await drive(h.raw.capture([], NOW, []));
    expect(h.raw.status()).toMatchObject({ pending: 1, failures: failures + 1, missing: 0,
      errors: { 'recover:raw-checksum': { n: 1 } } });
    expect(Date.now()).toBe(NOW + 16_000);
    expect(h.objects.has(key + '.manifest.json')).toBe(false);
    slow.mockRestore();
    h.calls.length = 0;
    vi.setSystemTime(NOW + 30_000);
    await h.raw.capture([], Date.now(), []);
    expect(h.calls).toEqual([]);
    vi.setSystemTime(NOW + 46_000);
    await h.raw.capture([], Date.now(), []);
    expect(h.objects.has(key + '.manifest.json')).toBe(true);
    expect(h.raw.status()).toMatchObject({ pending: 0, failures: failures + 1, missing: 0 });
  });

  it.each(['pending', 'stuck', 'retry', 'ledger', 'original'] as const)('refunds only unissued operation credits when %s runs out of starts', async kind => {
    let clock = NOW;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const h = await harness();
    const get = h.bucket.get.bind(h.bucket), put = h.bucket.put.bind(h.bucket);
    let firstCall: string;
    if (kind === 'pending' || kind === 'stuck') {
      h.fail('.manifest.json'); await h.raw.capture([input()], NOW, []); h.fail('');
      firstCall = 'get:' + h.state.pending[0]!.key;
      if (kind === 'stuck') h.state.stuck = h.state.pending.splice(0);
      vi.spyOn(h.bucket, 'get').mockImplementationOnce(key => { clock += 14_500; return get(key); });
    } else if (kind === 'ledger') {
      const priorHour = NOW - 3_600_000, stamp = new Date(priorHour).toISOString();
      h.raw.recordFailure('getVehiclePositions', 'timed-out', priorHour);
      firstCall = 'put:raw/v1/' + stamp.slice(0, 10) + '/ledgers/' + stamp.slice(11, 13) + '.json';
      vi.spyOn(h.bucket, 'put').mockImplementationOnce((...args) => { clock += 14_500; return put(...args); });
    } else {
      firstCall = 'put:raw/v1/' + new Date(NOW).toISOString().slice(0, 10) + '/getVehiclePositions/' + NOW + '-' + sha(original()) + '.pb.gz';
      if (kind === 'retry') {
        h.failOnce('.pb.gz');
        h.onCheckpoint(() => { if (h.calls.length) clock = NOW + 14_500; });
      } else vi.spyOn(h.bucket, 'put').mockImplementationOnce((...args) => { clock += 14_500; return put(...args); });
    }
    h.calls.length = 0;
    const before = { ...h.state.credit }, failures = h.raw.status().failures;
    const reserve = vi.spyOn(h.archive, 'reserveRaw');
    await h.raw.capture(kind === 'retry' || kind === 'original' ? [input()] : [], NOW, []);
    const bought = reserve.mock.calls.reduce((sum, [, a, b]) => ({ a: sum.a + a, b: sum.b + b }), { a: 0, b: 0 });
    expect(h.calls).toEqual([firstCall]);
    expect([before.a + bought.a - h.state.credit.a, before.b + bought.b - h.state.credit.b])
      .toEqual(firstCall.startsWith('get:') ? [0, 1] : [1, 0]);
    expect(h.raw.status()).toMatchObject({ failures, missing: 0 });
    expect(Object.keys(h.raw.status().errors)).not.toContainEqual(expect.stringMatching(/notstarted|deferred/));
    if (kind === 'ledger') {
      const key = firstCall.slice(4), written = h.objects.get(key);
      expect(written).toBeDefined();
      expect(Object.keys(h.state.ledgers)).toHaveLength(1);
      await h.raw.capture([], clock, []);
      expect(h.calls).toEqual([firstCall, firstCall, 'get:' + key]);
      expect(h.objects.get(key)).toBe(written);
      expect(h.state.ledgers).toEqual({});
    }
  });

  it('N2 near a budget stop, recovery saves the largest batch that fits instead of nothing (Neon, #483)', { timeout: 20_000 }, async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const h = await harness({ overflow: true });
    let at = NOW;
    const down = vi.spyOn(h.bucket, 'get').mockRejectedValue(new Error('synthetic outage'));
    h.fail('.gz');
    for (let n = 0; n < 5; n++, at += 30_000) await h.raw.capture(poll(at), at, []);
    down.mockRestore(); h.fail('');
    expect(h.raw.status().pending).toBeGreaterThanOrEqual(32);
    // Start a fresh UTC day so no leftover operation credit covers the batch. The archive then grants at most
    // 64 B operations at a time: a full held batch (32 receipts, 3 each) is refused, half of it fits.
    at += 86_400_000;
    const reserve = h.archive.reserveRaw.bind(h.archive);
    vi.spyOn(h.archive, 'reserveRaw').mockImplementation((bytes, a, b, writes, now) =>
      b > 64 ? 'free-operation-budget' : reserve(bytes, a, b, writes, now));
    let saved = -1;
    for (let n = 1; n <= 30 && saved === -1; n++, at += 30_000) {
      await h.raw.capture([], at, []);
      if (h.raw.status().heldSaved > 0) saved = n;
    }
    expect(saved).toBeGreaterThan(0);
    expect(h.raw.status().missing).toBe(0);
  });

  it('F5 leaves a daily answer unaccepted if the relay restarts before the original is saved or held', async () => {
    const h = await harness();
    let started!: () => void;
    const uploading = new Promise<void>(resolve => { started = resolve; });
    const put = vi.spyOn(h.bucket, 'put').mockImplementationOnce(() => { started(); return never(); });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
    const accepted = vi.fn();
    const daily: RawResponse = { feed: 'raildata-getStationList', bytes: new TextEncoder().encode('[1]'), receivedAt: NOW, onAccepted: accepted };
    void h.raw.capture([daily], NOW, []);
    await uploading;
    h.restart();
    expect(h.raw.status()).toMatchObject({ pending: 1, heldNow: 0, missing: 0 });
    expect(accepted).not.toHaveBeenCalled();
    expect(originals(h)).toHaveLength(0);
    put.mockRestore();
    await h.raw.capture([daily], NOW + 30_000, []);
    expect(accepted).not.toHaveBeenCalled();
    await h.raw.capture([{ ...daily, receivedAt: NOW + 60_000 }], NOW + 60_000, []);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(h.raw.status()).toMatchObject({ pending: 0, missing: 1 });
    expect(originals(h)).toHaveLength(1);
  });

  it.each(['upload failure', 'expired deadline', 'duplicate'] as const)('leaves a daily answer unaccepted with only a memory hold after %s', async path => {
    let clock = NOW;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const h = await harness();
    vi.spyOn(RawHeldStore.prototype, 'save').mockReturnValue('limit');
    h.fail('.json.gz');
    if (path === 'expired deadline') h.onCheckpoint(() => { clock = NOW + 14_500; });
    const accepted = vi.fn();
    const daily: RawResponse = { feed: 'raildata-getStationList', bytes: new TextEncoder().encode('[1]'), receivedAt: NOW };
    await h.raw.capture([{ ...daily, ...(path === 'duplicate' ? {} : { onAccepted: accepted }) }], NOW, []);
    if (path === 'duplicate') await h.raw.capture([{ ...daily, onAccepted: accepted }], NOW, []);
    expect(h.raw.status()).toMatchObject({ pending: 1, heldNow: 1, missing: 0 });
    expect(originals(h)).toHaveLength(0);
    expect(accepted).not.toHaveBeenCalled();
    if (path === 'expired deadline') expect(h.calls).toEqual([]);
    h.onCheckpoint();
    h.fail('');
    clock = NOW + 30_000;
    await h.raw.capture([], clock, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, heldNow: 0, heldSaved: 1, missing: 0 });
    expect(gunzipSync(h.objects.get(originals(h)[0]!)!)).toEqual(Buffer.from(daily.bytes));
  });
});

describe('private as-received raw archives', () => {
  it('preserves the original bytes, both hashes and header time, with no normalization or filtering', async () => {
    const h = await harness(), bytes = original(); await h.raw.capture([input(NOW, bytes)], NOW, []);
    const key = [...h.objects.keys()].find(k => k.endsWith('.pb.gz'))!;
    const compressed = h.objects.get(key)!, manifest = JSON.parse(new TextDecoder().decode(h.objects.get(key + '.manifest.json')));
    expect(new Uint8Array(gunzipSync(compressed))).toEqual(bytes);
    expect(manifest).toMatchObject({ feed: 'getVehiclePositions', receivedAt: NOW, rawBytes: bytes.length,
      gzipBytes: compressed.length, sha256: sha(bytes), gzipSHA256: sha(compressed), upstreamHeaderTimestamp: NOW / 1000 - 10 });
    expect(key).toBe(`raw/v1/${new Date(NOW).toISOString().slice(0, 10)}/getVehiclePositions/${NOW}-${sha(bytes)}.pb.gz`);
  });
  it('uploads at most four originals at once, each before its manifest (Neon DEEP Nov 26, B1-1)', async () => {
    const h = await harness(), put = h.bucket.put.bind(h.bucket);
    let active = 0, most = 0;
    h.bucket.put = async (key, bytes, options) => {
      active++; most = Math.max(most, active);
      try { await new Promise(r => setTimeout(r, 2)); return await put(key, bytes, options); } finally { active--; }
    };
    await h.raw.capture(Array.from({ length: 10 }, (_, i) => input(NOW + i)), NOW + 10, []);
    expect(most).toBe(4);
    expect(h.raw.status()).toMatchObject({ pending: 0, failures: 0 });
    for (const key of [...h.objects.keys()].filter(k => k.endsWith('.pb.gz')))
      expect(h.calls.indexOf('put:' + key)).toBeLessThan(h.calls.indexOf('put:' + key + '.manifest.json'));
    expect([...h.objects.keys()].filter(k => k.endsWith('.pb.gz'))).toHaveLength(10);
  });
  it('books one Class A and two Class B for each recovered original (Neon DEEP Nov 26, B1-8)', async () => {
    const h = await harness();
    h.fail('.manifest.json'); await h.raw.capture([input()], NOW, []);
    expect(h.raw.status().pending).toBe(1);
    h.fail('');
    const before = { ...h.state.credit };
    await h.raw.capture([], NOW, []);
    expect(h.raw.status().pending).toBe(0);
    expect([before.a - h.state.credit.a, before.b - h.state.credit.b]).toEqual([1, 2]);
  });
  it('moves an original still failing recovery after a day out of pending, keeping it on record (Neon DEEP Nov 26)', async () => {
    const h = await harness();
    h.fail('.manifest.json'); await h.raw.capture([input()], NOW, []);
    await h.raw.capture([], NOW + 3600_000, []);
    expect(h.raw.status()).toMatchObject({ pending: 1, stuck: 0 });
    const failed = h.raw.status().failures, gets = () => h.calls.filter(c => c.startsWith('get:')).length, before = gets();
    await h.raw.capture([], NOW + 86_400_001, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, stuck: 1 });
    // The failure that moves it counts as its first try: it is not tried again in the same poll (Neon Nov26 h).
    expect(h.raw.status().failures).toBe(failed + 1);
    expect(gets() - before).toBe(1);
    // The whole manifest is kept: it is the only copy until it is in R2 (CodeRabbit, #321).
    expect(h.state.stuck).toEqual([{ key: expect.stringMatching(/\.pb\.gz$/), manifest: expect.objectContaining({ receivedAt: NOW, sha256: expect.any(String), gzipSHA256: expect.any(String) }) }]);
    expect([...h.objects.keys()].some(k => k.endsWith('.pb.gz'))).toBe(true);
    // Retried once an hour; when R2 takes it, the manifest lands and the item leaves the list.
    h.fail('');
    await h.raw.capture([], NOW + 86_400_001 + 60_000, []);
    expect(h.raw.status()).toMatchObject({ stuck: 1, stuckRecovered: 0 });
    await h.raw.capture([], NOW + 86_400_001 + 3600_000, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, stuck: 0, stuckRecovered: 1 });
    expect([...h.objects.keys()].some(k => k.endsWith('.pb.gz.manifest.json'))).toBe(true);
  });
  it('a stuck retry skipped by the capture deadline does not use up its hourly slot (Greptile, #483)', async () => {
    let clock = NOW;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const h = await harness();
    h.fail('.manifest.json'); await h.raw.capture([input()], NOW, []);
    await h.raw.capture([], NOW + 3600_000, []);
    await h.raw.capture([], NOW + 86_400_001, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, stuck: 1 });
    h.fail('');
    // The retry's own checkpoint takes the rest of the capture time, so no storage call starts.
    const raw = h.raw as unknown as { checkpoint: () => Promise<void> };
    const checkpoint = raw.checkpoint.bind(h.raw);
    let stall = true;
    vi.spyOn(raw, 'checkpoint').mockImplementation(async () => { if (stall) { stall = false; clock += 15_000; } await checkpoint(); });
    const at = NOW + 86_400_001 + 3600_000, failed = h.raw.status().failures;
    clock = at;
    await h.raw.capture([], at, []);
    expect(h.raw.status()).toMatchObject({ stuck: 1, stuckRecovered: 0 });
    expect(h.raw.status().failures).toBe(failed);
    // The next poll tries again instead of waiting another hour.
    clock = at + 60_000;
    await h.raw.capture([], at + 60_000, []);
    expect(h.raw.status()).toMatchObject({ stuck: 0, stuckRecovered: 1 });
  });
  it('gives pending recovery priority after a stuck retry uses the capture window', async () => {
    let clock = NOW;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const h = await harness();
    h.fail('.manifest.json'); await h.raw.capture([input(NOW), input(NOW + 1)], NOW, []);
    h.fail('');
    const stuck = h.state.pending.shift()!, pending = h.state.pending[0]!.key;
    h.state.stuck = [stuck];
    const slot = h.state.stuckTriedAt = NOW - 3_600_000;
    const failures = h.raw.status().failures;
    const get = h.bucket.get.bind(h.bucket);
    const lookups: string[] = [];
    vi.spyOn(h.bucket, 'get').mockImplementation(async key => {
      lookups.push(key);
      if (key === stuck.key) clock += 14_500;
      return get(key);
    });
    clock = NOW + 30_000;
    await h.raw.capture([], clock, []);
    expect(lookups).toEqual([stuck.key]);
    expect(h.state.stuckTriedAt).toBe(slot);
    lookups.length = 0;
    h.restart();
    clock = NOW + 60_000;
    await h.raw.capture([], clock, []);
    expect(h.objects.has(pending + '.manifest.json')).toBe(true);
    expect(lookups).toEqual([pending, pending + '.manifest.json', stuck.key + '.manifest.json']);
    expect(h.raw.status()).toMatchObject({ pending: 0, stuck: 0, stuckRecovered: 1, failures });
  });
  it('a receipt with an unstarted manifest yields to the others on the next poll (Greptile, #483)', async () => {
    let clock = NOW;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const h = await harness();
    h.fail('.manifest.json'); await h.raw.capture([input(NOW), input(NOW + 1)], NOW, []);
    expect(h.raw.status().pending).toBe(2);
    h.fail('');
    const slow = h.state.pending[0]!.key, other = h.state.pending[1]!.key, failed = h.raw.status().failures;
    // The first receipt's lookup uses up the capture window, leaving its manifest for the next poll.
    const get = h.bucket.get.bind(h.bucket);
    vi.spyOn(h.bucket, 'get').mockImplementation(async key => { if (key === slow) clock += 14_500; return get(key); });
    clock = NOW + 60_000; await h.raw.capture([], clock, []);
    expect(h.state.pending.map(p => p.key)).toEqual([other, slow]);
    h.calls.length = 0;
    clock = NOW + 120_000; await h.raw.capture([], clock, []);
    expect(h.calls.filter(call => call.startsWith('put:'))).toEqual(['put:' + other + '.manifest.json', 'put:' + slow + '.manifest.json']);
    expect(h.raw.status()).toMatchObject({ pending: 0, failures: failed, missing: 0 });
  });
  it('never drops a stuck manifest: with the list full, the next one stays pending (CodeRabbit, #321)', async () => {
    const h = await harness();
    h.fail('.manifest.json'); await h.raw.capture([input()], NOW, []);
    const filler = structuredClone(h.state.pending[0]!);
    h.state.stuck = Array.from({ length: 64 }, (_, i) => ({ ...filler, key: filler.key + '-filler-' + i }));
    h.state.stuckTriedAt = NOW + 86_400_001;
    await h.raw.capture([], NOW + 86_400_001, []);
    expect(h.raw.status()).toMatchObject({ pending: 1, stuck: 64 });
  });
  it('shows how many records each stream last saved, so an empty source reads 0 instead of passing on saves', async () => {
    const h = await harness(), empty = new Uint8Array(binaryFeed([]));
    const bundle = new TextEncoder().encode(JSON.stringify({ v: 1, responses: [
      { method: 'getVehicleLocations', mode: 'BUS', status: 'ok', text: '[]' },
      { method: 'getVehicleLocations', mode: 'RL', status: 'ok', text: '[{"a":1},{"a":2}]' },
      { method: 'getBusDV', mode: 'BUS', status: 'timed-out' }] })) as Uint8Array<ArrayBuffer>;
    await h.raw.capture([input(NOW, original()), { feed: 'getTripUpdates', receivedAt: NOW, bytes: empty }, { feed: 'busdv-poll', receivedAt: NOW, bytes: bundle }], NOW, []);
    expect(h.raw.status().records).toEqual({
      getVehiclePositions: { at: NOW, records: 1 }, getTripUpdates: { at: NOW, records: 0 },
      'busdv-poll/getVehicleLocations:BUS': { at: NOW, records: 0, answers: 1, failed: 0 },
      'busdv-poll/getVehicleLocations:RL': { at: NOW, records: 2, answers: 1, failed: 0 },
      'busdv-poll/getBusDV:BUS': { at: NOW, records: null, answers: 1, failed: 1, failedWith: 'timed-out' } });
    // Counts survive a restart with the rest of the checkpoint.
    h.restart(); expect(h.raw.status().records['getTripUpdates']).toEqual({ at: NOW, records: 0 });
  });
  it('drops an old whole-bundle count once a readable bundle gives per-answer counts (Neon Nov27 a)', async () => {
    const h = await harness(), enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)) as Uint8Array<ArrayBuffer>;
    await h.raw.capture([{ feed: 'busdv-poll', receivedAt: NOW, bytes: enc({ v: 1 }) }], NOW, []);
    expect(h.raw.status().records).toEqual({ 'busdv-poll': { at: NOW, records: null } });
    await h.raw.capture([{ feed: 'busdv-poll', receivedAt: NOW + 1, bytes: enc({ v: 1, responses: [
      { method: 'getVehicleLocations', mode: 'BUS', status: 'ok', text: '[{"a":1}]' }] }) }], NOW + 1, []);
    expect(h.raw.status().records).toEqual({ 'busdv-poll/getVehicleLocations:BUS': { at: NOW + 1, records: 1, answers: 1, failed: 0 } });
    // A later unreadable bundle is shown again, next to the last per-answer counts and their own times.
    await h.raw.capture([{ feed: 'busdv-poll', receivedAt: NOW + 2, bytes: enc({ v: 2 }) }], NOW + 2, []);
    expect(h.raw.status().records['busdv-poll']).toEqual({ at: NOW + 2, records: null });
    expect(h.raw.status().records['busdv-poll/getVehicleLocations:BUS']).toEqual({ at: NOW + 1, records: 1, answers: 1, failed: 0 });
    // A readable empty bundle clears them, so its 0 never sits beside an old number (Neon Nov27 b).
    await h.raw.capture([{ feed: 'busdv-poll', receivedAt: NOW + 3, bytes: enc({ v: 1, responses: [] }) }], NOW + 3, []);
    expect(h.raw.status().records).toEqual({ 'busdv-poll': { at: NOW + 3, records: 0 } });
  });
  it('accepts saved daily originals even if their manifests are still pending', async () => {
    const h = await harness(), taken: string[] = [];
    const answer = (receivedAt: number, text: string, tag: string) => ({ feed: 'raildata-getStationList' as const, receivedAt,
      bytes: new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>, onAccepted: () => { taken.push(tag); } });
    await h.raw.capture([answer(NOW, '[1]', 'saved')], NOW, []);
    await h.raw.capture([answer(NOW, '[1]', 'seen before')], NOW, []);
    await h.raw.capture([answer(NOW + 1, '["synthetic-secret"]', 'secret')], NOW + 1, ['synthetic-secret']);
    h.fail('.manifest.json'); // Each original waits for its manifest.
    await h.raw.capture([answer(NOW + 2, '[2]', 'waiting')], NOW + 2, []);
    for (let n = 3; n <= PENDING_PER_FEED + 1; n++) await h.raw.capture([answer(NOW + n, `[${n}]`, `waiting ${n}`)], NOW + n, []);
    // Once the feed queue is full, its next answer is dropped without being marked taken.
    const fullAt = NOW + PENDING_PER_FEED + 2;
    await h.raw.capture([answer(fullAt, '[]', 'full')], fullAt, []);
    expect(taken).toEqual(['saved', 'seen before', 'waiting', ...Array.from({ length: PENDING_PER_FEED - 1 }, (_, i) => `waiting ${i + 3}`)]);
  });
  it('preserves successful response bodies even when the protobuf cannot normalize, with an unknown header time', async () => {
    const h = await harness(), bytes = new Uint8Array([255, 0, 64, 201, 17]);
    await h.raw.capture([input(NOW, bytes)], NOW, []);
    const key = [...h.objects.keys()].find(k => k.endsWith('.pb.gz'))!;
    expect(new Uint8Array(gunzipSync(h.objects.get(key)!))).toEqual(bytes);
    expect(JSON.parse(new TextDecoder().decode(h.objects.get(key + '.manifest.json'))).upstreamHeaderTimestamp).toBeNull();
  });
  it('saves RailData JSON bundles whole under a .json.gz key with no protobuf header time', async () => {
    const h = await harness(), bytes = new TextEncoder().encode('{"v":1,"responses":[]}') as Uint8Array<ArrayBuffer>;
    await h.raw.capture([{ feed: 'raildata-poll', bytes, receivedAt: NOW }], NOW, []);
    const key = [...h.objects.keys()].find(k => k.endsWith('.json.gz'))!;
    expect(key).toBe(`raw/v1/${new Date(NOW).toISOString().slice(0, 10)}/raildata-poll/${NOW}-${sha(bytes)}.json.gz`);
    expect(new Uint8Array(gunzipSync(h.objects.get(key)!))).toEqual(bytes);
    expect(JSON.parse(new TextDecoder().decode(h.objects.get(key + '.manifest.json')))).toMatchObject({ feed: 'raildata-poll', upstreamHeaderTimestamp: null });
  });
  it('saves every identical response separately, including after eviction, but replaying the same receipt is idempotent', async () => {
    const h = await harness(); await h.raw.capture([input()], NOW, []); h.finish(); h.restart();
    await h.raw.capture([input(NOW + 30_000)], NOW + 30_000, []); h.finish();
    await h.raw.capture([input(NOW + 30_000)], NOW + 30_000, []);
    expect(h.objects.size).toBe(4);
    expect(h.raw.status().hoursUTC[0]!.feeds.getVehiclePositions).toMatchObject({ count: 2, identical: 1 });
  });
  it('counts a new original missing when recovery of an older one stops on the budget (review, Dec 23, 2026)', async () => {
    const h = await harness(); h.fail('.pb.gz'); await h.raw.capture([input()], NOW, []);
    expect(h.state.pending).toHaveLength(1);
    const missing = h.raw.status().missing;
    h.state.credit.bytes = 0; h.state.credit.a = 0; h.state.credit.b = 0; h.state.credit.writes = 0;
    const reservation = vi.spyOn(h.archive, 'reserveRaw').mockReturnValue('sql-write-budget');
    h.fail(''); await h.raw.capture([input(NOW + 30_000, new Uint8Array([255, 0, 64, 201, 17]))], NOW + 30_000, []);
    reservation.mockRestore();
    expect(h.state.pending).toHaveLength(1);
    expect(h.raw.status().missing).toBe(missing + 1);
  });
  it.each(['same-receipt', 'committed-predecessor'])('does not remember a credit-denied response: %s', async retry => {
    const h = await harness(), changed = new Uint8Array([255, 0, 64, 201, 17]);
    await h.raw.capture([input()], NOW, []);
    h.state.credit.writes = 0;
    const reservation = vi.spyOn(h.archive, 'reserveRaw').mockReturnValue('sql-write-budget');
    await h.raw.capture([input(NOW + 30_000, changed)], NOW + 30_000, []);
    expect(h.objects.size).toBe(2); expect(h.state.pending).toHaveLength(0);
    h.finish(); h.restart(); reservation.mockRestore();
    const at = retry === 'same-receipt' ? NOW + 30_000 : NOW + 60_000;
    const bytes = retry === 'same-receipt' ? changed : original();
    await h.raw.capture([input(at, bytes)], at, []);
    const key = [...h.objects.keys()].find(key => key.includes(`/${at}-`) && key.endsWith('.pb.gz.manifest.json'))!.slice(0, -'.manifest.json'.length);
    expect(key).toBeDefined();
    const manifest = JSON.parse(new TextDecoder().decode(h.objects.get(key + '.manifest.json')));
    expect(new Uint8Array(gunzipSync(h.objects.get(key)!))).toEqual(bytes);
    expect(manifest.identical).toBe(retry === 'same-receipt' ? 0 : 1);
    await h.raw.capture([input(at, bytes)], at, []);
    expect(h.objects.size).toBe(4);
    expect(h.raw.status().hoursUTC[0]!.feeds.getVehiclePositions!.count).toBe(2);
  });
  it('retries an uncommitted receipt after a recovery checkpoint fails and the relay saves its final state', async () => {
    const h = await harness(), changed = new Uint8Array([255, 0, 64, 201, 17]);
    h.ambiguous(); await h.raw.capture([input()], NOW, []);
    h.failNextCheckpoint();
    await expect(h.raw.capture([input(NOW + 30_000, changed)], NOW + 30_000, [])).rejects.toThrow('synthetic checkpoint failure');
    h.finish(); h.restart();
    await h.raw.capture([input(NOW + 30_000, changed)], NOW + 30_000, []);
    expect(h.objects.size).toBe(4); expect(h.state.pending).toHaveLength(0);
    expect(h.raw.status().hoursUTC[0]!.feeds.getVehiclePositions).toMatchObject({ count: 2, identical: 0 });
  });
  it('compares staged responses in one batch and skips duplicate receipts', async () => {
    const h = await harness();
    await h.raw.capture([input(), input(), input(NOW + 30_000)], NOW + 30_000, []);
    expect(h.objects.size).toBe(4);
    expect(h.raw.status().hoursUTC[0]!.feeds.getVehiclePositions).toMatchObject({ count: 2, identical: 1 });
  });
  it('batches all feeds into one checkpoint per poll and one immutable hourly ledger, including both repeated DST hours', async () => {
    const h = await harness();
    const first = Date.parse('2026-11-01T05:59:30Z'), second = first + 30_000;
    const feeds = (at: number): RawResponse[] => [input(at), { ...input(at), feed: 'getTripUpdates' }];
    await h.raw.capture(feeds(first), first, []); h.finish();
    expect(h.checkpoints).toBe(1); expect(h.objects.size).toBe(4);
    await h.raw.capture(feeds(second), second, []); h.finish();
    expect(h.checkpoints).toBe(2);
    const key = 'raw/v1/2026-11-01/ledgers/05.json';
    const ledger = JSON.parse(new TextDecoder().decode(h.objects.get(key)));
    expect(ledger.hour).toBe('2026-11-01T05'); expect(ledger.feeds.getVehiclePositions.count).toBe(1);
    expect(h.raw.status().hoursUTC.map(({ hour }) => hour)).toEqual(['2026-11-01T05', '2026-11-01T06']);
  });
  it('uses block reservations rather than SQL writes per file and keeps capacity for the normal corridor day', async () => {
    const h = await harness();
    await h.raw.capture([input(), { ...input(), feed: 'getTripUpdates' }], NOW, []); h.finish();
    const reserved = h.journal.status(NOW).reservedWrites;
    await h.raw.capture([input(NOW + 30_000), { ...input(NOW + 30_000), feed: 'getTripUpdates' }], NOW + 30_000, []);
    expect(h.journal.status(NOW).reservedWrites).toBe(reserved);
    expect(h.checkpoints).toBe(2);
    h.db.prepare('UPDATE dale_history_budget SET reserved=?').run(984_900);
    expect(h.archive.reserveRaw(0, 64, 64, 128, NOW)).toBe('sql-write-budget');
    expect(h.journal.beginAttempt(NOW)).toBe(NOW);
  });
  it('retries an hourly ledger after a crash with exactly the same body and count', async () => {
    const h = await harness(); await h.raw.capture([input()], NOW, []); h.finish();
    await h.raw.capture([], NOW + 3600_000, []);
    const key = [...h.objects.keys()].find(k => k.includes('/ledgers/'))!, bytes = h.objects.get(key)!.slice();
    h.restart(); await h.raw.capture([], NOW + 3600_000, []); h.finish();
    expect(h.objects.get(key)).toEqual(bytes);
    expect(JSON.parse(new TextDecoder().decode(bytes)).feeds.getVehiclePositions.count).toBe(1);
    expect(h.state.ledgers).toEqual({});
    // The status page keeps the finished hour.
    expect(h.raw.status().hoursUTC).toEqual([JSON.parse(new TextDecoder().decode(bytes))]);
  });
  it('preserves a conflicting existing object and never acknowledges corrupted readback', async () => {
    const h = await harness(), key = `raw/v1/${new Date(NOW).toISOString().slice(0, 10)}/getVehiclePositions/${NOW}-${sha(original())}.pb.gz`;
    const corrupt = new Uint8Array([1, 2, 3]); h.objects.set(key, corrupt.slice());
    await h.raw.capture([input(), { ...input(), feed: 'getTripUpdates' }], NOW, []);
    expect(h.objects.get(key)).toEqual(corrupt);
    expect(h.raw.status().hoursUTC[0]!.feeds.getVehiclePositions).toBeUndefined();
    expect(h.raw.status().hoursUTC[0]!.feeds.getTripUpdates!.count).toBe(1);
    expect(h.state.pending).toHaveLength(1);
  });
  it('keeps independent receipt dates across UTC midnight without treating UTC folders as service dates', async () => {
    const h = await harness(), late = Date.parse('2026-11-05T23:59:59Z'), next = late + 2000;
    await h.raw.capture([input(late), { ...input(next), feed: 'getTripUpdates' }], next, []); h.finish();
    expect(h.raw.status().hoursUTC).toHaveLength(2);
    await h.raw.capture([input(next + 30_000)], next + 30_000, []);
    expect(h.objects.has('raw/v1/2026-11-05/ledgers/23.json')).toBe(true);
    expect([...h.objects.keys()].some(k => k.startsWith('raw/v1/2026-11-06/getTripUpdates/'))).toBe(true);
  });
  it('resumes an ambiguous data write after eviction and never double counts a receipt', async () => {
    const h = await harness(); h.ambiguous(); await h.raw.capture([input()], NOW, []);
    expect(h.state.pending).toHaveLength(1); h.restart();
    await h.raw.capture([input(NOW + 30_000)], NOW + 30_000, []); h.finish();
    expect(h.state.pending).toHaveLength(0); expect(h.objects.size).toBe(4);
    expect(h.raw.status().hoursUTC[0]!.feeds.getVehiclePositions).toMatchObject({ count: 2, identical: 1 });
  });
  it('reconciles data and manifest after a crash before the relay saves completion', async () => {
    const h = await harness(); await h.raw.capture([input()], NOW, []); h.restart();
    await h.raw.capture([], NOW + 30_000, []); h.finish();
    expect(h.objects.size).toBe(2); expect(h.raw.status().hoursUTC[0]!.feeds.getVehiclePositions!.count).toBe(1);
    h.restart(); await h.raw.capture([], NOW + 60_000, []);
    expect(h.raw.status().hoursUTC[0]!.feeds.getVehiclePositions!.count).toBe(1);
  });
  it('acknowledges an interrupted receipt even when the raw byte budget refuses new originals', async () => {
    const h = await harness(); h.ambiguous(); await h.raw.capture([input()], NOW, []);
    expect(h.state.pending).toHaveLength(1); h.restart();
    // The budget is nearly used up: a new original needs a fresh 8 MB block, which is refused.
    h.state.credit.bytes = 0;
    const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_archive_meta').get()!.body));
    meta.reservedBytes = 997_999_999_000; h.db.prepare('UPDATE dale_archive_meta SET body=?').run(JSON.stringify(meta));
    await h.raw.capture([input(NOW + 30_000, new Uint8Array([255, 0, 64, 201, 17]))], NOW + 30_000, []);
    expect(h.raw.status().reason).toBe('free-storage-budget');
    expect(h.state.pending).toHaveLength(0); expect(h.objects.size).toBe(2);
    expect(h.raw.status().hoursUTC[0]!.feeds.getVehiclePositions!.count).toBe(1);
    h.restart(); expect(h.state.pending).toHaveLength(0);
  });
  it('acknowledges an interrupted receipt after corridor history pushed the shared total past the raw byte stop (CodeRabbit, #278)', async () => {
    const h = await harness(); h.ambiguous(); await h.raw.capture([input()], NOW, []);
    expect(h.state.pending).toHaveLength(1); h.restart();
    // Corridor history keeps its own reserve, so the shared total can pass the raw limit. No cached
    // grant is left, so recovery must buy operations (no bytes) from the archive.
    Object.assign(h.state.credit, { bytes: 0, a: 0, b: 0, writes: 0 });
    const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_archive_meta').get()!.body));
    meta.reservedBytes = 998_500_000_000; h.db.prepare('UPDATE dale_archive_meta SET body=?').run(JSON.stringify(meta));
    await h.raw.capture([input(NOW + 30_000, new Uint8Array([255, 0, 64, 201, 17]))], NOW + 30_000, []);
    expect(h.state.pending).toHaveLength(0);
    expect([...h.objects.keys()].filter(k => k.endsWith('.manifest.json'))).toHaveLength(1);
    expect(h.raw.status().hoursUTC[0]!.feeds.getVehiclePositions!.count).toBe(1);
    // New originals still wait: no new bytes are bought past the stop.
    expect(h.raw.status().reason).toBe('free-storage-budget');
    expect([...h.objects.keys()].filter(k => k.endsWith('.pb.gz'))).toHaveLength(1);
    const after = JSON.parse(String(h.db.prepare('SELECT body FROM dale_archive_meta').get()!.body));
    expect(after.reservedBytes).toBe(998_500_000_000);
  });
  it('recovers with an exact zero-byte grant when the operation block will not fit', async () => {
    const h = await harness();
    h.fail('.manifest.json'); await h.raw.capture([input()], NOW, []);
    h.fail('');
    const key = h.state.pending[0]!.key, at = NOW + 30_000;
    Object.assign(h.state.credit, { bytes: 0, a: 0, b: 1, writes: 0 });
    const sql = h.storage.sql;
    const used = archiveUsage(sql, at);
    debitArchiveUsage(sql, at, A_LIMIT - CORRIDOR_RESERVE.a - 16 - used.a, B_LIMIT - CORRIDOR_RESERVE.b - 16 - used.b);
    const before = archiveUsage(sql, at);
    const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_archive_meta').get()!.body));
    meta.reservedBytes = 998_500_000_000;
    h.db.prepare('UPDATE dale_archive_meta SET body=?').run(JSON.stringify(meta));
    const sqlGuard = vi.spyOn(h.journal, 'reserveRawWrites').mockReturnValue(false);
    await h.raw.capture([], at, []);
    expect(h.state.pending).toHaveLength(1);
    expect(h.objects.has(key + '.manifest.json')).toBe(false);
    expect(archiveUsage(sql, at)).toEqual(before);
    sqlGuard.mockRestore();
    await h.raw.capture([], at, []);
    expect(h.state.pending).toHaveLength(0);
    expect(h.objects.has(key + '.manifest.json')).toBe(true);
    expect(archiveUsage(sql, at)).toEqual({ a: before.a + 1, b: before.b + 1 });
    expect(JSON.parse(String(h.db.prepare('SELECT body FROM dale_archive_meta').get()!.body)).reservedBytes).toBe(meta.reservedBytes);
  });
  it('closes a finished hourly ledger at the raw byte stop and counts the refused original missing (Neon, #278)', async () => {
    const h = await harness(); await h.raw.capture([input()], NOW, []); h.finish();
    const missing = h.raw.status().missing;
    // Only the 4096 bytes kept back for the open ledger remain, and no new 8 MB block can be bought.
    h.state.credit.bytes = 4096;
    const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_archive_meta').get()!.body));
    meta.reservedBytes = 997_999_999_000; h.db.prepare('UPDATE dale_archive_meta SET body=?').run(JSON.stringify(meta));
    await h.raw.capture([input(NOW + 3600_000)], NOW + 3600_000, []);
    expect(h.raw.status().reason).toBe('free-storage-budget');
    expect([...h.objects.keys()].filter(k => k.includes('/ledgers/'))).toHaveLength(1);
    expect(h.state.ledgers).toEqual({}); expect(h.state.pending).toHaveLength(0);
    expect([...h.objects.keys()].filter(k => k.endsWith('.pb.gz'))).toHaveLength(1);
    expect(h.raw.status().missing).toBe(missing + 1);
  });
  it('closes a ledger whose first close failed at the byte stop, buying only the bytes it needs (Neon Nov24 c, #278)', async () => {
    const h = await harness(); await h.raw.capture([input()], NOW, []); h.finish();
    // The ledger's 4096 bytes were spent on a failed put; 10,000 bytes remain, less than one 8 MB block.
    h.state.credit.bytes = 0;
    const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_archive_meta').get()!.body));
    meta.reservedBytes = 997_999_990_000; h.db.prepare('UPDATE dale_archive_meta SET body=?').run(JSON.stringify(meta));
    await h.raw.capture([], NOW + 3600_000, []);
    expect([...h.objects.keys()].filter(k => k.includes('/ledgers/'))).toHaveLength(1);
    const after = JSON.parse(String(h.db.prepare('SELECT body FROM dale_archive_meta').get()!.body));
    expect(after.reservedBytes).toBeLessThan(998_000_000_000);
  });
  it('takes a new original only when its hourly ledger can still be closed afterwards (Neon, #278)', async () => {
    const probe = await harness(), admittedMissing = probe.raw.status().missing;
    await probe.raw.capture([input()], NOW, []);
    expect(probe.raw.status().missing).toBe(admittedMissing);
    const gzipBytes = probe.objects.get([...probe.objects.keys()].find(k => k.endsWith('.pb.gz'))!)!.byteLength;
    const h = await harness(); expect(h.archive.reserveRaw(0, 64, 64, 128, NOW)).toBeUndefined();
    // Enough for the original and its manifest, but not the 4096 bytes its ledger will need.
    h.state.credit = { ...h.state.credit, bytes: gzipBytes + 4096 };
    const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_archive_meta').get()!.body));
    meta.reservedBytes = 997_999_999_000; h.db.prepare('UPDATE dale_archive_meta SET body=?').run(JSON.stringify(meta));
    const missing = h.raw.status().missing;
    await h.raw.capture([input()], NOW, []);
    expect(h.raw.status().reason).toBe('free-storage-budget'); expect(h.objects.size).toBe(0);
    expect(h.raw.status().hoursUTC).toHaveLength(0);
    expect(h.raw.status().missing).toBe(missing + 1);
    await h.raw.capture([], NOW + 30_000, []);
    expect(h.raw.status().missing).toBe(missing + 1);
  });
  it('does not close an hour whose original arrived just before the hour turned (Neon, #278)', async () => {
    const h = await harness(), hourStart = Date.parse('2026-11-05T13:00:00Z');
    await h.raw.capture([input(hourStart - 60_000)], hourStart - 60_000, []); h.finish();
    h.ambiguous(); // the original is stored but its write reports failure, so it stays pending
    await h.raw.capture([input(hourStart - 100, new Uint8Array([255, 0, 64, 201, 17]))], hourStart + 200, []);
    expect(h.state.pending).toHaveLength(1);
    expect([...h.objects.keys()].some(k => k.includes('/ledgers/'))).toBe(false);
    await h.raw.capture([], hourStart + 30_000, []);
    const ledgers = [...h.objects.keys()].filter(k => k.includes('/ledgers/'));
    expect(ledgers).toHaveLength(1);
    expect(JSON.parse(new TextDecoder().decode(h.objects.get(ledgers[0]!))).feeds.getVehiclePositions.count).toBe(2);
  });
  it.each(['bytes', 'classA', 'classB', 'sql'])('stops raw storage at the shared %s guard without bucket calls', async guard => {
    const h = await harness();
    if (guard === 'bytes') h.db.prepare('INSERT INTO dale_archive_meta(id,body) VALUES(1,?)').run(JSON.stringify({ v: 1, reservedBytes: 999_999_999_999, verifiedObjects: 0, failures: 0, reason: 'ready' }));
    else if (guard === 'sql') {
      h.db.prepare('UPDATE dale_history_budget SET reserved=?').run(1_000_000);
    } else h.db.prepare('INSERT INTO dale_archive_days(day,class_a,class_b) VALUES(?,?,?)').run(new Date(NOW).toISOString().slice(0, 10), guard === 'classA' ? 3_000_000 : 0, guard === 'classB' ? 9_000_000 : 0);
    await h.raw.capture([input()], NOW, []);
    expect(h.calls).toEqual([]); expect(h.raw.status().reason).toBe(guard === 'bytes' ? 'free-storage-budget' : guard === 'sql' ? 'sql-write-budget' : 'free-operation-budget');
    expect(h.journal.status(NOW).enabled).toBe(true);
  });
  it.each(['bytes', 'classA', 'classB'])('stops raw storage at the corridor reserve (%s)', async guard => {
    const h = await harness(), day = new Date(NOW).toISOString().slice(0, 10);
    if (guard === 'bytes') h.db.prepare('INSERT INTO dale_archive_meta(id,body) VALUES(1,?)').run(JSON.stringify({ v: 1, reservedBytes: 997_999_999_000, verifiedObjects: 0, failures: 0, reason: 'ready' }));
    else h.db.prepare('INSERT INTO dale_archive_days(day,class_a,class_b) VALUES(?,?,?)').run(day, guard === 'classA' ? 2_850_000 : 0, guard === 'classB' ? 8_850_000 : 0);
    await h.raw.capture([input()], NOW, []);
    expect(h.calls).toEqual([]); expect(h.raw.status().reason).toBe(guard === 'bytes' ? 'free-storage-budget' : 'free-operation-budget');
    expect(h.archive.status(NOW)).toMatchObject({ rawByteLimit: 998_000_000_000, rawClassALimit32Days: 2_850_000, rawClassBLimit32Days: 8_850_000 });
  });
  it.each(['getVehiclePositions', 'rail-getVehiclePositions'] as const)('saves other feeds after %s errors and holds them during recovery backoff', async failed => {
    const h = await harness(); h.fail(`/${failed}/`);
    const batch = (at: number): RawResponse[] => (['getVehiclePositions', 'getTripUpdates', 'rail-getVehiclePositions', 'rail-getTripUpdates'] as const)
      .map(feed => ({ ...input(at), feed }));
    await h.raw.capture(batch(NOW), NOW, []); h.finish();
    expect(h.raw.status()).toMatchObject({ missing: 0, pending: 1, heldNow: 1 });
    expect(h.raw.status().hoursUTC[0]!.feeds.getTripUpdates!.count).toBe(1);
    await h.raw.capture(batch(NOW + 30_000), NOW + 30_000, []);
    expect(h.raw.status()).toMatchObject({ missing: 0, pending: 5, heldNow: 5 });
    expect(h.raw.status().hoursUTC[0]!.feeds.getTripUpdates!.count).toBe(1);
    h.fail('');
    await h.raw.capture([], NOW + 60_000, []);
    expect(h.raw.status().hoursUTC[0]!.feeds.getTripUpdates!.count).toBe(2);
    expect(h.raw.status().hoursUTC[0]!.feeds['rail-getTripUpdates']!.count).toBe(2);
    expect(h.raw.status()).toMatchObject({ missing: 0, pending: 0, heldNow: 0 });
  });
  it('uploads a twice-failed original again on a later poll from its kept bytes, so nothing is counted missing', async () => {
    const h = await harness(); h.fail('.pb.gz');
    await h.raw.capture([input()], NOW, []);
    expect(h.raw.status()).toMatchObject({ pending: 1, missing: 0, heldNow: 1, reason: 'archive-error' });
    // Still failing on the next poll: it stays pending with its bytes, still not missing.
    await h.raw.capture([], NOW + 30_000, []);
    expect(h.raw.status()).toMatchObject({ pending: 1, missing: 0, heldNow: 1 });
    h.fail('');
    await h.raw.capture([], NOW + 60_000, []);
    const key = [...h.objects.keys()].find(k => k.endsWith('.pb.gz'))!;
    expect(gunzipSync(h.objects.get(key)!)).toEqual(Buffer.from(original()));
    expect(h.objects.has(key + '.manifest.json')).toBe(true);
    expect(h.raw.status()).toMatchObject({ pending: 0, missing: 0, heldNow: 0, heldSaved: 1 });
    expect(h.raw.status().hoursUTC[0]!.feeds.getVehiclePositions!.count).toBe(1);
  });
  it('during an R2 outage tries at most RECOVER_PER_POLL originals a poll and stops at the first failure (Neon on #390)', async () => {
    const h = await harness(); h.fail('.pb.gz');
    const count = RECOVER_PER_POLL + 4;
    await h.raw.capture(Array.from({ length: count }, (_, i) => ({
      ...input(NOW + i), feed: i % 2 ? 'getTripUpdates' : 'getVehiclePositions',
    })), NOW, []);
    expect(h.raw.status()).toMatchObject({ pending: count, missing: 0 });
    const puts = () => h.calls.filter(c => c.startsWith('put:') && c.endsWith('.pb.gz')).length;
    let before = puts();
    await h.raw.capture([], NOW + 30_000, []);
    expect(puts() - before).toBe(1); // one failed restore, then the rest wait
    expect(h.raw.status()).toMatchObject({ pending: count, missing: 0 });
    h.fail('');
    before = puts();
    await h.raw.capture([], NOW + 60_000, []);
    expect(puts() - before).toBe(RECOVER_PER_POLL);
    expect(h.raw.status().pending).toBe(count - RECOVER_PER_POLL);
    await h.raw.capture([], NOW + 90_000, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, missing: 0, heldNow: 0, heldSaved: count });
  });
  it('a failed recovery poll charges operation credit for the one original it tried, not the whole batch (Neon Dec03 c on #392)', async () => {
    const h = await harness(); h.fail('.pb.gz');
    await h.raw.capture(Array.from({ length: 12 }, (_, i) => input(NOW + i)), NOW, []);
    let grantedA = 0, grantedB = 0;
    const reserve = h.archive.reserveRaw.bind(h.archive);
    h.archive.reserveRaw = (bytes, a, b, writes, now) => { const r = reserve(bytes, a, b, writes, now); if (!r) { grantedA += a; grantedB += b; } return r; };
    const before = { ...h.state.credit };
    await h.raw.capture([], NOW + 30_000, []);
    // One kept original: its put and readback, plus the manifest put and readback it never reached.
    expect(before.a + grantedA - h.state.credit.a).toBe(2);
    expect(before.b + grantedB - h.state.credit.b).toBe(3);
  });
  it('waits longer after each failed recovery and holds new answers during the wait (Neon Dec03 c on #392)', async () => {
    expect([RECOVER_WAIT_MIN_MS, RECOVER_WAIT_MAX_MS]).toEqual([30_000, 480_000]);
    const h = await harness(); h.fail('.pb.gz');
    await h.raw.capture(Array.from({ length: 4 }, (_, i) => input(NOW + i)), NOW, []);
    const tries = () => h.calls.filter(c => c.startsWith('put:') && c.endsWith('.pb.gz')).length;
    let before = tries();
    await h.raw.capture([], NOW + 30_000, []); // fails: waits 30 s
    expect(tries() - before).toBe(1);
    before = tries();
    await h.raw.capture([], NOW + 45_000, []);
    expect(tries() - before).toBe(0);
    await h.raw.capture([], NOW + 60_000, []); // fails again: waits 60 s
    expect(tries() - before).toBe(1);
    before = tries();
    await h.raw.capture([], NOW + 90_000, []);
    expect(tries() - before).toBe(0);
    h.fail('');
    await h.raw.capture([input(NOW + 95_000)], NOW + 95_000, []);
    await h.raw.capture([], NOW + 100_000, []);
    expect(tries() - before).toBe(0);
    expect(h.raw.status()).toMatchObject({ pending: 5, heldNow: 5, missing: 0 });
    await h.raw.capture([], NOW + 120_000, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, missing: 0, heldNow: 0, heldSaved: 5 });
  });
  it('restarts at the shortest wait when a restored original saves but its manifest fails (CodeRabbit, #393)', async () => {
    const h = await harness(); h.fail('.pb.gz');
    await h.raw.capture([input(NOW)], NOW, []);
    const manifests = () => h.calls.filter(c => c.startsWith('put:') && c.endsWith('.manifest.json')).length;
    await h.raw.capture([], NOW + 30_000, []); // fails: waits 30 s
    await h.raw.capture([], NOW + 60_000, []); // fails: waits 60 s, until +120 s
    h.fail('.manifest.json');
    await h.raw.capture([], NOW + 120_000, []); // the original saves, its manifest fails: waits 30 s, not 120 s
    expect(h.raw.status()).toMatchObject({ pending: 1, heldSaved: 1 });
    const before = manifests();
    await h.raw.capture([], NOW + 150_000, []);
    expect(manifests() - before).toBe(1);
  });
  it('starts the wait when a slow recovery failed, not when its poll began (CodeRabbit, #393)', async () => {
    const h = await harness(); h.fail('.pb.gz');
    await h.raw.capture([input(NOW)], NOW, []);
    let clock = 1_000_000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const put = h.bucket.put.bind(h.bucket);
    h.bucket.put = async (...args) => { try { return await put(...args); } catch (error) { clock += 40_000; throw error; } };
    try {
      const tries = () => h.calls.filter(c => c.startsWith('put:') && c.endsWith('.pb.gz')).length;
      await h.raw.capture([], NOW + 30_000, []); // the failure takes 40 s, so the 30 s wait runs to +100 s or later
      let before = tries();
      await h.raw.capture([], NOW + 60_000, []);
      expect(tries() - before).toBe(0);
      before = tries();
      for (let t = NOW + 90_000; t <= NOW + 180_000; t += 30_000) await h.raw.capture([], t, []);
      expect(tries() - before).toBeGreaterThan(0);
    } finally { spy.mockRestore(); }
  });
  it('starts the capture budget before its recovery checkpoint (CodeRabbit, #393)', async () => {
    const h = await harness(); h.fail('.pb.gz');
    await h.raw.capture([input(NOW)], NOW, []);
    let clock = 1_000_000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      h.onCheckpoint(() => { clock += 35_000; });
      h.calls.length = 0;
      await h.raw.capture([], NOW + 30_000, []);
      expect(h.calls).toEqual([]);
      expect(h.raw.status()).toMatchObject({ pending: 1, heldNow: 1, missing: 0 });
      h.onCheckpoint(); h.fail('');
      await h.raw.capture([], NOW + 60_000, []);
      expect(h.raw.status()).toMatchObject({ pending: 0, heldNow: 0, heldSaved: 1 });
    } finally { spy.mockRestore(); }
  });
  it('restarts at the shortest wait when the hourly retry saves a stuck manifest (CodeRabbit, #393)', async () => {
    // Both originals reach R2; only their manifests fail, so the stuck retry saves a manifest and nothing else.
    const h = await harness(); h.fail('.manifest.json');
    await h.raw.capture([input(NOW)], NOW, []);
    const S = NOW + 86_400_001;
    // The old original moves to the stuck list; a new one keeps failing and its wait grows to 8 minutes.
    await h.raw.capture([input(S)], S, []);
    expect(h.raw.status()).toMatchObject({ pending: 1, stuck: 1 });
    h.fail(`/${S}-`);
    for (let t = S + 30_000; t < S + 3_600_000; t += 30_000) await h.raw.capture([], t, []);
    const tries = () => h.calls.filter(c => c.startsWith('put:') && c.includes('/' + S + '-') && c.endsWith('.pb.gz')).length;
    const before = tries();
    let retryAt = S + 3_600_000;
    await h.raw.capture([], retryAt, []);
    expect(tries() - before).toBe(0);
    expect(h.raw.status()).toMatchObject({ pending: 1, stuck: 1 });
    for (let n = 0; n < 16 && h.raw.status().stuck; n++) {
      retryAt += 30_000;
      await h.raw.capture([], retryAt, []);
    }
    expect(h.raw.status()).toMatchObject({ pending: 1, stuck: 0, stuckRecovered: 1 });
    expect(tries() - before).toBe(1);
    h.fail('');
    await h.raw.capture([], retryAt + 30_000, []); // the stuck save reset the wait to 30 s
    expect(tries() - before).toBe(2);
    expect(h.raw.status().pending).toBe(0);
  });
  it('caps the wait between failed recoveries at 8 minutes', async () => {
    const h = await harness(); h.fail('.pb.gz');
    await h.raw.capture([input(NOW)], NOW, []);
    const tries = () => h.calls.filter(c => c.startsWith('put:') && c.endsWith('.pb.gz')).length;
    // Polls every 30 s for 40 minutes: waits of 30 s, 1, 2, 4, then 8 minutes each.
    const at: number[] = [];
    for (let t = NOW + 30_000; t <= NOW + 40 * 60_000; t += 30_000) { const b = tries(); await h.raw.capture([], t, []); if (tries() > b) at.push(t - NOW); }
    const gaps = at.slice(1).map((t, i) => t - at[i]!);
    expect(gaps.slice(0, 5)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000]);
    expect(Math.max(...gaps)).toBe(480_000);
  });
  it('moves an original that fails recovery to the back, so it never blocks the others (Neon on #390)', async () => {
    const h = await harness(); h.fail('.pb.gz');
    await h.raw.capture([input(NOW), input(NOW + 1)], NOW, []);
    h.fail(`/${NOW}-`); // only the first original keeps failing
    await h.raw.capture([], NOW + 30_000, []);
    await h.raw.capture([], NOW + 60_000, []);
    expect([...h.objects.keys()].some(k => k.includes(`/${NOW + 1}-`) && k.endsWith('.pb.gz'))).toBe(true);
    expect(h.raw.status()).toMatchObject({ pending: 1, missing: 0 });
  });
  it('keeps at most 24 MB of failed originals in memory; past that they are counted missing as before (Neon on #390)', async () => {
    const h = await harness(); h.fail('.pb.gz');
    const reserve = h.journal.reserveRawWrites.bind(h.journal);
    vi.spyOn(h.journal, 'reserveRawWrites').mockImplementation((units, now) => units === 7 ? false : reserve(units, now));
    const random = () => { const b = new Uint8Array(5 * 1_048_576); for (let i = 0; i < b.length; i += 65_536) crypto.getRandomValues(b.subarray(i, i + 65_536)); return b; };
    await h.raw.capture(Array.from({ length: 6 }, (_, i) => input(NOW + i, random())), NOW, []);
    const s = h.raw.status();
    expect(s.pending).toBe(6);
    expect(s.heldNow).toBe(4); // 4 x 5 MB fit under 24 MB; the 5th and 6th are not kept
    h.fail('');
    await h.raw.capture([], NOW + 30_000, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, heldSaved: 4, missing: 2, heldNow: 0 });
  });
  it('still counts a failed original missing when a restart lost its kept bytes', async () => {
    const h = await harness(); h.fail('.pb.gz');
    const reserve = h.journal.reserveRawWrites.bind(h.journal);
    vi.spyOn(h.journal, 'reserveRawWrites').mockImplementation((units, now) => units === 4 ? false : reserve(units, now));
    await h.raw.capture([input()], NOW, []); h.finish();
    h.fail(''); h.restart();
    await h.raw.capture([], NOW + 30_000, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, missing: 1, heldSaved: 0 });
  });
  it('uploads a stuck original from its kept bytes on the hourly retry', async () => {
    const h = await harness(); h.fail('.pb.gz');
    await h.raw.capture([input()], NOW, []);
    await h.raw.capture([], NOW + 86_400_001, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, stuck: 1, missing: 0, heldNow: 1 });
    h.finish(); h.restart(); h.fail('');
    await h.raw.capture([], NOW + 86_400_001 + 3_600_000, []);
    expect(h.raw.status()).toMatchObject({ stuck: 0, stuckRecovered: 1, heldSaved: 1, heldNow: 0, missing: 0 });
  });
  it('retries a failed original once while its bytes are in hand, so a passing upload hiccup loses nothing', async () => {
    const h = await harness(); h.failOnce('.pb.gz');
    await h.raw.capture([input()], NOW, []);
    const key = [...h.objects.keys()].find(k => k.endsWith('.pb.gz'))!;
    expect(h.calls.filter(c => c === 'put:' + key)).toHaveLength(2);
    expect(h.objects.has(key + '.manifest.json')).toBe(true);
    expect(h.raw.status()).toMatchObject({ pending: 0, missing: 0, failures: 0, retrySaved: 1, reason: 'ready' });
    // The retry's credit is checkpointed before its upload: one save more than the same poll without a failure.
    const plain = await harness(); await plain.raw.capture([input()], NOW, []);
    expect(h.checkpoints).toBe(plain.checkpoints + 1);
    await h.raw.capture([input(NOW + 30_000)], NOW + 30_000, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, missing: 0 });
  });
  it('names each save error by step and fixed code, never by its text', async () => {
    const h = await harness(); h.failOnce('.pb.gz');
    await h.raw.capture([input()], NOW, []);
    const at = new Date(NOW).toISOString();
    expect(h.raw.status().errors).toEqual({ 'first-try:other-Error': { n: 1, first: at, last: at } });
    h.fail('.manifest.json');
    await h.raw.capture([input(NOW + 30_000)], NOW + 30_000, []);
    expect(h.raw.status().errors['manifest:other-Error']).toMatchObject({ n: 1, last: new Date(NOW + 30_000).toISOString() });
    expect(JSON.stringify(h.raw.status().errors)).not.toContain('synthetic');
  });
  it.each([
    [new Error('put: We encountered an internal error. Please try again. (10001)'), 'r2-10001'],
    [new Error('raw-timeout'), 'raw-timeout'], [new Error('Network connection lost.'), 'network-lost'],
    [new TypeError('fetch failed at https://example.test/secret'), 'other-TypeError'], ['plain string', 'other'],
  ])('gives %s the fixed code %s', (error, code) => { expect(errorCode(error)).toBe(code); });
  it('counts error kinds past the table size as overflow', async () => {
    const h = await harness(); h.fail('.pb.gz');
    const state = (h.raw as unknown as { state: RawArchiveState }).state;
    state.errors = Object.fromEntries(Array.from({ length: 40 }, (_, n) => ['x:' + n, { n: 1, first: '', last: '' }]));
    await h.raw.capture([input()], NOW, []);
    expect(h.raw.status().errors.overflow!.n).toBeGreaterThanOrEqual(1);
    expect(Object.keys(h.raw.status().errors)).toHaveLength(41);
  });
  it('retries a late-answering original without writing it twice', async () => {
    const h = await harness(); h.ambiguous(1);
    await h.raw.capture([input()], NOW, []);
    expect(h.raw.status()).toMatchObject({ pending: 0, missing: 0, retrySaved: 1 });
    expect([...h.objects.keys()].filter(k => k.endsWith('.pb.gz'))).toHaveLength(1);
  });
  it('rejects secret echoes without redacting data or saving request fields, tokens or credentials', async () => {
    const h = await harness(), secrets = ['synthetic-user', 'synthetic-password', 'synthetic-token'];
    await h.raw.capture(secrets.map((secret, n) => ({ feed: 'rail-getVehiclePositions', receivedAt: NOW + n,
      bytes: new TextEncoder().encode(JSON.stringify({ echo: secret })) })), NOW, secrets);
    expect(h.objects.size).toBe(0); expect(h.raw.status().blockedSecrets).toBe(3);
    expect(h.raw.status().reason).toBe('secret-response-rejected');
    await h.raw.capture([input()], NOW, secrets);
    expect(h.raw.status().reason).toBe('ready'); expect(h.raw.status().blockedSecrets).toBe(3);
    const all = [...h.objects.values()].map(b => new TextDecoder().decode(b)).join('');
    for (const secret of secrets) expect(all).not.toContain(secret);
    const health = JSON.stringify(h.raw.status());
    expect(health).not.toContain('sha256'); expect(health).not.toContain('synthetic'); expect(health).not.toContain('.pb');
  });
  it('finds a secret by bytes, including after a near miss, URL-encoded or JSON-escaped (audit DL-007)', async () => {
    const h = await harness(), secret = 'synthetic"pass word';
    const bodies = [`synthetic"pass worX synthetic"pass word`, `a=${encodeURIComponent(secret)}`, JSON.stringify({ echo: secret }), 'synthetic"pass wor'];
    await h.raw.capture(bodies.map((body, n) => ({ feed: 'rail-getTripUpdates', receivedAt: NOW + n, bytes: new TextEncoder().encode(body) })), NOW, [secret]);
    expect(h.raw.status().blockedSecrets).toBe(3);
    expect(h.raw.status().hoursUTC[0]!.feeds['rail-getTripUpdates']!.count).toBe(1);
  });
  it('checks a large response for secrets without decoding it into a string (audit DL-007)', async () => {
    const h = await harness(), big = new Uint8Array(4 * 1024 * 1024);
    const decode = vi.spyOn(TextDecoder.prototype, 'decode');
    await h.raw.capture([input(NOW, big)], NOW, ['synthetic-password']);
    expect(decode.mock.calls.some(([bytes]) => ((bytes as ArrayBufferView | undefined)?.byteLength ?? 0) >= big.byteLength)).toBe(false);
    expect(h.raw.status().blockedSecrets).toBe(0); expect(h.raw.status().reason).toBe('ready');
  });
  it('saves an over-limit JSON answer without treating an uncounted body as unreadable', async () => {
    const h = await harness();
    const bytes = new TextEncoder().encode('[' + ' '.repeat(COUNT_MAX_BYTES) + ']');
    let feeds: ReturnType<typeof dataChecks.checkFeeds> | undefined;
    for (let i = 0; i < 3; i++) {
      const at = NOW + i * 30_000, checks: RawCheckPoll = { answers: {}, positions: [] };
      await h.raw.capture([{ feed: 'raildata-getStationSchedule', bytes, receivedAt: at }], at, [], checks);
      expect(h.raw.status().records['raildata-getStationSchedule']).toEqual({ at, records: null, tooLarge: true });
      feeds = dataChecks.checkFeeds(feeds, checks.answers, new Set(['raildata']), new Set(), at);
      expect(dataChecks.dataChecksStatus({ feeds }).feeds['raildata-getStationSchedule']).toBe('ok');
    }
    expect(h.raw.status().hoursUTC[0]?.feeds['raildata-getStationSchedule']?.count).toBe(3);
  });
  it('still saves the original and following feeds when extracting an entries digest throws', async () => {
    const h = await harness(), checks: RawCheckPoll = { answers: {}, positions: [] };
    const fail = vi.spyOn(bindings.transit_realtime.FeedEntity, 'encodeDelimited').mockImplementationOnce(() => { throw Error('synthetic digest failure'); });
    await h.raw.capture([input(), { ...input(), feed: 'rail-getVehiclePositions' }], NOW, [], checks);
    expect(fail).toHaveBeenCalledTimes(2);
    expect(h.raw.status()).toMatchObject({ pending: 0, failures: 0, reason: 'ready' });
    expect(h.raw.status().hoursUTC[0]?.feeds.getVehiclePositions?.count).toBe(1);
    expect(h.raw.status().hoursUTC[0]?.feeds['rail-getVehiclePositions']?.count).toBe(1);
    expect(checks.answers.getVehiclePositions).toMatchObject({ records: 1 });
    expect(checks.answers.getVehiclePositions?.digest).toBeUndefined();
    expect(checks.answers['rail-getVehiclePositions']?.digest).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('raw collection through the bus Worker', () => {
  const regionAsset = { v: 1, feedVersion: ds.meta.feedVersion, counties: REGION_COUNTIES, routeIds: ['10'] };
  async function service(enabled = true, railEnabled = true, rawEnabled = true, region?: unknown, busEntities?: bindings.transit_realtime.IFeedEntity[], railData = false, busDv = false, traffic = false, weather = false) {
    const dependency = arguments.length >= 4 ? region : regionAsset;
    const h = await harness(); let now = NOW, railCalls = 0, busFailure = false, railFailure = false, authFailure = false;
    let oversized = '', large = '', malformed = '', emptyBody = '', rejected = '', echo = false, hang = false, tickHeader = false;
    const jsonErrors = new Map<string, string>();
    let busDvPositions: ((mode: string) => unknown[] | null) | undefined;
    let crossingResponse: (() => Response) | undefined;
    const urls: string[] = [];
    const saved = new Map<string, unknown>(); let alarmAt: number | null = null, heldPut: Promise<void> | undefined;
    const failingPuts = new Set<string>(), putKeys: string[] = [];
    const storage = { ...h.storage, get: async <T,>(key: string) => structuredClone(saved.get(key)) as T | undefined,
      put: async (key: string, value: unknown) => { putKeys.push(key); if (failingPuts.has(key)) throw new Error('synthetic storage failure'); const copy = structuredClone(value), gate = heldPut; heldPut = undefined; if (gate) await gate; saved.set(key, copy); },
      getAlarm: async () => alarmAt, setAlarm: async (at: number) => { alarmAt = at; }, deleteAlarm: async () => { alarmAt = null; } };
    const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(url));
      const endpoint = String(url).split('/').pop();
      if (hang && endpoint === 'getVehiclePositions') return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
      const isRail = String(url).includes('/GTFSRT/');
      if (String(url).includes('/TrainData/') && endpoint !== 'getToken') {
        if (!railData) throw new Error('No background RailData calls');
        return Response.json({ synthetic: endpoint });
      }
      if (String(url).includes('api.weather.gov')) {
        if (!weather) throw new Error('No background weather calls');
        return Response.json(String(url).includes('/alerts/') ? { type: 'FeatureCollection', features: [] } : { type: 'Feature', properties: { synthetic: 'weather' } });
      }
      if (String(url).includes('panynj.gov') || String(url).includes('511nj.org') || String(url).includes('njtransit.com/rss')) {
        if (!traffic) throw new Error('No background traffic calls');
        if (crossingResponse && endpoint === 'crossingtimesapi.json') return crossingResponse();
        return String(url).includes('511nj.org') || String(url).includes('njtransit.com/rss') ? new Response('<?xml version="1.0"?><rss version="2.0"><channel><title>synthetic</title></channel></rss>')
          : String(url).includes('everbridge') ? Response.json({ data: [] }) : String(url).includes('ridepath') ? Response.json({ results: [] })
          : Response.json([{ synthetic: 'crossing', SentBy: 'Synthetic Staff' }]);
      }
      if (String(url).includes('/BUSDV2/') && endpoint !== 'authenticateUser') {
        if (!busDv) throw new Error('No background BUSDV2 calls');
        if (endpoint === 'getVehicleLocations' && busDvPositions) {
          const positions = busDvPositions(String((init?.body as FormData).get('mode')));
          return positions ? Response.json(positions) : new Response(new Uint8Array());
        }
        return Response.json(endpoint === 'getLocations' ? [{ bus_terminal_code: 'S001' }, { bus_terminal_code: 'S002' }] : { synthetic: endpoint });
      }
      if (authFailure && endpoint === 'authenticateUser') return new Response('', { status: 401 });
      if (endpoint === 'authenticateUser' || endpoint === 'getToken') return Response.json({ Authenticated: 'True', UserToken: 'synthetic-token' });
      if (isRail) { railCalls++; if (railFailure) return new Response('', { status: 503 }); }
      if (isRail && echo) return new Response(new Uint8Array(binaryFeed([{ id: 'synthetic-token', vehicle: vehicle() }])));
      const feed = (isRail ? 'rail-' : '') + endpoint;
      const message = jsonErrors.get(feed);
      if (message !== undefined) return Response.json({ errorMessage: message });
      if (feed === emptyBody) return new Response(new Uint8Array());
      if (feed === rejected) return Response.json({ errorMessage: 'synthetic invalid data' });
      if (feed === malformed) return new Response(new Uint8Array([0]));
      if (feed === oversized) {
        let n = 0;
        return new Response(new ReadableStream({ pull(controller) { if (n++ < 33) controller.enqueue(new Uint8Array(1024 * 1024)); else controller.close(); } }));
      }
      if (feed === large) {
        const largeBytes = new Uint8Array(binaryFeed([{ id: 'large-synthetic', vehicle: vehicle({ vehicle: { id: 'x'.repeat(9 * 1024 * 1024) } }) }]));
        return new Response(largeBytes);
      }
      if (!isRail && busEntities) return new Response(new Uint8Array(binaryFeed(busEntities, tickHeader ? { timestamp: now / 1000 } : {})));
      if (!isRail && busFailure && endpoint === 'getVehiclePositions') return new Response('', { status: 503 });
      return new Response(new Uint8Array(binaryFeed([{ id: 'synthetic', ...(endpoint === 'getVehiclePositions' ? { vehicle: vehicle() } : { tripUpdate: update() }) }])));
    }) as typeof fetch;
    let demandWork: Promise<unknown> | undefined;
    const Feed = createFeedClass(ds, fetchImpl, () => now, dependency), ctx = {
      storage, blockConcurrencyWhile: async <T,>(fn: () => Promise<T>) => fn(),
      waitUntil: (work: Promise<unknown>) => { demandWork = work; },
    };
    const env = { NJT_API_USERNAME: 'synthetic-user', NJT_API_PASSWORD: 'synthetic-password', HISTORY_COLLECTION: enabled ? 'enabled' : 'disabled', HISTORY_ARCHIVE: h.bucket, RAW_ARCHIVE: rawEnabled ? 'enabled' : undefined, RAW_OVERFLOW: undefined as string | undefined, OWNER_HISTORY_SECRET: undefined as string | undefined, RAIL_GTFSRT_RAW: railEnabled ? 'enabled' : undefined, RAILDATA_RAW: railData ? 'enabled' : undefined, BUSDV_RAW: busDv ? 'enabled' : undefined, TRAFFIC_RAW: traffic ? 'enabled' : undefined, WEATHER_RAW: weather ? 'enabled' : undefined,
      FEED: { idFromName: () => 'one', get: () => object } };
    let object = new Feed(ctx, env);
    const read = (path: string) => object.fetch(new Request('https://test' + path));
    const finishDemand = async () => { await demandWork; };
    const poll = async () => { await read('/v1/status'); await finishDemand(); };
    return { ...h, read, poll, finishDemand, saved, urls, env, malformed: (feed: string) => { malformed = feed; }, oversized: (feed: string) => { oversized = feed; }, large: (feed: string) => { large = feed; }, failAuth: () => { authFailure = true; }, get railCalls() { return railCalls; }, time: (at: number) => { now = at; }, failBus: () => { busFailure = true; }, failRail: () => { railFailure = true; }, echoSecret: () => { echo = true; },
      emptyBody: (feed: string) => { emptyBody = feed; }, reject: (feed: string) => { rejected = feed; }, changeHeader: () => { tickHeader = true; },
      jsonErrors,
      busDvPositions: (positions: NonNullable<typeof busDvPositions>) => { busDvPositions = positions; },
      crossings: (respond: () => Response) => { crossingResponse = respond; },
      restart: () => { object = new Feed(ctx, env); }, feed: () => object as unknown as { journal: { pruneVerified(now: number): void }; rawArchive: { capture(...a: unknown[]): Promise<void> } }, hang: () => { hang = true; }, holdNextPut: (gate: Promise<void>) => { heldPut = gate; }, failPut: (key: string) => { failingPuts.add(key); }, putKeys, alarm: async () => { await (object as unknown as { ready: Promise<void> }).ready; alarmAt = null; return object.alarm(); }, get alarmAt() { return alarmAt; }, moveAlarm: (at: number) => { alarmAt = at; }, health: async () => (await (await object.fetch(new Request('https://test/v1/collection'))).json()).collection };
  }

  const readLive = '/v1/live?trip=T1&date=20261104';
  const nextTurn = () => new Promise<undefined>(resolve => setImmediate(() => resolve(undefined)));

  it('arms one owner-only overflow probe and archives the other answers on schedule', async () => {
    const h = await service(true, false, true, null), router = createRouter(ds);
    const probe = (token?: string, origin?: string) => router.fetch(new Request('https://test/v1/owner/raw-overflow-probe', {
      method: 'POST', headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(origin ? { origin } : {}) },
    }), h.env);
    h.env.OWNER_HISTORY_SECRET = 'synthetic-owner-key';
    expect((await probe(h.env.OWNER_HISTORY_SECRET)).status).toBe(404);
    h.env.RAW_OVERFLOW = 'enabled'; h.restart();
    expect((await probe()).status).toBe(401);
    expect((await probe('synthetic-owner-key', 'https://jwchr.github.io')).status).toBe(403);
    const armed = await probe('synthetic-owner-key'), busy = await probe('synthetic-owner-key');
    expect([armed.status, busy.status]).toEqual([202, 409]);
    // Empty replies carry no JSON content type.
    expect([armed.headers.get('content-type'), busy.headers.get('content-type')]).toEqual([null, null]);
    h.restart();
    await h.poll();
    expect((await h.health()).rawArchive).toMatchObject({ overflowNow: 1, overflowSaved: 0, missing: 0, pending: 0,
      records: { getVehiclePositions: { at: NOW, records: 1 }, getTripUpdates: { at: NOW, records: 1 } } });
    const row = h.db.prepare('SELECT key FROM dale_raw_overflow').get()!;
    const key = String(row.key);
    expect(h.objects.has(key)).toBe(false);
    expect([...h.objects.keys()].some(k => k.includes('/getTripUpdates/'))).toBe(true);
    // SQLite saved the probe, but the checkpoint still says it was armed.
    (h.saved.get('state-v1') as { rawArchive: RawArchiveState }).rawArchive.overflowProbeArmed = true;
    h.restart(); h.time(NOW + 30_000); await h.poll();
    expect((await h.health()).rawArchive).toMatchObject({ overflowNow: 0, overflowSaved: 1, missing: 0 });
    expect([...h.objects.keys()].some(k => k.includes('/getVehiclePositions/' + (NOW + 30_000)))).toBe(true);
    h.time(NOW + 60_000); await h.poll();
    const receipt = JSON.parse(Buffer.from(h.objects.get(key + '.manifest.json')!).toString());
    expect(sha(h.objects.get(key)!)).toBe(receipt.gzipSHA256);
    expect(sha(gunzipSync(h.objects.get(key)!))).toBe(receipt.sha256);
    expect((await h.health()).rawArchive).toMatchObject({ overflowNow: 0, overflowSaved: 1, heldSaved: 1, missing: 0 });
  });

  it.each([
    'bus success', 'vehicle fetch failure', 'authentication failure',
  ] as const)('serves the bus snapshot while the archive is still blocked after %s', async result => {
    const h = await service(); await h.health();
    if (result === 'vehicle fetch failure') h.failBus();
    if (result === 'authentication failure') h.failAuth();
    let releasePaceWrite!: () => void, releaseArchive!: () => void, markArchiveStarted!: () => void;
    h.holdNextPut(new Promise<void>(resolve => { releasePaceWrite = resolve; }));
    const blockedArchive = new Promise<void>(resolve => { releaseArchive = resolve; });
    const archiveStarted = new Promise<void>(resolve => { markArchiveStarted = resolve; });
    const archive = h.feed().rawArchive;
    const capture = archive.capture.bind(archive);
    vi.spyOn(archive, 'capture').mockImplementation(async (...args) => {
      markArchiveStarted();
      await blockedArchive;
      await capture(...args);
    });
    const demand = h.read(readLive).then(response => response.json());
    const joinedBeforeSave = h.read(readLive).then(response => response.json());
    try {
      expect(await Promise.race([joinedBeforeSave, nextTurn()])).toBeUndefined();
      releasePaceWrite();
      await archiveStarted;
      const expected = {
        vehicles: { state: result === 'bus success' ? 'ok' : 'unavailable' },
        updates: { state: result === 'authentication failure' ? 'unavailable' : 'ok' },
        observations: result === 'bus success' ? [expect.objectContaining({ observedAt: NOW - 15_000 })] : [],
      };
      expect(await Promise.race([demand, nextTurn()])).toMatchObject(expected);
      expect(await Promise.race([joinedBeforeSave, nextTurn()])).toMatchObject(expected);
      expect(await h.health()).toMatchObject({ incompleteAttempt: true, batches: 0 });

      // Even after the pacing interval expires, the in-flight pass still owns the upstream poll.
      h.time(NOW + 30_000);
      const calls = h.urls.length;
      const status = h.read('/v1/status').then(response => response.json());
      expect(await Promise.race([status, nextTurn()])).toMatchObject({ vehicles: expected.vehicles });
      expect(h.urls).toHaveLength(calls);
    } finally {
      h.time(NOW);
      releasePaceWrite();
      releaseArchive();
      await Promise.allSettled([demand, joinedBeforeSave]);
      await h.finishDemand();
    }
    expect(await h.health()).toMatchObject({ incompleteAttempt: false, completedAttempt: NOW, batches: 1 });
  });

  it.each([
    ['answers with the fresh saved buses after 2.5 seconds', 30_000, true],
    ['keeps waiting when the saved buses would go stale during the wait', 118_500, false],
    ['keeps waiting when the saved buses are too old to show', 600_500, false],
  ] as const)('a rider read during a slow NJ Transit answer %s', async (_name, later, answered) => {
    const h = await service(true, true, true, regionAsset, [{ id: 'synthetic', vehicle: vehicle() }]);
    h.changeHeader(); await h.health(); await h.poll();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let release!: () => void;
    try {
      h.time(NOW + later);
      h.holdNextPut(new Promise<void>(resolve => { release = resolve; }));
      const reads = [h.read(readLive), h.read(readLive)].map(read => read.then(response => response.json()));
      const buses = (at: number) => expect.objectContaining({ vehicles: { state: 'ok', timestamp: at }, observations: [expect.objectContaining({ observedAt: NOW - 15_000 })] });
      await vi.advanceTimersByTimeAsync(2_499);
      for (const read of reads) expect(await Promise.race([read, nextTurn()])).toBeUndefined();
      h.time(NOW + later + 2_500);
      await vi.advanceTimersByTimeAsync(1);
      for (const read of reads) expect(await Promise.race([read, nextTurn()])).toEqual(answered ? buses(NOW) : undefined);
      // The slow poll goes on and is saved after the rider was answered.
      const batches = (await h.health()).batches;
      release();
      await h.finishDemand();
      if (!answered) for (const read of reads) expect(await read).toEqual(buses(NOW + later + 2_500));
      expect(await h.health()).toMatchObject({ incompleteAttempt: false, completedAttempt: NOW + later });
      expect(batches).toBe(1);
    } finally { release?.(); vi.useRealTimers(); }
  });

  it('leaves no timer behind when NJ Transit answers before the rider wait limit', async () => {
    const h = await service(); await h.health(); await h.poll();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let release!: () => void;
    try {
      h.time(NOW + 30_000);
      h.holdNextPut(new Promise<void>(resolve => { release = resolve; }));
      const read = h.read(readLive);
      await vi.advanceTimersByTimeAsync(500);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      release();
      expect((await read).status).toBe(200);
      await h.finishDemand();
      expect(vi.getTimerCount()).toBe(0);
    } finally { release?.(); vi.useRealTimers(); }
  });

  it('settles a rider read when the poll throws before saving the bus snapshot', async () => {
    const h = await service(); await h.health();
    let rejectPaceWrite!: (reason: Error) => void;
    h.holdNextPut(new Promise<void>((_, reject) => { rejectPaceWrite = reject; }));
    const demand = h.read(readLive).then(response => response.json());
    await nextTurn();
    rejectPaceWrite(new Error('synthetic pace write failure'));
    await expect(demand).resolves.toMatchObject({ vehicles: { state: 'unavailable' }, observations: [] });
    await h.finishDemand();
    expect(h.urls).toHaveLength(0);
    h.time(NOW + 30_000);
    expect(await (await h.read(readLive)).json()).toMatchObject({ vehicles: { state: 'ok' } });
    await h.finishDemand();
  });

  it('detects unchanged entries across a restart and exposes no vehicle, trip, block or digest', async () => {
    const markers = ['synthetic-private-vehicle', 'synthetic-private-trip', 'synthetic-private-block'];
    const entity = { id: 'synthetic-private-entity', vehicle: vehicle({ vehicle: { id: markers[0] },
      trip: { tripId: markers[1], routeId: '10', startDate: '20261104', blockId: markers[2] } }) };
    const h = await service(true, false, true, null, [entity, { id: 'second', vehicle: vehicle() }]);
    h.changeHeader();
    for (let i = 0; i <= 3; i++) {
      h.time(NOW + i * 30_000);
      if (i === 2) h.restart();
      await h.poll();
      expect((await h.health()).dataChecks.feeds.getVehiclePositions).toBe(i === 3 ? 'unchanged' : 'ok');
    }
    const health = await h.health();
    expect(health.dataChecks.flags).toContain('feed-unchanged:getVehiclePositions');
    expect(Object.keys(health.dataChecks).sort()).toEqual(['at', 'busDvRepeats', 'busDvVsGtfsRt', 'feeds', 'flags', 'riverLine']);
    const state = (h.saved.get('state-v1') as { dataChecks: dataChecks.DataCheckState }).dataChecks;
    const digest = state.feeds?.getVehiclePositions?.digest;
    expect(digest).toMatch(/^[0-9a-f]{16}$/);
    expect(state.feeds?.getVehiclePositions?.changedAt).toBe(NOW);
    for (const marker of [...markers, entity.id, 'bus-A', digest!]) expect(JSON.stringify(health)).not.toContain(marker);
    for (const marker of markers) expect(JSON.stringify(state)).not.toContain(marker);
    entity.vehicle.vehicle.id = 'synthetic-changed-vehicle';
    h.time(NOW + 120_000); await h.poll();
    expect((await h.health()).dataChecks.feeds.getVehiclePositions).toBe('ok');
  });

  it('pairs bus counts and holds repeats and BUS echoes by the real BUSDV2 rail rotation', async () => {
    const h = await service(true, false, true, null, undefined, false, true);
    const row = (id: string, route: string) => ({ VehicleID: id, VehicleRoute: route, VehicleLat: 40 });
    const bus = [row('synthetic-bus-one', '10'), row('synthetic-bus-two', '10')];
    const rail = row('synthetic-rail', 'light');
    let recovered = false;
    h.busDvPositions(mode => mode === 'BUS' || (mode === 'NLR' && !recovered) ? bus
      : mode === 'HBLR' && !recovered ? [rail, rail] : [rail]);
    for (let i = 0; i < 11; i++) {
      recovered = i >= 9;
      h.time(NOW + i * 30_000); await h.poll();
      const { dataChecks: status } = await h.health();
      expect(status.flags.includes('lightrail-same-as-bus:NLR')).toBe(i >= 6 && i < 9);
      expect(status.flags.includes('busdv-repeats')).toBe(i >= 7 && i < 10);
      expect(status.flags.includes('bus-feeds-disagree')).toBe(i >= 2);
      expect(status.busDvVsGtfsRt).toEqual({ busDv: 2, gtfsRt: 1, gapPercent: 50, minutesApart: 0 });
      expect(JSON.stringify(status)).not.toMatch(/synthetic-bus|synthetic-rail/);
    }
  });

  it('counts a zero-byte BUSDV2 locations answer as empty during service', async () => {
    const h = await service(true, false, true, null, undefined, false, true);
    h.busDvPositions(mode => mode === 'BUS' ? null : []);
    for (let i = 0; i < 3; i++) {
      h.time(NOW + i * 30_000); await h.poll();
      const { dataChecks: status } = await h.health();
      expect(status.feeds['busdv-poll/getVehicleLocations:BUS']).toBe(i === 2 ? 'empty' : 'ok');
    }
  });

  it('flags saved malformed data and invalid-response events after three polls, with zero-byte alerts healthy', async () => {
    const h = await service(true, true, true, null);
    h.malformed('rail-getTripUpdates');
    h.reject('rail-getVehiclePositions');
    h.emptyBody('rail-getAlerts');
    for (let i = 0; i < 4; i++) {
      h.time(NOW + i * 30_000); await h.poll();
      const { dataChecks: status, rawArchive } = await h.health();
      expect(rawArchive.records['rail-getTripUpdates']).toEqual({ at: NOW + i * 30_000, records: null });
      expect(rawArchive.records['rail-getAlerts']).toEqual({ at: NOW + i * 30_000, records: null, emptyBody: true });
      for (const key of ['rail-getTripUpdates', 'rail-getVehiclePositions']) {
        expect(status.feeds[key]).toBe(i >= 2 ? 'unreadable' : 'ok');
        expect(status.flags.includes('feed-unreadable:' + key)).toBe(i >= 2);
      }
      expect(status.feeds['rail-getAlerts']).toBe('ok');
      expect(status.flags.some((flag: string) => flag.endsWith(':rail-getAlerts'))).toBe(false);
    }
    h.malformed(''); h.reject('');
    h.time(NOW + 120_000); await h.poll();
    expect((await h.health()).dataChecks.flags).not.toContain('feed-unreadable:rail-getTripUpdates');
    expect((await h.health()).dataChecks.flags).not.toContain('feed-unreadable:rail-getVehiclePositions');
  });

  it('keeps saving when a data check throws', async () => {
    const failure = vi.spyOn(dataChecks, 'checkFeeds').mockImplementationOnce(() => { throw Error('synthetic check failure'); });
    const h = await service(true, true, true, null);
    await h.poll();
    expect(failure).toHaveBeenCalledOnce();
    expect((await h.health()).rawArchive).toMatchObject({ reason: 'ready', failures: 0, pending: 0 });
    expect([...h.objects.keys()].some(key => key.endsWith('.pb.gz.manifest.json'))).toBe(true);
    h.time(NOW + 30_000); await h.poll();
    expect((await h.health()).dataChecks.feeds.getVehiclePositions).toBe('ok');
  });

  it('has a rule for every stream written into rawArchive.records', async () => {
    const h = await service(true, true, true, null, undefined, true, true, true, true);
    for (let i = 0; i < 4; i++) { h.time(NOW + i * 30_000); await h.poll(); }
    const historicalKeys = Object.keys((await h.health()).rawArchive.records);
    const bundleKeys = (bundle: string, entries: Record<string, string>[]) => Object.keys(countJson(bundle,
      new TextEncoder().encode(JSON.stringify({ responses: entries.map(entry => ({ ...entry, status: 'ok', text: '[]' })) })), NOW));
    const keys = [...historicalKeys, 'busdv-poll', 'raildata-poll', 'traffic-poll', 'weather-poll',
      ...bundleKeys('traffic-poll', Object.keys(TRAFFIC_SOURCES).map(source => ({ source }))),
      ...bundleKeys('weather-poll', [ALERTS, ...ROTATION].map(({ kind }) => ({ kind }))),
      ...bundleKeys('busdv-poll', [...VEHICLE_MODES.map(mode => ({ method: 'getVehicleLocations', mode })), { method: 'getTripStops' }]),
    ];
    expect(historicalKeys.length).toBeGreaterThan(20);
    expect(keys.filter(key => !dataChecks.isCheckFeed(key))).toEqual([]);
    for (const kind of ['observation', 'forecastHourly', 'gridData'] as const) {
      const minutes = Array.from({ length: 2 * ROTATION.length }, (_, minute) => minute).filter(minute =>
        Array.from({ length: ROTATION_PER_MINUTE }, (_, n) => (minute * ROTATION_PER_MINUTE + n) % ROTATION.length)
          .some(index => ROTATION[index]?.kind === kind));
      const gap = Math.max(...minutes.slice(1).map((minute, i) => minute - minutes[i]!));
      expect(dataChecks.FEED_RULES[`weather-poll/${kind}`].gap).toBe(gap * 60_000);
    }
  });

  it.each(['vehicle', 'tripUpdate'] as const)('filters %s bus entities and records original provenance', async kind => {
    const entity = (id: string, routeId?: string) => ({ id, [kind]: kind === 'vehicle'
      ? vehicle({ trip: routeId ? { routeId } : {} }) : update({ trip: routeId ? { routeId } : {} }) });
    const entities = [entity('kept', '10'), entity('outside', '99'), entity('no-route')];
    const source = new Uint8Array(binaryFeed(entities));
    const h = await service(true, true, true, regionAsset, entities); await h.poll();
    const feed = kind === 'vehicle' ? 'getVehiclePositions' : 'getTripUpdates';
    const key = [...h.objects.keys()].find(k => k.includes(`/${feed}/`) && k.endsWith('.pb.gz'))!;
    const bytes = new Uint8Array(gunzipSync(h.objects.get(key)!));
    const decoded = bindings.transit_realtime.FeedMessage.decode(bytes);
    expect(decoded.entity.map(e => e.id)).toEqual(['kept']);
    expect(decoded.header).toEqual(bindings.transit_realtime.FeedMessage.decode(source).header);
    const manifest = JSON.parse(new TextDecoder().decode(h.objects.get(key + '.manifest.json')));
    expect(manifest).toMatchObject({ sha256: sha(bytes), rawBytes: bytes.byteLength,
      filtered: { v: 1, counties: REGION_COUNTIES, sourceSHA256: sha(source), sourceBytes: source.byteLength, entities: 3, kept: 1, noRoute: 1 } });
  });
  it('keeps an archive stop reason visible with no region file (Neon Nov25 k)', async () => {
    const h = await service(true, true, true, null); h.echoSecret(); await h.poll();
    expect((await h.health()).rawArchive).toMatchObject({ reason: 'secret-response-rejected', busRegion: 'statewide' });
  });
  it.each([null, undefined, { v: 1, feedVersion: 'old', counties: REGION_COUNTIES, routeIds: ['10'] },
    { v: 1, feedVersion: ds.meta.feedVersion, counties: REGION_COUNTIES, routeIds: [] }])('saves every statewide bus response whole with no usable region file (D84, %j)', async region => {
    const h = await service(true, true, true, region); await h.poll();
    // D84: bus alerts are saved whole too, alongside both bus feeds.
    for (const feed of ['getVehiclePositions', 'getTripUpdates', 'getAlerts']) {
      const busKey = [...h.objects.keys()].find(k => k.includes(`/${feed}/`) && k.endsWith('.pb.gz'))!;
      const sent = binaryFeed([{ id: 'synthetic', ...(feed === 'getVehiclePositions' ? { vehicle: vehicle() } : { tripUpdate: update() }) }]);
      expect(new Uint8Array(gunzipSync(h.objects.get(busKey)!))).toEqual(new Uint8Array(sent));
    }
    const railKey = [...h.objects.keys()].find(k => k.includes('/rail-getVehiclePositions/') && k.endsWith('.pb.gz'))!;
    expect(new Uint8Array(gunzipSync(h.objects.get(railKey)!))).toEqual(original());
    expect((await h.health()).rawArchive).toMatchObject({ busRegion: 'statewide' });
    expect((await h.health()).rawArchive.reason).not.toBe('region-unavailable');
    expect([...h.objects.keys()].some(k => k.includes('/rail-getAlerts/') && k.endsWith('.pb.gz'))).toBe(true);
    const normal = await service(); await normal.poll();
    const history = (db: DatabaseSync) => db.prepare('SELECT body FROM dale_history_batches ORDER BY attempt').all();
    expect(history(h.db).length).toBeGreaterThan(0);
    expect(history(h.db)).toEqual(history(normal.db));
    const savedFeed = (h.saved.get('state-v1') as { vehicles: unknown; updates: unknown });
    const normalFeed = (normal.saved.get('state-v1') as { vehicles: unknown; updates: unknown });
    expect(savedFeed.vehicles).toEqual(normalFeed.vehicles);
    expect(savedFeed.updates).toEqual(normalFeed.updates);
  });
  it('saves one RailData bundle per poll beside the GTFS-RT feeds when RAILDATA_RAW is on (D84)', async () => {
    const h = await service(true, true, true, null, undefined, true); await h.poll();
    const key = [...h.objects.keys()].find(k => k.includes('/raildata-poll/') && k.endsWith('.json.gz'))!;
    const saved = JSON.parse(new TextDecoder().decode(gunzipSync(h.objects.get(key)!)));
    expect(saved.responses.map((r: { method: string }) => r.method)).toEqual(['getStationMSG', 'getTrainSchedule', 'getVehicleData']);
    expect(saved.responses.every((r: { status: string; text: string }) => r.status === 'ok' && JSON.parse(r.text).synthetic)).toBe(true);
    for (const feed of ['raildata-getStationList', 'raildata-getStationSchedule', 'getVehiclePositions', 'rail-getVehiclePositions'])
      expect([...h.objects.keys()].some(k => k.includes(`/${feed}/`))).toBe(true);
    expect((await h.health()).rawArchive.reason).toBe('ready');
  });
  it('makes no RailData calls while raw saving itself is off, even with RAILDATA_RAW on', async () => {
    const h = await service(true, true, false, null, undefined, true); await h.poll();
    expect(h.urls.some(u => u.includes('/TrainData/'))).toBe(false);
  });
  it('saves one BUSDV2 bundle per poll and each daily list with its mode when BUSDV_RAW is on (D84)', async () => {
    const h = await service(true, true, true, null, undefined, false, true); await h.poll();
    const key = [...h.objects.keys()].find(k => k.includes('/busdv-poll/') && k.endsWith('.json.gz'))!;
    const saved = JSON.parse(new TextDecoder().decode(gunzipSync(h.objects.get(key)!)));
    const methods = new Set(saved.responses.map((r: { method: string }) => r.method));
    // Until the first stop list arrives, the board falls back to the Port Authority Bus Terminal.
    expect(methods).toEqual(new Set(['getVehicleLocations', 'getBusDV']));
    // BUS plus one light rail mode a poll, NLR first (Control Center, Dec 1).
    expect(saved.responses.filter((r: { method: string }) => r.method === 'getVehicleLocations').map((r: { mode: string }) => r.mode)).toEqual(['BUS', 'NLR']);
    expect(saved.responses.every((r: { status: string; text: string }) => r.status === 'ok' && JSON.parse(r.text).synthetic)).toBe(true);
    const labels = (feed: string) => [...h.objects.keys()].filter(k => k.includes(`/${feed}/`) && k.endsWith('.manifest.json'))
      .map(k => JSON.parse(new TextDecoder().decode(h.objects.get(k))).label).sort();
    expect(labels('busdv-getLocations')).toEqual(['BUS', 'HBLR', 'NLR', 'RL']);
    expect(labels('busdv-getBusRoutes')).toEqual(['BUS', 'HBLR', 'NLR', 'RL']);
    // The second poll reads the boards of the stops the first poll's list found.
    h.time(NOW + 45_000); await h.poll();
    const boards = [...h.objects.keys()].filter(k => k.includes('/busdv-poll/') && k.endsWith('.json.gz') && k !== key)
      .flatMap(k => JSON.parse(new TextDecoder().decode(gunzipSync(h.objects.get(k)!))).responses).filter((r: { method: string }) => r.method === 'getBusDV');
    expect(boards.length).toBeGreaterThan(0);
    expect(boards.every((r: { stop: string }) => ['S001', 'S002'].includes(r.stop))).toBe(true);
    expect([...h.objects.keys()].some(k => k.includes('/getVehiclePositions/'))).toBe(true);
    expect((await h.health()).rawArchive.reason).toBe('ready');
    // The status page carries the coverage field; these synthetic answers are not vehicle lists, so it stays empty.
    expect((await h.health()).busDvCoverage).toBeNull();
    // BUSDV2's own token is private state and never in a saved object.
    for (const bytes of h.objects.values()) expect(new TextDecoder().decode(bytes.byteLength > 2 && bytes[0] === 0x1f ? gunzipSync(bytes) : bytes)).not.toContain('synthetic-token');
  });
  it('makes no BUSDV2 calls while raw saving itself is off, even with BUSDV_RAW on', async () => {
    const h = await service(true, true, false, null, undefined, false, true); await h.poll();
    expect(h.urls.some(u => u.includes('/BUSDV2/'))).toBe(false);
  });
  it('saves one crossings and incidents bundle per minute when TRAFFIC_RAW is on, exactly as sent', async () => {
    const h = await service(true, true, true, null, undefined, false, false, true); await h.poll();
    const bundles = () => [...h.objects.keys()].filter(k => k.includes('/traffic-poll/') && k.endsWith('.json.gz'));
    expect(bundles()).toHaveLength(1);
    const saved = JSON.parse(new TextDecoder().decode(gunzipSync(h.objects.get(bundles()[0]!)!)));
    expect(saved.responses.map((r: { source: string; status: string }) => `${r.source}:${r.status}`)).toEqual(dueSources(Math.floor(NOW / 60_000) * 60_000).map(s => `${s}:ok`));
    expect(saved.slot).toBe(new Date(Math.floor(NOW / 60_000) * 60_000).toISOString().slice(0, 16) + 'Z');
    // Saved exactly as sent, staff name included (Jeff, Nov 26, 2026: "Keep exact").
    expect(JSON.parse(saved.responses[1].text)).toEqual([{ synthetic: 'crossing', SentBy: 'Synthetic Staff' }]);
    expect(JSON.parse(saved.responses[0].text)).toEqual([{ synthetic: 'crossing', SentBy: 'Synthetic Staff' }]);
    expect(saved.responses[2].text).toContain('<rss');
    // A second poll in the same minute fetches nothing; the next minute fetches again.
    const calls = () => h.urls.filter(u => u.includes('panynj.gov') || u.includes('511nj.org') || u.includes('njtransit.com/rss')).length;
    const first = dueSources(Math.floor(NOW / 60_000) * 60_000).length, next = dueSources(Math.floor(NOW / 60_000) * 60_000 + 60_000).length;
    h.time(NOW + (60_000 - NOW % 60_000) - 1); await h.poll();
    expect(calls()).toBe(first);
    h.time(NOW + (60_000 - NOW % 60_000) + 30_000); await h.poll();
    expect(calls()).toBe(first + next); expect(bundles()).toHaveLength(2);
    expect((await h.health()).rawArchive.reason).toBe('ready');
  });
  it('makes no crossings or incidents calls while raw saving itself is off, even with TRAFFIC_RAW on', async () => {
    const h = await service(true, true, false, null, undefined, false, false, true); await h.poll();
    expect(h.urls.some(u => u.includes('panynj.gov') || u.includes('511nj.org') || u.includes('njtransit.com/rss'))).toBe(false);
  });
  it('serves the crossing forecast through the normal router, with no query, and nothing but totals', async () => {
    const h = await service(true, false, true, null, undefined, false, false, true, true);
    const router = createRouter(ds);
    const read = (query = '', method = 'GET', version = 'v2') =>
      router.fetch(new Request(`https://test/${version}/crossing-forecast${query}`, { method, headers: { origin: 'https://jwchr.github.io' } }), h.env);
    const response = await read();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=1800');
    const body = await response.json() as ForecastResponse;
    expect(Object.keys(body).sort()).toEqual(['at', 'crossings', 'dates', 'from', 'to', 'v']);
    expect(body.v).toBe(2);
    // An app from before Dec 28, 2026 still gets its half hours.
    const old = await (await read('', 'GET', 'v1')).json() as ForecastResponse;
    expect(old).toMatchObject({ v: 1, from: body.from, to: body.to });
    expect(Object.keys(old.crossings)).toEqual(Object.keys(body.crossings));
    for (const [key, week] of Object.entries(body.crossings)) expect(old.crossings[key as CrossingKey]!.map(day => [day.length, day[34]])).toEqual(week.map(day => [48, day[17 * 12]]));
    expect((await read('?day=1', 'GET', 'v1')).status).toBe(400);
    expect((await read('?day=1')).status).toBe(400);
    expect((await read('', 'POST')).status).toBe(405);
    expect(h.urls).toEqual([]);
  });
  it('serves /v1/latest through the normal router from memory, without fetching or reading the archive', async () => {
    const h = await service(true, false, true, null, undefined, false, false, true, true);
    const router = createRouter(ds);
    const read = (query = '', method = 'GET', origin = 'https://jwchr.github.io') =>
      router.fetch(new Request('https://test/v1/latest' + query, { method, headers: { origin } }), h.env);
    const packet = async () => (await read()).json() as Promise<LatestResponse>;
    const initial = await packet();
    const source = (body: LatestResponse) => body.sources.find(feed => feed.name === 'crossingTimes');
    expect(h.urls).toEqual([]);
    expect(initial).toMatchObject({ v: 1, at: NOW });
    expect(new Set(initial.sources.map(feed => feed.group))).toEqual(new Set(LATEST_GROUPS));
    expect(initial.sources).toHaveLength(Object.keys(TRAFFIC_SOURCES).length + 1 + ROTATION.filter(feed => feed.kind !== 'gridData').length);
    expect(initial.sources.every(feed => feed.agency && feed.receivedAt === undefined && feed.items.length === 0)).toBe(true);

    h.crossings(() => Response.json([{ crossingDisplayName: 'Sample Tunnel', routeTravelTime: 12, SentBy: 'Synthetic Staff' }]));
    await h.poll();
    expect(source(await packet())).toEqual({ name: 'crossingTimes', group: 'crossings', agency: 'Port Authority', receivedAt: NOW,
      items: [{ crossingDisplayName: 'Sample Tunnel', routeTravelTime: 12 }] });
    expect((await packet()).sources.find(feed => feed.name === 'nws-alerts')).toMatchObject({ receivedAt: NOW, items: [] });
    h.crossings(() => new Response(null, { status: 503 }));
    h.time(NOW + 60_000);
    await h.poll();
    const fetchCount = h.urls.length, bucketCalls = h.calls.length;
    const saved = structuredClone(h.saved);
    const response = await read();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=30');
    expect(response.headers.get('access-control-allow-origin')).toBe('https://jwchr.github.io');
    expect(source(await response.json() as LatestResponse)).toMatchObject({ receivedAt: NOW, failedAt: NOW + 60_000,
      lastFailure: 'http-error', items: [{ crossingDisplayName: 'Sample Tunnel', routeTravelTime: 12 }] });
    for (const query of ['?too=many', '?', '?x=']) {
      const rejected = await read(query);
      expect(rejected.status).toBe(400);
      expect(rejected.headers.get('cache-control')).toBe('no-store');
    }
    expect((await read('', 'POST')).status).toBe(405);
    expect((await read('', 'GET', 'https://example.invalid')).status).toBe(403);
    expect(h.urls).toHaveLength(fetchCount);
    expect(h.calls).toHaveLength(bucketCalls);
    expect(h.saved).toEqual(saved);
    // A restart keeps the last saved copy with its own times, so the page shows its true age, not a blank page.
    // Each feed's last raw answer is saved when it changes, and rebuilt through the live parser after a restart.
    h.restart();
    expect(source(await packet())).toEqual({ name: 'crossingTimes', group: 'crossings', agency: 'Port Authority', receivedAt: NOW,
      failedAt: NOW + 60_000, lastFailure: 'http-error', items: [{ crossingDisplayName: 'Sample Tunnel', routeTravelTime: 12 }] });
    for (const minute of [2, 3, 4]) { h.time(NOW + minute * 60_000); await h.poll(); }
    expect((await packet()).sources.find(feed => feed.name === 'activeIncidents')?.receivedAt).toBe(NOW + 4 * 60_000);
    h.restart();
    // The same failure again is only re-saved every 10 minutes, so a restored time is at most 10 minutes too old.
    expect(source(await packet())).toMatchObject({ receivedAt: NOW, failedAt: NOW + 60_000, lastFailure: 'http-error',
      items: [{ crossingDisplayName: 'Sample Tunnel', routeTravelTime: 12 }] });
    expect((await packet()).sources.find(feed => feed.name === 'activeIncidents')?.receivedAt).toBe(NOW + 4 * 60_000);
    h.time(NOW + 11 * 60_000); await h.poll();
    h.restart();
    expect(source(await packet())).toMatchObject({ receivedAt: NOW, failedAt: NOW + 11 * 60_000, lastFailure: 'http-error' });
  });

  it('a Data page save that keeps failing for one feed does not make the other feeds save again (Neon on #530)', async () => {
    const h = await service(true, false, true, null, undefined, false, false, true, true);
    h.failPut('latest-raw:crossingTimes');
    await h.poll(); await new Promise(resolve => setTimeout(resolve, 0));
    const first = h.putKeys.filter(key => key.startsWith('latest-raw:'));
    expect(first.length).toBeGreaterThan(1);
    expect(first).toContain('latest-raw:crossingTimes');
    h.putKeys.length = 0;
    h.time(NOW + 60_000); await h.poll(); await new Promise(resolve => setTimeout(resolve, 0));
    // Feeds take turns, so the second run writes the newly polled feeds plus the one whose save failed, never the stored ones again.
    const second = h.putKeys.filter(key => key.startsWith('latest-raw:'));
    expect(second).toContain('latest-raw:crossingTimes');
    expect(second.filter(key => first.includes(key))).toEqual(['latest-raw:crossingTimes']);
    expect(h.saved.has('latest-raw:crossingTimes')).toBe(false);
  });
  it('saves one National Weather Service bundle per minute when WEATHER_RAW is on, after the crossings', async () => {
    const h = await service(true, true, true, null, undefined, false, false, true, true); await h.poll();
    const bundles = () => [...h.objects.keys()].filter(k => k.includes('/weather-poll/') && k.endsWith('.json.gz'));
    expect(bundles()).toHaveLength(1);
    const saved = JSON.parse(new TextDecoder().decode(gunzipSync(h.objects.get(bundles()[0]!)!)));
    expect(saved.responses.map((r: { kind: string; id: string; status: string }) => `${r.kind}:${r.id}:${r.status}`))
      .toEqual(['alerts:NJ,NY:ok', 'observation:KACY:ok', 'observation:KBLM:ok', 'observation:KCDW:ok']);
    // The same alert list marks its quarter hour, 7:15 AM, as watched for storm warnings (G7).
    const watched = h.db.prepare('SELECT date,body FROM dale_weather_days').all() as { date: string; body: string }[];
    expect(watched.map(row => [row.date, (JSON.parse(row.body) as { quarters: string }).quarters.indexOf('1')])).toEqual([['20261104', 9]]);
    // Weather starts only after the last crossings request.
    const lastTraffic = h.urls.map(u => u.includes('511nj.org')).lastIndexOf(true), firstWeather = h.urls.findIndex(u => u.includes('api.weather.gov'));
    expect(firstWeather).toBeGreaterThan(lastTraffic);
    const calls = () => h.urls.filter(u => u.includes('api.weather.gov')).length;
    h.time(NOW + (60_000 - NOW % 60_000) - 1); await h.poll();
    expect(calls()).toBe(4);
    h.time(NOW + (60_000 - NOW % 60_000) + 30_000); await h.poll();
    expect(calls()).toBe(8); expect(bundles()).toHaveLength(2);
    expect(h.urls.filter(u => u.includes('api.weather.gov')).slice(4)).toContain('https://api.weather.gov/stations/KEWR/observations/latest');
  });
  it('makes no weather calls while raw saving itself is off, even with WEATHER_RAW on', async () => {
    const h = await service(true, true, false, null, undefined, false, false, false, true); await h.poll();
    expect(h.urls.some(u => u.includes('api.weather.gov'))).toBe(false);
  });
  it('counts bus protobuf decode failure without interrupting the other feed or rail', async () => {
    const h = await service(); h.malformed('getVehiclePositions'); await h.poll();
    const raw = (await h.health()).rawArchive;
    // A bad answer from the source is a source error, not a lost save (Jeff, Nov 30, 2026).
    expect(raw.failures).toBe(0);
    expect(raw.sourceErrors).toBe(1);
    expect(raw.hoursUTC[0].events.getVehiclePositions['invalid-response']).toBe(1);
    expect(raw.hoursUTC[0].feeds.getVehiclePositions).toBeUndefined();
    expect(raw.hoursUTC[0].feeds.getTripUpdates.count).toBe(1);
    expect(raw.hoursUTC[0].feeds['rail-getVehiclePositions'].count).toBe(1);
    expect([...h.objects.keys()].some(k => k.includes('/getVehiclePositions/'))).toBe(false);
  });
  it('checks original secret echoes even in discarded bus entities and drops alerts', async () => {
    const entities = [{ id: 'keep', vehicle: vehicle() },
      { id: 'synthetic-password', vehicle: vehicle({ trip: { routeId: '99' } }) },
      { id: 'alert', alert: {}, vehicle: vehicle() }];
    const h = await service(true, true, true, regionAsset, entities); await h.poll();
    expect([...h.objects.keys()].some(k => /\/get(VehiclePositions|TripUpdates)\//.test(k))).toBe(false);
    expect((await h.health()).rawArchive.blockedSecrets).toBe(2);
  });
  it('saves all three rail protobuf originals every 30 seconds, including after eviction, using one cached token', async () => {
    const h = await service(); await h.poll();
    expect(h.railCalls).toBe(3);
    const railKey = [...h.objects.keys()].find(k => k.includes('/rail-getVehiclePositions/') && k.endsWith('.pb.gz'))!;
    expect(new Uint8Array(gunzipSync(h.objects.get(railKey)!))).toEqual(original());
    expect(railKey).toBe(`raw/v1/${new Date(NOW).toISOString().slice(0, 10)}/rail-getVehiclePositions/${NOW}-${sha(original())}.pb.gz`);
    h.restart(); h.time(NOW + 30_000); await h.poll(); expect(h.railCalls).toBe(6);
    h.time(NOW + 60_000); await h.poll(); expect(h.railCalls).toBe(9);
    expect(h.urls.filter(url => url.endsWith('/getToken'))).toHaveLength(1);
    const feeds = (await h.health()).rawArchive.hoursUTC[0].feeds;
    for (const feed of ['getVehiclePositions', 'getTripUpdates', 'rail-getVehiclePositions', 'rail-getTripUpdates', 'rail-getAlerts']) expect(feeds[feed].count).toBe(3);
    expect(JSON.stringify(await h.health())).not.toContain('synthetic');
    expect(h.urls.some(url => url.includes('/TrainData/'))).toBe(false);
  });
  it('tries statewide rail again an hour after a budget stop, even when nothing else clears it (audit DL-006)', async () => {
    const h = await service(); h.failAuth(); await h.poll(); expect(h.railCalls).toBe(3);
    const state = h.saved.get('state-v1') as { rawArchive: RawArchiveState };
    state.rawArchive.reason = 'free-storage-budget'; state.rawArchive.budgetAt = NOW + 30_000;
    h.restart(); h.time(NOW + 60_000); await h.poll(); expect(h.railCalls).toBe(3);
    h.restart(); h.time(NOW + 30_000 + 3_600_000); await h.poll(); expect(h.railCalls).toBe(6);
  });
  it('the hourly retry after a budget stop also polls traffic and weather in the same poll (Neon DEEP Nov 26)', async () => {
    const h = await service(true, true, true, null, undefined, false, false, true, true); h.failAuth(); await h.poll();
    const state = h.saved.get('state-v1') as { rawArchive: RawArchiveState };
    state.rawArchive.reason = 'free-storage-budget'; state.rawArchive.budgetAt = NOW + 30_000;
    const traffic = () => h.urls.filter(u => u.includes('panynj.gov')).length, weather = () => h.urls.filter(u => u.includes('api.weather.gov')).length;
    const before = [traffic(), weather()];
    h.restart(); h.time(NOW + 30_000 + 3_600_000); await h.poll();
    expect(h.railCalls).toBe(6);
    expect(traffic()).toBeGreaterThan(before[0]!); expect(weather()).toBeGreaterThan(before[1]!);
  });
  it('waits another hour when the rail retry after a budget stop fails before saving anything (Neon Nov24 d, #278)', async () => {
    const h = await service(); h.failAuth(); await h.poll(); expect(h.railCalls).toBe(3);
    const state = h.saved.get('state-v1') as { rawArchive: RawArchiveState };
    state.rawArchive.reason = 'free-storage-budget'; state.rawArchive.budgetAt = NOW + 30_000;
    h.failRail(); h.restart(); h.time(NOW + 30_000 + 3_600_000); await h.poll(); expect(h.railCalls).toBe(6);
    h.time(NOW + 90_000 + 3_600_000); await h.poll(); expect(h.railCalls).toBe(6);
    h.time(NOW + 30_000 + 7_200_000); await h.poll(); expect(h.railCalls).toBe(9);
  });
  it('bus refusals during a budget stop do not push back the hourly rail retry (CodeRabbit, #278)', async () => {
    const h = await service(); await h.poll(); expect(h.railCalls).toBe(3);
    const state = h.saved.get('state-v1') as { rawArchive: RawArchiveState };
    state.rawArchive.reason = 'free-storage-budget'; state.rawArchive.budgetAt = NOW + 30_000; state.rawArchive.credit.bytes = 0;
    const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_archive_meta').get()!.body));
    meta.reservedBytes = 998_500_000_000; h.db.prepare('UPDATE dale_archive_meta SET body=?').run(JSON.stringify(meta));
    // Each poll's new bus originals are refused at the byte stop; rail stays paused.
    h.restart(); h.time(NOW + 60_000); await h.poll(); expect(h.railCalls).toBe(3);
    h.time(NOW + 1_800_000); await h.poll(); expect(h.railCalls).toBe(3);
    expect((await h.health()).rawArchive.reason).toBe('free-storage-budget');
    // One hour after the stop began, rail tries once, then waits another hour.
    h.time(NOW + 30_000 + 3_600_000); await h.poll(); expect(h.railCalls).toBe(6);
    h.time(NOW + 60_000 + 3_600_000); await h.poll(); expect(h.railCalls).toBe(6);
  });
  it('keeps trip updates and rail when vehicle positions fail upstream', async () => {
    const h = await service(); h.failBus(); await h.poll();
    const feeds = (await h.health()).rawArchive.hoursUTC[0].feeds;
    expect(feeds.getVehiclePositions).toBeUndefined(); expect(feeds.getTripUpdates.count).toBe(1); expect(feeds['rail-getVehiclePositions'].count).toBe(1);
  });
  it.each([
    ['Invalid token.', 'access-denied'],
    ['Daily usage limit:40000.', 'rate-limited'],
    ['Synthetic upstream error.', 'invalid-response'],
  ])('handles bus HTTP-200 JSON error %s without saving it or replacing live data', async (message, code) => {
    const h = await service(true, false, true, null);
    const feeds = ['getVehiclePositions', 'getTripUpdates'] as const;
    await h.poll();
    const state = () => h.saved.get('state-v1') as { token?: unknown; vehicles: unknown; updates: unknown; failures: Record<string, { code: string }> };
    const before = state();
    const busObjects = () => [...h.objects.keys()].filter(key => feeds.some(feed => key.includes(`/${feed}/`)));
    const keys = busObjects();
    expect(keys.length).toBeGreaterThan(0);
    for (const feed of feeds) h.jsonErrors.set(feed, message);
    h.time(NOW + 30_000); await h.poll();
    expect(busObjects()).toEqual(keys);
    const ledger = (await h.health()).rawArchive.hoursUTC[0];
    for (const feed of feeds) {
      expect(ledger.events[feed]).toEqual({ [code]: 1 });
      expect(ledger.feeds[feed].count).toBe(1);
    }
    const after = state();
    expect(after.failures.vehicles?.code).toBe(code);
    expect(after.failures.updates?.code).toBe(code);
    expect(after.vehicles).toMatchObject(before.vehicles as object);
    expect(after.updates).toMatchObject(before.updates as object);
    expect(after.token).toEqual(code === 'access-denied' ? undefined : before.token);
  });
  it('classifies a bus alerts HTTP-200 token denial without touching live buses or the shared token', async () => {
    const h = await service(true, false, true, null);
    h.jsonErrors.set('getAlerts', 'Invalid token.');
    await h.poll();
    const ledger = (await h.health()).rawArchive.hoursUTC[0];
    expect(ledger.events.getAlerts).toEqual({ 'access-denied': 1 });
    expect(ledger.feeds.getAlerts).toBeUndefined();
    expect((h.saved.get('state-v1') as { token?: unknown }).token).toBeDefined();
    expect(await (await h.read(readLive)).json()).toMatchObject({ vehicles: { state: 'ok' }, updates: { state: 'ok' } });
  });
  it('a failed statewide bus alerts call is counted and never touches live buses or the shared token (D84)', async () => {
    const h = await service(true, true, true, null); h.oversized('getAlerts'); await h.poll();
    const raw = (await h.health()).rawArchive;
    expect(raw.hoursUTC[0].events.getAlerts['response-too-large']).toBe(1);
    expect(raw.hoursUTC[0].feeds.getVehiclePositions.count).toBe(1);
    expect(raw.hoursUTC[0].feeds.getTripUpdates.count).toBe(1);
    expect((h.saved.get('state-v1') as { token?: unknown }).token).toBeDefined();
    expect((h.saved.get('state-v1') as { vehicles: { feed: { state: string } } }).vehicles.feed.state).not.toBe('unavailable');
  });
  it('live buses reserve first: alerts are skipped and counted when only the bus feeds still fit (Neon Nov26 e, #301)', async () => {
    const h = await service(true, true, true, null); await h.poll();
    const state = h.saved.get('state-v1') as { busBudget: RequestBudget }, at = NOW + 45_000;
    // Leave exactly two requests in the rolling day: enough for both bus feeds, not for alerts.
    while (reserveRequests(structuredClone(state.busBudget), 3, at)) reserveRequests(state.busBudget, 1, at);
    h.saved.set('state-v1', state); h.restart(); h.time(at); await h.poll();
    const raw = (await h.health()).rawArchive;
    expect(raw.hoursUTC[0].feeds.getVehiclePositions.count).toBe(2);
    expect(raw.hoursUTC[0].feeds.getTripUpdates.count).toBe(2);
    expect(raw.hoursUTC[0].feeds.getAlerts.count).toBe(1);
    expect(raw.hoursUTC[0].events.getAlerts['request-ceiling']).toBe(1);
  });
  it('keeps both complete bus feeds when statewide rail fails upstream', async () => {
    const h = await service(); h.failRail(); await h.poll();
    const feeds = (await h.health()).rawArchive.hoursUTC[0].feeds;
    expect(feeds.getVehiclePositions.count).toBe(1); expect(feeds.getTripUpdates.count).toBe(1);
    expect(feeds['rail-getVehiclePositions']).toBeUndefined(); expect(feeds['rail-getTripUpdates']).toBeUndefined();
  });
  it('saves both rail feeds even when bus authentication fails', async () => {
    const h = await service(); h.failAuth(); await h.poll();
    const feeds = (await h.health()).rawArchive.hoursUTC[0].feeds;
    expect(feeds.getVehiclePositions).toBeUndefined(); expect(feeds.getTripUpdates).toBeUndefined();
    expect(feeds['rail-getVehiclePositions'].count).toBe(1); expect(feeds['rail-getTripUpdates'].count).toBe(1);
  });
  it('reserves no bus requests during auth cooldown and records each skipped feed across restart', async () => {
    const h = await service(true, false); h.failAuth(); await h.poll();
    const budget = () => (h.saved.get('state-v1') as { busBudget: { hours: Record<string, number> } }).busBudget;
    const first = structuredClone(budget());
    expect(Object.values(first.hours)).toEqual([3]);
    for (const at of [NOW + 30_000, NOW + 60_000]) { h.restart(); h.time(at); await h.poll(); }
    expect(budget()).toEqual(first);
    expect(h.urls).toHaveLength(1);
    const ledger = (await h.health()).rawArchive.hoursUTC[0];
    for (const feed of ['getVehiclePositions', 'getTripUpdates']) {
      expect(ledger.events[feed]).toEqual({ 'access-denied': 1, 'authentication-cooldown': 2 });
      expect(ledger.feeds[feed]).toBeUndefined();
    }
    h.time(NOW + 3600_000); await h.poll();
    expect(Object.values(budget().hours).reduce((sum, n) => sum + n, 0)).toBe(6);
    expect(h.urls).toHaveLength(2);
  });
  it('reports a rail token-save SQL budget failure without mislabeling the agency ceiling', async () => {
    const reserve = HistoryJournal.prototype.reserveRawWrites;
    vi.spyOn(HistoryJournal.prototype, 'reserveRawWrites').mockImplementation(function (this: HistoryJournal, units, now) {
      return units === 3 ? false : reserve.call(this, units, now);
    });
    const h = await service(); await h.poll();
    expect(h.urls.filter(url => url.endsWith('/getToken'))).toHaveLength(1);
    expect(h.railCalls).toBe(0);
    expect((h.saved.get('state-v1') as { railGtfsrt: { reason: string } }).railGtfsrt.reason).toBe('sql-write-budget');
    const ledger = (await h.health()).rawArchive.hoursUTC[0];
    for (const feed of ['rail-getVehiclePositions', 'rail-getTripUpdates']) expect(ledger.events[feed]).toEqual({ 'sql-write-budget': 1 });
    expect(ledger.feeds.getVehiclePositions.count).toBe(1);
  });
  it.each(['token-limit', 'configuration-missing'])('records rail prepare %s for both skipped feeds', async code => {
    const h = await service(); await h.poll();
    const state = h.saved.get('state-v1') as { railGtfsrt: { token?: unknown; mints: number[] } };
    state.railGtfsrt.token = undefined;
    if (code === 'token-limit') state.railGtfsrt.mints = [NOW];
    else h.env.NJT_API_USERNAME = '';
    const before = h.urls.length;
    h.restart(); h.time(NOW + 30_000); await h.poll();
    expect(h.urls.slice(before).filter(url => url.includes('/GTFSRT/'))).toHaveLength(0);
    const ledger = (await h.health()).rawArchive.hoursUTC[0];
    for (const feed of ['rail-getVehiclePositions', 'rail-getTripUpdates']) expect(ledger.events[feed]).toEqual({ [code]: 1 });
    expect(ledger.feeds.getVehiclePositions.count).toBe(2);
  });
  it('saves no bus or rail original while RAW_ARCHIVE is absent, and keeps corridor history and live buses', async () => {
    const h = await service(true, true, false); await h.poll();
    expect(h.railCalls).toBe(0); expect(h.urls.some(url => url.includes('/GTFSRT/'))).toBe(false);
    expect([...h.objects.keys()].some(key => key.startsWith('raw/'))).toBe(false);
    const health = await h.health();
    expect(health.rawArchive).toBeUndefined();
    expect(health.enabled).toBe(true);
    expect(h.urls.filter(url => url.endsWith('/getVehiclePositions'))).toHaveLength(1);
  });
  it('turned off, finishes its open hourly ledger without saving or fetching anything new', async () => {
    const h = await service(); await h.poll();
    const rawKeys = () => [...h.objects.keys()].filter(key => key.startsWith('raw/') && key.endsWith('.pb.gz')).length;
    const saved = rawKeys(), railCalls = h.railCalls;
    expect((await h.health()).rawArchive.hoursUTC).toHaveLength(1);
    (h.env as { RAW_ARCHIVE?: string }).RAW_ARCHIVE = undefined; h.restart();
    h.time(NOW + 3600_000); await h.poll();
    expect(rawKeys()).toBe(saved); expect(h.railCalls).toBe(railCalls);
    expect([...h.objects.keys()].filter(key => key.startsWith('raw/') && key.includes('ledger'))).toHaveLength(1);
    expect((await h.health()).rawArchive).toMatchObject({ saving: false, pending: 0, hoursUTC: [{ hour: new Date(NOW).toISOString().slice(0, 13) }] });
    h.restart(); h.time(NOW + 3630_000); await h.poll();
    expect((await h.health()).rawArchive).toBeUndefined(); expect(rawKeys()).toBe(saved);
  });
  it('leaves rail off when the flag is absent and continues bus raw saving', async () => {
    const h = await service(true, false); await h.poll();
    expect(h.railCalls).toBe(0); expect(h.urls.some(url => url.includes('/GTFSRT/'))).toBe(false);
    expect((await h.health()).rawArchive.hoursUTC[0].feeds.getVehiclePositions.count).toBe(1);
  });
  it.each(['getVehiclePositions', 'rail-getVehiclePositions'])('counts an oversized %s stream in the durable hourly ledger without saving a partial original', async feed => {
    const h = await service(); h.oversized(feed); await h.poll();
    let health = (await h.health()).rawArchive;
    expect(health.hoursUTC[0].events[feed]['response-too-large']).toBe(1);
    expect(health.hoursUTC[0].feeds[feed]).toBeUndefined();
    expect([...h.objects.keys()].some(key => key.includes(`/${feed}/`))).toBe(false);
    h.restart(); h.time(NOW + 3600_000); await h.poll();
    const key = [...h.objects.keys()].find(key => key.includes('/ledgers/'))!;
    const ledger = JSON.parse(new TextDecoder().decode(h.objects.get(key)));
    expect(ledger.events[feed]['response-too-large']).toBe(1);
    expect(ledger.feeds[feed]).toBeUndefined();
    health = (await h.health()).rawArchive;
    expect(health.hoursUTC[0].events[feed]['response-too-large']).toBe(1);
  });
  it.each(['getVehiclePositions', 'rail-getVehiclePositions'])('preserves a complete %s response above the former 8 MB limit', async feed => {
    const h = await service(); h.large(feed); await h.poll();
    const key = [...h.objects.keys()].find(key => key.includes(`/${feed}/`) && key.endsWith('.pb.gz'))!;
    const size = gunzipSync(h.objects.get(key)!).byteLength;
    expect(size).toBeGreaterThan(9 * 1024 * 1024);
    expect((await h.health()).rawArchive.hoursUTC[0].feeds[feed].rawBytes).toBe(size);
  });
  it.each(['bus', 'rail'])('enforces the %s API ceiling across restart while the other API still saves', async api => {
    const h = await service(); await h.poll();
    const saved = h.saved.get('state-v1') as { busBudget: { hours: Record<string, number> }; railGtfsrt: { budget: { hours: Record<string, number> } } };
    const budget = api === 'bus' ? saved.busBudget : saved.railGtfsrt.budget;
    budget.hours = { [Math.floor(NOW / 3600_000)]: 40_000 };
    const before = h.urls.length;
    h.restart(); h.time(NOW + 30_000); await h.poll();
    const urls = h.urls.slice(before);
    expect(urls.filter(url => api === 'bus' ? url.includes('/GTFSG2/') : url.includes('/GTFSRT/'))).toHaveLength(0);
    expect(urls.filter(url => api === 'bus' ? url.includes('/GTFSRT/') : url.includes('/GTFSG2/'))).toHaveLength(api === 'bus' ? 3 : 2);
    const ledger = (await h.health()).rawArchive.hoursUTC[0];
    for (const feed of api === 'bus' ? ['getVehiclePositions', 'getTripUpdates'] : ['rail-getVehiclePositions', 'rail-getTripUpdates'])
      expect(ledger.events[feed]).toEqual({ 'request-ceiling': 1 });
    const feeds = ledger.feeds;
    expect(feeds[api === 'bus' ? 'rail-getVehiclePositions' : 'getVehiclePositions'].count).toBe(2);
  });
  describe('bus positions every 15 seconds (Jeff, Nov 27, 2026: "Yes, every 15 s")', () => {
    const bus = (h: { urls: string[] }, feed: string) => h.urls.filter(url => url.includes('/GTFSG2/') && url.endsWith(`/${feed}`)).length;
    it('counts a halfway HTTP-200 JSON denial without saving it or dropping the live token', async () => {
      const h = await service(true, false, true, null); await h.alarm();
      h.jsonErrors.set('getVehiclePositions', 'Invalid token.');
      h.time(NOW + 15_000); await h.alarm();
      expect(bus(h, 'getVehiclePositions')).toBe(2);
      const ledger = (await h.health()).rawArchive.hoursUTC[0];
      expect(ledger.feeds.getVehiclePositions.count).toBe(1);
      expect(ledger.events.getVehiclePositions).toEqual({ 'access-denied': 1 });
      expect((h.saved.get('state-v1') as { token?: unknown }).token).toBeDefined();
    });
    it.each([['statewide', null], ['region file', regionAsset]])('saves one extra positions answer halfway between polls (%s)', async (_label, region) => {
      const h = await service(true, false, true, region);
      await h.alarm();
      expect(bus(h, 'getVehiclePositions')).toBe(1); expect(h.alarmAt).toBe(NOW + 15_000);
      const budget = () => Object.values((h.saved.get('state-v1') as { busBudget: { hours: Record<string, number> } }).busBudget.hours).reduce((a, b) => a + b, 0);
      const before = budget();
      h.time(NOW + 15_000); await h.alarm();
      // Positions only, no login, counted against the bus request ceiling, and the history run keeps its time.
      expect(bus(h, 'getVehiclePositions')).toBe(2); expect(bus(h, 'getTripUpdates')).toBe(1);
      expect(bus(h, 'authenticateUser')).toBe(1); expect(budget()).toBe(before + 1);
      expect(h.alarmAt).toBe(NOW + 30_000);
      h.time(NOW + 30_000); await h.alarm();
      expect(bus(h, 'getVehiclePositions')).toBe(3); expect(bus(h, 'getTripUpdates')).toBe(2); expect(h.alarmAt).toBe(NOW + 45_000);
      const feeds = (await h.health()).rawArchive.hoursUTC[0].feeds;
      expect(feeds.getVehiclePositions.count).toBe(3); expect(feeds.getTripUpdates.count).toBe(2);
      expect(h.objects.size).toBeGreaterThan(0);
    });
    it('wakes for the halfway answer on a whole millisecond, never just before it is due (Neon on #591)', async () => {
      const h = await service(true, false, true, null);
      h.time(NOW + 501); await h.alarm();
      const polls = bus(h, 'getVehiclePositions');
      expect(h.alarmAt).toBe(NOW + 15_250);
      h.time(h.alarmAt!); await h.alarm();
      expect(bus(h, 'getVehiclePositions')).toBe(polls + 1);
    });
    it('the halfway wake runs no history work: no poll attempt or cleanup', async () => {
      const h = await service(true, false, true, null);
      await h.alarm();
      const attempt = (await h.health()).lastAttemptAt, prune = vi.spyOn(h.feed().journal, 'pruneVerified');
      h.time(NOW + 15_000); await h.alarm();
      expect(bus(h, 'getVehiclePositions')).toBe(2);
      expect((await h.health()).lastAttemptAt).toBe(attempt); expect(prune).not.toHaveBeenCalled();
      h.time(NOW + 30_000); await h.alarm();
      expect(prune).toHaveBeenCalledTimes(1);
    });
    it('never logs in: with no token the halfway answer is skipped once', async () => {
      const h = await service(true, false, true, null); h.failAuth();
      await h.alarm(); const before = h.urls.length;
      h.time(NOW + 15_000); await h.alarm();
      expect(h.urls.length).toBe(before); expect(h.alarmAt).toBe(NOW + 30_000);
    });
    it('never uses an expired token: the halfway answer waits for the next poll to log in', async () => {
      const h = await service(true, false, true, null); await h.alarm();
      (h.saved.get('state-v1') as { token: { expiresAt: number } }).token.expiresAt = NOW + 10_000;
      h.restart(); const before = h.urls.length;
      h.time(NOW + 15_000); await h.alarm();
      expect(h.urls.length).toBe(before); expect(h.alarmAt).toBe(NOW + 30_000);
    });
    it('is refused and counted at the bus request ceiling, and tried only once', async () => {
      const h = await service(true, false, true, null); await h.alarm();
      (h.saved.get('state-v1') as { busBudget: { hours: Record<string, number> } }).busBudget.hours = { [Math.floor(NOW / 3600_000)]: 40_000 };
      h.restart(); const before = h.urls.length;
      h.time(NOW + 15_000); await h.alarm();
      expect(h.urls.length).toBe(before); expect(h.alarmAt).toBe(NOW + 30_000);
      expect((await h.health()).rawArchive.hoursUTC[0].events.getVehiclePositions).toEqual({ 'request-ceiling': 1 });
    });
    it('leaves room for the next regular poll and keeps the refusal across restart (CodeRabbit on #327)', async () => {
      for (const [used, extra] of [[39_997, 0], [39_996, 1]] as const) {
        const h = await service(true, false, true, null); await h.alarm();
        (h.saved.get('state-v1') as { busBudget: { hours: Record<string, number> } }).busBudget.hours = { [Math.floor(NOW / 3600_000)]: used };
        h.restart(); h.time(NOW + 15_000); await h.alarm(); h.restart();
        expect(bus(h, 'getVehiclePositions')).toBe(1 + extra);
        expect((await h.health()).rawArchive.hoursUTC[0].events?.getVehiclePositions).toEqual(extra ? undefined : { 'request-ceiling': 1 });
      }
    });
    it('a slow halfway answer gives up before the next regular poll is due (CodeRabbit on #327)', async () => {
      const h = await service(true, false, true, null); await h.alarm(); h.hang();
      h.time(NOW + 27_000); const started = Date.now(); await h.alarm();
      expect(Date.now() - started).toBeLessThan(4_000);
      expect((await h.health()).rawArchive.hoursUTC[0].events.getVehiclePositions).toEqual({ 'timed-out': 1 });
    });
    it('a regular poll never captures while the halfway capture is still saving (Codex and CodeRabbit on #327)', async () => {
      const h = await service(true, false, true, null); await h.alarm();
      const archive = h.feed().rawArchive, original = archive.capture.bind(archive);
      let active = 0, most = 0, release!: () => void; const held = new Promise<void>(r => { release = r; });
      let first = true;
      archive.capture = async (...a: unknown[]) => {
        active++; most = Math.max(most, active);
        try { if (first) { first = false; await held; } return await original(...a); } finally { active--; }
      };
      h.time(NOW + 15_000); const mid = h.alarm();
      await new Promise(r => setTimeout(r, 20));
      h.time(NOW + 30_000); const demand = h.poll();
      await new Promise(r => setTimeout(r, 20));
      release(); await Promise.all([mid, demand]);
      expect(most).toBe(1); expect(bus(h, 'getVehiclePositions')).toBe(3);
    });
    it('a poll that starts while the halfway answer is still writing its mark waits for it (Neon Nov27 b)', async () => {
      const h = await service(true, false, true, null); await h.alarm();
      const archive = h.feed().rawArchive, original = archive.capture.bind(archive);
      let active = 0, most = 0, releaseCapture!: () => void, releasePut!: () => void;
      const capture = new Promise<void>(r => { releaseCapture = r; }), put = new Promise<void>(r => { releasePut = r; });
      let first = true;
      archive.capture = async (...a: unknown[]) => {
        active++; most = Math.max(most, active);
        try { if (first) { first = false; await capture; } return await original(...a); } finally { active--; }
      };
      h.holdNextPut(put);
      h.time(NOW + 15_000); const mid = h.alarm();
      await new Promise(r => setTimeout(r, 20));
      h.time(NOW + 30_000); const demand = h.poll();
      await new Promise(r => setTimeout(r, 20));
      releasePut(); await new Promise(r => setTimeout(r, 20));
      releaseCapture(); await Promise.all([mid, demand]);
      expect(most).toBe(1); expect(bus(h, 'getVehiclePositions')).toBe(3);
    });
    it('a restart never takes the halfway alarm for the history time, so a ride cannot start history early (Neon Nov27 b)', async () => {
      const h = await service(true, false, true, null); await h.alarm();
      expect(h.alarmAt).toBe(NOW + 15_000);
      h.restart();
      const object = h.feed() as unknown as { ready: Promise<void>; historyAt: number | null };
      await object.ready;
      expect(object.historyAt).not.toBe(NOW + 15_000);
    });
    it('a restart reads a late or clamped halfway alarm as halfway too, not as the history time (Neon Nov27 c)', async () => {
      const h = await service(true, false, true, null); await h.alarm();
      h.moveAlarm(NOW + 16_500); h.time(NOW + 15_500);
      h.restart();
      const object = h.feed() as unknown as { ready: Promise<void>; historyAt: number | null };
      await object.ready;
      expect(object.historyAt).toBe(NOW + 30_000);
    });
    it('a restart that reads the halfway alarm never moves the history run early', async () => {
      const h = await service(true, false, true, null); await h.alarm();
      h.restart(); h.time(NOW + 15_000); await h.alarm();
      expect(bus(h, 'getVehiclePositions')).toBe(2); expect(h.alarmAt).toBe(NOW + 30_000);
    });
    it('a late wake close to the next poll skips the halfway answer and leaves no alarm loop', async () => {
      const h = await service(true, false, true, null); await h.alarm();
      h.time(NOW + 28_500); await h.alarm();
      expect(bus(h, 'getVehiclePositions')).toBe(1); expect(h.alarmAt).toBe(NOW + 30_000);
    });
    describe('the nightly summary step gets its full time', () => {
      // The poll and the halfway answer each move the clock by the time they took; the step only records what it was given.
      async function timed(rawEnabled: boolean, pollMs: number, halfwayMs = 2_000) {
        const h = await service(true, false, rawEnabled, null), steps: [number, number][] = [];
        const feed = h.feed() as unknown as { ready: Promise<void>; archive: { flush(now: number): Promise<void> };
          trouble: unknown; midPositions(): Promise<void> };
        await feed.ready;
        feed.trouble = { step: async (now: number, left: number) => { steps.push([now - NOW, left]); } };
        const flush = feed.archive.flush.bind(feed.archive), mid = feed.midPositions.bind(feed);
        let pollAt = NOW;
        feed.archive.flush = async now => { await flush(now); h.time(pollAt + pollMs); };
        feed.midPositions = async () => { await mid(); h.time(pollAt + 15_000 + halfwayMs); };
        const wake = async (at: number) => { if (at % 30_000 === 0) pollAt = NOW + at; h.time(NOW + at); await h.alarm(); };
        return { h, steps, wake };
      }
      it('leaves the step to the halfway wake when a slow poll has too little time, on every poll', async () => {
        const { h, steps, wake } = await timed(true, 11_000);
        await wake(0);
        expect(steps).toEqual([]); expect(h.alarmAt).toBe(NOW + 15_000);
        await wake(15_000);
        expect(steps).toEqual([[17_000, 12_000]]); expect(h.alarmAt).toBe(NOW + 30_000);
        await wake(30_000); await wake(45_000);
        expect(steps).toEqual([[17_000, 12_000], [47_000, 12_000]]);
      });
      it('still runs the step after a quick poll, and on a halfway wake with less than a full step left', async () => {
        const { steps, wake } = await timed(true, 9_000, 11_000);
        await wake(0); await wake(15_000);
        expect(steps).toEqual([[9_000, 5_000], [26_000, 3_000]]);
      });
      it('runs the step after a slow poll when no halfway wake is coming', async () => {
        const { h, steps, wake } = await timed(false, 11_000);
        await wake(0);
        expect(h.alarmAt).toBe(NOW + 30_000); expect(steps).toEqual([[11_000, 18_000]]);
      });
      /** The late-bus redo under test: each step takes `ms`, and `more` says whether another can follow. */
      async function withRedo(countingSteps: number, ms: number, more = true, raw = true, pollMs = 11_000) {
        const t = await timed(raw, pollMs), redo: number[] = [];
        const feed = t.h.feed() as unknown as { trouble: unknown; backfill: unknown };
        let left = countingSteps;
        feed.trouble = { step: async (now: number) => { t.h.time(now + 1_000); return --left > 0; } };
        feed.backfill = { step: async (now: number) => { redo.push(now - NOW); t.h.time(now + ms); return more; } };
        return { ...t, redo };
      }
      it('gives the late-bus redo the time the counting left on a halfway wake, in whole steps that end before the next poll', async () => {
        const { redo, wake } = await withRedo(1, 3_000);
        await wake(0);
        expect(redo).toEqual([11_000]); // The one step every poll already took; no time is left after it.
        await wake(15_000);
        // The answer ends at 17 s and the counting at 18 s. The next poll is at 30 s, so a step may start until 24 s.
        expect(redo).toEqual([11_000, 18_000, 21_000, 24_000]);
      });
      it('takes at most four steps a wake with the counting, and one more only when the redo asks for it', async () => {
        const busy = await withRedo(3, 500); await busy.wake(0); busy.redo.length = 0; await busy.wake(15_000);
        expect(busy.redo).toHaveLength(1);
        const waiting = await withRedo(1, 500, false); await waiting.wake(0); waiting.redo.length = 0; await waiting.wake(15_000);
        expect(waiting.redo).toHaveLength(1);
        // With no halfway wake a poll has the time itself, and its own redo step counts: one, then one count, then two more.
        const poll = await withRedo(1, 500, true, false, 5_000); await poll.wake(0);
        expect(poll.redo).toEqual([5_000, 6_500, 7_000]);
      });
      it('skips the step when the halfway answer used more than half the interval', async () => {
        const { h, steps, wake } = await timed(true, 11_000, 15_001);
        await wake(0); await wake(15_000);
        expect(steps).toEqual([]); expect(h.alarmAt).not.toBeNull();
      });
    });
    it('does nothing extra while raw saving is off', async () => {
      const h = await service(true, false, false, null); await h.alarm();
      expect(h.alarmAt).toBe(NOW + 30_000);
    });
  });
  it('does not collect raw data or call rail when history collection is disabled', async () => {
    const h = await service(false); await h.poll();
    expect(h.objects.size).toBe(0); expect(h.railCalls).toBe(0); expect((await h.health()).rawArchive).toBeUndefined();
  });
});

describe('raw pack writer', () => {
  const start = Date.parse('2026-12-25T23:00:00Z'), minute = 60_000, end = start + 60 * minute;
  const day = '2026-12-25';
  const packed = (h: Awaited<ReturnType<typeof harness>>) => [...h.objects].filter(([key]) => key.endsWith('.pack'));
  const ledgerKeyAt = (at: number) => `raw/v1/${rawHour(at).slice(0, 10)}/ledgers/${rawHour(at).slice(11)}.json`;
  const ledger = (h: Awaited<ReturnType<typeof harness>>, at = start) => {
    const bytes = h.objects.get(ledgerKeyAt(at));
    expect(bytes).toBeDefined();
    return JSON.parse(new TextDecoder().decode(bytes));
  };
  const body = (text: string) => new TextEncoder().encode(text);
  const weather = (at: number, label?: string, bytes = body('[]')): RawResponse =>
    ({ feed: 'weather-poll', receivedAt: at, label, bytes });
  const bus = (at: number, i = 0): RawResponse => ({ feed: 'busdv-poll', receivedAt: at, bytes: body(JSON.stringify({
    v: 1, source: 'NJ Transit BUSDV2', responses: [{ method: 'getVehicleLocations', status: 'ok', mode: 'BUS', receivedAt: at, text: '[]' }], i,
  })) });

  it('checks the configured list and rejects an unknown feed', () => {
    const config = JSON.parse(readFileSync(new URL('../../worker/wrangler.jsonc', import.meta.url), 'utf8'));
    expect([...rawPackFeeds(config.vars.RAW_PACKS)]).toEqual(['weather-poll', 'traffic-poll', 'getVehiclePositions', 'getTripUpdates', 'getAlerts',
      'rail-getVehiclePositions', 'rail-getTripUpdates', 'rail-getAlerts', 'raildata-poll', 'busdv-poll']);
    expect([...rawPackFeeds(' weather-poll ,busdv-poll,weather-poll ')]).toEqual(['weather-poll', 'busdv-poll']);
    expect(() => rawPackFeeds('weather-poll,weather-typo')).toThrow('raw-pack-config');
  });

  it('matches the old R2 keys, bodies, ledger, health and SQLite with the switch empty', async () => {
    const before = await harness(), after = await harness({ packs: '' });
    for (const h of [before, after]) {
      h.raw.recordFailure('weather-poll', 'empty-response', start);
      await h.raw.capture([weather(start), weather(start + 1)], start + 1, []);
      h.finish(); h.restart();
      await h.raw.capture([], end + 2 * minute, []);
    }
    const tables = (h: typeof before) => Object.fromEntries(h.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name!='fixture_kv' ORDER BY name").all()
      .map(({ name }) => [name, h.db.prepare(`SELECT * FROM ${name}`).all()]));
    expect([...after.objects.keys()].sort()).toEqual([...before.objects.keys()].sort());
    expect(after.objects).toEqual(before.objects);
    expect(ledger(after)).toEqual(ledger(before));
    expect(tables(after)).toEqual(tables(before));
    expect(after.state).toEqual(before.state);
    expect(after.raw.status()).toEqual(before.raw.status());
    expect([...after.calls].sort()).toEqual([...before.calls].sort());
  });

  it('keeps the same ledger totals when one feed switches to packs', async () => {
    const direct = await harness({ packs: '' }), combined = await harness({ packs: 'weather-poll' });
    const answers = [weather(start), weather(start + 1), input(start + 2)];
    for (const h of [direct, combined]) {
      await h.raw.capture(answers, start + 2, []);
      await h.raw.capture([weather(start + 3, undefined, body('[1]'))], start + 17 * minute, []);
      h.finish(); h.restart();
      await h.raw.capture([], end + 2 * minute, []);
    }
    expect(packed(direct)).toHaveLength(0);
    expect(packed(combined)).toHaveLength(1);
    expect(ledger(combined)).toEqual(ledger(direct));
  });

  it('lists the last finished hour and the current one from its first answer, with every feed in packs', async () => {
    const h = await harness({ packs: 'weather-poll,busdv-poll' }), hours = () => h.raw.status().hoursUTC;
    const counts = () => hours().map(({ hour, feeds }) => [hour.slice(11), feeds['weather-poll']?.count, feeds['busdv-poll']?.count]);
    await h.raw.capture([weather(start), bus(start)], start, []); h.finish();
    expect(counts()).toEqual([['23', 1, 1]]);
    // One packed quarter, one answer still waiting, and a source error that opens the hour's saved ledger.
    h.raw.recordFailure('weather-poll', 'empty-response', start + 16 * minute);
    await h.raw.capture([weather(start + 17 * minute)], start + 17 * minute, []); h.finish();
    expect(h.raw.status()).toMatchObject({ packingNow: 1, packedOpen: 2 });
    expect(counts()).toEqual([['23', 2, 1]]);
    const before = hours()[0]!.feeds;
    await h.raw.capture([bus(end)], end, []); h.finish();
    expect(counts()).toEqual([['23', 2, 1], ['00', undefined, 1]]);
    await h.raw.capture([], end + 2 * minute, []); h.finish(); h.restart();
    expect(h.packing!.mark(rawHour(start))?.closedAt).toBeTruthy();
    expect(counts()).toEqual([['23', 2, 1], ['00', undefined, 1]]);
    expect(hours()[0]).toEqual(ledger(h));
    expect(hours()[0]!.feeds).toEqual(before);
    // The next hour takes its place, and nothing older stays.
    await h.raw.capture([weather(end + 60 * minute)], end + 62 * minute, []); h.finish(); h.restart();
    expect(counts()).toEqual([['00', undefined, 1], ['01', 1, undefined]]);
  });

  it('never counts an hour twice while its seal waits, and a late older hour does not take the list back', async () => {
    const h = await harness({ packs: 'weather-poll' }), now = end + 2 * minute;
    await h.raw.capture([weather(start)], start, []);
    vi.spyOn(h.packing!, 'seal').mockReturnValueOnce(false);
    await h.raw.capture([], now, []);
    expect(h.packing!.mark(rawHour(start))).toBeUndefined();
    expect(h.raw.status().hoursUTC.map(({ feeds }) => feeds['weather-poll']?.count)).toEqual([1]);
    h.state.lastHour = { hour: rawHour(end), feeds: {} };
    await h.raw.capture([], now + minute, []);
    expect(h.packing!.mark(rawHour(start))?.closedAt).toBeTruthy();
    expect(h.raw.status().hoursUTC.map(({ hour }) => hour)).toEqual([rawHour(end)]);
  });

  it('reads the list again and again without changing the finished hour, even with an answer still waiting for it', async () => {
    const h = await harness({ packs: 'weather-poll' });
    await h.raw.capture([weather(start)], start, []);
    await h.raw.capture([], end + 2 * minute, []);
    expect(h.packing!.mark(rawHour(start))?.closedAt).toBeTruthy();
    const saved = structuredClone(h.state.lastHour);
    expect(saved?.feeds['weather-poll']?.count).toBe(1);
    h.db.prepare("INSERT INTO dale_raw_packing VALUES('weather-poll',?,?,'',0,x'00',?)")
      .run(start - start % (15 * minute), start + 1, JSON.stringify({ rawBytes: 5, gzipBytes: 5 }));
    for (let i = 0; i < 2; i++) expect(h.raw.status().hoursUTC).toEqual([saved]);
    expect(h.state.lastHour).toEqual(saved);
    // A restart between the close and its cleanup leaves the hour's own part of the counts behind.
    h.state.ledgers[rawHour(start)] = { hour: rawHour(start), feeds: { getAlerts: { count: 1, rawBytes: 1, gzipBytes: 1, identical: 0 } } };
    expect(h.raw.status().hoursUTC).toEqual([saved]);
  });

  it.each([1, 2, 30])('restores %i written answers in DPK1 and the drill', async count => {
    const h = await harness({ packs: 'busdv-poll' });
    const answers = Array.from({ length: count }, (_, i) => bus(start + i * 1000, i));
    await h.raw.capture(answers, start + minute, []);
    h.restart();
    expect(h.raw.status()).toMatchObject({ packingNow: count, heldNow: 0 });
    await h.raw.capture([], start + 17 * minute - 1, []);
    expect(packed(h)).toHaveLength(0);
    await h.raw.capture([], start + 17 * minute, []);
    const [key, bytes] = packed(h)[0]!;
    const fromPack = readRawPack(bytes).answers;
    expect(fromPack.map(({ gzip }) => new Uint8Array(gunzipSync(gzip)))).toEqual(answers.map(a => a.bytes));
    expect(fromPack.map(({ manifest }) => manifest.sha256)).toEqual(answers.map(a => sha(a.bytes)));
    expect(h.calls.filter(call => call === 'get:' + key)).toHaveLength(1);
    const listed = (prefix: string) => [...h.objects.keys()].filter(key => key.startsWith(prefix)).sort();
    const report = await drill({ bucket: { list: async ({ prefix }: { prefix: string }) => ({ keys: listed(prefix) }),
      get: async (key: string) => h.objects.get(key) ?? null }, days: [day], perFeed: Infinity, feed: 'busdv-poll' });
    expect(report.feeds['busdv-poll'].packed).toEqual({ checked: count, bad: 0, reasons: {} });
    const range = { from: start, to: start + minute };
    const seen: number[] = [];
    const reader = new GhostOriginals({ get: h.bucket.get,
      list: async ({ prefix }) => ({ objects: listed(prefix).map(key => ({ key, size: h.objects.get(key)!.byteLength })), truncated: false }) });
    await reader.step(range, originalsCursor(range), performance.now() + 5000, (at, answer) => {
      const bytes = answers.find(answer => answer.receivedAt === at)!.bytes;
      expect(answer).toEqual({ rawBytes: bytes.byteLength, entries: JSON.parse(new TextDecoder().decode(bytes)).responses });
      seen.push(at);
      return true;
    });
    expect(seen).toEqual(answers.map(a => a.receivedAt));
  });

  it('keeps the held answers until a new pack reads back the same', async () => {
    const h = await harness({ packs: 'busdv-poll' }), get = h.bucket.get;
    await h.raw.capture([bus(start)], start + minute, []);
    h.bucket.get = async key => {
      const object = await get(key);
      if (!object || !key.endsWith('.pack')) return object;
      const bytes = h.objects.get(key)!.slice(); bytes[0]! ^= 1;
      return { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer };
    };
    await h.raw.capture([], start + 17 * minute, []);
    expect(h.raw.status()).toMatchObject({ packingNow: 1 });
    h.bucket.get = get;
    await h.raw.capture([], start + 60 * minute, []);
    expect(h.raw.status()).toMatchObject({ packingNow: 0 });
    expect(readRawPack(packed(h)[0]![1]).answers).toHaveLength(1);
  });

  it('saves the newer quarters when some can never be built, keeps those, and saves each once it can be', async () => {
    const h = await harness({ packs: 'weather-poll', overflow: true });
    const times = Array.from({ length: 6 }, (_, i) => start + i * 15 * minute), bad = times.slice(0, 3);
    for (const time of times) await h.raw.capture([weather(time, undefined, body(`[${time}]`))], start, []);
    const damaged = h.db.prepare('UPDATE dale_raw_packing SET gzip=? WHERE received_at=?');
    const good = bad.map(time => h.db.prepare('SELECT gzip FROM dale_raw_packing WHERE received_at=?').get(time)!.gzip as Uint8Array);
    bad.forEach((time, i) => damaged.run(good[i]!.map(byte => byte ^ 1), time));
    const saved = () => packed(h).flatMap(([, bytes]) => readRawPack(bytes).answers.map(answer => answer.manifest.receivedAt)).sort();
    // The waits after a failure double, up to an hour.
    let now = start + 3 * 60 * minute;
    const polls = async (n: number) => { for (let i = 0; i < n; i++, now += 61 * minute) await h.raw.capture([], now, []); };
    await polls(12);
    expect(saved()).toEqual(times.slice(3));
    expect(h.raw.status()).toMatchObject({ packingNow: 3, missing: 0 });
    // Each repaired one is saved while the others still fail: they take turns.
    for (const i of [0, 2, 1]) {
      damaged.run(good[i]!, bad[i]!);
      await polls(3);
      expect(saved()).toContain(bad[i]);
    }
    expect(saved()).toEqual(times);
    expect(h.raw.status()).toMatchObject({ packingNow: 0, missing: 0 });
  });

  it('restores a compressed empty body without dropping its manifest', async () => {
    const h = await harness({ packs: 'weather-poll' });
    await h.raw.capture([weather(start, undefined, new Uint8Array())], start, []);
    await h.raw.capture([], start + 17 * minute, []);
    const [answer] = readRawPack(packed(h)[0]![1]).answers;
    expect(answer!.manifest.rawBytes).toBe(0);
    expect(gunzipSync(answer!.gzip).byteLength).toBe(0);
  });

  it('splits at 8 MB, preserves receipt and label order, and gives a 9 MB answer its own pack', async () => {
    const h = await harness({ packs: 'weather-poll' });
    const answers = [weather(start, 'BUS', new Uint8Array(randomBytes(4_100_000))), weather(start, 'NLR', new Uint8Array(randomBytes(4_100_000))),
      weather(start + 1, undefined, new Uint8Array(randomBytes(9_000_000))), weather(start + 2)];
    await h.raw.capture([...answers].reverse(), start + 2, []);
    expect(h.raw.status()).toMatchObject({ packingNow: 4, heldNow: 0 });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM dale_raw_packing WHERE received_at=?').get(start + 1)?.n).toBe(7);
    await h.raw.capture([], start + 17 * minute, []);
    expect(packed(h)).toHaveLength(3);
    expect(h.raw.status().packingNow).toBe(1);
    await h.raw.capture([], start + 17 * minute + 1, []);
    const restored = packed(h).map(([, bytes]) => readRawPack(bytes).answers);
    expect(restored.map(entries => entries.length)).toEqual([1, 1, 1, 1]);
    for (const [i, answer] of answers.entries()) {
      expect(restored[i]![0]!.manifest.label).toBe(answer.label);
      expect(sha(new Uint8Array(gunzipSync(restored[i]![0]!.gzip)))).toBe(sha(answer.bytes));
    }
  }, 15_000);

  it.each(['before upload', 'after upload', 'after proof'] as const)('restarts %s without losing or duplicating a pack', async point => {
    const h = await harness({ packs: 'weather-poll' }), due = start + 17 * minute;
    const first = weather(start), duplicate = weather(start), second = weather(start + minute);
    await h.raw.capture([first], start, []);
    h.restart(false, '');
    await h.raw.capture([duplicate], start + 1, []);
    h.restart(false, 'weather-poll');
    await h.raw.capture([second], second.receivedAt, []);
    if (point === 'before upload') h.failNextCheckpoint();
    if (point === 'after upload') h.onPackPut(() => { throw new Error('synthetic interruption'); });
    if (point === 'after proof') vi.spyOn(h.packing!, 'finishPack').mockImplementationOnce(() => { throw new Error('synthetic interruption'); });
    await h.raw.capture([], due, []).catch(() => {});
    expect(h.raw.status().packingNow).toBe(2);
    h.onPackPut();
    h.restart(false, '');
    await h.raw.capture([], due + 1, []);
    expect(packed(h)).toHaveLength(1);
    expect(readRawPack(packed(h)[0]![1]).answers).toHaveLength(2);
    expect(h.raw.status()).toMatchObject({ packingNow: 0, packedOpen: 1, reason: 'ready', missing: 0 });
    await h.raw.capture([], end + 2 * minute, []);
    expect(ledger(h).feeds['weather-poll'].count).toBe(2);
    expect(h.raw.status().packedOpen).toBe(0);
  });

  it.each(['good', 'cut-off', 'wrong'] as const)('only releases held bytes after matching a %s create-only collision', async kind => {
    const h = await harness({ packs: 'weather-poll' }), due = start + 17 * minute;
    await h.raw.capture([weather(start)], start, []);
    h.onPackPut(() => { throw new Error('synthetic interruption'); });
    await h.raw.capture([], due, []);
    const [key, bytes] = packed(h)[0]!;
    if (kind === 'cut-off') h.objects.set(key, bytes.slice(0, -1));
    if (kind === 'wrong') { const copy = bytes.slice(); copy[0]! ^= 1; h.objects.set(key, copy); }
    h.onPackPut(); h.restart();
    await h.raw.capture([], due + 1, []);
    expect(h.calls.filter(call => call === 'get:' + key)).toHaveLength(1);
    expect(h.raw.status()).toMatchObject(kind === 'good' ? { packingNow: 0, packedOpen: 1, reason: 'ready' }
      : { packingNow: 1, packedOpen: 0, reason: 'archive-error' });
  });

  it.each(['after seal', 'after ledger upload', 'after close mark', 'after checkpoint removal'] as const)(
    'finishes a mixed ledger once after restarting %s', async point => {
      const h = await harness({ packs: 'weather-poll' }), now = end + 3 * 86_400_000 + 2 * minute;
      await h.raw.capture([weather(start), input(start + 1)], start + 1, []);
      await h.raw.capture([], start + 17 * minute, []);
      expect(h.raw.status().packedOpen).toBe(1);
      if (point === 'after seal') vi.spyOn(h.packing!, 'reserveClose').mockImplementationOnce(() => { throw new Error('synthetic interruption'); });
      if (point === 'after ledger upload') h.onPackPut(() => { throw new Error('synthetic interruption'); });
      if (point === 'after close mark') h.onCheckpoint(() => {
        if (!h.state.ledgers[rawHour(start)]) throw new Error('synthetic interruption');
      });
      if (point === 'after checkpoint removal') vi.spyOn(h.packing!, 'cleanPacked').mockImplementationOnce(() => { throw new Error('synthetic interruption'); });
      await h.raw.capture([], now, []).catch(() => {});
      const key = ledgerKeyAt(start), calls = h.calls.length;
      h.onCheckpoint(); h.onPackPut();
      if (point === 'after close mark' || point === 'after checkpoint removal') h.fail('raw/v1');
      h.restart();
      await h.raw.capture([], now + 1, []);
      expect(ledger(h).feeds).toMatchObject({ 'weather-poll': { count: 1 }, getVehiclePositions: { count: 1 } });
      expect(h.raw.status()).toMatchObject({ packingNow: 0, packedOpen: 0, reason: 'ready' });
      expect(h.state.ledgers[rawHour(start)]).toBeUndefined();
      if (point === 'after close mark' || point === 'after checkpoint removal') expect(h.calls.slice(calls)).not.toContain('put:' + key);
      const closedAt = h.packing!.mark(rawHour(start))?.closedAt;
      expect(closedAt).toBeDefined();
      expect(closedAt).toBeGreaterThanOrEqual(now);
      await h.raw.capture([], now + 48 * 3_600_000 + 1, []);
      expect(h.packing!.mark(rawHour(start))).toBeUndefined();
    });

  it('routes a late answer to the open ledger while a sealed ledger uploads', async () => {
    const h = await harness({ packs: 'weather-poll' }), now = end + 2 * minute;
    await h.raw.capture([weather(end - minute)], end - minute, []);
    let reached!: () => void, resume!: () => void;
    const uploading = new Promise<void>(resolve => { reached = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    h.onPackPut(async key => { if (key === ledgerKeyAt(start)) { reached(); await paused; } });
    const run = h.raw.capture([], now, []);
    await uploading;
    const late = weather(end - minute + 1);
    await h.raw.capture([late], now, []);
    resume(); await run; h.finish(); h.restart();
    await h.raw.capture([late], now + 1, []);
    await h.raw.capture([], end + 62 * minute, []);
    expect(ledger(h).feeds['weather-poll'].count).toBe(1);
    expect(ledger(h, end)).toMatchObject({ feeds: { 'weather-poll': { count: 1 } },
      events: { 'weather-poll': { ['late:' + rawHour(start)]: 1 } } });
    expect(packed(h)).toHaveLength(1);
  });

  it.each(['sealed', 'marked closed'] as const)('counts a late receipt after restarting with an hour %s', async point => {
    const h = await harness({ packs: 'weather-poll' }), now = end + 2 * minute;
    await h.raw.capture([weather(end - minute), input(end - minute)], end - minute, []);
    if (point === 'sealed') vi.spyOn(h.packing!, 'reserveClose').mockImplementationOnce(() => { throw new Error('synthetic interruption'); });
    else h.onCheckpoint(() => {
      if (!h.state.ledgers[rawHour(start)]) throw new Error('synthetic interruption');
    });
    await h.raw.capture([], now, []).catch(() => {});
    const prior = h.objects.get(ledgerKeyAt(start));
    h.onCheckpoint(); h.restart();
    const incoming = weather(end - minute + 1);
    await h.raw.capture([incoming, incoming], now + 1, []);
    await h.raw.capture([], end + 62 * minute, []);
    expect(ledger(h).feeds).toMatchObject({ 'weather-poll': { count: 1 }, getVehiclePositions: { count: 1 } });
    if (prior) expect(h.objects.get(ledgerKeyAt(start))).toEqual(prior);
    expect(ledger(h, end)).toMatchObject({ feeds: { 'weather-poll': { count: 1 } },
      events: { 'weather-poll': { ['late:' + rawHour(start)]: 1 } } });
  });

  it('charges one hold and pack for each changed SQLite row and checkpoint', async () => {
    const h = await harness({ packs: 'weather-poll' });
    const before = h.sqlWrites();
    await h.raw.capture([weather(start)], start, []);
    const afterHold = h.sqlWrites();
    await h.raw.capture([], start + 17 * minute, []);
    expect({ hold: afterHold - before, pack: h.sqlWrites() - afterHold }).toEqual({ hold: 7, pack: 7 });
  });

  it('waits for :59 answers, buys next-day operations and deletion writes, and retains the ledger bytes at the stop', async () => {
    const h = await harness({ packs: 'weather-poll' }), now = end + 2 * minute, at = end - minute;
    const holdStart = h.sqlWrites();
    await h.raw.capture([weather(at)], at, []);
    const holdWrites = h.sqlWrites() - holdStart;
    const heldCredit = h.state.credit.bytes;
    expect(archiveUsage(h.storage.sql, at)).toEqual({ a: 0, b: 0 });
    expect(heldCredit).toBeGreaterThanOrEqual(4096);
    const budget = vi.spyOn(h.journal, 'reserveSpareWrites').mockReturnValue(false);
    await h.raw.capture([], now, []);
    expect(h.raw.status().packingNow).toBe(1);
    expect(packed(h)).toHaveLength(0);
    expect(h.objects.has(ledgerKeyAt(start))).toBe(false);
    budget.mockRestore();
    const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_archive_meta').get()!.body));
    meta.reservedBytes = 1_000_000_000_000 - CORRIDOR_RESERVE.bytes;
    h.db.prepare('UPDATE dale_archive_meta SET body=?').run(JSON.stringify(meta));
    const packStart = h.sqlWrites();
    await h.raw.capture([], now, []);
    expect(packed(h)).toHaveLength(1);
    expect(ledger(h).feeds['weather-poll'].count).toBe(1);
    expect(h.state.credit.bytes).toBe(heldCredit - 4096);
    expect(h.db.prepare("SELECT class_a FROM dale_archive_days WHERE day='2026-12-25'").get()?.class_a).toBe(0);
    expect(Number(h.db.prepare("SELECT class_a FROM dale_archive_days WHERE day='2026-12-26'").get()?.class_a)).toBeGreaterThan(0);
    expect(h.db.prepare('SELECT day FROM dale_history_budget').get()?.day).toBe('2026-12-26');
    expect(h.raw.status()).toMatchObject({ packingNow: 0, packedOpen: 0 });
    expect(holdWrites).toBeGreaterThan(2);
    expect(h.sqlWrites() - packStart).toBeGreaterThan(holdWrites);
  });

  it('saves directly when SQLite space or the hold write margin is refused', async () => {
    for (const what of ['space', 'writes', 'transaction'] as const) {
      const h = await harness({ packs: 'weather-poll' }), accepted = vi.fn();
      if (what === 'space') vi.spyOn(h.storage.sql, 'databaseSize', 'get').mockReturnValue(DATABASE_HEADROOM_BYTES);
      if (what === 'writes') expect(h.journal.reserveStorageWrites(875_000, start)).toBe(true);
      if (what === 'transaction') h.onSyncCheckpoint(() => { throw new Error('synthetic full table'); });
      await h.raw.capture([{ ...weather(start), onAccepted: accepted }], start, []);
      expect(h.raw.status()).toMatchObject({ packingNow: 0, pending: 0, missing: 0 });
      expect(h.state.ledgers[rawHour(start)]!.feeds['weather-poll']?.count).toBe(1);
      expect(accepted).toHaveBeenCalledTimes(1);
      expect(h.objects.size).toBe(2);
    }
  });

  it('direct-saves a compressed original larger than the existing DPK1 reader limit', async () => {
    const h = await harness({ packs: 'weather-poll' });
    const response = weather(start, undefined, new Uint8Array(randomBytes(20_100_000)));
    await h.raw.capture([response], start, []);
    expect(h.raw.status()).toMatchObject({ packingNow: 0, pending: 0, missing: 0 });
    const [, gzip] = [...h.objects.entries()].find(([key]) => key.endsWith('.json.gz'))!;
    expect(gzip.byteLength).toBeGreaterThan(20_000_000);
    expect(sha(new Uint8Array(gunzipSync(gzip)))).toBe(sha(response.bytes));
  }, 15_000);

  it('indexes boards in the hold transaction and keeps coverage across restarts', async () => {
    const h = await harness({ packs: 'busdv-poll', atomicBoard: true }), accepted = vi.fn();
    const sighting = { scheduledAt: start + minute, seenAt: start, stop: 'synthetic', route: '165' as const, bus: 'test', direction: null };
    await h.raw.capture([{ ...bus(start), boardSightings: [sighting], onAccepted: accepted }], start, []);
    h.restart(false, '');
    expect(h.packing?.holds('busdv-poll', start, start)).toBe(true);
    expect(h.raw.status()).toMatchObject({ packingNow: 1, heldNow: 0, lastSavedAt: start });
    expect(h.health.failures).toEqual([]);
    expect(h.db.prepare('SELECT first_seen FROM dale_ghost_board').all()).toEqual([{ first_seen: start }]);
    expect(accepted).toHaveBeenCalledTimes(1);
    await h.raw.capture([], start + 17 * minute, []);
    expect(h.packing?.holds('busdv-poll', start, start)).toBe(false);
  });

  it('tells the ghost count about a held board only when its rows changed', async () => {
    const h = await harness({ packs: 'busdv-poll', atomicBoard: true });
    const poll = async (at: number, direction: 0 | null) => {
      const sighting = { scheduledAt: start + 10 * minute, seenAt: at, stop: 'synthetic', route: '165' as const, bus: 'test', direction };
      await h.raw.capture([{ ...bus(at), boardSightings: [sighting] }], at, []);
      return h.boardRevision!;
    };
    const first = await poll(start, null);
    expect(first).toBeGreaterThan(0);
    expect(await poll(start + 1000, null)).toBe(first);
    expect(await poll(start + 2000, 0)).toBe(first + 1);
    expect(h.raw.status()).toMatchObject({ packingNow: 3, pending: 0, missing: 0 });
  });

  it.each(['hold budget', 'rolled-back hold'] as const)('charges board writes once when direct saving follows a %s', async refusal => {
    const h = await harness({ packs: 'busdv-poll', atomicBoard: true });
    const direct = await harness({ packs: '', atomicBoard: true });
    // Start with raw archive credit already available so only the hold and board reservations differ.
    await direct.raw.capture([input(start)], start, []);
    await h.raw.capture([input(start)], start, []);
    const now = start + 1;
    const response = { ...bus(now), boardSightings: [
      { scheduledAt: now + minute, seenAt: now, stop: 'synthetic', route: '165' as const, bus: 'test', direction: null },
    ] };
    if (refusal === 'hold budget') {
      const reserve = h.journal.reserveSpareWrites.bind(h.journal);
      vi.spyOn(h.journal, 'reserveSpareWrites').mockImplementation((units, now, keep = 0) => keep < 150_000 && reserve(units, now, keep));
    } else {
      h.onSyncCheckpoint(() => { throw new Error('synthetic hold rollback'); });
    }
    await direct.raw.capture([response], now, []);
    await h.raw.capture([response], now, []);
    expect(h.raw.status()).toMatchObject({ packingNow: 0, pending: 0, missing: 0 });
    expect(h.db.prepare('SELECT first_seen FROM dale_ghost_board').all()).toEqual([{ first_seen: now }]);
    expect(h.db.prepare('SELECT reserved FROM dale_history_budget').get()).toEqual(direct.db.prepare('SELECT reserved FROM dale_history_budget').get());
    expect(h.objects).toEqual(direct.objects);
  });

  it('keeps four hours of outage receipts and drains a few quarter packs at a time', async () => {
    const h = await harness({ packs: 'weather-poll', overflow: true });
    h.fail('.pack');
    const times = Array.from({ length: 16 }, (_, i) => start + i * 15 * minute);
    for (const time of times) await h.raw.capture([weather(time)], time, []);
    const now = start + 4 * 60 * minute;
    expect(h.raw.status()).toMatchObject({ packingNow: 16, missing: 0 });
    vi.spyOn(h.packing!, 'hold').mockReturnValue(false);
    h.fail('raw/v1');
    await h.raw.capture([weather(now)], now, []);
    expect(h.raw.status()).toMatchObject({ packingNow: 16, pending: 1, heldNow: 1, missing: 0 });
    vi.restoreAllMocks();
    h.finish(); h.restart(true, '');
    h.fail('');
    for (let i = 0; i < 6; i++) {
      const before = packed(h).length;
      await h.raw.capture([], now + 2 * minute + i, []);
      expect(packed(h).length - before).toBeLessThanOrEqual(3);
    }
    expect(packed(h).flatMap(([, bytes]) => readRawPack(bytes).answers.map(answer => answer.manifest.receivedAt))).toEqual(times);
    expect(h.raw.status()).toMatchObject({ packingNow: 0, missing: 0, pending: 0 });
  });

  it.each(['pack', 'ledger'] as const)('spends no SQLite writes on a %s while operations are refused, and ends the stop once it goes through', async what => {
    const h = await harness({ packs: 'weather-poll' }), due = start + 17 * minute;
    await h.raw.capture([weather(start)], start, []);
    if (what === 'ledger') await h.raw.capture([], due, []);
    const now = what === 'pack' ? due : end + 2 * minute;
    h.state.credit.a = h.state.credit.b = 0;
    const refused = vi.spyOn(h.archive, 'reserveRaw').mockReturnValue('free-operation-budget');
    await h.raw.capture([], now, []);
    const writes = vi.spyOn(h.journal, 'reserveSpareWrites');
    for (let i = 1; i <= 3; i++) await h.raw.capture([], now + i, []);
    expect(writes).not.toHaveBeenCalled();
    expect(h.raw.status()).toMatchObject({ reason: 'free-operation-budget', packingNow: what === 'pack' ? 1 : 0, missing: 0 });
    refused.mockRestore();
    await h.raw.capture([], now + 4, []);
    expect(h.raw.status()).toMatchObject({ reason: 'ready', packingNow: 0 });
    expect(h.objects.has(ledgerKeyAt(start))).toBe(what === 'ledger');
  });

  it('gives the operations back when SQLite refuses the pack', async () => {
    const h = await harness({ packs: 'weather-poll' }), due = start + 17 * minute;
    await h.raw.capture([weather(start)], start, []);
    const refused = vi.spyOn(h.packing!, 'reservePack').mockReturnValue(false);
    await h.raw.capture([], due, []);
    const { a, b } = h.state.credit;
    await h.raw.capture([], due + 1, []);
    expect(h.state.credit).toMatchObject({ a, b });
    expect(h.raw.status().packingNow).toBe(1);
    refused.mockRestore();
    await h.raw.capture([], due + 2, []);
    expect(h.raw.status()).toMatchObject({ packingNow: 0, reason: 'ready' });
  });

  it.each(['reservePack', 'seal', 'reserveClose'] as const)('refunds unused credit and reports the SQLite write stop at %s', async step => {
    const h = await harness({ packs: 'weather-poll' }), due = start + 17 * minute;
    await h.raw.capture([weather(start)], start, []);
    if (step !== 'reservePack') await h.raw.capture([], due, []);
    const now = step === 'reservePack' ? due : end + 2 * minute;
    Object.assign(h.state.credit, { day: new Date(now).toISOString().slice(0, 10), a: 5, b: 5, writes: 5 });
    const credit = { ...h.state.credit };
    const refused = vi.spyOn(h.packing!, step).mockReturnValue(false);
    for (let at = now; at <= now + 1; at++) {
      await h.raw.capture([], at, []);
      expect(h.raw.status().reason).toBe('sql-write-budget');
      expect(h.state.lastLimit).toEqual({ at, reason: 'sql-write-budget' });
      expect(h.state.budgetAt).toBe(now);
      expect(h.state.credit).toEqual(step === 'reserveClose' ? { ...credit, bytes: credit.bytes - 4096 } : credit);
    }
    refused.mockRestore();
    await h.raw.capture([], now + 2, []);
    expect(h.raw.status()).toMatchObject({ packingNow: 0, reason: 'ready' });
    if (step === 'reservePack') expect(packed(h)).toHaveLength(1);
    else expect(ledger(h).feeds['weather-poll'].count).toBe(1);
  });

  it('holds the first answer of an empty prior hour until the ledger can close', async () => {
    const h = await harness({ packs: 'weather-poll' });
    await h.raw.capture([weather(end - 500)], end + 500, []);
    expect(h.raw.status().packingNow).toBe(1);
    await h.raw.capture([], end + 2 * minute, []);
    expect(ledger(h)).toMatchObject({ feeds: { 'weather-poll': { count: 1 } } });
    expect(h.state.ledgers[rawHour(end)]).toBeUndefined();
  });

  it('lets a sealed ledger upload but keeps the overflow answer’s assigned hour open', async () => {
    const h = await harness({ packs: 'weather-poll', overflow: true }), now = end + 2 * minute;
    await h.raw.capture([weather(start)], start, []);
    vi.spyOn(h.packing!, 'reserveClose').mockReturnValueOnce(false);
    await h.raw.capture([], now, []);
    expect(h.packing!.mark(rawHour(start))?.closedAt).toBeNull();
    expect(await h.raw.armOverflowProbe(() => true)).toBe('armed');
    await h.raw.capture([input(end - 500), input(now + 1)], now + 1, []);
    expect(ledger(h).feeds['weather-poll'].count).toBe(1);
    const refuseMove = vi.spyOn(RawHeldStore.prototype, 'reserveOverflowDelete').mockReturnValue(false);
    await h.raw.capture([], end + 62 * minute, []);
    expect(h.raw.status().overflowNow).toBe(1);
    expect(h.objects.has(ledgerKeyAt(end))).toBe(false);
    refuseMove.mockRestore();
    await h.raw.capture([], end + 62 * minute + 1, []);
    await h.raw.capture([], end + 62 * minute + 2, []);
    expect(ledger(h, end)).toMatchObject({ feeds: { getVehiclePositions: { count: 2 } },
      events: { getVehiclePositions: { ['late:' + rawHour(start)]: 1 } } });
  });

  it('keeps room for one open ledger when a late overflow receipt moves beside a new original', async () => {
    const h = await harness({ packs: 'weather-poll', overflow: true }), now = end + 2 * minute;
    await h.raw.capture([weather(start)], start, []);
    await h.raw.capture([], now, []);
    expect(await h.raw.armOverflowProbe(() => true)).toBe('armed');
    await h.raw.capture([input(end - 500)], now + 1, []);
    const { gzipBytes } = JSON.parse(String(h.db.prepare('SELECT manifest FROM dale_raw_overflow').get()!.manifest));
    const reserve = h.archive.reserveRaw.bind(h.archive);
    vi.spyOn(h.archive, 'reserveRaw').mockImplementation((bytes, a, b, writes, at) =>
      bytes > 0 ? 'free-storage-budget' : reserve(bytes, a, b, writes, at));
    h.state.credit.bytes = 2 * (gzipBytes + 4096) + 4096;
    await h.raw.capture([input(now + 2)], now + 2, []);
    expect(h.raw.status()).toMatchObject({ missing: 0, overflowNow: 0, pending: 1 });
    expect(h.state.credit.bytes).toBe(4096);
    await h.raw.capture([], end + 62 * minute, []);
    expect(ledger(h, end).feeds.getVehiclePositions.count).toBe(2);
  });

  it.each(['pack', 'ledger'] as const)('backs off failed %s uploads and resets the wait after proof', async step => {
    const h = await harness({ packs: 'weather-poll' }), due = start + 17 * minute;
    vi.spyOn(Date, 'now').mockReturnValue(start);
    await h.raw.capture([weather(start)], start, []);
    if (step === 'ledger') await h.raw.capture([], due, []);
    const now = step === 'pack' ? due : end + 2 * minute, wait = RECOVER_WAIT_MIN_MS;
    const suffix = step === 'pack' ? '.pack' : '/ledgers/';
    const puts = () => h.calls.filter(call => call.startsWith('put:') && call.includes(suffix)).length;
    h.fail(suffix);
    await h.raw.capture([], now, []);
    await h.raw.capture([], now + wait - 1, []);
    expect(puts()).toBe(1);
    await h.raw.capture([], now + wait, []);
    await h.raw.capture([], now + 3 * wait - 1, []);
    expect(puts()).toBe(2);
    h.fail('');
    await h.raw.capture([], now + 3 * wait, []);
    expect(h.raw.status().reason).toBe('ready');
    expect(puts()).toBe(3);
    const next = step === 'pack' ? due + 15 * minute : now + 60 * minute;
    const received = step === 'pack' ? start + 15 * minute : end;
    await h.raw.capture([weather(received)], now + 3 * wait + 1, []);
    h.fail(suffix);
    await h.raw.capture([], next, []);
    expect(puts()).toBe(4);
    await h.raw.capture([], next + wait, []);
    expect(puts()).toBe(5);
  });

  it('ends a storage stop or an old secret warning with a hold, but not a secret refused in the same poll', async () => {
    const h = await harness({ packs: 'weather-poll' });
    for (const [i, reason] of (['free-storage-budget', 'secret-response-rejected'] as const).entries()) {
      h.state.reason = reason;
      await h.raw.capture([weather(start + i)], start + i, []);
      expect(h.raw.status()).toMatchObject({ reason: 'ready', packingNow: i + 1 });
    }
    await h.raw.capture([weather(start + 2, undefined, body('["hidden-value"]')), weather(start + 3)], start + 3, ['hidden-value']);
    expect(h.raw.status()).toMatchObject({ reason: 'secret-response-rejected', packingNow: 3, blockedSecrets: 1 });
  });

  it('keeps an hour open until every late answer in it is saved, also after the switch is emptied', async () => {
    const feeds = ['weather-poll', 'nws-alerts'] as const, each = RECOVER_PER_POLL / 2 + 2;
    const h = await harness({ packs: feeds.join() }), now = end + 3 * minute;
    await h.raw.capture([weather(start)], start, []);
    await h.raw.capture([], start + 17 * minute, []);
    await h.raw.capture([], end + 2 * minute, []);
    h.fail('raw/v1');
    await h.raw.capture(feeds.flatMap(feed => Array.from({ length: each }, (_, i) => ({ ...weather(start + 1 + i), feed }))), now, []);
    expect(h.raw.status().pending).toBe(2 * each);
    h.finish(); h.restart(false, '');
    h.fail('');
    await h.raw.capture([], end + 62 * minute, []);
    expect(h.raw.status().pending).toBeGreaterThan(0);
    expect(h.objects.has(ledgerKeyAt(end))).toBe(false);
    for (let i = 1; i <= 3; i++) await h.raw.capture([], end + 62 * minute + i, []);
    for (const feed of feeds) {
      expect(ledger(h, end).feeds[feed].count).toBe(each);
      expect(ledger(h, end).events[feed]).toEqual({ ['late:' + rawHour(start)]: each });
    }
  });

  it('keeps an already packed receipt unique and direct-saves a new answer from that quarter', async () => {
    const h = await harness({ packs: 'weather-poll' }), due = start + 17 * minute;
    const first = weather(start), last = weather(start + 2), between = weather(start + 1);
    await h.raw.capture([first, last], start + 2, []);
    await h.raw.capture([], due, []);
    h.finish(); h.restart();
    await h.raw.capture([first, between], due + 1, []);
    expect(h.raw.status().packingNow).toBe(0);
    expect(h.objects.size).toBe(3);
    await h.raw.capture([], end + 2 * minute, []);
    expect(ledger(h).feeds['weather-poll'].count).toBe(3);
    const objectCount = h.objects.size;
    h.finish(); h.restart();
    await h.raw.capture([first], end + 3 * minute, []);
    expect(h.objects.size).toBe(objectCount);
    expect(h.state.ledgers[rawHour(end)]).toBeUndefined();
  });
});
