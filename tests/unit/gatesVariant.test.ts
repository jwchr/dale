import { describe, expect, it } from 'vitest';
import { boardDvRows, matchGateRows, newGateDiagnostics, parseDvResponse, rowVariant, type GateCandidate } from '../../worker/gates';

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const at4 = Date.UTC(2026, 11, 3, 21, 0); // 4:00 PM Eastern
const board = (header: string, sched: string, lanegate: string) => ({ public_route: '165', header, sched_dep_time: sched, timing_point_id: 'EMPTY', lanegate });
// Synthetic trips shaped like the live Dec 3 board: plain 165 and 165P both leave at 4:00, 165T at 3:55.
const candidates: GateCandidate[] = [
  { tripInstanceId: 'plain@20261203', boardingIndex: 0, route: '165', at: at4 },
  { tripInstanceId: 'parkway@20261203', boardingIndex: 0, route: '165P', at: at4 },
  { tripInstanceId: 'turnpike@20261203', boardingIndex: 0, route: '165T', at: at4 - 5 * 60_000 },
];

describe('route variants on the Port Authority board', () => {
  it('reads the variant from the first word of the sign text only', () => {
    expect(rowVariant('165', '165T TURNPIKE EXPRESS ORADELL')).toBe('165T');
    expect(rowVariant('165', '165 WESTWOOD')).toBe('165');
    expect(rowVariant('165', '165RF RT 4 EXPRESS FOREST AVE')).toBe('165RF');
    // Not a route number, a different route, or missing: no variant, so the posted route is used as before.
    expect(rowVariant('165', 'WESTWOOD 165T')).toBeUndefined();
    expect(rowVariant('165', '166T TURNPIKE')).toBeUndefined();
    expect(rowVariant('165', undefined)).toBeUndefined();
    expect(rowVariant(undefined, '165T X')).toBeUndefined();
  });

  it('matches each variant to its own trip, so same-time variants never collide', () => {
    const rows = boardDvRows(bytes({ DVTrip: [
      board('165T TURNPIKE EXPRESS ORADELL ORADELL AVE', '12/03/2026 03:55:00 PM', '310'),
      board('165 WESTWOOD', '12/03/2026 04:00:00 PM', '212-1'),
      board('165P PARKWAY EXPRESS WESTWOOD', '12/03/2026 04:00:00 PM', '311'),
    ] }))!;
    // Only the variant is kept from the sign text.
    expect(rows.map(r => r.variant)).toEqual(['165T', '165', '165P']);
    expect(JSON.stringify(rows)).not.toContain('TURNPIKE');
    const d = newGateDiagnostics(at4);
    const postings = matchGateRows(rows, candidates, at4, d);
    expect(postings.map(p => [p.tripInstanceId, p.gate, p.door])).toEqual([
      ['turnpike@20261203', '310', undefined], ['plain@20261203', '212', '1'], ['parkway@20261203', '311', undefined]]);
    expect(d.matched).toBe(3); expect(d.drops.unmatched).toBe(0); expect(d.drops.conflict).toBe(0);
  });

  it('a variant with no trip in the schedule is dropped, never given to the base route', () => {
    const d = newGateDiagnostics(at4);
    const rows = boardDvRows(bytes({ DVTrip: [board('165X SOMEWHERE', '12/03/2026 04:00:00 PM', '400')] }))!;
    expect(matchGateRows(rows, candidates, at4, d)).toEqual([]);
    expect(d.drops.unmatched).toBe(1);
  });

  it('the one-route answer reads the variant too', () => {
    const rows = parseDvResponse(bytes({ DVTrip: [board('165P PARKWAY EXPRESS WESTWOOD', '12/03/2026 04:00:00 PM', '311')] }));
    expect(rows[0]!.variant).toBe('165P');
    expect(matchGateRows(rows, candidates, at4)[0]!.tripInstanceId).toBe('parkway@20261203');
  });
});
