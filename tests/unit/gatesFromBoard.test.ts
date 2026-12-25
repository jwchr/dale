import { describe, expect, it } from 'vitest';
import { BOARD_COVERS_MS, GateCollector } from '../../worker/gate-collector';
import { boardDvRows, BOARD_ROWS_MAX, GATE_MAX_AGE_MS } from '../../worker/gates';
import { NOW, dataset, row } from '../helpers/gates';

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
function collector(enabled = true, answers = false) {
  let now = NOW;
  const reserved: number[] = [], fetched: string[] = [];
  // With answers on, NJ Transit signs in and answers the route's own request with gate 400, so a fallback is visible.
  const fetchImpl = (async (url: RequestInfo | URL) => {
    fetched.push(String(url));
    if (!answers) return new Response('unexpected', { status: 500 });
    const method = String(url).split('/').at(-1);
    if (method === 'authenticateUser') return Response.json({ Authenticated: true, UserToken: 'synthetic-token' });
    return Response.json({ DVTrip: [row({ lanegate: '400' })] });
  }) as typeof fetch;
  const storage = { get: async () => undefined, put: async () => undefined };
  const env = { NJT_API_USERNAME: 'synthetic-user', NJT_API_PASSWORD: 'synthetic-password', LIVE_GATES: enabled ? 'enabled' : 'off' };
  const gates = new GateCollector(dataset, storage, env, async (count) => { reserved.push(count); return answers; }, fetchImpl, () => now);
  return { gates, reserved, fetched, setTime: (at: number) => { now = at; } };
}
const at = Date.UTC(2026, 10, 26, 12, 10); // 7:10 AM Eastern, five minutes before the 7:15 trip

