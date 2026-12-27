import { describe, expect, it } from 'vitest';
import { boardLeaves, boardRowFor, parsePabtBoard, withBoard, type PabtStatus } from '../../src/domain/pabtBoard';

const row = (patch: Record<string, unknown> = {}) => ({
  route: '107', header: '107 IRVINGTON', sched: '12/12/2026 05:26:00 PM', gate: '307', status: '05:40 PM', ...patch,
});
const board = (rows: unknown[], patch: Record<string, unknown> = {}) => ({
  v: 1, stop: 'PABT', source: 'NJ Transit DepartureVision (BUSDV2), Port Authority board', ageSeconds: 60,
  truncated: false, rows, ...patch,
});

describe('Port Authority board', () => {
  it('parses, sorts and preserves only published destinations, statuses and gates', () => {
    const parsed = parsePabtBoard(board([
      row({ sched: '12/12/2026 05:28:00 PM', header: 'SOUTH ORANGE', gate: 'EMPTY', status: 'All Aboard' }),
      row({ sched: '12/12/2026 05:24:00 PM', header: '1070 TRANSIT CENTER', gate: ' ', status: 'in 13 mins' }),
      row({ vehicle_id: 'synthetic-vehicle-id' }),
      row({ sched: '12/12/2026 05:30:09 PM', status: '05:30 PM' }),
      row({ sched: '12/12/2026 05:32:00 PM', status: '05:31 PM' }),
      row({ sched: '12/12/2026 05:33:00 PM', status: 'Awaiting update' }),
    ]));
    expect(parsed).toEqual({
      ageSeconds: 60, truncated: false, rows: [
        { route: '107', scheduledAt: Date.UTC(2026, 11, 12, 22, 24), destination: '1070 TRANSIT CENTER', sign: '1070 TRANSIT CENTER', gate: null, status: { kind: 'in', minutes: 13 } },
        { route: '107', scheduledAt: Date.UTC(2026, 11, 12, 22, 26), destination: 'IRVINGTON', sign: '107 IRVINGTON', gate: '307', status: { kind: 'at', at: Date.UTC(2026, 11, 12, 22, 40) } },
        { route: '107', scheduledAt: Date.UTC(2026, 11, 12, 22, 28), destination: 'SOUTH ORANGE', sign: 'SOUTH ORANGE', gate: null, status: { kind: 'boarding' } },
        { route: '107', scheduledAt: Date.UTC(2026, 11, 12, 22, 30, 9), destination: 'IRVINGTON', sign: '107 IRVINGTON', gate: '307', status: { kind: 'at', at: Date.UTC(2026, 11, 12, 22, 30) } },
        { route: '107', scheduledAt: Date.UTC(2026, 11, 12, 22, 32), destination: 'IRVINGTON', sign: '107 IRVINGTON', gate: '307', status: { kind: 'other', text: '05:31 PM' } },
        { route: '107', scheduledAt: Date.UTC(2026, 11, 12, 22, 33), destination: 'IRVINGTON', sign: '107 IRVINGTON', gate: '307', status: { kind: 'other', text: 'Awaiting update' } },
      ],
    });
  });

  it('places a delayed midnight status on the next day, including at year-end', () => {
    const parsed = parsePabtBoard(board([
      row({ sched: '12/31/2026 11:55:00 PM', status: '12:05 AM' }),
      row({ sched: '01/01/2027 12:02:00 AM', status: '11:58 PM' }),
    ]));
    expect(parsed?.rows.map(r => [r.scheduledAt, r.status])).toEqual([
      [Date.UTC(2027, 0, 1, 4, 55), { kind: 'at', at: Date.UTC(2027, 0, 1, 5, 5) }],
      [Date.UTC(2027, 0, 1, 5, 2), { kind: 'other', text: '11:58 PM' }],
    ]);
  });

  it('uses Eastern offsets across DST and drops nonexistent spring times', () => {
    const parsed = parsePabtBoard(board([
      row({ sched: '03/08/2026 01:55:00 AM', status: '03:05 AM' }),
      row({ sched: '03/08/2026 02:10:00 AM' }),
      row({ sched: '03/08/2026 03:10:00 AM', status: '' }),
      row({ sched: '11/01/2026 01:30:00 AM', status: '02:10 AM' }),
    ]));
    expect(parsed?.rows.map(r => [r.scheduledAt, r.status])).toEqual([
      [Date.UTC(2026, 2, 8, 6, 55), { kind: 'at', at: Date.UTC(2026, 2, 8, 7, 5) }],
      [Date.UTC(2026, 2, 8, 7, 10), { kind: 'other', text: '' }],
      [Date.UTC(2026, 10, 1, 5, 30), { kind: 'at', at: Date.UTC(2026, 10, 1, 7, 10) }],
    ]);
  });

  it('ignores malformed rows while preserving the rest of the response', () => {
    const invalid = [
      null, [], 'test', row({ route: ' ' }), row({ header: {} }), row({ gate: 307 }), row({ status: null }),
      row({ sched: '02/29/2026 07:00 AM' }), row({ sched: '12/12/2026 00:00 PM' }), row({ sched: '12/12/2026 01:30:60 PM' }),
    ];
    expect(parsePabtBoard(board(invalid))).toBeNull();
    expect(parsePabtBoard(board([...invalid, row()]))?.rows).toHaveLength(1);
  });

  it('rejects invalid board envelopes and empty results', () => {
    for (const value of [
      null, [], 'board', {}, board([]), board([row()], { v: 2 }), board([row()], { stop: 'GWB' }),
      board([row()], { source: '' }), board([row()], { rows: {} }), board([row()], { ageSeconds: -1 }),
      board([row()], { ageSeconds: null }), board([row()], { ageSeconds: Infinity }),
    ]) expect(parsePabtBoard(value)).toBeNull();
  });

  it('caps parsing at 3,000 rows and retains the partial-data flag', () => {
    const parsed = parsePabtBoard(board([...Array.from({ length: 3000 }, () => row()), row({ route: '999' })]));
    expect(parsed?.rows).toHaveLength(3000);
    expect(parsed?.rows.some(r => r.route === '999')).toBe(false);
    expect(parsed?.truncated).toBe(true);
    expect(parsePabtBoard(board([row()], { truncated: true }))?.truncated).toBe(true);
  });
});

