import { describe, expect, it, vi } from 'vitest';
import { gateCandidates, matchGateRows, newGateDiagnostics, parseDvResponse, parseSchedDepTime } from '../../worker/gates';
import { GATE_MAX_AGE_MS, gateFor, parseLaneGate } from '../../src/domain/gate';
import { currentAnsweredRoutes, currentGatePostings, gateReceiptKnown, parseLiveGates } from '../../src/data/liveGates';
import { withHolidayCorrections } from '../../src/domain/holidayCorrections';
import { strings } from '../../src/ui/i18n';
import { tripTimeAt } from '../../src/domain/schedule';
import type { Dataset } from '../../src/domain/types';

import { NOW, dataset, row } from '../helpers/gates';
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

describe('strict DepartureVision parsing', () => {
  it.each(['11/26/2026 7:15 AM', '11/26/2026 7:15:00 AM', '11/26/2026 07:15', '11/26/2026 07:15:00', '2026-11-26T07:15', '2026-11-26T07:15:00', '2026-11-26 07:15', '2026-11-26 07:15:00'])('parses %s as Eastern wall time', text => {
    expect(parseSchedDepTime(text)).toBe(NOW + 900_000);
  });
  it.each(['3/8/2026 2:30 AM', '11/1/2026 1:30 AM', '2026-02-30T07:15', '2026-11-26T24:00', '2026-11-26T07:15Z', '11/26/2026 0:15 AM', '2026-11-26T07:15:60', '', 'garbage', ' 11/26/2026 7:15 AM', '11/26/2026 7:15 am'])('rejects invalid or ambiguous date %s', text => expect(parseSchedDepTime(text)).toBeNull());
  it('reads the live board shape 212_1 as gate 212, door 1', () => expect(parseLaneGate('212_1')).toEqual({ gate: '212', door: '1' }));
  it.each(['311', '222-3', '222/3', '212_1'])('accepts gate %s', gate => expect(parseLaneGate(gate)).not.toBeNull());
  it.each(['', null, '..', 'A1', '123456789', '1234', '222 - 333', '1/123', ' 311', '311 '])('rejects invalid gate %s', gate => {
    expect(parseLaneGate(gate)).toBeNull();
  });
  it('reads only the documented row array and drops unrelated properties', () => {
    expect(parseDvResponse(bytes({ DVTrip: [] }))).toEqual([]);
    expect(parseDvResponse(bytes([]))).toEqual([]);
    expect(parseDvResponse(bytes({ DVTrip: [row({ vehicle_id: 'private-field', internal_trip_number: 'private-field' })] }))).toEqual([row()]);
  });
  it.each([{}, { DVTrip: null }, { message: 'failed' }, { DVTrip: [null] }, { DVTrip: [{ public_route: 165 }] }, { DVTrip: Array(501).fill(row()) }])('rejects malformed envelopes rather than treating as empty: %j', v => expect(() => parseDvResponse(bytes(v))).toThrow());
  it('parses one-digit dates and noon/midnight without guessing', () => {
    expect(parseSchedDepTime('1/2/2026 12:00 AM')).toBe(Date.UTC(2026, 0, 2, 5));
    expect(parseSchedDepTime('1/2/2026 12:00 PM')).toBe(Date.UTC(2026, 0, 2, 17));
    expect(parseSchedDepTime('01/02/2026 23:59:59')).toBe(Date.UTC(2026, 0, 3, 4, 59, 59));
  });
  it('rejects invalid JSON and oversized data', () => {
    expect(() => parseDvResponse(new TextEncoder().encode('{'))).toThrow();
    expect(() => parseDvResponse(new Uint8Array(256 * 1024 + 1))).toThrow();
  });
});

