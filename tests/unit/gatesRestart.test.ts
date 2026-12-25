import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GATE_MAX_AGE_MS } from '../../worker/gates';
import { createFeedClass } from '../../worker/service';
import { NOW, dataset, row } from '../helpers/gates';
import { parsePabtBoard } from '../../src/domain/pabtBoard';
import { binaryFeed } from '../helpers/liveBus';

const dvRow = row();
const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function harness(boardSize = 1, trackGhost = false) {
  let now = NOW - 1000, alarm: number | null = null;
  const objects = new Map<string, ArrayBuffer>();
  const saved = new Map<string, unknown>([['state-v1', { authAt: 0, pollAt: 0, transportVersion: 2,
    gateBudget: { hours: { [Math.floor(NOW / 3600_000)]: 6500 } } }]]);
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const storage = {
    sql: { databaseSize: 0, exec(query: string, ...bindings: (string | number | null)[]) {
      const rows = db.prepare(query).all(...bindings);
      return { toArray: () => rows };
    } },
    transactionSync<T>(fn: () => T): T {
      db.exec('BEGIN'); try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    get: async <T,>(key: string) => structuredClone(saved.get(key)) as T | undefined,
    put: vi.fn(async (key: string, value: unknown) => { saved.set(key, structuredClone(value)); }),
    getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; }, deleteAlarm: async () => { alarm = null; },
  };
  const net = vi.fn<typeof fetch>(async (url, init) => {
    const method = String(url).split('/').at(-1);
    if (method === 'authenticateUser') return Response.json({ Authenticated: true, UserToken: 'synthetic-token' });
    if (method === 'getBusDV') {
      const body = init?.body as FormData;
      if (body.get('stop') !== 'PABT' || body.get('route') !== '') throw new Error('Expected the whole Port Authority board');
      return Response.json({ DVTrip: Array.from({ length: boardSize }, () => ({ ...dvRow, header: '165 SYNTHETIC', vehicle_id: 'synthetic-private-field' })) });
    }
    return String(url).includes('/BUSDV2/') ? Response.json([]) : new Response(new Uint8Array(binaryFeed([])));
  });
  const Feed = createFeedClass(dataset, net, () => now);
  const ctx = { storage, blockConcurrencyWhile: async <T,>(fn: () => Promise<T>) => fn() };
  const env = { NJT_API_USERNAME: 'synthetic-user', NJT_API_PASSWORD: 'synthetic-password', LIVE_GATES: 'enabled',
    HISTORY_COLLECTION: 'enabled', RAW_ARCHIVE: 'enabled', BUSDV_RAW: 'enabled',
    ...(trackGhost && { TRANSIT_TROUBLE: 'on' }),
    HISTORY_ARCHIVE: {
      ...(trackGhost && { async list() { return { objects: [], truncated: false }; } }),
      async put(key: string, body: ArrayBuffer) { if (!objects.has(key)) objects.set(key, body.slice(0)); },
      async get(key: string) { const body = objects.get(key); return body ? { size: body.byteLength, arrayBuffer: async () => body.slice(0) } : null; },
    }, FEED: { idFromName: () => 'one', get: () => object } };
  let object = new Feed(ctx, env);
  const read = async (path = '/v1/gates') => (await object.fetch(new Request(`https://dale.test${path}`))).json();
  return { saved, net, puts: storage.put, read,
    collect: async () => { await read(); now = NOW; alarm = null; await object.alarm(); },
    restart: (elapsed: number) => { now = NOW + elapsed; object = new Feed(ctx, env); } };
}