describe('stillUpcoming (Neon Dec12 c P1, CodeRabbit major)', () => {
  const now = Date.UTC(2026, 11, 12, 22, 20); // 5:20 PM Eastern
  const row = (minsAgo: number, status: import('../../src/domain/pabtBoard').PabtStatus) =>
    ({ route: '165', destination: 'WESTWOOD', sign: '165 WESTWOOD', scheduledAt: now - minsAgo * 60_000, gate: '307', status });
  it('keeps late buses that have not left and drops old rows with nothing live', async () => {
    const { stillUpcoming } = await import('../../src/domain/pabtBoard');
    const recent = now - 60_000, old = now - 11 * 60_000;
    expect(stillUpcoming(row(4, { kind: 'other', text: '' }), now, recent)).toBe(true);
    expect(stillUpcoming(row(6, { kind: 'other', text: '' }), now, recent)).toBe(false);
    expect(stillUpcoming(row(12, { kind: 'at', at: now + 15 * 60_000 }), now, old)).toBe(true);
    expect(stillUpcoming(row(12, { kind: 'at', at: now - 6 * 60_000 }), now, old)).toBe(false);
    expect(stillUpcoming(row(20, { kind: 'boarding' }), now, recent)).toBe(true);
    expect(stillUpcoming(row(20, { kind: 'boarding' }), now, now - 10 * 60_000)).toBe(true);
    expect(stillUpcoming(row(20, { kind: 'boarding' }), now, old)).toBe(false);
    expect(stillUpcoming(row(20, { kind: 'in', minutes: 3 }), now, old)).toBe(false);
    expect(stillUpcoming(row(20, { kind: 'in', minutes: 6 }), now, old)).toBe(true);
    // A bus scheduled in the future always stays, whatever an old board's relative status says (Neon Dec12 g).
    expect(stillUpcoming(row(-10, { kind: 'in', minutes: 1 }), now, now - 30 * 60_000)).toBe(true);
    expect(stillUpcoming(row(-10, { kind: 'boarding' }), now, now - 30 * 60_000)).toBe(true);
  });
});