describe('exact trip and boarding-call match', () => {
  it('matches route, exact time and terminal, with the correct boarding index for each terminal call', () => {
    const c = gateCandidates(dataset, NOW);
    const d = newGateDiagnostics(NOW);
    const postings = matchGateRows([row(), row({ sched_dep_time: '11/26/2026 7:20 AM', lanegate: '311' })], c, NOW, d);
    expect(postings).toEqual([
      { tripInstanceId: 't@20261126', boardingIndex: 0, gate: '222', door: '3', source: 'njt-departurevision', receivedAt: NOW },
      { tripInstanceId: 't@20261126', boardingIndex: 1, gate: '311', source: 'njt-departurevision', receivedAt: NOW },
    ]);
    expect(d.rowsSeen).toBe(2); expect(d.matched).toBe(2);
  });
  it('matches live-shaped rows whose timing point is EMPTY or missing, and still drops a named other terminal', () => {
    const c = gateCandidates(dataset, NOW).filter(x => x.boardingIndex === 0);
    const d = newGateDiagnostics(NOW);
    expect(matchGateRows([row({ timing_point_id: 'EMPTY', lanegate: '212_1' })], c, NOW, d)).toEqual([expect.objectContaining({ gate: '212', door: '1' })]);
    expect(matchGateRows([row({ timing_point_id: null })], c, NOW)).toHaveLength(1);
    expect(matchGateRows([row({ timing_point_id: 'NWYKGWB' })], c, NOW)).toEqual([]);
    expect(d).toMatchObject({ rowsSeen: 1, matched: 1 });
  });
  it('never posts a different-time, ambiguous, invalid, conflicting or wrong-terminal row; counters account for every row', () => {
    const c = gateCandidates(dataset, NOW), d = newGateDiagnostics(NOW);
    const ambiguous = { ...c[0]!, tripInstanceId: 'other@20261126' };
    const rows = [row(), row({ lanegate: '311' }), row({ sched_dep_time: '11/26/2026 7:16 AM' }), row({ timing_point_id: 'OTHER' }), row({ sched_dep_time: 'bad' }), row({ sched_dep_time: '11/26/2026 7:20 AM', lanegate: '..' })];
    expect(matchGateRows(rows, c, NOW, d)).toEqual([]);
    expect(d).toMatchObject({ rowsSeen: 6, matched: 0, drops: { conflict: 2, unmatched: 1, 'wrong-terminal': 1, 'invalid-date': 1, 'invalid-gate': 1 } });
    const a = newGateDiagnostics(NOW); expect(matchGateRows([row()], [...c, ambiguous], NOW, a)).toEqual([]); expect(a.drops.ambiguous).toBe(1);
  });
  it('deduplicates agreeing rows and caps shape diagnostics without retaining exact dates', () => {
    const d = newGateDiagnostics(NOW);
    expect(matchGateRows([row(), row()], gateCandidates(dataset, NOW), NOW, d)).toHaveLength(1);
    expect(d.scheduleShapes).toEqual(['99/99/9999 9:99 AM']); expect(d.gateShapes).toEqual(['999-9']); expect(d.matched).toBe(2);
    matchGateRows(Array.from({ length: 30 }, (_, i) => row({ timing_point_id: `POINT${i}` })), [], NOW, d);
    expect(d.timingPoints).toHaveLength(10);
  });
  it('matches previous service 24:15 and next service 00:15 during the 23:30 lookahead', () => {
    const ds = structuredClone(dataset); ds.trips[0]!.times = [24 * 3600 + 900, 25 * 3600, 26 * 3600];
    const now = Date.UTC(2026, 10, 27, 5);
    expect(matchGateRows([row({ sched_dep_time: '11/27/2026 12:15 AM' })], gateCandidates(ds, now), now)[0]?.tripInstanceId).toBe('t@20261126');
    ds.trips[0]!.times = [900, 1800, 3600];
    expect(matchGateRows([row({ sched_dep_time: '11/27/2026 12:15 AM' })], gateCandidates(ds, Date.UTC(2026, 10, 27, 4, 30)), now)[0]?.tripInstanceId).toBe('t@20261127');
  });
  it.each([
    ['spring-forward night', Date.UTC(2026, 2, 8, 3, 30)], ['spring-forward 01:15', Date.UTC(2026, 2, 8, 6, 15)],
    ['fall-back 01:30 (first)', Date.UTC(2026, 10, 1, 5, 30)], ['fall-back night 23:30', Date.UTC(2026, 10, 2, 4, 30)],
    ['ordinary 23:30', Date.UTC(2026, 10, 27, 4, 30)], ['ordinary 00:30', Date.UTC(2026, 10, 27, 5, 30)],
  ])('keeps every PABT call in the next hour by its real instant on the %s (Codex, Greptile #296)', (_name, now) => {
    const ds = structuredClone(dataset);
    ds.trips = Array.from({ length: 28 * 4 }, (_, k) => ({ id: 'q' + k, patternId: 'out', serviceId: 'daily', times: [k * 900, k * 900 + 300, k * 900 + 1200] }));
    const got = new Set(gateCandidates(ds, now).filter(c => c.boardingIndex === 0 && c.at >= now && c.at < now + 3600_000).map(c => c.tripInstanceId));
    const want = new Set<string>();
    for (const date of ['20260307', '20260308', '20260309', '20261031', '20261101', '20261102', '20261126', '20261127', '20261128'])
      for (const trip of ds.trips) { const at = tripTimeAt(ds, trip, date, 0); if (at >= now && at < now + 3600_000) want.add(`${trip.id}@${date}`); }
    expect(want.size).toBeGreaterThan(0);
    expect([...got].sort()).toEqual([...want].sort());
  });
  it('excludes no-pickup, estimated, inactive and inbound calls without assuming a direction-ID convention', () => {
    for (const alter of [(ds: Dataset) => { ds.patterns[0]!.noPickup = [0, 1]; }, (ds: Dataset) => { ds.trips[0]!.estimated = [0, 1]; }, (ds: Dataset) => { ds.calendars.daily!.removed = ['20261126']; }, (ds: Dataset) => { ds.patterns[0]!.stopIds = ['d', 'p', 'p2']; }]) {
      const ds = structuredClone(dataset); alter(ds); expect(matchGateRows([row()], gateCandidates(ds, NOW), NOW)).toEqual([]);
    }
  });
});

