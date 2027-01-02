import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveArrivals, deriveTerminalArrivals, type TerminalContinuity } from '../../src/domain/arrivalConfidence';
import { createEarlierDomain, type EarlierState } from '../../src/domain/earlierBuses';
import { busTag } from '../../src/domain/gpsArrivals';
import { terminalArrival, terminalSpot, type TerminalCarry } from '../../src/domain/terminalArrival';
import { liveDataset } from '../helpers/liveBus';

const S = 1000;
// The terminal's stop, and made-up places: on the ramps, inside, in the tunnel, across the river, and a first stop far out.
const LAST = { lat: 40.75621, lon: -73.991 }, INSIDE = { lat: 40.7575, lon: -73.9932 }, RAMP = { lat: 40.7575, lon: -73.997 };
const TUNNEL = { lat: 40.763, lon: -74.01 }, ACROSS = { lat: 40.77, lon: -74.03 }, FIRST = { lat: 40.9, lon: -74.1 };
const ends = { first: FIRST, last: LAST };
const fix = (place: { lat: number; lon: number }, seconds: number) => ({ ...place, at: seconds * S });
/** Another bus reports every `step` seconds. */
const others = (from: number, to: number, step = 30) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => (from + i * step) * S);

describe('when a bus reached Port Authority', () => {
  it('knows the building, the ramps and everywhere else', () => {
    expect([INSIDE, LAST, RAMP, TUNNEL, ACROSS].map(terminalSpot)).toEqual(['building', 'building', 'ramps', 'elsewhere', 'elsewhere']);
  });
  it('is halfway between its last report on the ramps and its first inside', () => {
    expect(terminalArrival(ends, [fix(ACROSS, 0), fix(RAMP, 100), fix(INSIDE, 140)], [])).toEqual({ pass: { at: 120 * S, notBefore: 100 * S, notAfter: 140 * S } });
  });
  it('is the first report inside when the one before it was farther away, or long before', () => {
    expect(terminalArrival(ends, [fix(ACROSS, 0), fix(TUNNEL, 60), fix(INSIDE, 140)], []).pass).toEqual({ at: 140 * S, notBefore: 60 * S, notAfter: 140 * S });
    expect(terminalArrival(ends, [fix(ACROSS, 0), fix(INSIDE, 400)], []).pass).toEqual({ at: 400 * S, notAfter: 400 * S });
    expect(terminalArrival(ends, [fix(ACROSS, 0), fix(RAMP, 100), fix(INSIDE, 300)], []).pass).toEqual({ at: 300 * S, notAfter: 300 * S });
  });
  it('is 17 seconds after the last report on the ramps when the bus then stays silent for 8 minutes', () => {
    const fixes = [fix(ACROSS, 0), fix(RAMP, 100)];
    expect(terminalArrival(ends, fixes, others(100, 580))).toEqual({ pass: { at: 117 * S, notBefore: 100 * S } });
    const waiting = terminalArrival(ends, fixes, others(100, 550));
    expect(waiting).toEqual({ carry: [100 * S, 0, 1, 550 * S] });
    // The wait goes on through batches the bus is not in.
    expect(terminalArrival(ends, [], others(560, 590), waiting.carry).pass).toEqual({ at: 117 * S, notBefore: 100 * S });
  });
  it('never takes a feed that stopped for a bus that arrived', () => {
    const fixes = [fix(ACROSS, 0), fix(RAMP, 100)];
    expect(terminalArrival(ends, fixes, [130 * S, 221 * S, ...others(230, 1200)]).pass).toBeUndefined();
    expect(terminalArrival(ends, fixes, [130 * S, 220 * S, ...others(250, 600)]).pass).toBeDefined();
    expect(terminalArrival(ends, fixes, []).pass).toBeUndefined();
    // It can still be seen going in afterwards.
    expect(terminalArrival(ends, [...fixes, fix(INSIDE, 250)], [130 * S, 221 * S]).pass).toMatchObject({ at: 250 * S, notAfter: 250 * S });
  });
  it('starts the wait again at a later report on the ramps or the road', () => {
    expect(terminalArrival(ends, [fix(ACROSS, 0), fix(RAMP, 100), fix(RAMP, 200)], others(110, 680)).pass).toEqual({ at: 217 * S, notBefore: 200 * S });
    expect(terminalArrival(ends, [fix(ACROSS, 0), fix(RAMP, 100), fix(TUNNEL, 200)], others(100, 1500)).pass).toBeUndefined();
  });
  it('never counts a bus waiting at the terminal, or one that leaves it for its first stop', () => {
    expect(terminalArrival(ends, [fix(INSIDE, 0), fix(RAMP, 60), fix(INSIDE, 120)], others(0, 900))).toEqual({});
    expect(terminalArrival(ends, [fix(ACROSS, 0), fix(INSIDE, 31 * 60)], []).pass).toBeUndefined();
    // One that came in unseen, waited inside and pulls out again still under the old number.
    expect(terminalArrival(ends, [fix(ACROSS, 0), fix(TUNNEL, 60), fix(INSIDE, 60 + 481), fix(RAMP, 600)], others(0, 2000)).pass).toBeUndefined();
    expect(terminalArrival(ends, [fix(ACROSS, 0), fix(TUNNEL, 60), fix(INSIDE, 60 + 480)], others(0, 2000)).pass).toBeDefined();
    // Nearer its first stop than the terminal is not a way in.
    expect(terminalArrival(ends, [fix({ lat: 40.89, lon: -74.09 }, 0), fix(INSIDE, 120)], []).pass).toBeUndefined();
  });
  it('counts a bus once', () => {
    expect(terminalArrival(ends, [fix(ACROSS, 0), fix(RAMP, 100), fix(INSIDE, 140), fix(LAST, 180), fix(RAMP, 240)], others(100, 900))).toEqual({ pass: { at: 120 * S, notBefore: 100 * S, notAfter: 140 * S } });
  });
  it('does not take a late report of its own for a gap in the feed', () => {
    // Others were heard up to 220 when its report from 120 comes in, and go on at 230.
    const carry: TerminalCarry = [100 * S, 0, 1, 220 * S];
    expect(terminalArrival(ends, [fix(RAMP, 120)], others(230, 630), carry).pass).toEqual({ at: 137 * S, notBefore: 120 * S });
    expect(terminalArrival(ends, [fix(RAMP, 120)], others(320, 900), carry).pass).toBeUndefined();
  });
  it('ignores a report older than the newest one it has', () => {
    const carry: TerminalCarry = [200 * S, 0, 1, 200 * S];
    expect(terminalArrival(ends, [fix(INSIDE, 150)], [], carry)).toEqual({ carry });
  });
});