describe('boardSavedAt (Dec 14 bug hunt: board times use the corrected clock)', () => {
  it('moves the save time by the phone-clock correction, like the on-screen now', async () => {
    const { boardSavedAt, countdownTime } = await import('../../src/domain/pabtBoard');
    const real = Date.UTC(2026, 11, 14, 22, 0, 0);
    const fastPhone = real + 4 * 60_000, offset = -4 * 60_000;
    // The board arrived 60 s after it was saved; "in 6 mins" means 6 minutes after the save, real time.
    const savedAt = boardSavedAt(fastPhone, 60, offset, 0);
    expect(savedAt).toBe(real - 60_000);
    expect(countdownTime(6, savedAt)).toBe(real + 5 * 60_000);
    expect(boardSavedAt(real, 60, 0, offset)).toBe(real - 60_000);
  });

  it('a board that arrived before the clock was learned follows the first correction learned later', async () => {
    const { boardSavedAt } = await import('../../src/domain/pabtBoard');
    const real = Date.UTC(2026, 11, 14, 22, 0, 0);
    const fastPhone = real + 4 * 60_000, offset = -4 * 60_000;
    // Cold start: nothing confirmed when the board arrived, the correction is learned afterwards.
    expect(boardSavedAt(fastPhone, 60, undefined, 0)).toBe(fastPhone - 60_000);
    expect(boardSavedAt(fastPhone, 60, undefined, offset)).toBe(real - 60_000);
  });

  it('pins the first correction learned after arrival, so a later one never moves the saved time (CodeRabbit review of #463)', async () => {
    const { boardSavedAt, pinBoardOffset } = await import('../../src/domain/pabtBoard');
    const real = Date.UTC(2026, 11, 14, 22, 0, 0);
    const fastPhone = real + 4 * 60_000, first = -4 * 60_000;
    const held = { receivedWall: fastPhone, receivedOffset: undefined as number | undefined };
    expect(pinBoardOffset(held, undefined)).toBe(held); // nothing confirmed yet: unchanged
    const pinned = pinBoardOffset(held, first);
    expect(pinned.receivedOffset).toBe(first);
    expect(pinBoardOffset(pinned, 0)).toBe(pinned); // already pinned: a later correction is ignored
    // The phone clock is later set right (correction 0); the held board's saved time stays put.
    expect(boardSavedAt(pinned.receivedWall, 60, pinned.receivedOffset, 0)).toBe(real - 60_000);
  });
});