describe('phone monotonic gate freshness', () => {
  const packet = (ageMs: number) => ({ v: 1, schemaVersion: 1, feedVersion: dataset.meta.feedVersion, postings: [{ tripInstanceId: 't@20261126', boardingIndex: 0, gate: '311', source: 'njt-departurevision', ageMs }] });
  it('distinguishes an available empty receipt from an unavailable service', () => {
    const empty = parseLiveGates({ ...packet(0), postings: [] }, dataset, 0, 500);
    const unavailable = parseLiveGates({ v: 1, available: false }, dataset, 0, 500);
    expect(empty).toEqual({ available: true, postings: [], answered: [], arrivedAt: 500 });
    expect(unavailable).toEqual({ available: false, postings: [], answered: [], arrivedAt: 500 });
    expect(gateReceiptKnown(undefined, 500)).toBe(false);
    expect(gateReceiptKnown(unavailable, 500)).toBe(false);
    expect(gateReceiptKnown(empty, 499)).toBe(false);
    expect(gateReceiptKnown(empty, 500)).toBe(true);
    expect(gateReceiptKnown(empty, 500 + GATE_MAX_AGE_MS - 1)).toBe(true);
    expect(gateReceiptKnown(empty, 500 + GATE_MAX_AGE_MS)).toBe(false);
  });
  it('lists only the routes NJ Transit has just answered for', () => {
    const routes = [['165', 'ready'], ['166', 'empty'], ['167', 'stale'], ['168', 'unavailable'], ['320', 'quota-paused'], [355, 'ready']]
      .map(([route, state]) => ({ route, state, lastSuccessAt: NOW }));
    const answered = (routes: unknown[], generatedAt: unknown = NOW) => currentAnsweredRoutes(parseLiveGates({ ...packet(0), generatedAt, routes }, dataset, 0, 500), 500);
    expect(answered(routes)).toEqual(['165', '166']);
    expect(answered([null, 'x', { route: '165', state: 'empty' }, { route: '165', state: 'empty', lastSuccessAt: NOW + 1 }])).toEqual([]);
    for (const generatedAt of [null, 'x']) expect(answered(routes, generatedAt)).toEqual([]);
  });
  it("stops counting a route's answer once its own check is three minutes old, not the reply", () => {
    const route = (ageMs: number, requestMs = 0) => parseLiveGates({ ...packet(0), generatedAt: NOW, routes: [{ route: '165', state: 'empty', lastSuccessAt: NOW - ageMs }] }, dataset, requestMs, 500);
    expect(currentAnsweredRoutes(route(GATE_MAX_AGE_MS - 1000), 1499)).toEqual(['165']);
    expect(currentAnsweredRoutes(route(GATE_MAX_AGE_MS - 1000), 1500)).toEqual([]);
    expect(gateReceiptKnown(route(GATE_MAX_AGE_MS - 1000), 1500)).toBe(true);
    expect(currentAnsweredRoutes(route(GATE_MAX_AGE_MS - 1000, 1000), 500)).toEqual([]); // the request's own time counts
    expect(currentAnsweredRoutes(route(0), 499)).toEqual([]);
  });
  it('keeps a receipt known even after its individually older posting expires', () => {
    const receipt = parseLiveGates(packet(GATE_MAX_AGE_MS - 1), dataset, 0, 500);
    expect(gateReceiptKnown(receipt, 501)).toBe(true);
    expect(currentGatePostings(receipt, 501)).toEqual([]);
  });
  it('indexes a trip once even when its ID contains @ and snapshots are polled again', () => {
    const ds = structuredClone(dataset);
    ds.trips[0]!.id = 'agency@trip';
    const find = vi.spyOn(ds.trips, 'find');
    const v = packet(0);
    v.postings[0]!.tripInstanceId = 'agency@trip@20261126';
    expect(parseLiveGates(v, ds, 0, 0).postings).toHaveLength(1);
    expect(parseLiveGates(v, ds, 0, 0).postings).toHaveLength(1);
    expect(find).not.toHaveBeenCalled();
    v.postings[0]!.tripInstanceId = 'agency@20261126';
    expect(() => parseLiveGates(v, ds, 0, 0)).toThrow('Invalid gate posting');
  });
  it.each([-120_000, 120_000])('expires at precisely 180 seconds despite a %i ms wall-clock skew', skew => {
    const receipt = parseLiveGates(packet(170_000), dataset, 1000, 500);
    expect(currentGatePostings(receipt, 9499)[0]?.ageMs).toBe(179_999);
    expect(currentGatePostings(receipt, 9500)).toEqual([]);
    // A wall-clock timestamp has no place in the age calculation.
    const p = currentGatePostings(receipt, 9499);
    expect(gateFor('t@20261126', 'out', 0, 'weekday', p, [], undefined, undefined, 0).status).toBe('posted');
    expect(gateFor('t@20261126', 'out', 0, 'weekday', [{ ...p[0]!, observedAt: Date.now() + skew, ageMs: 180_000 }], [], undefined, undefined, 0).status).toBe('unknown');
    expect(gateFor('t@20261126', 'out', 0, 'weekday', p, [], undefined, undefined, 1).status).toBe('unknown');
    // The freshest posting wins, whatever its observedAt (Flash review #296).
    const pair = [{ ...p[0]!, gate: '111', observedAt: 0, ageMs: 50_000 }, { ...p[0]!, gate: '333', observedAt: 0, ageMs: 10_000 }];
    expect(gateFor('t@20261126', 'out', 0, 'weekday', pair, [], undefined, undefined, 0)).toMatchObject({ status: 'posted', gate: '333' });
  });
  it('counts the whole request duration and fails closed on a backwards monotonic clock', () => {
    const receipt = parseLiveGates(packet(170_000), dataset, 20_000, 500);
    expect(currentGatePostings(receipt, 500)).toEqual([]); expect(currentGatePostings(receipt, 499)).toEqual([]);
  });
  it('rejects wrong versions, duplicate postings, malformed gates and non-terminal calls', () => {
    for (const change of [{ feedVersion: 'other' }, { postings: [{ ...packet(0).postings[0], gate: 'A1' }] }, { postings: [...packet(0).postings, ...packet(0).postings] }, { postings: [{ ...packet(0).postings[0], boardingIndex: 2 }] }]) expect(() => parseLiveGates({ ...packet(0), ...change }, dataset, 0, 0)).toThrow();
  });
  it("keeps every other line's gate when NJ Transit names a bus the corrected holiday schedule has off", () => {
    const daily = dataset.calendars.daily!, weekday = { ...daily, days: [true, true, true, true, true, false, false] as typeof daily.days };
    const file: Dataset = { ...dataset, trips: [...dataset.trips, { ...dataset.trips[0]!, id: 'week', serviceId: 'ORADELL-614-WeekDay' }, { ...dataset.trips[0]!, id: 'sun', serviceId: 'ORADELL-614-Sunday' }],
      calendars: { daily, 'ORADELL-614-WeekDay': weekday, 'ORADELL-614-Sunday': { ...daily, days: [false, false, false, false, false, false, true] } } };
    const ds = withHolidayCorrections(file);
    expect(ds).not.toBe(file);
    const post = (tripInstanceId: string, change = {}) => ({ ...packet(0).postings[0]!, tripInstanceId, ...change });
    const read = (...postings: object[]) => parseLiveGates({ ...packet(0), postings }, ds, 0, 0).postings.map(p => p.tripInstanceId);
    expect(read(post('week@20261225'), post('t@20261225'))).toEqual(['t@20261225']);
    expect(read(post('week@20261224'), post('t@20261224'))).toEqual(['week@20261224', 't@20261224']);
    // A bus that is off that day still has to be well formed.
    for (const bad of [[post('week@20261225', { gate: 'A1' })], [post('week@20261225'), post('week@20261225')], [post('week@20261301')]]) expect(() => read(...bad)).toThrow('Invalid gate posting');
  });
  it('uses EN/ES receipt ages, minutes and latency wording', () => {
    expect(strings.en.gateReceiptAge(40_000)).toBe('40 sec ago'); expect(strings.es.gateReceiptAge(40_000)).toBe('hace 40 s');
    expect(strings.en.gateReceiptAge(60_001)).toBe('1 min ago'); expect(strings.es.gateReceiptAge(60_001)).toBe('hace 1 min');
    expect(strings.en.gateLatencyNotice).toBe('may not be real time'); expect(strings.es.gateLatencyNotice).toBe('puede no ser en tiempo real');
  });
});