const start = Date.parse('2026-11-04T12:00:00Z'), tripInstanceId = 'T1@20261104';
const places = [FIRST, { lat: 40.85, lon: -74.06 }, ACROSS, { lat: 40.75671, lon: -73.99213 }, LAST];
const stops = places.map((p, i) => ({ id: `S${i}`, name: `Stop ${i}`, ...p, ...(i >= 3 ? { terminal: 'PABT' } : {}) }));
const dataset = (last: object = {}) => ({ ...liveDataset, stops: stops.map((s, i) => i === 4 ? { ...s, ...last } : s), patterns: liveDataset.patterns.map(p => p.id === 'P1' ? { ...p, stopIds: stops.map(s => s.id) } : p),
  trips: liveDataset.trips.map(t => t.id === 'T1' ? { ...t, times: stops.map((_, i) => 7 * 3600 + i * 600), arrivals: undefined, estimated: [] } : t) }) as typeof liveDataset;
const sample = (vehicleId: string, place: { lat: number; lon: number }, seconds: number) => ({ tripInstanceId, vehicleId, ...place, observedAt: start + seconds * S });
const run = [sample('A', ACROSS, 2000), sample('A', RAMP, 2100), sample('A', INSIDE, 2140)];
/** The same reports at the same time of day on another service day. */
const onDay = (day: string, samples: typeof run) => {
  const dayStart = Date.parse(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}T12:00:00Z`);
  return { start: dayStart, samples: samples.map(s => ({ ...s, tripInstanceId: s.tripInstanceId.replace('20261104', day), observedAt: s.observedAt - start + dayStart })) };
};

describe('the history of arrivals at Port Authority', () => {
  it('adds the last stop of a trip that ends there, with its bounds', () => {
    const { events, continuity } = deriveTerminalArrivals(dataset(), run);
    expect(events).toMatchObject([{ key: { stopId: 'S4' }, serviceDate: '20261104', arrivedAt: start + 2120 * S, delaySeconds: 2120 - 2400, windowSeconds: 20, lateSeconds: 20 }]);
    expect(events[0]!.how).toBe('terminal');
    expect(continuity).toEqual({});
    // The score of NJ Transit's estimates and the backtest use this one: it stays as it was.
    expect(deriveArrivals(dataset(), run).events.some(e => e.key.stopId === 'S4')).toBe(false);
  });
  it('gives the same answer one report at a time, and finds the silent bus in batches it is not in', () => {
    const silent = [...run.slice(0, 2), ...Array.from({ length: 17 }, (_, i) => 2100 + (i + 1) * 30).map(t => ({ ...sample('B', FIRST, t), tripInstanceId: 'T2@20261104' }))];
    const inBatches = (samples: typeof run) => { let carry: TerminalContinuity = {}; return samples.flatMap(s => { const r = deriveTerminalArrivals(dataset(), [s], carry); carry = JSON.parse(JSON.stringify(r.continuity)); return r.events.map(e => e.arrivedAt - start); }); };
    expect(inBatches(run)).toEqual([2120 * S]);
    expect(inBatches(silent)).toEqual([2117 * S]);
    expect(deriveTerminalArrivals(dataset(), silent).events.map(e => e.arrivedAt - start)).toEqual([2117 * S]);
  });
  it('carries no coordinates, and nothing from another timetable\'s stops', () => {
    const { continuity } = deriveTerminalArrivals(dataset(), run.slice(0, 2));
    expect(Object.values(continuity)).toEqual([[start + 2100 * S, start + 2000 * S, 1, start + 2100 * S]]);
    const other = dataset(); other.patterns = other.patterns.map(p => p.id === 'P1' ? { ...p, stopIds: ['S0', 'S1', 'S2', 'S4'] } : p); other.trips = other.trips.map(t => t.id === 'T1' ? { ...t, times: t.times.slice(0, 4) } : t);
    expect(deriveTerminalArrivals(other, [run[2]!], continuity).events).toEqual([]);
  });
  it('leaves a trip that ends anywhere else alone', () => {
    expect(deriveTerminalArrivals(dataset({ terminal: undefined }), run)).toMatchObject({ events: [], continuity: {} });
  });
  it('does not count a bus from before its trip begins', () => {
    expect(deriveTerminalArrivals(dataset(), run.map(s => ({ ...s, observedAt: s.observedAt - 2400 * S }))).events).toEqual([]);
  });
  it('is 20 seconds sooner from the Jan 3, 2027 service day, where the stamp runs ahead of the place (Jeff, Jan 2, 2027: "Yes, fix those too")', () => {
    const eve = onDay('20270101', run), after = onDay('20270104', run);
    const silent = onDay('20270104', [...run.slice(0, 2), ...Array.from({ length: 17 }, (_, i) => 2100 + (i + 1) * 30).map(t => ({ ...sample('B', FIRST, t), tripInstanceId: 'T2@20261104' }))]);
    // The day before it starts reads as every day did.
    expect(deriveTerminalArrivals(dataset(), eve.samples).events).toMatchObject([{ serviceDate: '20270101', arrivedAt: eve.start + 2120 * S, delaySeconds: 2120 - 2400, windowSeconds: 20, lateSeconds: 20 }]);
    expect(deriveTerminalArrivals(dataset(), after.samples).events).toMatchObject([{ serviceDate: '20270104', arrivedAt: after.start + 2100 * S, delaySeconds: 2100 - 2400, windowSeconds: 20, lateSeconds: 20 }]);
    expect(deriveTerminalArrivals(dataset(), silent.samples).events.map(e => e.arrivedAt - silent.start)).toEqual([2097 * S]);
    // The wait for a silent bus is kept at the feed's own times.
    expect(Object.values(deriveTerminalArrivals(dataset(), after.samples.slice(0, 2)).continuity)).toEqual([[after.start + 2100 * S, after.start + 2000 * S, 1, after.start + 2100 * S]]);
  });
});

describe('buses that already left', () => {
  const line = { route: '165', stop: 'S1', direction: 0 as const };
  const fold = (domain: ReturnType<typeof createEarlierDomain>, batches: object[], now: number) => {
    const state: EarlierState = { v: 1, context: 'c', checkpoint: 0, coverageStart: 1, through: 1, gap: false, trips: {} };
    for (const batch of batches) domain.fold(state, JSON.parse(JSON.stringify(batch)), now);
    return state;
  };
  const records = (samples: typeof run) => ({ records: samples.map(observation => ({ observation })) });
  it('takes the real time at Port Authority over the last prediction, also for a bus that went silent', () => {
    const ds = dataset(), domain = createEarlierDomain(ds), now = start + 3000 * S;
    const route = ds.routes.find(r => r.id === ds.patterns.find(p => p.id === 'P1')!.routeId)!.shortName, direction = ds.patterns.find(p => p.id === 'P1')!.directionId;
    const predicted = { tripChanges: [{ tripInstanceId, observedAt: start + 2050 * S, predictions: [{ stopIndex: 4, kind: 'arrival', at: start + 2900 * S, observedAt: start + 2050 * S }] }] };
    const answer = (batches: object[]) => domain.answer(fold(domain, batches, now), { ...line, route, direction }, now).items[0]?.portAuthority?.evidence;
    expect(answer([records(run.slice(0, 2)), predicted])).toMatchObject({ kind: 'prediction' });
    expect(answer([records(run.slice(0, 2)), predicted, records(run.slice(2))])).toMatchObject({ kind: 'gps-estimate', at: start + 2120 * S });
    const quiet = Array.from({ length: 8 }, (_, i) => 2100 + (i + 1) * 60).map(t => records([{ ...sample('B', FIRST, t), tripInstanceId: 'T2@20261104' }]));
    expect(answer([records(run.slice(0, 2)), predicted, ...quiet])).toMatchObject({ kind: 'gps-estimate', at: start + 2117 * S });
    const held = fold(domain, [records(run.slice(0, 2))], now).trips[tripInstanceId]!;
    expect(held.terminal).toEqual({ [busTag('A')]: [start + 2100 * S, start + 2000 * S, 1, start + 2100 * S] });
  });
  it('shows a bus at its stops and at Port Authority 20 seconds sooner from the Jan 3, 2027 service day', () => {
    const ds = dataset(), domain = createEarlierDomain(ds);
    const route = ds.routes.find(r => r.id === ds.patterns.find(p => p.id === 'P1')!.routeId)!.shortName, direction = ds.patterns.find(p => p.id === 'P1')!.directionId;
    const read = (day: string) => {
      const { start: t0, samples } = onDay(day, run), now = t0 + 3000 * S, state = fold(domain, [records(samples)], now);
      const est = state.trips[`T1@${day}`]?.est ?? {};
      return { est: Object.fromEntries(Object.entries(est).map(([stop, at]) => [stop, (at - t0) / S])), shown: (domain.answer(state, { ...line, route, direction }, now).items[0]?.portAuthority?.evidence as { at: number }).at - t0 };
    };
    // Stop 2 from the bus's place there, the last stop from the terminal's entrance.
    expect(read('20270101')).toEqual({ est: { 2: 2000, 4: 2120 }, shown: 2120 * S });
    expect(read('20270104')).toEqual({ est: { 2: 1980, 4: 2100 }, shown: 2100 * S });
  });
});

describe('the way back', () => {
  afterEach(() => { vi.doUnmock('../../src/domain/terminalArrival'); vi.resetModules(); });
  it('leaves the entrance times out of answers, and a replay puts a replaced arrival back', async () => {
    const at = (method: 's' | 't' | 'g', delaySeconds: number) => ({ day: 4, method, second: 0, delaySeconds });
    const on = await import('../../src/domain/arrivalDays'), row = on.emptyDaysRow();
    on.addArrival(row, '1|S4', 'WK', at('g', 90)); on.addArrival(row, '1|S4', 'WK', at('t', 40));
    const seen = (days: typeof on) => days.readSlot('202611', row.svc, row.slots['1|S4'])!.arrivals.map(a => [a.method, a.delaySeconds]);
    expect(seen(on)).toEqual([['t', 40]]);
    vi.resetModules();
    vi.doMock('../../src/domain/terminalArrival', async original => ({ ...await original<object>(), TERMINAL_ARRIVALS: false }));
    const off = await import('../../src/domain/arrivalDays');
    expect(seen(off)).toEqual([]);
    expect((await import('../../src/domain/arrivalConfidence')).deriveTerminalArrivals(dataset(), run).events).toEqual([]);
    off.addArrival(row, '1|S4', 'WK', at('g', 90));
    expect(seen(off)).toEqual([['g', 90]]);
  });
});