describe('Port Authority gates across a Worker restart', () => {
  it('restores fresh postings 30 seconds later without an NJ Transit request', async () => {
    const h = harness(); await h.collect();
    const before = await h.read();
    expect(before.postings).toEqual([{ tripInstanceId: 't@20261126', boardingIndex: 0, gate: '222', door: '3', source: 'njt-departurevision', ageMs: 0 }]);
    h.net.mockClear(); h.restart(30_000);
    const after = await h.read();
    expect(after.postings).toEqual([{ ...before.postings[0], ageMs: 30_000 }]);
    expect(after.routes).toEqual(before.routes);
    expect(h.net).not.toHaveBeenCalled();
  });

  it('answers the all-buses list from saved data without an NJ Transit request, even when a poll is due', async () => {
    const h = harness(); await h.collect();
    h.net.mockClear(); h.restart(10 * 60_000);
    const list = await h.read('/v1/buses');
    expect(list.v).toBe(1); expect(Array.isArray(list.buses)).toBe(true);
    expect(h.net).not.toHaveBeenCalled();
  });

  it('does not restore postings at the exclusive expiry boundary', async () => {
    const h = harness(); await h.collect();
    expect((await h.read()).postings).toHaveLength(1);
    h.restart(GATE_MAX_AGE_MS);
    expect((await h.read()).postings).toEqual([]);
  });

  it('loads an existing public board saved without matching rows', async () => {
    const h = harness();
    h.saved.set('pabt-v1', { at: NOW, rows: [{ route: '165', header: '', sched: dvRow.sched_dep_time, gate: '222-3', status: '' }], total: 1, truncated: false });
    h.restart(30_000);
    expect((await h.read()).postings).toEqual([]);
    expect((await h.read('/v1/pabt-gates')).rows).toHaveLength(1);
  });

  it('preserves the exact public board keys and saves only matching fields in one board write', async () => {
    const h = harness(); await h.collect(); h.restart(30_000);
    const board = await h.read('/v1/pabt-gates');
    expect(Object.keys(board)).toEqual(['v', 'source', 'stop', 'savedAt', 'ageSeconds', 'boardRows', 'truncated', 'note', 'noteEs', 'rows']);
    expect(board.rows).toEqual([{ route: '165', header: '165 SYNTHETIC', sched: dvRow.sched_dep_time, gate: '222-3', status: '' }]);
    const boardWrites = h.puts.mock.calls.filter(([key]) => key === 'pabt-v1');
    expect(boardWrites).toHaveLength(1);
    expect(boardWrites[0]?.[1]).toMatchObject({ at: NOW, dvRows: { at: NOW } });
    expect(h.saved.get('pabt-v1')).toHaveProperty('dvRows.rows', [{ ...dvRow, variant: '165' }]);
  });

  it('ignores a saved board dated in the future (clock moved back)', async () => {
    const h = harness(); await h.collect();
    const board = h.saved.get('pabt-v1') as { dvRows: { at: number } };
    board.dvRows.at = NOW + 60_000;
    h.net.mockClear(); h.restart(30_000);
    expect((await h.read()).postings).toEqual([]);
    expect(h.net).not.toHaveBeenCalled();
  });

  it('starts normally when the saved board rows are damaged', async () => {
    for (const rows of [null, 'not rows', [null, 42]]) {
      const h = harness(); await h.collect();
      (h.saved.get('pabt-v1') as { dvRows: { rows: unknown } }).dvRows.rows = rows;
      h.restart(30_000);
      const answer = await h.read();
      expect(answer.postings).toEqual([]);
      expect((await h.read('/v1/status')).bootedAt).toBe(new Date(NOW + 30_000).toISOString());
    }
  });

  it('status shows when this instance started, so restarts can be counted', async () => {
    const h = harness();
    const first = (await h.read('/v1/status')).bootedAt;
    expect(first).toBe(new Date(NOW - 1000).toISOString());
    h.restart(30_000);
    expect((await h.read('/v1/status')).bootedAt).toBe(new Date(NOW + 30_000).toISOString());
  });
});

it('serves all 891 Port Authority rows after a cold start, through the app parser', async () => {
  const h = harness(891); await h.collect();
  h.net.mockClear(); h.restart(30_000);
  const board = await h.read('/v1/pabt-gates');
  expect(board).toMatchObject({ boardRows: 891, truncated: false });
  expect(parsePabtBoard(board)?.rows).toHaveLength(891);
  expect(h.net).not.toHaveBeenCalled();
});

it('reads the last board indexing failure from the saved coverage checkpoint', async () => {
  const h = harness(1, true);
  const stored = h.saved.get('state-v1') as object;
  h.saved.set('state-v1', { ...stored, ghostBoardHealth: { rawCollector: true, since: NOW - 60_000, failures: [[NOW - 1000, NOW]] } });
  h.restart(30_000);
  const { limits } = await h.read('/v1/collection');
  expect(limits.lastBoardIndexFailureAt).toBe(NOW);
  expect(h.net).not.toHaveBeenCalled();
});