describe('a trip page and the board (D96)', () => {
  const at = Date.UTC(2026, 11, 12, 22, 30);
  type Row = import('../../src/domain/pabtBoard').PabtBoardRow;
  const row = (patch: Partial<Row> = {}): Row => ({ route: '165', destination: 'WESTWOOD', sign: '165 WESTWOOD', scheduledAt: at, gate: '212_1', status: { kind: 'in', minutes: 15 }, ...patch });
  it('finds only the row with the same minute and the same sign', () => {
    const express = row({ sign: '165T WESTWOOD VIA TURNPIKE', destination: '165T WESTWOOD VIA TURNPIKE', gate: '213_2' }), later = row({ scheduledAt: at + 20 * 60_000 });
    expect(boardRowFor([express, row(), later], '165 Westwood', at)).toEqual(row());
    expect(boardRowFor([express, later], '165 WESTWOOD', at)).toBeUndefined();
    expect(boardRowFor([row(), row({ gate: '213_1' })], '165 WESTWOOD', at)).toBeUndefined();
    expect(boardRowFor([row({ sign: '' })], '', at)).toBeUndefined();
    // Another minute is another bus, even 30 seconds away; seconds inside the same minute are not.
    expect(boardRowFor([row({ scheduledAt: at - 30_000 })], '165 WESTWOOD', at)).toBeUndefined();
    expect(boardRowFor([row({ scheduledAt: at + 30_000 })], '165 WESTWOOD', at)).toBeDefined();
  });
  it('gives a bus list the board time only while the bus has no GPS estimate of its own', () => {
    const now = at + 3 * 60_000, bus = { sign: '165 WESTWOOD', departs: at, stopIndex: 0 };
    const says = (status: PabtStatus, savedAt = now - 60_000) => ({ savedAt, rows: [row({ status })] });
    const none = { kind: 'no-prediction' as const }, inMinutes = (minutes: number) => says({ kind: 'in', minutes });
    const listed = (leaves: number) => ({ kind: 'live', boarding: { stopIndex: 0, at: leaves, observedAt: now - 60_000, kind: 'departure' } });
    // Late by the board's countdown, and still boarding after its minute: the bus stays, and never counts below now.
    expect(withBoard(none, inMinutes(9), bus, now)).toEqual(listed(now + 8 * 60_000));
    expect(withBoard(none, says({ kind: 'boarding' }), bus, now)).toEqual(listed(now));
    // Boarding early, or a countdown that rounds to the timetable, keeps the timetable time.
    const early = at - 10 * 60_000, soon = { savedAt: early, rows: [row({ status: { kind: 'boarding' } })] };
    expect(withBoard(none, soon, bus, early).boarding?.at).toBe(at);
    expect(withBoard(none, { savedAt: early, rows: [row({ status: { kind: 'in', minutes: 11 } })] }, bus, early).boarding?.at).toBe(at);
    // An estimate with GPS behind it wins; one without gives way to the terminal.
    const own = { kind: 'live' as const, boarding: { stopIndex: 0, at: now + 60_000, observedAt: now, kind: 'departure' as const } };
    const tracked = { ...own, gpsObservedAt: now };
    expect(withBoard(tracked, inMinutes(9), bus, now)).toBe(tracked);
    expect(withBoard(own, inMinutes(9), bus, now).boarding?.at).toBe(now + 8 * 60_000);
    // Nothing to add: no board, an old one, another bus, a clock that repeats the timetable, or a bus that is not coming.
    for (const [evidence, board] of [[none, undefined], [none, says({ kind: 'boarding' }, now - 181_000)], [none, { savedAt: now, rows: [row({ sign: '165T WESTWOOD VIA TURNPIKE' })] }],
      [none, says({ kind: 'at', at })], [{ kind: 'cancelled' as const }, inMinutes(9)], [{ kind: 'passed' as const }, inMinutes(9)], [{ kind: 'boarding-skipped' as const }, inMinutes(9)]] as const)
      expect(withBoard(evidence, board && { savedAt: board.savedAt, rows: [...board.rows] }, bus, now)).toBe(evidence);
  });
  it('counts down from when the board was saved, and ignores a clock that only repeats the timetable', () => {
    const saved = at - 20 * 60_000;
    expect(boardLeaves(row(), saved)).toEqual({ at: saved + 15 * 60_000, boarding: false });
    expect(boardLeaves(row({ status: { kind: 'boarding' } }), saved)).toEqual({ at: saved, boarding: true });
    expect(boardLeaves(row({ status: { kind: 'at', at } }), saved)).toBeUndefined();
    expect(boardLeaves(row({ status: { kind: 'at', at: at + 12 * 60_000 } }), saved)).toEqual({ at: at + 12 * 60_000, boarding: false });
    expect(boardLeaves(row({ status: { kind: 'other', text: 'See agent' } }), saved)).toBeUndefined();
  });
});