describe('live gates from the saved Port Authority board (no request of their own)', () => {
  it('reads the four fields from a whole-terminal board, any shape NJ Transit sends', () => {
    const rows = boardDvRows(bytes({ DVTrip: [row({ vehicle_id: 'synthetic-private-field' }), 'junk', row({ public_route: 7 })] }))!;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ public_route: '165', timing_point_id: 'NWYKPABT', sched_dep_time: '11/26/2026 7:15 AM', lanegate: '222-3' });
    expect(boardDvRows(bytes([{ dvTrip: [row()] }, { DVTrip: [row({ public_route: '164' })] }]))).toHaveLength(2);
    // A rush-hour board is far over the 500 rows a one-route answer may have.
    // A full board is read; one over the limit is refused whole, never matched as a partial board.
    expect(boardDvRows(bytes({ DVTrip: Array.from({ length: BOARD_ROWS_MAX }, () => row()) }))).toHaveLength(BOARD_ROWS_MAX);
    expect(boardDvRows(bytes({ DVTrip: Array.from({ length: BOARD_ROWS_MAX + 1 }, () => row()) }))).toBeUndefined();
    // A wrong-typed field skips that row; missing or null fields keep it.
    const typed = boardDvRows(bytes({ DVTrip: [row({ timing_point_id: 5 }), row({ lanegate: ['A'] }), row({ timing_point_id: null })] }));
    expect(typed).toHaveLength(1);
    expect(typed![0]!.timing_point_id).toBeUndefined();
    expect(boardDvRows(new TextEncoder().encode('﻿' + JSON.stringify({ DVTrip: [row()] })))).toHaveLength(1);
    expect(boardDvRows(bytes({ message: 'no board' }))).toBeUndefined();
    expect(boardDvRows(new TextEncoder().encode('not json'))).toBeUndefined();
  });

  it('posts a gate from the board while the request ceiling is used up, spending nothing', async () => {
    const c = collector(); c.setTime(at);
    await c.gates.poll();
    expect(c.gates.answer().postings).toEqual([]);
    expect(c.gates.answer().diagnostics!['165']!.failure).toBe('request-ceiling');
    c.reserved.length = 0;
    c.gates.ingestBoard(boardDvRows(bytes({ DVTrip: [row({ timing_point_id: 'EMPTY' }), row({ public_route: '999' })] }))!, at);
    const answer = c.gates.answer();
    expect(answer.postings).toEqual([{ tripInstanceId: 't@20261126', boardingIndex: 0, gate: '222', door: '3', source: 'njt-departurevision', ageMs: 0 }]);
    expect(answer.routes).toEqual([{ route: '165', state: 'ready', lastSuccessAt: at, lastAttemptAt: at }]);
    expect(answer.diagnostics!['165']!.failure).toBeUndefined();
    // The route the board just answered waits, so the per-route poll spends nothing.
    c.setTime(at + 30_000); await c.gates.poll();
    expect(c.reserved).toEqual([]); expect(c.fetched).toEqual([]);
    expect(c.gates.answer().postings?.[0]?.ageMs).toBe(30_000);
  });

  it('asks for a route by itself only when the next board is late, and before the posted gate expires', async () => {
    const c = collector(true, true); c.setTime(at);
    c.gates.ingestBoard([row()], at);
    // Between two boards the board's gate still covers the route, so nothing is asked or spent.
    c.setTime(at + 61_000); await c.gates.poll();
    c.setTime(at + BOARD_COVERS_MS - 1); await c.gates.poll();
    expect(c.reserved).toEqual([]); expect(c.fetched).toEqual([]);
    // The next board is late: the route asks for itself and its own answer replaces the board's gate.
    c.setTime(at + BOARD_COVERS_MS); await c.gates.poll();
    expect(c.fetched.some(url => url.endsWith('getBusDV'))).toBe(true);
    expect(c.gates.answer().postings?.[0]?.gate).toBe('400');
    // The wait ends at least one alarm minute before the board's gate expires, so a late board never leaves a gap.
    expect(BOARD_COVERS_MS + 60_000).toBeLessThan(GATE_MAX_AGE_MS);
    expect(BOARD_COVERS_MS).toBeGreaterThan(60_000);
  });

  it('a fresh whole board answers every route, also one it posts no gate for, so nothing is asked (Dec 25, 2026)', async () => {
    // The board is the same NJ Transit call without a route: a route it leaves out has no gate to give.
    for (const other of [row({ public_route: '999' }), row({ timing_point_id: 'ELSEWHERE' })]) {
      const c = collector(true, true); c.setTime(at);
      c.gates.ingestBoard([other], at);
      expect(c.gates.answer().postings).toEqual([]);
      expect(c.gates.answer().routes).toEqual([{ route: '165', state: 'empty', lastSuccessAt: at, lastAttemptAt: at }]);
      c.setTime(at + 61_000); await c.gates.poll();
      c.setTime(at + BOARD_COVERS_MS - 1); await c.gates.poll();
      expect(c.reserved).toEqual([]); expect(c.fetched).toEqual([]);
      c.setTime(at + BOARD_COVERS_MS); await c.gates.poll();
      expect(c.fetched.some(url => url.endsWith('getBusDV'))).toBe(true);
    }
  });

  it('an empty board covers nothing, and routes ask for themselves', async () => {
    const c = collector(true, true); c.setTime(at);
    c.gates.ingestBoard([], at); await c.gates.poll();
    expect(c.fetched.some(url => url.endsWith('getBusDV'))).toBe(true);
  });

  it('a board with no readable route covers nothing, and routes ask for themselves (Neon review #574)', async () => {
    const c = collector(true, true); c.setTime(at);
    c.gates.ingestBoard([row({ public_route: undefined }), row({ public_route: '' })], at);
    expect(c.gates.answer().routes?.map(r => [r.route, r.state])).toEqual([['165', 'unavailable']]);
    await c.gates.poll();
    expect(c.fetched.some(url => url.endsWith('getBusDV'))).toBe(true);
  });

  it('keeps a posted gate when a newer board lists the route but matches none of its trips', async () => {
    const c = collector(true, true); c.setTime(at);
    c.gates.ingestBoard([row()], at);
    c.setTime(at + 30_000); c.gates.ingestBoard([row({ timing_point_id: 'ELSEWHERE' })], at + 30_000);
    const answer = c.gates.answer();
    expect(answer.postings).toEqual([{ tripInstanceId: 't@20261126', boardingIndex: 0, gate: '222', door: '3', source: 'njt-departurevision', ageMs: 30_000 }]);
    expect(answer.routes).toEqual([{ route: '165', state: 'ready', lastSuccessAt: at, lastAttemptAt: at }]);
    // The kept gate expires by its own age, and the next board without one then says so.
    const later = at + GATE_MAX_AGE_MS;
    c.setTime(later); c.gates.ingestBoard([row({ timing_point_id: 'ELSEWHERE' })], later);
    expect(c.gates.answer().postings).toEqual([]);
    expect(c.gates.answer().routes).toEqual([{ route: '165', state: 'empty', lastSuccessAt: later, lastAttemptAt: later }]);
    expect(c.fetched).toEqual([]);
  });

  it('keeps a board gate shown until the next board, then lets it expire', () => {
    const c = collector(); c.setTime(at);
    c.gates.ingestBoard([row()], at);
    c.setTime(at + GATE_MAX_AGE_MS - 1); expect(c.gates.answer().postings).toHaveLength(1);
    c.setTime(at + GATE_MAX_AGE_MS); expect(c.gates.answer().postings).toEqual([]);
    expect(GATE_MAX_AGE_MS).toBeGreaterThan(2 * 60_000);
  });

  it('never lets an older board replace newer evidence, and ignores old, future or disabled boards', () => {
    const c = collector(); c.setTime(at + 60_000);
    c.gates.ingestBoard([row({ lanegate: '311' })], at + 60_000);
    c.gates.ingestBoard([row({ lanegate: '222-3' })], at);
    expect(c.gates.answer().postings?.[0]?.gate).toBe('311');
    const old = collector(); old.setTime(at + GATE_MAX_AGE_MS);
    old.gates.ingestBoard([row()], at); expect(old.gates.answer().postings).toEqual([]);
    const future = collector(); future.setTime(at);
    future.gates.ingestBoard([row()], at + 1000); expect(future.gates.answer().postings).toEqual([]);
    const off = collector(false); off.setTime(at);
    off.gates.ingestBoard([row()], at); expect(off.gates.answer()).toEqual({ v: 1, available: false });
  });
});
